import { describe, expect, it } from 'vitest';
import { metamaskLink } from './links';

describe('opening the site inside a wallet app', () => {
  it("links to MetaMask's in-app browser, on the page the visitor is on", () => {
    // MetaMask opens https://<everything after /dapp/> (metamask-mobile, handleDappUrl: "prefixes bare domains with https").
    expect(metamaskLink('lium.cash', '/basket/big-tech-five')).toBe('https://link.metamask.io/dapp/lium.cash/basket/big-tech-five');
  });
});
