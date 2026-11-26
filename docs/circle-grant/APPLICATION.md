# Circle Developer Grants, Cohort 2 (Fall 2026): draft answers for LIUM Strike

Draft of 27 Nov 2026. Fill every `[FILL: ...]`. Character counts for limited fields are checked by `check.py` in this folder. Program facts are from circle.com/grant and the Arc community Q&A (26 Oct 2026): rolling review, no deadline, $10k to $100k in USDC (most $10k to $20k), first tranche on acceptance, 2 to 4 milestones, video reviewed by people.

**Before submitting:** deploy on Arc testnet and show it in the video (Arc deploy script is ready; waiting on faucet USDC). Reviewers reject fastest for: no Circle integration shown in code, Arc only incidental, generic milestones, no traction.

---

## Applicant details

| Field | Answer |
|---|---|
| Primary contact first name | [FILL] |
| Primary contact last name | [FILL] |
| Email address | [FILL] |
| Company Legal Entity Name | [FILL: legal entity] |
| Company DBA name | LIUM Finance |
| Co-founders | [FILL: Name \| Title \| LinkedIn \| GitHub \| Bio, one per line] |
| Project website | https://lium-strike.vercel.app |
| Project X handle | [FILL] |
| Project GitHub URL | Private: https://github.com/lium-finance/lium-strike (grant reviewers can be added on request) |
| Founder locations | [FILL: Full Name, Title, City, Country] |
| Business location | [FILL] |
| Incorporated? | [FILL] |

## Project abstract

**Project name (max 80):**
LIUM Strike

**One-liner (max 200):**
Buy now, pay later for tokenized stocks, funded by autocallable-style USDC notes: buyers get the stock with a down payment and no liquidation price; investors earn a coupon or the stock at a strike.

**Problem (max 750):**
Retail and agent buyers who want a stock now but pay over time only have margin, perps or stock-collateral loans. All of them liquidate on price, often on a weekend gap or a holiday-frozen oracle, and sell into thin onchain pools. A no-liquidation instalment plan needs someone to hold the downside below the debt. Banks sell that risk as autocallable notes, but only through dealers who hedge with listed options, which do not exist onchain for tokenized stocks. So onchain BNPL for stocks has had no funder, and onchain autocallables have had no natural counterparty.

**Solution (max 750):**
StrikeBook matches the two sides in one contract, with no dealer. An investor posts a note in USDC (principal, down payment, rate, instalments). A buyer takes it by paying the down payment; principal plus down payment buys the stock at once and locks it. Instalments pay the investor's coupon. Early payoff returns the note early. If the buyer stops paying, the investor takes the stock at the strike, split at the Chainlink price, never force-sold. The investor holds a deep-strike autocallable; the buyer holds a call. A market calendar stops pricing on NYSE holidays, and an Aero adapter refuses manipulated pools. USDC settles every leg.

**Track record (max 500):**
[FILL with verifiable numbers: users, partners, LOIs.] LIUM Finance has shipped [FILL: e.g. tokenization issuer on Base Sepolia and Solana devnet, LUSG treasury token design]. Competitors: Aave and Morpho stock-token lending (liquidates on price), stock perps on Hyperliquid and Veranta (liquidation, funding), Bybit xStocks Dual Asset (CEX, no stock delivery). Our edge: no liquidation, matched funding without a dealer, and Asia distribution to banks and companies [FILL: named pipeline].

## Product alignment track

| Field | Answer |
|---|---|
| Live in production? | Yes, as a capped test deployment on Base mainnet since 26 Nov 2026 (1,000 USDC per note, owner is a test key, unaudited). |
| Live on Arc? | [Arc testnet once deployed: Yes, testnet. Before that: No.] |
| Arc mainnet contract addresses | N/A (Arc mainnet is milestone 2) |
| Other chains in production | Base mainnet (StrikeBook 0x91c4BdfECcaB70B8608E1ad55B7502a87590b3cE); Base Sepolia demo (0x04292A3FE6818bf668285955C5eA9f91aB9ffD4a) |
| Circle products integrated | USDC (Base mainnet; Arc testnet native USDC once deployed) |
| Circle products planned | CCTP, Gateway, Wallets, USYC |

## Milestones (one per entry)

**Milestone 1. StrikeBook on Arc testnet with Circle USDC and CCTP funding** (title max 1024, details max 2048)
StrikeBook, MarketCalendar and the test venue deployed on Arc testnet, settling in Arc's native USDC. Investors fund notes from Base Sepolia through CCTP V2 (Arc domain 26), so a note can be posted on Arc with USDC that started on another chain. Website and transcript updated. Metric: 50 plans opened on Arc testnet by at least 20 wallets outside the team, all four endings (paid, paid off, default delivery, walk-away) exercised.

**Milestone 2. Arc mainnet launch, capped**
StrikeBook on Arc mainnet with a tokenized-stock issuer live on Arc and an equity price feed on Arc (to be confirmed: Chainlink has no Arc equity feeds today; Stork lists AAPL and TSLA). Gateway gives investors one USDC balance across Base and Arc. Caps of 1,000 USDC per note at launch. Metric: 25 notes funded and 25 plans opened on Arc mainnet.

**Milestone 3. Buyer onboarding with Circle Wallets, idle principal in USYC**
User-controlled Circle Wallets (passkeys) for buyers who have no wallet; idle note principal waiting for a buyer is held in USYC and redeemed to USDC when a plan opens. Metric: 100 buyers onboarded through Circle Wallets; idle principal earning USYC yield.

**Milestone 4. External audit and professional note investors**
Audit of StrikeBook, AeroMarket and MarketCalendar; notes offered only to professional investors in Singapore and Hong Kong. Metric: public audit report and 3 professional investors funding notes.

## Traction and roadmap

**Where to verify traction (max 300):**
Base mainnet StrikeBook https://basescan.org/address/0x91c4BdfECcaB70B8608E1ad55B7502a87590b3cE ; Base Sepolia demo (testnet) https://sepolia.basescan.org/address/0x04292A3FE6818bf668285955C5eA9f91aB9ffD4a ; site https://lium-strike.vercel.app

**Verification documents:** [FILL: Google Drive folder with LOIs, MOUs or pilot agreements, or N/A]

**Funded?** [FILL]

**Technical roadmap (max 1250, one line per milestone):**
StrikeBook on Arc testnet settling in native USDC, notes fundable from Base via CCTP V2 | USDC, CCTP | 2026-12-31 | 50 testnet plans by 20+ external wallets
StrikeBook on Arc mainnet with an Arc stock-token issuer and equity feed, investors on one Gateway balance | USDC, Gateway | 2027-02-28 | 25 notes funded on Arc mainnet
Buyer onboarding with Circle user-controlled Wallets; idle note principal held in USYC | Wallets, USYC | 2027-04-30 | 100 buyers onboarded
External audit and professional-investor note distribution in Singapore and Hong Kong | USDC | 2027-06-30 | public audit report, 3 investors funding notes

**Seeking audit support?** Yes.

**Audit or review findings so far (max 500):**
No third-party audit. Internal review with independent reviewers found and fixed: admin could redirect escrowed principal (offers now snapshot market and feed), plans could start underwater, units could lock if a feed died (7-day fallback), a bad calendar address could brick the book, back-to-back closures could hold the market shut (12 h gap, 21-day budget). 63 tests incl. invariants over 51,200 random calls and Base mainnet fork tests.

## Deck and demo

**Video (max 5 min):** see `VIDEO.md` for the script and the transcript to upload.
**Code screenshots:** one or two per Circle product, from the files listed in `VIDEO.md`.
**Investor deck:** [FILL: link]

## Conflict of interest

[FILL: No, or describe.]

## Notes for the team (not for the form)

- Arc mainnet has been live since 16 Sep 2026; "testnet only" reads weak. Milestone 1 should be done before submitting if possible.
- Arc mainnet blocker to check: a tokenized-stock issuer with DEX liquidity and an equity price feed on Arc. Dinari and xStocks are named as Arc RWA issuers; Chainlink lists no Arc equity feeds.
- Compliance: notes are structured products (professional investors only in SG and HK); the buyer side is credit. Circle's Developer Terms require blocking restricted territories; the site blocks US and UK.
