import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { formatAbiParameters, type Abi, type AbiError, type AbiFunction, type AbiParameter } from 'abitype';
import { concat, encodeAbiParameters, encodePacked, getAddress, hashTypedData, keccak256, recoverTypedDataAddress, toBytes, zeroAddress, type Address, type PublicClient } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import quoteHandler from '../api/quote.js';
import menuHandler from '../api/menu.js';
import {
  basketBookAbi, basketBookReader, basketQuoteDomain, basketQuoteTypehash, basketQuoteTypes, basketSigner, makeBasketQuote,
  type BasketLive, type BasketQuote, type BasketQuoteDeps, type BasketReader, type BasketSnapshot, type BookBasket,
} from '../api/_lib/basket.js';
import { ConfigError, type Config } from '../api/_lib/config.js';
import { findTerm, parseMenu } from '../api/_lib/menu.js';
import { OWN_SETTINGS, OWN_TOKENS, ownTokens } from '../api/_lib/own-pricing.js';
import type { Granted, Refusal } from '../api/_lib/quote.js';
import { basketBookClientAbi } from '../src/lib/abi.js';
import { BUYER, config, deps, ENV, FUNDER, menu, NOW, NVDA, quoteDown, SIGNER, SIGNER_KEY } from './helpers.js';

const root = new URL('../../', import.meta.url);
const BASKETBOOK: Address = getAddress('0x00000000000000000000000000000000ba5eb00c');
const V1_BASKETBOOK = '0xAA9861012eB02b5936AF987507D9FF3a236861DA';
const TREASURY: Address = getAddress('0x3333333333333333333333333333333333333333');
const USDC: Address = getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
const MARKET: Address = getAddress('0x00000000000000000000000000000000000a4e70');
const SEQUENCER: Address = getAddress('0xBCF85224fc0756B9Fa45aA7892530B47e10b6433');
const DAY = 86400;
const CENT = 10_000n;
const V1_TYPE = 'Quote(address buyer,uint32 basket,uint128 principal,uint16 downBps,uint32 ratePpb,uint16 feeBps,uint16 periods,uint32 period,uint32 grace,uint64 expiry,uint256 nonce)';
const V1_TYPEHASH = keccak256(toBytes(V1_TYPE));
const REQUEST = { buyer: BUYER, basket: 'big-tech-five', amountUsd: '1000', invite: 'LIUM-TEST' };
/** $1,000 of Big-Tech Five (own-pricing.ts): what the funder puts in, and the three coupons added up. */
const PRINCIPAL = 750_000_000n;
const COUPONS = 53_580_000n;

const feedOf = (i: number): Address => getAddress(`0x${(0xfeed00 + i).toString(16).padStart(40, '0')}`);

/** A basket as BasketBook lists it, with the tokens own-pricing.ts names for `key` on Base. */
function bookBasket(key: string, id: number, over: Partial<BookBasket> = {}): BookBasket {
  return {
    id,
    enabled: true,
    minDownBps: 2500,
    bandBps: 100,
    maxFeedAge: 25 * 3600,
    maxPrincipal: 750_000_000n,
    legs: ownTokens(key, 8453)!.map((stock, i) => ({ stock: getAddress(stock), feed: feedOf(i), market: MARKET, stockDecimals: 18, feedDecimals: 8 })),
    ...over,
  };
}

/** The envelope script/DeployBasketBookMainnet.s.sol sets. The basket limits in bookBasket are that script's too. */
const TERMS = { minPeriods: 3, maxPeriods: 3, minGap: 28 * DAY, maxGap: 35 * DAY, minGrace: 0, maxGrace: 7 * DAY, maxFeeBps: 800, maxCouponBps: 800 };

/** The book at launch (version 2: no CLOSED_FEED_AGE): Big-Tech Five is basket 1. Calm Four and NVDA Barbell are not listed yet. */
function basketSnapshot(over: Partial<BasketSnapshot> = {}): BasketSnapshot {
  return {
    quoteTypehash: basketQuoteTypehash,
    quoteSigner: SIGNER,
    funder: FUNDER,
    treasury: TREASURY,
    usdc: USDC,
    usdcDecimals: 6,
    cent: CENT,
    maxDownBps: 9000,
    paused: false,
    sequencerFeed: zeroAddress,
    closedNow: false,
    closedAtExpiry: false,
    closedFeedAge: null,
    terms: TERMS,
    baskets: [bookBasket('big-tech-five', 1)],
    ...over,
  };
}

class FakeBasketBook implements BasketReader {
  snap: BasketSnapshot | null = basketSnapshot();
  liveOver: Partial<BasketLive> = {};
  snapshotError: Error | null = null;
  liveError: Error | null = null;
  calls: { snapshot: [bigint, bigint][]; live: Parameters<BasketReader['live']>[0][] } = { snapshot: [], live: [] };
  async snapshot(now: bigint, expiry: bigint) {
    this.calls.snapshot.push([now, expiry]);
    if (this.snapshotError) throw this.snapshotError;
    return this.snap;
  }
  async live(a: Parameters<BasketReader['live']>[0]): Promise<BasketLive> {
    this.calls.live.push(a);
    if (this.liveError) throw this.liveError;
    return {
      registryPaused: false,
      capacityLeft: 100_000_000_000n,
      down: quoteDown(a.principal, BigInt(a.downBps)),
      funderAllowance: 10_000_000_000n,
      funderBalance: 10_000_000_000n,
      treasuryAllowance: 1_000_000_000n,
      treasuryBalance: 1_000_000_000n,
      feedsLive: true,
      poolDiscountBps: 0,
      poolPremiumBps: 0,
      ...this.liveOver,
    };
  }
}

function basketDeps(cfg: Config = config()) {
  const { d: base, verifier, invites } = deps({ config: cfg });
  const book = new FakeBasketBook();
  const logs: [string, Record<string, unknown>][] = [];
  const d: BasketQuoteDeps = {
    config: cfg,
    verifier: base.verifier,
    invites: base.invites,
    now: base.now,
    randomNonce: base.randomNonce,
    log: (event, detail) => logs.push([event, detail]),
    book: { address: BASKETBOOK, reader: book, signer: basketSigner(SIGNER_KEY, cfg.chainId, BASKETBOOK) },
  };
  return { d, book, verifier, invites, logs };
}

const granted = (r: Refusal | Granted) => {
  if (!r.ok) throw new Error(`refused: ${r.error}`);
  return r.body as Record<string, any>;
};
const refused = (r: Refusal | Granted) => {
  if (r.ok) throw new Error('expected a refusal');
  return r;
};
/** The quote of an answer, with its decimal strings turned back into numbers the way the app does for openPlan. */
const asMessage = (q: Record<string, any>): BasketQuote => ({
  ...q, principal: BigInt(q.principal), fee: BigInt(q.fee), coupons: q.coupons.map(BigInt), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce),
}) as BasketQuote;

describe('the basket service matches the compiled BasketBook', () => {
  const artifactPath = new URL('out/BasketBook.sol/BasketBook.json', root);
  it('has the compiled artifact (run `forge build` at the repo root first)', () => {
    expect(existsSync(artifactPath)).toBe(true);
  });

  const compiled: Abi = existsSync(artifactPath) ? JSON.parse(readFileSync(artifactPath, 'utf8')).abi : [];
  const fmt = (ps: readonly AbiParameter[]) => (ps.length ? formatAbiParameters(ps as [AbiParameter, ...AbiParameter[]]) : '');
  const shape = (i: AbiFunction | AbiError) =>
    i.type === 'function' ? `${i.name}(${fmt(i.inputs)}) ${i.stateMutability} returns (${fmt(i.outputs)})` : `error ${i.name}(${fmt(i.inputs)})`;
  const compiledShapes = new Set(compiled.filter((c): c is AbiFunction | AbiError => c.type === 'function' || c.type === 'error').map(shape));

  for (const item of basketBookAbi) {
    if (item.type !== 'function') continue;
    it(`service: function ${item.name} exists with the same inputs and outputs`, () => {
      expect(compiledShapes).toContain(shape(item as AbiFunction));
    });
  }

  // One check for the whole of the app's list (web/src/lib/abi.ts): the app keeps that file. MarketClosed is version 2's
  // only: the live address still reverts with it, so the app keeps it to put that refusal in plain words.
  it('app: every function and error of basketBookClientAbi exists with the same inputs and outputs', () => {
    const app = (basketBookClientAbi as Abi).filter((i): i is AbiFunction | AbiError => i.type === 'function' || i.type === 'error').map(shape);
    expect(app.length).toBeGreaterThan(0);
    expect(app.filter((s) => !compiledShapes.has(s) && s !== 'error MarketClosed()')).toEqual([]);
  });

  const src = readFileSync(new URL('src/BasketBook.sol', root), 'utf8');
  const onChainType = src.match(/QUOTE_TYPEHASH = keccak256\(\s*"([^"]+)"/)?.[1];

  it('signs the same EIP-712 type as BasketBook.QUOTE_TYPEHASH, and expects its hash from the contract', () => {
    expect(`Quote(${basketQuoteTypes.Quote.map((f) => `${f.type} ${f.name}`).join(',')})`).toBe(onChainType);
    expect(basketQuoteTypehash).toBe(keccak256(toBytes(onChainType!)));
    expect(basketQuoteTypehash).not.toBe(V1_TYPEHASH);
  });

  it('signs under the domain BasketBook.domainSeparator names: "BasketBook", version "2"', () => {
    const [, name, version] = src.match(/keccak256\("([^"]+)"\),\s*keccak256\("([^"]+)"\),\s*block\.chainid,\s*address\(this\)/) ?? [];
    expect(basketQuoteDomain(8453, BASKETBOOK)).toEqual({ name, version, chainId: 8453, verifyingContract: BASKETBOOK });
    expect(version).toBe('2');
  });

  it('signs the digest BasketBook.hashQuote builds: each list hashed from its members padded to 32 bytes', async () => {
    const quote: BasketQuote = {
      buyer: BUYER, basket: 1, principal: 750_000_000n, downBps: 2500, fee: 49_000_000n,
      due: [35 * DAY, 70 * DAY, 98 * DAY], coupons: [27_710_000n, 18_480_000n, 7_390_000n],
      grace: 3 * DAY, expiry: 1796126520n, nonce: 2n ** 255n + 12345n,
    };
    // Built by hand the way the contract does: the domain separator, then the static fields in two halves.
    const k = (s: string) => keccak256(toBytes(s));
    const domainSeparator = keccak256(encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
      [k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'), k('BasketBook'), k('2'), 8453n, BASKETBOOK],
    ));
    const head = encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'address' }, { type: 'uint32' }, { type: 'uint128' }, { type: 'uint16' }, { type: 'uint128' }],
      [k(onChainType!), quote.buyer, quote.basket, quote.principal, quote.downBps, quote.fee],
    );
    const tail = encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint32' }, { type: 'uint64' }, { type: 'uint256' }],
      [keccak256(encodePacked(['uint32[]'], [quote.due])), keccak256(encodePacked(['uint128[]'], [quote.coupons])), quote.grace, quote.expiry, quote.nonce],
    );
    const byHand = keccak256(concat(['0x1901', domainSeparator, keccak256(concat([head, tail]))]));
    const typed = { domain: basketQuoteDomain(8453, BASKETBOOK), types: basketQuoteTypes, primaryType: 'Quote', message: quote } as const;
    expect(hashTypedData(typed)).toBe(byHand);
    const signature = await basketSigner(SIGNER_KEY, 8453, BASKETBOOK).sign(quote);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(SIGNER);
  });
});

describe('a basket quote that passes every check', () => {
  it('signs $1,000 of Big-Tech Five: $250 down, a $49 fee, three instalments on days 35, 70 and 98', async () => {
    const { d, book } = basketDeps();
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    expect(b.quote).toEqual({
      buyer: BUYER, basket: 1, principal: '750000000', downBps: 2500, fee: '49000000',
      due: [35 * DAY, 70 * DAY, 98 * DAY], coupons: ['27710000', '18480000', '7390000'],
      grace: 0, expiry: String(NOW + 120), nonce: '42',
    });
    expect(b.maxPay).toBe('299000000');
    expect(b.expiresAt).toBe(new Date((NOW + 120) * 1000).toISOString());
    expect(b.chainId).toBe(8453);
    expect(b.basketBook).toBe(BASKETBOOK);
    expect(b.planBook).toBeUndefined();
    expect(b.summary).toEqual({
      basket: {
        key: 'big-tech-five',
        name: 'Big-Tech Five',
        id: 1,
        stocks: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META'].map((symbol) => ({ symbol, address: getAddress(OWN_TOKENS[8453][symbol]) })),
      },
      positionCents: '100000',
      downCents: '25000',
      feeCents: '4900',
      payTodayCents: '29900',
      instalments: [
        { number: 1, dueAt: NOW + 35 * DAY, amountCents: '25000' },
        { number: 2, dueAt: NOW + 70 * DAY, amountCents: '25000' },
        { number: 3, dueAt: NOW + 98 * DAY, amountCents: '25000' },
      ],
      volsAsOf: OWN_SETTINGS.volsAsOf,
      flat: false,
    });
    expect(book.calls.snapshot).toEqual([[BigInt(NOW), BigInt(NOW + 120)]]);
    expect(book.calls.live).toHaveLength(1);
    expect(book.calls.live[0]).toMatchObject({ principal: PRINCIPAL, downBps: 2500, now: BigInt(NOW), poolCheck: true });
    expect(book.calls.live[0].basket.id).toBe(1);
  });

  it('keeps the coupons in the quote and out of what the customer reads', async () => {
    const { d } = basketDeps();
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    expect(b.quote.coupons).toHaveLength(3);
    expect(JSON.stringify(b.summary)).not.toMatch(/coupon/i);
  });

  it('produces a signature that recovers to the quote signer under BasketBook version 2 only', async () => {
    const { d } = basketDeps();
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    const typed = { types: basketQuoteTypes, primaryType: 'Quote', message: asMessage(b.quote), signature: b.signature } as const;
    const domain = basketQuoteDomain(8453, BASKETBOOK);
    expect(await recoverTypedDataAddress({ ...typed, domain })).toBe(SIGNER);
    expect(await recoverTypedDataAddress({ ...typed, domain: { ...domain, version: '1' } })).not.toBe(SIGNER);
    expect(await recoverTypedDataAddress({ ...typed, domain: { ...domain, name: 'PlanBook' } })).not.toBe(SIGNER);
    expect(await recoverTypedDataAddress({ ...typed, domain: { ...domain, verifyingContract: getAddress(V1_BASKETBOOK) } })).not.toBe(SIGNER);
  });

  it('needs no menu: it prices from own-pricing.ts and never asks for one', async () => {
    const { d } = basketDeps();
    const loadMenu = vi.fn(async () => { throw new Error('the keeper is down'); });
    const b = granted(await makeBasketQuote(REQUEST, 'SG', { ...d, loadMenu } as BasketQuoteDeps));
    expect(b.quote.fee).toBe('49000000');
    expect(loadMenu).not.toHaveBeenCalled();
  });

  it('ignores periods and downBps in the request: the schedule and the 25% down payment are settings', async () => {
    const { d } = basketDeps();
    const b = granted(await makeBasketQuote({ ...REQUEST, periods: 6, downBps: 5000, fee: '0', coupons: [] }, 'SG', d));
    expect(b.quote.downBps).toBe(2500);
    expect(b.quote.due).toHaveLength(3);
    expect(b.quote.fee).toBe('49000000');
  });

  it('finds the basket by its tokens, whatever its number and the order of its stocks', async () => {
    const { d, book } = basketDeps();
    const five = bookBasket('big-tech-five', 3);
    book.snap = basketSnapshot({ baskets: [bookBasket('big-tech-five', 1, { enabled: false }), bookBasket('calm-four', 2), { ...five, legs: [...five.legs].reverse() }] });
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    expect(b.quote.basket).toBe(3);
    expect(b.summary.basket.id).toBe(3);
    expect(b.summary.basket.stocks.map((s: { symbol: string }) => s.symbol)).toEqual(['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META']);
    const calm = granted(await makeBasketQuote({ ...REQUEST, basket: 'calm-four' }, 'SG', d));
    expect(calm.quote.basket).toBe(2);
    expect(calm.quote.fee).toBe('33000000');
    expect(calm.summary.basket.name).toBe('Calm Four');
  });

  // own-pricing.ts rounds the down payment up from the position; BasketBook.quoteDown rounds it up from the principal.
  // They agree when the position's cents divide by 4. Otherwise the contract takes up to a cent less than is shown.
  it.each([
    ['333.32', '249990000', '8333', '83330000'],
    ['333.33', '249990000', '8334', '83330000'],
    ['333.34', '250000000', '8334', '83333334'],
    ['333.35', '250010000', '8334', '83336667'],
  ])('maxPay is the down payment BasketBook takes plus the fee, never more than is shown: $%s', async (amountUsd, principal, downCents, down) => {
    const { d } = basketDeps();
    const b = granted(await makeBasketQuote({ ...REQUEST, amountUsd }, 'SG', d));
    expect(b.quote.principal).toBe(principal);
    expect(b.summary.downCents).toBe(downCents);
    expect(b.maxPay).toBe(String(BigInt(down) + BigInt(b.quote.fee)));
    const shown = BigInt(b.summary.payTodayCents) * CENT;
    expect(BigInt(b.maxPay)).toBeLessThanOrEqual(shown);
    expect(shown - BigInt(b.maxPay)).toBeLessThanOrEqual(CENT);
    expect(b.summary.instalments.reduce((a: bigint, i: { amountCents: string }) => a + BigInt(i.amountCents), 0n) * CENT).toBe(BigInt(principal));
  });

  it('writes OWN_DAY_SECONDS and OWN_GRACE_SECONDS into the quote', async () => {
    // Built by hand: loadConfig refuses a short day on Base mainnet, and own-pricing.ts lists tokens for Base only.
    const { d, book } = basketDeps({ ...config(), ownDaySeconds: 60, ownGrace: 300 });
    book.snap = basketSnapshot({ terms: { ...TERMS, minGap: 60, maxGap: 3600, maxGrace: 600 } });
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    expect(b.quote.due).toEqual([2100, 4200, 5880]);
    expect(b.quote.grace).toBe(300);
    expect(b.summary.instalments.map((i: { dueAt: number }) => i.dueAt)).toEqual([NOW + 2100, NOW + 4200, NOW + 5880]);
  });

  it('passes at the edge of every limit', async () => {
    const { d, book } = basketDeps();
    // The fee is 4.9% of the position and the coupons 5.358%: caps of 4.90% and 5.36% are the lowest that take them.
    book.snap = basketSnapshot({
      terms: { minPeriods: 3, maxPeriods: 3, minGap: 28 * DAY, maxGap: 35 * DAY, minGrace: 0, maxGrace: 0, maxFeeBps: 490, maxCouponBps: 536 },
      maxDownBps: 2500,
    });
    book.liveOver = { capacityLeft: PRINCIPAL, funderAllowance: PRINCIPAL, funderBalance: PRINCIPAL, treasuryAllowance: COUPONS, treasuryBalance: COUPONS, poolDiscountBps: 100 };
    expect(granted(await makeBasketQuote(REQUEST, 'SG', d)).maxPay).toBe('299000000');
  });

  it('one wallet as funder and treasury needs the principal and the coupons together', async () => {
    const { d, book, logs } = basketDeps();
    const both = PRINCIPAL + COUPONS;
    book.snap = basketSnapshot({ treasury: FUNDER.toLowerCase() as Address });
    // The treasury's own figures are the funder's here; enough for each part alone is not enough.
    book.liveOver = { funderAllowance: both, funderBalance: both, treasuryAllowance: both, treasuryBalance: both };
    expect(granted(await makeBasketQuote(REQUEST, 'SG', d)).quote.principal).toBe('750000000');
    for (const short of [{ funderAllowance: both - 1n }, { funderBalance: both - 1n }, { funderAllowance: PRINCIPAL }, { funderBalance: PRINCIPAL }]) {
      book.liveOver = { funderAllowance: both, funderBalance: both, treasuryAllowance: both, treasuryBalance: both, ...short };
      expect(refused(await makeBasketQuote(REQUEST, 'SG', d)).error).toBe('quotes_unavailable');
      expect(logs.at(-1)).toMatchObject(['funding_short', { oneWallet: true, principal: '750000000', coupons: '53580000' }]);
    }
  });
});

/**
 * A basket quote built and signed by makeBasketQuote, the function POST /api/quote calls, with a test-only key.
 * Foundry checks it in test/OwnQuoteSignature.t.sol: BasketBook.hashQuote must equal the digest and the signature
 * must recover to the signer. chainId, basketBook, quote, signature and maxPay are the answer as the service sends
 * it, which is everything openPlan takes. Regenerate with UPDATE_FIXTURE=1 npm test.
 */
describe('Foundry fixture (test/fixtures/basket-quote.json)', () => {
  const fixturePath = new URL('test/fixtures/basket-quote.json', root);

  it('is reproduced exactly by the quote service', async () => {
    // A nonce that needs all 256 bits and a grace that is not zero: no field of the quote is zero or equals another.
    const { d } = basketDeps(config({ OWN_GRACE_SECONDS: '259200' }));
    d.randomNonce = () => 2n ** 255n + 12345n;
    const b = granted(await makeBasketQuote(REQUEST, 'SG', d));
    expect(b.quote.due.length).toBeGreaterThanOrEqual(3);
    const fixture = {
      note: 'The answer of makeBasketQuote (POST /api/quote with a basket) for $1,000 of Big-Tech Five, signed with a test-only key. '
        + 'Generated by web/api-tests/basket.test.ts. Checked by test/OwnQuoteSignature.t.sol.',
      chainId: b.chainId,
      basketBook: b.basketBook,
      signer: SIGNER,
      quoteTypehash: basketQuoteTypehash,
      quote: b.quote,
      signature: b.signature,
      maxPay: b.maxPay,
      digest: hashTypedData({ domain: basketQuoteDomain(b.chainId, b.basketBook), types: basketQuoteTypes, primaryType: 'Quote', message: asMessage(b.quote) }),
    };
    if (process.env.UPDATE_FIXTURE === '1') {
      mkdirSync(new URL('test/fixtures/', root), { recursive: true });
      writeFileSync(fixturePath, JSON.stringify(fixture, null, 2) + '\n');
    }
    expect(JSON.parse(readFileSync(fixturePath, 'utf8'))).toEqual(fixture);
  });
});

describe('basket quote refusals', () => {
  type X = ReturnType<typeof basketDeps>;
  const snap = basketSnapshot;
  const terms = (over: Partial<BasketSnapshot['terms']>) => snap({ terms: { ...TERMS, ...over } });
  const five = (over: Partial<BookBasket>) => snap({ baskets: [bookBasket('big-tech-five', 1, over)] });
  // [code, set-up, body, country, the log line that says why]
  const cases: [string, (x: X) => void, unknown?, string?, [string, Record<string, unknown>]?][] = [
    ['bad_request', () => {}, { ...REQUEST, buyer: 'nope' }],
    ['bad_request', () => {}, { ...REQUEST, basket: 1 }], // version 1 sent the basket's number
    ['bad_request', () => {}, { ...REQUEST, basket: 'Big Tech Five' }],
    ['bad_request', () => {}, { ...REQUEST, basket: '' }],
    ['bad_request', () => {}, { ...REQUEST, basket: null }],
    ['bad_request', () => {}, { ...REQUEST, amountUsd: '10.123' }],
    ['bad_request', () => {}, { ...REQUEST, amountUsd: 1000 }],
    ['bad_request', () => {}, { ...REQUEST, invite: 7 }],
    ['amount_out_of_range', () => {}, { ...REQUEST, amountUsd: '49.99' }],
    ['amount_out_of_range', () => {}, { ...REQUEST, amountUsd: '1000.01' }],
    ['country_unknown', () => {}, REQUEST, ''],
    ['country_blocked', () => {}, REQUEST, 'US'],
    ['not_offered', () => {}, { ...REQUEST, basket: 'no-such-basket' }],
    ['not_verified', ({ verifier }) => { verifier.result = { ok: false, reason: 'no_verified_account' }; }],
    ['country_not_verified', ({ verifier }) => { verifier.result = { ok: false, reason: 'no_verified_country' }; }],
    ['country_blocked', ({ verifier }) => { verifier.result = { ok: true, country: 'US' }; }],
    ['verification_unavailable', ({ verifier }) => { verifier.error = new Error('rpc down'); }],
    ['invite_required', ({ invites }) => { invites.result = 'invite_required'; }],
    ['invite_unknown', ({ invites }) => { invites.result = 'invite_unknown'; }],
    ['invite_taken', ({ invites }) => { invites.result = 'invite_taken'; }],
    ['invite_unavailable', ({ invites }) => { invites.error = new Error('redis down'); }],
    // Priced but not open yet: no address, a contract that is not version 2, or no basket with these stocks.
    ['not_open_yet', ({ d }) => { d.book = null; }],
    ['not_open_yet', ({ book }) => { book.snap = null; }, undefined, undefined, ['not_version_2', { basketBook: BASKETBOOK, quoteTypehash: null }]],
    ['not_open_yet', ({ book }) => { book.snap = snap({ quoteTypehash: V1_TYPEHASH }); }, undefined, undefined, ['not_version_2', { quoteTypehash: V1_TYPEHASH }]],
    ['not_open_yet', ({ book }) => { book.snap = snap({ baskets: [] }); }],
    ['not_open_yet', ({ book }) => { book.snap = five({ enabled: false }); }],
    ['not_open_yet', ({ book }) => { book.snap = five({ legs: bookBasket('big-tech-five', 1).legs.slice(0, 4) }); }],
    ['not_open_yet', ({ book }) => { book.snap = five({ legs: [...bookBasket('big-tech-five', 1).legs, bookBasket('nvda-barbell', 9).legs[0]] }); }],
    ['not_open_yet', () => {}, { ...REQUEST, basket: 'calm-four' }],
    ['not_open_yet', () => {}, { ...REQUEST, basket: 'nvda-barbell' }],
    // Not open yet is said before anything about the market: a closed market would send the buyer away until Monday.
    ['not_open_yet', ({ book }) => { book.snap = snap({ closedNow: true, paused: true }); }, { ...REQUEST, basket: 'calm-four' }],
    ['quotes_unavailable', ({ book }) => { book.snapshotError = new Error('rpc down'); }, undefined, undefined, ['chain_error', { step: 'snapshot' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = snap({ quoteSigner: '0x4444444444444444444444444444444444444444' }); }, undefined, undefined, ['signer_mismatch', {}]],
    ['paused', ({ book }) => { book.snap = snap({ paused: true }); }],
    ['market_closed', ({ book }) => { book.snap = snap({ closedNow: true }); }],
    ['market_closed', ({ book }) => { book.snap = snap({ closedAtExpiry: true }); }],
    ['quotes_unavailable', ({ book }) => { book.liveError = new Error('rpc down'); }, undefined, undefined, ['chain_error', { step: 'live' }]],
    ['corporate_action', ({ book }) => { book.liveOver = { registryPaused: true }; }],
    // The terms envelope, as BasketBook._checkTerms reads it. Each of these would revert with BadTerms.
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ maxPeriods: 2 }); }, undefined, undefined, ['own_outside_envelope', { check: 'periods' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ minPeriods: 4 }); }, undefined, undefined, ['own_outside_envelope', { check: 'periods' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ minGap: 28 * DAY + 1 }); }, undefined, undefined, ['own_outside_envelope', { check: 'gap' }]], // day 70 to day 98
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ maxGap: 35 * DAY - 1 }); }, undefined, undefined, ['own_outside_envelope', { check: 'gap' }]], // the start to day 35
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ minGrace: 1 }); }, undefined, undefined, ['own_outside_envelope', { check: 'grace' }]],
    ['quotes_unavailable', ({ d }) => { d.config = { ...d.config, ownGrace: 7 * DAY + 1 }; }, undefined, undefined, ['own_outside_envelope', { check: 'grace' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ maxFeeBps: 489 }); }, undefined, undefined, ['own_outside_envelope', { check: 'fee' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = terms({ maxCouponBps: 535 }); }, undefined, undefined, ['own_outside_envelope', { check: 'coupon' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = five({ minDownBps: 2501 }); }, undefined, undefined, ['own_outside_envelope', { check: 'down' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = snap({ maxDownBps: 2499 }); }, undefined, undefined, ['own_outside_envelope', { check: 'down' }]],
    ['quotes_unavailable', ({ book }) => { book.snap = snap({ usdcDecimals: 18 }); }, undefined, undefined, ['own_outside_envelope', { check: 'cent' }]],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { down: 250_000_001n }; }, undefined, undefined, ['down_above_shown', { onChain: '250000001', shownCents: '25000' }]],
    ['amount_out_of_range', ({ book }) => { book.snap = five({ maxPrincipal: PRINCIPAL - 1n }); }],
    ['price_unavailable', ({ book }) => { book.liveOver = { feedsLive: false }; }],
    ['price_unavailable', ({ book }) => { book.liveOver = { poolDiscountBps: 101 }; }, undefined, undefined, ['pool_below_feed', { discountBps: 101 }]],
    ['price_above_band', ({ book }) => { book.liveOver = { poolPremiumBps: 101 }; }, undefined, undefined, ['pool_above_band', { premiumBps: 101, bandBps: 100, closed: false }]],
    ['stock_full', ({ book }) => { book.liveOver = { capacityLeft: PRINCIPAL - 1n }; }],
    // openPlan pulls the principal from the funder and the coupons from the treasury.
    ['quotes_unavailable', ({ book }) => { book.liveOver = { funderAllowance: PRINCIPAL - 1n }; }, undefined, undefined, ['funding_short', { oneWallet: false }]],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { funderBalance: PRINCIPAL - 1n }; }, undefined, undefined, ['funding_short', { oneWallet: false }]],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { treasuryAllowance: COUPONS - 1n }; }, undefined, undefined, ['funding_short', { coupons: '53580000' }]],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { treasuryBalance: COUPONS - 1n }; }, undefined, undefined, ['funding_short', { coupons: '53580000' }]],
  ];
  it.each(cases.map((c, i) => [i, ...c] as const))('#%i %s', async (_i, code, setup, body, country, why) => {
    const x = basketDeps();
    const sign = vi.spyOn(x.d.book!.signer, 'sign');
    setup(x);
    const r = refused(await makeBasketQuote(body ?? REQUEST, country ?? 'SG', x.d));
    expect(r.error).toBe(code);
    expect(r.message.length).toBeGreaterThan(10);
    expect(r.message).not.toMatch(/\b(loan|note|leverage|option|collateral|lend|coupon)/i);
    expect(sign).not.toHaveBeenCalled();
    if (why) expect(x.logs.at(-1)).toMatchObject(why);
  });

  it('answers not_open_yet with 409 and plain words', async () => {
    const x = basketDeps();
    const r = refused(await makeBasketQuote({ ...REQUEST, basket: 'calm-four' }, 'SG', x.d));
    expect(r).toEqual({ ok: false, status: 409, error: 'not_open_yet', message: 'This basket is priced but not open yet.' });
  });

  it('keeps the order: the invite is bound only after verification passes, and nothing is read on chain before both', async () => {
    const x = basketDeps();
    x.verifier.result = { ok: false, reason: 'no_verified_account' };
    refused(await makeBasketQuote(REQUEST, 'SG', x.d));
    expect(x.invites.calls).toHaveLength(0);
    expect(x.book.calls.snapshot).toHaveLength(0);
    x.verifier.result = { ok: true, country: 'SG' };
    x.invites.result = 'invite_required';
    refused(await makeBasketQuote(REQUEST, 'SG', x.d));
    expect(x.invites.calls).toHaveLength(1);
    expect(x.book.calls.snapshot).toHaveLength(0);
  });

  it('keeps the order on chain: signer, paused, market, corporate action, envelope, amount, price, pools, room, funding', async () => {
    const x = basketDeps();
    const all = { paused: true, closedNow: true, quoteSigner: TREASURY, terms: { ...TERMS, maxFeeBps: 1 }, baskets: [bookBasket('big-tech-five', 1, { maxPrincipal: 1n })] };
    x.book.liveOver = { registryPaused: true, feedsLive: false, poolDiscountBps: 500, poolPremiumBps: 500, capacityLeft: 0n, funderBalance: 0n };
    const seen: string[] = [];
    const next = async (fixed: Partial<BasketSnapshot>, live: Partial<BasketLive> = {}) => {
      Object.assign(all, fixed);
      Object.assign(x.book.liveOver, live);
      x.book.snap = snap(all);
      const r = await makeBasketQuote(REQUEST, 'SG', x.d);
      seen.push(r.ok ? 'signed' : r.error);
    };
    await next({});
    await next({ quoteSigner: SIGNER });
    await next({ paused: false });
    await next({ closedNow: false });
    await next({}, { registryPaused: false });
    await next({ terms: TERMS });
    await next({ baskets: [bookBasket('big-tech-five', 1)] });
    await next({}, { feedsLive: true });
    await next({}, { poolDiscountBps: 0 });
    await next({}, { poolPremiumBps: 0 });
    await next({}, { capacityLeft: PRINCIPAL });
    await next({}, { funderBalance: PRINCIPAL });
    expect(seen).toEqual([
      'quotes_unavailable', 'paused', 'market_closed', 'corporate_action', 'quotes_unavailable', 'amount_out_of_range',
      'price_unavailable', 'price_unavailable', 'price_above_band', 'stock_full', 'quotes_unavailable', 'signed',
    ]);
  });

  it('says basket, not stock, where the stock path names the stock', async () => {
    const x = basketDeps();
    x.book.liveOver = { capacityLeft: 0n };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d)).message).toMatch(/basket/);
    x.book.liveOver = { registryPaused: true };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d)).message).toMatch(/basket/);
    x.book.liveOver = { feedsLive: false };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d)).message).toMatch(/basket/);
    expect(refused(await makeBasketQuote({ ...REQUEST, basket: 'no-such-basket' }, 'SG', x.d)).message).toMatch(/basket/);
  });

  it('turns the pool check off with the setting, as for stocks', async () => {
    const x = basketDeps({ ...config(), maxPoolDiscountBps: 0 });
    x.book.liveOver = { poolDiscountBps: 5000, poolPremiumBps: 5000 };
    granted(await makeBasketQuote(REQUEST, 'SG', x.d));
    expect(x.book.calls.live[0].poolCheck).toBe(false);
  });
});

describe('basket quotes while the US market is closed', () => {
  const WEEKEND = 432_000; // BasketBook version 3's CLOSED_FEED_AGE: five days
  const closed = { closedNow: true, closedAtExpiry: true };

  it.each([
    ['now', { closedNow: true }],
    ['at the quote\'s expiry', { closedAtExpiry: true }],
  ])('version 2 (no CLOSED_FEED_AGE) still refuses market_closed when closed %s', async (_n, over) => {
    const x = basketDeps();
    x.book.snap = basketSnapshot({ ...over, closedFeedAge: null });
    const r = refused(await makeBasketQuote(REQUEST, 'SG', x.d));
    expect(r).toMatchObject({ status: 409, error: 'market_closed', message: 'New plans start while the US market is open, Monday to Friday.' });
    expect(x.book.calls.live).toHaveLength(0);
  });

  it.each([
    ['closed now and at expiry', closed],
    ['closed now, open at expiry', { closedNow: true }],
    ['open now, closed at expiry', { closedAtExpiry: true }],
  ])('version 3 signs while the market is %s', async (_n, over) => {
    const x = basketDeps();
    x.book.snap = basketSnapshot({ ...over, closedFeedAge: WEEKEND });
    expect(granted(await makeBasketQuote(REQUEST, 'SG', x.d)).quote.principal).toBe('750000000');
  });

  it('refuses a stock trading above the basket\'s band, in plain words with the band\'s percentage', async () => {
    const x = basketDeps();
    x.book.snap = basketSnapshot({ ...closed, closedFeedAge: WEEKEND });
    x.book.liveOver = { poolPremiumBps: 101 };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d))).toEqual({
      ok: false, status: 503, error: 'price_above_band',
      message: 'A stock in this basket trades more than 1% above its last official price, so a plan cannot start right now. '
        + 'The official price does not move until the US market reopens. Try again later.',
    });
    expect(x.logs.at(-1)).toEqual(['pool_above_band', { basket: 'big-tech-five', premiumBps: 101, bandBps: 100, closed: true }]);
    // While the market is open: shorter, without the reopening sentence. The percentage is the basket's band.
    x.book.snap = basketSnapshot({ baskets: [bookBasket('big-tech-five', 1, { bandBps: 150 })] });
    x.book.liveOver = { poolPremiumBps: 151 };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d)).message).toBe(
      'A stock in this basket trades more than 1.5% above its official price, so a plan cannot start right now. Try again in a few minutes.',
    );
  });

  it('signs with a stock trading above its official price but inside the band', async () => {
    const x = basketDeps();
    x.book.snap = basketSnapshot({ ...closed, closedFeedAge: WEEKEND });
    x.book.liveOver = { poolPremiumBps: 100 };
    granted(await makeBasketQuote(REQUEST, 'SG', x.d));
  });

  it('keeps the pool-below-feed refusal at all hours, with its own words while the market is closed', async () => {
    const x = basketDeps();
    x.book.liveOver = { poolDiscountBps: 101 };
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d))).toEqual({
      ok: false, status: 503, error: 'price_unavailable', message: 'The prices for this basket are not live right now. Try again in a few minutes.',
    });
    x.book.snap = basketSnapshot({ ...closed, closedFeedAge: WEEKEND });
    expect(refused(await makeBasketQuote(REQUEST, 'SG', x.d))).toEqual({
      ok: false, status: 503, error: 'price_unavailable',
      message: 'A stock in this basket trades more than 1% below its last official price, so a plan cannot start right now. '
        + 'Plans start again when the prices are closer or when the US market reopens.',
    });
    expect(x.logs.at(-1)).toMatchObject(['pool_below_feed', { discountBps: 101 }]);
  });
});

/** basketBookReader against a stand-in for the chain: which reads it makes, and what it makes of the answers. */
describe('the BasketBook reader', () => {
  type Call = { address: Address; functionName: string; args?: readonly unknown[] };
  const reverted = () => { throw new Error('execution reverted'); };
  function chain(answer: (c: Call) => unknown) {
    const asked: Call[] = [];
    const client = {
      multicall: async ({ contracts, allowFailure }: { contracts: readonly Call[]; allowFailure: boolean }) =>
        contracts.map((c) => {
          asked.push(c);
          try {
            const result = answer(c);
            return allowFailure ? { status: 'success', result } : result;
          } catch (error) {
            if (!allowFailure) throw error;
            return { status: 'failure', error };
          }
        }),
    } as unknown as PublicClient;
    return { reader: basketBookReader(client, BASKETBOOK), asked };
  }
  const legs = ownTokens('big-tech-five', 8453)!.map((stock, i) => ({ stock: getAddress(stock), weightBps: 2000, stockDecimals: 18, feedDecimals: 8, feed: feedOf(i), market: MARKET }));
  const onChainBasket = { enabled: true, minDownBps: 2500, bandBps: 100, maxFeedAge: 90_000, maxPrincipal: 750_000_000n, maxOpen: 10_000_000_000n, name: 'Big-Tech Five', legs };
  const fresh = [1n, 25_000_000_000n, 0n, BigInt(NOW - 60), 1n] as const;
  /** BasketBook version 2 with two baskets, a funder and a treasury, and live feeds. */
  const v2 = (over: Record<string, (c: Call) => unknown> = {}) => (c: Call): unknown => {
    if (over[c.functionName]) return over[c.functionName](c);
    switch (c.functionName) {
      case 'QUOTE_TYPEHASH': return basketQuoteTypehash;
      case 'quoteSigner': return SIGNER;
      case 'funder': return FUNDER;
      case 'treasury': return TREASURY;
      case 'usdc': return USDC;
      case 'usdcDecimals': return 6;
      case 'cent': return CENT;
      case 'MAX_DOWN_BPS': return 9000n;
      case 'paused': return false;
      case 'sequencerFeed': return SEQUENCER;
      case 'marketClosed': return c.args![0] === BigInt(NOW + 120);
      case 'terms': return TERMS;
      case 'basketCount': return 2;
      case 'getBasket': return { ...onChainBasket, enabled: c.args![0] === 2 };
      case 'registryPaused': return false;
      case 'capacityLeft': return 9_000_000_000n;
      case 'quoteDown': return quoteDown(c.args![0] as bigint, c.args![1] as bigint);
      case 'allowance': return c.args![0] === FUNDER ? 5_000n : 7_000n;
      case 'balanceOf': return c.args![0] === FUNDER ? 6_000n : 8_000n;
      case 'latestRoundData': return fresh;
      default: throw new Error(`unexpected read ${c.functionName}`);
    }
  };

  it('reads the type hash, the book and every basket', async () => {
    const { reader, asked } = chain(v2());
    const s = (await reader.snapshot(BigInt(NOW), BigInt(NOW + 120)))!;
    expect(s).toMatchObject({
      quoteTypehash: basketQuoteTypehash, quoteSigner: SIGNER, funder: FUNDER, treasury: TREASURY, usdc: USDC, usdcDecimals: 6, cent: CENT,
      maxDownBps: 9000, paused: false, sequencerFeed: SEQUENCER, closedNow: false, closedAtExpiry: true, terms: TERMS,
    });
    expect(s.baskets.map((b) => [b.id, b.enabled, b.legs.length])).toEqual([[1, false, 5], [2, true, 5]]);
    expect(s.baskets[1]).toMatchObject({ minDownBps: 2500, bandBps: 100, maxFeedAge: 90_000, maxPrincipal: 750_000_000n });
    expect(s.closedFeedAge).toBeNull(); // version 2: CLOSED_FEED_AGE() reverts
    expect(s.baskets[1].legs[0]).toEqual({ stock: legs[0].stock, feed: legs[0].feed, market: MARKET, stockDecimals: 18, feedDecimals: 8 });
    expect(asked.every((c) => c.address === BASKETBOOK)).toBe(true);
    expect(asked.filter((c) => c.functionName === 'getBasket').map((c) => c.args)).toEqual([[1], [2]]);
  });

  it('reads CLOSED_FEED_AGE from version 3', async () => {
    const s = (await chain(v2({ CLOSED_FEED_AGE: () => 432_000n })).reader.snapshot(BigInt(NOW), BigInt(NOW + 120)))!;
    expect(s.closedFeedAge).toBe(432_000);
    expect(s.quoteTypehash).toBe(basketQuoteTypehash);
  });

  it('answers null for a contract that is not version 2, even when its other reads fail', async () => {
    // Version 1 answers QUOTE_TYPEHASH() with another hash and has no treasury().
    expect(await chain(v2({ QUOTE_TYPEHASH: () => V1_TYPEHASH, treasury: reverted })).reader.snapshot(1n, 2n)).toBeNull();
    // No contract at the address: every read fails.
    expect(await chain(reverted).reader.snapshot(1n, 2n)).toBeNull();
  });

  it('throws when a version-2 book cannot be read in full', async () => {
    await expect(chain(v2({ terms: reverted })).reader.snapshot(1n, 2n)).rejects.toThrow('execution reverted');
    await expect(chain(v2({ getBasket: reverted })).reader.snapshot(1n, 2n)).rejects.toThrow('execution reverted');
  });

  it('reads an empty book without asking for a basket', async () => {
    const { reader, asked } = chain(v2({ basketCount: () => 0 }));
    expect((await reader.snapshot(1n, 2n))!.baskets).toEqual([]);
    expect(asked.some((c) => c.functionName === 'getBasket')).toBe(false);
  });

  const basket = bookBasket('big-tech-five', 2, { maxFeedAge: 90_000 });
  const live = (answer: (c: Call) => unknown, poolCheck = false, snap = basketSnapshot()) => {
    const c = chain(answer);
    return { ...c, figures: c.reader.live({ snap, basket, principal: PRINCIPAL, downBps: 2500, now: BigInt(NOW), poolCheck }) };
  };

  it('reads the pause flag, the room, the down payment, both wallets and every feed', async () => {
    const { figures, asked } = live(v2());
    expect(await figures).toEqual({
      registryPaused: false, capacityLeft: 9_000_000_000n, down: 250_000_000n,
      funderAllowance: 5_000n, funderBalance: 6_000n, treasuryAllowance: 7_000n, treasuryBalance: 8_000n,
      feedsLive: true, poolDiscountBps: 0, poolPremiumBps: 0,
    });
    expect(asked.filter((c) => c.functionName === 'allowance').map((c) => [c.address, c.args])).toEqual([[USDC, [FUNDER, BASKETBOOK]], [USDC, [TREASURY, BASKETBOOK]]]);
    expect(asked.filter((c) => c.functionName === 'latestRoundData').map((c) => c.address)).toEqual(basket.legs.map((l) => l.feed));
    expect(asked.find((c) => c.functionName === 'registryPaused')!.args).toEqual([2]);
    expect(asked.find((c) => c.functionName === 'capacityLeft')!.args).toEqual([2]);
  });

  it.each([
    ['older than the basket allows', [1n, 25_000_000_000n, 0n, BigInt(NOW - 90_001), 1n]],
    ['zero', [1n, 0n, 0n, BigInt(NOW), 1n]],
    ['negative', [1n, -1n, 0n, BigInt(NOW), 1n]],
    ['from the future', [1n, 25_000_000_000n, 0n, BigInt(NOW + 61), 1n]],
  ])('says the feeds are not live when one price is %s', async (_n, round) => {
    const bad = basket.legs[3].feed;
    expect((await live(v2({ latestRoundData: (c) => (c.address === bad ? round : fresh) })).figures).feedsLive).toBe(false);
  });

  it('says the feeds are not live when one cannot be read, and takes a price exactly as old as the basket allows', async () => {
    const bad = basket.legs[0].feed;
    expect((await live(v2({ latestRoundData: (c) => (c.address === bad ? reverted() : fresh) })).figures).feedsLive).toBe(false);
    expect((await live(v2({ latestRoundData: () => [1n, 1n, 0n, BigInt(NOW - 90_000), 1n] })).figures).feedsLive).toBe(true);
  });

  // Version 3 takes a price up to CLOSED_FEED_AGE old while the market is closed, now and at the quote's expiry.
  it.each([
    ['version 3, closed now and at expiry: a 60-hour-old price', { closedNow: true, closedAtExpiry: true, closedFeedAge: 432_000 }, 60 * 3600, true],
    ['version 3, closed now and at expiry: a 6-day-old price', { closedNow: true, closedAtExpiry: true, closedFeedAge: 432_000 }, 6 * DAY, false],
    ['version 3, closed now but open at expiry: a 60-hour-old price', { closedNow: true, closedAtExpiry: false, closedFeedAge: 432_000 }, 60 * 3600, false],
    ['version 3, open: a 60-hour-old price', { closedFeedAge: 432_000 }, 60 * 3600, false],
    ['version 2, closed: a 60-hour-old price', { closedNow: true, closedAtExpiry: true, closedFeedAge: null }, 60 * 3600, false],
  ])('feed age limit, %s', async (_n, over, age, expected) => {
    const answer = v2({ latestRoundData: () => [1n, 25_000_000_000n, 0n, BigInt(NOW - age), 1n] });
    expect((await live(answer, false, basketSnapshot(over as Partial<BasketSnapshot>)).figures).feedsLive).toBe(expected);
  });

  // BasketBook._checkLive: the sequencer must be up, and for an hour. A book without the feed skips it (above).
  it.each([
    ['up for an hour', [1n, 0n, BigInt(NOW - 3600), BigInt(NOW - 3600), 1n], true],
    ['down', [1n, 1n, BigInt(NOW - 7200), BigInt(NOW - 7200), 1n], false],
    ['back for less than an hour', [1n, 0n, BigInt(NOW - 3599), BigInt(NOW - 3599), 1n], false],
    ['without a start time', [1n, 0n, 0n, 0n, 1n], false],
    ['unreadable', null, false],
  ])('reads the sequencer feed BasketBook checks: %s', async (_n, round, expected) => {
    const answer = v2({ latestRoundData: (c) => (c.address === SEQUENCER ? round ?? reverted() : fresh) });
    const { figures, asked } = live(answer, false, basketSnapshot({ sequencerFeed: SEQUENCER }));
    expect((await figures).feedsLive).toBe(expected);
    expect(asked.filter((c) => c.functionName === 'latestRoundData').map((c) => c.address)).toEqual([SEQUENCER, ...basket.legs.map((l) => l.feed)]);
  });

  it('throws when the book or the wallets cannot be read', async () => {
    await expect(live(v2({ capacityLeft: reverted })).figures).rejects.toThrow('execution reverted');
    await expect(live(v2({ balanceOf: reverted })).figures).rejects.toThrow('execution reverted');
  });

  it('skips the pool check while the feeds are not live or the basket is paused', async () => {
    const stale = live(v2({ latestRoundData: () => [1n, 0n, 0n, 0n, 1n] }), true);
    expect(await stale.figures).toMatchObject({ feedsLive: false, poolDiscountBps: 0 });
    const paused = live(v2({ registryPaused: () => true }), true);
    expect(await paused.figures).toMatchObject({ registryPaused: true, poolDiscountBps: 0 });
    for (const x of [stale, paused]) expect(x.asked.some((c) => c.functionName === 'routeOf' || c.functionName === 'slot0')).toBe(false);
  });

  it('checks every stock’s pool against its feed when asked, and reports the largest gap', async () => {
    // A pool at tick T trades one unit of stock for 1.0001^-T units of USDC. Every feed says $250.
    const tickFor = (usd: number) => Math.round(-Math.log(usd / 1e12) / Math.log(1.0001));
    const pool = (i: number): Address => getAddress(`0x${(0xb00100 + i).toString(16).padStart(40, '0')}`);
    const { figures, asked } = live(v2({
      routeOf: (c) => ({ pool: pool(basket.legs.findIndex((l) => l.stock === c.args![0])), tickSpacing: 10, usdcIsToken0: true }),
      slot0: (c) => [0n, tickFor(c.address === pool(2) ? 245 : 250), 0, 0, 0, true],
    }), true);
    const discount = (await figures).poolDiscountBps; // one pool is 2% under its feed
    expect(discount).toBeGreaterThanOrEqual(199);
    expect(discount).toBeLessThanOrEqual(201);
    expect((await figures).poolPremiumBps).toBe(0);
    expect(asked.filter((c) => c.functionName === 'routeOf').map((c) => [c.address, c.args])).toEqual(basket.legs.map((l) => [MARKET, [l.stock]]));
  });

  it('reports the largest pool-above-feed premium from the same reads', async () => {
    const tickFor = (usd: number) => Math.round(-Math.log(usd / 1e12) / Math.log(1.0001));
    const pool = (i: number): Address => getAddress(`0x${(0xb00100 + i).toString(16).padStart(40, '0')}`);
    const { figures, asked } = live(v2({
      routeOf: (c) => ({ pool: pool(basket.legs.findIndex((l) => l.stock === c.args![0])), tickSpacing: 10, usdcIsToken0: true }),
      slot0: (c) => [0n, tickFor(c.address === pool(1) ? 255 : c.address === pool(3) ? 245 : 250), 0, 0, 0, true],
    }), true);
    const f = await figures; // one pool 2% over its feed, another 2% under
    expect(f.poolPremiumBps).toBeGreaterThanOrEqual(199);
    expect(f.poolPremiumBps).toBeLessThanOrEqual(201);
    expect(f.poolDiscountBps).toBeGreaterThanOrEqual(199);
    expect(f.poolDiscountBps).toBeLessThanOrEqual(201);
    expect(asked.filter((c) => c.functionName === 'slot0')).toHaveLength(basket.legs.length);
  });
});

describe('basket settings', () => {
  it('reads BasketBook from OWN_BASKET_BOOK_ADDRESS and never from BASKET_BOOK_ADDRESS', () => {
    expect(config().basketBook).toBeNull();
    expect(config({ BASKET_BOOK_ADDRESS: V1_BASKETBOOK }).basketBook).toBeNull(); // the version-1 contract, still set in production
    expect(config({ OWN_BASKET_BOOK_ADDRESS: BASKETBOOK.toLowerCase() }).basketBook).toBe(BASKETBOOK);
    expect(config({ OWN_BASKET_BOOK_ADDRESS: BASKETBOOK, BASKET_BOOK_ADDRESS: V1_BASKETBOOK }).basketBook).toBe(BASKETBOOK);
    expect(config({ OWN_BASKET_BOOK_ADDRESS: '0x12' }).basketBook).toBeNull(); // malformed: baskets not open, stock quotes unaffected
    const { basketBook: _a, ...withIt } = config({ OWN_BASKET_BOOK_ADDRESS: BASKETBOOK });
    const { basketBook: _b, ...without } = config();
    expect(withIt).toEqual(without);
  });

  it('defaults to no grace and a day of 86,400 seconds', () => {
    expect(config()).toMatchObject({ ownGrace: 0, ownDaySeconds: 86400 });
    expect(config({ OWN_GRACE_SECONDS: '259200', OWN_DAY_SECONDS: '86400' })).toMatchObject({ ownGrace: 259200, ownDaySeconds: 86400 });
  });

  it('lets a test network shorten the day, and refuses that on Base mainnet', () => {
    const sepolia = { QUOTE_CHAIN_ID: '84532' };
    expect(config({ ...sepolia, OWN_DAY_SECONDS: '60', OWN_GRACE_SECONDS: '30' })).toMatchObject({ ownGrace: 30, ownDaySeconds: 60 });
    expect(() => config({ OWN_DAY_SECONDS: '60' })).toThrow(ConfigError);
    expect(() => config({ OWN_DAY_SECONDS: '86399' })).toThrow(ConfigError);
    for (const bad of ['0', '86401', '1.5', 'day']) expect(() => config({ ...sepolia, OWN_DAY_SECONDS: bad })).toThrow(ConfigError);
    for (const bad of ['-1', '31622401', 'none']) expect(() => config({ ...sepolia, OWN_GRACE_SECONDS: bad })).toThrow(ConfigError);
  });
});

describe('menu baskets (version 1 terms, still published and passed through)', () => {
  const BASKETS = [{
    id: 1,
    name: 'Big Tech 5',
    stocks: [{ symbol: 'NVDAc', address: NVDA }, { symbol: 'AAPLc', address: getAddress('0xb200000000000000000000000000000000000a01') }],
    terms: [{ periods: 3, downBps: 2500, ratePpb: 8_219_178, feeBps: 0 }, { periods: 6, downBps: 5000, ratePpb: 6_986_301, feeBps: 0 }],
  }];
  const raw = { version: 1, chainId: 8453, generatedAt: '2026-12-01T00:00:00Z', stocks: menu().stocks };

  it('parses a menu without baskets exactly as before', () => {
    const m = parseMenu(raw);
    expect(m).toEqual({ ...raw, stocks: menu().stocks });
    expect('baskets' in m).toBe(false);
  });

  it('parses baskets, checksums the addresses and keeps the stocks', () => {
    const m = parseMenu({ ...raw, baskets: [{ ...BASKETS[0], stocks: BASKETS[0].stocks.map((s) => ({ ...s, address: s.address.toLowerCase() })) }] });
    expect(m.baskets).toEqual(BASKETS);
    expect(findTerm(m, NVDA, 6)?.term.downBps).toBe(3500);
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

  it('GET /api/menu passes baskets through to the app', async () => {
    vi.stubEnv('MENU_URL', 'https://menu.example/menu.json');
    const published = { ...menu({ baskets: BASKETS }), generatedAt: new Date(Date.now() - 3600_000).toISOString() };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(published))));
    const body = await (await menuHandler.fetch(new Request('https://lium.cash/api/menu'))).json();
    expect(body.menu.baskets).toEqual(BASKETS);
    expect(body.menu.stocks[0].symbol).toBe('NVDAc');
  });
});

describe('POST /api/quote with a basket', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  const post = (body: string) =>
    new Request('https://lium.cash/api/quote', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-vercel-ip-country': 'SG' } });
  /** A test network with the Coinbase and invite checks off, so nothing is fetched before the chain is read. */
  const env = (over: Record<string, string> = {}) => {
    const all = { ...ENV, QUOTE_CHAIN_ID: '84532', REQUIRE_COINBASE_VERIFICATIONS: 'false', REQUIRE_INVITE: 'false', OWN_BASKET_BOOK_ADDRESS: '', BASKET_BOOK_ADDRESS: V1_BASKETBOOK, ...over };
    for (const [k, v] of Object.entries(all)) vi.stubEnv(k, v);
  };

  it('answers not_open_yet while OWN_BASKET_BOOK_ADDRESS is unset, and never reads the version-1 address', async () => {
    env();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await quoteHandler.fetch(post(JSON.stringify(REQUEST)));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'not_open_yet', message: 'This basket is priced but not open yet.' });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('checks the request before saying a basket is not open', async () => {
    env();
    vi.stubGlobal('fetch', vi.fn());
    const answer = async (body: unknown) => (await (await quoteHandler.fetch(post(JSON.stringify(body)))).json()).error;
    expect(await answer({ ...REQUEST, basket: 1, periods: 6, downBps: 2500 })).toBe('bad_request'); // the version-1 request
    expect(await answer({ ...REQUEST, amountUsd: '5' })).toBe('amount_out_of_range');
    expect(await answer({ ...REQUEST, basket: 'no-such-basket' })).toBe('not_offered');
  });

  it('refuses with quotes_unavailable when the shared settings are missing or a test day is set on Base mainnet', async () => {
    env({ QUOTE_SIGNER_KEY: '' });
    expect((await (await quoteHandler.fetch(post(JSON.stringify(REQUEST)))).json()).error).toBe('quotes_unavailable');
    env({ QUOTE_CHAIN_ID: '8453', REQUIRE_INVITE: 'true', OWN_DAY_SECONDS: '60' });
    expect((await (await quoteHandler.fetch(post(JSON.stringify(REQUEST)))).json()).error).toBe('quotes_unavailable');
  });

  it('answers 405 to GET, 400 to bad JSON and 413 to a large body', async () => {
    expect((await quoteHandler.fetch(new Request('https://lium.cash/api/quote'))).status).toBe(405);
    expect((await quoteHandler.fetch(post('{nope'))).status).toBe(400);
    expect((await quoteHandler.fetch(post('x'.repeat(3000)))).status).toBe(413);
  });
});
