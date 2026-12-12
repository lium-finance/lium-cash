import { OWN_BASKETS, OWN_TOKENS, type OwnBasket } from './own-pricing.js';
import type { Redis } from './redis.js';

/**
 * Basket requests (the owner's decision of 13 Dec 2026): a buyer picks a mix of stock tokens and asks LIUM cash to
 * open it as a basket. Nothing is bought and no plan starts here. A request waits as "pending" until the team approves
 * or declines it with web/scripts/basket-requests.mjs. Approving records the decision only: opening the basket is
 * still a change to own-pricing.ts and a listing in BasketBook.
 *
 * Store (the same Upstash Redis as the reminders). A mix is its tickers, sorted and joined: "AAPL,MSFT,NVDA".
 *   basket-requests                   hash  mix -> how many callers asked for it
 *   basket-request-amounts            hash  mix -> the sum of the dollars those callers said they would put in
 *   basket-request-status             hash  mix -> "pending" | "approved" | "declined"
 *   basket-request-rate:<who>         "1"   one request a minute per caller
 *   basket-request-seen:<who>:<mix>   "1"   a caller counts once per mix in 30 days
 * `who` is a hash of the caller's address, made by `requestRoute` (request-route.ts): the store never holds the address itself.
 *
 * The request page in the browser imports this file for the tickers and the limits, so nothing here may import server-only
 * code (node:crypto, @vercel/functions). The route that does is in request-route.ts.
 * There are under a thousand possible mixes, so the hashes cannot grow without limit.
 */
export const REQUEST_TICKERS: string[] = Object.keys(OWN_TOKENS[8453]);
export const REQUEST_MIN = 2;
export const REQUEST_MAX = 7;
const SEEN_TTL = 30 * 86_400;

export type RequestState = 'pending' | 'approved' | 'declined';
export type RequestResult =
  | { status: 200; body: { ok: true; mix: string; state: RequestState } }
  | { status: 400 | 409 | 429; body: { error: string; message: string; basket?: string } };

/** The request with its tickers sorted, or null when it is not a mix LIUM cash can consider. */
export function parseRequest(raw: unknown): { tickers: string[]; amountUsd: number } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const t = r.tickers;
  if (!Array.isArray(t) || t.length < REQUEST_MIN || t.length > REQUEST_MAX) return null;
  if (!t.every((x): x is string => typeof x === 'string' && REQUEST_TICKERS.includes(x))) return null;
  if (new Set(t).size !== t.length) return null;
  const a = r.amountUsd;
  if (typeof a !== 'number' || !Number.isInteger(a) || a < 50 || a > 1000 || a % 50 !== 0) return null;
  return { tickers: [...t].sort(), amountUsd: a };
}

/** The LIUM cash basket that already holds exactly these stock tokens, or null. */
export function existingBasket(tickers: string[]): OwnBasket | null {
  const mix = [...tickers].sort().join(',');
  return OWN_BASKETS.find((b) => [...b.tickers].sort().join(',') === mix) ?? null;
}

export async function handleRequest(raw: unknown, who: string, redis: Redis): Promise<RequestResult> {
  const req = parseRequest(raw);
  if (!req) {
    return { status: 400, body: { error: 'bad_request', message: `Pick ${REQUEST_MIN} to ${REQUEST_MAX} of the stock tokens listed, and an amount from $50 to $1,000 in $50 steps.` } };
  }
  const have = existingBasket(req.tickers);
  if (have) return { status: 409, body: { error: 'already_listed', message: `That mix is ${have.name}. It is already in the list.`, basket: have.key } };
  const fresh = await redis.cmd<string | null>('SET', `basket-request-rate:${who}`, '1', 'NX', 'EX', 60);
  if (fresh === null) return { status: 429, body: { error: 'slow_down', message: 'One request a minute. Try again shortly.' } };

  const mix = req.tickers.join(',');
  const first = await redis.cmd<string | null>('SET', `basket-request-seen:${who}:${mix}`, '1', 'NX', 'EX', SEEN_TTL);
  if (first !== null) {
    await redis.cmd('HINCRBY', 'basket-requests', mix, 1);
    await redis.cmd('HINCRBY', 'basket-request-amounts', mix, req.amountUsd);
    await redis.cmd('HSETNX', 'basket-request-status', mix, 'pending');
  }
  const state = await redis.cmd<string | null>('HGET', 'basket-request-status', mix);
  return { status: 200, body: { ok: true, mix, state: state === 'approved' || state === 'declined' ? state : 'pending' } };
}
