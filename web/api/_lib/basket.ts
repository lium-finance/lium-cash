import { erc20Abi, getAddress, isAddress, keccak256, parseAbi, toBytes, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { poolGapsBps, type PricedStock } from './chain.js';
import { findOnchainBasket, ownBasket, ownTerms, ownTokens } from './own-pricing.js';
import { refuse, type Granted, type QuoteDeps, type Refusal } from './quote.js';

/**
 * LIUM cash basket plans on BasketBook version 2 or 3: one plan buys every stock of a basket, 25% down and the rest in
 * fixed instalments, no interest. The buyer pays a fee on top of the down payment; LIUM's treasury pays the funder
 * a coupon for each instalment. Every amount comes from own-pricing.ts; nothing is read from the daily menu.
 * The two versions share the quote type and the signing domain. Version 3 also buys while the market is closed, at
 * the last official price, and answers CLOSED_FEED_AGE(); version 2 reverts on that read.
 * api-tests/basket.test.ts checks the ABI and the signed type against the compiled contract.
 */
export const basketBookAbi = parseAbi([
  'struct Leg { address stock; uint16 weightBps; uint8 stockDecimals; uint8 feedDecimals; address feed; address market; }',
  'struct Basket { bool enabled; uint16 minDownBps; uint16 bandBps; uint32 maxFeedAge; uint128 maxPrincipal; uint128 maxOpen; string name; Leg[] legs; }',
  'struct Terms { uint16 minPeriods; uint16 maxPeriods; uint32 minGap; uint32 maxGap; uint32 minGrace; uint32 maxGrace; uint16 maxFeeBps; uint16 maxCouponBps; }',
  'struct Quote { address buyer; uint32 basket; uint128 principal; uint16 downBps; uint128 fee; uint32[] due; uint128[] coupons; uint32 grace; uint64 expiry; uint256 nonce; }',
  'struct Plan { address owner; uint8 status; uint16 periods; uint16 paid; uint32 grace; uint32 basket; address funder; uint64 start; address treasury; uint128 balance; uint128 instalment; uint128 principal; uint128 down; uint128 fee; uint32[] due; uint128[] coupons; uint128[] units; }',
  'function planIdsOf(address owner_) view returns (uint256[])',
  'function getPlan(uint256 planId) view returns (Plan)',
  'function nextDue(uint256 planId) view returns (uint256)',
  'function defaultAt(uint256 planId) view returns (uint256)',
  'function nextPayment(uint256 planId) view returns (uint256)',
  'function pay(uint256 planId) returns (uint256 amount)',
  'function QUOTE_TYPEHASH() view returns (bytes32)',
  'function quoteSigner() view returns (address)',
  'function funder() view returns (address)',
  'function treasury() view returns (address)',
  'function usdc() view returns (address)',
  'function usdcDecimals() view returns (uint8)',
  'function cent() view returns (uint256)',
  'function paused() view returns (bool)',
  'function sequencerFeed() view returns (address)',
  'function marketClosed(uint256 t) view returns (bool)',
  'function registryPaused(uint32 basket) view returns (bool)',
  'function capacityLeft(uint32 basket) view returns (uint256)',
  'function basketCount() view returns (uint32)',
  'function getBasket(uint32 id) view returns (Basket)',
  'function terms() view returns (Terms)',
  'function quoteDown(uint256 principal, uint256 downBps) pure returns (uint256)',
  'function hashQuote(Quote q) view returns (bytes32)',
  'function MAX_DOWN_BPS() view returns (uint256)',
  'function CLOSED_FEED_AGE() view returns (uint256)',
]);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256 answer, uint256 startedAt, uint256 updatedAt, uint80)']);
/** BasketBook.SEQUENCER_GRACE: how long the sequencer must have been back up before a price is read. */
const SEQUENCER_GRACE = 3600n;

/** EIP-712 type of a BasketBook quote. Must match BasketBook.QUOTE_TYPEHASH. */
export const basketQuoteTypes = {
  Quote: [
    { name: 'buyer', type: 'address' },
    { name: 'basket', type: 'uint32' },
    { name: 'principal', type: 'uint128' },
    { name: 'downBps', type: 'uint16' },
    { name: 'fee', type: 'uint128' },
    { name: 'due', type: 'uint32[]' },
    { name: 'coupons', type: 'uint128[]' },
    { name: 'grace', type: 'uint32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

/**
 * What BasketBook.QUOTE_TYPEHASH() returns on version 2. A contract that answers anything else (version 1 signs
 * another type) is never quoted for.
 */
export const basketQuoteTypehash: Hex = keccak256(toBytes(`Quote(${basketQuoteTypes.Quote.map((f) => `${f.type} ${f.name}`).join(',')})`));

/** The EIP-712 message BasketBook.openPlan checks. */
export interface BasketQuote {
  buyer: Address;
  /** The basket's id in BasketBook. */
  basket: number;
  /** USDC the funder puts in: the position less the down payment. */
  principal: bigint;
  downBps: number;
  /** USDC the buyer pays on top of the down payment. */
  fee: bigint;
  /** When each instalment is due, in seconds after the plan opens. */
  due: number[];
  /** USDC the treasury pays the funder, one per instalment. */
  coupons: bigint[];
  grace: number;
  expiry: bigint;
  nonce: bigint;
}

export interface BasketSigner {
  address: Address;
  sign(q: BasketQuote): Promise<Hex>;
}

/** BasketBook's EIP-712 domain: name "BasketBook", version "2", bound to the chain and the contract. */
export function basketQuoteDomain(chainId: number, basketBook: Address) {
  return { name: 'BasketBook', version: '2', chainId, verifyingContract: basketBook } as const;
}

/** Same key as the stock quotes (QUOTE_SIGNER_KEY); its address must equal BasketBook.quoteSigner(). */
export function basketSigner(key: Hex, chainId: number, basketBook: Address): BasketSigner {
  const account = privateKeyToAccount(key);
  const domain = basketQuoteDomain(chainId, basketBook);
  return {
    address: account.address,
    sign: (q) => account.signTypedData({ domain, types: basketQuoteTypes, primaryType: 'Quote', message: { ...q } }),
  };
}

/** BasketBook.terms(): what a quote may ask for. */
export interface BasketTerms {
  minPeriods: number;
  maxPeriods: number;
  minGap: number;
  maxGap: number;
  minGrace: number;
  maxGrace: number;
  maxFeeBps: number;
  maxCouponBps: number;
}

/** One basket as BasketBook holds it. */
export interface BookBasket {
  id: number;
  enabled: boolean;
  minDownBps: number;
  /** The most a purchase may fall short of the units the feed price buys, in basis points (BasketBook ShortUnits). */
  bandBps: number;
  maxFeedAge: number;
  maxPrincipal: bigint;
  legs: readonly PricedStock[];
}

export interface BasketSnapshot {
  /** BasketBook.QUOTE_TYPEHASH() as read from the contract. */
  quoteTypehash: Hex;
  quoteSigner: Address;
  funder: Address;
  treasury: Address;
  usdc: Address;
  usdcDecimals: number;
  /** One cent in USDC units (BasketBook.cent()). */
  cent: bigint;
  maxDownBps: number;
  paused: boolean;
  /** Chainlink's sequencer uptime feed. The zero address when BasketBook does not check it. */
  sequencerFeed: Address;
  closedNow: boolean;
  closedAtExpiry: boolean;
  /**
   * BasketBook.CLOSED_FEED_AGE(): the oldest feed price a purchase takes while the market is closed. Version 3 has it;
   * null means version 2, which refuses new plans while the market is closed.
   */
  closedFeedAge: number | null;
  terms: BasketTerms;
  /** Every basket in the book, ids 1 to basketCount(). */
  baskets: BookBasket[];
}

export interface BasketLive {
  registryPaused: boolean;
  capacityLeft: bigint;
  /** BasketBook.quoteDown(principal, downBps): the down payment openPlan will take. */
  down: bigint;
  funderAllowance: bigint;
  funderBalance: bigint;
  treasuryAllowance: bigint;
  treasuryBalance: bigint;
  /** False when the sequencer is not up or a stock's feed has no fresh price, so openPlan would revert. */
  feedsLive: boolean;
  /** The largest pool-below-feed discount across the basket's stocks, in basis points; 0 when not checked. */
  poolDiscountBps: number;
  /** The largest pool-above-feed premium across the basket's stocks, in basis points; 0 when not checked. */
  poolPremiumBps: number;
}

export interface BasketReader {
  /** Null when the address does not answer QUOTE_TYPEHASH() with version 2's type hash. */
  snapshot(now: bigint, expiry: bigint): Promise<BasketSnapshot | null>;
  live(args: { snap: BasketSnapshot; basket: BookBasket; principal: bigint; downBps: number; now: bigint; poolCheck: boolean }): Promise<BasketLive>;
}

type Read<T> = { status: 'success'; result: T; error?: undefined } | { status: 'failure'; error: Error; result?: undefined };

function ok<T>(r: Read<T>): T {
  if (r.status === 'failure') throw r.error;
  return r.result;
}

export function basketBookReader(client: PublicClient, book: Address): BasketReader {
  const c = { address: book, abi: basketBookAbi } as const;
  return {
    async snapshot(now, expiry) {
      const r = await client.multicall({
        allowFailure: true,
        contracts: [
          { ...c, functionName: 'QUOTE_TYPEHASH' },
          { ...c, functionName: 'quoteSigner' },
          { ...c, functionName: 'funder' },
          { ...c, functionName: 'treasury' },
          { ...c, functionName: 'usdc' },
          { ...c, functionName: 'usdcDecimals' },
          { ...c, functionName: 'cent' },
          { ...c, functionName: 'MAX_DOWN_BPS' },
          { ...c, functionName: 'paused' },
          { ...c, functionName: 'marketClosed', args: [now] },
          { ...c, functionName: 'marketClosed', args: [expiry] },
          { ...c, functionName: 'terms' },
          { ...c, functionName: 'basketCount' },
          { ...c, functionName: 'sequencerFeed' },
          { ...c, functionName: 'CLOSED_FEED_AGE' },
        ],
      });
      // The type hash is judged first: another contract fails some of the other reads (version 1 has no treasury()).
      if (r[0].status !== 'success' || r[0].result.toLowerCase() !== basketQuoteTypehash) return null;
      const ids = Array.from({ length: ok(r[12]) }, (_, i) => i + 1);
      const baskets = ids.length === 0 ? [] : await client.multicall({
        allowFailure: false,
        contracts: ids.map((id) => ({ ...c, functionName: 'getBasket' as const, args: [id] as const })),
      });
      return {
        quoteTypehash: r[0].result,
        quoteSigner: ok(r[1]),
        funder: ok(r[2]),
        treasury: ok(r[3]),
        usdc: ok(r[4]),
        usdcDecimals: ok(r[5]),
        cent: ok(r[6]),
        maxDownBps: Number(ok(r[7])),
        paused: ok(r[8]),
        sequencerFeed: ok(r[13]),
        closedNow: ok(r[9]),
        closedAtExpiry: ok(r[10]),
        // Version 2 has no CLOSED_FEED_AGE(): the read reverts.
        closedFeedAge: r[14].status === 'success' ? Number(r[14].result) : null,
        terms: { ...ok(r[11]) },
        baskets: baskets.map((b, i) => ({
          id: ids[i],
          enabled: b.enabled,
          minDownBps: b.minDownBps,
          bandBps: b.bandBps,
          maxFeedAge: b.maxFeedAge,
          maxPrincipal: b.maxPrincipal,
          legs: b.legs.map((l) => ({ stock: l.stock, feed: l.feed, market: l.market, stockDecimals: l.stockDecimals, feedDecimals: l.feedDecimals })),
        })),
      };
    },

    async live({ snap, basket, principal, downBps, now, poolCheck }) {
      const sequencer = snap.sequencerFeed === zeroAddress ? [] : [snap.sequencerFeed];
      const [[registryPaused, capacityLeft, down, funderAllowance, funderBalance, treasuryAllowance, treasuryBalance], feeds] = await Promise.all([
        client.multicall({
          allowFailure: false,
          contracts: [
            { ...c, functionName: 'registryPaused', args: [basket.id] },
            { ...c, functionName: 'capacityLeft', args: [basket.id] },
            { ...c, functionName: 'quoteDown', args: [principal, BigInt(downBps)] },
            { address: snap.usdc, abi: erc20Abi, functionName: 'allowance', args: [snap.funder, book] },
            { address: snap.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [snap.funder] },
            { address: snap.usdc, abi: erc20Abi, functionName: 'allowance', args: [snap.treasury, book] },
            { address: snap.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [snap.treasury] },
          ],
        }),
        client.multicall({
          allowFailure: true,
          contracts: [...sequencer, ...basket.legs.map((l) => l.feed)].map((address) => ({ address, abi: feedAbi, functionName: 'latestRoundData' as const })),
        }),
      ]);
      // BasketBook.capacityLeft reads no price, so check what openPlan will: the sequencer up for an hour
      // (_checkLive), then a positive price from every stock's feed, no older than the basket allows (_answer).
      // Version 3 takes a price up to CLOSED_FEED_AGE old while the market is closed. That limit is used only when the
      // market is closed now and at the quote's expiry: a purchase after the reopening gets the basket's own limit.
      const maxAge = snap.closedFeedAge !== null && snap.closedNow && snap.closedAtExpiry ? snap.closedFeedAge : basket.maxFeedAge;
      const feedsLive = feeds.every((f, i) => {
        if (f.status === 'failure') return false;
        const [, answer, startedAt, updatedAt] = f.result;
        if (i < sequencer.length) return answer === 0n && startedAt !== 0n && now - startedAt >= SEQUENCER_GRACE;
        return answer > 0n && updatedAt <= now + 60n && now - updatedAt <= BigInt(maxAge);
      });
      // The pool check needs live feeds, and its answer is not used while the basket is paused.
      const gaps = poolCheck && feedsLive && !registryPaused ? await poolGapsBps(client, basket.legs, snap.usdcDecimals) : { discountBps: 0, premiumBps: 0 };
      return {
        registryPaused, capacityLeft, down, funderAllowance, funderBalance, treasuryAllowance, treasuryBalance, feedsLive,
        poolDiscountBps: gaps.discountBps, poolPremiumBps: gaps.premiumBps,
      };
    },
  };
}

/** The stock path's dependencies without the menu, and with BasketBook in place of PlanBook. */
export interface BasketQuoteDeps extends Omit<QuoteDeps, 'book' | 'signer' | 'loadMenu'> {
  /** BasketBook version 2. Null while OWN_BASKET_BOOK_ADDRESS is unset: every basket is priced but not open yet. */
  book: { address: Address; reader: BasketReader; signer: BasketSigner } | null;
}

export interface BasketQuoteRequest {
  buyer: Address;
  /** A key from OWN_BASKETS (own-pricing.ts). */
  basket: string;
  amountCents: bigint;
  invite?: string;
}

/** Parses the POST body: { buyer, basket: "big-tech-five", amountUsd: "1000" | "250.50", invite? }. */
export function parseBasketRequest(raw: unknown): BasketQuoteRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.buyer !== 'string' || !isAddress(r.buyer)) return null;
  if (typeof r.basket !== 'string' || !/^[a-z0-9-]{1,40}$/.test(r.basket)) return null;
  if (typeof r.amountUsd !== 'string' || !/^\d{1,7}(\.\d{1,2})?$/.test(r.amountUsd)) return null;
  if (r.invite !== undefined && r.invite !== null && typeof r.invite !== 'string') return null;
  const [whole, frac = ''] = r.amountUsd.split('.');
  return {
    buyer: getAddress(r.buyer),
    basket: r.basket,
    amountCents: BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0')),
    invite: typeof r.invite === 'string' ? r.invite : undefined,
  };
}

const BPS = 10_000n;
const str = (x: bigint) => x.toString();
const sum = (xs: readonly bigint[]) => xs.reduce((a, x) => a + x, 0n);

/**
 * Why BasketBook.openPlan would revert with BadTerms for this quote (_checkTerms), or null when it would not.
 * `down` is BasketBook.quoteDown for the quote's principal. The principal's own limits are checked apart from this.
 */
export function outsideBasketEnvelope(q: BasketQuote, down: bigint, snap: BasketSnapshot, basket: BookBasket): string | null {
  const e = snap.terms;
  const n = q.due.length;
  // Amounts are whole cents times cent(); that only holds while cent() is a hundredth of one USDC.
  if (snap.cent * 100n !== 10n ** BigInt(snap.usdcDecimals)) return 'cent';
  if (n < e.minPeriods || n > e.maxPeriods) return 'periods';
  if (q.coupons.length !== n) return 'coupons';
  if (q.grace < e.minGrace || q.grace > e.maxGrace) return 'grace';
  if (q.downBps < basket.minDownBps || q.downBps > snap.maxDownBps) return 'down';
  let last = 0;
  for (const at of q.due) {
    if (!Number.isInteger(at) || at <= last || at - last < e.minGap || at - last > e.maxGap) return 'gap';
    last = at;
  }
  const notional = q.principal + down;
  if (q.fee > (notional * BigInt(e.maxFeeBps)) / BPS) return 'fee';
  if (sum(q.coupons) > (notional * BigInt(e.maxCouponBps)) / BPS) return 'coupon';
  return null;
}

/** Basket wording for the refusals whose stock text names "this stock". */
const BASKET_MESSAGES: Record<string, string> = {
  not_offered: 'That basket or plan is not offered right now.',
  corporate_action: 'A stock in this basket is paused for a corporate action. New plans start again once it finishes.',
  price_unavailable: 'The prices for this basket are not live right now. Try again in a few minutes.',
  stock_full: 'This basket has no room for new plans right now. Try a smaller amount or another basket.',
};

function no(error: string): Refusal {
  const r = refuse(error);
  return { ...r, message: BASKET_MESSAGES[r.error] ?? r.message };
}

/** Basis points as a percentage: 100 -> "1%", 150 -> "1.5%". */
const pct = (bps: number) => `${bps / 100}%`;

/** A stock's pool trades further below its official price than QUOTE_MAX_POOL_DISCOUNT_BPS allows. */
function poolBelow(limitBps: number, closed: boolean): Refusal {
  const r = no('price_unavailable');
  if (!closed) return r;
  return {
    ...r,
    message: `A stock in this basket trades more than ${pct(limitBps)} below its last official price, so a plan cannot start right now. `
      + 'Plans start again when the prices are closer or when the US market reopens.',
  };
}

/** A stock's pool trades more than the basket's band above its official price: BasketBook would revert with ShortUnits. */
function priceAboveBand(bandBps: number, closed: boolean): Refusal {
  return {
    ok: false,
    status: 503,
    error: 'price_above_band',
    message: closed
      ? `A stock in this basket trades more than ${pct(bandBps)} above its last official price, so a plan cannot start right now. `
        + 'The official price does not move until the US market reopens. Try again later.'
      : `A stock in this basket trades more than ${pct(bandBps)} above its official price, so a plan cannot start right now. Try again in a few minutes.`,
  };
}

/**
 * makeQuote (quote.ts) for a basket: the same refusals in the same order, then a quote signed for BasketBook.
 * Fails closed: any error reading the chain, the attestations or the invite store refuses the quote.
 * Order: request, IP country, basket key, Coinbase Verifications, invite, then the chain: the basket is open
 * (the address is set, the contract is version 2 and lists the basket's stocks), contract state, the terms
 * envelope, amount limits, live prices, pool prices against the feeds, room, and the funder's and the treasury's money, then sign.
 */
export async function makeBasketQuote(raw: unknown, ipCountry: string | undefined, d: BasketQuoteDeps): Promise<Refusal | Granted> {
  const cfg = d.config;
  const log = d.log ?? (() => {});

  const req = parseBasketRequest(raw);
  if (!req) return no('bad_request');
  if (req.amountCents < cfg.minPositionCents || req.amountCents > cfg.maxPositionCents) return no('amount_out_of_range');

  const country = ipCountry?.trim().toUpperCase();
  if (!country) return no('country_unknown');
  if (cfg.blockedCountries.has(country)) return no('country_blocked');

  const listed = ownBasket(req.basket);
  if (!listed) return no('not_offered');
  const t = ownTerms(req.basket, req.amountCents);
  if (!t) {
    log('pricing_error', { basket: req.basket });
    return no('quotes_unavailable');
  }

  if (cfg.requireVerifications) {
    if (!d.verifier) return no('quotes_unavailable');
    try {
      const v = await d.verifier.check(req.buyer);
      if (!v.ok) return no(v.reason === 'no_verified_account' ? 'not_verified' : 'country_not_verified');
      if (cfg.blockedCountries.has(v.country)) return no('country_blocked');
    } catch (e) {
      log('verification_error', { error: String(e) });
      return no('verification_unavailable');
    }
  }

  if (cfg.requireInvite) {
    if (!d.invites) return no('quotes_unavailable');
    try {
      const a = await d.invites.admit(req.buyer, req.invite);
      if (a !== 'admitted') return no(a);
    } catch (e) {
      log('invite_error', { error: String(e) });
      return no('invite_unavailable');
    }
  }

  if (!d.book) return no('not_open_yet');
  const { reader, signer } = d.book;

  // Read the clock again: the checks above can take seconds, and the quote's lifetime starts when it is signed.
  const signSec = d.now();
  const expiry = BigInt(signSec + cfg.quoteTtl);
  let snap: BasketSnapshot | null;
  try {
    snap = await reader.snapshot(BigInt(signSec), expiry);
  } catch (e) {
    log('chain_error', { step: 'snapshot', error: String(e) });
    return no('quotes_unavailable');
  }
  if (!snap || snap.quoteTypehash.toLowerCase() !== basketQuoteTypehash) {
    log('not_version_2', { basketBook: d.book.address, quoteTypehash: snap?.quoteTypehash ?? null });
    return no('not_open_yet');
  }
  const found = findOnchainBasket(req.basket, cfg.chainId, snap.baskets.map((b) => ({ id: b.id, enabled: b.enabled, stocks: b.legs.map((l) => l.stock) })));
  const onchain = found && snap.baskets.find((b) => b.id === found.id);
  const tokens = ownTokens(req.basket, cfg.chainId);
  if (!onchain || !tokens) return no('not_open_yet');

  if (getAddress(snap.quoteSigner) !== getAddress(signer.address)) {
    log('signer_mismatch', { onChain: snap.quoteSigner, ours: signer.address });
    return no('quotes_unavailable');
  }
  if (snap.paused) return no('paused');
  // Version 2 refuses a purchase while the market is closed. Version 3 buys at the last official price then.
  if (snap.closedFeedAge === null && (snap.closedNow || snap.closedAtExpiry)) return no('market_closed');

  // Every amount is own-pricing's, in whole cents; BasketBook counts in USDC units.
  const principal = t.principalCents * snap.cent;
  const quote: BasketQuote = {
    buyer: req.buyer,
    basket: onchain.id,
    principal,
    downBps: t.price.downBps,
    fee: t.feeCents * snap.cent,
    due: t.price.dueDays.map((day) => day * cfg.ownDaySeconds),
    coupons: t.couponCents.map((c) => c * snap.cent),
    grace: cfg.ownGrace,
    expiry,
    nonce: d.randomNonce(),
  };

  let live: BasketLive;
  try {
    live = await reader.live({ snap, basket: onchain, principal, downBps: quote.downBps, now: BigInt(signSec), poolCheck: cfg.maxPoolDiscountBps > 0 });
  } catch (e) {
    log('chain_error', { step: 'live', error: String(e) });
    return no('quotes_unavailable');
  }
  if (live.registryPaused) return no('corporate_action');
  const bad = outsideBasketEnvelope(quote, live.down, snap, onchain);
  if (bad) {
    log('own_outside_envelope', { basket: req.basket, check: bad });
    return no('quotes_unavailable');
  }
  // BasketBook works the down payment out from the principal. It must never be more than the buyer was shown.
  if (live.down > t.downCents * snap.cent) {
    log('down_above_shown', { basket: req.basket, onChain: str(live.down), shownCents: str(t.downCents) });
    return no('quotes_unavailable');
  }
  if (principal < 10n ** BigInt(snap.usdcDecimals) || principal > onchain.maxPrincipal) return no('amount_out_of_range');

  if (!live.feedsLive) return no('price_unavailable');
  if (cfg.maxPoolDiscountBps > 0 && live.poolDiscountBps > cfg.maxPoolDiscountBps) {
    log('pool_below_feed', { basket: req.basket, discountBps: live.poolDiscountBps });
    return poolBelow(cfg.maxPoolDiscountBps, snap.closedNow);
  }
  // openPlan reverts with ShortUnits when a stock costs more than the band above its feed price.
  if (cfg.maxPoolDiscountBps > 0 && live.poolPremiumBps > onchain.bandBps) {
    log('pool_above_band', { basket: req.basket, premiumBps: live.poolPremiumBps, bandBps: onchain.bandBps, closed: snap.closedNow });
    return priceAboveBand(onchain.bandBps, snap.closedNow);
  }
  if (live.capacityLeft < principal) return no('stock_full');

  // openPlan pulls the principal from the funder and the coupons from the treasury; one address pays both.
  const coupons = sum(quote.coupons);
  const oneWallet = getAddress(snap.funder) === getAddress(snap.treasury);
  const fromFunder = oneWallet ? principal + coupons : principal;
  if (live.funderAllowance < fromFunder || live.funderBalance < fromFunder || (!oneWallet && (live.treasuryAllowance < coupons || live.treasuryBalance < coupons))) {
    log('funding_short', {
      principal: str(principal), coupons: str(coupons), oneWallet,
      funderAllowance: str(live.funderAllowance), funderBalance: str(live.funderBalance),
      treasuryAllowance: str(live.treasuryAllowance), treasuryBalance: str(live.treasuryBalance),
    });
    return no('quotes_unavailable');
  }

  const signature = await signer.sign(quote);
  log('basket_quote_signed', { buyer: req.buyer, basket: req.basket, id: onchain.id, principal: str(principal), nonce: str(quote.nonce) });

  return {
    ok: true,
    body: {
      chainId: cfg.chainId,
      basketBook: d.book.address,
      quote: { ...quote, principal: str(principal), fee: str(quote.fee), coupons: quote.coupons.map(str), expiry: str(expiry), nonce: str(quote.nonce) },
      signature,
      /** Pass as openPlan's maxPay: the down payment BasketBook takes plus the fee, in USDC units. */
      maxPay: str(live.down + quote.fee),
      expiresAt: new Date(Number(expiry) * 1000).toISOString(),
      summary: {
        basket: {
          key: listed.key,
          name: listed.name,
          id: onchain.id,
          stocks: listed.tickers.map((symbol, i) => ({ symbol, address: getAddress(tokens[i]) })),
        },
        positionCents: str(t.positionCents),
        downCents: str(t.downCents),
        feeCents: str(t.feeCents),
        payTodayCents: str(t.payTodayCents),
        /** `dueAt` counts from this quote; the plan's own dates count from the block it opens in. */
        instalments: t.instalmentCents.map((amount, i) => ({ number: i + 1, dueAt: signSec + quote.due[i], amountCents: str(amount) })),
        volsAsOf: t.price.volsAsOf,
        flat: t.price.flat,
      },
    },
  };
}
