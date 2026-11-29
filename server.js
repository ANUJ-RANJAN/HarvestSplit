// HarvestSplit demo server.
// Runs against the Interledger TEST environment only. No real money moves.
//
// Two flows:
//   1. Checkout: an overseas buyer pays the co-op for a bag of coffee using Open Payments
//      (incoming payment -> quote with a fixed received amount -> buyer consent -> outgoing payment).
//   2. Payout: the co-op approves HarvestSplit once with a capped daily grant, then HarvestSplit
//      pays each farmer their share of the day's sales straight into their own wallet.

import 'dotenv/config'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createAuthenticatedClient, isPendingGrant } from '@interledger/open-payments'

const {
  PORT = 3000,
  BASE_URL = 'http://localhost:3000',
  APP_WALLET_ADDRESS,
  KEY_ID,
  PRIVATE_KEY_PATH,
  COOP_WALLET_ADDRESS,
  FARMER_1_WALLET,
  FARMER_2_WALLET,
  FARMER_3_WALLET,
  PRODUCT_PRICE = '2000',
  COOP_MARGIN = '0.2',
  DAILY_CAP = '100000'
} = process.env

for (const [name, value] of Object.entries({
  APP_WALLET_ADDRESS, KEY_ID, PRIVATE_KEY_PATH, COOP_WALLET_ADDRESS,
  FARMER_1_WALLET, FARMER_2_WALLET, FARMER_3_WALLET
})) {
  if (!value) {
    console.error(`Missing ${name} in .env. Copy .env.example to .env and fill it in.`)
    process.exit(1)
  }
}

// ---------------------------------------------------------------------------
// Demo data: farmers and the lots inside each product.
// ---------------------------------------------------------------------------

const farmers = [
  { id: 'f1', name: 'Farmer 1', wallet: FARMER_1_WALLET },
  { id: 'f2', name: 'Farmer 2', wallet: FARMER_2_WALLET },
  { id: 'f3', name: 'Farmer 3', wallet: FARMER_3_WALLET }
]

// Each product is tagged with the farmer lots it contains and each lot's share of the beans.
const products = [
  {
    id: 'washed',
    name: 'Araku Valley Arabica, washed, 250 g',
    lots: [{ farmerId: 'f1', share: 0.6 }, { farmerId: 'f2', share: 0.4 }]
  },
  {
    id: 'natural',
    name: 'Araku Valley Arabica, natural, 250 g',
    lots: [{ farmerId: 'f2', share: 0.3 }, { farmerId: 'f3', share: 0.7 }]
  }
]

// In-memory state. Restarting the server clears it, which is fine for a demo.
const orders = new Map()
const balances = Object.fromEntries(farmers.map((f) => [f.id, 0]))
const payouts = []
let coopGrant = null // { token, manage, expiresAt }
let coopPending = null // { continueUri, continueToken }

// ---------------------------------------------------------------------------
// Open Payments helpers
// ---------------------------------------------------------------------------

let client
async function getClient () {
  if (!client) {
    client = await createAuthenticatedClient({
      walletAddressUrl: APP_WALLET_ADDRESS,
      keyId: KEY_ID,
      privateKey: PRIVATE_KEY_PATH
    })
  }
  return client
}

// Test Wallet addresses are often written as "$ilp.interledger-test.dev/name".
function normaliseWalletAddress (input) {
  const trimmed = String(input || '').trim()
  if (trimmed.startsWith('$')) return 'https://' + trimmed.slice(1)
  if (!trimmed.startsWith('http')) return 'https://' + trimmed
  return trimmed
}

// Incoming payment and quote grants do not need the user's approval.
async function nonInteractiveToken (authServer, access) {
  const c = await getClient()
  const grant = await c.grant.request({ url: authServer }, { access_token: { access } })
  if (isPendingGrant(grant) || !grant.access_token) {
    throw new Error('Expected a grant that needs no user interaction')
  }
  return grant.access_token.value
}

function formatAmount (amount) {
  if (!amount) return ''
  const value = Number(amount.value) / 10 ** amount.assetScale
  return `${value.toFixed(amount.assetScale)} ${amount.assetCode}`
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// Checkout flow
// ---------------------------------------------------------------------------

// Step 1 to 3: discover wallets, create the co-op's incoming payment, get the buyer's quote.
async function createQuote (productId, buyerInput) {
  const c = await getClient()
  const product = products.find((p) => p.id === productId)
  if (!product) throw new Error('Unknown product')

  const coop = await c.walletAddress.get({ url: COOP_WALLET_ADDRESS })
  const buyer = await c.walletAddress.get({ url: normaliseWalletAddress(buyerInput) })

  const orderId = crypto.randomUUID()

  // The co-op's incoming payment fixes exactly what the co-op receives, in its own currency.
  const ipToken = await nonInteractiveToken(coop.authServer, [
    { type: 'incoming-payment', actions: ['create', 'read', 'complete'] }
  ])
  const incomingPayment = await c.incomingPayment.create(
    { url: coop.resourceServer, accessToken: ipToken },
    {
      walletAddress: coop.id,
      incomingAmount: { value: PRODUCT_PRICE, assetCode: coop.assetCode, assetScale: coop.assetScale },
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      metadata: { description: product.name, orderId }
    }
  )

  // Because the incoming payment has a fixed amount, the quote tells the buyer
  // how much they must send for the co-op to receive exactly that.
  const quoteToken = await nonInteractiveToken(buyer.authServer, [
    { type: 'quote', actions: ['create', 'read'] }
  ])
  const quote = await c.quote.create(
    { url: buyer.resourceServer, accessToken: quoteToken },
    { method: 'ilp', walletAddress: buyer.id, receiver: incomingPayment.id }
  )

  const order = {
    id: orderId,
    product,
    buyer: { id: buyer.id, authServer: buyer.authServer, resourceServer: buyer.resourceServer },
    coop: { id: coop.id, authServer: coop.authServer },
    incomingPaymentUrl: incomingPayment.id,
    quote,
    status: 'quoted',
    createdAt: new Date().toISOString()
  }
  orders.set(orderId, order)
  return order
}

// Step 4: ask the buyer's wallet for consent, limited to exactly the quoted amount.
async function requestBuyerConsent (order) {
  const c = await getClient()
  const grant = await c.grant.request(
    { url: order.buyer.authServer },
    {
      access_token: {
        access: [{
          identifier: order.buyer.id,
          type: 'outgoing-payment',
          actions: ['create', 'read'],
          limits: { debitAmount: order.quote.debitAmount }
        }]
      },
      interact: {
        start: ['redirect'],
        finish: {
          method: 'redirect',
          uri: `${BASE_URL}/checkout/callback?orderId=${order.id}`,
          nonce: crypto.randomUUID()
        }
      }
    }
  )
  if (!isPendingGrant(grant)) throw new Error('Expected the buyer to be asked for approval')
  order.continue = { uri: grant.continue.uri, token: grant.continue.access_token.value }
  order.status = 'awaiting-approval'
  return grant.interact.redirect
}

// Step 5: finish the grant and send the payment.
async function completeCheckout (order, interactRef) {
  const c = await getClient()
  const finalGrant = await c.grant.continue(
    { url: order.continue.uri, accessToken: order.continue.token },
    { interact_ref: interactRef }
  )
  if (!finalGrant.access_token) throw new Error('Buyer approval did not return an access token')

  const outgoing = await c.outgoingPayment.create(
    { url: order.buyer.resourceServer, accessToken: finalGrant.access_token.value },
    { walletAddress: order.buyer.id, quoteId: order.quote.id }
  )
  order.outgoingPaymentId = outgoing.id
  order.status = 'sending'
}

// Step 6: confirm the co-op actually received the money, then credit each farmer's share.
async function confirmOrder (order) {
  const c = await getClient()
  const token = await nonInteractiveToken(order.coop.authServer, [
    { type: 'incoming-payment', actions: ['read', 'complete'] }
  ])
  for (let attempt = 0; attempt < 15; attempt++) {
    const ip = await c.incomingPayment.get({ url: order.incomingPaymentUrl, accessToken: token })
    if (ip.incomingAmount && BigInt(ip.receivedAmount.value) >= BigInt(ip.incomingAmount.value)) {
      order.status = 'paid'
      order.received = formatAmount(ip.receivedAmount)
      order.paidAt = new Date().toISOString()
      creditFarmers(order, ip.receivedAmount)
      return
    }
    await sleep(1000)
  }
  order.status = 'not-yet-confirmed'
}

function creditFarmers (order, received) {
  const farmerPool = Math.floor(Number(received.value) * (1 - Number(COOP_MARGIN)))
  order.split = order.product.lots.map((lot) => {
    const amount = Math.floor(farmerPool * lot.share)
    balances[lot.farmerId] += amount
    const farmer = farmers.find((f) => f.id === lot.farmerId)
    return {
      farmer: farmer.name,
      amount: formatAmount({ value: String(amount), assetCode: received.assetCode, assetScale: received.assetScale })
    }
  })
  order.asset = { assetCode: received.assetCode, assetScale: received.assetScale }
}

// ---------------------------------------------------------------------------
// Co-op payout flow
// ---------------------------------------------------------------------------

// The co-op approves HarvestSplit once, with a daily spending cap that resets every day.
async function requestCoopGrant () {
  const c = await getClient()
  const coop = await c.walletAddress.get({ url: COOP_WALLET_ADDRESS })
  const grant = await c.grant.request(
    { url: coop.authServer },
    {
      access_token: {
        access: [{
          identifier: coop.id,
          type: 'outgoing-payment',
          actions: ['create', 'read', 'list'],
          limits: {
            debitAmount: { value: DAILY_CAP, assetCode: coop.assetCode, assetScale: coop.assetScale },
            interval: `R/${new Date().toISOString()}/P1D`
          }
        }]
      },
      interact: {
        start: ['redirect'],
        finish: { method: 'redirect', uri: `${BASE_URL}/coop/callback`, nonce: crypto.randomUUID() }
      }
    }
  )
  if (!isPendingGrant(grant)) throw new Error('Expected the co-op to be asked for approval')
  coopPending = { continueUri: grant.continue.uri, continueToken: grant.continue.access_token.value }
  return grant.interact.redirect
}

async function finishCoopGrant (interactRef) {
  const c = await getClient()
  const finalGrant = await c.grant.continue(
    { url: coopPending.continueUri, accessToken: coopPending.continueToken },
    { interact_ref: interactRef }
  )
  if (!finalGrant.access_token) throw new Error('Co-op approval did not return an access token')
  coopGrant = {
    token: finalGrant.access_token.value,
    manage: finalGrant.access_token.manage,
    expiresAt: finalGrant.access_token.expires_in
      ? Date.now() + finalGrant.access_token.expires_in * 1000
      : null
  }
  coopPending = null
}

// Access tokens expire. Rotate the co-op's token before using it if needed.
async function coopToken () {
  if (!coopGrant) throw new Error('The co-op has not approved HarvestSplit yet')
  if (coopGrant.expiresAt && Date.now() > coopGrant.expiresAt - 30_000) {
    const c = await getClient()
    const rotated = await c.token.rotate({ url: coopGrant.manage, accessToken: coopGrant.token })
    coopGrant = {
      token: rotated.access_token.value,
      manage: rotated.access_token.manage,
      expiresAt: rotated.access_token.expires_in
        ? Date.now() + rotated.access_token.expires_in * 1000
        : null
    }
  }
  return coopGrant.token
}

// Pay every farmer with an unpaid balance, straight into their own wallet.
// Only one payout run can happen at a time, so a double click can never pay anyone twice.
let payoutRunning = false
async function payFarmers () {
  if (payoutRunning) throw new Error('A payout is already running. Wait for it to finish.')
  payoutRunning = true
  try {
    return await runPayouts()
  } finally {
    payoutRunning = false
  }
}

async function runPayouts () {
  const c = await getClient()
  const coop = await c.walletAddress.get({ url: COOP_WALLET_ADDRESS })
  const results = []

  for (const farmer of farmers) {
    const owed = balances[farmer.id]
    if (owed <= 0) continue
    // Reserve the amount first. If the payment fails, it is added back below.
    balances[farmer.id] = 0
    try {
      const fw = await c.walletAddress.get({ url: farmer.wallet })
      if (fw.assetCode !== coop.assetCode) {
        throw new Error(`Farmer wallet uses ${fw.assetCode}, but the co-op uses ${coop.assetCode}. Use the same currency.`)
      }

      // The farmer's wallet expects exactly what they are owed.
      const ipToken = await nonInteractiveToken(fw.authServer, [
        { type: 'incoming-payment', actions: ['create', 'read'] }
      ])
      const ip = await c.incomingPayment.create(
        { url: fw.resourceServer, accessToken: ipToken },
        {
          walletAddress: fw.id,
          incomingAmount: { value: String(owed), assetCode: fw.assetCode, assetScale: fw.assetScale },
          metadata: { description: 'HarvestSplit payout for coffee sales' }
        }
      )

      const quoteToken = await nonInteractiveToken(coop.authServer, [
        { type: 'quote', actions: ['create', 'read'] }
      ])
      const quote = await c.quote.create(
        { url: coop.resourceServer, accessToken: quoteToken },
        { method: 'ilp', walletAddress: coop.id, receiver: ip.id }
      )

      // Sent under the co-op's standing grant. The daily cap is enforced by the co-op's wallet.
      const outgoing = await c.outgoingPayment.create(
        { url: coop.resourceServer, accessToken: await coopToken() },
        { walletAddress: coop.id, quoteId: quote.id }
      )

      const record = {
        farmer: farmer.name,
        amount: formatAmount(quote.receiveAmount),
        fee: formatAmount({
          value: String(BigInt(quote.debitAmount.value) - BigInt(quote.receiveAmount.value)),
          assetCode: quote.debitAmount.assetCode,
          assetScale: quote.debitAmount.assetScale
        }),
        outgoingPaymentId: outgoing.id,
        status: 'sent',
        at: new Date().toISOString()
      }
      payouts.unshift(record)
      results.push(record)
    } catch (err) {
      balances[farmer.id] += owed
      const record = { farmer: farmer.name, status: 'failed', error: describeError(err), at: new Date().toISOString() }
      payouts.unshift(record)
      results.push(record)
    }
  }
  return results
}

function describeError (err) {
  if (err?.description) return `${err.description}${err.status ? ` (HTTP ${err.status})` : ''}`
  return err?.message || String(err)
}

// ---------------------------------------------------------------------------
// Web server
// ---------------------------------------------------------------------------

const app = express()
app.use(express.json())
const here = path.dirname(fileURLToPath(import.meta.url))
app.use(express.static(path.join(here, 'public')))

app.get('/api/products', async (req, res) => {
  try {
    const c = await getClient()
    const coop = await c.walletAddress.get({ url: COOP_WALLET_ADDRESS })
    const price = formatAmount({ value: PRODUCT_PRICE, assetCode: coop.assetCode, assetScale: coop.assetScale })
    res.json(products.map((p) => ({
      id: p.id,
      name: p.name,
      price,
      lots: p.lots.map((l) => ({ farmer: farmers.find((f) => f.id === l.farmerId).name, share: l.share }))
    })))
  } catch (err) {
    res.status(500).json({ error: describeError(err) })
  }
})

app.post('/api/quote', async (req, res) => {
  try {
    const order = await createQuote(req.body.productId, req.body.buyerWallet)
    res.json({
      orderId: order.id,
      youPay: formatAmount(order.quote.debitAmount),
      coopReceives: formatAmount(order.quote.receiveAmount),
      expiresAt: order.quote.expiresAt
    })
  } catch (err) {
    res.status(400).json({ error: describeError(err) })
  }
})

app.post('/api/approve', async (req, res) => {
  try {
    const order = orders.get(req.body.orderId)
    if (!order) throw new Error('Order not found')
    const redirect = await requestBuyerConsent(order)
    res.json({ redirect })
  } catch (err) {
    res.status(400).json({ error: describeError(err) })
  }
})

// The buyer's wallet sends them back here after they approve or decline.
app.get('/checkout/callback', async (req, res) => {
  const order = orders.get(req.query.orderId)
  if (!order) return res.status(404).send('Order not found')
  if (!req.query.interact_ref) {
    order.status = 'declined'
    return res.redirect(`/order.html?id=${order.id}`)
  }
  try {
    await completeCheckout(order, req.query.interact_ref)
    confirmOrder(order).catch((err) => {
      order.status = 'error'
      order.error = describeError(err)
    })
  } catch (err) {
    order.status = 'error'
    order.error = describeError(err)
  }
  res.redirect(`/order.html?id=${order.id}`)
})

app.get('/api/orders/:id', (req, res) => {
  const order = orders.get(req.params.id)
  if (!order) return res.status(404).json({ error: 'Order not found' })
  res.json(publicOrder(order))
})

function publicOrder (o) {
  return {
    id: o.id,
    product: o.product.name,
    status: o.status,
    youPay: formatAmount(o.quote.debitAmount),
    coopReceives: formatAmount(o.quote.receiveAmount),
    received: o.received,
    split: o.split,
    error: o.error,
    createdAt: o.createdAt,
    paidAt: o.paidAt
  }
}

app.get('/coop/connect', async (req, res) => {
  try {
    res.redirect(await requestCoopGrant())
  } catch (err) {
    res.status(500).send(`Could not start co-op approval: ${describeError(err)}`)
  }
})

app.get('/coop/callback', async (req, res) => {
  try {
    if (!req.query.interact_ref) throw new Error('The co-op declined the approval')
    await finishCoopGrant(req.query.interact_ref)
  } catch (err) {
    return res.status(400).send(`Co-op approval failed: ${describeError(err)}`)
  }
  res.redirect('/coop.html')
})

app.get('/api/coop', async (req, res) => {
  const paid = [...orders.values()].filter((o) => o.status === 'paid')
  const asset = paid[0]?.asset
  res.json({
    connected: Boolean(coopGrant),
    dailyCap: DAILY_CAP,
    orders: [...orders.values()].map(publicOrder).reverse(),
    farmers: farmers.map((f) => ({
      name: f.name,
      wallet: f.wallet,
      owed: asset
        ? formatAmount({ value: String(balances[f.id]), assetCode: asset.assetCode, assetScale: asset.assetScale })
        : '0'
    })),
    payouts
  })
})

app.post('/api/payout', async (req, res) => {
  try {
    res.json({ results: await payFarmers() })
  } catch (err) {
    res.status(400).json({ error: describeError(err) })
  }
})

app.listen(PORT, () => {
  console.log(`HarvestSplit demo running at ${BASE_URL}`)
  console.log(`Shop:      ${BASE_URL}/`)
  console.log(`Co-op:     ${BASE_URL}/coop.html`)
  console.log('Test environment only. No real money moves.')
})