import { BaseError, ContractFunctionRevertedError, erc20Abi, parseAbi, type Address, type PublicClient } from 'viem';
import { planBookAbi } from './abi.js';

export interface StockConfig {
  enabled: boolean;
  minDownBps: number;
  bandBps: number;
  maxPrincipal: bigint;
  maxOpen: bigint;
}

export interface Terms {
  minPeriods: number;
  maxPeriods: number;
  minPeriod: number;
  maxPeriod: number;
  minGrace: number;
  maxGrace: number;
  minRatePpb: number;
  maxRatePpb: number;
  maxFeeBps: number;
}

export interface BookSnapshot {
  quoteSigner: Address;
  funder: Address;
  usdc: Address;
  usdcDecimals: number;
  maxDownBps: number;
  paused: boolean;
  closedNow: boolean;
  closedAtExpiry: boolean;
  registryPaused: boolean;
  stock: StockConfig;
  terms: Terms;
}

export interface LiveFigures {
  capacityLeft: bigint;
  down: bigint;
  fee: bigint;
  instalment: bigint;
  funderAllowance: bigint;
  funderBalance: bigint;
  /** How far the pool's price sits below the feed's, in basis points; the largest across a basket's stocks. 0 when not below. */
  poolDiscountBps: number;
}

const poolAbi = parseAbi([
  'struct Route { address pool; int24 tickSpacing; bool usdcIsToken0; }',
  'function routeOf(address stock) view returns (Route)',
  'function slot0() view returns (uint160, int24 tick, uint16, uint16, uint16, bool)',
  'function latestRoundData() view returns (uint80, int256 answer, uint256, uint256, uint80)',
]);

export interface PricedStock { stock: Address; feed: Address; market: Address; stockDecimals: number; feedDecimals: number }

type PoolVsFeed = { tick: number; usdcIsToken0: boolean; stockDecimals: number; usdcDecimals: number; answer: bigint; feedDecimals: number };

/** The pool's spot price divided by the feed's. */
function poolOverFeed(o: PoolVsFeed): number {
  // A Slipstream tick is log base 1.0001 of token1 per token0, in raw units.
  const usdcPerUnit = 1.0001 ** (o.usdcIsToken0 ? -o.tick : o.tick);
  const pool = usdcPerUnit * 10 ** (o.stockDecimals - o.usdcDecimals);
  const feed = Number(o.answer) / 10 ** o.feedDecimals;
  return pool / feed;
}

/** The pool's spot price as a discount to the feed's, in basis points (0 when the pool is not cheaper). */
export function discountBps(o: PoolVsFeed): number {
  return Math.max(0, Math.round((1 - poolOverFeed(o)) * 10_000));
}

/** The pool's spot price as a premium over the feed's, in basis points (0 when the pool is not dearer). */
export function premiumBps(o: PoolVsFeed): number {
  return Math.max(0, Math.round((poolOverFeed(o) - 1) * 10_000));
}

/**
 * The largest pool-below-feed discount across `stocks`. A buyer who opens while the pool is cheaper than the feed and
 * walks away at once leaves LIUM selling below what it funded, so the quote service refuses past a limit.
 */
export async function poolDiscountBps(client: PublicClient, stocks: readonly PricedStock[], usdcDecimals: number): Promise<number> {
  return (await poolGapsBps(client, stocks, usdcDecimals)).discountBps;
}

/**
 * The largest pool-below-feed discount and the largest pool-above-feed premium across `stocks`, from the same reads.
 * BasketBook refuses a purchase whose pool price is more than its band above the feed (ShortUnits).
 */
export async function poolGapsBps(client: PublicClient, stocks: readonly PricedStock[], usdcDecimals: number): Promise<{ discountBps: number; premiumBps: number }> {
  const first = await client.multicall({
    allowFailure: false,
    contracts: stocks.flatMap((s) => [
      { address: s.market, abi: poolAbi, functionName: 'routeOf', args: [s.stock] } as const,
      { address: s.feed, abi: poolAbi, functionName: 'latestRoundData' } as const,
    ]),
  });
  const routes = stocks.map((_, i) => first[2 * i] as { pool: Address; usdcIsToken0: boolean });
  const slots = await client.multicall({
    allowFailure: false,
    contracts: routes.map((r) => ({ address: r.pool, abi: poolAbi, functionName: 'slot0' } as const)),
  });
  const each: PoolVsFeed[] = stocks.map((s, i) => ({
    tick: slots[i][1], usdcIsToken0: routes[i].usdcIsToken0, stockDecimals: s.stockDecimals, usdcDecimals,
    answer: (first[2 * i + 1] as readonly [bigint, bigint, bigint, bigint, bigint])[1], feedDecimals: s.feedDecimals,
  }));
  return { discountBps: Math.max(...each.map(discountBps)), premiumBps: Math.max(...each.map(premiumBps)) };
}

/** Raised when PlanBook cannot price the stock right now (stale or bad feed, sequencer down, market closed). */
export class PriceUnavailable extends Error {}

export interface BookReader {
  snapshot(stock: Address, now: bigint, expiry: bigint): Promise<BookSnapshot>;
  live(args: { snap: BookSnapshot; stock: Address; principal: bigint; downBps: number; feeBps: number; ratePpb: number; periods: number; poolCheck: boolean }): Promise<LiveFigures>;
}

const PRICE_ERRORS = new Set(['StalePrice', 'BadPrice', 'SequencerDown', 'MarketClosed']);

export function planBookReader(client: PublicClient, book: Address): BookReader {
  const c = { address: book, abi: planBookAbi } as const;
  return {
    async snapshot(stock, now, expiry) {
      const [quoteSigner, funder, usdc, usdcDecimals, maxDownBps, paused, closedNow, closedAtExpiry, registryPaused, sc, t] = await client.multicall({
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
          { ...c, functionName: 'registryPaused', args: [stock] },
          { ...c, functionName: 'stockConfig', args: [stock] },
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
        stock: { enabled: sc.enabled, minDownBps: sc.minDownBps, bandBps: sc.bandBps, maxPrincipal: sc.maxPrincipal, maxOpen: sc.maxOpen },
        terms: { ...t },
      };
    },

    async live({ snap, stock, principal, downBps, feeBps, ratePpb, periods, poolCheck }) {
      // allowFailure: true keeps each call's own revert reason (capacityLeft reverts while the price is not live).
      const results = await client.multicall({
        allowFailure: true,
        contracts: [
          { ...c, functionName: 'capacityLeft', args: [stock] },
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
      let discount = 0;
      if (poolCheck) {
        const sc = await client.readContract({ ...c, functionName: 'stockConfig', args: [stock] });
        discount = await poolDiscountBps(client, [{ stock, feed: sc.feed, market: sc.market, stockDecimals: sc.stockDecimals, feedDecimals: sc.feedDecimals }], snap.usdcDecimals);
      }
      return { capacityLeft, down, fee, instalment, funderAllowance, funderBalance, poolDiscountBps: discount };
    },
  };
}

export function priceErrorOr(e: Error): Error {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError && PRICE_ERRORS.has(revert.data?.errorName ?? '')) {
      return new PriceUnavailable(revert.data?.errorName);
    }
  }
  return e;
}
