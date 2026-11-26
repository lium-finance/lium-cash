# Grant video: script and transcript (max 5 minutes)

Record after the Arc testnet deployment. Upload as an unlisted YouTube or Loom link. The transcript below names each Circle product and where it is in the code; upload it with the code screenshots to the shared Drive folder.

## 0:00 to 0:30. What it is
"LIUM Strike is buy now, pay later for tokenized stocks. Investors post notes in USDC; buyers take a note with a down payment and get the whole position at once, with no liquidation price. Every leg settles in USDC."

## 0:30 to 2:30. Code walkthrough (Circle products)

| Product | File and lines to show | What to say |
|---|---|---|
| USDC (Base mainnet, Arc testnet) | `src/StrikeBook.sol`: the `usdc` immutable and `usdcDecimals`; `createOffer` (escrows the investor's USDC); `openPlan` (pulls the down payment, buys the stock with principal plus down payment through `_buy`); `pay` and `payoff` (credit the investor); `claim` | "Every amount owed is credited and pulled with `claim`, so a USDC blocklist on one party cannot stop a plan." |
| USDC on Arc | `script/DeployArc.s.sol`: `ARC_USDC = 0x3600...` (Arc's 6-decimal ERC-20 interface to native USDC) | "On Arc the same contract settles in native USDC, which is also the gas token." |
| USDC swap path | `src/AeroMarket.sol`: `buy` (USDC into the Aero pool, exact spend, units measured at the recipient) and `checkBuy` (same-second and TWAP guards) | "The investor's USDC buys the stock only when the pool has not been pushed." |
| USDC in the app | `web/src/App.tsx`: `approveIfNeeded`, `postOffer`, `takeOffer`, `pay` | "The app approves exact USDC amounts, never unlimited." |
| CCTP (planned, milestone 1) | Describe: an investor burns USDC on Base Sepolia with CCTP V2 and mints on Arc (domain 26), then posts the note on Arc. | Say clearly that it is planned, not yet built. |
| Gateway, Wallets, USYC (planned) | Describe the milestones. | Same. |

## 2:30 to 4:30. Demo
1. Open https://lium-strike.vercel.app, switch to Arc Testnet, show live prices and the market status (closed on NYSE holidays, shown from the calendar).
2. As the investor: post a note (stock, principal, down payment, rate, instalments). Show the USDC approval and the escrow transaction on the Arc explorer.
3. As the buyer: take the note, show the down payment, the locked units and the strike.
4. Pay an instalment; show the investor's claimable USDC.
5. Show a settled default from `deployed/demo-arc-testnet.log`: the investor received the stock instead of a forced sale.

## 4:30 to 5:00. Roadmap
CCTP funding from Base, Arc mainnet launch, Circle Wallets for buyers, USYC for idle principal, audit.

## Transcript checklist
- Names: USDC, CCTP, Gateway, Wallets, USYC.
- Says which are live (USDC) and which are planned.
- Gives file paths for each live integration.
