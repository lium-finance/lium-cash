import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { PriceUnavailable, type BookReader, type BookSnapshot } from './chain.js';
import type { Config } from './config.js';
import type { InviteStore } from './invites.js';
import { findTerm, menuAge, type Menu, type MenuTerm } from './menu.js';
import { BRAND } from './plans.js';
import { paymentSchedule, RATE_SCALE } from './schedule.js';
import type { Verifier } from './verifications.js';

const BPS = 10_000n;

/** The EIP-712 message PlanBook.openPlan checks. */
export interface Quote {
  buyer: Address;
  stock: Address;
  principal: bigint;
  downBps: number;
  ratePpb: number;
  feeBps: number;
  periods: number;
  period: number;
  grace: number;
  expiry: bigint;
  nonce: bigint;
}

export interface QuoteSigner {
  address: Address;
  sign(q: Quote): Promise<Hex>;
}

export interface QuoteDeps {
  config: Config;
  book: BookReader;
  verifier: Verifier | null;
  invites: InviteStore | null;
  loadMenu(): Promise<Menu>;
  signer: QuoteSigner;
  /** Unix seconds. */
  now(): number;
  randomNonce(): bigint;
  log?(event: string, detail: Record<string, unknown>): void;
}

export interface Refusal {
  ok: false;
  status: number;
  error: string;
  message: string;
}

export interface Granted {
  ok: true;
  body: Record<string, unknown>;
}

/** Buyer-facing text for every refusal (LIUM cash copy rules: plain dollars and dates, no instrument words). */
const MESSAGES: Record<string, [number, string]> = {
  bad_request: [400, 'Something in the request is missing or malformed.'],
  amount_out_of_range: [400, 'Choose an amount within the limits shown.'],
  country_blocked: [451, `${BRAND} is not available in your country.`],
  country_unknown: [451, 'We could not confirm where you are connecting from.'],
  not_offered: [404, 'That stock, plan length or down payment is not offered right now.'],
  not_open_yet: [409, 'This basket is priced but not open yet.'],
  prices_unavailable: [503, 'Prices are updating. Try again in a few minutes.'],
  not_verified: [403, 'Your wallet needs a Coinbase Verified Account to start a plan.'],
  country_not_verified: [403, 'Your wallet needs a Coinbase Verified Country to start a plan.'],
  verification_unavailable: [503, 'We could not check your Coinbase Verification. Try again in a few minutes.'],
  invite_required: [403, `${BRAND} is invite-only for now. Enter your invite code.`],
  invite_unknown: [403, 'That invite code is not valid.'],
  invite_taken: [403, 'That invite code is already used by another wallet.'],
  invite_unavailable: [503, 'We could not check your invite. Try again in a few minutes.'],
  paused: [503, 'New plans are paused. Your existing plans are not affected.'],
  market_closed: [409, 'New plans start while the US market is open, Monday to Friday.'],
  corporate_action: [409, 'This stock is paused for a corporate action. New plans start again once it finishes.'],
  price_unavailable: [503, 'The price for this stock is not live right now. Try again in a few minutes.'],
  stock_full: [409, 'This stock has no room for new plans right now. Try a smaller amount or another stock.'],
  quotes_unavailable: [503, 'New plans are unavailable right now. Try again later.'],
};

export function refuse(error: keyof typeof MESSAGES | string): Refusal {
  const [status, message] = MESSAGES[error] ?? MESSAGES.quotes_unavailable;
  return { ok: false, status, error: error in MESSAGES ? error : 'quotes_unavailable', message };
}

export interface QuoteRequest {
  buyer: Address;
  stock: Address;
  amountCents: bigint;
  periods: number;
  /** The down payment chosen from the menu; absent means the lowest one offered for the plan length. */
  downBps?: number;
  invite?: string;
}

/** Parses the POST body: { buyer, stock, amountUsd: "1000" | "250.50", periods: 3 | 6, downBps?: 2500, invite? }. */
export function parseRequest(raw: unknown): QuoteRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.buyer !== 'string' || !isAddress(r.buyer)) return null;
  if (typeof r.stock !== 'string' || !isAddress(r.stock)) return null;
  if (typeof r.amountUsd !== 'string' || !/^\d{1,7}(\.\d{1,2})?$/.test(r.amountUsd)) return null;
  if (typeof r.periods !== 'number' || !Number.isInteger(r.periods) || r.periods < 1 || r.periods > 24) return null;
  if (r.downBps !== undefined && (typeof r.downBps !== 'number' || !Number.isInteger(r.downBps) || r.downBps < 1 || r.downBps > 9000)) return null;
  if (r.invite !== undefined && r.invite !== null && typeof r.invite !== 'string') return null;
  const [whole, frac = ''] = r.amountUsd.split('.');
  return {
    buyer: getAddress(r.buyer),
    stock: getAddress(r.stock),
    amountCents: BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0')),
    periods: r.periods,
    downBps: r.downBps as number | undefined,
    invite: typeof r.invite === 'string' ? r.invite : undefined,
  };
}

/** Why the menu's terms cannot be signed under the contract's envelope, or null when they can. */
export function outsideEnvelope(t: MenuTerm, snap: BookSnapshot, cfg: Config): string | null {
  const e = snap.terms;
  if (t.periods < e.minPeriods || t.periods > e.maxPeriods) return 'periods';
  if (cfg.period < e.minPeriod || cfg.period > e.maxPeriod) return 'period';
  if (cfg.grace < e.minGrace || cfg.grace > e.maxGrace || cfg.grace > cfg.period) return 'grace';
  if (t.ratePpb < e.minRatePpb || t.ratePpb > e.maxRatePpb) return 'rate';
  if (t.feeBps > e.maxFeeBps) return 'fee';
  if (t.downBps < snap.stock.minDownBps || t.downBps > snap.maxDownBps) return 'down';
  // PlanBook's underwater check: (1 + rate) × (1 - down) <= 1 - band.
  if ((RATE_SCALE + BigInt(t.ratePpb)) * (BPS - BigInt(t.downBps)) > RATE_SCALE * (BPS - BigInt(snap.stock.bandBps))) return 'underwater';
  return null;
}

const str = (x: bigint) => x.toString();

/**
 * Applies every refusal rule, then signs a quote. Fails closed: any error reading the menu, the chain, the
 * attestations or the invite store refuses the quote.
 * Order: request, IP country, menu, Coinbase Verifications, invite (bound only after verification passes),
 * contract state and envelope, amount limits, stock room and LIUM's funding, then sign.
 */
export async function makeQuote(raw: unknown, ipCountry: string | undefined, d: QuoteDeps): Promise<Refusal | Granted> {
  const cfg = d.config;
  const log = d.log ?? (() => {});

  const req = parseRequest(raw);
  if (!req) return refuse('bad_request');
  if (req.amountCents < cfg.minPositionCents || req.amountCents > cfg.maxPositionCents) return refuse('amount_out_of_range');

  const country = ipCountry?.trim().toUpperCase();
  if (!country) return refuse('country_unknown');
  if (cfg.blockedCountries.has(country)) return refuse('country_blocked');

  let menu: Menu;
  try {
    menu = await d.loadMenu();
  } catch (e) {
    log('menu_error', { error: String(e) });
    return refuse('prices_unavailable');
  }
  const nowSec = d.now();
  const age = menuAge(menu, nowSec);
  if (menu.chainId !== cfg.chainId || age > cfg.menuMaxAge || age < -300) {
    log('menu_rejected', { chainId: menu.chainId, age });
    return refuse('prices_unavailable');
  }
  const found = findTerm(menu, req.stock, req.periods, req.downBps);
  if (!found) return refuse('not_offered');
  const { term } = found;

  if (cfg.requireVerifications) {
    if (!d.verifier) return refuse('quotes_unavailable');
    try {
      const v = await d.verifier.check(req.buyer);
      if (!v.ok) return refuse(v.reason === 'no_verified_account' ? 'not_verified' : 'country_not_verified');
      if (cfg.blockedCountries.has(v.country)) return refuse('country_blocked');
    } catch (e) {
      log('verification_error', { error: String(e) });
      return refuse('verification_unavailable');
    }
  }

  if (cfg.requireInvite) {
    if (!d.invites) return refuse('quotes_unavailable');
    try {
      const a = await d.invites.admit(req.buyer, req.invite);
      if (a !== 'admitted') return refuse(a);
    } catch (e) {
      log('invite_error', { error: String(e) });
      return refuse('invite_unavailable');
    }
  }

  // Read the clock again: the checks above can take seconds, and the quote's lifetime starts when it is signed.
  const signSec = d.now();
  const expiry = BigInt(signSec + cfg.quoteTtl);
  let snap: BookSnapshot;
  try {
    snap = await d.book.snapshot(req.stock, BigInt(signSec), expiry);
  } catch (e) {
    log('chain_error', { step: 'snapshot', error: String(e) });
    return refuse('quotes_unavailable');
  }
  if (getAddress(snap.quoteSigner) !== getAddress(d.signer.address)) {
    log('signer_mismatch', { onChain: snap.quoteSigner, ours: d.signer.address });
    return refuse('quotes_unavailable');
  }
  if (snap.paused) return refuse('paused');
  if (snap.closedNow || snap.closedAtExpiry) return refuse('market_closed');
  if (!snap.stock.enabled) return refuse('not_offered');
  if (snap.registryPaused) return refuse('corporate_action');
  const bad = outsideEnvelope(term, snap, cfg);
  if (bad) {
    log('menu_outside_envelope', { stock: req.stock, periods: req.periods, check: bad });
    return refuse('quotes_unavailable');
  }

  // The position is principal plus down payment; the principal is the part LIUM pays.
  const unitsPerCent = 10n ** BigInt(Math.max(snap.usdcDecimals - 2, 0));
  const position = req.amountCents * unitsPerCent;
  const principal = (position * (BPS - BigInt(term.downBps))) / BPS;
  if (principal < 10n ** BigInt(snap.usdcDecimals) || principal > snap.stock.maxPrincipal) return refuse('amount_out_of_range');

  let live;
  try {
    live = await d.book.live({ snap, stock: req.stock, principal, downBps: term.downBps, feeBps: term.feeBps, ratePpb: term.ratePpb, periods: term.periods, poolCheck: cfg.maxPoolDiscountBps > 0 });
  } catch (e) {
    if (e instanceof PriceUnavailable) return refuse('price_unavailable');
    log('chain_error', { step: 'live', error: String(e) });
    return refuse('quotes_unavailable');
  }
  if (cfg.maxPoolDiscountBps > 0 && live.poolDiscountBps > cfg.maxPoolDiscountBps) {
    log('pool_below_feed', { stock: req.stock, discountBps: live.poolDiscountBps });
    return refuse('price_unavailable');
  }
  if (live.capacityLeft < principal) return refuse('stock_full');
  if (live.funderAllowance < principal || live.funderBalance < principal) {
    log('funding_short', { principal: str(principal), allowance: str(live.funderAllowance), balance: str(live.funderBalance) });
    return refuse('quotes_unavailable');
  }

  const quote: Quote = {
    buyer: req.buyer,
    stock: req.stock,
    principal,
    downBps: term.downBps,
    ratePpb: term.ratePpb,
    feeBps: term.feeBps,
    periods: term.periods,
    period: cfg.period,
    grace: cfg.grace,
    expiry,
    nonce: d.randomNonce(),
  };
  const signature = await d.signer.sign(quote);
  const { payments, interest } = paymentSchedule(principal, BigInt(term.ratePpb), term.periods, live.instalment);
  const payToday = live.down + live.fee;
  const total = payToday + payments.reduce((a, b) => a + b, 0n);
  log('quote_signed', { buyer: req.buyer, stock: req.stock, principal: str(principal), periods: term.periods, nonce: str(quote.nonce) });

  return {
    ok: true,
    body: {
      chainId: cfg.chainId,
      planBook: cfg.planBook,
      quote: { ...quote, principal: str(principal), expiry: str(expiry), nonce: str(quote.nonce) },
      signature,
      /** Pass as openPlan's maxPay: the down payment plus any opening fee, in USDC units. */
      maxPay: str(payToday),
      expiresAt: new Date(Number(expiry) * 1000).toISOString(),
      summary: {
        symbol: found.stock.symbol,
        position: str(principal + live.down),
        down: str(live.down),
        fee: str(live.fee),
        payments: payments.map(str),
        interest: str(interest),
        total: str(total),
        dueEverySeconds: cfg.period,
        graceSeconds: cfg.grace,
        usdcDecimals: snap.usdcDecimals,
      },
    },
  };
}
