import { erc20Abi, getAddress, isAddress, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { PriceUnavailable, poolDiscountBps, priceErrorOr, type BookSnapshot, type LiveFigures } from './chain.js';
import { findBasketTerm, menuAge, type Menu } from './menu.js';
import { outsideEnvelope, refuse, type Granted, type QuoteDeps, type Refusal } from './quote.js';
import { paymentSchedule } from './schedule.js';

/**
 * Pooled basket plans (BasketBook): one plan buys every stock of a basket and holds them together until it is paid.
 * The quote path is the stock one (quote.ts) with a basket id in place of the stock, and a down payment the buyer
 * picks from the menu. api-tests/basket.test.ts checks the ABI and the signed type against the compiled contract.
 */
export const basketBookAbi = parseAbi([
  'struct Leg { address stock; uint16 weightBps; uint8 stockDecimals; uint8 feedDecimals; address feed; address market; }',
  'struct Basket { bool enabled; uint16 minDownBps; uint16 bandBps; uint32 maxFeedAge; uint128 maxPrincipal; uint128 maxOpen; string name; Leg[] legs; }',
  'struct Terms { uint16 minPeriods; uint16 maxPeriods; uint32 minPeriod; uint32 maxPeriod; uint32 minGrace; uint32 maxGrace; uint32 minRatePpb; uint32 maxRatePpb; uint16 maxFeeBps; }',
  'struct Quote { address buyer; uint32 basket; uint128 principal; uint16 downBps; uint32 ratePpb; uint16 feeBps; uint16 periods; uint32 period; uint32 grace; uint64 expiry; uint256 nonce; }',
  'function quoteSigner() view returns (address)',
  'function funder() view returns (address)',
  'function usdc() view returns (address)',
  'function usdcDecimals() view returns (uint8)',
  'function paused() view returns (bool)',
  'function marketClosed(uint256 t) view returns (bool)',
  'function registryPaused(uint32 basket) view returns (bool)',
  'function capacityLeft(uint32 basket) view returns (uint256)',
  'function getBasket(uint32 id) view returns (Basket)',
  'function terms() view returns (Terms)',
  'function quoteDown(uint256 principal, uint256 downBps) pure returns (uint256)',
  'function quoteFee(uint256 principal, uint256 downBps, uint256 feeBps) pure returns (uint256)',
  'function instalmentFor(uint256 principal, uint256 ratePpb, uint256 periods) view returns (uint256)',
  'function hashQuote(Quote q) view returns (bytes32)',
  'function MAX_DOWN_BPS() view returns (uint256)',
]);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)']);

/** EIP-712 type of a BasketBook quote. Must match BasketBook.QUOTE_TYPEHASH. */
export const basketQuoteTypes = {
  Quote: [
    { name: 'buyer', type: 'address' },
    { name: 'basket', type: 'uint32' },
    { name: 'principal', type: 'uint128' },
    { name: 'downBps', type: 'uint16' },
    { name: 'ratePpb', type: 'uint32' },
    { name: 'feeBps', type: 'uint16' },
    { name: 'periods', type: 'uint16' },
    { name: 'period', type: 'uint32' },
    { name: 'grace', type: 'uint32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

/** The EIP-712 message BasketBook.openPlan checks. */
export interface BasketQuote {
  buyer: Address;
  basket: number;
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

export interface BasketSigner {
  address: Address;
  sign(q: BasketQuote): Promise<Hex>;
}

/** BasketBook's EIP-712 domain: name "BasketBook", version "1", bound to the chain and the contract. */
export function basketQuoteDomain(chainId: number, basketBook: Address) {
  return { name: 'BasketBook', version: '1', chainId, verifyingContract: basketBook } as const;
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

/** BookReader (chain.ts) for a basket: `snapshot.stock` holds the basket's limits. */
export interface BasketReader {
  snapshot(basket: number, now: bigint, expiry: bigint): Promise<BookSnapshot>;
  live(args: { snap: BookSnapshot; basket: number; principal: bigint; downBps: number; feeBps: number; ratePpb: number; periods: number; poolCheck: boolean }): Promise<LiveFigures>;
}

export function basketBookReader(client: PublicClient, book: Address): BasketReader {
  const c = { address: book, abi: basketBookAbi } as const;
  return {
    async snapshot(basket, now, expiry) {
      const [quoteSigner, funder, usdc, usdcDecimals, maxDownBps, paused, closedNow, closedAtExpiry, registryPaused, b, t] = await client.multicall({
        allowFailure: false,
        contracts: [
          { ...c, functionName: 'quoteSigner' },
          { ...c, functionName: 'funder' },
          { ...c, functionName: 'usdc' },
          { ...c, functionName: 'usdcDecimals' },
          { ...c, functionName: 'MAX_DOWN_BPS' },
          { ...c, functionName: 'paused' },
          { ...c, functionName: 'marketClosed', args: [now] },
          { ...c, functionName: 'marketClosed', args: [expiry] },
          { ...c, functionName: 'registryPaused', args: [basket] },
          { ...c, functionName: 'getBasket', args: [basket] },
          { ...c, functionName: 'terms' },
        ],
      });
      return {
        quoteSigner,
        funder,
        usdc,
        usdcDecimals,
        maxDownBps: Number(maxDownBps),
        paused,
        closedNow,
        closedAtExpiry,
        registryPaused,
        stock: { enabled: b.enabled, minDownBps: b.minDownBps, bandBps: b.bandBps, maxPrincipal: b.maxPrincipal, maxOpen: b.maxOpen },
        terms: { ...t },
      };
    },

    async live({ snap, basket, principal, downBps, feeBps, ratePpb, periods, poolCheck }) {
      const results = await client.multicall({
        allowFailure: true,
        contracts: [
          { ...c, functionName: 'capacityLeft', args: [basket] },
          { ...c, functionName: 'quoteDown', args: [principal, BigInt(downBps)] },
          { ...c, functionName: 'quoteFee', args: [principal, BigInt(downBps), BigInt(feeBps)] },
          { ...c, functionName: 'instalmentFor', args: [principal, BigInt(ratePpb), BigInt(periods)] },
          { address: snap.usdc, abi: erc20Abi, functionName: 'allowance', args: [snap.funder, book] },
          { address: snap.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [snap.funder] },
        ],
      });
      for (const r of results) {
        if (r.status === 'failure') throw priceErrorOr(r.error);
      }
      const [capacityLeft, down, fee, instalment, funderAllowance, funderBalance] = results.map((r) => r.result as bigint);
      // BasketBook.capacityLeft reads no price, so check every stock's feed the way openPlan will (_answer).
      const b = await client.readContract({ ...c, functionName: 'getBasket', args: [basket] });
      const feeds = await client.multicall({
        allowFailure: true,
        contracts: b.legs.map((l) => ({ address: l.feed, abi: feedAbi, functionName: 'latestRoundData' as const })),
      });
      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      for (const f of feeds) {
        if (f.status === 'failure') throw new PriceUnavailable('feed');
        const [, answer, , updatedAt] = f.result;
        if (answer <= 0n || updatedAt > nowSec + 60n || nowSec - updatedAt > BigInt(b.maxFeedAge)) throw new PriceUnavailable('StalePrice');
      }
      const discount = poolCheck ? await poolDiscountBps(client, b.legs, snap.usdcDecimals) : 0;
      return { capacityLeft, down, fee, instalment, funderAllowance, funderBalance, poolDiscountBps: discount };
    },
  };
}

/** The stock path's dependencies, with BasketBook's reader and signer. */
export interface BasketQuoteDeps extends Omit<QuoteDeps, 'book' | 'signer'> {
  basketBook: Address;
  book: BasketReader;
  signer: BasketSigner;
}

export interface BasketQuoteRequest {
  buyer: Address;
  basket: number;
  amountCents: bigint;
  periods: number;
  downBps: number;
  invite?: string;
}

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Parses the POST body: { buyer, basket: 1, amountUsd: "1000" | "250.50", periods: 3 | 6, downBps: 2500, invite? }. */
export function parseBasketRequest(raw: unknown): BasketQuoteRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.buyer !== 'string' || !isAddress(r.buyer)) return null;
  if (!isInt(r.basket, 1, 2 ** 32 - 1) || !isInt(r.periods, 1, 24) || !isInt(r.downBps, 1, 9000)) return null;
  if (typeof r.amountUsd !== 'string' || !/^\d{1,7}(\.\d{1,2})?$/.test(r.amountUsd)) return null;
  if (r.invite !== undefined && r.invite !== null && typeof r.invite !== 'string') return null;
  const [whole, frac = ''] = r.amountUsd.split('.');
  return {
    buyer: getAddress(r.buyer),
    basket: r.basket,
    amountCents: BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0')),
    periods: r.periods,
    downBps: r.downBps,
    invite: typeof r.invite === 'string' ? r.invite : undefined,
  };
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

const BPS = 10_000n;
const str = (x: bigint) => x.toString();

/**
 * makeQuote (quote.ts) for a basket: the same refusals in the same order, then a quote signed for BasketBook.
 * Fails closed: any error reading the menu, the chain, the attestations or the invite store refuses the quote.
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

  let menu: Menu;
  try {
    menu = await d.loadMenu();
  } catch (e) {
    log('menu_error', { error: String(e) });
    return no('prices_unavailable');
  }
  const nowSec = d.now();
  const age = menuAge(menu, nowSec);
  if (menu.chainId !== cfg.chainId || age > cfg.menuMaxAge || age < -300) {
    log('menu_rejected', { chainId: menu.chainId, age });
    return no('prices_unavailable');
  }
  const found = findBasketTerm(menu, req.basket, req.periods, req.downBps);
  if (!found) return no('not_offered');
  const { term } = found;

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

  // Read the clock again: the checks above can take seconds, and the quote's lifetime starts when it is signed.
  const signSec = d.now();
  const expiry = BigInt(signSec + cfg.quoteTtl);
  let snap: BookSnapshot;
  try {
    snap = await d.book.snapshot(req.basket, BigInt(signSec), expiry);
  } catch (e) {
    log('chain_error', { step: 'snapshot', error: String(e) });
    return no('quotes_unavailable');
  }
  if (getAddress(snap.quoteSigner) !== getAddress(d.signer.address)) {
    log('signer_mismatch', { onChain: snap.quoteSigner, ours: d.signer.address });
    return no('quotes_unavailable');
  }
  if (snap.paused) return no('paused');
  if (snap.closedNow || snap.closedAtExpiry) return no('market_closed');
  if (!snap.stock.enabled) return no('not_offered');
  if (snap.registryPaused) return no('corporate_action');
  const bad = outsideEnvelope(term, snap, cfg);
  if (bad) {
    log('menu_outside_envelope', { basket: req.basket, periods: req.periods, downBps: req.downBps, check: bad });
    return no('quotes_unavailable');
  }

  // The position is principal plus down payment; the principal is the part LIUM pays.
  const unitsPerCent = 10n ** BigInt(Math.max(snap.usdcDecimals - 2, 0));
  const position = req.amountCents * unitsPerCent;
  const principal = (position * (BPS - BigInt(term.downBps))) / BPS;
  if (principal < 10n ** BigInt(snap.usdcDecimals) || principal > snap.stock.maxPrincipal) return no('amount_out_of_range');

  let live;
  try {
    live = await d.book.live({ snap, basket: req.basket, principal, downBps: term.downBps, feeBps: term.feeBps, ratePpb: term.ratePpb, periods: term.periods, poolCheck: cfg.maxPoolDiscountBps > 0 });
  } catch (e) {
    if (e instanceof PriceUnavailable) return no('price_unavailable');
    log('chain_error', { step: 'live', error: String(e) });
    return no('quotes_unavailable');
  }
  if (cfg.maxPoolDiscountBps > 0 && live.poolDiscountBps > cfg.maxPoolDiscountBps) {
    log('pool_below_feed', { basket: req.basket, discountBps: live.poolDiscountBps });
    return no('price_unavailable');
  }
  if (live.capacityLeft < principal) return no('stock_full');
  if (live.funderAllowance < principal || live.funderBalance < principal) {
    log('funding_short', { principal: str(principal), allowance: str(live.funderAllowance), balance: str(live.funderBalance) });
    return no('quotes_unavailable');
  }

  const quote: BasketQuote = {
    buyer: req.buyer,
    basket: req.basket,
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
  log('basket_quote_signed', { buyer: req.buyer, basket: req.basket, principal: str(principal), periods: term.periods, nonce: str(quote.nonce) });

  return {
    ok: true,
    body: {
      chainId: cfg.chainId,
      basketBook: d.basketBook,
      quote: { ...quote, principal: str(principal), expiry: str(expiry), nonce: str(quote.nonce) },
      signature,
      /** Pass as openPlan's maxPay: the down payment plus any opening fee, in USDC units. */
      maxPay: str(payToday),
      expiresAt: new Date(Number(expiry) * 1000).toISOString(),
      summary: {
        symbol: found.basket.name,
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
