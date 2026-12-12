# Keeper and pricing job (T5)

One Python service on Railway (`keeper/`) runs the daily pricing job and the keeper loop, as decided in R11.

The pricing job:
- prices the menu every day from listed option prices
- publishes `menu.json`, which the quote service reads

The keeper:
- settles plans past grace (basket plans: stops them under the keep rule)
- pushes claimable balances to their owners
- sends opt-in payment reminders
- posts a daily book report

**Pricing-only mode:** with no `PLANBOOK_ADDRESS` set, the service only prices and publishes the menu. That is how it runs before PlanBook is deployed (T8), and no keeper key is needed.

**Dry run is the default.** Until `DRY_RUN=false`:
- every transaction is simulated and logged, and none is sent
- no reminder goes out
- the menu is priced but not published

## Where it runs (checked 10 Dec 2026)

- **Railway:** project `lium-cash`, service `keeper`. It was deployed with `railway up` from `keeper/`, so it is not connected to GitHub yet.
  - **Start command:** `python -m lium_keeper run`, set on the service. `keeper/railway.json` has the same values, but Railway is retiring config files.
  - **Restart:** on failure, up to 10 times.
  - **Mode:** live on Base mainnet (`KEEPER_CHAIN_ID=8453`, `PLANBOOK_ADDRESS` is the mainnet PlanBook, `DRY_RUN=false`). It also prices and publishes the menu and the chart prices.
- **Railway, service `keeper-sepolia`:** the live keeper on Base Sepolia. It runs every 2 minutes, posts test-feed prices and publishes `menu-84532.json`. See `docs/lium-cash/sepolia.md`.
- **Vercel Blob:** store `lium-cash-menu`, public, region iad1, linked to the `lium-strike` Vercel project. The menu is at `https://3ardkxpx0h8s67ot.public.blob.vercel-storage.com/lium-cash/menu-8453.json`, which is the quote service's `MENU_URL`.
- **Keeper key:** `0xaFb3A8301273215c8f48D7e117f94D917B7cb373`.
  - **Where the key is:** in `keys/lium-cash-keeper.json`, which is gitignored, and in the Railway variable `KEEPER_PRIVATE_KEY`.
  - **Funding:** it needs a little ETH on Base for gas; check its balance before relying on it.
- **Not set up yet on the mainnet keeper (10 Dec 2026):**
  - the ops channel (`ALERT_WEBHOOK_URL`, or `OPS_TELEGRAM_CHAT_ID` with the bot)
  - reminders: the store, Resend, the Telegram bot and `APP_URL` are all unset, so it sends no reminders. `web/scripts/reminders-setup.sh` sets them; see "To turn the channels on" below

## What it does

**Every loop** (`LOOP_SECONDS`, default 5 minutes):

1. **Settle.** Each active plan past `defaultAt` is settled with `settle`, but only while the market is open, so prices are live.
   - **Corporate-action pause:** if the stock is paused, the keeper waits and alerts once (R14).
   - **Dead feed:** if `settle` cannot price the plan, the feed is dead (`feedDead`), and `FALLBACK_DELAY` has passed, it alerts once and sends nothing. `settleWithoutPrice` gives every unit to the funder, so a person checks the feed and sends it (R13).
   - **Anything else:** alerted once per plan and reason.
   - **Basket plans (BasketBook version 2):** each active plan past `defaultAt` is stopped with `stop` (the keep rule): the buyer keeps the units paid for and the funder takes the rest. `stop` reads no price, so the keeper waits for nothing: not the market, not a corporate-action pause, not a feed. A stop that fails is alerted once per plan and reason.
2. **Sweep** (R10, design D8). `claimFor` only ever pays an account its own balance.
   - **The funder's USDC** (instalments, payoffs, fees), once it reaches `MIN_SWEEP_USDC` ($10).
   - **Stock the funder took** in a settlement.
   - **Each buyer's stock** from repaid or settled plans.
   - **Basket plans:** the funder's USDC is instalments and coupons, and its stock is the unpaid units of stopped plans. The treasury's USDC (fees, and coupons that came back) is swept from the same $10. Each plan's own funder and treasury are swept, not only the book's current ones. A buyer's units are swept while the plan is still open, because every payment makes units the buyer's at once.
   - A plan that is closed and fully swept is never read again.
3. **Remind** (design D10). Opt-in Telegram or email, 3 days and 1 day before each due date, once per payment. A reminder is marked as sent in Upstash only after a channel delivers it, so a failed send is retried on the next loop.
   - **Basket plans** are due on their own dates, not every 30 days: 35, 70 and 98 days after the start for the LIUM cash baskets. The plan stores them as seconds after its start; the keeper does not add them up itself but asks the contract (`nextDue`, and `defaultAt` for stops). Instalments are fixed, with no interest, and the last one is what is left. The reminder says what happens if the payment is missed: the plan stops, the buyer keeps what is paid for and owes nothing more.
4. **Health.** A low keeper gas balance (under `MIN_KEEPER_ETH`) is alerted at most once a day.

**Every day:**

- **Pricing**, at `PRICING_HOUR_UTC` (15:00), on every day including weekends, so Monday morning still has a menu under 48 hours old.
  - **Failed or partial runs:** a run that fails, or leaves stocks out, is retried hourly, at most 4 times a day.
  - **Alerts:** the ops channel gets one alert a day, not one per attempt.
  - **Source down:** after 3 failed fetches in a row the run stops, so a blocked source never stalls settlement.
  - **Retries:** a retry never replaces a fuller menu published earlier that day.
  - **Nothing priced:** nothing is published, and the last menu stays valid until it is 48 hours old.
- **Daily report** to the ops channel, at `REPORT_HOUR_UTC` (22:00). Per stock (per basket in the basket report):
  - active plans and open principal against `maxOpen`
  - plans in grace, and plans past grace (a basket plan past grace is stopped on the next loop)

  For the book as a whole:
  - the funder's claimable USDC, wallet and allowance
  - basket report only: the same three numbers for the treasury, which puts up the coupons of every new plan
  - keeper gas
  - pause state
  - when the menu was last published

## Pricing

The model is the 27 Nov menu model, ported from `own/research/2026-11-27-lium-funded-bnpl/menu.py` and `pick.py`, with inputs from Nasdaq's delayed option chains.

**Volatility inputs:**
- **Month one:** the put nearest 72% of spot, about 30 days out.
- **Months 2-6:** forward volatilities from the puts nearest 75% of spot, about 3 and 6 months out.

**Assumptions:**
- Exit cost 5%.
- Funding at `PRICING_FUNDING_RATE` (4.3%).
- Rule since 11 Dec 2026: quote = break-even + 1.5%, rounded up to 0.1%, for 3 and 6 payments at 25, 30, 40 and 50% down. The rate falls as the down payment rises and is repriced with every menu run. A term above the 12% cap is left out.
- The live PlanBook signs no rate under 5,000,000 ppb a period (6.08% a year), so a quote below that is raised to 6.1%.
- Until 11 Dec 2026 every plan was at 12% APR exactly: quote = break-even + 3%, rounded up to 0.5%, and the down payment was the smallest of 25/30/35/40/50% whose quote fit under 12%. `model.pick` still holds that rule, for the tests that reproduce the launch menu.

**Periods:** the production model uses PlanBook's periods: 30 days at APR × 30/365 a period, so 12% is 9,863,014 ppb.

**Tests:**
- With the research's monthly convention, the 27 Nov menu comes back exactly for all 10 launch stocks: down payment, quote, walk-away rate and expected loss.
- With PlanBook's convention, every down payment is unchanged.
- Parsing the saved 25 Nov AAPL chain gives the research's volatilities: 0.5605, 0.40 and 0.3567.

**Live run, 1 Dec 2026** (not published). All 10 stocks priced from Nasdaq:
- AAPL and the other big-tech names are at 25% down.
- NVIDIA is at 35% (Pay in 3) and 30% (Pay in 6). Volatility fell from 25 Nov, when it was 40% and 35%. The strikes used were checked: moneyness 0.720 to 0.763, and chains dated 1 Dec.
- MSTR is at 50%.
- The quote service's parser accepted the menu.

### Baskets (12 Dec 2026: BasketBook version 2)

The keeper no longer prices baskets. `menu.json` holds stocks only.

- **Where basket prices come from:** the fee and the coupons of a LIUM cash basket plan come from the quote service's fixed pricing line (`web/api/_lib/own-pricing.ts`) and are signed into each quote. The contract keeps them with the plan.
- **Removed:** the basket model (`keeper/lium_keeper/pricing/baskets.py`), its correlation matrix and the `baskets` key of the menu. The menu schema still allows the key; the keeper does not write it.
- **`keeper/baskets.json`** now holds two things:
  - `books`: the version-2 BasketBook per chain id, used when `OWN_BASKET_BOOK_ADDRESS` is not set. It is empty until version 2 is deployed.
  - the three LIUM cash baskets on Base, equal weights, for reference: Calm Four (BRK.B, KO, MCD, AAPL), NVDA Barbell (NVDA, BRK.B, KO, MCD, AAPL) and Big-Tech Five (AAPL, MSFT, GOOGL, AMZN, META). The keeper does not read this list: it takes each basket's name and stocks from the contract.
- **Versions 2 and 3.** The keeper's copy of the BasketBook ABI is version 3's. Everything the keeper calls (`stop`, the plan reads, `claimFor`) is the same in version 2, so the same keeper serves either. Version 3 starts new plans at all hours; stopping a late plan never depended on market hours, so the keeper's work does not change. After the switch-over in [basketbook-v3-deploy.md](basketbook-v3-deploy.md), put the version 3 address in `books` or in `OWN_BASKET_BOOK_ADDRESS`. It must never be pointed at the version-1 book (`0xAA9861012eB02b5936AF987507D9FF3a236861DA` on Base), so that address is not in `books`, and the old `BASKETBOOK_ADDRESS` setting is not read. Plans on the version-1 book are not served by this keeper.
- **No book, no basket work.** With no address set and none in the file, the keeper connects to PlanBook alone and says nothing about baskets.
- **To turn basket work on** after version 2 is deployed: set `OWN_BASKET_BOOK_ADDRESS` on the keeper's Railway service, or add the address to `books` and upload the keeper.
- **What the keeper does for basket plans:** stop, sweep, remind and report. See "What it does" above.

**Publishing:** `menu.json` goes to Vercel Blob at `lium-cash/menu-<chainId>.json`. It is public, overwritten in place and cached for 60 seconds. That URL is the quote service's `MENU_URL`.

**Guards:** a stock is left out of the menu if its chain is more than 4 days old, or if the strike nearest its target is more than 5 points of moneyness away. The first rule means a stale chain never gets a fresh menu date. The expiries and strikes used are logged with every run.

**Validation:** the menu is checked against `menu.schema.json` before upload. The keeper keeps a copy of the schema, and a test keeps it identical to `docs/lium-cash/menu.schema.json`.

**Stocks priced:** listed per chain in `keeper/stocks.json`. Base mainnet comes from `deployed/base-mainnet-planbook.json`; Base Sepolia is filled in by the T8 deploy.

## Chart prices (for the app, T6)

The app's sparklines, day-change pills, plan chart (1D, 1W, 1M, 1Y) and each plan's "today" move read `lium-cash/prices.json` from the same public Blob store as the menu. The browser needs no market-data key.

- **Source:** Nasdaq, no key. The quote chart gives today's 1-minute points; the historical table gives daily closes.
- **1D:** 9:30 to 16:00 ET, one point per 5 minutes. The baseline is the close before that session.
- **Before the open:** the last full session stays. After a restart, the keeper reads the published file (`PRICES_URL`) to get it back.
- **1W, 1M, 1Y:** daily closes. The last point is the latest price.
- **Schedule:** every 5 minutes from 9:25 to 16:10 ET on weekdays, hourly otherwise.
- **Failures:** one ticker failing keeps its last entry.
- **Who publishes:** one service per Blob store (`PRICES_ENABLED=true`). The file is keyed by exchange ticker (NVDA), so it serves Base and Base Sepolia.

The shape is documented in `keeper/lium_keeper/pricing/series.py`.

## Reminder opt-ins (DT9)

The app writes the opt-in through `/api/reminders` (`web/api/_lib/reminders.ts`), into the same Upstash store as the invites. The keeper reads it and sends reminders 3 days and 1 day before each due date. On the test network, where periods are an hour, it sends one reminder in the hour before each payment.

```
remind:<wallet in lower case>  {"email": "<address>", "telegram": "<chat id>"}   verified channels only
reminded:<chain id>:<plan>:<payments made>:<3d or 1d>   written by the keeper once a reminder is delivered
```

The opt-in is per wallet, not per network, and the mainnet and test sites share one store (the Vercel resource `upstash-lium-cash` is connected to both projects). So a wallet that opts in on one site gets reminders for its plans on both. The sent record carries the chain id because plan numbers start at 1 on each network; without it, a reminder sent for test plan 5 would silence the one for mainnet plan 5.

- **Signed:** every change except the code check is signed by the wallet. The message text is in `web/api/_lib/reminderMessage.ts`, and smart wallets work through ERC-1271 and ERC-6492.
- **Email:** stored only after the 6-digit code from the email comes back (15 minutes, 5 tries, one code a minute).
- **Telegram:** stored when the buyer presses Start in the bot. The link is one-use and lasts 15 minutes, and `/stop` in the bot turns it off.
- **Off:** removing a channel deletes it. With no channel left, the key is deleted.
- **Privacy:** `GET /api/reminders?wallet=` answers with booleans only.

**To turn the channels on for mainnet, run one script.** It reads three values from a keys file that only the owner fills in (`RESEND_API_KEY`, `REMINDER_FROM_EMAIL`, `TELEGRAM_BOT_TOKEN`), and prints names only, never values:

```bash
VERCEL_DIR=<folder linked to the mainnet Vercel project> STORE_DIR=<folder linked to the project that has the store> RAILWAY_PROJECT_ID=<id> SITE_URL=https://lium.cash SITE_FALLBACK_URL=https://lium-cash.vercel.app web/scripts/reminders-setup.sh <keys file>
```

`SITE_URL` is the address buyers use. The script first checks that the address serves this site: `GET <address>/api/telegram` must answer `{"error":"method_not_allowed"}`, which a parked domain or a missing deployment does not. From 12 Dec 2026 that address is `https://lium.cash`; before the rename it was `own.lium.finance`, which was attached to the Vercel project on 10 Dec 2026 with its DNS record still pending. While the address does not serve the site, the script uses `SITE_FALLBACK_URL`, the project's own address, for both the webhook and `APP_URL`, and says so. The fallback gets the same check. With no fallback, or with a fallback that fails it, the script stops before changing anything.

It asks Telegram for the bot's username, makes a new webhook secret, copies the store's address and token from the project that has them, sets five names on Vercel (Production, sensitive) and six on the keeper's Railway service (without a restart), and registers the webhook at `<SITE_URL>/api/telegram`. Every key reaches the other tools on their standard input, never in their arguments, so none shows in the process list. Nothing changes for buyers until the site is deployed again and the keeper is restarted:

1. Run the script.
2. Merge the code. The merge deploys the public test site: read `/api/agent/plans?wallet=<any wallet>` there and check that the links in the answer start with that site's own address.
3. Bring the checkout you deploy from up to the merged `main`. Both uploads below send whatever is in that folder.
4. Upload the keeper (`railway up . --path-as-root` from that checkout's `keeper/`), which also restarts it with the new settings.
5. Deploy the mainnet site from the folder linked to the mainnet Vercel project.
6. If step 1 used the fallback address: once `lium.cash` answers, run the script again, then repeat steps 4 and 5.

Running the script again is safe: it overwrites the same names and makes a new webhook secret. Run it again once `lium.cash` answers, or whenever the site's address changes, because both the webhook and the links in reminders (`APP_URL`) use it. Each run after the first needs the site deployed again straight away and the keeper restarted: Telegram starts sending the new secret at once, the site learns it only on its next deployment, and until then the bot's Start and `/stop` are refused.

**What the script sets (Vercel env, and the keeper's Railway env for sending):**
- **Email:** `RESEND_API_KEY` and `REMINDER_FROM_EMAIL` (a sender on a domain verified in Resend).
- **Telegram:** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_NAME` (the bot's username), plus `TELEGRAM_WEBHOOK_SECRET` on Vercel only. Register the webhook once:
  ```bash
  curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" -d url=https://lium-strike.vercel.app/api/telegram -d secret_token=$TELEGRAM_WEBHOOK_SECRET -d 'allowed_updates=["message"]'
  ```
- **Store:** the keeper needs the store too: `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`, or the `KV_REST_API_*` names.

A channel without its settings stays hidden in the app.

## Settings (Railway environment variables)

| Variable | Default | Notes |
|---|---|---|
| `KEEPER_CHAIN_ID` | | 8453, 84532, or 31337 for tests |
| `KEEPER_RPC_URL`, `PLANBOOK_ADDRESS` | | Required for the keeper. Without them the service runs pricing only |
| `OWN_BASKET_BOOK_ADDRESS` | `books` in `keeper/baskets.json` (empty) | The version-2 BasketBook the keeper also stops, sweeps and reminds for (basket plans). The quote service reads the same name. Unset, with nothing in the file: no basket work. `off` switches the basket jobs off. Used only with `PLANBOOK_ADDRESS`. The old `BASKETBOOK_ADDRESS` is not read: it may still hold the version-1 address |
| `KEEPER_PRIVATE_KEY` | | A key with no special rights, holding a little ETH for gas. Required when `DRY_RUN=false` |
| `DRY_RUN` | `true` | `false` to send transactions and publish the menu |
| `BLOB_READ_WRITE_TOKEN` | | Vercel Blob store token. Required when `DRY_RUN=false`, unless `PRICING_ENABLED=false` |
| `PRICING_ENABLED` | `true` | `false` runs the keeper without pricing |
| `PRICES_ENABLED` | `false` | `true` publishes `lium-cash/prices.json` (chart prices). Turn it on for one service per Blob store |
| `PRICES_URL` | | The published `prices.json`. Read at startup so a restart keeps the last session |
| `PRICING_FUNDING_RATE` | `0.043` | LIUM's cost of money in the model |
| `PRICING_HOUR_UTC`, `REPORT_HOUR_UTC` | `15`, `22` | |
| `LOOP_SECONDS` | `300` | |
| `MIN_SWEEP_USDC`, `MIN_KEEPER_ETH` | `10`, `0.002` | |
| `ALERT_WEBHOOK_URL` | | Slack-style webhook for alerts and the report |
| `TELEGRAM_BOT_TOKEN`, `OPS_TELEGRAM_CHAT_ID` | | Telegram for ops, and the bot that sends buyer reminders |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | | Reminder opt-ins and de-duplication; same store as the invites |
| `RESEND_API_KEY`, `REMINDER_FROM_EMAIL` | | Email reminders |
| `APP_URL` | `https://lium.cash` on Base, `https://lium-strike.vercel.app` on other networks | Links in reminders: the site buyers use on the keeper's own network. The setup script sets it |
| `STOCKS_FILE` | `keeper/stocks.json` | |

## Commands

```bash
cd keeper && python -m lium_keeper pricing --out menu.json
```
Prices now and writes the file. Add `--publish` to upload it.

```bash
cd keeper && python -m lium_keeper prices --out prices.json
```
Builds the chart prices and writes the file. Add `--publish` to upload it.

```bash
cd keeper && python -m lium_keeper once
```
Runs one keeper pass; it is a dry run unless `DRY_RUN=false`.

```bash
cd keeper && python -m lium_keeper report
```
Prints the daily report.

```bash
cd keeper && python -m lium_keeper run
```
The loop. This is the Railway start command, set in `keeper/railway.json`.

## Tests

Run `forge build` first, then:

```bash
cd keeper && pip install -r requirements-dev.txt && pytest
```

The suite has 86 tests (12 Dec 2026):
- **Model:** the reconcile of the 27 Nov menu, all 10 stocks, and both period conventions.
- **Chain parsing:** reading a real Nasdaq option chain.
- **Menu:** schema validation and the schema copy. The menu the keeper writes has stocks only, with no `baskets` key.
- **Keeper logic, against a fake PlanBook:**
  - only settling after grace and while the market is open
  - the corporate-action wait
  - the dead-feed fallback
  - sweep thresholds
  - an open plan's buyer is not swept
  - reminder windows and de-duplication
  - reminder copy free of instrument words
  - the report
- **Keeper logic, against a fake BasketBook (version 2).** The fake fails the test if the keeper asks about the market, a pause or a feed.
  - a plan is stopped after `defaultAt` and not at or before it
  - the stop time moves to the next date with each payment
  - a repaid or stopped plan is never stopped; a plan closed since it was read is left alone
  - a stop that fails is alerted once
  - reminders follow uneven dates (35, 70 and 98 days), with the fixed instalment and the last payment's remainder
  - the reminder states the keep rule
  - the sweep covers the buyer (also on an open plan), each plan's funder and each plan's treasury; the treasury's USDC waits for $10; one account that is both funder and treasury is claimed once
  - the report shows the treasury
- **End to end on anvil, PlanBook.** The test deploys the real PlanBook from `out/` with the testnet tokens and opens two plans with signed quotes. Then:
  - a dry run changes nothing
  - the keeper sweeps a repaid plan's stock to the buyer and the payoff USDC to the funder
  - a revert comes back by name (`NotInDefault`)
  - nothing happens inside grace
  - the keeper settles the plan past grace on a weekday
  - it sweeps both sides of the split
- **End to end on anvil, BasketBook version 2.** On a chain of its own, the test deploys the real BasketBook from `out/` with a funder, a treasury and a two-stock basket, and opens three plans with signed version-2 quotes (due after 35, 70 and 98 days). Then:
  - a dry run changes nothing
  - with all three plans open, the keeper sweeps the buyer's units and the treasury's fees
  - one plan is paid off early: the payoff and first coupon go to the funder, the other coupons back to the treasury
  - `stop` before the stop time comes back as `NotInDefault`; nothing happens at the stop time itself
  - one second later the keeper stops the unpaid plan, on a Saturday with prices 38 days old
  - the buyer keeps the units paid for, the funder gets the rest and the coupon, the treasury gets the later coupons
  - `nextDue` and `defaultAt` move from day 35 to 70 to 98 as the third plan pays, and the keeper's payment amount equals the contract's `nextPayment` each time
  - a real reminder for the last payment, and after the last sweep the book holds no USDC and no stock
- **Loop:** pricing retries hourly, at most 4 times a day, with one alert a day and no error text that could hold a key. A dry run reports the menu as not published. BasketBook is connected only when `OWN_BASKET_BOOK_ADDRESS` or `books` names one, and the old `BASKETBOOK_ADDRESS` is ignored. `keeper/baskets.json` never lists the version-1 book.
- **Guards:** old chains and off-target strikes are refused, and a failing source stops the run after 3 fetches.
- **ABI:** the keeper's copies of the PlanBook and BasketBook ABIs must match `out/`. The BasketBook copy must have the keep rule (`stop`, no `settle`), with the plan fields where the keeper reads them.

**Alerts and logs:** they carry the error type only, or text with URLs, hosts and keys removed, because RPC URLs can hold API keys.

### Rehearsal against the live BasketBook, on a private fork (12 Dec 2026)

The keeper ran against BasketBook version 2 at its live address, on a local copy ("fork") of Base. Nothing was sent to the real network.

```bash
anvil --fork-url <Base RPC> --fork-block-number <a block inside US market hours> --port 8611 --chain-id 8453 --block-time 1 --auto-impersonate
```
Starts the fork. Leave it running.

```bash
cd web && VITE_NETWORK=base VITE_BUILDER_CODE=<the site's Builder Code> npm run build && FORK_RPC_URL=http://127.0.0.1:8611 npx tsx scripts/fork-app.ts
```
Clicks the web app through three plans and leaves one open and unpaid.

```bash
script/keeper-fork.sh http://127.0.0.1:8611
```
Runs the keeper on that fork. It needs the keeper's Python packages (`keeper/.venv`, or `python3` with `keeper/requirements.txt` installed). The dates it prints use the macOS `date` command.

**Result, 12 Dec 2026:** all 18 checks passed. The output is in `docs/lium-cash/fork-run-web-app-and-keeper-2026-12-12.txt`, Part C. A keeper that ends with an error counts as a failed check.
- **Dry run:** it lists what it would send and sends nothing.
- **Before the payment date, sending:** it stops no plan. It sends the Safe its USDC and its tokens from a stopped plan, and sends the open plan's buyer the tokens already paid for.
- **Two minutes before the plan can be stopped:** it does not stop it.
- **One second after:** it stops the plan under the keep rule. The buyer keeps the quarter paid for; the Safe gets the other three quarters of each token.
- **The Safe's USDC under $10** (the plan's coupons, $5.36) stays in the contract, as `MIN_SWEEP_USDC` says.
- **One more pass:** it sends nothing.
- **Report:** printed for both contracts.

The script uses a keeper wallet made from a public phrase. It exists only on the fork and must never hold real money.

## Not verified yet

- **Nasdaq from Railway:** cloud IP addresses may be blocked (review note C3). A Railway run will show it. If it is blocked, the pricing job alerts and quotes stop after 48 hours. A second data source (Alpaca option snapshots) is the follow-up.
- **Month-one volatility:** the ~30-day puts near 72% of spot have very wide spreads, and the model uses the mid of bid and ask, as the research did. This errs high, which means larger down payments, but it moves from day to day.
- **Real services:** Telegram, Resend, Upstash and the Vercel Blob upload have not been called with real credentials. The keeper has not run against a deployed PlanBook; the first is Base Sepolia (T8).
- **Railway:** no service has been created. Creating it needs your go-ahead.
- **Basket plans on the real network (12 Dec 2026):** the keeper has run against BasketBook version 2 on a private fork only (see "Rehearsal against the live BasketBook" above). Railway shows the service `keeper` last uploaded on 11 Dec 2026 at 15:48 Singapore time; the keeper's support for version 2 was committed on 12 Dec at 02:11 (`23a623e`). Upload it before the first payment date of the first basket plan, which is 35 days after that plan opens. Uploading needs your go-ahead.
