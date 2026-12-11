import { erc20Abi, getAddress, type Address, type PublicClient } from 'viem';
import { basketBookAbi } from './basket.js';
import { OWN_TOKENS } from './own-pricing.js';
import { BRAND, cents, MAX_PLANS, network, paymentTxs, utc, type Payment, type PaymentSteps, type PlansDeps, type PlansReader, type Usdc } from './plans.js';

/**
 * A wallet's basket plans, read from BasketBook version 2, for the agent links next to the stock plans in plans.ts.
 * Only where a BasketBook version 2 address is set (own-deployed.ts). Read-only; nothing is signed here.
 */

/** BasketBook.Status, in the app's words. */
const STATUS = ['none', 'open', 'paid_off', 'stopped'] as const;
const KEEP_RULE = 'If the owner stops this plan, they keep the tokens already paid for and owe nothing more. The unpaid tokens go to the funder.';

/** One plan as BasketBook holds it, with its basket's name and stocks, its two dates and the next payment's amount. */
export interface RawBasketPlan {
  id: bigint;
  owner: Address;
  status: number;
  periods: number;
  paid: number;
  grace: number;
  start: bigint;
  /** Due dates as seconds after start, one per payment. */
  due: readonly number[];
  balance: bigint;
  instalment: bigint;
  basketName: string;
  stocks: Address[];
  /** BasketBook.nextPayment: what the next pay takes. Zero when the plan is not open. */
  nextAmount: bigint;
  nextDue: bigint;
  defaultAt: bigint;
}

export interface BasketPlansReader {
  plansOf(wallet: Address): Promise<{ usdc: Usdc; plans: RawBasketPlan[]; notListed: number }>;
  plan(id: bigint): Promise<{ usdc: Usdc; plan: RawBasketPlan | null }>;
  /** What the paying wallet holds, and what it already lets BasketBook take. */
  payer: PlansReader['payer'];
}

/** BasketBook version 2 and its reader. */
export interface BasketPlans {
  book: Address;
  reader: BasketPlansReader;
}

export interface AgentBasketPlan {
  id: string;
  kind: 'basket';
  basket: { name: string; tickers: string[] };
  owner: Address;
  status: (typeof STATUS)[number];
  paymentsMade: number;
  paymentsTotal: number;
  url: string;
  /** Open plans only: the next payment and the unsigned transactions that pay it. */
  nextPayment?: Payment & { pay: PaymentSteps };
  /** Open plans only: every payment still to come, on schedule, the next one first. */
  paymentsToCome?: Payment[];
  /** Open plans only: what stopping means. */
  keepRule?: string;
}

const iso = (sec: bigint) => new Date(Number(sec) * 1000).toISOString();
const book = (address: Address) => ({ address, name: 'BasketBook' });

/**
 * The payments an open basket plan still has to make, as the app's planSchedule lists them: each is the instalment,
 * and the one that ends the plan is whatever is left. The next amount is BasketBook's own figure.
 */
export function basketPaymentsToCome(p: RawBasketPlan): { number: number; amount: bigint; due: bigint; lastDay: bigint }[] {
  if (STATUS[p.status] !== 'open') return [];
  const out: { number: number; amount: bigint; due: bigint; lastDay: bigint }[] = [];
  let left = p.balance;
  for (let i = p.paid; i < p.periods && left > 0n; i++) {
    const amount = i === p.paid ? p.nextAmount : i + 1 >= p.periods || p.instalment >= left ? left : p.instalment;
    const due = p.start + BigInt(p.due[i] ?? 0);
    left -= amount;
    out.push({ number: i + 1, amount, due, lastDay: i === p.paid ? p.defaultAt : due + BigInt(p.grace) });
  }
  return out;
}

export function agentBasketPlan(p: RawBasketPlan, usdc: Usdc, deps: Pick<PlansDeps, 'chainId' | 'dataSuffix'> & { baskets: Pick<BasketPlans, 'book'> }, origin: string): AgentBasketPlan {
  const tickerOf = new Map(Object.entries(OWN_TOKENS[deps.chainId] ?? {}).map(([t, a]) => [a.toLowerCase(), t]));
  const plan: AgentBasketPlan = {
    id: p.id.toString(),
    kind: 'basket',
    basket: { name: p.basketName, tickers: p.stocks.map((s) => tickerOf.get(s.toLowerCase()) ?? s) },
    owner: p.owner,
    status: STATUS[p.status] ?? 'none',
    paymentsMade: p.paid,
    paymentsTotal: p.periods,
    url: `${origin}/plans/basket/${p.id}`,
  };
  const coming = basketPaymentsToCome(p).map((c) => ({
    number: c.number,
    amount: cents(c.amount, usdc.decimals),
    amountUnits: c.amount.toString(),
    due: iso(c.due),
    lastDayToPay: iso(c.lastDay),
  }));
  if (coming.length > 0) {
    plan.nextPayment = { ...coming[0], pay: paymentTxs(deps, book(deps.baskets.book), usdc, p.id, p.nextAmount) };
    plan.paymentsToCome = coming;
    plan.keepRule = KEEP_RULE;
  }
  return plan;
}

/** What the connector's prepare_payment returns for a basket plan; a refusal in plain words when it is not open. */
export async function prepareBasketPayment(planId: bigint, payer: Address, deps: PlansDeps & { baskets: BasketPlans }, origin: string) {
  const { usdc, plan: raw } = await deps.baskets.reader.plan(planId);
  if (!raw) return null;
  const plan = agentBasketPlan(raw, usdc, deps, origin);
  const where = network(deps.chainId);
  if (!plan.nextPayment) return `Basket plan ${plan.id} ${plan.status === 'paid_off' ? 'is paid off' : 'has stopped'}. There is nothing to pay.`;
  const next = plan.nextPayment;
  const amount = raw.nextAmount;
  const { allowance, balance } = await deps.baskets.reader.payer(usdc.address, payer);
  const pay = paymentTxs(deps, book(deps.baskets.book), usdc, planId, amount, allowance);
  return {
    summary:
      `Payment ${next.number} of ${plan.paymentsTotal} for the ${plan.basket.name} basket plan ${plan.id} (owner ${plan.owner}): ` +
      `$${next.amount} USDC, due ${utc(raw.nextDue)}, on ${where}.`,
    plan,
    payer: { address: payer, usdcBalance: cents(balance, usdc.decimals), hasEnough: balance >= amount, allowanceCoversIt: allowance >= amount },
    steps: pay.steps,
    transactions: pay.transactions,
    rules: [
      "Get the person's approval first: show them the amount, the plan, its owner and the paying wallet.",
      `Send the transactions in order from ${payer} on ${where} (chain id ${deps.chainId}). ${BRAND} never signs or sends anything.`,
      `Right before sending, read the plan again. If paymentsMade is no longer ${next.number - 1}, stop: someone has already paid this payment, and the pay transaction would pay the one after it.`,
      'Each send of the pay transaction pays exactly one payment. Do not send it twice.',
      `Afterwards read the plan again: paymentsMade should be ${next.number}.`,
      ...(balance >= amount ? [] : [`The paying wallet holds $${cents(balance, usdc.decimals)} USDC, less than the payment. The payment would fail until it holds more.`]),
    ],
  };
}

type PlanStruct = { owner: Address; status: number; periods: number; paid: number; grace: number; basket: number; start: bigint; balance: bigint; instalment: bigint; due: readonly number[] };
type BasketStruct = { name: string; legs: readonly { stock: Address }[] };

export function basketPlansReader(client: PublicClient, address: Address): BasketPlansReader {
  const c = { address, abi: basketBookAbi } as const;

  /** getPlan, nextDue, defaultAt and nextPayment for each id, then one getBasket per basket. Unused numbers are dropped. */
  async function load(ids: readonly bigint[]): Promise<RawBasketPlan[]> {
    if (ids.length === 0) return [];
    const rows = (await client.multicall({
      allowFailure: false,
      contracts: ids.flatMap((id) => [
        { ...c, functionName: 'getPlan', args: [id] },
        { ...c, functionName: 'nextDue', args: [id] },
        { ...c, functionName: 'defaultAt', args: [id] },
        { ...c, functionName: 'nextPayment', args: [id] },
      ]),
    })) as unknown[];
    const found = ids
      .map((id, i) => ({ id, plan: rows[i * 4] as PlanStruct, nextDue: rows[i * 4 + 1] as bigint, defaultAt: rows[i * 4 + 2] as bigint, nextAmount: rows[i * 4 + 3] as bigint }))
      .filter((r) => r.plan.status !== 0);
    const basketIds = [...new Set(found.map((r) => r.plan.basket))];
    const baskets = (await client.multicall({ allowFailure: false, contracts: basketIds.map((id) => ({ ...c, functionName: 'getBasket' as const, args: [id] })) })) as unknown as BasketStruct[];
    const basketOf = new Map(basketIds.map((id, i) => [id, baskets[i]]));
    return found.map(({ id, plan: p, nextDue, defaultAt, nextAmount }) => ({
      id,
      owner: p.owner,
      status: p.status,
      periods: p.periods,
      paid: p.paid,
      grace: p.grace,
      start: BigInt(p.start),
      due: p.due,
      balance: p.balance,
      instalment: p.instalment,
      basketName: basketOf.get(p.basket)!.name,
      stocks: basketOf.get(p.basket)!.legs.map((l) => getAddress(l.stock)),
      nextAmount,
      nextDue,
      defaultAt,
    }));
  }

  const usdcOf = async (): Promise<Usdc> => {
    const [usdc, decimals] = await client.multicall({ allowFailure: false, contracts: [{ ...c, functionName: 'usdc' }, { ...c, functionName: 'usdcDecimals' }] });
    return { address: usdc, decimals };
  };

  return {
    async plansOf(wallet) {
      const [ids, usdc, decimals] = await client.multicall({
        allowFailure: false,
        contracts: [{ ...c, functionName: 'planIdsOf', args: [wallet] }, { ...c, functionName: 'usdc' }, { ...c, functionName: 'usdcDecimals' }],
      });
      return { usdc: { address: usdc, decimals }, plans: await load(ids.slice(-MAX_PLANS).reverse()), notListed: Math.max(0, ids.length - MAX_PLANS) };
    },
    async plan(id) {
      const [usdc, plans] = await Promise.all([usdcOf(), load([id])]);
      return { usdc, plan: plans[0] ?? null };
    },
    async payer(usdc, payer) {
      const [allowance, balance] = await client.multicall({
        allowFailure: false,
        contracts: [
          { address: usdc, abi: erc20Abi, functionName: 'allowance', args: [payer, address] },
          { address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [payer] },
        ],
      });
      return { allowance, balance };
    },
  };
}
