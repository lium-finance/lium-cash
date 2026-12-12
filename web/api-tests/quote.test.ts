import { recoverTypedDataAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { quoteTypes } from '../api/_lib/abi.js';
import { PriceUnavailable } from '../api/_lib/chain.js';
import { makeQuote, type Granted, type Refusal } from '../api/_lib/quote.js';
import { quoteDomain, quoteMessage } from '../api/_lib/signer.js';
import { BUYER, config, deps, menu, NOW, NVDA, PLANBOOK, RATE_12_APR, REQUEST, SIGNER, snapshot } from './helpers.js';

const granted = (r: Refusal | Granted) => {
  if (!r.ok) throw new Error(`refused: ${r.error}`);
  return r.body as Record<string, any>;
};
const refused = (r: Refusal | Granted) => {
  if (r.ok) throw new Error('expected a refusal');
  return r;
};

describe('a quote that passes every check', () => {
  it('signs the worked example: $1,000 NVIDIA, Pay in 6, 35% down', async () => {
    const { d } = deps();
    const b = granted(await makeQuote(REQUEST, 'SG', d));
    expect(b.quote).toMatchObject({
      buyer: BUYER,
      stock: NVDA,
      principal: '650000000',
      downBps: 3500,
      ratePpb: RATE_12_APR,
      feeBps: 0,
      periods: 6,
      period: 30 * 86400,
      grace: 3 * 86400,
      expiry: String(NOW + 120),
      nonce: '42',
    });
    expect(b.maxPay).toBe('350000000');
    expect(b.summary.down).toBe('350000000');
    expect(b.summary.position).toBe('1000000000');
    expect(b.summary.payments).toEqual(['112110000', '112110000', '112110000', '112110000', '112110000', '112070912']);
    expect(b.summary.interest).toBe('22620912'); // $22.62
    expect(b.summary.total).toBe('1022620912'); // $1,022.62
    expect(b.chainId).toBe(8453);
    expect(b.planBook).toBe(PLANBOOK);
  });

  it('produces a signature that recovers to the quote signer for PlanBook’s domain', async () => {
    const { d } = deps();
    const b = granted(await makeQuote(REQUEST, 'SG', d));
    const q = b.quote;
    const message = quoteMessage({ ...q, principal: BigInt(q.principal), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce) });
    const who = await recoverTypedDataAddress({ domain: quoteDomain(8453, PLANBOOK), types: quoteTypes, primaryType: 'Quote', message, signature: b.signature });
    expect(who).toBe(SIGNER);
  });

  it('takes terms from the menu, never from the request', async () => {
    const { d } = deps();
    const b = granted(await makeQuote({ ...REQUEST, ratePpb: 1, feeBps: 0, periods: 3 }, 'SG', d));
    expect(b.quote.downBps).toBe(4000);
    expect(b.quote.ratePpb).toBe(RATE_12_APR);
  });

  it('quotes the down payment asked for, at that tier’s rate; without one, the lowest for the plan length', async () => {
    const { d } = deps();
    const tiers = [
      { periods: 6, downBps: 2500, ratePpb: 7_000_000, feeBps: 0 },
      { periods: 6, downBps: 4000, ratePpb: 5_100_000, feeBps: 0 },
    ];
    d.loadMenu = async () => menu({ stocks: [{ symbol: 'NVDAc', address: NVDA, terms: tiers }] });
    const more = granted(await makeQuote({ ...REQUEST, downBps: 4000 }, 'SG', d));
    expect([more.quote.downBps, more.quote.ratePpb, more.quote.principal]).toEqual([4000, 5_100_000, '600000000']);
    const lowest = granted(await makeQuote(REQUEST, 'SG', d));
    expect([lowest.quote.downBps, lowest.quote.ratePpb]).toEqual([2500, 7_000_000]);
    expect(refused(await makeQuote({ ...REQUEST, downBps: 3000 }, 'SG', d)).error).toBe('not_offered');
  });

  it('accepts cents and works out the principal from the position', async () => {
    const { d } = deps();
    const b = granted(await makeQuote({ ...REQUEST, amountUsd: '250.50' }, 'SG', d));
    expect(b.quote.principal).toBe('162825000'); // 250.50 × 65%
  });

  it('checks the market at now and at the quote’s expiry', async () => {
    const { d, book } = deps();
    await makeQuote(REQUEST, 'SG', d);
    expect(book.calls.snapshot[0]).toEqual([NVDA, BigInt(NOW), BigInt(NOW + 120)]);
  });

  it('starts the quote’s two minutes after the checks, not before', async () => {
    const { d, book } = deps();
    let t = NOW;
    d.now = () => t;
    const admit = d.invites!.admit.bind(d.invites);
    d.invites!.admit = async (...a) => { t = NOW + 7; return admit(...a); };
    const b = granted(await makeQuote(REQUEST, 'SG', d));
    expect(b.quote.expiry).toBe(String(NOW + 127));
    expect(book.calls.snapshot[0]).toEqual([NVDA, BigInt(NOW + 7), BigInt(NOW + 127)]);
  });

  it('signs while the pool is at most 1% below the feed, and the limit can be switched off', async () => {
    const at = deps();
    at.book.liveOver = { poolDiscountBps: 100 };
    granted(await makeQuote(REQUEST, 'SG', at.d));
    const off = deps({ config: config({ QUOTE_MAX_POOL_DISCOUNT_BPS: '0' }) });
    off.book.liveOver = { poolDiscountBps: 5000 };
    granted(await makeQuote(REQUEST, 'SG', off.d));
  });

  it('checks Coinbase Verifications before binding an invite', async () => {
    const { d, verifier, invites } = deps();
    verifier.result = { ok: false, reason: 'no_verified_account' };
    expect(refused(await makeQuote(REQUEST, 'SG', d)).error).toBe('not_verified');
    expect(invites.calls).toHaveLength(0);
  });
});

describe('refusals', () => {
  const cases: [string, (x: ReturnType<typeof deps>) => void, unknown?, string?][] = [
    ['bad_request', () => {}, { ...REQUEST, buyer: 'nope' }],
    ['bad_request', () => {}, { ...REQUEST, amountUsd: 1000 }],
    ['bad_request', () => {}, { ...REQUEST, amountUsd: '10.123' }],
    ['amount_out_of_range', () => {}, { ...REQUEST, amountUsd: '49.99' }],
    ['amount_out_of_range', () => {}, { ...REQUEST, amountUsd: '1000.01' }],
    ['country_unknown', () => {}, REQUEST, ''],
    ['country_blocked', () => {}, REQUEST, 'US'],
    ['country_blocked', () => {}, REQUEST, 'gb'],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => { throw new Error('404'); }; }],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => menu({ generatedAt: new Date((NOW - 48 * 3600 - 1) * 1000).toISOString() }); }],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => menu({ generatedAt: new Date((NOW + 3600) * 1000).toISOString() }); }],
    ['prices_unavailable', ({ d }) => { d.loadMenu = async () => menu({ chainId: 84532 }); }],
    ['bad_request', () => {}, { ...REQUEST, downBps: '3500' }],
    ['bad_request', () => {}, { ...REQUEST, downBps: 35.5 }],
    ['not_offered', () => {}, { ...REQUEST, periods: 4 }],
    ['not_offered', () => {}, { ...REQUEST, downBps: 2500 }],
    ['not_offered', () => {}, { ...REQUEST, stock: '0x3333333333333333333333333333333333333333' }],
    ['not_verified', ({ verifier }) => { verifier.result = { ok: false, reason: 'no_verified_account' }; }],
    ['country_not_verified', ({ verifier }) => { verifier.result = { ok: false, reason: 'no_verified_country' }; }],
    ['country_blocked', ({ verifier }) => { verifier.result = { ok: true, country: 'US' }; }],
    ['verification_unavailable', ({ verifier }) => { verifier.error = new Error('rpc down'); }],
    ['invite_required', ({ invites }) => { invites.result = 'invite_required'; }],
    ['invite_unknown', ({ invites }) => { invites.result = 'invite_unknown'; }],
    ['invite_taken', ({ invites }) => { invites.result = 'invite_taken'; }],
    ['invite_unavailable', ({ invites }) => { invites.error = new Error('redis down'); }],
    ['quotes_unavailable', ({ book }) => { book.snapshotError = new Error('rpc down'); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ quoteSigner: '0x4444444444444444444444444444444444444444' }); }],
    ['paused', ({ book }) => { book.snap = snapshot({ paused: true }); }],
    ['market_closed', ({ book }) => { book.snap = snapshot({ closedNow: true }); }],
    ['market_closed', ({ book }) => { book.snap = snapshot({ closedAtExpiry: true }); }],
    ['not_offered', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, enabled: false } }); }],
    ['corporate_action', ({ book }) => { book.snap = snapshot({ registryPaused: true }); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ terms: { ...snapshot().terms, maxPeriods: 3 } }); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ terms: { ...snapshot().terms, maxRatePpb: 9_000_000 } }); }],
    ['quotes_unavailable', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, minDownBps: 4000 } }); }],
    // Underwater at open: 1% down with a 3% band breaks (1 + rate) × (1 - down) <= 1 - band.
    ['quotes_unavailable', ({ d, book }) => {
      book.snap = snapshot({ stock: { ...snapshot().stock, minDownBps: 1, bandBps: 300 } });
      d.loadMenu = async () => menu({ stocks: [{ symbol: 'NVDAc', address: NVDA, terms: [{ periods: 6, downBps: 100, ratePpb: RATE_12_APR, feeBps: 0 }] }] });
    }],
    ['amount_out_of_range', ({ book }) => { book.snap = snapshot({ stock: { ...snapshot().stock, maxPrincipal: 600_000_000n } }); }],
    ['price_unavailable', ({ book }) => { book.liveError = new PriceUnavailable('StalePrice'); }],
    ['quotes_unavailable', ({ book }) => { book.liveError = new Error('rpc down'); }],
    ['stock_full', ({ book }) => { book.liveOver = { capacityLeft: 649_999_999n }; }],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { funderAllowance: 1n }; }],
    ['quotes_unavailable', ({ book }) => { book.liveOver = { funderBalance: 1n }; }],
    ['price_unavailable', ({ book }) => { book.liveOver = { poolDiscountBps: 101 }; }],
  ];
  it.each(cases.map((c, i) => [i, ...c] as const))('#%i %s', async (_i, code, setup, body, country) => {
    const x = deps();
    setup(x);
    const r = refused(await makeQuote(body ?? REQUEST, country ?? 'SG', x.d));
    expect(r.error).toBe(code);
    expect(r.message.length).toBeGreaterThan(10);
    expect(r.message).not.toMatch(/\b(loan|note|leverage|option|collateral|lend)/i);
  });

  it('fails closed when verification is required but no verifier is wired', async () => {
    const { d } = deps({ verifier: null });
    expect(refused(await makeQuote(REQUEST, 'SG', d)).error).toBe('quotes_unavailable');
  });

  it('fails closed when invites are required but no store is wired', async () => {
    const { d } = deps({ invites: null });
    expect(refused(await makeQuote(REQUEST, 'SG', d)).error).toBe('quotes_unavailable');
  });

  it('skips verification and invites on Base Sepolia when they are off', async () => {
    const cfg = config({ QUOTE_CHAIN_ID: '84532', REQUIRE_COINBASE_VERIFICATIONS: 'false', REQUIRE_INVITE: 'false' });
    const { d, verifier, invites } = deps({ config: cfg, verifier: null, invites: null, loadMenu: async () => menu({ chainId: 84532 }) });
    granted(await makeQuote(REQUEST, 'SG', d));
    expect(verifier.checked).toHaveLength(0);
    expect(invites.calls).toHaveLength(0);
  });

  it('on Base with invites off (the default), a quote needs no invite and the store is never asked', async () => {
    const cfg = config({ REQUIRE_INVITE: 'false' });
    const { d, invites } = deps({ config: cfg, invites: null });
    const { invite: _none, ...noInvite } = REQUEST;
    granted(await makeQuote(noInvite, 'SG', d));
    expect(invites.calls).toHaveLength(0);
  });

  it('with the Coinbase check off on Base and invites on, the invite still decides and no attestation is read', async () => {
    const cfg = config({ REQUIRE_COINBASE_VERIFICATIONS: 'false' });
    const none = deps({ config: cfg, verifier: null });
    none.invites.result = 'invite_required';
    expect(refused(await makeQuote(REQUEST, 'SG', none.d)).error).toBe('invite_required');
    const ok = deps({ config: cfg, verifier: null });
    granted(await makeQuote(REQUEST, 'SG', ok.d));
    expect(ok.verifier.checked).toHaveLength(0);
    expect(ok.invites.calls).toHaveLength(1);
    expect(refused(await makeQuote(REQUEST, 'US', ok.d)).error).toBe('country_blocked');
  });
});
