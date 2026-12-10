# PlanBook

Buy now, pay later for stock tokens. LIUM is the only funder.

[`src/PlanBook.sol`](src/PlanBook.sol): a buyer opens a plan with a quote signed by LIUM's quote signer (EIP-712). The funder (LIUM's treasury Safe) puts up the principal through its USDC allowance. Principal plus the down payment buys the stock at once and locks the units. Instalments credit the funder; the buyer receives the units when the balance reaches zero, including by paying off early. After grace, or if the buyer walks away, the units are split at the oracle price, funder first. Nothing is sold on price. The owner sets an envelope every quote must fit, and each stock has a cap. Rates are parts per billion per period (12% a year over 30 days is 9,863,014). Settlement waits while Coinbase's oracle registry reports a corporate-action pause; settling without a price needs the feed silent for 30 days. Design: [`docs/lium-cash/PLAN.md`](docs/lium-cash/PLAN.md).

## Base mainnet

Deployed at block 67,228,988 (chain 8453). PlanBook is `0x0BC879689575e4Ec61F5236765Bbe2B332F7d53E`. Addresses, stocks and caps: [`deployed/base-mainnet-planbook.json`](deployed/base-mainnet-planbook.json).

## Build and test

```bash
forge build
forge test
```

## Earlier StrikeBook records

StrikeBook is gone from this tree. Its deployments remain in [`deployed/base-mainnet.json`](deployed/base-mainnet.json), [`deployed/base-sepolia.json`](deployed/base-sepolia.json), [`deployed/base-sepolia-v1.json`](deployed/base-sepolia-v1.json) and [`deployed/arc-testnet.json`](deployed/arc-testnet.json). Source and deploy scripts are at commit `30cd798`.
