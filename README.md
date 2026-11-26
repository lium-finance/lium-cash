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

## Mainnet: not deployed

`script/DeployMainnet.s.sol` deploys StrikeBook owned by the admin Safe, from a Ledger. It does not list any stock. Before mainnet:

1. An `IStockMarket` adapter for the Aero Slipstream stock pools with a TWAP guard (wrap LIUM Own's `SwapAdapter` and `PriceGuard`).
2. A market-holiday calendar; today only the weekend window and the 25-hour feed age stop pricing.
3. Fork tests on Base mainnet against the real Coinbase stock tokens (B20), feeds and pools.
4. An external review, small caps, and the admin Safe.
5. Legal: notes only to professional investors; buyers geofenced (no US persons).

Known design limits: the issuer can pause, blocklist or seize the pooled stock; the oracle can lag a fast drop when an owner walks away; noteholders receive stock, not USDC, on a default.
