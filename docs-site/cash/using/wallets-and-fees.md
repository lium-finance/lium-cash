# Wallets and network fees

lium.cash works with two kinds of wallet. The app tells you which path you're on before you sign.

## Coinbase Smart Wallet (recommended)

- **One confirmation** for each action, such as paying the down payment.
- **No network fee for you.** LIUM covers the Base network fee for lium.cash actions through Coinbase's paymaster.
- Sign in with a passkey. No browser extension needed.

If the fee sponsor is ever empty, the app shows "Network fee about $0.01, paid by you" and asks before continuing. You then need a little ETH on Base.

## Other wallets (MetaMask, Rabby and similar)

- **Two steps** the first time:
  1. Allow lium.cash to take USDC.
  2. Start the plan.

  Some wallets combine them into one signature.
- **You pay the network fee** in ETH on Base. It is usually a few cents.

The app checks that you have enough USDC, and ETH when you need it, before your first signature.

## What you'll see while you sign

- **Step 1 of 2: allow USDC.** Shown only for two-step wallets.
- **Confirm in your wallet.** The app is waiting for your signature.
- **Pending.** The transaction is on its way. If you close the app now, nothing is lost; check [your plans](paying.md) again in a minute.
- **Rejected.** You declined in your wallet. Nothing was paid.
- **Done.** The app opens your plan.

The app never shows a payment as failed while it is still pending.

## Prices move while you read

The numbers you browse are today's price. LIUM fixes your exact price when you press Pay. If the price moved in between, the app shows the new numbers, marks them "Price updated", and asks you to press Pay again. You never pay a price you haven't seen.
