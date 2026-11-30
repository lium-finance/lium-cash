# How a plan works

A plan is how you buy a stock on lium.cash: you pay part now, LIUM pays the rest, and you pay LIUM back over 3 or 6 payments.

## Step by step

1. **Pick a stock and an amount.** Choose one of the [ten stocks](../costs-and-risks/stocks.md) and how much you want, from $50 up to $1,000 per plan during launch.
2. **Pick Pay in 3 or Pay in 6.** The app shows today's down payment for each, between 25% and 50%. Riskier stocks need more down.
3. **Read the deal.** Before you pay, the app shows what you pay today, each payment, the interest, the total you pay and the first due date.
4. **Pay the down payment.** Your wallet confirms one payment in USDC (two steps with some wallets; see [wallets and network fees](wallets-and-fees.md)).
5. **LIUM buys the whole position** at today's price in the same transaction and holds the stock tokens for you in the lium.cash contract. Nobody can sell them while you're paying on time.
6. **Pay every 30 days.** Each payment covers interest and part of what you owe. See [paying](paying.md).
7. **The plan ends** in one of four ways:
   - You make the last payment: the stock is yours.
   - You [pay off early](paying-off-early.md): the stock is yours.
   - You [walk away](walking-away.md): the stock is split at today's price.
   - A payment is [missed](missed-payments.md) past the grace days: the stock is split the same way.

## A worked example

You buy $1,000 of NVIDIA with Pay in 6, which needs 35% down.

| | |
|---|---|
| You pay today | $350.00 |
| Then 6 payments, every 30 days | $112.11 (the last is $112.07) |
| Interest at 12% APR | $22.62 |
| Total you pay | $1,022.62 |

LIUM buys about 6.6 NVDAc at today's price and holds it for you. The exact amount depends on the price when your plan starts. The app shows your exact figures before you confirm, read from the lium.cash contract.

## What you own while you pay

The stock bought for you is held in the lium.cash contract under your plan. It moves with the market: if NVIDIA rises, your plan is worth more; if it falls, worth less. What you owe doesn't change with the price. When the plan ends with the stock yours, it is [sent to your wallet](getting-your-stock.md).

## One plan, one stock

Each plan holds one stock. You can have several plans at once, on the same stock or different ones. Each has its own schedule.
