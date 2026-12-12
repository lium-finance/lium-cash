/**
 * The address that opens a page of this site in the MetaMask app's own browser, where the wallet is. For a visitor
 * whose browser has no wallet. `host` and `path` are the page's own (`location.host`, `location.pathname`).
 */
export function metamaskLink(host: string, path: string): string {
  return `https://link.metamask.io/dapp/${host}${path}`;
}
