import { useQuery } from '@tanstack/react-query';
import { tickerOf } from './stocks';

/**
 * Chart prices (Paper, 30 Nov 2026): the keeper publishes lium-cash/prices.json to the same public Blob store as the
 * menu (keeper/lium_keeper/pricing/series.py has the shape). This module is the app's only door to it. When the URL
 * is unset, the file is missing or malformed, or it is older than MAX_AGE, everything here returns undefined and
 * the app hides the sparklines, pills and charts instead of showing old numbers.
 */
export type Range = '1D' | '1W' | '1M' | '1Y';
export const RANGES: Range[] = ['1D', '1W', '1M', '1Y'];
export type Point = [number, number]; // [unix seconds, price in dollars]

export interface Series {
  session: string; // the US trading day (YYYY-MM-DD) the 1D series covers
  prevClose: number;
  last: number;
  '1D': Point[];
  '1W': Point[];
  '1M': Point[];
  '1Y': Point[];
}
export interface Prices { generatedAt: number; stocks: Record<string, Series> }

export const MAX_AGE = 12 * 3600;
const PRICES_URL = import.meta.env.VITE_PRICES_URL as string | undefined;

const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isPoints = (x: unknown): x is Point[] => Array.isArray(x) && x.every((p) => Array.isArray(p) && p.length === 2 && isNum(p[0]) && isNum(p[1]) && p[1] > 0);

/** Checks the published file. Bad entries are dropped one by one; a stale or unreadable file gives undefined. */
export function parsePrices(body: unknown, nowSec: number): Prices | undefined {
  const b = body as { version?: number; generatedAt?: string; stocks?: Record<string, unknown> } | null;
  if (!b || b.version !== 1 || typeof b.generatedAt !== 'string' || !b.stocks || typeof b.stocks !== 'object') return undefined;
  const generatedAt = Date.parse(b.generatedAt) / 1000;
  if (!isNum(generatedAt) || nowSec - generatedAt > MAX_AGE) return undefined;
  const stocks: Record<string, Series> = {};
  for (const [ticker, raw] of Object.entries(b.stocks)) {
    const s = raw as Partial<Series>;
    if (typeof s?.session !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.session)) continue;
    if (!isNum(s.prevClose) || s.prevClose <= 0 || !isNum(s.last) || s.last <= 0) continue;
    if (!RANGES.every((r) => isPoints(s[r]))) continue;
    stocks[ticker] = s as Series;
  }
  return { generatedAt, stocks };
}

export function usePrices() {
  return useQuery({
    queryKey: ['prices'],
    queryFn: async () => {
      const res = await fetch(PRICES_URL!, { cache: 'no-store' });
      if (!res.ok) throw new Error('prices unavailable');
      return res.json() as Promise<unknown>;
    },
    enabled: !!PRICES_URL,
    refetchInterval: 60_000,
    retry: 1,
    select: (body) => parsePrices(body, Date.now() / 1000),
  });
}

export function seriesFor(prices: Prices | undefined, symbol: string): Series | undefined {
  return prices?.stocks[tickerOf(symbol)];
}

/** Feed answer (8 decimals) -> dollars, for comparing with the series. */
export const feedDollars = (answer: bigint | undefined, decimals = 8): number | undefined =>
  answer === undefined ? undefined : Number(answer) / 10 ** decimals;

export interface Move { price: number; base: number; change: number; pct: number; up: boolean }

/**
 * The live (on-chain) price counts only once today's session has started: before the open the series describes the
 * last full session, and a pre-market price against that session's baseline would be a move from two days.
 */
export function liveFor(s: Series, live: number | undefined, nowSec: number): number | undefined {
  return s.session === etDay(nowSec) ? live : undefined;
}

/**
 * The move over a range. 1D is against the close before the session; the others against the range's first point.
 * `live` (the on-chain price the plan locks) replaces the series' last price when given.
 */
export function moveOver(s: Series, range: Range, live?: number): Move {
  const price = live ?? s.last;
  const base = range === '1D' ? s.prevClose : (s[range][0]?.[1] ?? s.prevClose);
  const change = price - base;
  return { price, base, change, pct: base > 0 ? change / base : 0, up: change >= 0 };
}

// ---------------------------------------------------------------- US Eastern time

const etDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const etClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** YYYY-MM-DD in New York. */
export const etDay = (sec: number): string => etDate.format(new Date(sec * 1000));

/** Unix seconds of 9:30 ET on a session date (EST or EDT, whichever New York used that day). */
export function sessionOpen(session: string): number {
  for (const offset of ['-05:00', '-04:00']) {
    const t = Date.parse(`${session}T09:30:00${offset}`) / 1000;
    if (etClock.format(new Date(t * 1000)) === '09:30') return t;
  }
  return Date.parse(`${session}T14:30:00Z`) / 1000;
}
export const SESSION_SECONDS = 6.5 * 3600;

/** "today" when the series is today's session in New York, else "on 1 Dec" (before the open, or on a weekend). */
export function sessionWord(s: Series, nowSec: number): string {
  if (s.session === etDay(nowSec)) return 'today';
  const d = new Date(`${s.session}T12:00:00Z`);
  return `on ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`;
}

export const RANGE_WORDS: Record<Range, string> = { '1D': '', '1W': 'past week', '1M': 'past month', '1Y': 'past year' };
export const RANGE_BASE: Record<Range, string> = { '1D': 'Previous close', '1W': '1 week ago', '1M': '1 month ago', '1Y': '1 year ago' };

/**
 * A plan's move today in dollars: units × (price − base). The base is the close before the session, or the plan's
 * own start price when the plan opened after that session's open (so a new plan never shows a move from before it).
 */
export function planMoveToday(s: Series, unitsHeld: number, livePrice: number, planStart: number, startPrice: number): number {
  const base = planStart > sessionOpen(s.session) ? startPrice : s.prevClose;
  return unitsHeld * (livePrice - base);
}

/** −2.48% / +0.31%, with a real minus sign. */
export function signedPct(pct: number): string {
  const v = Math.abs(pct * 100).toFixed(2);
  return `${pct < 0 && v !== '0.00' ? '−' : '+'}${v}%`;
}

/** −$3.85 / +$12.10. */
export function signedUsd(dollars: number): string {
  const v = Math.abs(dollars).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${dollars < 0 && v !== '0.00' ? '−' : '+'}$${v}`;
}
