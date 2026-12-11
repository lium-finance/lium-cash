import { existsSync, readFileSync } from 'node:fs';
import { formatAbiParameters, type Abi, type AbiError, type AbiFunction, type AbiParameter } from 'abitype';
import { concat, encodeAbiParameters, getAddress, hashTypedData, keccak256, recoverTypedDataAddress, toBytes, type Address } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import basketQuoteHandler from '../api/quote.js';
import menuHandler from '../api/menu.js';
import {
  basketBookAbi, basketQuoteDomain, basketQuoteTypes, basketSigner, makeBasketQuote,
  type BasketQuote, type BasketQuoteDeps, type BasketReader,
} from '../api/_lib/basket.js';
import { PriceUnavailable, type LiveFigures } from '../api/_lib/chain.js';
import { findBasketTerm, findTerm, parseMenu, type Menu } from '../api/_lib/menu.js';
import type { Granted, Refusal } from '../api/_lib/quote.js';
import { basketBookClientAbi } from '../src/lib/abi.js';
import { BUYER, config, deps, ENV, instalmentFor, menu, NOW, NVDA, quoteDown, quoteFee, RATE_12_APR, SIGNER, SIGNER_KEY, snapshot } from './helpers.js';

const root = new URL('../../', import.meta.url);
const BASKETBOOK: Address = getAddress('0x00000000000000000000000000000000ba5eb00c');
const AAPL: Address = getAddress('0xb200000000000000000000000000000000000a01');
const RATE_8_5_APR = 6_986_301;
const RATE_10_APR = 8_219_178;
const BASKETS = [{
  id: 1,
  name: 'Big Tech 5',
  stocks: [{ symbol: 'NVDAc', address: NVDA }, { symbol: 'AAPLc', address: AAPL }],
  terms: [
    { periods: 3, downBps: 2500, ratePpb: RATE_10_APR, feeBps: 0 },
    { periods: 6, downBps: 2500, ratePpb: RATE_10_APR, feeBps: 0 },
    { periods: 6, downBps: 5000, ratePpb: RATE_8_5_APR, feeBps: 0 },
  ],
}];
const basketMenu = (over: Partial<Menu> = {}): Menu => menu({ baskets: BASKETS, ...over });
const REQUEST = { buyer: BUYER, basket: 1, amountUsd: '1000', periods: 6, downBps: 2500, invite: 'LIUM-TEST' };

class FakeBasketBook implements BasketReader {
  snap = snapshot();
  liveOver: Partial<LiveFigures> = {};
  snapshotError: Error | null = null;
  liveError: Error | null = null;
  calls: [number, bigint, bigint][] = [];
  async snapshot(basket: number, now: bigint, expiry: bigint) {
    this.calls.push([basket, now, expiry]);
    if (this.snapshotError) throw this.snapshotError;
    return this.snap;
  }
  async live(a: Parameters<BasketReader['live']>[0]): Promise<LiveFigures> {
    if (this.liveError) throw this.liveError;
    return {
      capacityLeft: 100_000_000_000n,
      down: quoteDown(a.principal, BigInt(a.downBps)),
      fee: quoteFee(a.principal, BigInt(a.downBps), BigInt(a.feeBps)),
      instalment: instalmentFor(a.principal, BigInt(a.ratePpb), BigInt(a.periods)),
      funderAllowance: 10_000_000_000n,
      funderBalance: 10_000_000_000n,
      poolDiscountBps: 0,
      ...this.liveOver,
    };
  }
}

function basketDeps() {
  const { d: base, verifier, invites, events } = deps();
  const book = new FakeBasketBook();
  const d: BasketQuoteDeps = {
    ...base,
    basketBook: BASKETBOOK,
    book,
    signer: basketSigner(SIGNER_KEY, base.config.chainId, BASKETBOOK),
    loadMenu: async () => basketMenu(),
  };
  return { d, book, verifier, invites, events };
}

const granted = (r: Refusal | Granted) => {
  if (!r.ok) throw new Error(`refused: ${r.error}`);
  return r.body as Record<string, any>;
};
const refused = (r: Refusal | Granted) => {
  if (r.ok) throw new Error('expected a refusal');
  return r;
};

describe('menu baskets', () => {
  const raw = { version: 1, chainId: 8453, generatedAt: '2026-12-01T00:00:00Z', stocks: menu().stocks };

  it('parses a menu without baskets exactly as before', () => {
    const m = parseMenu(raw);
    expect(m).toEqual({ ...raw, stocks: menu().stocks });
    expect('baskets' in m).toBe(false);
    expect(findBasketTerm(m, 1, 6, 2500)).toBeNull();
  });

  it('parses baskets, checksums the addresses and keeps the stocks', () => {
    const m = parseMenu({ ...raw, baskets: [{ ...BASKETS[0], stocks: BASKETS[0].stocks.map((s) => ({ ...s, address: s.address.toLowerCase() })) }] });
    expect(m.baskets).toEqual(BASKETS);
    expect(findTerm(m, NVDA, 6)?.term.downBps).toBe(3500);
  });

  it('finds a term by basket, plan length and down payment', () => {
    const m = basketMenu();
    expect(findBasketTerm(m, 1, 6, 5000)?.term.ratePpb).toBe(RATE_8_5_APR);
    expect(findBasketTerm(m, 1, 6, 2500)?.term.ratePpb).toBe(RATE_10_APR);
    expect(findBasketTerm(m, 1, 6, 5000)?.basket.name).toBe('Big Tech 5');
    expect(findBasketTerm(m, 1, 3, 5000)).toBeNull();
    expect(findBasketTerm(m, 2, 6, 2500)).toBeNull();
  });

  const b = BASKETS[0];
  it.each([
    ['not a list', {}],
    ['not an object', [7]],
    ['id zero', [{ ...b, id: 0 }]],
    ['fractional id', [{ ...b, id: 1.5 }]],
    ['duplicate id', [b, b]],
    ['no name', [{ ...b, name: '' }]],
    ['no stocks', [{ ...b, stocks: [] }]],
    ['bad stock address', [{ ...b, stocks: [{ symbol: 'NVDAc', address: '0x12' }] }]],
    ['bad stock symbol', [{ ...b, stocks: [{ symbol: 'NV DA', address: NVDA }] }]],
    ['duplicate stock', [{ ...b, stocks: [b.stocks[0], b.stocks[0]] }]],
    ['no terms', [{ ...b, terms: [] }]],
    ['duplicate plan length and down payment', [{ ...b, terms: [b.terms[0], b.terms[0]] }]],
    ['down too high', [{ ...b, terms: [{ periods: 3, downBps: 9001, ratePpb: 1, feeBps: 0 }] }]],
    ['fractional rate', [{ ...b, terms: [{ periods: 3, downBps: 2500, ratePpb: 1.5, feeBps: 0 }] }]],
  ])('rejects bad baskets: %s', (_n, baskets) => {
    expect(() => parseMenu({ ...raw, baskets })).toThrow();
  });
});

describe('the basket service matches the compiled BasketBook', () => {
  const artifactPath = new URL('out/BasketBook.sol/BasketBook.json', root);
  it('has the compiled artifact (run `forge build` at the repo root first)', () => {
    expect(existsSync(artifactPath)).toBe(true);
  });

  const compiled: Abi = existsSync(artifactPath) ? JSON.parse(readFileSync(artifactPath, 'utf8')).abi : [];
  const fmt = (ps: readonly AbiParameter[]) => (ps.length ? formatAbiParameters(ps as [AbiParameter, ...AbiParameter[]]) : '');
  const shape = (i: AbiFunction | AbiError) =>
    i.type === 'function' ? `${i.name}(${fmt(i.inputs)}) ${i.stateMutability} returns (${fmt(i.outputs)})` : `${i.name}(${fmt(i.inputs)})`;

  for (const [where, item] of [...basketBookAbi.map((i) => ['service', i] as const), ...basketBookClientAbi.map((i) => ['app', i] as const)]) {
    if (item.type !== 'function') continue;
    it(`${where}: function ${item.name} exists with the same inputs and outputs`, () => {
      const match = compiled.filter((c) => c.type === 'function' && c.name === item.name) as AbiFunction[];
      expect(match.map(shape)).toContain(shape(item as AbiFunction));
    });
  }

  it('signs the same EIP-712 type as BasketBook.QUOTE_TYPEHASH', () => {
    const src = readFileSync(new URL('src/BasketBook.sol', root), 'utf8');
    const onChain = src.match(/QUOTE_TYPEHASH = keccak256\(\s*"([^"]+)"/)?.[1];
    expect(`Quote(${basketQuoteTypes.Quote.map((f) => `${f.type} ${f.name}`).join(',')})`).toBe(onChain);
  });

  it('signs the digest BasketBook.hashQuote builds: domain "BasketBook" version "1", then the quote', async () => {
    const quote: BasketQuote = {
      buyer: BUYER, basket: 1, principal: 750_000_000n, downBps: 2500, ratePpb: RATE_10_APR, feeBps: 0,
      periods: 6, period: 30 * 86400, grace: 3 * 86400, expiry: 1796126520n, nonce: 2n ** 255n + 12345n,
    };
    // Built by hand the way the contract does (EIP712 domain separator, abi.encode(QUOTE_TYPEHASH, q)).
    const k = (s: string) => keccak256(toBytes(s));
    const domainSeparator = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), k('BasketBook'), k('1'), 8453n, BASKETBOOK],
    ));
    const structHash = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint32' }, { type: 'uint128' }, { type: 'uint16' }, { type: 'uint32' }, { type: 'uint16' }, { type: 'uint16' }, { type: 'uint32' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint256' }],
      [k('Quote(address buyer,uint32 basket,uint128 principal,uint16 downBps,uint32 ratePpb,uint16 feeBps,uint16 periods,uint32 period,uint32 grace,uint64 expiry,uint256 nonce)'),
        quote.buyer, quote.basket, quote.principal, quote.downBps, quote.ratePpb, quote.feeBps, quote.periods, quote.period, quote.grace, quote.expiry, quote.nonce],
    ));
    const byHand = keccak256(concat(['0x1901', domainSeparator, structHash]));
    const typed = { domain: basketQuoteDomain(8453, BASKETBOOK), types: basketQuoteTypes, primaryType: 'Quote', message: quote } as const;
    expect(hashTypedData(typed)).toBe(byHand);
    const signature = await basketSigner(SIGNER_KEY, 8453, BASKETBOOK).sign(quote);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(SIGNER);
  });

  it('matches what BasketBook.hashQuote itself returned for one quote (read from a forge run, 10 Dec 2026)', () => {
    const digest = hashTypedData({
      domain: basketQuoteDomain(31337, '0x2e234DAe75C793f67A35089C9d99245E1C58470b'),
      types: basketQuoteTypes,
      primaryType: 'Quote',
      message: {
        buyer: '0x1111111111111111111111111111111111111111', basket: 3, principal: 750_000_000n, downBps: 2500, ratePpb: 5_506_849,
        feeBps: 0, periods: 6, period: 2_592_000, grace: 432_000, expiry: 1_800_000_000n, nonce: 12345678901234567890123456789n,
      },
    });
    expect(digest).toBe('0xb28c3f1ba6bb0d273f8b7e21d0de9fe507a74caa57d592c75c1359745d2a93d7');
  });
});

describe('a basket quote that passes every check', () => {
  it('signs $1,000 of Big Tech 5, Pay in 6, 25% down', async () => {
    const { d, book } = basketDeps();
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    expect(b.quote).toEqual({
      buyer: BUYER, basket: 1, principal: '750000000', downBps: 2500, ratePpb: RATE_10_APR, feeBps: 0,
      periods: 6, period: 30 * 86400, grace: 3 * 86400, expiry: String(NOW + 120), nonce: '42',
    });
    expect(b.maxPay).toBe('250000000');
    expect(b.summary.down).toBe('250000000');
    expect(b.summary.position).toBe('1000000000');
    expect(b.summary.symbol).toBe('Big Tech 5');
    expect(b.summary.payments).toHaveLength(6);
    expect(BigInt(b.summary.total)).toBe(1_000_000_000n + BigInt(b.summary.interest));
    expect(b.chainId).toBe(8453);
    expect(b.basketBook).toBe(BASKETBOOK);
    expect(b.planBook).toBeUndefined();
    expect(book.calls[0]).toEqual([1, BigInt(NOW), BigInt(NOW + 120)]);
  });

  it('produces a signature that recovers to the quote signer for BasketBook’s domain, not PlanBook’s', async () => {
    const { d } = basketDeps();
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    const message = { ...b.quote, principal: BigInt(b.quote.principal), expiry: BigInt(b.quote.expiry), nonce: BigInt(b.quote.nonce) };
    const typed = { types: basketQuoteTypes, primaryType: 'Quote', message, signature: b.signature } as const;
    expect(await recoverTypedDataAddress({ ...typed, domain: basketQuoteDomain(8453, BASKETBOOK) })).toBe(SIGNER);
    expect(await recoverTypedDataAddress({ ...typed, domain: { ...basketQuoteDomain(8453, BASKETBOOK), name: 'PlanBook' } })).not.toBe(SIGNER);
  });

  it('takes the rate from the menu for the down payment asked for', async () => {
    const { d } = basketDeps();
    const b = granted(await makeBasketQuote({ ...REQUEST, downBps: 5000, ratePpb: 1, feeBps: 0 }, 'SG', d));
    expect(b.quote.ratePpb).toBe(RATE_8_5_APR);
    expect(b.quote.principal).toBe('500000000');
    expect(b.maxPay).toBe('500000000');
  });
});

describe('basket quote refusals', () => {
  type X = ReturnType<typeof basketDeps>;
  const cases: [string, (x: X) => void, unknown?, string?][] = [
    ['bad_request', () => {}, { ...REQUEST, buyer: 'nope' }],
    ['bad_request', () => {}, { ...REQUEST, basket: '1' }],
    ['bad_request', () => {}, { ...REQUEST, basket: 0 }],
    ['bad_request', () => {}, { buyer: BUYER, basket: 1, amountUsd: '1000', periods: 6 }],
    ['bad_request', () => {}, { ...REQUEST, amountUsd: '10.123' }],
    ['amount_out_of_range', () => {}, { ...REQUEST, amountUsd: '49.99' }],
    ['amount_out_of_range', () => {}, { ...REQUEST, amountUsd: '1000.01' }],
    ['country_unknown', () => {}, REQUEST, ''],
    ['country_blocked', () => {}, REQUEST, 'US'],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => { throw new Error('404'); }; }],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => basketMenu({ generatedAt: new Date((NOW - 48 * 3600 - 1) * 1000).toISOString() }); }],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => basketMenu({ chainId: 84532 }); }],
    ['not_offered', ({ d }) => { d.loadMenu = async () => menu(); }],
    ['not_offered', () => {}, { ...REQUEST, basket: 2 }],
    ['not_offered', () => {}, { ...REQUEST, periods: 4 }],
    ['not_offered', () => {}, { ...REQUEST, downBps: 3000 }],
    ['not_offered', () => {}, { ...REQUEST, periods: 3, downBps: 5000 }],
    ['not_verified', ({ verifier }) => { verifier.result = { ok: false, reason: 'no_verified_account' }; }],
    ['country_blocked', ({ verifier }) => { verifier.result = { ok: true, country: 'US' }; }],
    ['verification_unavailable', ({ verifier }) => { verifier.error = new Error('rpc down'); }],
    ['invite_required', ({ invites }) => { invites.result = 'invite_required'; }],
    ['invite_unavailable', ({ invites }) => { invites.error = new Error('redis down'); }],
    ['quotes_unavailable', ({ book }) => { book.snapshotError = new Error('rpc down'); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ quoteSigner: '0x4444444444444444444444444444444444444444' }); }],
    ['paused', ({ book }) => { book.snap = snapshot({ paused: true }); }],
    ['market_closed', ({ book }) => { book.snap = snapshot({ closedNow: true }); }],
    ['market_closed', ({ book }) => { book.snap = snapshot({ closedAtExpiry: true }); }],
    ['not_offered', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, enabled: false } }); }],
    ['corporate_action', ({ book }) => { book.snap = snapshot({ registryPaused: true }); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ terms: { ...snapshot().terms, maxPeriods: 3 } }); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ terms: { ...snapshot().terms, maxRatePpb: 8_000_000 } }); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, minDownBps: 3000 } }); }],
    // Underwater at open with the basket's band: 25% down against a 30% band breaks (1 + rate) × (1 - down) <= 1 - band.
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, bandBps: 3000 } }); }],
    ['amount_out_of_range', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, maxPrincipal: 700_000_000n } }); }],
    ['price_unavailable', ({ book }) => { book.liveError = new PriceUnavailable('StalePrice'); }],
    ['quotes_unavailable', ({ book }) => { book.liveError = new Error('rpc down'); }],
    ['stock_full', ({ book }) => { book.liveOver = { capacityLeft: 749_999_999n }; }],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { funderAllowance: 1n }; }],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { funderBalance: 1n }; }],
    ['price_unavailable', ({ book }) => { book.liveOver = { poolDiscountBps: 101 }; }],
  ];
  it.each(cases.map((c, i) => [i, ...c] as const))('#%i %s', async (_i, code, setup, body, country) => {
    const x = basketDeps();
    setup(x);
    const r = refused(await makeBasketQuote(body ?? REQUEST, country ?? 'SG', x.d));
    expect(r.error).toBe(code);
    expect(r.message.length).toBeGreaterThan(10);
    expect(r.message).not.toMatch(/\b(loan|note|leverage|option|collateral|lend)/i);
  });

  it('keeps the order: the invite is bound only after verification passes, and nothing is read on chain before both', async () => {
    const x = basketDeps();
    x.verifier.result = { ok: false, reason: 'no_verified_account' };
    refused(await makeBasketQuote(REQUEST, 'SG', x.d));
    expect(x.invites.calls).toHaveLength(0);
    expect(x.book.calls).toHaveLength(0);
  });

  it('says basket, not stock, where the stock path names the stock', async () => {
    const x = basketDeps();
    x.book.liveOver = { capacityLeft: 0n };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d)).message).toMatch(/basket/);
  });
});

describe('BASKET_BOOK_ADDRESS', () => {
  it('is optional: unset leaves basket quotes off and the rest of the settings as they were', () => {
    expect(config().basketBook).toBeNull();
    expect(config({ BASKET_BOOK_ADDRESS: BASKETBOOK.toLowerCase() }).basketBook).toBe(BASKETBOOK);
    expect(config({ BASKET_BOOK_ADDRESS: '0x12' }).basketBook).toBeNull(); // malformed: baskets off, stock quotes unaffected
    const { basketBook: _a, ...withIt } = config({ BASKET_BOOK_ADDRESS: BASKETBOOK });
    const { basketBook: _b, ...without } = config();
    expect(withIt).toEqual(without);
  });
});

describe('handlers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const post = (body: string) =>
    new Request('https://lium.cash/api/quote', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-vercel-ip-country': 'SG' } });

  it('POST /api/quote refuses with quotes_unavailable while BASKET_BOOK_ADDRESS is unset', async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubEnv('BASKET_BOOK_ADDRESS', '');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await basketQuoteHandler.fetch(post(JSON.stringify(REQUEST)));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'quotes_unavailable', message: expect.any(String) });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('POST /api/quote answers 405 to GET, 400 to bad JSON and 413 to a large body', async () => {
    expect((await basketQuoteHandler.fetch(new Request('https://lium.cash/api/quote'))).status).toBe(405);
    expect((await basketQuoteHandler.fetch(post('{nope'))).status).toBe(400);
    expect((await basketQuoteHandler.fetch(post('x'.repeat(3000)))).status).toBe(413);
  });

  it('GET /api/menu passes baskets through to the app', async () => {
    vi.stubEnv('MENU_URL', 'https://menu.example/menu.json');
    const published = { ...basketMenu(), generatedAt: new Date(Date.now() - 3600_000).toISOString() };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(published))));
    const body = await (await menuHandler.fetch(new Request('https://lium.cash/api/menu'))).json();
    expect(body.menu.baskets).toEqual(BASKETS);
    expect(body.menu.stocks[0].symbol).toBe('NVDAc');
  });
});
