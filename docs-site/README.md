# docs-site: source of docs.lium.cash

GitBook Git Sync mirrors `cash/` to the public GitBook space behind docs.lium.cash. Everything else here is tooling.

- `cash/`: buyer docs (GitBook space "lium.cash"). `cash/.gitbook.yaml` sets the root, `SUMMARY.md` is the sidebar.
- `facts.json`: every contract address a page may name.
- `npm run check`:
  - the sidebar and pages agree, and relative links resolve
  - no em dash or emoji
  - every address is in `facts.json`
  - nothing secret is pasted
  - buyer pages never use instrument words (note, loan, lend, leverage, option, autocall, certificate, strike, collateral)
- Investor pages for LIUM Plan Notes go in a separate, private GitBook space, never linked from `cash/`. They wait until LIUM decides how plans are funded and counsel confirms who may invest.

## Connecting GitBook (one-time, done by the account owner)

1. In GitBook, create an organization space named "lium.cash".
2. Open Configure, then Git Sync. Choose GitHub, install the GitBook app on `lium-finance/lium-strike`, and pick the branch (`main`).
3. Set the project directory to `docs-site/cash`.
4. For the first sync choose "GitHub to GitBook", so these files become the content.
5. When lium.cash is bought, add the custom domain `docs.lium.cash` under the space's domain settings, and create the CNAME record GitBook shows.
6. Keep the space unpublished, or share-link only, until launch.

Edits made in GitBook come back as commits to the same branch. Run `npm run check` before merging either way.
