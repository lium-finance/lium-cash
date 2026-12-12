# BasketBook version 3: deploy and switch over

Version 2 refuses a new plan while the US stock market is closed. Version 3 starts plans at all hours, weekends included. This page is the owner's runbook. Until its steps are done, the live contract is version 2.

## What version 3 changes

| | Version 2 (live) | Version 3 |
|---|---|---|
| New plan while the US market is closed | Refused (`MarketClosed`) | Starts, at the price the stock tokens trade at on Base |
| Price guard | Each stock at most 1% dearer than its official price | The same 1%, at all hours. While the market is closed, the official price is the last one published |
| Oldest official price accepted | 25 hours | 25 hours in market hours; 5 days while the market is closed (`CLOSED_FEED_AGE`) |
| Pay, pay off, stop, collect | All hours | All hours (unchanged: they read no price) |

Not changed: the fee and coupon rules, the keep rule, the quote format and its signer, the two baskets, the limits (750 USDC per plan, 1,500 USDC open per basket), AeroMarket, MarketCalendar, PlanBook.

What the customer sees at a weekend:

- A note on the basket page: the plan starts now, at the price the tokens trade at on Base, and only while each one is within 1% of its last official price.
- If a stock trades more than 1% above its last official price, the quote service refuses before any wallet step (`price_above_band`). If the price moves after the quote, the page says so and no USDC is paid. The service compares pool prices before the pool's fee (0.016% to 0.031% on 12 December 2026), so a stock that close under the limit passes the service and the purchase is still refused. No USDC is paid, and the page handles it as a price that moved.
- If a stock trades more than 1% below its last official price, the quote service refuses too (`price_unavailable`). This is the service's own limit, `QUOTE_MAX_POOL_DISCOUNT_BPS`, not the contract's.
- On Monday from 01:00 UTC the 25-hour rule is back. New plans wait until each stock's first new official price of the week. On Monday 30 November and Monday 7 December 2026 all seven feeds had published one by 01:02 UTC.

## Size and cost

- `BasketBook` runtime code: 24,247 bytes. The limit is 24,576.
- One wallet transaction batch from the deployer: the contract, two baskets, and the offer of ownership to the Safe. About 9 million gas, about 0.0001 ETH on Base. Version 1's deployment used 9.2 million gas and cost 0.000054 ETH.
- Two Safe transactions. Nothing else is deployed.

## Steps

Order matters. The Safe approves no USDC to version 3 before it owns version 3, and it takes version 2's allowance away in the same transaction that takes ownership.

### 0. Check version 2 is empty

```bash
cast call 0xA5dF5bF566685FD06a4b36F46e50cD0adf60F235 "planCount()(uint256)" --rpc-url https://mainnet.base.org
```

Expected: `0`. If it is not 0, stop: the site shows one contract's plans, so open version 2 plans need their own decision first.

Version 2 starts no plan while its market is closed: Saturday, Sunday, and Monday before 01:00 UTC (09:00 Singapore time). Do steps 1 and 2 inside that window and no plan can start on version 2 between this check and step 2. Outside it one can, so step 3 counts again.

### 1. Deploy (the deployer wallet)

From a clean checkout of the reviewed commit:

```bash
MAINNET_DEPLOYER_KEY=... OWNER_SAFE=<the Safe> QUOTE_SIGNER=<the quote signer> forge script script/DeployBasketBookMainnet.s.sol --rpc-url base --broadcast --skip test
```

`OWNER_SAFE` and `QUOTE_SIGNER` are the `pendingOwner` and `quoteSigner` in `deployed/base-mainnet-basketbook-v2.json`. The script prints `BasketBook (version 3) 0x...` and writes three files:

| File | What it is |
|---|---|
| `deployed/base-mainnet-basketbook-v3.json` | The address and settings |
| `deployed/base-mainnet-basketbook-v3-safe-1-ownership.json` | Safe file 1: `acceptOwnership()` on version 3, and `USDC.approve(version 2, 0)` |
| `deployed/base-mainnet-basketbook-v3-safe-2-allowance.json` | Safe file 2: `USDC.approve(version 3, 250 USDC)` |

The two Safe files are written only when the owner, the funder and the treasury are one Safe.

### 2. Safe file 1

In the Safe app: Apps, Transaction Builder, load `...-safe-1-ownership.json`, check it shows two calls, sign and execute.

### 3. Check before any USDC is approved

```bash
LIVE_BASKET_BOOK=<version 3> LIVE_OWNER_SAFE=<the Safe> LIVE_FUNDER_SAFE=<the Safe> LIVE_QUOTE_SIGNER=<the quote signer> REHEARSAL_BLOCK=0 FORK_TESTS=true forge test --match-test test_liveDeploymentMatchesTheScript -vv
```

Expected: `[PASS]`. It compares the live contract with a fresh run of the deploy script: code, owner, signer, funder, treasury, terms and both baskets. Then:

```bash
cast call <version 3> "owner()(address)" --rpc-url https://mainnet.base.org
```

```bash
cast call 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 "allowance(address,address)(uint256)" <the Safe> 0xA5dF5bF566685FD06a4b36F46e50cD0adf60F235 --rpc-url https://mainnet.base.org
```

Expected: the Safe, and `0`. Then count version 2's plans again:

```bash
cast call 0xA5dF5bF566685FD06a4b36F46e50cD0adf60F235 "planCount()(uint256)" --rpc-url https://mainnet.base.org
```

Expected: `0`. Every new plan pulls its funding from the Safe, so with the allowance at 0 version 2 can start no more plans and this count is final. If it is not 0, a plan started on version 2 after step 0: stop before step 5. The site and the keeper still point at version 2, so that customer can pay, pay off or stop as before. Step 5 would hide the plan from them.

### 4. Safe file 2

Load `...-safe-2-allowance.json`: one call, `approve` of 250 USDC to version 3. Sign and execute.

### 5. Point the site and the keeper at version 3

One small commit:

1. `web/api/_lib/own-deployed.ts`: the new address for chain 8453.
2. `keeper/baskets.json`: the same address under `books`.
3. The three new files in `deployed/`.

`web/api-tests/own-deployed.test.ts` fails until the three agree. Then deploy the site and upload the keeper. A setting wins over the committed address: if `OWN_BASKET_BOOK_ADDRESS` or `VITE_OWN_BASKET_BOOK` is set for the site, or `OWN_BASKET_BOOK_ADDRESS` for the keeper, change or remove it.

The site and the quote service tell the versions apart by reading `CLOSED_FEED_AGE()`, which only version 3 answers. The same build works with either address, so the site can be deployed before or after step 4.

## Rehearsal

`docs/lium-cash/fork-run-v3-weekend-2026-12-12.txt` is the record of these steps on private copies of Base taken on a Saturday, while the US market was closed:

1. The deploy script, then the two generated Safe files sent as written.
2. Three plans opened through the quote service's own code and the real pools.
3. A pool pushed above the band: the service refuses both baskets before any wallet step.
4. The web app in a real browser: the basket page shows the closed-market note, two plans start from the page, then a payment, a stop and a pay-off.

To repeat 1 to 3: start `anvil` as a fork of Base, run the deploy script against it with a throwaway key and the signer `web/scripts/fork-demo.ts` names, then run that script with `FORK_SAFE_FILES=../deployed/base-mainnet-basketbook-v3`. To repeat 4: the head of `web/scripts/fork-app.ts` says how. Afterwards delete the three `deployed/base-mainnet-basketbook-v3*.json` files and restore `broadcast/`: they hold the copy's address, not a real one.

## Risks to know

- **A pushed-up pool price.** At a weekend nobody arbitrages the pools against a moving official price. Someone can push a pool up to 1% above the last official price and sell into a new plan's purchase. The loss is at most 1% of that stock's share, and the launch limits cap it: 1,500 USDC of open funding per basket.
- **Stale official price.** At a weekend the official price is Friday's. News can move the real value more than 1% while the pools still sit inside the band. The plan then starts at a price the next market open may not confirm.
- The contract is new and not audited.
