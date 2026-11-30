# Market hours and pauses

lium.cash follows a simple weekly clock, written into the contract, plus US market holidays.

## When the market is closed

- **Every weekend:** from Saturday 00:00 UTC to Monday 01:00 UTC.
- **US market holidays and early closes**, as listed in the lium.cash market calendar contract.

While it is closed:

| You can | You can't |
|---|---|
| Pay | Start a new plan |
| Pay off | Walk away |
| See your plans | Settle a missed plan |

The app shows a "Market closed" line with the time it opens again, in UTC.

## Coinbase pauses

Coinbase sometimes pauses a stock token's price while it applies a corporate action, such as a stock split or a dividend. While a stock is paused, plans on that stock can't be started, walked away from or settled. Paying and paying off still work. The plan page says "Paused by Coinbase for a corporate action; paying still works."

## Why

Walking away and settling split your stock at a live price. Coinbase's price feeds freeze at weekends, on holidays and during a pause. lium.cash never splits a plan against a frozen price.
