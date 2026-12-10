# Reminders on mainnet and AI-agent access (10 Dec 2026)

Approved by the owner on 10 Dec 2026. Decisions: agents may read a wallet's plans, remind the buyer and get a
ready-made payment transaction; email and Telegram reminders go on for mainnet; WhatsApp waits until after 12 Dec.

## Why

- A mainnet buyer gets no reminder today. Email and Telegram reminders are built (app, server, keeper) but were
  never switched on anywhere.
- Payments are not taken automatically. `PlanBook.pay` lets any wallet pay a plan's next payment, so a buyer's
  agent with its own funded wallet can pay with no contract change.

## What is built

1. **Reminders on mainnet: settings only.** `web/scripts/reminders-setup.sh` is run by the owner. It reads the
   Resend key, the sender address and the Telegram bot token from a local file, sets them on the Vercel site and
   the Railway keeper, and points the bot at `/api/telegram`. Nobody else sees the keys.
2. **Plans for a wallet** (`web/api/_lib/plans.ts`). One read-only module: a multicall of `planIdsOf`, `getPlan`,
   `nextDue`, `defaultAt` and each stock's `symbol`. Every figure comes from the contract or mirrors
   `PlanBook._pay` through the existing `paymentSchedule`.
3. **Three outputs on top of it,** all public, with no sign-in, readable from every country:
   - `GET /api/agent/plans?wallet=0x…`: JSON. Each open plan carries its next payment, due date, last day to pay,
     plan page link and the unsigned transactions that pay it.
   - `GET /api/agent/calendar?wallet=0x…`: an iCalendar feed with one event per payment still to come.
   - `POST /api/mcp`: a stateless agent connector (Model Context Protocol, JSON answers) with three tools:
     `list_plans`, `get_plan`, `prepare_payment`.
   - `/llms.txt` describes the three.
4. **Payment preparation.** `prepare_payment` returns unsigned transactions only: a USDC approval for exactly the
   next payment when the paying wallet's allowance is short, then `PlanBook.pay(planId)`. The server never signs
   and never holds funds. The answer names the amount, the plan's owner, the contract and the network, says that
   each send pays one payment, and tells the agent to get the person's approval first. Each transaction is a
   plain object with exactly `to`, `data`, `value` (a decimal string, always "0") and `chainId`, in send order,
   with one line of plain words per transaction beside them in `steps`: the raw-transaction shape wallets and
   wallet services such as Bankr take.
5. **Keeper.** The "already reminded" record gains the network: `reminded:<chain id>:<plan>:<paid>:<window>`.
   The mainnet and test sites share one store, and plan numbers start from 1 on both.
6. **App.** The reminders sheet gains two sections in the existing pattern, "Calendar" and "AI agent", each with
   a link to copy. The reminders row now shows for any wallet with an open plan, because the two links need no
   email or Telegram setup.
7. **Docs.** A buyer page "Use your AI agent", and the operator notes in `docs/lium-cash/keeper.md` and
   `docs/lium-cash/quote-service.md`.

## Rules that apply

- Buyer-facing words stay with plan, payment and due date (DESIGN.md: no instrument words). This covers the tool
  descriptions and the JSON text an agent will read out.
- The links expose only what is already public on Base. No email address, Telegram id or invite data is served.
- An unknown plan number is "not found": `getPlan` returns an empty record instead of reverting.
- A plan that is not open returns no transactions.
- The plain link and the connector are never cached: an agent reads the plan again right after paying, and a
  stale answer could make it pay twice. The calendar may be kept at the edge for 5 minutes.
- **Name.** The owner set the product's final name to LIUM Own on 10 Dec 2026, with lium.cash's look. Everything
  new here is named through one constant, `BRAND` in `web/api/_lib/plans.ts`. Calendar event ids carry the
  contract address, not the name. The rest of the app, the emails and the docs are renamed separately.

## Not in this change

- WhatsApp (after 12 Dec).
- A LIUM-run chat bot, automatic payments, or any signing by LIUM's server.
- Paying off early or walking away through an agent. The plan page does both.

## Known limits

- Calendar apps decide whether a subscribed feed may show alerts and how often it refreshes. The feed carries
  alerts 3 days and 1 day before each due date, but the app copy promises only the due dates.
- `PlanBook.pay` takes no payment number. A prepared pay step pays whichever payment is next when it lands, so
  if another wallet pays first it pays the following one. The answer tells the agent to read the plan again right
  before sending. A real guard needs a new PlanBook.
- The plans link, `list_plans` and the calendar cover a wallet's newest 50 plans and say when older ones are left
  out (the calendar cannot).
- The calendar feed keeps `METHOD:PUBLISH` without an organizer on each event. A review asked for it to go; it
  stays because Google's own public holiday feed is published the same way (317 events, no organizer, checked
  10 Dec 2026). The feed was not tested in Google, Apple or Outlook calendars.
- The connector was tested with the protocol's own client library, not inside the Claude, ChatGPT or Grok apps,
  and not with a Bankr wallet (its steps on the buyer page come from Bankr's documentation).
- The mainnet site's address is `https://own.lium.finance`. It did not answer on 10 Dec 2026 (DNS pending), so the
  setup script falls back to `https://lium-cash.vercel.app` until it does; run the script again after that. The
  site's own links name neither address: they come from the request. The keeper's reminder links use `APP_URL`,
  which the script sets and which otherwise defaults to the site for the keeper's network.
- The reminders sheet has no link to the guide page: the docs address in `web/src/config.ts` does not resolve.
  Add the link back once the docs have a live address.
- On Base Sepolia, `web/scripts/agent-smoke.ts` opened a test plan and paid one payment with exactly the
  transactions `prepare_payment` returned (plan 10, 10 Dec 2026). A second test plan (11) was paid off in full the
  same way, last payment included.
- The links in the answers use the address the request came in on. That was checked with a stand-in address and on
  a local Vercel build, not on a deployed site: check it on the test site after the merge, before the mainnet deploy.
- A real email, a real Telegram message and a real agent payment on mainnet are untested until the owner's keys
  exist and the owner tests a plan.

## Go-live order

1. The owner runs `reminders-setup.sh` (no restart, no deploy).
2. Merge on both repos. The merge deploys the public test site: read `/api/agent/plans?wallet=…` there and check
   that the links in the answer start with that site's own address.
3. Bring the checkout used for deploys up to the merged `main`.
4. Upload the keeper from that checkout (new record name, new settings).
5. Deploy the mainnet site from that checkout (new settings, new links).
6. If step 1 used the fallback address: once `own.lium.finance` answers, run the script again, then repeat
   steps 4 and 5.
