import type { Address } from 'viem';
import { useAccount, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { feedAbi, planBookClientAbi, STATUS } from './abi';

export interface PlanView {
  id: bigint;
  owner: Address;
  status: number;
  periods: number;
  paid: number;
  ratePpb: number;
  period: number;
  grace: number;
  stock: Address;
  stockDecimals: number;
  feedDecimals: number;
  feed: Address;
  units: bigint;
  balance: bigint;
  instalment: bigint;
  principal: bigint;
  down: bigint;
  start: bigint;
  nextDue: bigint;
  defaultAt: bigint;
}

/** What PlanBook.pay takes next (mirrors PlanBook._pay). */
export function nextPayment(p: Pick<PlanView, 'balance' | 'ratePpb' | 'paid' | 'periods' | 'instalment'>): bigint {
  const interest = (p.balance * BigInt(p.ratePpb)) / 1_000_000_000n;
  if (p.paid + 1 >= p.periods) return p.balance + interest;
  const part = p.instalment - interest;
  return part >= p.balance ? p.balance + interest : p.instalment;
}

/** Owed if paid off now: balance plus this period's interest (PlanBook.payoff / owedNow). */
export function payoffAmount(p: Pick<PlanView, 'balance' | 'ratePpb'>): bigint {
  return p.balance + (p.balance * BigInt(p.ratePpb)) / 1_000_000_000n;
}

export function usePlanIds() {
  const { address } = useAccount();
  return useReadContract({
    address: network.planBook!, abi: planBookClientAbi, functionName: 'planIdsOf', args: address ? [address] : undefined,
    query: { enabled: !!address && !!network.planBook, refetchInterval: 30_000 },
  });
}

export function usePlans(ids: readonly bigint[]) {
  const book = network.planBook!;
  const q = useReadContracts({
    contracts: ids.flatMap((id) => [
      { address: book, abi: planBookClientAbi, functionName: 'getPlan' as const, args: [id] as const },
      { address: book, abi: planBookClientAbi, functionName: 'nextDue' as const, args: [id] as const },
      { address: book, abi: planBookClientAbi, functionName: 'defaultAt' as const, args: [id] as const },
    ]),
    query: { enabled: ids.length > 0, refetchInterval: 30_000 },
  });
  const plans: PlanView[] = [];
  ids.forEach((id, i) => {
    const [g, n, d] = [q.data?.[i * 3], q.data?.[i * 3 + 1], q.data?.[i * 3 + 2]];
    if (g?.status !== 'success' || n?.status !== 'success' || d?.status !== 'success') return;
    const p = g.result as Omit<PlanView, 'id' | 'nextDue' | 'defaultAt'>;
    plans.push({ ...p, id, nextDue: n.result as bigint, defaultAt: d.result as bigint });
  });
  return { plans, isLoading: q.isLoading, isError: q.isError, refetch: q.refetch };
}

export function useFeedPrice(feed?: Address) {
  const r = useReadContract({ address: feed, abi: feedAbi, functionName: 'latestRoundData', query: { enabled: !!feed, refetchInterval: 30_000 } });
  return r.data ? { price: r.data[1], updatedAt: r.data[3] } : undefined;
}

export const isActive = (p: PlanView) => p.status === STATUS.Active;
