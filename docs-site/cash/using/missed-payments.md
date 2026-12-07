# If a payment is missed

## During the grace days

Each due date has 3 grace days. If you pay during them, nothing changes. The plan page shows "Grace: N days left" and the amount due.

## After the grace days

The plan can then be settled. LIUM runs a service that settles such plans, and anyone else may too. Settling works exactly like [walking away](walking-away.md):

- LIUM takes stock worth what you still owe, at that moment's price.
- You keep the rest, as stock, and it is [sent to your wallet](getting-your-stock.md).
- You owe nothing more.

If the stock is worth less than you owe, LIUM takes all of it and you owe nothing more.

Nothing is sold on the market when a plan settles. The stock is split between you and LIUM.

## When settlement waits

Settlement uses a live price, so it waits:

- while the market is closed (from Saturday 00:00 UTC to Monday 01:00 UTC, and US market holidays)
- while Coinbase has paused that stock for a corporate action

You can still pay what's due during that wait.

## If the price feed stops working

If a missed plan can't be priced because its price feed has stopped updating for more than 30 days, whether or not Coinbase has paused the stock, and more than 7 days have passed since the grace days ended, the plan can be settled without a price. **In that case LIUM takes all of the plan's stock.** This rule exists so a plan can't stay open forever if a feed is retired; it can't happen during a short outage. Paying on time avoids it entirely.

## Afterwards

An ended plan shows what happened, the price used and a link to the transaction.
