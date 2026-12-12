import { existsSync, readFileSync } from 'node:fs';
import { getAddress } from 'viem';
import { expect, it } from 'vitest';
import { loadConfig } from '../api/_lib/config.js';
import { OWN_BASKET_BOOK, ownBasketBook } from '../api/_lib/own-deployed.js';
import { paymasterConfig } from '../api/_lib/paymaster.js';
import { ENV, PLANBOOK } from './helpers.js';

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const same = (a: string | null | undefined) => (a ? getAddress(a) : null);

it('names one basket contract on Base in the app, the keeper and the deploy record', () => {
  const app = same(OWN_BASKET_BOOK[8453]);
  expect(same((read('../../keeper/baskets.json') as { books?: Record<string, string> }).books?.['8453'])).toBe(app);
  // The deploy script writes a record when the owner broadcasts: version 3's once it is there, until then version 2's.
  const record = ['v3', 'v2'].map((v) => `../../deployed/base-mainnet-basketbook-${v}.json`).find((path) => existsSync(new URL(path, import.meta.url)));
  if (record) expect(app).toBe(same((read(record) as { BasketBook: string }).BasketBook));
  else expect(app).toBeNull();
});

it('lets a setting win, and switches baskets off for a setting that is not an address', () => {
  const other = '0x00000000000000000000000000000000000000A1';
  expect(ownBasketBook(8453, other.toLowerCase())).toBe(getAddress(other));
  expect(ownBasketBook(8453, ' off ')).toBeNull();
  expect(ownBasketBook(8453, '0x12')).toBeNull();
  expect(ownBasketBook(8453, undefined)).toBe(same(OWN_BASKET_BOOK[8453]));
  expect(ownBasketBook(8453, '  ')).toBe(same(OWN_BASKET_BOOK[8453]));
  expect(ownBasketBook(84532, undefined)).toBeNull(); // the test network has no basket contract
});

it('gives the quote service and the gas sponsor the same contract when no setting is given', () => {
  const { OWN_BASKET_BOOK_ADDRESS: _off, ...unset } = ENV;
  const committed = same(OWN_BASKET_BOOK[8453]);
  expect(loadConfig(unset).basketBook).toBe(committed);
  const sponsor = paymasterConfig({ CDP_PAYMASTER_URL: 'https://x.example/k', QUOTE_CHAIN_ID: '8453', PLANBOOK_ADDRESS: PLANBOOK });
  expect(sponsor?.allowed.basketBook ?? null).toBe(committed);
});
