# HarvestSplit demo

A small web app for the Money Without Barriers challenge. It shows an overseas buyer paying an Araku Valley coffee co-op through Open Payments, and the co-op paying each farmer their share straight into their own wallet.

It runs only against the Interledger test environment, with test money. Nothing here moves real funds.

## What the demo shows

**Shop (`/`).** The buyer picks a bag of coffee and enters their wallet address. The app creates an incoming payment on the co-op's wallet for the exact price, gets a quote from the buyer's wallet, and shows "you pay X, the co-op receives exactly Y". The buyer approves in their own wallet, the payment is sent over Interledger, and the order page confirms the co-op received the full amount and shows which farmers the bag supports.

**Co-op dashboard (`/coop.html`).** The co-op approves HarvestSplit once, with a daily spending cap. After that, one button pays every farmer what they are owed. For each farmer the app creates an incoming payment on the farmer's wallet, gets a quote from the co-op's wallet, and sends the payment under the co-op's standing grant.

## What is real and what is simulated

| Part | Status |
| --- | --- |
| Wallet discovery, incoming payments, quotes, buyer consent, outgoing payments | Real Open Payments calls in the Interledger test environment |
| Co-op's standing grant with a daily cap and interval | Real Open Payments grant in the test environment |
| Currencies | Test currencies stand in for AUD and INR |
| Farmer payouts | Real test-environment payments to farmer wallets. In India today this leg would run over UPI through the partner bank |
| Product lots and farmer shares | Fixed demo data in `server.js` |
| Orders and balances | Kept in memory, cleared when the server restarts |

## Setup

You need Node.js 20 or newer.

### 1. Create test wallets

Sign up at the [Interledger Test Wallet](https://wallet.interledger-test.dev/) and complete the test onboarding. Then create:

1. **A buyer account** in one currency, for example USD, standing in for AUD. Add test money to it.
2. **A co-op account** in a second currency, for example EUR, standing in for INR. Add some test money, because the co-op pays network fees on payouts.
3. **Three farmer wallet addresses** in the **same currency as the co-op**.
4. **One wallet address for the app itself.** Open its developer keys, generate a key pair, note the key ID, and download the private key file into this project folder as `private.key`.

If the Test Wallet won't let one login hold everything, use a second login for the buyer.

### 2. Configure the app

```bash
cp .env.example .env
```

Open `.env` and fill in the wallet addresses, the key ID and the private key path. Wallet addresses can be written as `https://ilp.interledger-test.dev/name` or `$ilp.interledger-test.dev/name`.

### 3. Install and run

Run these from inside the project folder, because the private key path is read relative to it:

```bash
npm install
npm start
```

Open http://localhost:3000.

## Running the demo

1. Open the **co-op dashboard** and click **Approve HarvestSplit in the co-op wallet**. Log in to the Test Wallet as the co-op and accept. You return to the dashboard with the approval active.
2. Open the **shop**, buy a bag, and enter the buyer's wallet address. Check the quote, then click **Approve in my wallet**, log in as the buyer and accept.
3. The order page shows the payment move through each step and lists the farmers the bag supports.
4. Buy one or two more bags, then go back to the dashboard and click **Pay all farmers now**. Each farmer's payout appears with the amount received and the network fee.
5. Open a farmer's wallet in the Test Wallet to show the money arrived.

## If something goes wrong

- **"fetch failed" or a 401 error:** check the app wallet address, key ID and private key match, and that you run `npm start` from the project folder.
- **Quote fails between two currencies:** the test environment may not support that pair. Use two currencies it does support, or put the buyer and co-op in the same currency and say so in the demo.
- **"Farmer wallet uses X, but the co-op uses Y":** farmer wallets must use the co-op's currency.
- **Payout refused for exceeding the limit:** the payouts went over `DAILY_CAP`. That's the cap working as designed; raise it in `.env` and approve again.
- **Approval page doesn't return to the app:** keep `BASE_URL` as `http://localhost:3000` and open the app on that exact address.

## Files

- `server.js`: the Open Payments logic and the web server
- `public/index.html`: the shop and checkout
- `public/order.html`: the order status page
- `public/coop.html`: the co-op dashboard
- `.env.example`: settings template
