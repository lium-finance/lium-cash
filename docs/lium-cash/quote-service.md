# Quote service (T4)

The LIUM Own quote API signs the EIP-712 quotes that `PlanBook.openPlan` accepts. It runs as two Vercel Functions in the `web/` project:

- `GET /api/menu`
- `POST /api/quote`

Code: `web/api/`. Tests: `web/api-tests/` and `test/QuoteSignature.t.sol`.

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
- **Shape:** the answer has `transactions`, in the order to send them, and `steps`, one line of plain words for each. A transaction is a plain object with exactly `to`, `data`, `value` (a decimal string, always `"0"`) and `chainId`: the raw-transaction shape wallets and wallet services take, Bankr's wallet API among them (read from its documentation, not tested with a Bankr wallet). The plain link carries the same pair under `nextPayment.pay`.
- **Known limit, paying:** `PlanBook.pay` takes a plan number and no payment number, so a prepared pay step pays whichever payment is next when it lands. If another wallet pays first, the same step pays the following payment. The answer tells the agent to read the plan again right before sending and to stop if `paymentsMade` has moved. A payment-number check belongs in the next PlanBook.
- **Counts:** `paymentsMade` is PlanBook's own count of regular payments. Paying off early ends a plan without adding to it, so such a plan reads `paid_off` with `paidOffEarly: true`.
- **List size:** the plans link, `list_plans` and the calendar cover a wallet's newest 50 plans (`MAX_PLANS`). When there are more, the answer carries `olderPlansNotListed` and says so in its first line of advice; `get_plan` reads any plan by number. The calendar cannot say so.
- **Amounts** come from `paymentSchedule` in `web/api/_lib/schedule.ts`, the same code the app and the keeper use.
- **Settings:** none of their own. They use `QUOTE_CHAIN_ID`, `QUOTE_RPC_URL` and `PLANBOOK_ADDRESS` from the table below, and build links from the address the request came in on.
- **Name:** agents and calendars see the product as `BRAND` in `web/api/_lib/plans.ts` (LIUM Own). Calendar event ids carry the contract address, not the name.
- **Function count:** the build now has 11 functions under `api/` plus the middleware, and Vercel built and deployed that set as a preview. The Hobby plan allows 12 functions, so check the limit before adding another. Basket quotes share `api/quote.ts` for this reason.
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

**Mainnet locks:** on Base mainnet, invites cannot be turned off, and US and GB must stay blocked. The Coinbase Verifications check is on by default there and can be switched off with `REQUIRE_COINBASE_VERIFICATIONS=false`; the invite, the IP country block and the buyer's own statement on the first-plan sheet then remain.

## Settings (Vercel environment variables)

| Variable | Example | Notes |
|---|---|---|
| `QUOTE_CHAIN_ID` | `8453` | 8453 or 84532 |
| `QUOTE_RPC_URL` | `https://…` | A Base RPC the function can reach; https only |
| `PLANBOOK_ADDRESS` | `0x…` | After the T8 deploy |
| `QUOTE_SIGNER_KEY` | `0x…` | 32-byte key whose address is `PlanBook.quoteSigner()`. Sensitive; KMS later |
| `MENU_URL` | `https://…/menu.json` | Where T5 publishes the menu (Vercel Blob) |
| `BASKET_BOOK_ADDRESS` | `0x…` | Optional. BasketBook, for basket quotes: `POST /api/quote` with a `basket` id (pooled basket plans). Unset or malformed: basket quotes are refused and nothing else changes. The gas sponsor and bundler proxies then also accept BasketBook calls. Its `quoteSigner()` must be the same key as `QUOTE_SIGNER_KEY`. The app shows baskets only when `VITE_BASKET_BOOK` is also set at build time |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | | Invite store; required when invites are on. The Vercel Upstash integration's `KV_REST_API_URL` and `KV_REST_API_TOKEN` work too |
| `REQUIRE_COINBASE_VERIFICATIONS`, `REQUIRE_INVITE` | `false` | Default on for mainnet, where invites are forced on. Both can be off on Base Sepolia |
| `BLOCKED_COUNTRIES` | `US,GB` | Must include US and GB on mainnet |
| `MIN_POSITION_USD`, `MAX_POSITION_USD` | `50`, `1000` | Launch limits |
| `QUOTE_TTL_SECONDS` | `120` | 30 to 600 |
| `QUOTE_MAX_POOL_DISCOUNT_BPS` | `100` on Base mainnet, `0` elsewhere | Refuse to sign while a stock's pool price is more than this far below its Chainlink price (100 = 1%). `0` turns the check off |
| `MENU_MAX_AGE_SECONDS` | `172800` | 48 hours |
| `PLAN_PERIOD_SECONDS`, `PLAN_GRACE_SECONDS` | `2592000`, `259200` | Must fit PlanBook's envelope |
| `RESEND_API_KEY`, `REMINDER_FROM_EMAIL` | | Email reminders: the confirmation code is sent from here. Without both, the email channel stays hidden. Sensitive |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_NAME`, `TELEGRAM_WEBHOOK_SECRET` | | Telegram reminders: the bot, its username, and the secret Telegram sends with each webhook call to `/api/telegram`. Without them the Telegram channel stays hidden. Sensitive |

The reminder settings are pushed by `web/scripts/reminders-setup.sh`, which also sets the keeper's side and registers the bot's webhook; see `docs/lium-cash/keeper.md`. The reminder opt-ins live in the same store as the invites.

## Invites

Issue codes with:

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
```

- **`npm test` (vitest):** covers the refusal rules, the worked example ($112.11 × 5, last $112.07, interest $22.62), the menu format, the settings rules, the attestation checks, the invite store calls, the handlers, and a check of every ABI entry against the compiled PlanBook.
- **`QuoteSignature.t.sol`:** deploys PlanBook on the fixture's chain and address. It checks that the service's digest equals `hashQuote` and that the service's signature recovers to the signer.
- **Changing the quote type:** regenerate the fixture with `UPDATE_FIXTURE=1 npm test`.

## Not done here

- **Middleware:** narrowing the geo-block to the landing page, stock picker and quote API (R18) waits for the T6 routes. The current middleware still blocks US and GB on every route, including both APIs.
- **No rate limit:** per IP or per wallet. The 120-second expiry, nonces, caps and the Safe allowance bound the damage.
- **KMS signer:** the signer is an environment key for now. A KMS signer can replace it behind the same `QuoteSigner` interface.
- **Tested only against fakes so far:**
  - **Chain reader** (`web/api/_lib/chain.ts`): it has never read a deployed PlanBook, including how it maps revert reasons to "price unavailable". Its first real run is on the Base Sepolia PlanBook (T8).
  - **Invite store:** the Upstash `EVAL` call and `web/scripts/invites.mjs` have never run against a real store.
  - **Vercel:** this has not run on a Vercel deployment with real settings.
- **Tested live:** the Coinbase Verifications read is the only integration checked against Base mainnet.
