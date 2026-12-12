import { concatHex, createPublicClient, encodeFunctionData, erc20Abi, getAddress, http, isAddress, type Address, type Hex, type PublicClient } from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { planBookAbi } from './abi.js';
import { agentBasketPlan, basketPlansReader, type BasketPlans } from './basket-plans.js';
import { builderDataSuffix, txSuffix } from './builder-code.js';
import { ownBasketBook } from './own-deployed.js';
import { paymentSchedule } from './schedule.js';

/**
 * A wallet's plans, read from PlanBook, for the agent links: GET /api/agent/plans, GET /api/agent/calendar and
 * the connector at /api/mcp. Read-only and public: everything here is already on chain. Nothing is signed here.
 */

/** The product's name in everything an agent or a calendar shows (owner's decision, 10 Dec 2026). */
export const BRAND = 'LIUM cash';
/** PlanBook.Status, in the app's words. */
const STATUS = ['none', 'open', 'paid_off', 'ended'] as const;
/** The newest plans of a wallet that are read. */
export const MAX_PLANS = 50;

export interface Usdc {
  address: Address;
  decimals: number;
}

/** One plan as PlanBook holds it, with its two dates and its stock's symbol. */
export interface RawPlan {
  id: bigint;
  owner: Address;
  status: number;
  periods: number;
  paid: number;
  ratePpb: number;
  period: number;
  grace: number;
  stock: Address;
  symbol: string;
  balance: bigint;
  instalment: bigint;
  nextDue: bigint;
  defaultAt: bigint;
}

export interface PlansReader {
  /** A wallet's newest MAX_PLANS plans, newest first, and how many older ones were left out. */
  plansOf(wallet: Address): Promise<{ usdc: Usdc; plans: RawPlan[]; notListed: number }>;
  /** One plan; null when that number was never used (getPlan returns an empty record, it does not revert). */
  plan(id: bigint): Promise<{ usdc: Usdc; plan: RawPlan | null }>;
  /** What the paying wallet holds, and what it already lets PlanBook take. */
  payer(usdc: Address, payer: Address): Promise<{ allowance: bigint; balance: bigint }>;
}

export interface PlansDeps {
  chainId: number;
  planBook: Address;
  reader: PlansReader;
  /** LIUM's Builder Code as a data suffix (builder-code.ts). Set: it ends the data of every prepared transaction. */
  dataSuffix?: Hex;
  /** Basket plans (basket-plans.ts): only where a BasketBook version 2 address is set. */
  baskets?: BasketPlans;
}

/** A raw transaction in the plain shape wallets and wallet services take: exactly these four fields. */
export interface UnsignedTx {
  to: Address;
  data: Hex;
  /** Wei as a decimal string, always "0": payments are in USDC. */
  value: '0';
  chainId: number;
}

/** The transactions that pay one payment, in the order to send them, with one line of plain words for each. */
export interface PaymentSteps {
  steps: string[];
  transactions: UnsignedTx[];
}

export interface Payment {
  number: number;
  /** USDC to the nearest cent, as the app shows it. */
  amount: string;
  /** The exact amount PlanBook takes, in USDC base units. */
  amountUnits: string;
  due: string;
  /** After this moment an unpaid plan can be ended. */
  lastDayToPay: string;
}

export interface AgentPlan {
  id: string;
  stock: { symbol: string; address: Address };
  owner: Address;
  status: (typeof STATUS)[number];
  paymentsMade: number;
  paymentsTotal: number;
  /** Paid-off plans only: the rest was paid in one go before the last scheduled payment. */
  paidOffEarly?: true;
  url: string;
  /** Open plans only: the next payment and the unsigned transactions that pay it. */
  nextPayment?: Payment & { pay: PaymentSteps };
  /** Open plans only: every payment still to come, on schedule, the next one first. */
  paymentsToCome?: Payment[];
}

export const network = (chainId: number) => (chainId === 8453 ? 'Base' : 'Base Sepolia (test network)');
const iso = (sec: bigint) => new Date(Number(sec) * 1000).toISOString();
const planBookOf = (deps: Pick<PlansDeps, 'planBook'>) => ({ address: deps.planBook, name: 'PlanBook' });

/** USDC units to the nearest cent, half up, as the app shows amounts: "112.07". */
export function cents(units: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals);
  const c = (units * 100n + scale / 2n) / scale;
  return `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`;
}

/** Unix seconds as "27 Dec 2026, 00:00 UTC", as the app shows dates. */
export function utc(sec: bigint | number): string {
  const d = new Date(Number(sec) * 1000);
  const day = d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  return `${day}, ${time} UTC`;
}

/**
 * The transactions that pay one payment: a USDC approval to the book for exactly that amount, then the book's pay
 * (PlanBook or BasketBook: both define pay(uint256)). Pass the paying wallet's allowance to leave the approval out
 * when it already covers the amount.
 */
export function paymentTxs(deps: Pick<PlansDeps, 'chainId' | 'dataSuffix'>, book: { address: Address; name: string }, usdc: Usdc, planId: bigint, amount: bigint, allowance?: bigint): PaymentSteps {
  const usd = `$${cents(amount, usdc.decimals)} USDC`;
  // Both contracts ignore bytes after their arguments, so the Builder Code rides at the end of the data.
  const coded = (data: Hex): Hex => (deps.dataSuffix ? concatHex([data, deps.dataSuffix]) : data);
  const approve: UnsignedTx = {
    to: usdc.address,
    data: coded(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [book.address, amount] })),
    value: '0',
    chainId: deps.chainId,
  };
  const pay: UnsignedTx = {
    to: book.address,
    data: coded(encodeFunctionData({ abi: planBookAbi, functionName: 'pay', args: [planId] })),
    value: '0',
    chainId: deps.chainId,
  };
  const approveStep =
    allowance === undefined
      ? `Approve: let ${book.name} take ${usd} from the paying wallet. Skip this when the wallet's USDC allowance for ${book.name} already covers it.`
      : `Approve: let ${book.name} take ${usd} from the paying wallet.`;
  const payStep = `Pay: the next payment of plan ${planId}, ${usd}. Each send pays exactly one payment.`;
  return allowance !== undefined && allowance >= amount
    ? { steps: [payStep], transactions: [pay] }
    : { steps: [approveStep, payStep], transactions: [approve, pay] };
}

/** The payments an open plan still has to make, mirroring PlanBook._pay through paymentSchedule. */
export function paymentsToCome(p: RawPlan): { number: number; amount: bigint; due: bigint; lastDay: bigint }[] {
  if (STATUS[p.status] !== 'open') return [];
  const { payments } = paymentSchedule(p.balance, BigInt(p.ratePpb), p.periods - p.paid, p.instalment);
  return payments.map((amount, i) => {
    const due = p.nextDue + BigInt(i) * BigInt(p.period);
    // The next payment's last day is PlanBook's own figure; later ones follow the same rule (due date plus grace).
    return { number: p.paid + 1 + i, amount, due, lastDay: i === 0 ? p.defaultAt : due + BigInt(p.grace) };
  });
}

export function agentPlan(p: RawPlan, usdc: Usdc, deps: Pick<PlansDeps, 'chainId' | 'planBook'>, origin: string): AgentPlan {
  const status = STATUS[p.status] ?? 'none';
  const plan: AgentPlan = {
    id: p.id.toString(),
    stock: { symbol: p.symbol, address: p.stock },
    owner: p.owner,
    status,
    // PlanBook counts regular payments only: paying off early ends the plan without adding to the count.
    paymentsMade: p.paid,
    paymentsTotal: p.periods,
    ...(status === 'paid_off' && p.paid < p.periods ? { paidOffEarly: true as const } : {}),
    url: `${origin}/plans/${p.id}`,
  };
  const coming = paymentsToCome(p).map((c) => ({
    number: c.number,
    amount: cents(c.amount, usdc.decimals),
    amountUnits: c.amount.toString(),
    due: iso(c.due),
    lastDayToPay: iso(c.lastDay),
  }));
  if (coming.length > 0) {
    plan.nextPayment = { ...coming[0], pay: paymentTxs(deps, planBookOf(deps), usdc, p.id, BigInt(coming[0].amountUnits)) };
    plan.paymentsToCome = coming;
  }
  return plan;
}

/** The body of GET /api/agent/plans, also what the connector's list_plans returns. */
export async function walletPlans(wallet: Address, deps: PlansDeps, origin: string, now: number) {
  const { baskets } = deps;
  const [{ usdc, plans: stock, notListed: stockNotListed }, basket] = await Promise.all([deps.reader.plansOf(wallet), baskets?.reader.plansOf(wallet)]);
  const notListed = stockNotListed + (basket?.notListed ?? 0);
  // Where basket plans are offered, each plan says which book holds it: the two books number their plans apart.
  const plans = baskets
    ? [...stock.map((p) => ({ kind: 'stock' as const, ...agentPlan(p, usdc, deps, origin) })), ...basket!.plans.map((p) => agentBasketPlan(p, basket!.usdc, { ...deps, baskets }, origin))]
    : stock.map((p) => agentPlan(p, usdc, deps, origin));
  return {
    service: BRAND,
    network: { name: network(deps.chainId), chainId: deps.chainId },
    planBook: deps.planBook,
    ...(baskets ? { basketBook: baskets.book } : {}),
    usdc: usdc.address,
    wallet,
    asOf: new Date(now * 1000).toISOString(),
    plans,
    ...(notListed > 0 ? { olderPlansNotListed: notListed } : {}),
    notes: [
      ...(notListed > 0 ? [`Only this wallet's newest ${MAX_PLANS} ${baskets ? 'plans of each kind' : 'plans'} are listed. ${notListed} older ${notListed === 1 ? 'plan is' : 'plans are'} left out and may still be open: read one by its number.`] : []),
      'Payments are never taken automatically. Each open plan lists, under nextPayment.pay, the unsigned transactions that pay its next payment (to, data, value, chainId) in the order to send them; the paying wallet signs and sends them. ' + BRAND + ' never signs or sends anything.',
      "Any wallet can pay a plan's next payment. Each send pays exactly one payment, so never send the pay transaction twice.",
      "Get the person's approval before sending anything, and read the plan again afterwards.",
      'A payment still unpaid after lastDayToPay means the plan can be ended and the stock split at that day\'s price.',
      ...(baskets
        ? [
            'Stock plans and basket plans are numbered apart, so the same number can mean two plans: pass kind ("stock" or "basket") with the number.',
            'A basket plan still unpaid after lastDayToPay can be stopped. The owner keeps the tokens already paid for; the unpaid tokens go to the funder.',
          ]
        : []),
    ],
    more: { calendar: `${origin}/api/agent/calendar?wallet=${wallet}`, connector: `${origin}/api/mcp`, guide: `${origin}/llms.txt` },
  };
}

/** What the connector's prepare_payment returns. */
export async function preparePayment(planId: bigint, payer: Address, deps: PlansDeps, origin: string) {
  const { usdc, plan: raw } = await deps.reader.plan(planId);
  if (!raw) return null;
  const plan = agentPlan(raw, usdc, deps, origin);
  const where = network(deps.chainId);
  if (!plan.nextPayment) {
    const why = plan.status === 'paid_off' ? 'is paid off' : 'has ended';
    return { summary: `Plan ${plan.id} ${why}. There is nothing to pay.`, plan, steps: [] as string[], transactions: [] as UnsignedTx[] };
  }
  const amount = BigInt(plan.nextPayment.amountUnits);
  const { allowance, balance } = await deps.reader.payer(usdc.address, payer);
  const next = plan.nextPayment;
  const pay = paymentTxs(deps, planBookOf(deps), usdc, planId, amount, allowance);
  return {
    summary:
      `Payment ${next.number} of ${plan.paymentsTotal} for the ${plan.stock.symbol} plan ${plan.id} (owner ${plan.owner}): ` +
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

/** Letters, digits, dot, dash and underscore only: the symbol comes from a token and is read out by agents. */
const cleanSymbol = (s: unknown, stock: Address) => (typeof s === 'string' && /^[A-Za-z0-9._-]{1,16}$/.test(s) ? s : `${stock.slice(0, 6)}…${stock.slice(-4)}`);

type PlanStruct = Omit<RawPlan, 'id' | 'symbol' | 'nextDue' | 'defaultAt'>;

export function plansReader(client: PublicClient, book: Address): PlansReader {
  const c = { address: book, abi: planBookAbi } as const;

  /** getPlan, nextDue and defaultAt for each id, then one symbol read per stock. Unused numbers are dropped. */
  async function load(ids: readonly bigint[]): Promise<RawPlan[]> {
    if (ids.length === 0) return [];
    const rows = (await client.multicall({
      allowFailure: false,
      contracts: ids.flatMap((id) => [
        { ...c, functionName: 'getPlan', args: [id] },
        { ...c, functionName: 'nextDue', args: [id] },
        { ...c, functionName: 'defaultAt', args: [id] },
      ]),
    })) as unknown[];
    const found = ids
      .map((id, i) => ({ id, plan: rows[i * 3] as PlanStruct, nextDue: rows[i * 3 + 1] as bigint, defaultAt: rows[i * 3 + 2] as bigint }))
      .filter((r) => r.plan.status !== 0);
    const stocks = [...new Set(found.map((r) => r.plan.stock))];
    const symbols = await client.multicall({ allowFailure: true, contracts: stocks.map((address) => ({ address, abi: erc20Abi, functionName: 'symbol' as const })) });
    const symbolOf = new Map(stocks.map((s, i) => [s, cleanSymbol(symbols[i].result, s)]));
    return found.map(({ id, plan: p, nextDue, defaultAt }) => ({
      id,
      owner: p.owner,
      status: p.status,
      periods: p.periods,
      paid: p.paid,
      ratePpb: p.ratePpb,
      period: p.period,
      grace: p.grace,
      stock: p.stock,
      symbol: symbolOf.get(p.stock)!,
      balance: p.balance,
      instalment: p.instalment,
      nextDue,
      defaultAt,
    }));
  }

  const usdcOf = async (): Promise<Usdc> => {
    const [address, decimals] = await client.multicall({ allowFailure: false, contracts: [{ ...c, functionName: 'usdc' }, { ...c, functionName: 'usdcDecimals' }] });
    return { address, decimals };
  };

  return {
    async plansOf(wallet) {
      const [ids, address, decimals] = await client.multicall({
        allowFailure: false,
        contracts: [{ ...c, functionName: 'planIdsOf', args: [wallet] }, { ...c, functionName: 'usdc' }, { ...c, functionName: 'usdcDecimals' }],
      });
      return { usdc: { address, decimals }, plans: await load(ids.slice(-MAX_PLANS).reverse()), notListed: Math.max(0, ids.length - MAX_PLANS) };
    },
    async plan(id) {
      const [usdc, plans] = await Promise.all([usdcOf(), load([id])]);
      return { usdc, plan: plans[0] ?? null };
    },
    async payer(usdc, payer) {
      const [allowance, balance] = await client.multicall({
        allowFailure: false,
        contracts: [
          { address: usdc, abi: erc20Abi, functionName: 'allowance', args: [payer, book] },
          { address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [payer] },
        ],
      });
      return { allowance, balance };
    },
  };
}

/** Builds the reader from the site's own settings; null when PlanBook is not set. Needs no signer key. */
export function plansFromEnv(env: Record<string, string | undefined> = process.env): PlansDeps | null {
  const planBook = env.PLANBOOK_ADDRESS?.trim() ?? '';
  if (!isAddress(planBook)) return null;
  const mainnet = env.QUOTE_CHAIN_ID?.trim() === '8453';
  const client = createPublicClient({ chain: mainnet ? base : baseSepolia, transport: http(env.QUOTE_RPC_URL?.trim() || undefined, { timeout: 8000 }) }) as PublicClient;
  const deps: PlansDeps = {
    chainId: mainnet ? 8453 : 84532,
    planBook: getAddress(planBook),
    reader: plansReader(client, getAddress(planBook)),
    // The site's own Builder Code: the app reads the same setting when it is built.
    dataSuffix: txSuffix(builderDataSuffix(env.VITE_BUILDER_CODE)),
  };
  const basketBook = ownBasketBook(deps.chainId, env.OWN_BASKET_BOOK_ADDRESS);
  return basketBook ? { ...deps, baskets: { book: basketBook, reader: basketPlansReader(client, basketBook) } } : deps;
}
