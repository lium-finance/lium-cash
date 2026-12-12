# LIUM cash on Base mainnet: engineering plan

Draft of 27 Nov 2026. Product: buy now, pay later for Coinbase stock tokens, funded only by LIUM. Buyers see a stock, a price, a plan and dates; never notes, options or any instrument word. Design: Paper file "LIUM Strike web app" (pages "Desktop (buyer only)" and "Mobile (buyer only)"). Research and pricing: `own/research/2026-11-27-lium-funded-bnpl/` and the report https://claude.ai/artifact/QsDj3Wmy4YFpFBmQ2YD9bN.

Deadline that shapes scope: Base Stocks Maxxing submission, 12 Dec 2026 23:59 UTC (15 days).

## 1. What exists

| Piece | State |
|---|---|
| `src/StrikeBook.sol` | Two-sided: makers post fixed-size offers (escrowed principal), buyers take one whole. Pay, pay off, walk away, settle at the Chainlink price, 7-day no-price fallback, pull-based `claim`. 52 offline checks (unit, fuzz, invariant) and 11 Base fork tests pass. |
| `src/AeroMarket.sol` | No-admin adapter that buys Coinbase stock tokens through the Aero Slipstream USDC pools, with pause, same-second and TWAP guards. Fork-tested. |
| `src/MarketCalendar.sol` | Safe-owned NYSE closures (22 listed to Dec 2028). |
| Base mainnet test deployment | StrikeBook `0x91c4…b3cE`, owner = a hot test key, 11 stocks, 1-hour period bounds. No plans opened. |
| `web/` | React + viem dapp in the old two-sided LIUM look, live at lium-strike.vercel.app. To be replaced. |

## 2. What changes for a one-sided product

LIUM is the only funder, so the buyer must be able to open a plan of any size and term without anyone posting an offer first, and LIUM must price each plan per stock and per day (one flat rate lets buyers pick the cheapest risk).

### 2.1 Contract: `PlanBook` (new deployment; StrikeBook stays as the test instance)

Rename for the new deployment: "Strike" is an options term and must not appear on Basescan for this product. `PlanBook` is StrikeBook plus:

1. **Signed quotes.** `openPlan(Quote q, bytes sig, uint256 maxDown, uint256 minUnits)` where
   `Quote = {buyer, stock, principal, downBps, ratePpb, feeBps, periods, period, grace, expiry, nonce}`, EIP-712 signed by `quoteSigner`.
   - Checks: signer, `msg.sender == q.buyer`, `block.timestamp <= q.expiry`, nonce unused (per-buyer bitmap), stock enabled, the same term bounds and underwater check as today, plus the per-stock cap (below).
   - Funding: pulls `principal` from `funder` (LIUM's treasury Safe) with `transferFrom`; the Safe's USDC allowance to PlanBook is the global exposure cap.
   - `noteholder` field becomes `funder` (stored per plan, so rotating the treasury never strands claims).
   - Optional opening fee `feeBps` of the position, paid by the buyer at open to `funder`; 0 at launch. The quote server includes it in the APR it shows.
2. **Remove maker offers** (`createOffer`, `cancelOffer`, offer storage). One path to open a plan keeps the attack surface small.
3. **Per-stock book caps.** `StockConfig.maxOpen` (USDC principal outstanding per stock) and `openPrincipal[stock]`, raised on open and lowered by principal repaid, paid off or settled. Caps start at 25% of the USDC side of each stock's deepest pool (NVDA $216k … CRCL $28k; total about $0.76M).
4. **Admin, all `onlyOwner` (the admin Safe):** `setQuoteSigner`, `setFunder`, `setStock` (as today plus `maxOpen`), `setBounds`, `pause`. Pausing stops new plans only.
5. **One-transaction actions.** `openPlanWithPermit`, `payWithPermit`, `payoffWithPermit` using USDC's EIP-2612 permit, so a buyer signs once instead of approve + call. Smart-wallet users get the same through batched calls.
6. **Everything else unchanged:** amortising instalments, pay off = balance plus one period's interest, walk away and default settle at the Chainlink price (LIUM takes units worth what is owed, buyer keeps the rest), pull-based `claim`, MarketCalendar, AeroMarket guards, `renounceOwnership` disabled. No-price settlement waits until the plan is past `FALLBACK_DELAY` (7 days after default) and the feed is older than `FEED_DEAD_AGE` (30 days).

Production bounds: 30-day period, 3-day grace minimum (`setBounds(30 days, 3 days)`); terms 3 or 6 periods.

### 2.2 Quote service (`quote/`, Vercel serverless functions in the same project)

- `GET /api/menu`: per stock and term, today's down payment and rate (the 12% menu, recomputed daily).
- `POST /api/quote {buyer, stock, amountUsd, term}`: returns a signed quote valid 120 seconds.
- Before signing, it refuses: geo-blocked IPs (Vercel geolocation, as `middleware.ts` does today), buyers without a Coinbase Verified Account and Verified Country attestation on Base (EAS), countries on the block list, amounts above the per-plan cap ($1,000 at launch), and stocks whose remaining `maxOpen` is too small.
- Pricing job (daily cron): pulls 30-day and 3/6-month implied vols (Nasdaq option chains), runs the `menu.py` model (month one at the 30-day put vol, forward vols after, 5% exit cost, 4.3% funding, quote = break-even + 3%, APR cap 12%), writes `menu.json`. If the job fails, the last menu stays valid for 48 hours, then quotes stop.
- Signer: an AWS KMS secp256k1 key in production (the LUSG oracle plan already uses KMS); an env key on testnet. Compromise is bounded by the per-plan cap, `maxOpen`, the Safe allowance, on-chain term bounds and the owner's `setQuoteSigner` / `pause`.

### 2.3 Web app (`web/`, rebuilt from Paper)

- Export each Paper artboard with `get_jsx` + `get_computed_styles`; rebuild as React components (no inline styles left in the export; tokens in CSS variables).
- Screens: pick a stock, set your plan, your plan, walk away sheet, your plans home, plus the states board (notices, banners, plan endings, empty and blocked).
- Wallets: Coinbase Smart Wallet / Base Account first (passkeys, batched calls), injected wallets second. viem + wagmi.
- Gas: sponsored with the Coinbase Developer Platform paymaster for PlanBook calls only.
- Reads: PlanBook views, Chainlink feeds, and a small indexer (events from `deployBlock`) for "your plans".
- Copy rules: dollars first, worst case beside every button that creates risk, no instrument words, disclosure under every price (APR, total payable, worked example, "borrowing money costs money").

### 2.4 Operations (`keeper/`, Railway worker)

- Settles plans past grace (anyone can; LIUM runs it so defaults are not left open over a price move).
- Claims stock LIUM receives and either holds it or, once LIUM is a vested Coinbase holder, redeems it (0.05% fee).
- Sends reminders 3 days and 1 day before each due date (email or Telegram, only for buyers who opt in).
- Posts a daily book report: open principal per stock vs `maxOpen`, plans in grace, delivered stock.

## 3. Deployment

| Step | Where | Owner / signer |
|---|---|---|
| PlanBook + MarketCalendar (reuse AeroMarket) | Base Sepolia (OracleMarket test venue), then Base mainnet | Testnet: test keys. Mainnet: admin Safe owns; funder = treasury Safe; quote signer = KMS key |
| Quote service + web | Vercel project (rename lium-strike → lium-cash; domain lium.cash once bought) | — |
| Keeper | Railway (ask before creating) | keeper key with no special rights |
| Verification | Sourcify + Basescan | — |

Mainnet launch is invite-only and capped: $1,000 per plan, Safe allowance $10,000 total to start, US and UK blocked, Coinbase-verified wallets only. Marketing to the public waits for the entity and licence answer (research report, "Marketing").

## 4. Tests

- Unit and fuzz for the quote path: bad signer, wrong buyer, expired, reused nonce, fee and down bounds, underwater check, `maxOpen` accounting through pay, pay off, settle and fallback, permit variants, funder rotation.
- Invariants: PlanBook's USDC balance equals the sum of USDC claimable (no escrow any more); stock balance per token equals locked units plus stock claimable; `openPrincipal[stock]` equals the sum of active plans' outstanding principal.
- Fork tests on Base mainnet: quote-signed open buying real NVDAc through AeroMarket, pay, pay off, walk away, default settle, cap hit.
- Quote service: unit tests for pricing (against `menu.py` outputs), signing (signature recovers in Foundry), refusal rules.
- Web: Playwright smoke on Base Sepolia: open, pay, pay off, walk away.

## 5. Phases

| Dates | Deliverable |
|---|---|
| 28 Nov to 2 Dec | PlanBook + tests + fork tests; quote service with env signer; deploy to Base Sepolia |
| 2 Dec to 6 Dec | /design-consultation (D14), then web rebuilt from Paper against Sepolia; keeper (settle, buyer and Safe claimFor sweeps, opt-in reminders per D10) |
| 6 Dec to 9 Dec | Internal review (two independent reviewers), fixes; Base mainnet capped deploy (deployer-owned for the demo, Safe handover after) |
| 9 Dec to 12 Dec | Demo video, build-in-public posts, Stocks Maxxing submission |
| After | Safe ownership, KMS signer, Coinbase Verifications gating on, external audit, Coinbase vesting, licence path, caps raised |

## 6. Open decisions

1. Opening fee: 0% (interest only, thinner margin) or 1% (APR 17–24% shown)?
2. Gating at launch: Coinbase Verifications required, or allowlist by hand for the hackathon?
3. Mainnet owner for the demo: deployer key (fast) or the admin Safe from day one?
4. Contract name on Basescan: `PlanBook` or something else.
5. Keeper on Railway (needs your go-ahead to create a service).

## 7. Risks

- Lending to retail is credit in most markets: mainnet stays invite-only until counsel answers.
- Thin pools: a cluster of defaults leaves LIUM holding stock it cannot sell quickly (`maxOpen` bounds it; vesting fixes it).
- Coinbase can freeze, pause or block tokens and holders; a frozen plan cannot settle (settling without a price needs the feed older than `FEED_DEAD_AGE`, 30 days, and the plan past `FALLBACK_DELAY`, 7 days after default).
- Signer key compromise: bounded by caps, allowance and `pause`, not prevented.
- Thanksgiving-style unlisted closures: the 25-hour feed-age limit is the backstop.

## Decisions

One line each. These are the choices that still bind the product.

- **D1** The keeper is a Railway service: settle past grace, `claimFor`, opt-in reminders.
- **D2** A CDP paymaster sponsors PlanBook calls for smart accounts, and every app transaction carries a Builder Code.
- **D3** Pricing is a daily automated job.
- **R5** One owner-set funder. A notes vault, if built later, plugs in with `setFunder`.
- **R6** The quote may carry `feeBps`. Launch is 0%.
- **R7** A quote requires a Coinbase Verified Account and an allowed Verified Country.
- **R8** The admin Safe owns PlanBook on mainnet from deployment.
- **R9** Pay, payoff, settle and claim assertions stay. Setup moved from offers to quotes.
- **R10** `claimFor(account, token)` pays that account only.
- **R11** `menu.py` runs on the Railway keeper, publishes `menu.json`, and quotes stop when it is over 48 hours old.
- **R12** `planIdsOf(owner)` is stored on chain.
- **R13** `settleWithoutPrice` needs `FALLBACK_DELAY` (7 days after default) and a dead feed. `FEED_DEAD_AGE` is 30 days, with or without a pause. On chain (PR #9). The keeper alerts once and does not send it.
- **R14** `settle` and walk-away revert during a corporate-action pause. Pay and payoff do not.
- **R15** Envelope: 1-6 periods, period exactly 30 days, grace 3-7 days, rate 5,000,000-20,000,000 ppb (0.5-2%), fee at most 200 bps.
- **R16** `maxOpen` counts open principal plus the funder's holdings of that stock at the open price.
- **R17** The capped launch also requires an invite code redeemed to the wallet. *Changed 13 Dec 2026 by the owner: no invite is needed to buy. `REQUIRE_INVITE` is off by default and can be switched back on. The other limits in this plan (the $1,000 cap, the US and UK block, the Coinbase check) are unchanged.*
- **R18** Geo-block covers new plans only. Pay, payoff, walk away and claim work from anywhere.
- **C2** The quote service reads `quoteDown` and `instalmentFor` from PlanBook.
- **F3** Base Verify on-chain gating is Sepolia-only.
- **F8** Product docs are at docs.lium.cash.
- **Hardening** On chain in the Base mainnet PlanBook (PR #9): `disableSequencerCheck` and `disableRegistryCheck` switch those checks off, one way. The owner cannot point either at a new address.
- **Design D3** Shared routes and one checkout. A confirmed plan opens `/plans/:id`. A wallet with open plans lands on `/plans`.
- **Design D4** After connect: invite, Coinbase check, acknowledgement. That sheet does not gate `/plans`.
- **Design D5** A refusal disables only the action it affects.
- **Design D6** The signed quote is fetched when Pay is pressed. A moved price must be confirmed again. No countdown.
- **Design D7** The screen states the real signature count, checks balances, and asks before a user-paid network fee.
- **Design D8** Smart wallets batch `claim` into the closing payment. The keeper calls `claimFor` otherwise. Copy goes from "Sending" to "In your wallet".
- **Design D9** Walk away names the stock the buyer receives, including when they receive none.
- **Design D10** Reminders are opt-in email or Telegram, 3 days and 1 day before due, stored off chain, sent by the keeper.
- **Design D11** Instrument Serif, Inter and Geist Mono stay.
- **Design D12** The current wording stays. Counsel settles the credit contradiction before public marketing.
- **Design D13** No motion beyond a 150 ms press and the sheet slide.
- **Design D14** The design system is `docs/lium-cash/DESIGN.md`.
- **Design D15** WCAG 2.2 AA. Phone 390, tablet 768, desktop 1280+.
- **Design D16** Amount chips $100 / $250 / $500 / $1,000, plus a typed amount, from $50 up to the lower of $1,000 and the stock's remaining room.

## Amended plan (accepted in review, supersedes §2-§3 where they differ)

Contract `PlanBook` (git mv from StrikeBook, edited in place):
- Signed EIP-712 quotes bound to the buyer, chain and contract; per-buyer nonce bitmap; expiry; `quoteSigner` set by the owner.
- Funder = one owner-set address (treasury Safe now; a notes vault later via `setFunder`); principal pulled with `transferFrom`.
- `feeBps` supported in the quote, 0% at launch.
- Owner-set term envelope: 1-6 periods, period exactly 30 days, grace 3-7 days, rate 5,000,000-20,000,000 ppb a period (0.5-2%), fee 0-200 bps (R15).
- Per-stock cap: outstanding principal plus the value of the funder's holdings of that stock (wallet balance plus claimable) at the open price must stay within `maxOpen` (R16).
- `settle` and walk-away revert during Coinbase's corporate-action pause (R14).
- `claimFor(account, token)` pays an account its own balance (R10); `planIdsOf(owner)` (R12); permit variants with try/catch permit.
- Offers removed; `noteholder` renamed `funder`. Existing pay/payoff/settle/claim assertions kept as the regression contract (R9).
- Admin Safe owns from mainnet deployment (R8).
- On chain in the Base mainnet PlanBook deployed by PR #9 (7 Dec 2026):
  - `settleWithoutPrice` needs the plan past `FALLBACK_DELAY` (7 days after default) and a dead feed: last update older than `FEED_DEAD_AGE` (30 days), answer <= 0, a future update, or the call reverts. The same 30 days with or without a pause (R13).
  - The owner can switch off the sequencer uptime check and the oracle registry check (`disableSequencerCheck`, `disableRegistryCheck`), one way. Both addresses were fixed at deployment before, so a registry Coinbase retired would have locked every open plan's stock while the price feeds kept updating. The owner cannot set either to a new address: that would let it point a check at a contract that blocks `settle` and walk-away (the user's decision, 7 Dec 2026).
  - What this changes in "admin cannot reprice a plan": the owner still cannot change a plan's price feed, feed age, terms, balance or units, and cannot block `settle` or walk-away. It can now, for open plans too, switch off the corporate-action check (R14) and the sequencer check, so `settle` would accept the feed's price during a Coinbase pause or just after a sequencer outage. A check switched off stays off in that PlanBook. Paying, paying off and claiming never use them.

Quote service (Vercel): refuses on geo (landing, picker and quote API only, R18), missing invite code (R17), missing Coinbase Verified Account or allowed Verified Country (R7), market closed, stale menu (over 48 h), cap. Reads `quoteDown` and `instalmentFor` from the contract (C2).

Web: wagmi + viem, Coinbase Wallet SDK smart accounts first; CDP paymaster for smart accounts (policy allows USDC approve and PlanBook calls); Builder Code via `ox/erc8021` on every transaction (registered on Base Dashboard by the user); servicing screens reachable from any country.

Railway service (created with the user's OK): keeper (settle past grace, `claimFor` sweeps into the Safe and to buyers with claimable stock (design D8), opt-in reminders 3 days and 1 day before each due date (design D10), alerts) and the daily Python pricing job publishing `menu.json` to Vercel Blob (R11).

Web amendments (design D3-D16) are in the decision index and supersede §2.3 where they differ.

Rate convention (decided 30 Nov 2026): "12% APR" is exact. Each 30-day period charges 12% x 30/365 = 0.98630137% of what is owed, not 1%. PlanBook's rate field cannot be whole basis points (98.63 bps); store the per-period rate in parts per billion (9,863,014). The envelope rate is 5,000,000-20,000,000 ppb (0.5-2% a period). The quote service and `menu.py` must use the same per-period rate. Worked example: $1,000 NVIDIA, Pay in 6, 35% down: $350 today, 6 payments of $112.11 (last $112.07), interest $22.62, total $1,022.62, pay off after the first period $656.41. DESIGN.md and its preview were updated to these numbers on 30 Nov; the Paper screens still show the 1% figures ($112.16, $22.94, $656.50) and need them.

Funding decision (30 Nov 2026, user): treasury first.
- **Funder:** the LIUM treasury Safe is PlanBook's funder (`setFunder`). Its USDC allowance to PlanBook is the launch limit ($10,000), raised by the Safe as stock caps allow.
- **Investor notes (LIUM Plan Notes):** paused. There is no notes vault and no investor docs space. The model and term sheets stay in own/research/2026-11-30-investor-notes.
- **Idle cash:** USDC not yet out in plans may earn about 4.3% elsewhere. The allowance must always be backed by USDC actually sitting in the Safe, or plan openings revert.
- **Top-up option:** if the treasury holds BTC, borrow USDC on Morpho cbBTC/USDC on Base (4.97% on 30 Nov, liquidated at 86% of the BTC's value). It is the cheapest extra funding, and it adds liquidation risk on that BTC.
- **When to revisit outside money:** once the book outgrows the treasury's allocation and there are 6-12 months of loss data. Then compare a credit line under about 8% with LIUM taking first loss (Wildcat or Credit Coop), the Aave V4 Coinbase Stocks hub (needs a PlanBook redesign; only 50%-down plans fit), and the notes. Research: own/research/2026-11-30-investor-notes/funding_providers.md.

Docs at docs.lium.cash (F8): product, risks, fees, how settlement works, operations runbook (Safe allowance top-ups, signer rotation, pause).

## NOT in scope
- Notes vault and investor notes: modelled 30 Nov 2026, then paused by the treasury-first decision; they would plug in through `setFunder` (R5).
- KMS quote signer: env key at launch, bounded by on-chain envelope and caps; KMS before public launch.
- External audit, Coinbase vesting, licence path: before raising caps or public marketing.
- (Moved into scope by design D10: opt-in email/Telegram reminders ship in this build.)
- Base Verify onchain gating: Sepolia-only today (F3).
- Pooled basket plans (one plan secured by several stocks): modelled 30 Nov 2026 in own/research/2026-11-30-baskets; the user decided after launch. Pooled MEGA5 at 25% down first, with the audit. A bundle of single-stock plans opened in one click needs no contract change.

## What already exists
- src/StrikeBook.sol pay/payoff/settle/claim and maths (reused in place); src/AeroMarket.sol and the deployed mainnet AeroMarket (reused, immutable); src/MarketCalendar.sol (reused); OZ `EIP712`, `ECDSA`, `SignatureChecker` in lib/ (reused); `own/research/2026-11-27-lium-funded-bnpl/menu.py` (reused by the pricing job); web/scripts/gen.py and web/middleware.ts (reused, matcher narrowed).

## Failure modes
| New path | Realistic failure | Covered by | User sees |
|---|---|---|---|
| Quote API | signer env key leaks | term envelope, caps, Safe allowance, setQuoteSigner, pause | nothing; LIUM rotates the key |
| Pricing job | Nasdaq blocks cloud IPs | 48 h staleness refusal + alert | "Prices are updating, try again later" |
| Paymaster | policy budget exhausted | fallback to user-paid gas | message asking for a little ETH |
| Keeper | Railway down over a weekend | anyone can settle; cap bounds exposure; alert | nothing |
| Settlement | corporate-action pause | R14 revert, retry after | "Settlement waits until the stock's corporate action finishes" |
| Fallback | feed dead | `FEED_DEAD_AGE` 30 days, and `FALLBACK_DELAY` 7 days after default | plan shows "waiting for a price" |
No critical gaps (every path has handling and a visible state).

## Worktree parallelization strategy
| Step | Modules touched | Depends on |
|---|---|---|
| PlanBook + tests | src/, test/ | — |
| Deploy scripts | script/, deployed/ | PlanBook |
| Quote service | web/api/ (new) | PlanBook ABI |
| Pricing + keeper | keeper/ (new) | PlanBook ABI |
| Web app | web/src/ | PlanBook ABI, quote API contract |
| Docs site | docs-site/ (new) | — |
Lane A: PlanBook -> deploy scripts. Lane B (after the ABI is fixed): quote service, keeper, web in parallel. Lane C: docs any time. Conflict flag: web/ is shared by the quote API and the app; keep the API under web/api/.

## Implementation Tasks
- [ ] **T1 (P1, human: ~3d / CC: ~3h)** contracts: PlanBook quote path, funder, envelope, caps with held stock, claimFor, planIdsOf, permit variants (R5-R16). Files: src/PlanBook.sol, src/interfaces/. Verify: forge test.
- [ ] **T2 (P1, human: ~1d / CC: ~1h)** contracts: settlement guards R13/R14. Files: src/PlanBook.sol. Verify: new tests + updated test_settleWithoutPrice_paths.
- [ ] **T3 (P1, human: ~2d / CC: ~2h)** tests: regression contract R9, quote-path, invariants, fork test on real NVDAc. Files: test/. Verify: forge test; FORK_TESTS=true forge test --match-path "test/fork/*".
- [ ] **T4 (P1, human: ~1d / CC: ~1h)** quote service with refusal rules R7, R17, R18, A3. Files: web/api/. Verify: unit tests; signature recovers in Foundry.
- [ ] **T5 (P2, human: ~1d / CC: ~1h)** Railway keeper + pricing job R10, R11. Files: keeper/. Verify: dry run on Sepolia.
- [ ] **T6 (P1, human: ~3d / CC: ~3h)** web rebuilt from Paper with paymaster and Builder Code. Files: web/src/. Verify: Playwright on Sepolia.
- [ ] **T7 (P2, human: ~1d / CC: ~1h)** docs site for docs.lium.cash (F8). Files: docs-site/. Verify: build and preview.

## Design implementation tasks
- [ ] **DT1 (P1, human: ~4h / CC: ~1h)** Paper and web: split the desktop page into routes, add the shared nav and smart landing, make the hero card non-clickable, remove Arc testnet, add "Have a plan? Manage it". Source: D3, R18. Files: Paper file, web/src/, web/middleware.ts. Verify: Playwright, where a US-geo request to /plans/:id loads and / is blocked.
- [ ] **DT2 (P1, human: ~1d / CC: ~1.5h)** Access checklist sheet (invite, Coinbase check, acknowledgement). Source: D4, R7, R17. Files: Paper, web/src/, web/api/. Verify: unit tests for the three outcomes; a wallet change re-runs the check.
- [ ] **DT3 (P1, human: ~4h / CC: ~1h)** Inline refusal and loading states per design D5. Source: D5, A5, R14. Files: Paper states board, web/src/. Verify: Playwright with mocked menu age, cap, pause and API down; Pay stays enabled during a pause.
- [ ] **DT4 (P1, human: ~2h / CC: ~30m)** Quote fetched on Pay, "Price updated" re-confirm, allowance before the quote for EOAs. Source: D6. Files: web/src/. Verify: a test where the quote changes between the estimate and Pay.
- [ ] **DT5 (P1, human: ~1d / CC: ~1.5h)** Wallet path notices (1 vs 2 signatures, balance checks, sponsor-empty fee ask, pending, rejected, confirmed -> Your plan). Source: D7. Files: Paper, web/src/. Verify: Playwright with a smart wallet and an injected EOA on Sepolia.
- [ ] **DT6 (P1, human: ~1d / CC: ~1h)** Delivery: batched claim for smart wallets, keeper buyer `claimFor` sweep, "Sending" / "In your wallet" / "Collect now" states. Source: D8, R10. Files: keeper/, web/src/, Paper. Verify: Sepolia run where an EOA payoff is claimed by the keeper within 10 minutes.
- [ ] **DT7 (P1, human: ~2h / CC: ~20m)** Walk-away sheet: stock-first wording, underwater variant, desktop dialog. Source: D9. Files: Paper, web/src/. Verify: a fixture with the stock worth less than owed shows the nothing-back copy.
- [ ] **DT9 (P1, human: ~2d / CC: ~4h)** Opt-in email/Telegram reminders, 3 days and 1 day before due. Source: D10. Files: web/api/reminders, keeper/, web/src/, Paper. Verify: a test send on Sepolia; unsubscribe and delete work; no contact data on chain.
- [x] **DT10 (P1, human: ~4h / CC: ~1h)** (done 30 Nov 2026: docs/lium-cash/DESIGN.md written and approved; preview at docs/lium-cash/design-preview/index.html; Paper tokens still to add once Paper reconnects) Run /design-consultation with the fixed inputs and write DESIGN.md, Paper tokens and CSS variables. Source: D14. Files: docs/lium-cash/DESIGN.md, Paper, web/src/styles. Must run before T6. Verify: no raw hex values in web/src outside the tokens file.
- [ ] **DT11 (P1, human: ~3h / CC: ~1h)** WCAG 2.2 AA baseline and the three screen sizes. Source: D15. Files: Paper, web/src/. Verify: axe in Playwright, keyboard-only checkout, 44 px targets at 390 px.
- [ ] **DT12 (P1, human: ~2h / CC: ~45m)** Amount control: chips plus a typed amount, clamped to the cap and the stock's room, min $50. Source: D16. Files: Paper, web/src/, web/api/quote. Verify: unit tests for the clamp; $2,500 is impossible.
- [ ] **DT13 (P2, human: ~15m / CC: ~5m)** Terms box neutral border (superseded by DT2 if the box is removed). Source: owner's red rule. Files: Paper.

