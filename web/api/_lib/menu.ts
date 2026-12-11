import { getAddress, isAddress, type Address } from 'viem';

/**
 * The daily menu the pricing job (T5) publishes as menu.json. Schema: docs/lium-cash/menu.schema.json, example:
 * docs/lium-cash/menu.example.json. The quote service takes every term from here, never from the request.
 */
export interface MenuTerm {
  /** Number of monthly payments (3 or 6 at launch). */
  periods: number;
  /** Down payment, basis points of the position. */
  downBps: number;
  /** Interest per period, parts per billion of what is owed (12% APR over 30 days = 9,863,014). */
  ratePpb: number;
  /** Opening fee, basis points of the position (0 at launch). */
  feeBps: number;
}

export interface MenuStock {
  symbol: string;
  address: Address;
  /** One per plan length and down payment (menus before 11 Dec 2026: one per plan length). */
  terms: MenuTerm[];
}

export interface Menu {
  version: 1;
  chainId: number;
  /** When the pricing job produced this menu (ISO 8601, UTC). */
  generatedAt: string;
  stocks: MenuStock[];
  /** Pooled basket plans on BasketBook. Absent when none are offered. */
  baskets?: MenuBasket[];
}

/** One basket: a single plan buys every stock in it. Like a stock, a plan length is offered at several down payments. */
export interface MenuBasket {
  /** The basket's id in BasketBook. */
  id: number;
  name: string;
  /** The basket's stocks, in the order of its legs in BasketBook. */
  stocks: { symbol: string; address: Address }[];
  terms: MenuTerm[];
}

export class MenuError extends Error {}

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Validates a parsed menu.json. Throws MenuError on anything unexpected. */
export function parseMenu(raw: unknown): Menu {
  if (typeof raw !== 'object' || raw === null) throw new MenuError('menu is not an object');
  const m = raw as Record<string, unknown>;
  if (m.version !== 1) throw new MenuError('unknown menu version');
  if (!isInt(m.chainId, 1, 2 ** 32)) throw new MenuError('bad chainId');
  // The keeper writes UTC ISO seconds; anything looser parses differently per runtime.
  if (typeof m.generatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(m.generatedAt) || Number.isNaN(Date.parse(m.generatedAt))) {
    throw new MenuError('bad generatedAt');
  }
  if (!Array.isArray(m.stocks) || m.stocks.length === 0) throw new MenuError('no stocks');
  const seen = new Set<string>();
  const stocks = m.stocks.map((s): MenuStock => {
    const x = s as Record<string, unknown>;
    if (typeof x.symbol !== 'string' || !/^[A-Za-z0-9.]{1,16}$/.test(x.symbol)) throw new MenuError('bad symbol');
    if (typeof x.address !== 'string' || !isAddress(x.address, { strict: false })) throw new MenuError(`bad address for ${x.symbol}`);
    const address = getAddress(x.address);
    if (seen.has(address)) throw new MenuError(`${x.symbol} listed twice`);
    seen.add(address);
    if (!Array.isArray(x.terms) || x.terms.length === 0) throw new MenuError(`no terms for ${x.symbol}`);
    const pairs = new Set<string>();
    const terms = x.terms.map((t): MenuTerm => {
      const y = (t ?? {}) as Record<string, unknown>;
      if (!isInt(y.periods, 1, 24) || !isInt(y.downBps, 1, 9000) || !isInt(y.ratePpb, 0, 100_000_000) || !isInt(y.feeBps, 0, 1000)) {
        throw new MenuError(`bad terms for ${x.symbol}`);
      }
      const pair = `${y.periods}/${y.downBps}`;
      if (pairs.has(pair)) throw new MenuError(`${x.symbol} lists ${pair} twice`);
      pairs.add(pair);
      return { periods: y.periods, downBps: y.downBps, ratePpb: y.ratePpb, feeBps: y.feeBps };
    });
    return { symbol: x.symbol, address, terms };
  });
  const menu: Menu = { version: 1, chainId: m.chainId, generatedAt: m.generatedAt, stocks };
  if (m.baskets !== undefined) menu.baskets = parseBaskets(m.baskets);
  return menu;
}

function parseBaskets(raw: unknown): MenuBasket[] {
  if (!Array.isArray(raw)) throw new MenuError('baskets is not a list');
  const ids = new Set<number>();
  return raw.map((b): MenuBasket => {
    if (typeof b !== 'object' || b === null) throw new MenuError('bad basket');
    const x = b as Record<string, unknown>;
    if (!isInt(x.id, 1, 2 ** 32 - 1)) throw new MenuError('bad basket id');
    if (ids.has(x.id)) throw new MenuError(`basket ${x.id} listed twice`);
    ids.add(x.id);
    if (typeof x.name !== 'string' || x.name.length < 1 || x.name.length > 40) throw new MenuError(`bad name for basket ${x.id}`);
    if (!Array.isArray(x.stocks) || x.stocks.length === 0 || x.stocks.length > 16) throw new MenuError(`bad stocks for basket ${x.id}`);
    const seen = new Set<string>();
    const stocks = x.stocks.map((s) => {
      const y = (s ?? {}) as Record<string, unknown>;
      if (typeof y.symbol !== 'string' || !/^[A-Za-z0-9.]{1,16}$/.test(y.symbol)) throw new MenuError(`bad symbol in basket ${x.id}`);
      if (typeof y.address !== 'string' || !isAddress(y.address, { strict: false })) throw new MenuError(`bad address for ${y.symbol}`);
      const address = getAddress(y.address);
      if (seen.has(address)) throw new MenuError(`${y.symbol} listed twice in basket ${x.id}`);
      seen.add(address);
      return { symbol: y.symbol, address };
    });
    if (!Array.isArray(x.terms) || x.terms.length === 0) throw new MenuError(`no terms for basket ${x.id}`);
    const pairs = new Set<string>();
    const terms = x.terms.map((t): MenuTerm => {
      const y = (t ?? {}) as Record<string, unknown>;
      if (!isInt(y.periods, 1, 24) || !isInt(y.downBps, 1, 9000) || !isInt(y.ratePpb, 0, 100_000_000) || !isInt(y.feeBps, 0, 1000)) {
        throw new MenuError(`bad terms for basket ${x.id}`);
      }
      const pair = `${y.periods}/${y.downBps}`;
      if (pairs.has(pair)) throw new MenuError(`basket ${x.id} lists ${pair} twice`);
      pairs.add(pair);
      return { periods: y.periods, downBps: y.downBps, ratePpb: y.ratePpb, feeBps: y.feeBps };
    });
    return { id: x.id, name: x.name, stocks, terms };
  });
}

/** Seconds since the menu was generated; negative if it claims to come from the future. */
export function menuAge(menu: Menu, nowSec: number): number {
  return nowSec - Math.floor(Date.parse(menu.generatedAt) / 1000);
}

/** The stock's term for a plan length and down payment. Without `downBps`: the lowest down payment for that length. */
export function findTerm(menu: Menu, stock: Address, periods: number, downBps?: number): { stock: MenuStock; term: MenuTerm } | null {
  const s = menu.stocks.find((x) => x.address === stock);
  const term = s?.terms
    .filter((t) => t.periods === periods && (downBps === undefined || t.downBps === downBps))
    .sort((a, b) => a.downBps - b.downBps)[0];
  return s && term ? { stock: s, term } : null;
}

export function findBasketTerm(menu: Menu, id: number, periods: number, downBps: number): { basket: MenuBasket; term: MenuTerm } | null {
  const b = menu.baskets?.find((x) => x.id === id);
  const term = b?.terms.find((t) => t.periods === periods && t.downBps === downBps);
  return b && term ? { basket: b, term } : null;
}

/** Fetches and validates the published menu. Throws on any failure. */
export async function fetchMenu(url: string, fetchImpl: typeof fetch = fetch): Promise<Menu> {
  const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new MenuError(`menu fetch failed: HTTP ${res.status}`);
  return parseMenu(await res.json());
}
