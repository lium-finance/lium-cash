# LIUM Strike

Buy now, pay later for stock tokens, funded by autocallable-style notes.

- **Noteholder (investor):** posts an offer and escrows USDC principal. Earns each instalment's interest as a coupon. Is repaid early if the buyer pays off. If the buyer stops paying, receives the stock at the strike (the buyer's debt) instead of a forced sale.
- **Buyer:** pays a down payment, and the whole position is bought and locked at once. Pays level monthly instalments and gets the stock when the balance reaches zero. Can walk away at any time and keep any units above what is owed.
- Nothing is ever sold on price: a default or walk-away splits the locked units at the Chainlink price, noteholder first.

Contract: [`src/StrikeBook.sol`](src/StrikeBook.sol). Test venue for Base Sepolia (no stock tokens or equity feeds exist there): [`src/testnet/`](src/testnet).

## Base Sepolia demo (deployed 26 Nov 2026, chain 84532)

Addresses are in [`deployed/base-sepolia.json`](deployed/base-sepolia.json); all contracts are source-verified on Sourcify. The four-plan demo and its transactions are in [`deployed/demo-base-sepolia.log`](deployed/demo-base-sepolia.log).

| Contract | Address |
|---|---|
| StrikeBook | `0xd40B2666EDC549a0Bfa720B64dD829140433855a` |
| TestUSDC (tUSDC, faucet) | `0x330bFa4a8630861D5c5865Ab84a425c5853B60ea` |
| OracleMarket (test venue) | `0x9f6650B6Fc57fD914FFEb433F1366E7c616697C7` |
| tNVDAc / feed | `0xd6eB29Cf97BCa8eE6a393A5e5916E9A082Ed841D` / `0x1EE8E7E34498314eCF59Be1C83bE1c254410E2E2` |
| tAAPLc / feed | `0x8e5195318c5De4d5599E6b673ebca37a33838130` / `0x6A82EdD400f377DA778fd7D910FE0AeE33224739` |
| tTSLAc / feed | `0xb14F7Ae5cA5e483E2d31ca8CFda327302F212BE8` / `0x14246dD2143FB2509B36A5f3E15B461e31cd4854` |

Demo settings: 2-minute minimum period and 1-minute minimum grace, so a default can be shown in minutes. Minimum down payments: NVDA 35%, TSLA 30%, AAPL 25%; price band 1%; cap 10,000 tUSDC per note. Test feeds mirror Base mainnet Chainlink (`script/post-prices.sh`, run at least daily); the demo's TSLA crash was set by hand and is marked in the log.

## Run

```bash
forge test                              # 41 unit and fuzz tests, 3 invariants
bash script/post-prices.sh              # refresh the Sepolia test feeds from mainnet
bash script/demo.sh                     # four plans, four endings (needs a fresh deployment for plan ids 1-4)
```

Keys live in `.env` and `keys/` (gitignored, test keys only).

## Mainnet market: AeroMarket

[`src/AeroMarket.sol`](src/AeroMarket.sol) buys Coinbase stock tokens through the Aero Slipstream USDC pools (tick spacing 10, USDC is token0 in all 12 checked on 26 Nov 2026). No admin; routes are fixed at deployment and must be the factory's canonical pool with at least 301 stored observations. Before every buy it refuses a Coinbase corporate-action pause, paused transfers, a pool that already moved in this second, and a spot more than 50 ticks (about 0.5%) dearer than the 5-minute TWAP. StrikeBook's Chainlink band (0.5% on mainnet) sets the minimum units on top. Checks and window come from LIUM Own's fork-tested PriceGuard.

```bash
FORK_TESTS=true forge test --match-path "test/fork/*"   # 10 tests on a Base mainnet fork (block 62,602,036)
```

The fork tests buy real NVDAc, reject a same-second move and a 400k-USDC push (150k moved the pool 49 ticks, just inside the limit), reject a corporate-action pause and bad routes, and run StrikeBook end to end on real pools and B20 transfers.

## Mainnet: not deployed

`script/DeployMainnet.s.sol` deploys AeroMarket (12 routes) and StrikeBook owned by the admin Safe, from a Ledger, and prints the Safe transactions that list 11 stocks (SPCX is routed but not listed). It checks the chain, that the owner is a contract and that the router's factory is Aero's. It was simulated on a Base fork on 26 Nov 2026; nothing was broadcast. Before mainnet:

1. A market-holiday calendar; today only the weekend window and the 25-hour feed age stop pricing (on US holidays the feed is frozen but under 25 hours old).
2. An external review, small caps (1,000 USDC per note in the script), and the admin Safe.
3. Legal: notes only to professional investors; buyers geofenced (no US persons).

Known design limits: the issuer can pause, blocklist or seize the pooled stock; the oracle can lag a fast drop when an owner walks away; noteholders receive stock, not USDC, on a default.
