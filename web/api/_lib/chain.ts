import { BaseError, ContractFunctionRevertedError, erc20Abi, type Address, type PublicClient } from 'viem';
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
}

/** Raised when PlanBook cannot price the stock right now (stale or bad feed, sequencer down, market closed). */
export class PriceUnavailable extends Error {}

export interface BookReader {
  snapshot(stock: Address, now: bigint, expiry: bigint): Promise<BookSnapshot>;
  live(args: { snap: BookSnapshot; stock: Address; principal: bigint; downBps: number; feeBps: number; ratePpb: number; periods: number }): Promise<LiveFigures>;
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

    async live({ snap, stock, principal, downBps, feeBps, ratePpb, periods }) {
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
      return { capacityLeft, down, fee, instalment, funderAllowance, funderBalance };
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
