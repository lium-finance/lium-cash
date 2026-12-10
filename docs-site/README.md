# docs-site: retired on 10 Dec 2026

The buyer docs moved to the `lium-finance/lium-docs` repo, folder `docs/own/`. That folder is the only source now.

- **Public address:** https://nfh-1.gitbook.io/nfh-docs/own (GitBook, synced from `lium-docs` `main`). The app's `DOCS_URL` in `web/src/config.ts` points there. The intended address is https://docs.lium.finance/own; on 11 Dec 2026 that domain still asked for a sign-in, so the app uses GitBook's own address until the domain serves the site.
- **To change a page:** open a pull request on `lium-docs`. Merging to `main` publishes.
- **Page addresses:** the file path is the address. `docs/own/using/paying.md` is `https://nfh-1.gitbook.io/nfh-docs/own/using/paying`.
- **Checks:** `npm run check` in `lium-docs`. It holds the buyer pages to the copy rule (none of the words note, loan, lend, leverage, option, autocall, certificate, strike or collateral, and never "down": write "35% now"), and every address must be in that repo's `facts.json`.

## What is left in this folder

`cash/` is the old copy, written for the test network. It was meant for docs.lium.cash, a domain that was never registered, and nothing publishes it. Do not edit it. It stays only until the open pull requests that touch it have merged; then delete this whole folder. `keeper/stocks.json` and `docs/lium-cash/keeper.md` name `docs-site/facts.json` as the source of the Base mainnet stock list: point them at `deployed/base-mainnet-planbook.json` in the same change.
