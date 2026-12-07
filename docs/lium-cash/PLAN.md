# lium.cash on Base mainnet: engineering plan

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
   `Quote = {buyer, stock, principal, downBps, rateBps, feeBps, periods, period, grace, expiry, nonce}`, EIP-712 signed by `quoteSigner`.
   - Checks: signer, `msg.sender == q.buyer`, `block.timestamp <= q.expiry`, nonce unused (per-buyer bitmap), stock enabled, the same term bounds and underwater check as today, plus the per-stock cap (below).
   - Funding: pulls `principal` from `funder` (LIUM's treasury Safe) with `transferFrom`; the Safe's USDC allowance to PlanBook is the global exposure cap.
   - `noteholder` field becomes `funder` (stored per plan, so rotating the treasury never strands claims).
   - Optional opening fee `feeBps` of the position, paid by the buyer at open to `funder`; 0 at launch. The quote server includes it in the APR it shows.
2. **Remove maker offers** (`createOffer`, `cancelOffer`, offer storage). One path to open a plan keeps the attack surface small.
3. **Per-stock book caps.** `StockConfig.maxOpen` (USDC principal outstanding per stock) and `openPrincipal[stock]`, raised on open and lowered by principal repaid, paid off or settled. Caps start at 25% of the USDC side of each stock's deepest pool (NVDA $216k … CRCL $28k; total about $0.76M).
4. **Admin, all `onlyOwner` (the admin Safe):** `setQuoteSigner`, `setFunder`, `setStock` (as today plus `maxOpen`), `setBounds`, `pause`. Pausing stops new plans only.
5. **One-transaction actions.** `openPlanWithPermit`, `payWithPermit`, `payoffWithPermit` using USDC's EIP-2612 permit, so a buyer signs once instead of approve + call. Smart-wallet users get the same through batched calls.
6. **Everything else unchanged:** amortising instalments, pay off = balance plus one period's interest, walk away and default settle at the Chainlink price (LIUM takes units worth what is owed, buyer keeps the rest), 7-day fallback, pull-based `claim`, MarketCalendar, AeroMarket guards, `renounceOwnership` disabled.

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
- Coinbase can freeze, pause or block tokens and holders; a frozen plan cannot settle (the 7-day fallback only covers a dead feed).
- Signer key compromise: bounded by caps, allowance and `pause`, not prevented.
- Thanksgiving-style unlisted closures: the 25-hour feed-age limit is the backstop.

## Review: /plan-eng-review, 27 Nov 2026

Target: `docs/lium-cash/PLAN.md` (this file). Report file: this file. The plan text above is the original proposal.

### Scope record (Scope Challenge B)

feature answers: D1 keeper = Railway service now (user answer, 27 Nov); D2 paymaster = include a CDP paymaster now, plus a Base Builder Code on every transaction (user answer, 27 Nov); D3 pricing = automate now (user answer, 27 Nov); structure: D4 = no option picked; the user asked for production-grade contracts built to current best practice using docs.base.org (incl. its MCP and AI-agent resources), OpenZeppelin skills and ethskills.com; read as leaving the arrangement to the reviewer, so the recommended smaller arrangement is applied (git mv StrikeBook.sol to PlanBook.sol, edit it and its tests in place; old deployments stay in deployed/ and git history), flagged to the user for override.
accepted scope: the plan as written, plus: Railway keeper service (settle, claim; reminders later) created with the user's OK at creation time; CDP paymaster for PlanBook calls (CDP account created by the user or with the user's OK); Builder Code attribution on all app transactions; automated daily pricing job; production-grade contract practices per the named resources.
pending remedies: none yet (Scope Challenge C findings follow).

### Scope Challenge A: findings (no approval needed, factual corrections and approved scope)

- F1 [P2] (confidence 9/10) plan §2.3: CDP Paymaster sponsors only ERC-4337 smart accounts (Coinbase Wallet SDK `@base-org/account`); injected EOAs still pay their own gas. Source: docs.base.org/specifications/transactions/network-fees.md "Paying Gas Without ETH". Disposition: amend §2.3 under approved D2 scope.
- F2 [P2] (confidence 9/10) plan §2.3: Builder Code needs the project registered on Base Dashboard (dashboard.base.org) to get a `bc_...` code; apply with `Attribution.toDataSuffix` from `ox/erc8021` on the viem wallet client, and per call with wagmi (wagmi's `createConfig` dataSuffix does not reach connected wallets, wagmi issue #5248). Source: docs.base.org/specifications/builder-codes/for-app-developers.md lines 14-30. Disposition: amend under approved D2 scope; registration is the user's action.
- F3 [P2] (confidence 9/10) plan §2.2: Base Verify onchain gating runs on Base Sepolia only ("not deployed on Base mainnet"), so mainnet gating stays on Coinbase Verifications (EAS) checked by the quote server. Source: docs.base.org/sdks/base-verify/verify-users-onchain.md line 17. Disposition: factual note.
- F4 [P3] (confidence 9/10) plan §2.3: OnchainKit is retired and Base App is now Coinbase Wallet; build with wagmi + viem, list the app on Base Dashboard. Source: docs.base.org/sdks/migrated-products.md. Disposition: factual note.
- F5 [P1] (confidence 8/10) plan §2.1 item 5: permit-based entry points must tolerate a front-run permit (call `permit` in try/catch and proceed if the allowance is already enough); EIP-712 domain must include chain id and contract address (OZ `EIP712` does); quotes bind the buyer. Covered by the user's "production level, best practices" instruction; common work.
- F6 [P2] (confidence 7/10) plan §2.3: the ERC-8021 suffix is appended after ABI data; PlanBook must not check `msg.data.length`, and signatures are over typed data, so the suffix is harmless. Add one test that calls `openPlan` with the suffix appended.
- F7 [P1] (confidence 9/10) user's ask of 27 Nov not in the plan: investor notes that people invest in directly (pending D5 below).
- F8 [P2] (confidence 9/10) user's ask of 27 Nov not in the plan: all docs at docs.lium.cash. Exact user instruction; add a docs site (`docs/` source, deployed to docs.lium.cash once the domain is bought). Disposition: accepted by the user's instruction.

## Decision ledger

### R5: Funding source for plans (investor notes)
Finding: F7, P1, confidence 9/10, plan §2.1 item 1 ("pulls principal from funder (LIUM's treasury Safe)"), reviewer: Claude.
Plan baseline: funder = LIUM treasury Safe; investor notes not in the plan.
Runtime evidence: StrikeBook today takes principal from each offer's maker (src/StrikeBook.sol:355); no notes vault exists.
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R5 notes in this build | not planned | funder stays one address set by the owner; any contract with an allowance can be the funder later; notes vault designed in its own plan after the note modelling | build a notes vault (investors deposit USDC, receive note tokens, vault funds plans) in this plan |
Question D5: Should investor notes be built into this mainnet build, or plug in next through the funder address?
Header: Notes vault
Options:
A) Plug in next (recommended)
Keep one funder address (Safe now); a notes vault built after the modelling can become the funder with setFunder, no PlanBook change. (human: ~0 now / CC: 0 now)
B) Build it now
Add a notes vault contract, note token, deposits and redemptions to this build before 12 Dec. (human: ~1-2 weeks / CC: ~1 day plus review)
State: approved
Actual answer: A) Plug in next (recommended), user answer of 27 Nov 2026 (AskUserQuestion D5-D8)
Accepted scope: funder stays one owner-set address (treasury Safe now); notes vault gets its own plan after the note modelling and plugs in via setFunder; no vault in this build
History: none

### R6: Opening fee
Finding: plan §6 open decision 1; economics in research (econ.py, sensitivity2.py), reviewer: Claude.
Plan baseline: `feeBps` in the quote, 0 at launch.
Runtime evidence: none (new field).
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R6 fee at launch | 0%, field supported | field supported, launch at 0%, revisit before public launch | field supported, launch at 1% (APR shown 17-24%) |
Question D6: Launch with no opening fee, or 1%?
Header: Opening fee
Options:
A) 0% at launch (recommended)
The contract supports a fee; launch at 0% for the demo and early users, decide before public launch. (human: 0 / CC: 0)
B) 1% from day one
Every plan pays 1% of the position at open to LIUM; shown APR rises to 17-24%. (human: ~1 hour copy / CC: ~10 min)
State: approved
Actual answer: A) 0% at launch (recommended), user answer of 27 Nov 2026 (AskUserQuestion D5-D8)
Accepted scope: contract supports feeBps in the quote; launch at 0%; decide before public launch
History: none

### R7: Who can get a quote at launch
Finding: plan §6 open decision 2, reviewer: Claude.
Plan baseline: Coinbase Verified Account + Verified Country required by the quote server.
Runtime evidence: none.
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R7 gating | Coinbase Verifications | Coinbase Verifications (EAS on Base) checked by the quote server, plus geo-block | a hand-kept allowlist of invited wallets, plus geo-block |
Question D7: Gate quotes with Coinbase Verifications or a hand allowlist?
Header: Gating
Options:
A) Coinbase Verifications (recommended)
Quote server requires Verified Account and an allowed Verified Country on Base; your stated preference from LUSG. (human: ~1 day / CC: ~1 hour)
B) Hand allowlist
Only wallets you add can get quotes; fastest for an invite-only demo. (human: ~2 hours / CC: ~15 min)
State: approved
Actual answer: A) Coinbase Verifications (recommended), user answer of 27 Nov 2026 (AskUserQuestion D5-D8)
Accepted scope: quote server requires Coinbase Verified Account and an allowed Verified Country attestation on Base (EAS), plus geo-block
History: none

### R8: Mainnet owner at launch
Finding: plan §3 and §6 open decision 3, reviewer: Claude.
Plan baseline: deployer key owns for the demo, Safe handover after.
Runtime evidence: the current mainnet test StrikeBook is owned by a hot deployer key (deployed/base-mainnet.json).
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R8 owner | deployer key, Safe later | admin Safe owns PlanBook from deployment; funder = treasury Safe | deployer key owns for the demo; transfer to the Safe after 12 Dec |
Question D8: Should the admin Safe own PlanBook on mainnet from day one?
Header: Owner
Options:
A) Safe from day one (recommended)
Production practice: no hot key can change signer, funder or stocks; each admin change needs Safe signers. (human: ~2 hours Safe setup / CC: ~20 min scripts)
B) Deployer key for the demo
Fastest changes during the hackathon; a hot key can rotate the signer or funder until handover. (human: 0 / CC: 0)
State: approved
Actual answer: A) Safe from day one (recommended), user answer of 27 Nov 2026 (AskUserQuestion D5-D8)
Accepted scope: admin Safe owns PlanBook (and MarketCalendar) from deployment on mainnet; funder = treasury Safe; quote signer set by the Safe
History: none

### Section 1: Architecture

```
Buyer (Coinbase Wallet smart account or injected EOA)
  |  1. GET /api/menu            2. POST /api/quote {buyer, stock, amount, term}
  v                                   |  geo-block (Vercel header) -> EAS Verified Account + Country
web (wagmi/viem, Builder Code suffix) |  menu.json fresh (<48h) -> marketClosed() view -> stock cap left
  |                                   v
  |                         quote signer (env key now, KMS later) -> EIP-712 Quote (expiry 120s)
  |  3. one batched call (smart wallet, CDP paymaster) or approve+openPlan (EOA, own gas)
  v
PlanBook.openPlan(q, sig, maxDown, minUnits)
  |-- verify: signer, msg.sender == q.buyer, expiry, nonce unused, stock enabled, terms, underwater, maxOpen
  |-- pull principal: USDC.transferFrom(funder Safe -> PlanBook)   (Safe allowance = global cap)
  |-- pull down (+fee): USDC.transferFrom(buyer -> PlanBook)
  |-- AeroMarket.buy(stock, principal+down, minOut)  (pause, same-second, TWAP guards)
  '-- store Plan{owner, funder, units, balance, ...}; openPrincipal[stock] += principal
pay / payoff -> claimable[funder][USDC];  repaid -> claimable[owner][stock]
settle (owner any time, anyone after grace) -> units split at Chainlink price
keeper (Railway): settle past grace, claim funder's USDC/stock into the Safe, (later) reminders
pricing job (daily): option IVs -> menu.py model -> menu.json -> quote API
```

- A1 [P1] (confidence 9/10) src/StrikeBook.sol:524 `function claim(address token, address to) external` pulls only for `msg.sender`. With the treasury Safe as funder, every repayment sweep needs a Safe transaction. Proposed remedy: a permissionless `claimFor(account, token)` that sends `account`'s balance to `account` itself (never elsewhere), so the keeper can sweep LIUM's repayments into the Safe. Pending D10.
- A2 [P2] (confidence 8/10) plan §2.1 item 1: the Safe allowance shrinks as principal is pulled and repayments do not restore it, so it is a gross-issuance cap that the Safe must top up. Disposition: document in the ops runbook (docs.lium.cash); no code.
- A3 [P2] (confidence 8/10) plan §2.2: quote API must refuse while `marketClosed(now)` is true and when the stock's remaining `maxOpen` is below the principal, otherwise sponsored transactions revert and burn paymaster budget. Part of the approved refusal rules (common work).
- A4 [P2] (confidence 7/10) plan §2.3: the paymaster policy must allow USDC `approve` to PlanBook as well as PlanBook's `openPlan`, `pay`, `payoff`, `settle`, `claim`, or batched calls get rejected. Approved D2 scope (common work).
- A5 [P2] (confidence 7/10) failure per new path: quote API down -> no new plans, clear error; pricing stale > 48h -> quotes refused with "prices updating"; keeper down -> defaults stay open (exposure capped by `maxOpen`; alert needed); paymaster empty -> fall back to user-paid gas with a clear message. All need explicit user-visible states (design review).

### Section 2: Code quality

- C1 [P2] (confidence 9/10) test/StrikeBook.t.sol:264,278,475,489,499 and Base.t.sol helpers build plans through `createOffer`; removing offers means rewriting setup helpers, `script/demo.sh` and `web/`. Common work under the approved structure (D4 smaller arrangement).
- C2 [P2] (confidence 8/10) plan §2.2 pricing: the quote API must compute the same down payment and instalment as the contract. Read `quoteDown` and `instalmentFor` from the deployed PlanBook (view calls) instead of porting the maths, so there is one source of truth (src/StrikeBook.sol:548,554). Common work.
- C3 [P2] (confidence 7/10) D3 automate: menu.py needs numpy and the Nasdaq option-chain API, which may block cloud IPs. Host and data-source choice pending D11.
- C4 [P3] (confidence 8/10) rename `noteholder` to `funder` in struct, events and views; drop `Offer` types and `OfferCreated`/`OfferCancelled` events. Common work.

### Section 3: Tests

```
CODE PATHS (PlanBook after refactor)                     USER FLOWS
[+] openPlan(quote, sig)                                 [+] Open a plan
  |-- [GAP] bad signer / wrong buyer / expired / reused nonce   |-- [GAP][->E2E] pick stock -> quote -> batched open (Sepolia)
  |-- [GAP] terms bounds + underwater check (from offers)       |-- [GAP] quote expires before signing -> re-quote
  |-- [GAP] maxOpen reached / principal > maxPrincipal          |-- [GAP] market closed -> clear message, no tx
  |-- [GAP] funder allowance short -> revert                    '-- [GAP] unverified / blocked country -> refused
  |-- [GAP] permit variant, permit front-run (try/catch)   [+] Pay / pay off / walk away
  |-- [GAP] ERC-8021 suffix appended still works                |-- [GAP][->E2E] pay instalment (Sepolia)
  '-- [GAP] fee > 0 paid to funder                               '-- [GAP] walk-away split preview matches settle
[+] pay / payoff / settle / settleWithoutPrice / claim   [+] Error states
  |-- [***TESTED] test/StrikeBook.t.sol:120-264,534-560         |-- [GAP] paymaster refused -> user-paid fallback
  '-- [GAP] openPrincipal decreases on each path                 '-- [GAP] stale menu -> quotes refused
[+] claimFor (pending D10)        [GAP]
[+] invariants  test/Invariant.t.sol (3 invariants)  -> extend: USDC held == USDC claimable; openPrincipal == sum outstanding
[+] fork  test/fork/AeroMarket.fork.t.sol (11)        -> add quote-signed open on real NVDAc, cap hit
[+] quote service  [GAP] signer recovers in Foundry; refusal rules; menu staleness
[+] pricing job    [GAP] menu.py output matches research menu_pick_12pct.json on fixed inputs

COVERAGE (planned paths): existing tested 6/26; new GAPs 20 (3 E2E)
```

Regression risk (CRITICAL): pay, payoff, settle, settleWithoutPrice and claim keep their behaviour while the open path is rewritten. Contract pending D9.

### Section 4: Performance

- P1 [P2] (confidence 8/10) web/src/App.tsx `ids()` reads up to 200 plans one by one with `getPlan` and filters by owner in the browser; this grows with every plan and the public Base RPC rate-limits. Proposed: `planIdsOf(owner)` stored on-chain at open (one array push, ~22k gas) so "your plans" is one call. Pending D12.
- P2 [P3] (confidence 7/10) quote API makes 3-4 RPC reads per quote (marketClosed, stockConfig, openPrincipal, EAS); fine at launch volume; cache stockConfig per block. No decision needed.

### R9: Regression contract for the refactor
Finding: Section 3 CRITICAL regression risk, confidence 9/10, test/StrikeBook.t.sol:120-264,534-560, reviewer: Claude.
Plan baseline: plan §2.1 item 6 "Everything else unchanged".
Runtime evidence: 41 tests in test/StrikeBook.t.sol and 3 invariants cover pay, payoff, settle, fallback and claim today (not re-run in this review).
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R9 regression contract | unstated | keep every existing pay/payoff/settle/settleWithoutPrice/claim/admin/calendar/sequencer assertion; only setup changes from offers to quotes; intentional changes: offers removed, noteholder->funder, openPrincipal added; all must pass before deploy | rewrite the suite from scratch around the quote path |
Question D9: Keep every existing payment, settlement and claim test assertion as the regression contract?
Header: Regression
Options:
A) Keep assertions (recommended)
Existing assertions stay; only setup moves from offers to signed quotes; intentional changes listed; suite must pass before any deploy. (human: ~1 day / CC: ~1 hour)
B) Rewrite the suite
Start a new test suite around the quote path and drop the old one. (human: ~2 days / CC: ~2 hours)
State: approved
Actual answer: A) Keep assertions (recommended), user answer of 27 Nov 2026 (AskUserQuestion D9-D12)
Accepted scope: every existing pay/payoff/settle/settleWithoutPrice/claim/admin/calendar/sequencer assertion kept; setup moves from offers to signed quotes; intentional changes: offers removed, noteholder->funder, openPrincipal and planIdsOf added, claimFor added; full suite passes before any deploy
History: none

### R10: Permissionless sweep to the account itself
Finding: A1, P1, confidence 9/10, src/StrikeBook.sol:524, reviewer: Claude.
Plan baseline: only `claim(token, to)` by the owner of the balance.
Runtime evidence: `amount = claimable[msg.sender][token]` (src/StrikeBook.sol:526).
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R10 sweep | owner-only claim | add `claimFor(account, token)`: anyone may push `account`'s balance to `account` only; `claim(token, to)` unchanged | no change; the Safe signs a claim transaction for every sweep |
Question D10: Add a keeper-callable sweep that can only pay an account its own balance?
Header: Sweep
Options:
A) Add claimFor (recommended)
Anyone can push an account's balance to that same account, so the keeper sweeps LIUM's repayments into the Safe; funds can never go elsewhere. (human: ~2 hours / CC: ~15 min)
B) Safe claims by hand
No new function; LIUM's Safe signs a claim each time it wants its repayments. (human: 0 / CC: 0)
State: approved
Actual answer: A) Add claimFor (recommended), user answer of 27 Nov 2026 (AskUserQuestion D9-D12)
Accepted scope: add claimFor(account, token): anyone may push the account's balance to that account only; claim(token, to) unchanged; tests for both
History: none

### R11: Where the automated pricing runs
Finding: C3, P2, confidence 7/10, plan §2.2, reviewer: Claude.
Plan baseline: daily cron (host unspecified); D3 approved automation.
Runtime evidence: menu.py needs numpy; the Nasdaq option-chain API worked from this laptop on 25 Nov.
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R11 pricing host | unspecified | Python job inside the approved Railway keeper service; writes menu.json to Vercel Blob; quote API reads it; alert on failure | port the model to TypeScript and run it as a Vercel cron |
Question D11: Run the daily pricing in Python on the Railway keeper, or port it to a Vercel cron?
Header: Pricing host
Options:
A) Python on Railway (recommended)
Reuse menu.py as tested; runs next to the keeper; publishes menu.json for the quote API. (human: ~1 day / CC: ~1 hour)
B) TypeScript on Vercel
Port the Monte Carlo model to TypeScript; one platform, but a rewrite to test. (human: ~2-3 days / CC: ~3 hours)
State: approved
Actual answer: A) Python on Railway (recommended), user answer of 27 Nov 2026 (AskUserQuestion D9-D12)
Accepted scope: menu.py runs daily in the Railway keeper service; publishes menu.json to Vercel Blob; quote API reads it and refuses quotes when it is over 48 hours old; failure alert
History: none

### R12: Listing a buyer's plans
Finding: P1, P2, confidence 8/10, web/src/App.tsx ids(), reviewer: Claude.
Plan baseline: "a small indexer (events from deployBlock)".
Runtime evidence: the current app reads up to 200 plans one by one.
Comparison grid:
| Choice | Current | A | B |
|---|---|---|---|
| R12 plan listing | scan or index events | `planIdsOf(owner)` array written at open (~22k gas), one view call for "your plans" | events indexed by the keeper and served over an API |
Question D12: Store each buyer's plan ids on-chain so "your plans" is one call?
Header: Plan list
Options:
A) On-chain list (recommended)
One array push per plan (cents on Base); the app needs no indexer to show your plans. (human: ~2 hours / CC: ~15 min)
B) Keeper index
Keep the contract lean; the keeper indexes PlanOpened events and serves them; one more moving part. (human: ~1 day / CC: ~1 hour)
State: approved
Actual answer: A) On-chain list (recommended), user answer of 27 Nov 2026 (AskUserQuestion D9-D12)
Accepted scope: planIdsOf(owner) array pushed at open; view returns a buyer's plan ids; test included
History: none

### Outside voice (Codex, completed 27 Nov 2026)

Provider: codex (model openai/gpt-6.1-sol, reported by the probe). Status: completed, findings P1. Six findings, all verified against the code by the parent reviewer (src/StrikeBook.sol:503-511, :475-498, :329-333; src/AeroMarket.sol:168-170; web/middleware.ts:5). Each is resolved below with the Policy-or-implementation menu.

### R13: No-price fallback needs a real outage (Codex 1, High)
Finding: Codex 1, High, confidence 9/10, src/StrikeBook.sol:506-511 (`readyAt = defaultAt(planId) + FALLBACK_DELAY` then `try this.valueNow(planId)` only checks the price is failing now), reviewer: Codex, verified by Claude.
Plan baseline: R9 keeps settleWithoutPrice unchanged.
Runtime evidence: Base spec: Coinbase feeds run 24/5, hold the last value on nights, weekends, holidays and corporate-action pauses (updatedAt stops), heartbeat 24 h in market hours; normal frozen spells are about 3-4 days at most. NVDA feed age was 19.9 h on 27 Nov (Thanksgiving).
Comparison grid:
| Choice | Current | A | B | C | D |
|---|---|---|---|---|---|
| R13 fallback | 7 days after default, then any current failure | allowed only when the feed itself is dead: last update older than 7 days (or answer <= 0 or the call reverts), and not during a corporate-action pause unless the last update is older than 30 days (so a delisting cannot trap units forever); test_settleWithoutPrice_paths updated as a listed R9 exception | keep | investigate further | defer |
Question D19: Allow the no-price fallback only after the feed has really been dead for 7 days (30 days during a corporate-action pause)?
Header: Fallback
Options:
A) Apply this change (recommended)
Fallback needs the feed last updated over 7 days ago (or invalid); during a corporate-action pause, over 30 days.
B) Keep this row's current value
Leave settleWithoutPrice as it is.
C) Investigate before choosing
Investigate further before deciding.
D) Defer this proposed change only
Leave unresolved.
State: approved
Actual answer: A) Apply this change (recommended), user answer of 27 Nov 2026 (AskUserQuestion D19-D22)
Accepted scope: settleWithoutPrice allowed only when the feed's last update is older than 7 days (or answer <= 0 or the call reverts); during a corporate-action pause only when older than 30 days; test_settleWithoutPrice_paths updated as a listed R9 exception, plus tests for each branch
History: first asked as an earlier D-number; actual answer "Investigate first" (27 Nov 2026); bounded investigation done (docs.base.org/specifications/b20/tokenized-stocks-on-base.md lines 133-153; live feed reads 27 Nov: NVDA updatedAt 1795652276, age 19.9 h at 1795723994 over Thanksgiving)
Amendment (7 Dec 2026, from the security review; applies from the next PlanBook version; awaiting the user's sign-off): one age for both cases. `settleWithoutPrice` is allowed only when the feed's last update is older than 30 days (or answer <= 0 or the call reverts), with or without a corporate-action pause. `feedDead` no longer asks the registry.
- Why: with two ages, right after a pause longer than 7 days ended and before the feed posted its next round, a missed plan could be settled without a price, and the buyer lost their whole share. A registry that reverted also counted as "not paused".
- Cost: when a feed really stops outside a pause, the funder waits 30 days, not 7.
- Keeper: it no longer sends `settleWithoutPrice`. It alerts once, and a person checks the feed and sends it.
- First mainnet PlanBook (main at 402620a): unchanged, 7 days, and 30 days during a pause.
- Tests: test_settleWithoutPrice_paths, test_settleWithoutPrice_brokenRegistryDoesNotShortenTheWait, test_settleWithoutPrice_pauseEndedFeedNotYetUpdated.

### R14: Corporate-action guard on settlement (Codex 2, High)
Finding: Codex 2, High, confidence 9/10, src/StrikeBook.sol:475-498 has no corporate-action check; src/AeroMarket.sol:168-169 has one, reviewer: Codex, verified by Claude.
Plan baseline: settle unchanged.
Runtime evidence: Base spec: "Paused (paused = true): the feed stops publishing and holds the last known good value"; "never settle or liquidate against a frozen feed"; total-return pricing means a split does not move the token price, but the price is frozen while paused.
Comparison grid:
| Choice | Current | A | B | C | D |
|---|---|---|---|---|---|
| R14 settle guard | none | settle and walk-away revert while OracleRegistry reports the stock paused (same check AeroMarket uses); paying and paying off keep working; fallback follows R13 | keep | investigate further | defer |
Question D20: Block settling and walking away while Coinbase's corporate-action pause is on?
Header: Corp action
Options:
A) Apply this change (recommended)
settle and walk-away revert while the registry pause is on; paying keeps working.
B) Keep this row's current value
No pause check in settlement.
C) Investigate before choosing
Investigate further before deciding.
D) Defer this proposed change only
Leave unresolved.
State: approved
Actual answer: A) Apply this change (recommended), user answer of 27 Nov 2026 (AskUserQuestion D19-D22)
Accepted scope: settle (default and walk-away) reverts while OracleRegistry.getOracleParams(stock) reports paused; pay and payoff unaffected; tests for both
History: first asked as an earlier D-number; actual answer "Investigate first" (27 Nov 2026); bounded investigation done (docs.base.org/specifications/b20/tokenized-stocks-on-base.md lines 133-153; live feed reads 27 Nov: NVDA updatedAt 1795652276, age 19.9 h at 1795723994 over Thanksgiving)

### R15: On-chain term envelope (Codex 3, High)
Finding: Codex 3, High, confidence 9/10, src/StrikeBook.sol:329-333 checks only minimums plus MAX_PERIODS=24 and MAX_PERIOD=366 days, reviewer: Codex, verified by Claude.
Plan baseline: production bounds via setBounds(30 days, 3 days) minima only.
Runtime evidence: Product: Pay in 3 or Pay in 6, monthly payments (30-day periods), 3-day grace; rates 0.5-2% a month on the 12% menu; fee 0% at launch (R6).
Comparison grid:
| Choice | Current | A | B | C | D |
|---|---|---|---|---|---|
| R15 term envelope | minima only | owner-set envelope: periods 1-6, period exactly 30 days (min = max), grace 3-7 days, rate 0.5-2% a period, fee 0-2%; hard constants stay as outer ceilings | keep | investigate further | defer |
Question D21: Enforce this envelope on-chain: up to 6 payments, 30-day periods, 3-7 day grace, 0.5-2% a month, fee at most 2%?
Header: Term limits
Options:
A) Apply this change (recommended)
Owner-set envelope as listed; quotes outside it revert; the Safe can widen it later.
B) Keep this row's current value
Minimums only, as today.
C) Investigate before choosing
Investigate further before deciding.
D) Defer this proposed change only
Leave unresolved.
State: approved
Actual answer: A) Apply this change (recommended), user answer of 27 Nov 2026 (AskUserQuestion D19-D22)
Accepted scope: owner-set envelope enforced at open: periods 1-6, period exactly 30 days, grace 3-7 days, rate 50-200 bps a period, fee 0-200 bps; hard constants remain outer ceilings; tests for each bound
History: first asked as an earlier D-number; actual answer "Investigate first" (27 Nov 2026); bounded investigation done (docs.base.org/specifications/b20/tokenized-stocks-on-base.md lines 133-153; live feed reads 27 Nov: NVDA updatedAt 1795652276, age 19.9 h at 1795723994 over Thanksgiving)

### R16: Count held stock against the cap (Codex 4, High)
Finding: Codex 4, High, confidence 8/10, plan §2.1 item 3 decrements openPrincipal on settlement, reviewer: Codex, verified by Claude.
Plan baseline: openPrincipal decremented on repay, payoff and settle.
Runtime evidence: Design found: the funder's held stock is visible on-chain (its token balance plus stock claimable in PlanBook) and the price is already read at open, so held exposure can be counted automatically.
Comparison grid:
| Choice | Current | A | B | C | D |
|---|---|---|---|---|---|
| R16 held exposure | released on settle | automatic: at open, outstanding principal plus the value of the funder's holdings of that stock (wallet balance plus claimable in PlanBook) at the open price must stay within maxOpen; selling the stock frees capacity with no admin step | keep | manual releaseHeld by the Safe (earlier option) | defer |
Question D22: Count LIUM's held stock automatically against each stock's cap?
Header: Held stock
Options:
A) Apply this change (recommended)
Cap check includes the funder's held stock valued at the open price; no admin step.
B) Keep this row's current value
Release the cap on settlement.
C) Investigate before choosing
Use the manual releaseHeld design instead.
D) Defer this proposed change only
Leave unresolved.
State: approved
Actual answer: A) Apply this change (recommended), user answer of 27 Nov 2026 (AskUserQuestion D19-D22)
Accepted scope: at open: openPrincipal[stock] + principal + value of the funder's holdings of that stock (balanceOf(funder) + claimable[funder][stock]) at the open price must be <= maxOpen; no admin release step; tests incl. capacity freeing after the funder's holdings fall
History: first asked as an earlier D-number; actual answer "Investigate first" (27 Nov 2026); bounded investigation done (docs.base.org/specifications/b20/tokenized-stocks-on-base.md lines 133-153; live feed reads 27 Nov: NVDA updatedAt 1795652276, age 19.9 h at 1795723994 over Thanksgiving)

### R17: Invite check (Codex 5, Medium)
Finding: Codex 5, Medium, confidence 8/10, plan §3 "invite-only" with no admission check, reviewer: Codex, verified by Claude.
Plan baseline: R7 Coinbase Verifications only.
Runtime evidence: none.
Comparison grid:
| Choice | Current | A | B | C | D |
|---|---|---|---|---|---|
| R17 invites | none | quote server also requires an invite (code redeemed to the wallet, stored server-side) during the capped launch; R7 kept | keep (open to every verified wallet; drop the invite-only claim) | investigate | defer |
Question D17: Add an invite check on top of Coinbase Verifications for the capped launch?
Header: Invites
Options:
A) Apply this change (recommended)
B) Keep this row's current value
C) Investigate before choosing
D) Defer this proposed change only
State: approved
Actual answer: A) Apply this change (recommended), user answer of 27 Nov 2026 (AskUserQuestion D17-D18)
Accepted scope: quote server requires an invite code redeemed to the wallet during the capped launch (codes stored server-side, admin list of invites); Coinbase Verifications kept
History: none

### R18: Let blocked-country users still repay (Codex 6, Medium)
Finding: Codex 6, Medium, confidence 9/10, web/middleware.ts:5 `matcher: '/:path*'` blocks every route, reviewer: Codex, verified by Claude.
Plan baseline: carry the middleware forward.
Runtime evidence: US/UK visitors get a block page on every route.
Comparison grid:
| Choice | Current | A | B | C | D |
|---|---|---|---|---|---|
| R18 geo-block scope | every route | block only new plans (landing, stock picker, quote API); existing buyers can still pay, pay off, walk away and claim from anywhere | keep | investigate | defer |
Question D18: Block only new plans by country, and let existing buyers repay from anywhere?
Header: Geo-block
Options:
A) Apply this change (recommended)
B) Keep this row's current value
C) Investigate before choosing
D) Defer this proposed change only
State: approved
Actual answer: A) Apply this change (recommended), user answer of 27 Nov 2026 (AskUserQuestion D17-D18)
Accepted scope: geo-block only the landing page, stock picker and quote API for US/UK; pay, pay off, walk away and claim reachable from anywhere; counsel to confirm servicing from those countries
History: none

Approval readiness: PASS. Checked R5-R18 against their actual answers (D5-D8, D9-D12, D17-D18, D19-D22, all 27 Nov 2026); R13-R16 were first answered "Investigate first", investigated, then approved. No deferrals.

## Amended plan (accepted in review, supersedes §2-§3 where they differ)

Contract `PlanBook` (git mv from StrikeBook, edited in place):
- Signed EIP-712 quotes bound to the buyer, chain and contract; per-buyer nonce bitmap; expiry; `quoteSigner` set by the owner.
- Funder = one owner-set address (treasury Safe now; a notes vault later via `setFunder`); principal pulled with `transferFrom`.
- `feeBps` supported in the quote, 0% at launch.
- Owner-set term envelope: 1-6 periods, period exactly 30 days, grace 3-7 days, rate 50-200 bps a period, fee 0-200 bps (R15).
- Per-stock cap: outstanding principal plus the value of the funder's holdings of that stock (wallet balance plus claimable) at the open price must stay within `maxOpen` (R16).
- `settle` and walk-away revert during Coinbase's corporate-action pause (R14); `settleWithoutPrice` only when the feed's last update is over 7 days old (or invalid), over 30 days during a pause (R13).
- `claimFor(account, token)` pays an account its own balance (R10); `planIdsOf(owner)` (R12); permit variants with try/catch permit.
- Offers removed; `noteholder` renamed `funder`. Existing pay/payoff/settle/claim assertions kept as the regression contract (R9).
- Admin Safe owns from mainnet deployment (R8).
- Next PlanBook version (7 Dec 2026 hardening; a separate deployment; awaiting the user's sign-off):
  - `settleWithoutPrice` needs the feed's last update to be over 30 days old, with or without a pause (R13 amendment).
  - The owner can switch off the sequencer uptime check and the oracle registry check (`disableSequencerCheck`, `disableRegistryCheck`), one way. Both addresses were fixed at deployment before, so a registry Coinbase retired would have locked every open plan's stock while the price feeds kept updating. The owner cannot set either to a new address: that would let it point a check at a contract that blocks `settle` and walk-away (the user's decision, 7 Dec 2026).
  - What this changes in "admin cannot reprice a plan": the owner still cannot change a plan's price feed, feed age, terms, balance or units, and cannot block `settle` or walk-away. It can now, for open plans too, switch off the corporate-action check (R14) and the sequencer check, so `settle` would accept the feed's price during a Coinbase pause or just after a sequencer outage. A check switched off stays off in that PlanBook. Paying, paying off and claiming never use them.

Quote service (Vercel): refuses on geo (landing, picker and quote API only, R18), missing invite code (R17), missing Coinbase Verified Account or allowed Verified Country (R7), market closed, stale menu (over 48 h), cap. Reads `quoteDown` and `instalmentFor` from the contract (C2).

Web: wagmi + viem, Coinbase Wallet SDK smart accounts first; CDP paymaster for smart accounts (policy allows USDC approve and PlanBook calls); Builder Code via `ox/erc8021` on every transaction (registered on Base Dashboard by the user); servicing screens reachable from any country.

Railway service (created with the user's OK): keeper (settle past grace, `claimFor` sweeps into the Safe and to buyers with claimable stock (design D8), opt-in reminders 3 days and 1 day before each due date (design D10), alerts) and the daily Python pricing job publishing `menu.json` to Vercel Blob (R11).

Web amendments from the design review (D3-D16) are listed under "Design review" below and supersede §2.3 where they differ.

Rate convention (decided 30 Nov 2026): "12% APR" is exact. Each 30-day period charges 12% x 30/365 = 0.98630137% of what is owed, not 1%. PlanBook's rate field cannot be whole basis points (98.63 bps); store the per-period rate in parts per billion (9,863,014). Scale the term envelope (rate 50-200 bps) to match. The quote service and `menu.py` must use the same per-period rate. Worked example: $1,000 NVIDIA, Pay in 6, 35% down: $350 today, 6 payments of $112.11 (last $112.07), interest $22.62, total $1,022.62, pay off after the first period $656.41. DESIGN.md and its preview were updated to these numbers on 30 Nov; the Paper screens still show the 1% figures ($112.16, $22.94, $656.50) and need them.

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
- (Moved into scope by design review D10: opt-in email/Telegram reminders ship in this build.)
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
| Fallback | feed dead | R13 after 7 days (30 days from the next PlanBook version) | plan shows "waiting for a price" |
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
- [ ] **T8 (P1, human: ~0.5d / CC: ~30m)** deploy scripts: Sepolia, then mainnet with Safe owner (R8). Files: script/. Verify: simulation, then broadcast by a human with the Safe.

## Unresolved decisions
None.

## Completion summary
- Step 0: Scope Challenge — scope accepted as-is (keeper, paymaster, Builder Code and automated pricing added by the user's answers)
- Reality rows: 7/7 tier-1 rows considered; 3 unverified premises (52 offline checks pass, not re-run; USDC on Base supports EIP-2612, not probed; Vercel /api functions in this Vite project, not probed)
- Architecture Review: 5 issues found
- Code Quality Review: 4 issues found
- Test Review: diagram produced, 20 gaps identified
- Performance Review: 2 issues found
- NOT in scope: written
- What already exists: written
- TODOS.md updates: 0 items proposed (every deferral is already in this plan's NOT in scope and phases)
- Failure modes: 0 critical gaps flagged
- Unresolved decisions: 0 in this review
- Outside voice: codex, completed, 6 findings (4 High, 2 Medium), all resolved
- Parallelization: 3 lanes, 2 parallel / 1 sequential
- Lake Score: 12/14 answers picked a 10/10 option (D1-D3 chosen options were 9/10 in coverage terms but the user's picks; scored answers 14)

## Design review: /plan-design-review, 27-30 Nov 2026

Target: Paper file "LIUM Strike web app": page "Desktop (buyer only)" (desktop page and states board) and page "Mobile (buyer only)" (pick a stock, set your plan, your plan, walk-away sheet, your plans home). Checked against this plan. The mockup generator is not installed (DESIGN_NOT_AVAILABLE), so the Paper screens are the visual reference. There is no DESIGN.md in the repo. The nearest system is the LIUM brand kit (`~/.claude/skills/lium-finance-design`). Fixed owner choices: black-and-white gradients, real stock logos, red only for walk-away and errors, no instrument words. Paper disconnected during the review (ECONNREFUSED on 30 Nov), so approved fixes are not yet drawn in Paper; see DT1-DT13.

Step 0: 5/10.
- The happy path is drawn well, and a states board exists.
- §2.3 says only "rebuild from Paper".
- Refusals approved in the eng review have no screens: R7, R17, A5, the 120 s quote and the corporate-action pause.
- Mobile and desktop use different structures, and no tokens exist.

Prior learning applied: coinbase-feeds-total-return-pause (confidence 9/10, from 2026-11-26). The corporate-action pause gets its own buyer state (D5).

### Outside voices (design)
Codex ran and completed. The gstack wrapper marked it "unverified" because its severity tags were not in the expected format; the findings were read and used. An independent Claude subagent also completed.

```
Check                              Claude  Codex  Consensus
1. Brand clear on first screen     YES     NO     DISAGREE
2. One strong visual anchor        NO      YES    DISAGREE
3. Scannable by headlines          YES     NO     DISAGREE
4. Each section has one job        NO      NO     CONFIRMED fail -> fixed by D3 (one checkout)
5. Cards necessary                 NO      YES    DISAGREE
6. Motion helps hierarchy          n/s     NO     not specified -> D13
7. Premium without shadows         YES     YES    CONFIRMED pass
Hard rejections                    2 hits  none   DISAGREE (repeated "most you can lose"; partial stacked cards)
```

Both reviewers independently raised:
- R18 dead end on the blocked screen.
- Eligibility checked last.
- Reminders promised but off.
- "Moved to your wallet" is false: the contract only credits `claimable`.
- The $2,500 chip against the $1,000 cap.
- Missing total payable, and interest that doesn't reconcile.
- Wallet copy that is wrong for EOAs.

### Pass 1: Information architecture, 4/10 -> 9/10
D3 (approved: A, shared routes and smart landing). Route map, the same on both platforms:
```
            geo-blocked (R18)                     open everywhere
 +-----------------------------------+   +--------------------------------------+
 | /             pitch + stock list  |   | /plans        your plans (due first) |
 | /plan/:stock  set your plan       |   | /plans/:id    your plan + walk-away  |
 +-----------------------------------+   +--------------------------------------+
 /how-it-works -> docs.lium.cash        blocked visitor: "Not available where you are"
                                         + "Have a plan? Manage it" -> /plans (R18)
 Nav: mobile tab bar on every top-level screen (Stocks | Your plans | How it works);
      desktop header links (same three) + network + Connect.
 Landing: connected wallet with open plans -> /plans with the due banner first;
          otherwise -> /.
 One checkout: the desktop hero preview card is a non-clickable example;
               table rows select a stock; one configurator owns Pay.
 Success: a confirmed plan lands on /plans/:id (not a toast).
```
Each screen, first / second / third:
- Pick: headline / stock list / search.
- Set plan: amount / today's payment and term / the deal and Pay.
- Your plan: next payment and Pay / what's locked and left to pay / pay off and walk away.
- Your plans: due banner / plans / start a new plan.

Applied without a question:
- **Arc testnet removed from the network switch.** It is not part of this plan's deployments. Mainnet shows Base; the test build shows Base Sepolia.
- **"Have a plan? Manage it" added to the blocked card.** This restates approved R18.

Remaining: the How it works content lives at docs.lium.cash (T7).

### Pass 2: Interaction states, 3/10 -> 9/10
D4 (approved: A, access checklist after Connect).
- One sheet, the same on mobile and desktop, with three steps:
  1. Invite code, redeemed to this wallet (R17).
  2. Coinbase Verified Account and Country check (R7). Outcomes: verified; "Verify this address at Coinbase"; "Your country isn't supported".
  3. One-time acknowledgement, with neutral styling.
- It rechecks when the wallet changes and never gates /plans.
- It replaces the red desktop checkbox.

D5 (approved: A, inline per action). Each refusal disables only the action it affects and shows a one-line reason plus a next step. No global banner implies that paying is down.

D6 (approved: A, quiet refresh).
- Browsing numbers are labelled "today's price"; the signed quote is fetched when Pay is pressed.
- If the price moved, the numbers update with a "Price updated" highlight and Pay must be pressed again.
- EOAs do the USDC allowance step before the quote is fetched.
- No countdown.

D7 (approved: A, real wallet path).
- Before signing, the screen says "1 confirmation, network fee covered" or "Step 1 of 2: allow USDC / Step 2 of 2: start plan".
- USDC and ETH balances are checked before the first signature.
- If the sponsor is empty, the screen shows "Network fee about $0.01, paid by you" and asks first.
- Pending is never shown as failed.

D8 (approved: A, automatic delivery with a fallback).
- Smart wallets batch `claim` into the final payment, pay off and walk-away.
- The keeper calls `claimFor` for EOAs and for defaults (R10).
- The card shows "Sending to your wallet", then "In your wallet". "Collect now" appears after 10 minutes.

D9 (approved: A, stock-first walk-away).
- Button: "Walk away, get about 2.28 NVDAc (worth $347.62)".
- The sheet says "You get stock, not USDC".
- Underwater sheet: "You get nothing back. LIUM takes all 6.5994 NVDAc. You owe nothing more."
- The cost and "can't be undone" sit at body size above the red button.
- The price is shown with its time.
- Desktop uses the same sheet as a dialog.

State table (what the buyer sees):
```
FEATURE          | LOADING              | EMPTY                       | ERROR / REFUSED                                  | SUCCESS                         | PARTIAL
-----------------|----------------------|-----------------------------|--------------------------------------------------|---------------------------------|-----------------------------
Access sheet     | "Checking..." row    | not connected: Connect btn  | bad/used invite; "Verify at Coinbase";            | all 3 ticked, sheet closes      | invite ok, check pending
                 |                      |                             | "Country not supported"                           |                                 |
Stock list       | 6 grey rows          | n/a (10 stocks)             | row: "Full for now, try Apple" (cap);             | rows with down payments         | some rows full
                 |                      |                             | "Prices are updating" (menu >48h): Start disabled |                                 |
Set your plan    | grey numbers, Pay    | n/a                         | "Can't get a price right now. Nothing was paid."; | numbers + "today's price"       | "Price updated" highlight
                 | disabled; never $0   |                             | market closed "Opens Mon 01:00 UTC"; over-limit   |                                 |
                 |                      |                             | amount inline (D16)                               |                                 |
Wallet confirm   | "Confirm in wallet"  | n/a                         | rejected: "Nothing was paid"; no ETH; sponsor     | lands on /plans/:id             | step 1 of 2 done; pending tx
                 | step 1 of 2          |                             | empty: fee ask; never "failed" while pending      |                                 |
Your plans       | 2 grey cards         | "No plans yet" + Connect /  | read error: "Can't load plans. Retry"             | due banner + plans              | one plan in grace (banner)
                 |                      | Pick a stock                |                                                   |                                 |
Your plan        | grey schedule        | n/a                         | pause: walk-away disabled "Paused by Coinbase for | paid: "Sending to your wallet"  | in grace: "2 days left"
                 |                      |                             | a corporate action; paying still works"; closed   | -> "In your wallet"             |
Walk-away sheet  | price "as of HH:MM"  | n/a                         | pause / closed: disabled with reason              | "Done. Sending 2.28 NVDAc"      | underwater: nothing back
Reminders opt-in | "Sending code..."    | not set: "Remind me" row    | bad email / Telegram not linked                   | "Reminders on: 3 and 1 day"     | email unverified
```
Remaining: draw the new states in Paper (DT2-DT7).

### Pass 3: Journey, 5/10 -> 9/10
D10 (approved: B, build opt-in email and Telegram reminders now; the user overrode my A).
- **Opt-in rows:** "Remind me 3 days and 1 day before: Email or Telegram". They appear on the plan-started screen and on Your plan.
- **Verification:** email by link; Telegram by bot deep link.
- **Storage:** server-side, keyed by wallet, never on chain. Deletable from the same row; every message has an unsubscribe link; no marketing.
- **Sending:** the keeper sends the reminders.
- **Copy:** until a buyer opts in, the screen says "Due 27 Dec 2026, 00:00 UTC. 3 days' grace." with no promise.

Applied without a question, as a restatement of the approved §2.3 copy rules:
- **Total payable:** the plan card adds a total row ("Total you pay $1,022.96") and the line "Borrowing money costs money".
- **Numbers from one source:** every number comes from contract reads (`quoteDown`, `instalmentFor`, final payment = remainder) and is never recomputed as 6 × the displayed instalment. This fixes $22.94 against $22.96.
- **Every payment listed:** the schedule lists each payment instead of "+3 more ... $336.48".

Storyboard (after fixes):
```
STEP | USER DOES                     | USER FEELS             | SPECIFIED BY
-----|-------------------------------|------------------------|------------------------------------------
1    | Lands on lium.cash            | curious, wary          | hero (as drawn)
2    | Connects wallet               | cautious               | D4 access sheet
3    | Invite + Coinbase check       | judged -> admitted     | D4 outcomes, plain reasons
4    | Picks a stock                 | interested             | D5 inline row states
5    | Sets amount and term          | in control             | D16 amount control, cap shown early
6    | Reads the deal                | needs trust            | total payable, contract numbers (§2.3)
7    | Signs                         | nervous                | D7 real path, D6 quiet refresh
8    | Plan starts                   | relief                 | lands on Your plan; reminder opt-in (D10)
9    | Waits a month                 | forgets                | D10 reminders 3 days and 1 day before
10   | Pays                          | routine                | due banner first (D3)
11a  | Pays off / last payment       | pride                  | D8 "Sending" -> "In your wallet"
11b  | Walks away                    | regret, wants fairness | D9 stock-first sheet, underwater case
11c  | Misses a payment              | anxious                | grace card with date, time and UTC
```

### Pass 4: Generic-look risk, 6/10 -> 7/10
Mode: HYBRID. The desktop pitch is PERSUADE; the picker, checkout and servicing are OPERATE.
- D11 (user's choice: C, keep as drawn; asked twice, final answer C, first answer A superseded). Instrument Serif with italics, Inter body, Geist Mono numbers and tracked caps labels stay. Known tell: this is one of the three default AI looks. It is recorded as the owner's taste call.
- D12 (user's choice: B, keep current wording). "No liquidation price", "Credit from LIUM Finance" and the repeated "most you can lose" lines stay. The footer ("credit") and the acknowledgement ("not an offer of ... credit") still contradict each other; counsel should settle the legal wording before real-money marketing.
- D13 (approved: B, no motion at launch). Only a 150 ms button press and the sheet slide; the builder adds nothing else.

Remaining below 8: the typeface tell and the wording, both kept by the owner's choice.

### Pass 5: Design system, 2/10 -> 5/10
D14 (user's choice: B, run /design-consultation before the web build).

Fixed inputs to the consultation:
- Black-and-white gradients and real stock logos.
- Rounded corners.
- Red only for walk-away and errors.
- Instrument Serif, Inter and Geist Mono, as drawn (D11).
- No motion beyond D13.
- The a11y baseline (D15).

Output: docs/lium-cash/DESIGN.md, Paper tokens and CSS variables in web/.

Applied without a question: the desktop terms box loses its red border (#C23B2E), under the owner's red rule. D4 replaces that box anyway.

Remaining: no tokens exist until the consultation runs (DT10).

### Pass 6: Responsive and accessibility, 3/10 -> 9/10
D15 (approved: A, WCAG 2.2 AA baseline and three screen sizes). Measured in Paper:
- The amount chips are 32 px tall.
- The legal line under Pay is 11 px #6B6B6B on the grey gradient, about 4.2:1.

The baseline:
- **Controls and text:** 44 px touch targets; legal text at least 13 px at 4.5:1 or better.
- **Keyboard:** a visible two-ring focus; sheets trap focus and close on Esc.
- **Screen readers:** wallet notices in an aria-live region; Pay in 3/6 is a radio group; amounts are read with units.
- **Motion:** reduced-motion is respected.
- **Screen sizes:** phone 390 as drawn; tablet 768 uses the phone layout centred at 560 px; desktop 1280+ uses the desktop layout.

Remaining: restyle the chips and legal text in Paper (DT11).

### Pass 7: Open design decisions: 1 resolved, 0 deferred
D16 (approved: A, chips plus a typed amount).
- Chips $100 / $250 / $500 / $1,000, plus a typed amount. The same control on mobile and desktop.
- Helper: "Up to $1,000 per plan during launch".
- Max is the lower of $1,000 and the stock's remaining `maxOpen` room; min is $50.
- Numbers update as the buyer types, and an over-limit amount shows its reason inline.
- The $2,500 chip is removed (approved cap).

### Design: NOT in scope
- Visual mockup generation: the gstack designer is not installed; Paper is the reference.
- Motion beyond the press and sheet slide: D13, until after launch.
- A new display typeface and new copy wording: the owner kept them (D11, D12); revisit after counsel.
- A full design system invented from scratch: D14 runs /design-consultation with the fixed inputs above, not a re-open.

### Design: what already exists
- The Paper states board covers:
  - wallet notices (pending, started, price moved)
  - market-closed and real-money banners
  - the paid, grace and ended cards
  - the empty and blocked cards.
- Mobile screens 1-5 and the desktop page are the base for every fix.
- The LIUM brand kit: ink ramp, signal colours, focus ring, the RollingNumber component (not used, D13), logo SVGs.
- Simple Icons stock glyphs already placed in Paper.
- web/middleware.ts: the geo-block, with the matcher narrowed to / and /plan/:stock (R18).

### Design implementation tasks
- [ ] **DT1 (P1, human: ~4h / CC: ~1h)** Paper and web: split the desktop page into routes, add the shared nav and smart landing, make the hero card non-clickable, remove Arc testnet, add "Have a plan? Manage it". Source: D3, R18. Files: Paper file, web/src/, web/middleware.ts. Verify: Playwright, where a US-geo request to /plans/:id loads and / is blocked.
- [ ] **DT2 (P1, human: ~1d / CC: ~1.5h)** Access checklist sheet (invite, Coinbase check, acknowledgement). Source: D4, R7, R17. Files: Paper, web/src/, web/api/. Verify: unit tests for the three outcomes; a wallet change re-runs the check.
- [ ] **DT3 (P1, human: ~4h / CC: ~1h)** Inline refusal and loading states per the state table. Source: D5, A5, R14. Files: Paper states board, web/src/. Verify: Playwright with mocked menu age, cap, pause and API down; Pay stays enabled during a pause.
- [ ] **DT4 (P1, human: ~2h / CC: ~30m)** Quote fetched on Pay, "Price updated" re-confirm, allowance before the quote for EOAs. Source: D6. Files: web/src/. Verify: a test where the quote changes between the estimate and Pay.
- [ ] **DT5 (P1, human: ~1d / CC: ~1.5h)** Wallet path notices (1 vs 2 signatures, balance checks, sponsor-empty fee ask, pending, rejected, confirmed -> Your plan). Source: D7. Files: Paper, web/src/. Verify: Playwright with a smart wallet and an injected EOA on Sepolia.
- [ ] **DT6 (P1, human: ~1d / CC: ~1h)** Delivery: batched claim for smart wallets, keeper buyer `claimFor` sweep, "Sending" / "In your wallet" / "Collect now" states. Source: D8, R10. Files: keeper/, web/src/, Paper. Verify: Sepolia run where an EOA payoff is claimed by the keeper within 10 minutes.
- [ ] **DT7 (P1, human: ~2h / CC: ~20m)** Walk-away sheet: stock-first wording, underwater variant, desktop dialog. Source: D9. Files: Paper, web/src/. Verify: a fixture with the stock worth less than owed shows the nothing-back copy.
- [ ] **DT8 (P1, human: ~3h / CC: ~45m)** Total payable row, disclosure line, contract-sourced numbers, each payment listed. Source: §2.3, outside voices. Files: web/src/, Paper. Verify: a fixture test where displayed totals equal the sum of contract instalments.
- [ ] **DT9 (P1, human: ~2d / CC: ~4h)** Opt-in email/Telegram reminders, 3 days and 1 day before due. Source: D10. Files: web/api/reminders, keeper/, web/src/, Paper. Verify: a test send on Sepolia; unsubscribe and delete work; no contact data on chain.
- [x] **DT10 (P1, human: ~4h / CC: ~1h)** (done 30 Nov 2026: docs/lium-cash/DESIGN.md written and approved; preview at docs/lium-cash/design-preview/index.html; Paper tokens still to add once Paper reconnects) Run /design-consultation with the fixed inputs and write DESIGN.md, Paper tokens and CSS variables. Source: D14. Files: docs/lium-cash/DESIGN.md, Paper, web/src/styles. Must run before T6. Verify: no raw hex values in web/src outside the tokens file.
- [ ] **DT11 (P1, human: ~3h / CC: ~1h)** WCAG 2.2 AA baseline and the three screen sizes. Source: D15. Files: Paper, web/src/. Verify: axe in Playwright, keyboard-only checkout, 44 px targets at 390 px.
- [ ] **DT12 (P1, human: ~2h / CC: ~45m)** Amount control: chips plus a typed amount, clamped to the cap and the stock's room, min $50. Source: D16. Files: Paper, web/src/, web/api/quote. Verify: unit tests for the clamp; $2,500 is impossible.
- [ ] **DT13 (P2, human: ~15m / CC: ~5m)** Terms box neutral border (superseded by DT2 if the box is removed). Source: owner's red rule. Files: Paper.

## Design Review Completion Summary
```
  +====================================================================+
  |         DESIGN PLAN REVIEW — COMPLETION SUMMARY                    |
  +====================================================================+
  | System Audit         | no DESIGN.md; UI scope: 7 Paper screens     |
  | Step 0               | 5/10; focus: all 7 passes                   |
  | Pass 1  (Info Arch)  | 4/10 → 9/10 after fixes                     |
  | Pass 2  (States)     | 3/10 → 9/10 after fixes                     |
  | Pass 3  (Journey)    | 5/10 → 9/10 after fixes                     |
  | Pass 4  (AI Slop)    | 6/10 → 7/10 after fixes                     |
  | Pass 5  (Design Sys) | 2/10 → 5/10 after fixes                     |
  | Pass 6  (Responsive) | 3/10 → 9/10 after fixes                     |
  | Pass 7  (Decisions)  | 1 resolved, 0 deferred                      |
  +--------------------------------------------------------------------+
  | NOT in scope         | written (4 items)                           |
  | What already exists  | written                                     |
  | TODOS.md updates     | 0 items proposed                            |
  | Approved Mockups     | 0 generated, 0 approved (designer missing)  |
  | Decisions made       | 14 added to plan (D3-D16)                   |
  | Decisions deferred   | 0                                           |
  | Overall design score | 2/10 → 5/10                                 |
  +====================================================================+
```
The overall score is the lowest pass. It stays at 5 until /design-consultation writes DESIGN.md (DT10). Pass 4 stays at 7 because the owner kept the serif look and the current wording (D11, D12).

TODOS.md: none proposed. Every remaining item is a task above (DT1-DT13) or an owner choice already recorded.

Unresolved design decisions: none.

## GSTACK REVIEW REPORT

| Review | Trigger | Why | Runs | Status | Findings |
|--------|---------|-----|------|--------|----------|
| CEO Review | `/plan-ceo-review` | Scope & strategy | 0 | — | — |
| Outside Review | codex via `/plan-eng-review`; codex + Claude subagent via `/plan-design-review` | Independent 2nd opinion | 2 | eng: completed; design: codex unverified (format), Claude subagent completed | eng: 6 findings, all resolved; design: 16 codex + 15 subagent findings, merged into D3-D16 |
| Eng Review | `/plan-eng-review` | Architecture & tests (required) | 1 | issues_open | 31 issues, 0 critical gaps |
| Design Review | `/plan-design-review` | UI/UX gaps | 1 | issues_open | score: 2/10 → 5/10, 14 decisions |
| DX Review | `/plan-devex-review` | Developer experience gaps | 0 | — | — |

- **OUTSIDE COVERAGE:**
  - Eng phase: codex (openai/gpt-6.1-sol) completed, with 6 findings resolved through R13-R18.
  - Design phase: codex ran to completion, but the gstack wrapper marked it unverified (untagged severities). Its 16 findings were read and used. The Claude subagent (in-host) completed with 15 findings.
- **CROSS-MODEL:**
  - Both design reviewers flagged the R18 dead end, late eligibility checks, the false reminder and delivery promises, the cap chip and the disclosure gaps.
  - They disagreed on quote expiry: Codex wanted a visible timer, Claude a silent refresh. The user chose a quiet refresh with changes shown (D6).
  - They also disagreed on 4 litmus checks.
- **VERDICT:** Eng and design reviews are complete with every finding mapped to tasks (T1-T8, DT1-DT13). Both show issues_open, meaning mapped work, not open decisions. The design score is held at 5 until /design-consultation writes DESIGN.md.

NO UNRESOLVED DECISIONS
