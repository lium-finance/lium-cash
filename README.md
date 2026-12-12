# LIUM cash

On 12 December 2026 LIUM Own was renamed LIUM cash. The contracts, their addresses and the setting names did not change.

Buy a basket of stock tokens on Base with 25% down and pay the rest in three fixed payments. Stop whenever you like and keep what you have paid for.

Built for Base's Stocks Maxxing hackathon. Not available to US persons. Stock tokens are not shares and give no shareholder rights. Nothing here is financial advice.

## How a basket plan works

1. The customer picks a basket and an amount, for example $1,000 of Big-Tech Five.
2. Today they pay 25% down ($250) and a fee ($49). LIUM's treasury funds the other 75%, and the whole basket is bought at once, at the day's price.
3. They pay three fixed instalments ($250 each) on days 35, 70 and 98. There is no interest.
4. Every payment makes the same share of every stock theirs: 25% on day 0, then 50%, 75% and 100%.
5. **Keep rule.** They can stop at any time. They keep the tokens already paid for and owe nothing more. The unpaid tokens go to the funder. Nothing is sold and no price is read when a plan stops.

The customer does not pay for the right to stop. LIUM's treasury pays the funder a coupon for each period the funder holds unpaid tokens.

**Hours.** Paying, paying off and stopping work at all hours. Version 3 of the contract also starts new plans at all hours, at the price the tokens trade at on Base, as long as each stock is at most 1% above its official price (outside US market hours: the last one published). Version 2, the contract live on Base until the owner switches over, starts new plans in US market hours only. The steps are in [`docs/lium-cash/basketbook-v3-deploy.md`](docs/lium-cash/basketbook-v3-deploy.md).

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

## Parts

| Part | Where | What it does |
|---|---|---|
| Contract | [`src/BasketBook.sol`](src/BasketBook.sol), version 3 | Plans, the keep rule, fee and coupons from a signed quote |
| Quote service | [`web/api/`](web/api) | Screens the buyer (country, Coinbase verification, an invite code only when switched on), prices the plan, signs the quote |
| Web app | [`web/src/`](web/src) | Baskets, set-up, plan, pay, stop |
| Keeper | [`keeper/`](keeper) | Stops plans past their date, sends reminders, pushes out what people are owed |
| Deploy | [`script/DeployBasketBookMainnet.s.sol`](script/DeployBasketBookMainnet.s.sol) | Deploys the contract with Big-Tech Five and Mag 7 and hands it to the admin Safe |

```bash
forge test                                                   # contracts: unit, fuzz and signature tests
FORK_TESTS=true forge test --match-path "test/fork/*" -vv    # the deploy rehearsal on Base mainnet state
cd web && npm test                                           # quote service, pricing rule and app
cd keeper && python -m pytest                                # keeper
```

The contract's address is committed in [`web/api/_lib/own-deployed.ts`](web/api/_lib/own-deployed.ts) (quote service, gas sponsor and app) and in `books` in [`keeper/baskets.json`](keeper/baskets.json) (keeper); a test keeps the two and the deploy record equal. The settings `OWN_BASKET_BOOK_ADDRESS` and `VITE_OWN_BASKET_BOOK` override it, and a value that is not an address switches baskets off. On a chain with no address, every basket shows as priced but not open yet.

The contract is new and not audited. Its launch limits are small on purpose: 750 USDC of funding per plan, 1,500 USDC of open funding per basket, and a fixed USDC allowance from the treasury Safe.

## Earlier builds in this repository

The repository was called LIUM Strike, then LIUM Cash. The sections below describe those builds. Their contracts are still live and are not changed by LIUM cash basket plans.

**StrikeBook (first build).** Buy now, pay later for stock tokens, funded by autocallable-style notes.

- **Noteholder (investor):** posts an offer and escrows USDC principal. Earns each instalment's interest as a coupon. Is repaid early if the buyer pays off. If the buyer stops paying, receives the stock at the strike (the buyer's debt) instead of a forced sale.
- **Buyer:** pays a down payment, and the whole position is bought and locked at once. Pays level monthly instalments and gets the stock when the balance reaches zero. Can walk away at any time and keep any units above what is owed.
- Nothing is ever sold on price: a default or walk-away splits the locked units at the Chainlink price, noteholder first.

## PlanBook (single-stock plans)

[`src/PlanBook.sol`](src/PlanBook.sol) replaces StrikeBook for LIUM cash, where LIUM is the only funder. A buyer opens a plan with a quote signed by LIUM's quote signer (EIP-712); the funder (LIUM's treasury Safe) puts up the principal through its USDC allowance. Offers are gone. The owner sets an envelope every quote must fit (periods, a 30-day period, grace, rate, fee), and each stock has a cap that counts open principal plus the stock the funder already holds. Rates are in parts per billion per period (12% a year over 30 days is 9,863,014). Settlement waits while Coinbase's oracle registry reports a corporate-action pause; settling without a price needs the feed silent for 30 days. Design and decisions: [`docs/lium-cash/PLAN.md`](docs/lium-cash/PLAN.md). Deployed on Base mainnet: [`deployed/base-mainnet-planbook.json`](deployed/base-mainnet-planbook.json).

The sections below describe StrikeBook, the two-sided first build. Its source and deploy scripts are at commit `30cd798` (`src/StrikeBook.sol`, `script/Deploy*.s.sol`); its deployments below are still live. Test venue for Base Sepolia (no stock tokens or equity feeds exist there): [`src/testnet/`](src/testnet).

## Base Sepolia demo (deployed 26 Nov 2026, chain 84532)

Version 2 (deployed 26 Nov 2026, block 63,953,649) matches StrikeBook at commit `30cd798`: StrikeBook with MarketCalendar holding the same 22 NYSE closures as mainnet. Addresses are in [`deployed/base-sepolia.json`](deployed/base-sepolia.json); all contracts are source-verified on Sourcify. The four-plan demo and its transactions are in [`deployed/demo-base-sepolia.log`](deployed/demo-base-sepolia.log).

| Contract | Address |
|---|---|
| StrikeBook | `0x04292A3FE6818bf668285955C5eA9f91aB9ffD4a` |
| MarketCalendar | `0x1434fB23fB2AbE299382290671f7Fe797f069786` |
| TestUSDC (tUSDC, faucet) | `0x91071f789DF2DCf654EB5E6005E13Db824d0b635` |
| OracleMarket (test venue) | `0x80B69d4A7846166c377b9A6cd844ec4be2aa3e3c` |
| tNVDAc / feed | `0xb39C042F54C4360d08b4C1ae4708AEA19d32226f` / `0xCd66a54f9777bD3eEB44DD9801CD310760C59B51` |
| tAAPLc / feed | `0xe619B21f2d13A7f7C6E5F420d5c4610d8d25Df8D` / `0xac815BEd59678ad74adD3a2fCB4F95b480a6970D` |
| tTSLAc / feed | `0x8B611615F931580398EB77c6aC9E49Ea16f4d835` / `0x4A4345d425eb09b1EbcD832040E2dE374Cfc5F2F` |

Version 1 (the first build, no calendar, StrikeBook `0xd40B2666EDC549a0Bfa720B64dD829140433855a`) and its demo are kept in [`deployed/base-sepolia-v1.json`](deployed/base-sepolia-v1.json) and [`deployed/demo-base-sepolia-v1.log`](deployed/demo-base-sepolia-v1.log). Its contracts still work but no longer match the code.

Demo settings: 2-minute minimum period and 1-minute minimum grace, so a default can be shown in minutes. Minimum down payments: NVDA 35%, TSLA 30%, AAPL 25%; price band 1%; cap 10,000 tUSDC per note. Test feeds mirror Base mainnet Chainlink (`script/post-prices.sh`, run at least daily); the demo's TSLA crash was set by hand and is marked in the log.

## Run

```bash
forge test                              # PlanBook: 78 unit and fuzz tests, 6 invariants
bash script/post-prices.sh              # refresh the Sepolia test feeds from mainnet
bash script/demo.sh                     # four plans, four endings (needs a fresh deployment for plan ids 1-4)
```

Keys live in `.env` and `keys/` (gitignored, test keys only).

## Mainnet market: AeroMarket

[`src/AeroMarket.sol`](src/AeroMarket.sol) buys Coinbase stock tokens through the Aero Slipstream USDC pools (tick spacing 10, USDC is token0 in all 12 checked on 26 Nov 2026). No admin; routes are fixed at deployment and must be the factory's canonical pool with at least 301 stored observations. Before every buy it refuses a Coinbase corporate-action pause, paused transfers, a pool that already moved in this second, and a spot more than 50 ticks (about 0.5%) dearer than the 5-minute TWAP. StrikeBook's Chainlink band (0.5% on mainnet) sets the minimum units on top. Checks and window come from LIUM Own's fork-tested PriceGuard.

```bash
FORK_TESTS=true forge test --match-path "test/fork/*"   # 14 tests on a Base mainnet fork (block 62,602,036, Thanksgiving 2026)
```

The fork tests buy real NVDAc, reject a same-second move and a 400k-USDC push (150k moved the pool 49 ticks, just inside the limit), reject a corporate-action pause and bad routes, and run PlanBook end to end on real pools and B20 transfers: a quote-signed open, payments, a payoff, a walk-away, a default settle, the per-stock cap, the corporate-action block and a real USDC permit.

## Market holidays: MarketCalendar

Chainlink's Coinbase equity feeds freeze on US exchange holidays but stay younger than the 25-hour limit (on Thanksgiving 2026 the NVDA feed was 16 hours old at 16:33 UTC). [`src/MarketCalendar.sol`](src/MarketCalendar.sol) lists scheduled closures, and StrikeBook treats them exactly like the weekend: no opening and no settling, while paying keeps working.

- Owned by the admin Safe. Each closure needs 48 hours' notice, lasts at most 2 days and cannot overlap another; closures starting in one 365-day bucket add up to at most 21 days, so the market can never be held shut. Removing a closure only reopens the market.
- [`script/Closures.sol`](script/Closures.sol) holds the 22 NYSE closures from 24 Dec 2026 to 25 Dec 2028 (NYSE calendar of 23 Dec 2025): a holiday runs 00:00 UTC to 01:00 UTC the next day; an early close runs from 1 p.m. ET. Thanksgiving 2026 and its early close are not listed (under 48 hours' notice on 26 Nov).
- Emergency closures announced less than 48 hours ahead cannot be listed and fall back to the 25-hour feed-age limit. The Safe must list each new NYSE calendar when it is published (usually in December).

## Base mainnet: test deployment (26 Nov 2026, block 62,622,738)

A capped test instance with real USDC and real Coinbase stock tokens, deployed by `script/DeployMainnetTest.s.sol` (now only in git history) from a fresh test key that is still the owner. Unaudited. All three contracts are Sourcify-verified; addresses in [`deployed/base-mainnet.json`](deployed/base-mainnet.json).

| Contract | Address |
|---|---|
| StrikeBook | `0x91c4BdfECcaB70B8608E1ad55B7502a87590b3cE` |
| AeroMarket | `0x2021ccFA97d34149dC2BC07C6F50408f6c267805` |
| MarketCalendar | `0x1bef51984182C993Ff4C1F3CaFA249D143E4df7c` (22 NYSE closures) |

11 stocks listed (0.5% band, 1,000 USDC per note); test bounds 1-hour period and 10-minute grace. Before public use: `setBounds(7 days, 3 days)`, then `transferOwnership` to the admin Safe and `acceptOwnership` from it. Thanksgiving 2026 and 27 Nov were too late to list: do not open or settle until US markets reopen on Mon 30 Nov 2026.

## Website

https://lium-strike.vercel.app (Vercel project `lium-strike`, source in [`web/`](web)): React and viem, reads Base mainnet and Base Sepolia (Arc testnet once deployed), and lets a wallet post and take notes, pay, pay off, walk away, settle and claim. Visitors from the US and UK are refused by `web/middleware.ts`. Regenerate addresses with `python3 web/scripts/gen.py` after a deployment, then `cd web && vercel deploy --prod`.

## Arc testnet

`script/DeployArc.s.sol` deploys the same stack settling in Arc's native USDC (`0x3600...`, 6 decimals); simulated on 26 Nov 2026. Arc has no equity feeds or tokenized stocks on testnet, so it uses the test venue. Fund the admin, noteholder and buyer keys at https://faucet.circle.com (20 USDC each), then deploy and run `NETWORK=arc-testnet bash script/demo.sh` (amounts are 1/200 of Sepolia's).

## Mainnet: production path

`script/DeployMainnet.s.sol` deploys AeroMarket (12 routes), MarketCalendar and StrikeBook (the last two owned by the admin Safe), from a Ledger, and prints the Safe transactions that list the 22 closures and 11 stocks (SPCX is routed but not listed). It checks the chain, that the owner is a contract and that the router's factory is Aero's. It was simulated on a Base fork on 26 Nov 2026; nothing was broadcast. Before production:

1. An external review, small caps (1,000 USDC per note in the script), and the admin Safe.
2. The Safe signs the printed closure transaction at least 48 hours before 24 Dec 2026 18:00 UTC, then the stock listings.
3. Legal: notes only to professional investors; buyers geofenced (no US persons).

Known design limits: the issuer can pause, blocklist or seize the pooled stock; the oracle can lag a fast drop when an owner walks away; noteholders receive stock, not USDC, on a default.
