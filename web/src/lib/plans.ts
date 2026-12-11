import type { Address } from 'viem';
import { useAccount, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { paymentSchedule } from '../../api/_lib/schedule';
import { erc20Abi, feedAbi, funderAbi, planBookClientAbi, STATUS } from './abi';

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
  fee: bigint;
  startPrice: bigint;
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

/** True when the next payment ends the plan (the last one, or a remainder smaller than the instalment). */
export function isFinalPayment(p: Pick<PlanView, 'balance' | 'ratePpb' | 'paid' | 'periods' | 'instalment'>): boolean {
  const interest = (p.balance * BigInt(p.ratePpb)) / 1_000_000_000n;
  return p.paid + 1 >= p.periods || p.instalment - interest >= p.balance;
}

/** Owed if paid off now: balance plus this period's interest (PlanBook.payoff / owedNow). */
export function payoffAmount(p: Pick<PlanView, 'balance' | 'ratePpb'>): bigint {
  return p.balance + (p.balance * BigInt(p.ratePpb)) / 1_000_000_000n;
}

/** Every payment still to come, on schedule (Paper: "Left to pay"). Paying off early costs less: see payoffAmount. */
export function leftToPay(p: Pick<PlanView, 'balance' | 'ratePpb' | 'paid' | 'periods' | 'instalment'>): bigint {
  if (p.balance === 0n) return 0n;
  return paymentSchedule(p.balance, BigInt(p.ratePpb), p.periods - p.paid, p.instalment).payments.reduce((a, b) => a + b, 0n);
}

/** What the buyer has paid in: the upfront payment (and any fee) plus the payments made so far, on schedule. */
export function paidIn(p: Pick<PlanView, 'down' | 'fee' | 'principal' | 'ratePpb' | 'paid' | 'periods' | 'instalment'>): bigint {
  const made = paymentSchedule(p.principal, BigInt(p.ratePpb), p.periods, p.instalment).payments.slice(0, p.paid);
  return p.down + p.fee + made.reduce((a, b) => a + b, 0n);
}

/** Units split at `px` (feed decimals fd): LIUM takes stock worth what is owed (rounded up), the buyer the rest. */
export function walkAwaySplit(p: Pick<PlanView, 'units' | 'stockDecimals' | 'feedDecimals'>, owed: bigint, px: bigint) {
  const num = owed * 10n ** BigInt(p.stockDecimals + p.feedDecimals);
  const den = px * 1_000_000n;
  let toLium = (num + den - 1n) / den;
  if (toLium > p.units) toLium = p.units;
  const toYou = p.units - toLium;
  const worth = (toYou * px * 1_000_000n) / 10n ** BigInt(p.stockDecimals + p.feedDecimals);
  return { toLium, toYou, worth, underwater: toYou === 0n };
}

/**
 * What LIUM can fund in one new plan on `book` right now, in USDC units: the book takes the funded part of every plan
 * from the funder's wallet, so it is the USDC there, up to what the funder lets the book take. Undefined until read.
 */
export function useFunded(book: Address | null): bigint | undefined {
  const funder = useReadContract({ address: book ?? undefined, abi: funderAbi, functionName: 'funder', query: { enabled: !!book } });
  const funds = useReadContracts({
    contracts: [
      { address: network.usdc, abi: erc20Abi, functionName: 'balanceOf', args: [funder.data!] },
      { address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: [funder.data!, book!] },
    ],
    query: { enabled: !!funder.data && !!book, refetchInterval: 60_000 },
  });
  const [held, allowed] = [funds.data?.[0], funds.data?.[1]];
  if (held?.status !== 'success' || allowed?.status !== 'success') return undefined;
  return held.result < allowed.result ? held.result : allowed.result;
}

/** The smaller of the room under a cap and what LIUM can fund; either may still be loading. */
export function fundedRoom(room: bigint | undefined, funded: bigint | undefined): bigint | undefined {
  return room !== undefined && funded !== undefined && funded < room ? funded : room ?? funded;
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
