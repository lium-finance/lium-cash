# Quote service (T4)

The LIUM cash quote API signs the EIP-712 quotes that `PlanBook.openPlan` accepts and, for basket plans, the quotes that `BasketBook.openPlan` (version 2 or 3) accepts. It runs as two Vercel Functions in the `web/` project:

- `GET /api/menu`
- `POST /api/quote`

Code: `web/api/`. Tests: `web/api-tests/`, `test/QuoteSignature.t.sol` and `test/OwnQuoteSignature.t.sol`.

## Endpoints

### `GET /api/menu`

Returns today's menu as published by the pricing job (T5), with its age:

```json
{ "menu": { "version": 1, "chainId": 8453, "generatedAt": "…", "stocks": [ … ] }, "ageSeconds": 3600, "stale": false }
```

- The menu format is defined in `docs/lium-cash/menu.schema.json`; `menu.example.json` is a sample.
- `stale` turns true after `MENU_MAX_AGE_SECONDS` (48 hours). From then on, quotes are refused.

### `POST /api/quote`

Request:

```json
{ "buyer": "0x…", "stock": "0x…", "amountUsd": "1000", "periods": 6, "invite": "LIUM-ABCD-EFGH" }
```

- `amountUsd` is the position, in dollars with up to two decimals, from $50 to $1,000 at launch.
- Down payment, rate and fee come only from the menu. Values sent by the app are ignored.
- `invite` is needed only until the wallet has been admitted.

Answer, valid for 120 seconds:

```json
{
  "chainId": 8453, "planBook": "0x…",
  "quote": { "buyer": "0x…", "stock": "0x…", "principal": "650000000", "downBps": 3500, "ratePpb": 9863014, "feeBps": 0,
             "periods": 6, "period": 2592000, "grace": 259200, "expiry": "…", "nonce": "…" },
  "signature": "0x…",
  "maxPay": "350000000",
  "expiresAt": "2026-12-01T12:02:00.000Z",
  "summary": { "symbol": "NVDAc", "position": "1000000000", "down": "350000000", "fee": "0",
               "payments": ["112110000", "112110000", "112110000", "112110000", "112110000", "112070912"],
               "interest": "22620912", "total": "1022620912", "dueEverySeconds": 2592000, "graceSeconds": 259200, "usdcDecimals": 6 }
}
```

The app passes `quote`, `signature`, `maxPay` and its own `minUnits` to `openPlan` or `openPlanWithPermit`.

How the amounts are worked out:
- **Principal:** position × (1 − down).
- **Down payment, fee and instalment:** read from PlanBook (`quoteDown`, `quoteFee`, `instalmentFor`), so the contract is the only source of the maths (C2).
- **Payment schedule:** follows `PlanBook._pay` exactly.

### `POST /api/quote` with a basket

A body with a `basket` field asks for a LIUM cash basket plan on BasketBook version 2 or 3 (same quote type and signing domain): one plan buys every stock in the basket, 25% down, three instalments on days 35, 70 and 98, no interest. The buyer pays a fee with the down payment. Code: `web/api/_lib/basket.ts`.

Request:

```json
{ "buyer": "0x…", "basket": "big-tech-five", "amountUsd": "1000", "invite": "LIUM-ABCD-EFGH" }
```

- `basket` is a key from `OWN_BASKETS` in `web/api/_lib/own-pricing.ts`: `calm-four`, `nvda-barbell` or `big-tech-five`.
- `amountUsd` and `invite` work as they do for a stock.
- The down payment, the fee and the dates are fixed in `own-pricing.ts`. `periods` and `downBps` are no longer inputs; if sent, they are ignored.
- No menu is read. A basket quote does not depend on the daily menu or its age.

Answer, valid for 120 seconds:

```json
{
  "chainId": 8453, "basketBook": "0x…",
  "quote": { "buyer": "0x…", "basket": 1, "principal": "750000000", "downBps": 2500, "fee": "49000000",
             "due": [3024000, 6048000, 8467200], "coupons": ["27710000", "18480000", "7390000"],
             "grace": 0, "expiry": "…", "nonce": "…" },
  "signature": "0x…",
  "maxPay": "299000000",
  "expiresAt": "2026-12-01T12:02:00.000Z",
  "summary": {
    "basket": { "key": "big-tech-five", "name": "Big-Tech Five", "id": 1,
                "stocks": [{ "symbol": "AAPL", "address": "0x…" }, { "symbol": "MSFT", "address": "0x…" }] },
    "positionCents": "100000", "downCents": "25000", "feeCents": "4900", "payTodayCents": "29900",
    "instalments": [{ "number": 1, "dueAt": 1799150400, "amountCents": "25000" },
                    { "number": 2, "dueAt": 1802174400, "amountCents": "25000" },
                    { "number": 3, "dueAt": 1804593600, "amountCents": "25000" }],
    "volsAsOf": "2026-12-10", "flat": false
  }
}
```

The app passes `quote`, `signature` and `maxPay` to `BasketBook.openPlan`. The example lists two of the five stocks.

How the amounts are worked out:
- **Every amount** comes from `ownTerms` in `own-pricing.ts`, in whole cents. `summary` gives cents as decimal strings. `quote` gives USDC units: cents × `BasketBook.cent()`.
- **`quote.basket`** is the basket's number in BasketBook. The service reads `basketCount()` and every `getBasket(i)`, and picks the enabled basket that holds exactly this basket's stock tokens (`findOnchainBasket`).
- **`quote.due`** is seconds after the plan opens: each day × `OWN_DAY_SECONDS`.
- **`quote.coupons`** is what LIUM's treasury pays the funder, one for each instalment. The contract needs them in the signed quote. The buyer does not pay them, so `summary` leaves them out.
- **`maxPay`** is the down payment BasketBook itself works out (`quoteDown`) plus the fee. It is never above `payTodayCents`, and it can be up to one cent below: the pricing rule rounds the down payment up from the position, the contract rounds it up from the principal. The two agree when the position's cents divide by 4.
- **`summary.instalments[].dueAt`** is in unix seconds, counted from the quote. The plan's own dates count from the block it opens in, which is up to 120 seconds later.

### Agent links (read-only)

Three functions let a calendar or an AI agent read a wallet's plans. They read PlanBook only: no quote signer key, no store, no sign-in, and no country check (they are not in `web/middleware.ts`), because everything they return is already public on chain. Code: `web/api/_lib/plans.ts`, `calendar.ts` and `agent.ts`. Buyer page: docs.lium.finance/own (kept in the lium-docs repository). Spec: `docs/superpowers/specs/2026-12-10-reminders-agent-access-design.md`.

| Address | Answers |
|---|---|
| `GET /api/agent/plans?wallet=0x…` | JSON: each plan's stock, status, payments made and total, the next payment (amount, due date, last day to pay) with the unsigned transactions that pay it, and every payment still to come. Never cached, so an agent that reads again right after paying sees the new state |
| `GET /api/agent/calendar?wallet=0x…` | An iCalendar feed: one event per payment still to come, with alerts 3 days and 1 day before. Cached at the edge for 5 minutes |
| `POST /api/mcp` | A stateless connector (Model Context Protocol, streamable HTTP, JSON answers). Tools: `list_plans`, `get_plan`, `prepare_payment`. `GET` answers 405 |
| `GET /llms.txt` | A plain-text guide to the three above |

- **Refusals:** 400 for a missing or malformed wallet, 405 for the wrong method, 503 when `PLANBOOK_ADDRESS` is not set or the chain cannot be read.
- **Paying:** `prepare_payment` returns unsigned transactions only: a USDC `approve` for exactly the next payment when the payer's allowance is short, then `PlanBook.pay(planId)`. The server never signs, never sends and never holds funds. Any wallet can pay a plan, and each send pays exactly one payment.
- **Basket plans:** only where a BasketBook version 2 address is set (`ownBasketBook`, the same switch as `what_if`). Then `list_plans` gives every plan a `kind`, `"stock"` or `"basket"` (the two books number their plans apart), and `get_plan` and `prepare_payment` take an optional `kind`, default `"stock"`. A basket payment is a USDC `approve` to BasketBook for exactly `nextPayment(planId)`, then `BasketBook.pay(planId)`; a plan that is not open is refused. The plans link and the calendar carry basket plans too. With no address, the tools, their descriptions and their answers are exactly the stock-only ones.
- **Shape:** the answer has `transactions`, in the order to send them, and `steps`, one line of plain words for each. A transaction is a plain object with exactly `to`, `data`, `value` (a decimal string, always `"0"`) and `chainId`: the raw-transaction shape wallets and wallet services take, Bankr's wallet API among them (read from its documentation, not tested with a Bankr wallet). The plain link carries the same pair under `nextPayment.pay`.
- **Known limit, paying:** `PlanBook.pay` takes a plan number and no payment number, so a prepared pay step pays whichever payment is next when it lands. If another wallet pays first, the same step pays the following payment. The answer tells the agent to read the plan again right before sending and to stop if `paymentsMade` has moved. A payment-number check belongs in the next PlanBook.
- **Counts:** `paymentsMade` is PlanBook's own count of regular payments. Paying off early ends a plan without adding to it, so such a plan reads `paid_off` with `paidOffEarly: true`.
- **List size:** the plans link, `list_plans` and the calendar cover a wallet's newest 50 plans (`MAX_PLANS`). When there are more, the answer carries `olderPlansNotListed` and says so in its first line of advice; `get_plan` reads any plan by number. The calendar cannot say so.
- **Amounts** come from `paymentSchedule` in `web/api/_lib/schedule.ts`, the same code the app and the keeper use.
- **Settings:** none of their own. They use `QUOTE_CHAIN_ID`, `QUOTE_RPC_URL` and `PLANBOOK_ADDRESS` from the table below, and build links from the address the request came in on.
- **Name:** agents and calendars see the product as `BRAND` in `web/api/_lib/plans.ts` (LIUM cash). Calendar event ids carry the contract address, not the name.
- **Function count:** the build has 11 functions under `api/` plus the middleware, and that is the Hobby plan's limit of 12: the middleware counts. On 13 Dec 2026 a twelfth file, `api/requests.ts`, made Vercel refuse the preview deployment (`exceeded_serverless_functions_per_deployment`). So a new route shares a file: basket quotes share `api/quote.ts`, and basket requests share `api/menu.ts`.
- **Smoke test (Base Sepolia only):** `FAUCET_KEY_FILE=…/keys/SEPOLIA_FAUCET.json npx vite-node scripts/agent-smoke.ts` opens a test plan and pays one payment with exactly what `prepare_payment` returned.

## Refusals

Every refusal is `{ "error": "<code>", "message": "<text for the buyer>" }`.

The service fails closed: if it cannot read the menu, the chain, the attestations or the invite store, it refuses and signs nothing. Checks run in this order:

| Code | Status | When |
|---|---|---|
| `bad_request` | 400 | Malformed body |
| `amount_out_of_range` | 400 | Outside $50 to $1,000, or the principal is above the stock's `maxPrincipal` |
| `country_unknown`, `country_blocked` | 451 | No IP country, or the country is US or GB (Vercel geolocation) |
| `prices_unavailable` | 503 | Menu missing, invalid, older than 48 hours, or for another chain |
| `not_offered` | 404 | Stock or plan length not on the menu, or the stock is disabled in PlanBook |
| `not_verified`, `country_not_verified` | 403 | No Coinbase Verified Account, or no Verified Country attestation |
| `country_blocked` | 451 | The Verified Country is blocked |
| `verification_unavailable` | 503 | The attestations could not be read |
| `invite_required`, `invite_unknown`, `invite_taken` | 403 | No invite, a code that was never issued, or a code bound to another wallet |
| `invite_unavailable` | 503 | The invite store could not be reached |
| `paused` | 503 | PlanBook is paused |
| `market_closed` | 409 | `marketClosed` is true now or at the quote's expiry |
| `corporate_action` | 409 | Coinbase's registry pause is on for the stock |
| `price_unavailable` | 503 | PlanBook cannot price the stock (stale feed, sequencer down) |
| `stock_full` | 409 | `capacityLeft(stock)` is below the principal |
| `quotes_unavailable` | 503 | Something LIUM must fix (see below) |

`quotes_unavailable` covers these cases, and each one is logged:
- missing or bad settings
- the signer key does not match `PlanBook.quoteSigner()`
- the menu is outside PlanBook's term envelope or would start underwater
- the treasury Safe's allowance or balance is below the principal

**Order of checks:** Coinbase Verifications run before the invite check, so an unverified wallet cannot use up a code.

**Mainnet locks:** on Base mainnet, US and GB must stay blocked. The Coinbase Verifications check is on by default there and can be switched off with `REQUIRE_COINBASE_VERIFICATIONS=false`; the IP country block and the buyer's own statement on the first-plan sheet then remain.

**Invites are off (13 Dec 2026):** no invite is needed to buy. `REQUIRE_INVITE=true` switches the invite check back on, on either network, and then the invite store must be configured. Until 13 Dec 2026 Base mainnet forced invites on.

### Basket quotes

A basket quote uses the same codes, statuses and order, read against BasketBook. `prices_unavailable` never comes back, because no menu is read. These rows differ:

| Code | Status | When |
|---|---|---|
| `bad_request` | 400 | Also when `basket` is not a key made of lower-case letters, digits and hyphens. A number, as version 1 took, is refused |
| `not_offered` | 404 | The key is not in `OWN_BASKETS`. Checked before Coinbase Verifications |
| `not_open_yet` | 409 | The basket is priced but cannot open yet. Checked after the invite and before the market. Message: "This basket is priced but not open yet." |
| `market_closed` | 409 | Version 2 only: `marketClosed` is true now or at the quote's expiry. Version 3 does not refuse (see below) |
| `amount_out_of_range` | 400 | Outside $50 to $1,000, or the principal is above the basket's `maxPrincipal` |
| `corporate_action` | 409 | Coinbase's registry pause is on for any stock in the basket |
| `price_unavailable` | 503 | The sequencer is down or came back less than an hour ago, a stock's feed is stale, zero or unreadable, or a stock's pool price is more than `QUOTE_MAX_POOL_DISCOUNT_BPS` below its feed (logged `pool_below_feed`). While the market is closed, that last case has its own message: "A stock in this basket trades more than 1% below its last official price, so a plan cannot start right now. Plans start again when the prices are closer or when the US market reopens." (the percentage is the setting) |
| `price_above_band` | 503 | A stock's pool price is more than the basket's `bandBps` above its feed, so `openPlan` would revert: the pool's router refuses the purchase with "Too little received", and BasketBook's own check behind it is `ShortUnits`. The app puts both in the same words. The check compares pool prices before the pool's fee (0.016% to 0.031% on 12 December 2026) and before the size of the purchase, so a stock that close under the band passes it and `openPlan` still reverts: no USDC is paid, and the app shows those words where the wallet passes the reason on. Checked right after the pool-below-feed check, only while that check is on (`QUOTE_MAX_POOL_DISCOUNT_BPS` above 0). Logged `pool_above_band`. Message while the market is closed: "A stock in this basket trades more than 1% above its last official price, so a plan cannot start right now. The official price does not move until the US market reopens. Try again later." While it is open: "A stock in this basket trades more than 1% above its official price, so a plan cannot start right now. Try again in a few minutes." (the percentage is the basket's band) |
| `stock_full` | 409 | `capacityLeft(basket)` is below the principal |

`not_open_yet` covers three cases:
- `OWN_BASKET_BOOK_ADDRESS` is unset or malformed
- the contract at that address does not answer `QUOTE_TYPEHASH()` with version 2's type hash (version 1, or no contract)
- the contract lists no enabled basket with exactly this basket's stock tokens, or `own-pricing.ts` lists no tokens for this chain

**Market hours.** The service tells the versions apart on chain: version 3 answers `CLOSED_FEED_AGE()` (5 days), version 2 reverts. There is no setting.
- Version 2 refuses a new plan while `marketClosed` is true now or at the quote's expiry (`market_closed`).
- Version 3 signs at all hours. While the market is closed, `openPlan` takes each stock's last official (Chainlink) price up to `CLOSED_FEED_AGE` old. The service uses that limit for its feed check only when the market is closed now and at the quote's expiry. When it reopens before the quote expires, the purchase may land after the reopening, so the basket's own `maxFeedAge` applies.
- The price band is the same at all hours: each stock must buy at least `(10000 - bandBps) / 10000` of the units its USDC buys at the feed price. The pool checks above refuse before the customer sends a transaction that would fail.

Calm Four and NVDA Barbell answer `not_open_yet` until BasketBook lists them. They are never dropped from the price list.

`quotes_unavailable` for a basket covers these cases, and each one is logged:
- missing or bad settings
- the signer key does not match `BasketBook.quoteSigner()`
- the quote is outside `BasketBook.terms()`: the number of instalments, the gap between two dates, the grace, the fee cap or the coupon cap; or its down payment is below the basket's `minDownBps`
- the funder's allowance or balance is below the principal, or the treasury's is below the coupons. When one address is both, it needs the principal and the coupons together
- BasketBook could not be read

Nothing is signed unless every check passed.

## Settings (Vercel environment variables)

| Variable | Example | Notes |
|---|---|---|
| `QUOTE_CHAIN_ID` | `8453` | 8453 or 84532 |
| `QUOTE_RPC_URL` | `https://…` | A Base RPC the function can reach; https only |
| `PLANBOOK_ADDRESS` | `0x…` | After the T8 deploy |
| `QUOTE_SIGNER_KEY` | `0x…` | 32-byte key whose address is `PlanBook.quoteSigner()`. Sensitive; KMS later |
| `MENU_URL` | `https://…/menu.json` | Where T5 publishes the menu (Vercel Blob) |
| `OWN_BASKET_BOOK_ADDRESS` | `0x…` | Optional. BasketBook version 2, for basket quotes. Unset or malformed: every basket quote answers `not_open_yet` and nothing else changes. When set, the gas sponsor and bundler proxies also accept BasketBook calls (`openPlan`, `pay`, `payoff`, `stop`, `claim`). Its `quoteSigner()` must be the address of `QUOTE_SIGNER_KEY`. The app has its own build-time setting, `VITE_OWN_BASKET_BOOK` |
| `BASKET_BOOK_ADDRESS` | | No longer read. It named the version-1 BasketBook, which signs another quote type. It can be removed |
| `OWN_GRACE_SECONDS` | `0` | Grace written into every basket quote, in seconds. Default 0. Must fit `BasketBook.terms()` |
| `OWN_DAY_SECONDS` | `86400` | Length of one "day" of a basket plan's dates. Default 86400. A test network can set less to run the 98 days in minutes. On Base mainnet any other value is refused as a bad setting, which stops stock quotes too |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | | Invite store; required when invites are on. The Vercel Upstash integration's `KV_REST_API_URL` and `KV_REST_API_TOKEN` work too |
| `REQUIRE_COINBASE_VERIFICATIONS` | `false` | Default on for mainnet, off on Base Sepolia |
| `REQUIRE_INVITE` | | Default off on both networks. `true` asks every new wallet for an invite code |
| `BLOCKED_COUNTRIES` | `US,GB` | Must include US and GB on mainnet |
| `MIN_POSITION_USD`, `MAX_POSITION_USD` | `50`, `1000` | Launch limits |
| `QUOTE_TTL_SECONDS` | `120` | 30 to 600 |
| `QUOTE_MAX_POOL_DISCOUNT_BPS` | `100` on Base mainnet, `0` elsewhere | Refuse to sign while a stock's pool price is more than this far below its Chainlink price (100 = 1%). `0` turns the check off |
| `MENU_MAX_AGE_SECONDS` | `172800` | 48 hours |
| `PLAN_PERIOD_SECONDS`, `PLAN_GRACE_SECONDS` | `2592000`, `259200` | Must fit PlanBook's envelope |
| `RESEND_API_KEY`, `REMINDER_FROM_EMAIL` | | Email reminders: the confirmation code is sent from here. Without both, the email channel stays hidden. Sensitive |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_NAME`, `TELEGRAM_WEBHOOK_SECRET` | | Telegram reminders: the bot, its username, and the secret Telegram sends with each webhook call to `/api/telegram`. Without them the Telegram channel stays hidden. Sensitive |

The reminder settings are pushed by `web/scripts/reminders-setup.sh`, which also sets the keeper's side and registers the bot's webhook; see `docs/lium-cash/keeper.md`. The reminder opt-ins live in the same store as the invites.

## Basket requests

`POST /api/menu` takes `{ "tickers": ["AAPL", "NVDA", "TSLA"], "amountUsd": 250 }` from the "Build your own basket" page (`/request`): 2 to 7 of the ten stock tokens a basket can hold, each once, and an amount from $50 to $1,000 in $50 steps. It answers `{ ok, mix, state }`, where `state` is `pending` until the team decides. It needs only the store; it reads no chain and signs nothing.

- **400** a mix that cannot be considered. **409** a mix that is already a basket. **429** more than one request a minute from one caller. **503** no store.
- A caller counts once per mix in 30 days. The caller's address is hashed before it is used as a key; the store never holds it.
- The page `/request` is blocked in the United States and the United Kingdom with the other new-plan pages (`web/middleware.ts`). The service itself does not read the country.
- The team reads and decides with `node web/scripts/basket-requests.mjs list | approve <MIX> | decline <MIX>`. Approving records the decision only: opening a basket is still a change to `own-pricing.ts` and a listing in BasketBook.

## Invites

Invites are off since 13 Dec 2026, so this section applies only when `REQUIRE_INVITE=true`. Issue codes with:

```bash
UPSTASH_REDIS_REST_URL=… UPSTASH_REDIS_REST_TOKEN=… node web/scripts/invites.mjs issue 20
```

Check them with `… list`. How codes work:
- A code binds to the first verified wallet that uses it.
- After that, the wallet needs no code.
- A code that was never issued is refused.

## Coinbase Verifications

The service reads the Coinbase Indexer and EAS on Base. Contract addresses and schema ids are kept separately for each chain, in `web/api/_lib/verifications.ts`; source: github.com/coinbase/verifications.

Each attestation must:
- be for this wallet
- use the expected schema
- not be revoked
- not have expired

Two more checks:
- The Verified Account flag must be true.
- The Verified Country must be a two-letter code that is not blocked.

A live read against Base mainnet on 1 Dec 2026 worked for both verified and unverified wallets. Coinbase describes these attestations as informational, so they are one gate among several.

## Tests

```bash
forge build
cd web && npm test
npm run typecheck:api
forge test --match-path test/QuoteSignature.t.sol
forge test --match-path test/OwnQuoteSignature.t.sol
```

- **`npm test` (vitest):** covers the refusal rules, the worked example ($112.11 × 5, last $112.07, interest $22.62), the menu format, the settings rules, the attestation checks, the invite store calls, the handlers, and a check of every ABI entry against the compiled PlanBook.
- **Baskets (`web/api-tests/basket.test.ts`):** the service's and the app's BasketBook ABI against the compiled contract, the signed type against `src/BasketBook.sol`, the digest built by hand the way `hashQuote` builds it, the worked example ($1,000 of Big-Tech Five: $250 down, $49 fee, three payments of $250), every refusal, and the chain reader against a stand-in for the chain.
- **`QuoteSignature.t.sol`:** deploys PlanBook on the fixture's chain and address. It checks that the service's digest equals `hashQuote` and that the service's signature recovers to the signer.
- **`OwnQuoteSignature.t.sol`:** the same for a basket quote, with its lists of dates and coupons: BasketBook version 2 against `test/fixtures/basket-quote.json`. It also checks `QUOTE_TYPEHASH()`, and that `maxPay` is the down payment `quoteDown` gives plus the fee.
- **The basket fixture** is the answer of `makeBasketQuote`, the function behind `POST /api/quote`, for $1,000 of Big-Tech Five. `web/api-tests/basket.test.ts` writes it. It holds what `openPlan` takes (`quote`, `signature`, `maxPay`) and where it is valid (`chainId`, `basketBook`, `signer`). Amounts are decimal strings, as the service sends them.
- **Changing a quote type:** regenerate both fixtures with `UPDATE_FIXTURE=1 npm test`.

## Not done here

- **Middleware:** narrowing the geo-block to the landing page, stock picker and quote API (R18) waits for the T6 routes. The current middleware still blocks US and GB on every route, including both APIs.
- **No rate limit:** per IP or per wallet. The 120-second expiry, nonces, caps and the Safe allowance bound the damage.
- **KMS signer:** the signer is an environment key for now. A KMS signer can replace it behind the same `QuoteSigner` interface.
- **Tested only against fakes so far:**
  - **Chain reader** (`web/api/_lib/chain.ts`): it has never read a deployed PlanBook, including how it maps revert reasons to "price unavailable". Its first real run is on the Base Sepolia PlanBook (T8).
  - **Basket reader** (`basketBookReader` in `web/api/_lib/basket.ts`): it has never read a deployed BasketBook version 2. Its first real run is on Base mainnet, because `own-pricing.ts` lists stock tokens for Base only; on Base Sepolia every basket answers `not_open_yet`, so `OWN_DAY_SECONDS` has no use there until test tokens are listed.
  - **Invite store:** the Upstash `EVAL` call and `web/scripts/invites.mjs` have never run against a real store.
  - **Vercel:** this has not run on a Vercel deployment with real settings.
- **Tested live:** the Coinbase Verifications read is the only integration checked against Base mainnet.
