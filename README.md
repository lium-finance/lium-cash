# LIUM cash

Buy now, pay later for a basket of tokenized stocks on Base. Pay 25% plus a one-time fee in USDC. The whole basket is bought at today's price on day one. Then three equal payments on days 35, 70 and 98. A basket plan has no interest. Stop any time, keep what you've paid for, and owe nothing more. There is no liquidation.

Built for the Base Stocks Maxxing hackathon, on the Programmable Stock Markets track.

| | |
|---|---|
| Live app | [lium.cash](https://lium.cash) |
| Docs | [docs.lium.cash](https://docs.lium.cash) |
| Contract | BasketBook v3 on Base mainnet (chain 8453): [`0xA8Ad952978e3F5a960Cd20523be843829E7d0037`](https://basescan.org/address/0xA8Ad952978e3F5a960Cd20523be843829E7d0037) |

Not available in the United States or the United Kingdom. Stock tokens are not shares and give no shareholder rights. You can lose money. This is not financial advice. The contract is new and has no outside audit.

## How it works

1. **Pay today.** Pick a basket and an amount. Pay 25% and a one-time fee in USDC. A funder (today, LIUM itself) pays the other 75%, and the whole basket is bought at once, at today's price.
2. **Three payments.** Equal payments on days 35, 70 and 98. A basket plan has no interest. Each one makes the same share of every stock token yours: 25% on day one, then 50%, 75% and 100%. You send each payment yourself. Nothing is taken automatically.
3. **Stop any time.** Keep the tokens already paid for and owe nothing more. The unpaid tokens go to the funder. Nothing is sold and no price is read. There is no liquidation. The fee is not returned.

**$100 of Big-Tech Five.** $29.90 today, then 3 × $25.00. $104.90 in all. That is $25.00 down plus the $4.90 one-time fee, then three payments of $25.00. No interest on this basket. The fee is $49 per $1,000.

Basket plans work as above. A stock plan is separate: one stock token, 25% to 50% now, then 3 or 6 payments at 12% APR.

The buyer does not pay for the right to stop. LIUM's treasury pays the funder a coupon for each period the funder holds unpaid tokens.

Paying, paying off and stopping work at all hours. Version 3 of the contract also starts new plans at all hours, at the price the tokens trade at on Base, as long as each stock is at most 1% above its official Chainlink price (outside US market hours: the last one published). Version 2, the contract live on Base until the owner switches over, starts new plans in US market hours only. The steps are in [`docs/lium-cash/basketbook-v3-deploy.md`](docs/lium-cash/basketbook-v3-deploy.md).

## Baskets and prices

| Basket | Stocks (equal weights) | Fee per $1,000 | Coupons per $1,000 | On Base mainnet |
|---|---|---|---|---|
| Calm Four | BRK.B, KO, MCD, AAPL | $33 | $17.67, $11.78, $4.71 | Priced, not open yet: KO, MCD and BRK.B have no Chainlink feed |
| NVDA Barbell | NVDA, BRK.B, KO, MCD, AAPL | $41 | $22.63, $15.09, $6.03 | Priced, not open yet (same reason) |
| Big-Tech Five | AAPL, MSFT, GOOGL, AMZN, META | $49 | $27.71, $18.48, $7.39 | Can open |
| Mag 7 | AAPL, MSFT, GOOGL, AMZN, META, NVDA, TSLA | $53 | $30.59, $20.39, $8.16 | Can open |

The pricing rule lives in one file, [`web/api/_lib/own-pricing.ts`](web/api/_lib/own-pricing.ts). The quote service signs its numbers and the app shows them.

- Break-even fee = (15.29% x volatility + 0.50%) x unpaid share.
- Fee = break-even + margin. The margin is a setting ($5 per $1,000). A flat $20 per $1,000 launch offer is a switch.
- Coupons add up to 1.23 x break-even, split 51.7 / 34.5 / 13.8 over the three periods, and are paid only while the plan is alive.
- Basket volatility uses equal weights and a correlation of 0.75. The volatility table is dated 10 Dec 2026 and is updated by hand.

Launch limits are small on purpose: $50 to $1,000 per plan, in $50 steps; 750 USDC of funding per plan; 1,500 USDC of open funding per basket; a fixed USDC allowance from the treasury Safe.

## Stack

| Part | Where | What it does |
|---|---|---|
| Contract | [`src/BasketBook.sol`](src/BasketBook.sol), version 3 | Plans, the keep rule, fee and coupons from a signed quote |
| Market | [`src/AeroMarket.sol`](src/AeroMarket.sol) | Buys Coinbase stock tokens through Aerodrome Slipstream USDC pools, with same-second and TWAP guards |
| Prices | Chainlink, [`src/MarketCalendar.sol`](src/MarketCalendar.sol) | Equity feeds and the price band. Holidays are treated like the weekend |
| Quote service | [`web/api/`](web/api) | Screens the buyer (country, Coinbase verification, an invite code only when switched on), prices the plan, signs the quote |
| Web app | [`web/src/`](web/src) | Baskets, set-up, plan, pay, stop. Live at [lium.cash](https://lium.cash) |
| Docs | [docs.lium.cash](https://docs.lium.cash) | How a plan works, for people and for agents |
| Keeper | [`keeper/`](keeper) | Stops plans past their date, sends reminders, pushes out what people are owed |
| Deploy | [`script/DeployBasketBookMainnet.s.sol`](script/DeployBasketBookMainnet.s.sol) | Deploys the contract with Big-Tech Five and Mag 7 and hands it to the admin Safe |

Also sold, and not the launch story: single-stock plans on [`src/PlanBook.sol`](src/PlanBook.sol), at 12% APR. See [Earlier builds](docs/history.md).

The contract's address is committed in [`web/api/_lib/own-deployed.ts`](web/api/_lib/own-deployed.ts) (quote service, gas sponsor and app) and in `books` in [`keeper/baskets.json`](keeper/baskets.json) (keeper); a test keeps the two and the deploy record equal. The settings `OWN_BASKET_BOOK_ADDRESS` and `VITE_OWN_BASKET_BOOK` override it, and a value that is not an address switches baskets off. On a chain with no address, every basket shows as priced but not open yet.

## Run

```bash
forge test                                                   # contracts: unit, fuzz and signature tests
FORK_TESTS=true forge test --match-path "test/fork/*" -vv    # the deploy rehearsal on Base mainnet state
cd web && npm test                                           # quote service, pricing rule and app
cd web && VITE_NETWORK=base npm run dev                      # homepage at http://localhost:5173
cd web && npm run build                                      # typecheck and production build
cd keeper && python -m pytest                                # keeper
```

`VITE_NETWORK=base` is what shows the homepage. The default in `web/.env.development` is Base Sepolia, which serves the list instead. Visitors from the US and UK are refused new plans by `web/middleware.ts`. An existing plan at `/plans` stays reachable.

## Earlier builds

This repository was called LIUM Strike, then held StrikeBook and PlanBook. Those contracts are still live. Basket plans do not use autocallable-style notes. Addresses, the Sepolia demo and the first mainnet test are in [`docs/history.md`](docs/history.md).
