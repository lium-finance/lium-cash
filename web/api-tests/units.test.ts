import { discountBps } from '../api/_lib/chain.js';
import { readFileSync } from 'node:fs';
import { encodeAbiParameters, keccak256, toBytes, zeroHash } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig } from '../api/_lib/config.js';
import { normaliseCode, upstashInvites } from '../api/_lib/invites.js';
import { findTerm, menuAge, parseMenu } from '../api/_lib/menu.js';
import { paymentSchedule } from '../api/_lib/schedule.js';
import { attestationValid, COINBASE_VERIFICATIONS, easVerifier } from '../api/_lib/verifications.js';
import { BUYER, ENV, instalmentFor, NVDA, RATE_12_APR } from './helpers.js';

describe('config', () => {
  it('loads mainnet defaults', () => {
    const { REQUIRE_INVITE: _on, ...defaults } = ENV;
    const c = loadConfig(defaults);
    expect(c.requireVerifications).toBe(true);
    expect(c.requireInvite).toBe(false); // no invite is needed to buy
    expect([...c.blockedCountries]).toEqual(['US', 'GB']);
    expect(c.quoteTtl).toBe(120);
    expect(c.menuMaxAge).toBe(48 * 3600);
    expect(c.minPositionCents).toBe(5000n);
    expect(c.maxPositionCents).toBe(100000n);
  });

  it.each([
    ['invites on with no invite store', { UPSTASH_REDIS_REST_URL: '' }],
    ['US unblocked on mainnet', { BLOCKED_COUNTRIES: 'GB' }],
    ['unknown chain', { QUOTE_CHAIN_ID: '1' }],
    ['missing signer', { QUOTE_SIGNER_KEY: '' }],
    ['short signer key', { QUOTE_SIGNER_KEY: '0x1234' }],
    ['missing PlanBook', { PLANBOOK_ADDRESS: '' }],
    ['http menu on mainnet', { MENU_URL: 'http://localhost:3000/menu.json' }],
    ['grace longer than period', { PLAN_PERIOD_SECONDS: '3600', PLAN_GRACE_SECONDS: '7200' }],
    ['min above max', { MIN_POSITION_USD: '2000' }],
  ])('refuses %s', (_name, over) => {
    expect(() => loadConfig({ ...ENV, ...over })).toThrow(ConfigError);
  });

  it('finds the invite store under the Vercel integration names (KV_REST_API_*) too', () => {
    const vercel = { ...ENV, UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '', KV_REST_API_URL: 'https://kv.example', KV_REST_API_TOKEN: 'kv-token' };
    expect(loadConfig(vercel).upstash).toEqual({ url: 'https://kv.example', token: 'kv-token' });
    // Upstash's own names win when both are set.
    expect(loadConfig({ ...vercel, UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: 'test-token' }).upstash).toEqual({ url: 'https://redis.example', token: 'test-token' });
    // A URL from one pair and no token anywhere is still no store.
    expect(() => loadConfig({ ...vercel, KV_REST_API_TOKEN: '' })).toThrow(ConfigError);
  });

  it('lets Base mainnet turn the Coinbase check off; the country block stays on', () => {
    const c = loadConfig({ ...ENV, REQUIRE_COINBASE_VERIFICATIONS: 'false' });
    expect(c.requireVerifications).toBe(false);
    expect([...c.blockedCountries]).toEqual(['US', 'GB']);
  });

  it('invites are a switch on Base mainnet: off needs no store, on needs one', () => {
    const off = loadConfig({ ...ENV, REQUIRE_INVITE: 'false', UPSTASH_REDIS_REST_URL: '' });
    expect(off.requireInvite).toBe(false);
    expect(off.upstash).toBeNull();
    expect(loadConfig({ ...ENV, REQUIRE_INVITE: 'true' }).requireInvite).toBe(true);
  });

  it('lets Base Sepolia turn the checks off', () => {
    const c = loadConfig({ ...ENV, QUOTE_CHAIN_ID: '84532', REQUIRE_COINBASE_VERIFICATIONS: 'false', REQUIRE_INVITE: 'false', UPSTASH_REDIS_REST_URL: '' });
    expect(c.requireVerifications).toBe(false);
    expect(c.upstash).toBeNull();
  });
});

describe('menu', () => {
  const example = JSON.parse(readFileSync(new URL('../../docs/lium-cash/menu.example.json', import.meta.url), 'utf8'));

  it('accepts the published example (docs/lium-cash/menu.example.json)', () => {
    const m = parseMenu(example);
    expect(m.stocks.length).toBe(10);
    expect(findTerm(m, NVDA, 6)?.term).toEqual({ periods: 6, downBps: 3500, ratePpb: RATE_12_APR, feeBps: 0 });
  });

  it.each([
    ['version', { ...example, version: 2 }],
    ['date', { ...example, generatedAt: 'yesterday' }],
    ['loose date', { ...example, generatedAt: 'December 1, 2026' }],
    ['local date', { ...example, generatedAt: '2026-12-01T00:00:00' }],
    ['empty', { ...example, stocks: [] }],
    ['duplicate stock', { ...example, stocks: [example.stocks[0], example.stocks[0]] }],
    ['duplicate term', { ...example, stocks: [{ ...example.stocks[0], terms: [example.stocks[0].terms[0], example.stocks[0].terms[0]] }] }],
    ['down too high', { ...example, stocks: [{ ...example.stocks[0], terms: [{ periods: 3, downBps: 9001, ratePpb: 1, feeBps: 0 }] }] }],
    ['fractional rate', { ...example, stocks: [{ ...example.stocks[0], terms: [{ periods: 3, downBps: 3000, ratePpb: 1.5, feeBps: 0 }] }] }],
  ])('rejects a bad menu: %s', (_n, raw) => {
    expect(() => parseMenu(raw)).toThrow();
  });

  it('accepts several down payments for one plan length and finds each; without one, the lowest', () => {
    const tiers = [
      { periods: 6, downBps: 4000, ratePpb: 5_013_699, feeBps: 0 },
      { periods: 6, downBps: 2500, ratePpb: 6_000_000, feeBps: 0 },
      { periods: 3, downBps: 5000, ratePpb: 5_013_699, feeBps: 0 },
    ];
    const m = parseMenu({ ...example, stocks: [{ symbol: 'NVDAc', address: NVDA, terms: tiers }] });
    expect(findTerm(m, NVDA, 6, 4000)?.term).toEqual(tiers[0]);
    expect(findTerm(m, NVDA, 6)?.term).toEqual(tiers[1]);
    expect(findTerm(m, NVDA, 3)?.term).toEqual(tiers[2]);
    expect(findTerm(m, NVDA, 6, 3000)).toBeNull();
    expect(findTerm(m, NVDA, 3, 2500)).toBeNull();
  });

  it('measures age from generatedAt', () => {
    const m = parseMenu({ ...example, generatedAt: '2026-12-01T00:00:00Z' });
    expect(menuAge(m, Date.parse('2026-12-01T01:00:00Z') / 1000)).toBe(3600);
  });
});

describe('payment schedule', () => {
  it('matches the docs: $112.11 × 5, last $112.07, interest $22.62', () => {
    const inst = instalmentFor(650_000_000n, BigInt(RATE_12_APR), 6n);
    expect(inst).toBe(112_110_000n);
    const s = paymentSchedule(650_000_000n, BigInt(RATE_12_APR), 6, inst);
    expect(s.payments.slice(0, 5)).toEqual(Array(5).fill(112_110_000n));
    expect(s.payments[5]).toBe(112_070_912n);
    expect(s.interest).toBe(22_620_912n);
  });

  it('repays exactly the principal plus interest for a range of plans', () => {
    for (const p of [1_000_000n, 162_825_000n, 650_000_000n, 999_999_999n]) {
      for (const n of [1, 3, 6]) {
        for (const r of [0, 5_000_000, RATE_12_APR, 20_000_000]) {
          const s = paymentSchedule(p, BigInt(r), n, instalmentFor(p, BigInt(r), BigInt(n)));
          expect(s.payments.reduce((a, b) => a + b, 0n)).toBe(p + s.interest);
          expect(s.payments.length).toBeLessThanOrEqual(n);
        }
      }
    }
  });
});

describe('Coinbase Verifications', () => {
  const c = COINBASE_VERIFICATIONS[8453];
  const att = (over: Record<string, unknown> = {}) => ({
    uid: keccak256(toBytes('uid')),
    schema: c.verifiedAccount,
    time: 1n,
    expirationTime: 0n,
    revocationTime: 0n,
    refUID: zeroHash,
    recipient: BUYER,
    attester: '0x357458739F90461b99789350868CD7CF330Dd7EE',
    revocable: true,
    data: encodeAbiParameters([{ type: 'bool' }], [true]),
    ...over,
  });

  it('rejects missing, wrong recipient, wrong schema, revoked and expired attestations', () => {
    const now = 1000n;
    expect(attestationValid(att() as any, BUYER, c.verifiedAccount, now)).toBe(true);
    expect(attestationValid(null, BUYER, c.verifiedAccount, now)).toBe(false);
    expect(attestationValid(att({ uid: zeroHash }) as any, BUYER, c.verifiedAccount, now)).toBe(false);
    expect(attestationValid(att({ recipient: NVDA }) as any, BUYER, c.verifiedAccount, now)).toBe(false);
    expect(attestationValid(att() as any, BUYER, c.verifiedCountry, now)).toBe(false);
    expect(attestationValid(att({ revocationTime: 5n }) as any, BUYER, c.verifiedAccount, now)).toBe(false);
    expect(attestationValid(att({ expirationTime: 1000n }) as any, BUYER, c.verifiedAccount, now)).toBe(false);
    expect(attestationValid(att({ expirationTime: 1001n }) as any, BUYER, c.verifiedAccount, now)).toBe(true);
  });

  function client(account: object | null, country: object | null) {
    return {
      readContract: vi.fn(async ({ functionName, args }: any) => {
        if (functionName === 'getAttestationUid') {
          const a = args[1] === c.verifiedAccount ? account : country;
          return a ? (a as any).uid : zeroHash;
        }
        const a = [account, country].find((x) => x && (x as any).uid === args[0]);
        return a;
      }),
    } as any;
  }
  const countryAtt = (code: string) => att({ uid: keccak256(toBytes('c')), schema: c.verifiedCountry, data: encodeAbiParameters([{ type: 'string' }], [code]) });

  it('returns the verified country', async () => {
    const v = easVerifier(client(att(), countryAtt('sg')), 8453, () => 1000);
    expect(await v.check(BUYER)).toEqual({ ok: true, country: 'SG' });
  });

  it('refuses without a Verified Account or a Verified Country', async () => {
    expect(await easVerifier(client(null, countryAtt('SG')), 8453, () => 1000).check(BUYER)).toEqual({ ok: false, reason: 'no_verified_account' });
    expect(await easVerifier(client(att(), null), 8453, () => 1000).check(BUYER)).toEqual({ ok: false, reason: 'no_verified_country' });
    const falseAccount = att({ data: encodeAbiParameters([{ type: 'bool' }], [false]) });
    expect(await easVerifier(client(falseAccount, countryAtt('SG')), 8453, () => 1000).check(BUYER)).toEqual({ ok: false, reason: 'no_verified_account' });
  });

  it('uses different contracts on Base Sepolia', () => {
    expect(COINBASE_VERIFICATIONS[84532].indexer).not.toBe(c.indexer);
    expect(COINBASE_VERIFICATIONS[84532].verifiedAccount).not.toBe(c.verifiedAccount);
  });
});

describe('invites', () => {
  it('normalises codes', () => {
    expect(normaliseCode(' lium-abcd ')).toBe('LIUM-ABCD');
    expect(normaliseCode('a b')).toBeNull();
    expect(normaliseCode('abc')).toBeNull();
  });

  it('sends one atomic EVAL to Upstash and maps the reply', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: any) => new Response(JSON.stringify({ result: 'admitted' })));
    const store = upstashInvites('https://redis.example', 'tok', fetchImpl as any);
    expect(await store.admit(BUYER, 'lium-abcd')).toBe('admitted');
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://redis.example');
    expect(init.headers.authorization).toBe('Bearer tok');
    const body = JSON.parse(init.body);
    expect(body[0]).toBe('EVAL');
    expect(body.slice(2)).toEqual(['2', 'invite:LIUM-ABCD', `admitted:${BUYER.toLowerCase()}`, BUYER.toLowerCase(), 'LIUM-ABCD']);
  });

  it('lets an admitted wallet through with a blank or malformed code', async () => {
    const reply = { result: 'admitted' };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(reply)));
    const store = upstashInvites('https://redis.example', 'tok', fetchImpl as any);
    for (const code of [undefined, '', '   ', 'x']) expect(await store.admit(BUYER, code)).toBe('admitted');
    // A blank or malformed code is sent as "no code", so the script only checks admission.
    expect(JSON.parse((fetchImpl.mock.calls[1] as any)[1].body).at(-1)).toBe('');
    expect(JSON.parse((fetchImpl.mock.calls[3] as any)[1].body).at(-1)).toBe('');
  });

  it('for a wallet not yet admitted: blank asks for a code, malformed is unknown', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ result: 'invite_required' })));
    const store = upstashInvites('https://redis.example', 'tok', fetchImpl as any);
    expect(await store.admit(BUYER, '')).toBe('invite_required');
    expect(await store.admit(BUYER, 'x')).toBe('invite_unknown');
  });

  it('throws on store errors', async () => {
    const store = upstashInvites('https://redis.example', 'tok', (async () => new Response('{"error":"WRONGPASS"}')) as any);
    await expect(store.admit(BUYER, 'LIUM-ABCD')).rejects.toThrow('WRONGPASS');
  });
});

describe('pool price against the feed', () => {
  // Read on Base, 11 Dec 2026: AAPLc pool tick -12272 (USDC is token0, 8 and 6 decimals), feed 341.473.
  const aapl = { tick: -12272, usdcIsToken0: true, stockDecimals: 8, usdcDecimals: 6, answer: 34_147_300_000n, feedDecimals: 8 };
  it('measures how far the pool sits below the feed', () => {
    expect(discountBps(aapl)).toBe(10);
    expect(discountBps({ ...aapl, tick: aapl.tick + 200 })).toBeGreaterThan(190); // a higher tick is a cheaper stock here
    expect(discountBps({ ...aapl, tick: aapl.tick - 200 })).toBe(0); // dearer than the feed: no discount
    expect(discountBps({ ...aapl, tick: -aapl.tick, usdcIsToken0: false })).toBe(10);
  });
});
