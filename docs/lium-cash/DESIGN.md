---
# gstack: design-md-format=spec
name: LIUM cash
description: Gallery monochrome. White walls, black labels, graphite; the stock you own and its numbers are the art on the wall.
colors:
  ink: "#0A0A0A"
  on-ink: "#FFFFFF"
  on-ink-muted: "#C8C8C8"
  ink-gradient-top: "#2A2A2A"
  ink-gradient-bottom: "#0A0A0A"
  ink-hover-top: "#3A3A3A"
  ink-hover-bottom: "#1A1A1A"
  graphite: "#4A4A4A"
  muted: "#6B6B6B"
  faint: "#8F8F8F"
  line-strong: "#B8B8B8"
  line: "#DADADA"
  hairline: "#E8E8E8"
  surface: "#FFFFFF"
  surface-sunken: "#F5F5F5"
  card-wash-bottom: "#F7F7F7"
  page-wash-top: "#FFFFFF"
  page-wash-bottom: "#EDEDED"
  disc-top: "#3A3A3A"
  disc-bottom: "#000000"
  danger: "#C23B2E"
  on-danger: "#FFFFFF"
  up: "#0B7D3E"            # price direction only (Paper, 30 Nov 2026)
  down: "#C23B2E"          # price direction only
  on-move: "#FFFFFF"
  spark-baseline: "#BDBDBD"
  chart-baseline: "#9A9A9A"
  tab-track: "#EBEBEB"
  focus-inner: "#FFFFFF"
  focus-outer: "#0A0A0A"
  dark-page-top: "#141414"
  dark-page-bottom: "#0A0A0A"
  dark-surface: "#161616"
  dark-text: "#F5F5F5"
  dark-muted: "#A3A3A3"
  dark-danger: "#E0574A"
typography:
  display:
    fontFamily: Instrument Serif
    fontWeight: 400
    fontSize: 64px
    lineHeight: 1.02
    letterSpacing: -0.01em
  display-phone:
    fontFamily: Instrument Serif
    fontWeight: 400
    fontSize: 44px
    lineHeight: 1.02
    letterSpacing: -0.01em
  money:
    fontFamily: Instrument Serif
    fontWeight: 400
    fontSize: 64px
    lineHeight: 1
  heading:
    fontFamily: Instrument Serif
    fontWeight: 400
    fontSize: 40px
    lineHeight: 1.05
    letterSpacing: -0.01em
  title:
    fontFamily: Inter
    fontWeight: 600
    fontSize: 20px
    lineHeight: 1.3
  body:
    fontFamily: Inter
    fontWeight: 400
    fontSize: 15px
    lineHeight: 1.55
  body-lg:
    fontFamily: Inter
    fontWeight: 400
    fontSize: 17px
    lineHeight: 1.55
  legal:
    fontFamily: Inter
    fontWeight: 400
    fontSize: 13px
    lineHeight: 1.5
  label:
    fontFamily: Geist Mono
    fontWeight: 600
    fontSize: 12px
    letterSpacing: 0.08em
  figure:
    fontFamily: Geist Mono
    fontWeight: 500
    fontSize: 15px
    fontFeature: tnum
  figure-lg:
    fontFamily: Geist Mono
    fontWeight: 500
    fontSize: 28px
    fontFeature: tnum
rounded:
  input: 12px
  card: 16px
  sheet: 24px
  phone-frame: 40px
  full: 9999px
spacing:
  1: 4px
  2: 8px
  3: 12px
  4: 16px
  5: 20px
  6: 24px
  8: 32px
  10: 40px
  14: 56px
  20: 80px
  touch-min: 44px
  button-height: 52px
  header-height: 72px
  container-max: 1200px
  phone-column: 390px
  tablet-column: 560px
components:
  button-primary:
    backgroundColor: "linear-gradient(180deg, {colors.ink-gradient-top} 0%, {colors.ink-gradient-bottom} 100%)"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.full}"
    height: "{spacing.button-height}"
  button-primary-hover:
    backgroundColor: "linear-gradient(180deg, {colors.ink-hover-top} 0%, {colors.ink-hover-bottom} 100%)"
  button-on-ink:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
  button-outline:
    borderColor: "{colors.ink}"
    textColor: "{colors.ink}"
    rounded: "{rounded.full}"
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.on-danger}"
    rounded: "{rounded.full}"
  button-danger-outline:
    borderColor: "{colors.danger}"
    textColor: "{colors.danger}"
    rounded: "{rounded.full}"
  button-disabled:
    backgroundColor: "{colors.hairline}"
    textColor: "{colors.muted}"
  chip:
    borderColor: "{colors.line}"
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.full}"
    height: "{spacing.touch-min}"
  chip-selected:
    backgroundColor: "linear-gradient(180deg, {colors.ink-gradient-top} 0%, {colors.ink-gradient-bottom} 100%)"
    textColor: "{colors.on-ink}"
  input:
    borderColor: "{colors.line-strong}"
    rounded: "{rounded.input}"
    height: 48px
  input-error:
    borderColor: "{colors.danger}"
  card:
    backgroundColor: "linear-gradient(180deg, {colors.surface} 0%, {colors.card-wash-bottom} 100%)"
    borderColor: "{colors.hairline}"
    rounded: "{rounded.card}"
  notice-error:
    borderColor: "{colors.danger}"
    textColor: "{colors.danger}"
    rounded: "{rounded.input}"
  notice-success:
    backgroundColor: "linear-gradient(180deg, {colors.ink-gradient-top} 0%, {colors.ink-gradient-bottom} 100%)"
    textColor: "{colors.on-ink}"
    rounded: "{rounded.input}"
  logo-disc:
    backgroundColor: "linear-gradient(145deg, {colors.disc-top} 0%, {colors.disc-bottom} 100%)"
    rounded: "{rounded.full}"
    size: 44px
  sheet:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.sheet}"
---

# LIUM cash

Renamed from LIUM Own on 12 December 2026. The look did not change; only the name and the wordmark did (see Typography).

## Overview

**Creative North Star:** Gallery monochrome. The stock you own, its logo and its numbers are the only things on the wall. This serves the memorable thing: "I own the whole stock today, and pay it off over months."

**Product context:**
- **What it is:** LIUM cash sells baskets of Coinbase's tokenized stocks on Base in four payments. The buyer pays 25% and a one-time fee in USDC on day one, then three payments (days 35, 70 and 98) with no interest. A funder, today LIUM itself, pays the other 75%. The BasketBook contract holds the tokens, and the buyer can send the ones already paid for to their own wallet at any time. A buyer who stops keeps the tokens already paid for and owes nothing more.
- **Also sold:** one stock on a plan of its own: 25 to 50% down, then 3 or 6 payments, every 30 days, with interest (from 12% a year). The list puts it under the baskets and says it charges interest.
- **Who it's for:** crypto-comfortable retail buyers in Asia. No invite is needed since 13 Dec 2026. A Coinbase-verified wallet is asked for only while the service has that check switched on. Not offered in the United States or the United Kingdom.
- **Peers:** Affirm and Klarna (installments); Robinhood and Public (stocks).
- **Project type:** a web app, phone first, with a desktop layout.

**Mode per surface:**
- **Persuade:** the pitch, at the top of `/`.
- **Operate:** the picker, set your plan, the access sheet, your plans, your plan, the walk-away sheet.
- **Read:** docs.lium.cash (the docs site's own pages; not covered here).

**Reference sites** (headless screenshots, 30 Nov 2026):
- [affirm.com](https://www.affirm.com): light display face at 80px, white pill buttons, dark gradient grounds.
- [robinhood.com](https://robinhood.com): serif display at 72px, a ticker strip with prices, black ground.
- [public.com](https://public.com): serif display at 48px on white, black buttons.
- klarna.com and revolut.com blocked the headless browser.

**Copy voice** (from the copy research of 13 Dec 2026: NN/g, GOV.UK, Intuit, Shopify and Monzo writing guides, and 14 product sites read at phone size):
- **The headline says what is sold and what the buyer gets.** "Lock today's price. Pay in four." The line under it names tokenized stocks, the one-time fee and Base. "Buy now, pay later" is allowed. Loan, credit, lend and borrow are not.
- **Numbers, not adjectives.** A heading states a fact a buyer can check: "A plan runs 14 weeks.", "$100 of stock tokens costs $104.90." Every figure is computed from the price list, never typed.
- **The fee is named wherever the price is.** The sub-head says "25% and a one-time fee"; the total and each payment date are on the page before any wallet step.
- **One name per thing, explained on first use.** "Stock token", "basket", "plan", "payment", "fee", "funder". The funder is introduced as "a funder (today, LIUM itself)".
- **Short sentences, "you", everyday words.** Split a sentence that passes 25 words. One or two sentences under a heading.
- **One button, said the same way everywhere:** "Start a plan".
- **Risk is not played down.** The risk section's heading is "You can lose money. Here is how." No urgency, no promise of profit, no claim of shareholder rights.
- **No two headings share a shape.** One italic phrase per display heading, and not always two short sentences.

**Key characteristics:**
- Black and white only. Red appears only when money is at risk.
- The amount you own is the biggest thing on the screen, set in the display serif.
- Every figure in a row is monospaced, so columns line up.
- Rounded and soft, not squared: this is the consumer face of LIUM, not the institutional one.
- Nothing moves except a button press and a sheet.

**Owner choices this system encodes (not open for re-design):**
- Black-and-white gradients.
- Real stock logos.
- Rounded pills and cards.
- Red only for walk-away and errors.
- Instrument Serif with italics, Inter and Geist Mono, as drawn in Paper.
- No motion at launch (design review D13).
- WCAG 2.2 AA (D15).
- No financial-instrument words in buyer copy.

**Tradeoffs, stated once:**
- Inter and Geist are on the over-used list.
- The italic display serif is one of the three default AI looks.
- Gradient primary buttons read as a template tell.

All are kept because the owner chose them.

## Colors

**Strategy:** Restrained, with no accent hue. Black is the action colour, and gradients give it depth. `{colors.danger}` is the only hue. It appears only on walk-away controls and errors, so it works as an alarm, never as decoration. Success stays black (`notice-success`); there is no green. **Exception, price direction only (Paper, 30 Nov 2026):** a price move is green when up (`#0B7D3E`, `--up`) and red when down (`#C23B2E`, `--down`): the stock-row sparkline and day-change pill, the plan chart, and a plan's move today. Nothing else uses these colours, and success states stay black.

**Light or dark:** Light. Buyers check a plan on a phone, in daylight, between other things, so the app is white-to-grey. The header, the pitch and the primary button are ink, which frames the light content. A dark theme (the `dark-*` tokens) exists for buyers whose OS prefers dark. It is not inverted lightness: surfaces step from `{colors.dark-page-bottom}` up to `{colors.dark-surface}`, and the primary button turns white with ink text.

**Rules:**
- **Muted text:** `{colors.muted}` is allowed only on backgrounds at least as light as `{colors.page-wash-bottom}`: 4.55:1 there, 5.33:1 on white. Text on the lower half of the page wash, and all legal text, uses `{colors.graphite}` (7.6:1).
- **Faint grey:** `{colors.faint}` (3.2:1) is for disabled text and decorative icons only, never for text a buyer must read.
- **Text on ink:** `{colors.on-ink-muted}` is secondary text on ink surfaces (10:1 on `{colors.ink}`).
- **Danger:** `{colors.danger}` is 5.3:1 on white and 5.3:1 with white text on it.
- **The page wash:** a vertical gradient from `{colors.page-wash-top}` to `{colors.page-wash-bottom}`. It never goes darker than `#EDEDED`; the Paper drawings went to about `#E5E5E5`, which fails contrast for muted text.

## Typography

**Instrument Serif** is the display voice.
- **Roles:** headlines, the single big money figure on a screen (`$1,000`, `6.5994 NVDAc`), and sheet titles.
- **Italic:** one phrase per display heading, in full ink: the second line of the list's headline ("Pay in four."; "Pay in 3 or 6." on the test network), as the Paper list page (artboard 10) draws it, and the closing phrase of each homepage heading, as the homepage artboards draw them. It was 72% opacity until 12 Dec 2026.
- **Never in columns.** Its digits are not equal-width.

**Inter** is the reading voice.
- **Roles:** body text, row labels, buttons and legal text.
- **Weights:** 400, 500 and 600.

**Geist Mono** is the number voice.
- **Roles:** every figure in a row or column (prices, instalments, dates, units, totals), tickers, and the small caps labels.
- **Settings:** tabular numerals, weight 500, labels 600 at 0.08em tracking.

**The wordmark** is the one place a fourth face appears.
- **"LIUM"** is set in LIUM's own face: Space Grotesk 700, tracking -0.02em, at 20px beside the 26px serif.
- **"cash"** is always lower case and set in Instrument Serif, as the rest of the product name was.
- **The star disc** stays the product's mark. LIUM's pixel mark appears only in a "by LIUM" lockup.
- **In plain text** (titles, prose, alt text) write "LIUM cash". Never "LIUM Cash", "Lium Cash" or "LIUM CASH".

**Scale (px):** 12 / 13 / 15 / 17 / 20 / 28 / 40 / 44 / 56 / 64.
- **Display:** 64 on desktop, 44 on the phone.
- **Heading:** 40.
- **Body:** 15, or 17 in the pitch.
- **Legal:** 13 minimum (D15).
- **Labels:** 12 minimum.

**Loading:**
- **Instrument Serif** (regular and italic, OFL) and **Geist Mono** (variable 400-600, OFL) come from Google Fonts: `https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=Geist+Mono:wght@400..600&family=Space+Grotesk:wght@700&display=swap`. **Space Grotesk** 700 (OFL) is loaded in the same request, for the word "LIUM" in the wordmark only.
- **Inter** is self-hosted from `@fontsource-variable/inter`, because the Google Fonts build drops OpenType features.

All three were verified by web search on 30 Nov 2026 and rendered in the preview.

## Layout

**Breakpoints:**
- **Phone, under 768px:** one column, 390px design width, 16px side padding.
- **Tablet, 768 to 1279px:** the phone layout, centred at `{spacing.tablet-column}`.
- **Desktop, 1280px and up:** container `{spacing.container-max}` with 24px padding. Set your plan uses two columns: the stock table, and a sticky checkout at 400px. Your plans uses three plan cards in a row. The list uses two columns of rows.

**Navigation:**
- **Phone:** a bottom tab bar on every top-level screen (Baskets, Your plans, How it works; the first tab reads "Stocks" on the test network, which has no baskets first).
- **Desktop:** the same three links in the ink header.
- **Homepage:** its own header (How it works, Baskets, Your plans, Docs, and "Start a plan"); below 1280px the four links sit behind "Menu".

**Spacing:**
- Base is 4px. Use the `{spacing.*}` steps only.
- Tight inside a group (8 to 12), generous between groups (24 to 32 in the app, 56 to 80 in the pitch).
- Every heading has more space above it than below.

**Density:** comfortable. Stock rows are at least 68px tall, and every tap target is at least `{spacing.touch-min}`.

## Elevation & Depth

Depth comes from the ink gradient and hairlines, not shadows.
- **Cards:** a 1px `{colors.hairline}` border and the card wash. No shadow.
- **Bottom sheet:** the only shadow, `0 -12px 32px -16px rgba(0,0,0,.28)` (offset upward, soft blur). The backdrop is `rgba(10,10,10,.6)`.
- **No glow:** no zero-offset glows, halos or frosted glass.

## Shapes

Radius follows the job, not one size everywhere:
- **Pills, `{rounded.full}`:** buttons, chips, the wallet chip and badges.
- **`{rounded.input}`:** inputs and notices.
- **`{rounded.card}`:** cards and the segmented control. Its inner options are 12px: 16 minus the 4px gap.
- **`{rounded.sheet}`:** the top corners of the bottom sheet and the desktop walk-away dialog.
- **Logo discs:** circles.

Never put a card inside a card.

## Components

Every interactive component has these states:
- **Focus:** a two-ring box-shadow, `0 0 0 2px {colors.focus-inner}, 0 0 0 4px {colors.focus-outer}`.
- **Press:** scale 0.985 for 150ms.
- **Disabled:** `button-disabled`, with the reason written on the control. A disabled control never appears without saying why.

**Primary button:**
- One per screen. It names the outcome and the amount: "Pay $350 USDC", "Pay $112.11 now".
- Hover is the lighter gradient.
- It can be disabled with a one-line reason: "Full for now, try Apple".

**On-ink button:** the white pill, used only on ink surfaces (the pitch and the due banner).

**Outline and danger buttons:**
- Two-line buttons put the amount on a 12px Geist Mono second line: "Pay off / $656.41 today".
- Walk away is `button-danger-outline` on Your plan and inside the walk-away sheet, as the Paper sheet (artboard 22) draws it: "Keep my plan" comes first as `button-primary`, and the red outline comes last. Until 12 Dec 2026 the sheet used a filled `button-danger` first.

**Chips** (amount):
- At least 44px tall, figures in Geist Mono.
- Selected uses the ink gradient. Group them with `role="group"` and use `aria-pressed`.

**Amount slider** (owner's decision, 13 Dec 2026; a typed amount until then):
- A native range input in $50 steps, from $50 to the last $50 step today's limit allows ($250 under a $259 limit). It never offers an amount a plan cannot start with.
- The chosen amount sits above the track in Geist Mono at 28px; the two ends sit below at 12px.
- The part up to the thumb is ink, the rest of the track is `--faint` (3:1 on white). The thumb is a 28px ink disc; the input is 44px tall.
- The amount chips stay above it: they pick an amount with one tap, so nobody has to drag.
- With one stop, or no plan possible, the slider is switched off and the line under it says why.

**Segmented control** (Pay in 3 / Pay in 6):
- A radio group. Each option is 56px tall with its down payment as a second line.

**Input:**
- The label always sits above the field, never as placeholder text.
- Help text sits below in 13px graphite; an error turns the border and the help text danger.

**Plan summary card:**
- Rows: you pay today (figure 28px), the payments, interest with APR, **total you pay** (always shown, weight 600), first payment.
- A legal line follows: "Borrowing money costs money."
- Every number comes from contract reads, never from multiplying the displayed instalment.

**Notices:**
- **Pending:** the sunken surface with no border, an 8px ink dot and the step text ("Step 1 of 2: allow USDC"), as Paper artboards 15 and 16 draw it. Until 12 Dec 2026 this was white with a spinner.
- **Success:** ink. It lands on Your plan rather than staying as a toast.
- **Error:** danger outline, always saying whether money moved ("Nothing was paid").
- **Market closed:** sunken surface, with the reopen time in UTC.
- Pending and success use `role="status"`; errors use `role="alert"`. Wallet notices live in an `aria-live` region.

**Logo disc:**
- Size: 44px, or 64px on Your plan.
- The glyph is the Simple Icons mark in solid white, at the sizes Paper draws: 11px in a 20px disc, 16 in 32, 20 in 40 and 44, 26 in 56, 29 in 64. Any other disc gets 45%. Amazon is drawn as Paper draws it (a smile and an arrow), not as letters.
- The disc carries the stock's name as its accessible label.

**Bottom sheet** (walk-away, access checklist):
- Focus is trapped while it is open, Esc closes it, and the title is a 40px serif heading.
- The red confirming button sits last, with the cost and "This can't be undone" in body size directly above it.

**Schedule row:** each payment gets its own line, with a dot (filled for the next one), the date and the amount in Geist Mono. No "+3 more".

## Do's and Don'ts

- **Do** show "Total you pay" in every plan summary, at the same size as the other rows.
- **Do** set every figure in a row in Geist Mono with tabular numerals; keep the display serif for one big figure per screen.
- **Do** write the reason and the next step on any disabled control.
- **Do** keep muted text on backgrounds at least as light as #EDEDED; use graphite for legal text.
- **Do** say "about" for stock amounts that settle at the confirmation price ("about 2.29 NVDAc").
- **Don't** use red for anything except walk-away, errors and a falling price (`--down`): no red badges or decoration.
- **Don't** add an accent colour, green success states or coloured logos. The only colour in charts is price direction (`--up`, `--down`).
- **Don't** nest cards, add drop shadows to cards, or use frosted glass.
- **Don't** put notes, options, loans, leverage, certificates or serial numbers in buyer UI.
- **Don't** animate numbers, add entrance animations or use a countdown timer.

## Motion

- **Approach:** minimal-functional (design review D13).
- **Easing:** `cubic-bezier(.2,0,.2,1)` for the press; ease-out to enter, ease-in to exit.
- **Durations:**
  - Button and chip press: scale 0.985 over 150ms.
  - Bottom sheet in: 250ms ease-out.
  - Bottom sheet out: 200ms ease-in.
- **The one authored moment:** none at launch; revisit after launch.
- **Reduced motion:** `prefers-reduced-motion: reduce` removes the press scale and the sheet slide; the sheet appears instantly.

## Decisions Log
| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-11-30 | Initial design system created | Created by /design-consultation from the owner's fixed choices (design review D11-D15), the Paper file "LIUM Strike web app", and screenshots of Affirm, Robinhood and Public |
| 2026-11-30 | No accent colour; red only for money at risk | Makes walk-away and errors impossible to miss; owner's red rule |
| 2026-11-30 | Money figures in the display serif, rows in Geist Mono | Memorable thing: "I own the whole stock today"; columns still align |
| 2026-11-30 | Total you pay always shown at full size | Trust; PLAN §2.3 disclosure rule |
| 2026-11-30 | Page wash stops at #EDEDED; legal text in graphite | Paper's #E5E5E5 wash failed 4.5:1 for 11-13px grey text (D15) |
| 2026-11-30 | Inter self-hosted from Fontsource | The Google Fonts build drops OpenType features |
| 2026-12-12 | Renamed LIUM Own to LIUM cash; "LIUM" in Space Grotesk 700, "cash" lower case in Instrument Serif | Owner's brand rule: the product sits under the LIUM brand, so the word "LIUM" uses LIUM's face and everything else keeps this system |
| 2026-12-12 | lium.cash homepage (`pages/Landing.tsx`) built from the Paper artboards, behind `VITE_HOMEPAGE=on`; off by default | "/" is the list of stocks and baskets that people land on today, so the homepage does not take it until the owner says so. When on, the list moves to "/stocks" |
| 2026-12-12 | The homepage is on by default on the Base build: "/" is the homepage and the list of stocks and baskets is at "/stocks". `VITE_HOMEPAGE=off` puts the list back on "/" | The owner's choice on 12 Dec 2026. The test network never routes the homepage, because it states Base mainnet facts |
| 2026-12-13 | The amount is a slider in $50 steps, from $50 to today's limit (at most $1,000); the chips stay | The owner's choice on 13 Dec 2026, in place of the typed amount. The chips are the way to pick without dragging (WCAG 2.2, 2.5.7) |
| 2026-12-13 | The list leads with baskets, then single stocks; baskets that can take a plan come before the two that cannot open yet; the tab is "Baskets" | The owner's choice on 13 Dec 2026: people should see the baskets first |
| 2026-12-13 | A page to ask for a basket of your own (`/request`): pick 2 to 7 stock tokens, name an amount, send it for the team's review | The owner's choice on 13 Dec 2026. Buyer copy says "the LIUM cash team"; a request is not a plan and opens nothing by itself |
| 2026-12-13 | No invite is needed to buy; the homepage and the first-plan sheet no longer mention one | The owner's choice on 13 Dec 2026. `REQUIRE_INVITE` is off by default and can be switched back on |
| 2026-12-13 | Homepage and list copy rewritten around "Lock in today's price. Pay in four."; every figure is still computed | The owner asked for copy that sells harder. The facts, the risks and the disclosures are unchanged |
| 2026-12-13 | With no wallet in the browser, the connect sheet offers "Open in MetaMask" as its primary button, above "Close": a link that opens the same page in the MetaMask app's own browser | The owner's yes on 13 Dec 2026 to the customer experience review. With no invite needed, "No wallet found" was the first wall a visitor met, and the sheet had only "Close" |
| 2026-12-13 | A basket page opens on $100, the plan the homepage shows, or on the last stop when less than $100 fits. Single-stock pages are unchanged | The owner's yes on 13 Dec 2026 to the customer experience review. The page opened on the largest chip that fitted: with about $259 of funding left that was $250, and one buyer who kept it left room for no one else |
| 2026-12-13 | The basket plan page says, under "Pay" and under "Send my tokens to my wallet", how often the wallet will ask and who pays the network fee: the same line the start page has under its pay button. On the dark card it is legal-size text in `on-ink-muted`. For a wallet that sends one call at a time the send line names the Multicall3 helper contract by its short address | The owner's yes on 13 Dec 2026 to the customer experience review. The start page said it and the plan page did not; and the wallet shows the helper contract's address, not BasketBook's, so the page names it before the tap |
| 2026-12-13 | A time is given on the reader's own clock first, then in UTC: "17 Jan 2027, 00:15 GMT+8 (16 Jan, 16:15 UTC)". The UTC day is left out when it is the reader's day too. Days in a schedule follow the reader's calendar | The owner's "do all the fixes" on 13 Dec 2026 (customer experience review). "16 Jan, 16:15 UTC" is 00:15 on the 17th in Singapore, where the first buyers are |
| 2026-12-13 | "Before your first plan" takes two taps: the tick is the agreement and "Continue to pay" records it. The "I understand" button is gone | Same review. Three taps for one agreement, on the way to a payment |
| 2026-12-13 | A basket that cannot take a plan says why at the top of its page, in a `notice`, above "How much to buy"; the switched-off button keeps the short label. On the basket page the small print sits under the button | Same review. A buyer set an amount on Calm Four before learning it was not open; and at 1440x900 the small print pushed the button below the first screen |
| 2026-12-13 | Desktop, 1280px and up: the list's rows sit in two columns (`rows-2`). The market pill reads "US market closed · baskets open" when a basket still takes plans | Same review. A row was 1,152px wide, with the name far from its figure; the pill said "closed" above rows that said "Open" |
| 2026-12-13 | Homepage: each basket card is a link to its basket page, with the row chevron. Below 1280px a "Menu" text button in the header opens the four header links in the bottom sheet | Same review. The cards looked like the way in and did nothing; on a phone the four header links were not drawn at all |
| 2026-12-13 | Homepage, list and basket-page copy rewritten again, from research on what a product site should say. Headline: "Buy stock tokens at today's price. Pay in four." The sub-head names the fee. Homepage headings state facts ("A plan runs 14 weeks.", "$100 of stock tokens costs $104.90.", "You can lose money. Here is how."). The rules are in Overview, "Copy voice". Every figure is still computed | The owner asked on 13 Dec 2026 for the copy to be redone. The old headline did not say what is sold, the old sub-head ran to 40 words and left out the fee, and every heading had the same two-fragment shape. The risk rows and the disclosures keep their words |
| 2026-12-13 | The list says above the single stocks that a single-stock plan charges interest, and from what rate. An open basket's row reads "Fee, paid once". The basket page says "the funder who paid for them", "This basket's fee was last set on" and "Held in the contract" | Customer experience review: the homepage says "no interest" and the list then showed a second product that charges it, without a word; and four phrases a buyer would not know |
| 2026-12-13 | A shared link shows a picture: `web/public/og.png` (1200x630), the homepage's first screen as it was on 13 Dec 2026. The page title says what is sold. Take the picture again, and update its alt text in `web/index.html`, when the headline or the $100 example changes | Customer experience review: a shared link showed a title and no image |
| 2026-12-13 | Homepage headline is "Lock today's price. Pay in four." Buyer copy may say "buy now, pay later". Spelling is US: tokenized, installment. The name in prose is "LIUM cash", never "LIUM Cash" | Hackathon copy pass. The wordmark already set "cash" in lower case. The first line under the headline still names what is sold |
