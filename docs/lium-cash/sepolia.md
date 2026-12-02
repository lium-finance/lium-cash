# lium.cash on Base Sepolia (T8, test network)

Deployed 2 Dec 2026. Everything here uses test keys and test tokens. Nothing has real value.

## Contracts

| | Address |
|---|---|
| PlanBook | `0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6` (block 66,405,177; Sourcify exact match) |
| TestUSDC | `0x91071f789DF2DCf654EB5E6005E13Db824d0b635` |
| OracleMarket (buys at the feed price) | `0x80B69d4A7846166c377b9A6cd844ec4be2aa3e3c` |
| MarketCalendar | `0x1434fB23fB2AbE299382290671f7Fe797f069786` |
| tNVDAc, tAAPLc, tTSLAc and their feeds | in `deployed/base-sepolia-planbook.json` |

**Roles:**
- **Owner:** ADMIN, the venue's test owner.
- **Funder:** the former NOTEHOLDER test key. It holds 100,000 tUSDC and has approved PlanBook.
- **Quote signer:** `0x6681c089b9396ACE1F17c6d22bD3D1a7A80CdD7c`.
- **Keeper:** `0xC41E6C70691Cc17b481572A94199E4F3F3D25A2F`. It now owns the three test feeds.

The keys are in `keys/` and `.env`, both gitignored.

The old StrikeBook test deployment stays in `deployed/base-sepolia.json`. `script/post-prices.sh` no longer works: the feeds belong to the keeper now, and it posts the prices.

## Demo clock

**Envelope:** PlanBook's term envelope allows periods from 1 hour to 30 days and grace from 10 minutes to 7 days.

**Quote service:** it signs hour-long plans with 10 minutes of grace (`PLAN_PERIOD_SECONDS=3600`, `PLAN_GRACE_SECONDS=600`). A missed payment can then be settled about 70 minutes after a plan opens.

**Stock settings:**
- floor 25% down
- price band 1%
- up to 1,000 tUSDC per plan
- 50,000 tUSDC open per stock

## Services

**Railway, project `lium-cash`, service `keeper-sepolia`:**
- the keeper loop every 2 minutes, live (`DRY_RUN=false`)
- copies the Base mainnet Chainlink price into each test feed when it changes, or every 6 hours
- daily pricing for the three test stocks, using the real NVDA, AAPL and TSLA option chains
- publishes `https://3ardkxpx0h8s67ot.public.blob.vercel-storage.com/lium-cash/menu-84532.json`

**Vercel, quote service:**
- Preview settings for the `lium-strike` project point at Sepolia: `QUOTE_CHAIN_ID=84532`, the PlanBook above, `MENU_URL` (menu-84532), and the quote signer key (sensitive).
- Coinbase Verifications and invites are off on Sepolia.
- The production settings are empty, so production refuses quotes.
- Preview deployment checked on 2 Dec: `https://lium-strike-l2w1p8el4-avdheshcharjans-projects.vercel.app`. It sits behind Vercel sign-in; a share link works.

## End-to-end check, 2 Dec 2026

1. **Pricing:** Railway priced the three stocks and published the menu.
2. **Quote:** the preview's `POST /api/quote` read the menu and checked the chain. It signed a $200 tNVDAc Pay in 3 quote: 30% down, then $47.60, $47.60 and $47.57, with $2.77 of interest.
3. **Open:** the test buyer opened plan 1 with that quote and signature, in tx `0x7eb90fbde610231b9a907fa43fb1df755f2c2cc5f8c419bc9934e32ceb7cd401`.
   - PlanBook pulled $140 from the funder and $60 from the buyer.
   - It bought the tNVDAc through OracleMarket.
4. **Settle:** plan 1 is left unpaid on purpose, so the keeper settles it once grace has passed.

## Deploy again

```bash
ADMIN_KEY=… FUNDER_KEY=… QUOTE_SIGNER=0x… KEEPER=0x… \
  forge script script/DeployPlanBookTestnet.s.sol --rpc-url https://sepolia.base.org --broadcast
```

The script writes `deployed/base-sepolia-planbook.json`. Then update `keeper/stocks.json` ("84532") and the services' `PLANBOOK_ADDRESS`.
