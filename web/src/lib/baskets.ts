import { keepPreviousData } from '@tanstack/react-query';
import { encodeFunctionData, getAddress, multicall3Abi, type Address, type Hex } from 'viem';
import { useAccount, useReadContract, useReadContracts } from 'wagmi';
import { findOnchainBasket, OWN_BASKETS, OWN_TOKENS, priceBasket, type OnchainBasket, type OwnBasket, type OwnPrice, type OwnTerms } from '../../api/_lib/own-pricing';
import { MAX_POSITION_CENTS, MIN_POSITION_CENTS, network } from '../config';
import { BASKET_STATUS, basketBookClientAbi } from './abi';
import { amountError, amountLimits, UNITS_PER_CENT, type Limits } from './amount';
import { short } from './format';
import type { MenuTerm } from './hooks';
import { useFunded } from './plans';
import { feeLine, feeText, type TxCall } from './tx';

/**
 * LIUM cash baskets (BasketBook version 2 or 3): 25% down, three fixed payments, no interest, a fee on top of the down
 * payment. Keep rule: a buyer who stops keeps the tokens already paid for and owes nothing more.
 * Every price comes from api/_lib/own-pricing; every figure of an open plan comes from the contract.
 */

/** Shown on the basket set-up screen and the basket plan screen. */
export const DISCLOSURE = 'Stock tokens are not shares and give no shareholder rights. Not offered in the United States or the United Kingdom. This is not financial advice.';

// ------------------------------------------------------------------ single-stock rates (PlanBook plans charge interest)

/** Interest per 30 days (parts per billion) -> the yearly rate as text: 6,986,301 -> "8.5". */
export function yearlyRate(ratePpb: number): string {
  return ((ratePpb * 365) / 30 / 1e7).toFixed(1).replace(/\.0$/, '');
}

/** The lowest rate a stock offers ("from 8.5% a year"). */
export function lowestRate(terms: MenuTerm[]): number {
  return Math.min(...terms.map((t) => t.ratePpb));
}

// ------------------------------------------------------------------ what BasketBook stores

export interface Leg { stock: Address; weightBps: number; stockDecimals: number; feedDecimals: number; feed: Address; market: Address }
export interface BasketConfig { enabled: boolean; minDownBps: number; bandBps: number; maxPrincipal: bigint; maxOpen: bigint; name: string; legs: readonly Leg[] }

/** A basket plan, with what the contract says comes next. The plan's coupons are not here: buyers never see them. */
export interface BasketPlanView {
  id: bigint;
  owner: Address;
  status: number;
  periods: number;
  paid: number;
  basket: number;
  start: bigint;
  /** USDC not yet paid. After a stop it stays at what was left unpaid. */
  balance: bigint;
  instalment: bigint;
  /** What the funder put in. The whole position is this plus the down payment. */
  principal: bigint;
  down: bigint;
  fee: bigint;
  /** When each payment is due, in seconds after `start`. */
  due: readonly number[];
  /** Tokens of each stock bought when the plan opened, in the order of the basket's stocks. */
  units: readonly bigint[];
  /** Tokens of each stock that are the buyer's so far (BasketBook.ownedUnits). */
  owned: readonly bigint[];
  nextDue: bigint;
  defaultAt: bigint;
  /** USDC the next payment takes (BasketBook.nextPayment); zero once the plan has ended. */
  nextPayment: bigint;
}

type PlanMoney = Pick<BasketPlanView, 'principal' | 'down' | 'balance'>;

// ------------------------------------------------------------------ pure view model

/**
 * Percent of every stock's tokens that is the buyer's when `balance` of a `position` is still unpaid, rounded down
 * to one decimal: 25, 50, 75, 100 (BasketBook._ownedOf).
 */
export function ownedPercent(position: bigint, balance: bigint): number {
  return position > 0n ? Number(((position - balance) * 1000n) / position) / 10 : 0;
}

/** Percent of a plan's tokens that is the buyer's now. */
export const planPercent = (p: PlanMoney): number => ownedPercent(p.principal + p.down, p.balance);

/** USDC the buyer has paid in: the down payment, the fee and every payment made. */
export function paidSoFar(p: PlanMoney & Pick<BasketPlanView, 'fee'>): bigint {
  return p.down + p.fee + p.principal - p.balance;
}

export interface SetupStep {
  /** 0 is today (down payment plus fee); 1, 2, 3 are the payments. */
  number: number;
  /** Days after the plan opens. */
  day: number;
  cents: bigint;
  /** Percent of the tokens that is the buyer's once this step is paid. */
  ownedAfter: number;
}

/** What a new plan asks for and gives at each step, from the pricing rule's terms. */
export function setupSteps(t: OwnTerms): SetupStep[] {
  let left = t.principalCents;
  const steps: SetupStep[] = [{ number: 0, day: 0, cents: t.payTodayCents, ownedAfter: ownedPercent(t.positionCents, left) }];
  t.instalmentCents.forEach((cents, i) => {
    left -= cents;
    steps.push({ number: i + 1, day: t.price.dueDays[i], cents, ownedAfter: ownedPercent(t.positionCents, left) });
  });
  return steps;
}

export interface ScheduleRow {
  number: number;
  /** Unix seconds: the plan's start plus this payment's due offset. */
  dueAt: bigint;
  amount: bigint;
  state: 'paid' | 'next' | 'later';
  ownedAfter: number;
}

/**
 * A plan's payments: the ones made, then (while the plan is active) the ones to come. Dates are start + due[i].
 * Amounts follow BasketBook._nextAmount: each payment is the instalment, and the payment that ends the plan is
 * whatever is left. A plan paid off early or stopped lists only the payments that were made.
 */
export function planSchedule(p: Pick<BasketPlanView, 'status' | 'periods' | 'paid' | 'start' | 'due' | 'instalment' | 'principal' | 'down' | 'balance'>): ScheduleRow[] {
  const position = p.principal + p.down;
  const rows: ScheduleRow[] = [];
  let left = p.principal;
  const add = (i: number, amount: bigint, state: ScheduleRow['state']) => {
    left -= amount;
    rows.push({ number: i + 1, dueAt: p.start + BigInt(p.due[i] ?? 0), amount, state, ownedAfter: ownedPercent(position, left) });
  };
  for (let i = 0; i < p.paid; i++) {
    add(i, p.status === BASKET_STATUS.Repaid && i === p.paid - 1 ? left : p.instalment, 'paid');
  }
  if (p.status !== BASKET_STATUS.Active) return rows;
  for (let i = p.paid; i < p.periods && left > 0n; i++) {
    add(i, i + 1 >= p.periods || p.instalment >= left ? left : p.instalment, i === p.paid ? 'next' : 'later');
  }
  return rows;
}

/** Keep rule, in a plan's numbers: stopping now keeps the tokens already paid for, the rest go back, nothing more is owed. */
export function stopNow(p: PlanMoney & Pick<BasketPlanView, 'units' | 'owned'>) {
  return {
    percent: planPercent(p),
    keep: p.owned,
    back: p.units.map((u, i) => u - (p.owned[i] ?? 0n)),
    /** USDC the buyer will not pay. */
    unpaid: p.balance,
  };
}

export type Availability = 'checking' | 'unavailable' | 'not-open' | 'full' | 'closed' | 'open';

/**
 * Whether a basket can take a new plan now.
 * - not-open: this build has no BasketBook address, or BasketBook lists no switched-on basket with exactly these tokens.
 * - full: the room under the basket's cap, or what LIUM can fund now, cannot carry the smallest plan.
 * - closed: the US market is closed and the book is version 2, which opens plans only while it trades. Version 3
 *   (`buysWhileClosed`: it answers CLOSED_FEED_AGE) buys at the last official price while the market is closed.
 */
export function availability(o: { book: boolean; loading: boolean; failed: boolean; listed: boolean; closed: boolean; buysWhileClosed: boolean; limits: Limits }): Availability {
  if (!o.book) return 'not-open';
  if (o.failed) return 'unavailable';
  if (o.loading) return 'checking';
  if (!o.listed) return 'not-open';
  if (o.limits.max < o.limits.min) return 'full';
  return o.closed && !o.buysWhileClosed ? 'closed' : 'open';
}

/**
 * The note by the pay button while the US market is closed on a book that still opens plans (version 3).
 * `bandBps` is the basket's band from BasketBook; without it the note gives no number.
 */
export function closedHoursNote(bandBps: number | null): string {
  const within = bandBps === null ? 'close to' : `within ${bandBps / 100}% of`;
  return `The US market is closed. Your plan starts now, at the price these stock tokens trade at on Base. It can start only while each one is ${within} its last official price.`;
}

export const AVAILABILITY_LABEL: Record<Availability, string> = {
  checking: 'Checking…',
  unavailable: 'Not available now',
  'not-open': 'Not open yet',
  full: 'Full for now',
  closed: 'Market closed',
  open: 'Open',
};

/** Priced baskets that cannot open until every one of their stock tokens has a reference price feed. */
const NO_FEED_YET = new Set(['calm-four', 'nvda-barbell']);
/** The same, as a buyer would say it: "official price" is the app's word for the reference price feed. */
const NO_FEED = 'Not every stock token in this basket has an official price on Base yet, and a plan needs one for each. ';

/** True for a priced basket that cannot take plans yet. The list puts these after the baskets that can. */
export const waitsForFeed = (key: string): boolean => NO_FEED_YET.has(key);

/** Why a plan cannot start in this basket (by its key) now, for the top of its page and the line under the disabled button. Null when it can. */
export function closedReason(a: Availability, key?: string): string | null {
  switch (a) {
    case 'open': return null;
    case 'checking': return 'Checking this basket…';
    case 'unavailable': return "We can't check this basket right now. Try again in a few minutes.";
    case 'not-open': return `Not open yet. ${key && NO_FEED_YET.has(key) ? NO_FEED : ''}The price is shown so you can plan; nothing can be bought in this basket today.`;
    case 'full': return 'This basket is full for now. Try another basket or come back later.';
    case 'closed': return 'New plans start while the US market is open, Monday to Friday.';
  }
}

/** The ticker of a stock token on `chainId` ("AAPL"), or null when the pricing rule does not list the token. */
export function tickerFor(stock: string, chainId: number): string | null {
  const tokens = OWN_TOKENS[chainId] ?? {};
  return Object.keys(tokens).find((t) => tokens[t].toLowerCase() === stock.toLowerCase()) ?? null;
}

/**
 * The LIUM cash basket that holds exactly these tokens. Unlike findOnchainBasket it does not ask whether the basket
 * still takes new plans, so a plan keeps its name after its basket is switched off.
 */
export function ownBasketOf(stocks: readonly string[], chainId: number): OwnBasket | null {
  const tickers = stocks.map((s) => tickerFor(s, chainId));
  return OWN_BASKETS.find((b) => b.tickers.length === tickers.length && b.tickers.every((t) => tickers.includes(t))) ?? null;
}

// ------------------------------------------------------------------ the amount

/**
 * Basket amounts are whole dollars. BasketBook works out the down payment from the financed part to a millionth of
 * a dollar, so only some amounts give a down payment in whole cents; whole dollars always do. The total on the
 * screen is then exactly what the contract takes, which is what `quoteProblem` checks.
 */
export function basketAmountError(cents: bigint | null, l: Limits): string | null {
  if (cents === null || cents % 100n !== 0n) return 'Enter a whole-dollar amount, like 250.';
  return amountError(cents, l)?.replace(/stock/g, 'basket') ?? null;
}

/** The limits with the largest amount rounded down to a whole dollar. */
export const wholeDollars = (l: Limits): Limits => ({ ...l, max: l.max - (l.max % 100n) });

/**
 * The part of what the treasury can put into a new plan (`funded`, in USDC units) that is left for the financed
 * part. The treasury also pays the plan's coupons when it opens, from the same wallet. Three cents are held back
 * for the coupons' rounding.
 */
export function fundedPrincipal(funded: bigint, price: Pick<OwnPrice, 'downBps' | 'couponsPer1000'>): bigint {
  const principal = BigInt(10_000 - price.downBps) * 10n; // cents per $1,000 position
  const coupons = price.couponsPer1000.reduce((sum, c) => sum + BigInt(Math.ceil(c * 100)), 0n);
  const spare = funded - 3n * UNITS_PER_CENT;
  return spare > 0n ? (spare * principal) / (principal + coupons) : 0n;
}

// ------------------------------------------------------------------ the signed quote

/** POST /api/quote { buyer, basket: key, amountUsd } -> 200. Big numbers arrive as decimal strings. */
export interface OwnQuoteResponse {
  chainId: number;
  basketBook: Address;
  quote: { buyer: Address; basket: number; principal: string; downBps: number; fee: string; due: number[]; coupons: string[]; grace: number; expiry: string; nonce: string };
  signature: Hex;
  maxPay: string;
}

/** BasketBook.openPlan's arguments from a quote. The coupons pass through untouched; the app shows them nowhere. */
export function openPlanArgs(r: OwnQuoteResponse) {
  const q = r.quote;
  const quote = {
    buyer: q.buyer, basket: Number(q.basket), principal: BigInt(q.principal), downBps: Number(q.downBps), fee: BigInt(q.fee),
    due: q.due.map(Number), coupons: q.coupons.map((c) => BigInt(c)), grace: Number(q.grace), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce),
  };
  return [quote, r.signature, BigInt(r.maxPay)] as const;
}

/**
 * Checks a signed quote against what the screen showed (the pricing rule's terms) before anything is sent. Returns
 * the sentence to show, or null when the quote is the deal on the screen: the same fee and the same total today,
 * exactly, signed for this build's contract.
 */
export function quoteProblem(r: OwnQuoteResponse, t: OwnTerms, book: Address | null, chainId: number): string | null {
  try {
    if (Number(r.chainId) !== chainId || !book || r.basketBook.toLowerCase() !== book.toLowerCase()) return 'New plans are unavailable right now.';
    if (BigInt(r.quote.fee) !== t.feeCents * UNITS_PER_CENT || BigInt(r.maxPay) !== t.payTodayCents * UNITS_PER_CENT) return 'The price changed. Try again.';
    return null;
  } catch {
    return 'New plans are unavailable right now.'; // a field is missing or not a number
  }
}

// ------------------------------------------------------------------ BasketBook's refusals in plain words

export const BUSY_TEXT = 'The market was busy for a moment, so the plan did not start. No USDC was paid. Try again: it usually works the second time.';

/** Why BasketBook refused to open a plan, by error name (lib/tx contractError). Every text says that no money moved. */
const OPEN_ERRORS: Record<string, string> = {
  MarketClosed: 'The US market is closed, so the plan did not start. No USDC was paid. New plans start Monday to Friday.',
  StalePrice: 'The official price of a stock token was too old, so the plan did not start. No USDC was paid. Try again later.',
  CorporateActionPause: 'A stock token in this basket is paused for a company event, so the plan did not start. No USDC was paid. Try again later.',
  CapExceeded: 'This basket is full for now, so the plan did not start. No USDC was paid. Try a smaller amount or come back later.',
  QuoteExpired: 'The price ran out of time before the plan started. No USDC was paid. Try again.',
  PayTooHigh: 'The price changed, so the plan did not start. No USDC was paid. Try again.',
  ShortUnits: 'A stock token cost more than the allowed amount above its official price at that moment, so the plan did not start. No USDC was paid. Try again in a few minutes.',
  UnspentUsdc: BUSY_TEXT,
  BasketNotEnabled: 'This basket is not taking new plans right now. No USDC was paid.',
  BadTerms: 'This plan cannot start right now. No USDC was paid. Try again later.',
};
/** Refusals that clear on their own: pressing the button again gets a fresh quote. */
const OPEN_RETRY = new Set(['QuoteExpired', 'PayTooHigh', 'ShortUnits', 'UnspentUsdc']);

export function openErrorText(name: string | null): { text: string; retry: boolean } | null {
  return name && OPEN_ERRORS[name] ? { text: OPEN_ERRORS[name], retry: OPEN_RETRY.has(name) } : null;
}

/** Why BasketBook refused a payment, a stop or sending tokens. */
const PLAN_ERRORS: Record<string, string> = {
  NotActive: 'This plan has already ended. Nothing was paid.',
  NotInDefault: 'Only the wallet that owns this plan can stop it while no payment is late. Nothing changed.',
  NothingToClaim: 'Nothing is waiting: these tokens were already sent.',
};

export function planErrorText(name: string | null): string | null {
  return (name && PLAN_ERRORS[name]) || null;
}

// ------------------------------------------------------------------ sending paid-for tokens to the wallet

/**
 * The calls behind "Send my tokens to my wallet". BasketBook's `claim` sends one token per call.
 * A wallet that confirms several calls at once gets one `claim` per token and asks once. Any other wallet would ask
 * once per token, so its tokens go in one transaction: Multicall3 asks BasketBook to send each token to its owner
 * (`claimFor`: anyone may call it, and the token goes to its owner and nowhere else). That transaction is all or
 * nothing, so a confirmed one means every token arrived. It is used only when `passes` says it would go through now;
 * if it would not (a token paused for transfers, say), the wallet gets one `claim` per token, as before.
 */
export async function sendTokensCalls(o: {
  book: Address;
  account: Address;
  tokens: readonly { stock: Address; ticker: string }[];
  /** The wallet confirms several calls at once (useSend().batches). */
  batches: boolean;
  /** Multicall3 on the app's network, when viem names one. */
  multicall3: Address | undefined;
  /** Whether a call would go through if it were sent now. It sends nothing. */
  passes: (call: TxCall) => Promise<boolean>;
}): Promise<TxCall[]> {
  const each = o.tokens.map((t): TxCall => ({ label: `send ${t.ticker}`, address: o.book, abi: basketBookClientAbi, functionName: 'claim', args: [t.stock, o.account] }));
  if (o.batches || o.tokens.length < 2 || !o.multicall3) return each;
  const together: TxCall = {
    label: 'send tokens',
    address: o.multicall3,
    abi: multicall3Abi,
    functionName: 'aggregate3',
    args: [o.tokens.map((t) => ({ target: o.book, allowFailure: false, callData: encodeFunctionData({ abi: basketBookClientAbi, functionName: 'claimFor', args: [o.account, t.stock] }) }))],
  };
  return (await o.passes(together)) ? [together] : each;
}

// ------------------------------------------------------------------ reads

const book = () => network.basketBook!;
/** Most baskets the app reads from BasketBook. */
const MAX_LISTED = 32;

/** Settings and stocks of BasketBook baskets, by id. */
export function useBasketConfigs(ids: readonly number[]) {
  const q = useReadContracts({
    contracts: ids.map((id) => ({ address: book(), abi: basketBookClientAbi, functionName: 'getBasket' as const, args: [id] as const })),
    query: { enabled: ids.length > 0 && !!network.basketBook },
  });
  const configs = new Map<number, BasketConfig>();
  ids.forEach((id, i) => {
    const r = q.data?.[i];
    if (r?.status === 'success') configs.set(id, r.result as BasketConfig);
  });
  return { configs, isLoading: q.isLoading, isError: q.isError };
}

/** A basket's display name: the LIUM cash name for its tokens, else the name BasketBook holds. */
export function basketName(config: BasketConfig | undefined): string {
  if (!config) return 'Basket';
  return ownBasketOf(config.legs.map((l) => l.stock), network.chain.id)?.name ?? (config.name || 'Basket');
}

export interface OwnBasketView {
  basket: OwnBasket;
  /** Null when the pricing rule cannot price the basket. */
  price: OwnPrice | null;
  /** The BasketBook basket that takes this basket's new plans; null while it is not open. */
  id: number | null;
  state: Availability;
  /** The smallest and largest position a new plan can have here, in cents. */
  limits: Limits;
  /** True while the US market is closed and BasketBook (version 3) still opens plans, at the last official price. */
  closedHours: boolean;
  /** The basket's price band in basis points (100 = 1%), from BasketBook; null while it is not read. */
  bandBps: number | null;
}

/** The baskets, each with its price and whether it can take a plan now. Works with no BasketBook address. */
export function useOwnBaskets(): OwnBasketView[] {
  const on = !!network.basketBook;
  const count = useReadContract({ address: network.basketBook ?? undefined, abi: basketBookClientAbi, functionName: 'basketCount', query: { enabled: on } });
  const ids = Array.from({ length: Math.min(Number(count.data ?? 0), MAX_LISTED) }, (_, i) => i + 1);
  const listed = useBasketConfigs(ids);
  const onchain: OnchainBasket[] = ids.flatMap((id) => {
    const c = listed.configs.get(id);
    return c ? [{ id, enabled: c.enabled, stocks: c.legs.map((l) => l.stock) }] : [];
  });
  const found = OWN_BASKETS.map((b) => findOnchainBasket(b.key, network.chain.id, onchain));
  // The minute, so the read is not asked again on every render.
  const minute = BigInt(Math.floor(Date.now() / 60_000) * 60);
  const live = { enabled: on && found.some(Boolean), refetchInterval: 60_000, placeholderData: keepPreviousData };
  const market = useReadContract({ address: network.basketBook ?? undefined, abi: basketBookClientAbi, functionName: 'marketClosed', args: [minute], query: live });
  // Version 3 answers CLOSED_FEED_AGE(); version 2 reverts. A failed read means version 2, never 'unavailable'.
  const v3 = useReadContract({ address: network.basketBook ?? undefined, abi: basketBookClientAbi, functionName: 'CLOSED_FEED_AGE', query: { enabled: on, retry: false } });
  const rooms = useReadContracts({
    contracts: found.map((f) => ({ address: book(), abi: basketBookClientAbi, functionName: 'capacityLeft' as const, args: [f?.id ?? 0] as const })),
    query: live,
  });
  const funded = useFunded(network.basketBook);
  const closed = market.data === true;
  const buysWhileClosed = v3.isSuccess;

  return OWN_BASKETS.map((basket, i) => {
    const price = priceBasket(basket.key);
    const match = found[i];
    const config = match ? listed.configs.get(match.id) : undefined;
    const room = match && rooms.data?.[i]?.status === 'success' ? (rooms.data[i].result as bigint) : undefined;
    const limits = wholeDollars(amountLimits({
      minCents: MIN_POSITION_CENTS, launchMaxCents: MAX_POSITION_CENTS, downBps: price?.downBps ?? 0,
      maxPrincipal: config?.maxPrincipal, room, funded: match && funded !== undefined && price ? fundedPrincipal(funded, price) : undefined,
    }));
    const state = availability({
      book: on, failed: count.isError || listed.isError || market.isError || rooms.isError,
      loading: count.isLoading || listed.isLoading || market.isLoading || rooms.isLoading || v3.isLoading,
      listed: !!match, closed, buysWhileClosed, limits,
    });
    return { basket, price, id: match?.id ?? null, state, limits, closedHours: closed && buysWhileClosed, bandBps: config?.bandBps ?? null };
  });
}

export function useBasketPlanIds() {
  const { address } = useAccount();
  return useReadContract({
    address: network.basketBook!, abi: basketBookClientAbi, functionName: 'planIdsOf', args: address ? [address] : undefined,
    query: { enabled: !!address && !!network.basketBook, refetchInterval: 30_000 },
  });
}

export function useBasketPlans(ids: readonly bigint[]) {
  const each = ['getPlan', 'nextDue', 'defaultAt', 'nextPayment', 'ownedUnits'] as const;
  const q = useReadContracts({
    contracts: ids.flatMap((id) => each.map((functionName) => ({ address: book(), abi: basketBookClientAbi, functionName, args: [id] as const }))),
    query: { enabled: ids.length > 0 && !!network.basketBook, refetchInterval: 30_000 },
  });
  const plans: BasketPlanView[] = [];
  ids.forEach((id, i) => {
    const r = each.map((_, j) => q.data?.[i * each.length + j]);
    if (r.some((x) => x?.status !== 'success')) return;
    const p = r[0]!.result as Omit<BasketPlanView, 'id' | 'nextDue' | 'defaultAt' | 'nextPayment' | 'owned'>;
    if (p.status === BASKET_STATUS.None) return; // no plan has this number
    plans.push({
      id, owner: p.owner, status: p.status, periods: p.periods, paid: p.paid, basket: p.basket, start: p.start, balance: p.balance,
      instalment: p.instalment, principal: p.principal, down: p.down, fee: p.fee, due: p.due, units: p.units,
      nextDue: r[1]!.result as bigint, defaultAt: r[2]!.result as bigint, nextPayment: r[3]!.result as bigint, owned: r[4]!.result as readonly bigint[],
    });
  });
  return { plans, isLoading: q.isLoading, isError: q.isError, refetch: q.refetch };
}

/**
 * The line under "Send my tokens to my wallet": how often the wallet will ask and what it costs, said before the tap.
 * It follows sendTokensCalls. The page cannot know before the tap whether the one transaction through Multicall3
 * would go through, so for a wallet that sends one call at a time the line names both outcomes.
 */
export function sendTokensLine(w: { batches: boolean; sponsored: boolean }, tokens: number, multicall3: Address | undefined): string {
  if (w.batches || tokens < 2 || !multicall3) return feeLine(w, tokens);
  return `One confirmation in your wallet for all ${tokens} tokens, through the Multicall3 helper contract (${short(getAddress(multicall3))}), or one per token if that cannot go through. ${feeText(w)}`;
}
