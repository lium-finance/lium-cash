import { getAddress, keccak256, toBytes, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { BookReader, BookSnapshot, LiveFigures } from '../api/_lib/chain.js';
import { loadConfig, type Config } from '../api/_lib/config.js';
import type { Admission, InviteStore } from '../api/_lib/invites.js';
import type { Menu } from '../api/_lib/menu.js';
import type { QuoteDeps } from '../api/_lib/quote.js';
import { envSigner } from '../api/_lib/signer.js';
import type { Verification, Verifier } from '../api/_lib/verifications.js';

/** Test-only key, derived from a public string. Never holds funds. */
export const SIGNER_KEY = keccak256(toBytes('lium.cash quote service test signer'));
export const SIGNER = privateKeyToAccount(SIGNER_KEY).address;
export const PLANBOOK: Address = getAddress('0x00000000000000000000000000000000b00cb00c');
export const NVDA: Address = getAddress('0xb20000000000000000000078ee7ce2fe4908108c');
export const BUYER: Address = getAddress('0x1111111111111111111111111111111111111111');
export const FUNDER: Address = getAddress('0x2222222222222222222222222222222222222222');
export const NOW = 1796126400; // Tuesday 1 Dec 2026 12:00 UTC
export const RATE_12_APR = 9_863_014;

export const ENV = {
  QUOTE_CHAIN_ID: '8453',
  QUOTE_RPC_URL: 'https://rpc.example',
  PLANBOOK_ADDRESS: PLANBOOK,
  QUOTE_SIGNER_KEY: SIGNER_KEY,
  MENU_URL: 'https://menu.example/menu.json',
  UPSTASH_REDIS_REST_URL: 'https://redis.example',
  // On, so the invite checks are exercised. The default is off: see "loads mainnet defaults" in units.test.ts.
  REQUIRE_INVITE: 'true',
  UPSTASH_REDIS_REST_TOKEN: 'test-token',
  // Off, so no test depends on the address committed in own-deployed.ts. A test that wants a book sets one.
  OWN_BASKET_BOOK_ADDRESS: 'off',
};

export function config(over: Record<string, string> = {}): Config {
  return loadConfig({ ...ENV, ...over });
}

export function menu(over: Partial<Menu> = {}): Menu {
  return {
    version: 1,
    chainId: 8453,
    generatedAt: new Date((NOW - 3600) * 1000).toISOString(),
    stocks: [{ symbol: 'NVDAc', address: NVDA, terms: [{ periods: 6, downBps: 3500, ratePpb: RATE_12_APR, feeBps: 0 }, { periods: 3, downBps: 4000, ratePpb: RATE_12_APR, feeBps: 0 }] }],
    ...over,
  };
}

export function snapshot(over: Partial<BookSnapshot> = {}): BookSnapshot {
  return {
    quoteSigner: SIGNER,
    funder: FUNDER,
    usdc: getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'),
    usdcDecimals: 6,
    maxDownBps: 9000,
    paused: false,
    closedNow: false,
    closedAtExpiry: false,
    registryPaused: false,
    stock: { enabled: true, minDownBps: 2500, bandBps: 100, maxPrincipal: 1_000_000_000n, maxOpen: 216_000_000_000n },
    terms: { minPeriods: 1, maxPeriods: 6, minPeriod: 30 * 86400, maxPeriod: 30 * 86400, minGrace: 3 * 86400, maxGrace: 7 * 86400, minRatePpb: 5_000_000, maxRatePpb: 20_000_000, maxFeeBps: 200 },
    ...over,
  };
}

// PlanBook's maths, ported for the fake (Solidity mulDiv floor / ceil on uint256).
const WAD = 10n ** 18n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
export function quoteDown(principal: bigint, downBps: bigint) {
  return ceilDiv(principal * downBps, 10_000n - downBps);
}
export function quoteFee(principal: bigint, downBps: bigint, feeBps: bigint) {
  return feeBps === 0n ? 0n : ceilDiv((principal + quoteDown(principal, downBps)) * feeBps, 10_000n);
}
export function instalmentFor(principal: bigint, ratePpb: bigint, periods: bigint, cent = 10_000n) {
  let exact: bigint;
  if (ratePpb === 0n) exact = ceilDiv(principal, periods);
  else {
    const r = ratePpb * (WAD / 1_000_000_000n);
    let growth = WAD;
    for (let i = 0n; i < periods; i++) growth = (growth * (WAD + r)) / WAD;
    exact = ceilDiv(principal * ((r * growth) / WAD), growth - WAD);
  }
  return ceilDiv(exact, cent) * cent;
}

export class FakeBook implements BookReader {
  snap = snapshot();
  liveOver: Partial<LiveFigures> = {};
  snapshotError: Error | null = null;
  liveError: Error | null = null;
  calls: { snapshot: [Address, bigint, bigint][] } = { snapshot: [] };

  async snapshot(stock: Address, now: bigint, expiry: bigint) {
    this.calls.snapshot.push([stock, now, expiry]);
    if (this.snapshotError) throw this.snapshotError;
    return this.snap;
  }

  async live(a: Parameters<BookReader['live']>[0]): Promise<LiveFigures> {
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

export class FakeVerifier implements Verifier {
  result: Verification = { ok: true, country: 'SG' };
  error: Error | null = null;
  checked: Address[] = [];
  async check(w: Address) {
    this.checked.push(w);
    if (this.error) throw this.error;
    return this.result;
  }
}

export class FakeInvites implements InviteStore {
  result: Admission = 'admitted';
  error: Error | null = null;
  calls: [Address, string | undefined][] = [];
  async admit(w: Address, code: string | undefined) {
    this.calls.push([w, code]);
    if (this.error) throw this.error;
    return this.result;
  }
}

export function deps(over: Partial<QuoteDeps> = {}) {
  const cfg = over.config ?? config();
  const book = new FakeBook();
  const verifier = new FakeVerifier();
  const invites = new FakeInvites();
  const events: string[] = [];
  const d: QuoteDeps = {
    config: cfg,
    book,
    verifier,
    invites,
    loadMenu: async () => menu(),
    signer: envSigner(SIGNER_KEY, cfg.chainId, cfg.planBook),
    now: () => NOW,
    randomNonce: () => 42n,
    log: (e) => events.push(e),
    ...over,
  };
  return { d, book, verifier, invites, events };
}

export const REQUEST = { buyer: BUYER, stock: NVDA, amountUsd: '1000', periods: 6, invite: 'LIUM-TEST' };
