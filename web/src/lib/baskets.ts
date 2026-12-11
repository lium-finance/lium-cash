import type { Address } from 'viem';
import { useAccount, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { basketBookClientAbi, erc20Abi, feedAbi } from './abi';
import type { MenuTerm } from './hooks';

/** Pooled basket plans (BasketBook): one plan buys every stock of a basket and holds them together until paid. */
export interface Leg { stock: Address; weightBps: number; stockDecimals: number; feedDecimals: number; feed: Address; market: Address }
export interface BasketConfig { enabled: boolean; minDownBps: number; maxPrincipal: bigint; name: string; legs: readonly Leg[] }

export interface BasketPlanView {
  id: bigint;
  owner: Address;
  status: number;
  periods: number;
  paid: number;
  ratePpb: number;
  period: number;
  grace: number;
  basket: number;
  start: bigint;
  balance: bigint;
  instalment: bigint;
  principal: bigint;
  down: bigint;
  fee: bigint;
  /** Locked units of each stock, in the order of the basket's legs. Empty once the plan has ended. */
  units: readonly bigint[];
  nextDue: bigint;
  defaultAt: bigint;
}

/** Interest per 30 days (parts per billion) -> the yearly rate as text: 6,986,301 -> "8.5". */
export function yearlyRate(ratePpb: number): string {
  return ((ratePpb * 365) / 30 / 1e7).toFixed(1).replace(/\.0$/, '');
}

/** The lowest rate a basket offers ("from 8.5% a year"). */
export function lowestRate(terms: MenuTerm[]): number {
  return Math.min(...terms.map((t) => t.ratePpb));
}

/** USDC value (6 decimals) of `units` of a stock at feed price `px` (BasketBook._valueOf). */
export function legValue(units: bigint, px: bigint, leg: Pick<Leg, 'stockDecimals' | 'feedDecimals'>): bigint {
  return (units * px * 1_000_000n) / 10n ** BigInt(leg.stockDecimals + leg.feedDecimals);
}

/**
 * Walking away (BasketBook._close): LIUM takes the same share of every stock, worth what is owed (rounded up),
 * and the buyer keeps the rest. `values` are each stock's USDC value now.
 */
export function basketSplit(units: readonly bigint[], values: readonly bigint[], owed: bigint) {
  const value = values.reduce((a, b) => a + b, 0n);
  const toYou = units.map((u) => (owed >= value ? 0n : u - (u * owed + value - 1n) / value));
  const worth = toYou.reduce((a, u, i) => a + (units[i] === 0n ? 0n : (values[i] * u) / units[i]), 0n);
  return { toYou, worth, value, underwater: owed >= value };
}

export function useBasketPlanIds() {
  const { address } = useAccount();
  return useReadContract({
    address: network.basketBook!, abi: basketBookClientAbi, functionName: 'planIdsOf', args: address ? [address] : undefined,
    query: { enabled: !!address && !!network.basketBook, refetchInterval: 30_000 },
  });
}

export function useBasketPlans(ids: readonly bigint[]) {
  const book = network.basketBook!;
  const q = useReadContracts({
    contracts: ids.flatMap((id) => [
      { address: book, abi: basketBookClientAbi, functionName: 'getPlan' as const, args: [id] as const },
      { address: book, abi: basketBookClientAbi, functionName: 'nextDue' as const, args: [id] as const },
      { address: book, abi: basketBookClientAbi, functionName: 'defaultAt' as const, args: [id] as const },
    ]),
    query: { enabled: ids.length > 0 && !!network.basketBook, refetchInterval: 30_000 },
  });
  const plans: BasketPlanView[] = [];
  ids.forEach((id, i) => {
    const [g, n, d] = [q.data?.[i * 3], q.data?.[i * 3 + 1], q.data?.[i * 3 + 2]];
    if (g?.status !== 'success' || n?.status !== 'success' || d?.status !== 'success') return;
    const p = g.result as Omit<BasketPlanView, 'id' | 'nextDue' | 'defaultAt'>;
    plans.push({ ...p, id, nextDue: n.result as bigint, defaultAt: d.result as bigint });
  });
  return { plans, isLoading: q.isLoading, isError: q.isError, refetch: q.refetch };
}

/**
 * A basket's settings and stocks in BasketBook, the room left under its cap, what LIUM can fund right now, and each
 * stock's live feed price.
 */
export function useBasket(id: number | undefined) {
  const book = network.basketBook!;
  const on = id !== undefined && !!network.basketBook;
  const cfg = useReadContract({ address: book, abi: basketBookClientAbi, functionName: 'getBasket', args: on ? [id] : undefined, query: { enabled: on } });
  const room = useReadContract({ address: book, abi: basketBookClientAbi, functionName: 'capacityLeft', args: on ? [id] : undefined, query: { enabled: on, refetchInterval: 60_000 } });
  // BasketBook takes the funded part of every plan from the funder's wallet, so a plan can be no larger than the
  // USDC there, or than what the funder lets BasketBook take.
  const funder = useReadContract({ address: book, abi: basketBookClientAbi, functionName: 'funder', query: { enabled: !!network.basketBook } });
  const funds = useReadContracts({
    contracts: [
      { address: network.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [funder.data!] },
      { address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: [funder.data!, book] },
    ],
    query: { enabled: !!funder.data, refetchInterval: 60_000 },
  });
  const [held, allowed] = [funds.data?.[0], funds.data?.[1]];
  const funded = held?.status === 'success' && allowed?.status === 'success' ? (held.result < allowed.result ? held.result : allowed.result) : undefined;
  const config = cfg.data as BasketConfig | undefined;
  const legs = config?.legs ?? [];
  const feeds = useReadContracts({
    contracts: legs.map((l) => ({ address: l.feed, abi: feedAbi, functionName: 'latestRoundData' as const })),
    query: { enabled: legs.length > 0, refetchInterval: 30_000 },
  });
  /** One price per stock, or undefined until every feed has answered. */
  const prices = feeds.data?.every((r) => r.status === 'success') ? feeds.data.map((r) => (r.result as readonly bigint[])[1]) : undefined;
  return { config, legs, room: room.data as bigint | undefined, funded, prices };
}
