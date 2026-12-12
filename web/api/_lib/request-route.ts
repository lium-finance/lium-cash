import { createHash } from 'node:crypto';
import { ipAddress } from '@vercel/functions';
import { json } from './deps.js';
import { storeFromEnv, upstash } from './redis.js';
import { handleRequest } from './requests.js';

/**
 * POST /api/menu  { tickers: ["AAPL", "NVDA", …], amountUsd: 250 }: a buyer asks LIUM cash to put a basket on the menu.
 * 200: { ok, mix, state }, where state is "pending" until the team decides.
 * 400 a mix that cannot be considered, 409 a mix that is already a basket, 413 a large body, 429 more than one
 * request a minute. Without a store (UPSTASH_* or KV_REST_API_*) it answers 503.
 * It is served by api/menu.ts and has no function file of its own (files under _lib/ are not functions): the Hobby
 * plan allows 12 functions, the middleware counts as one, and a twelfth file under api/ made Vercel refuse the
 * deployment (13 Dec 2026).
 */
export async function requestRoute(request: Request): Promise<Response> {
  const store = storeFromEnv(process.env);
  if (!store) return json({ error: 'unavailable', message: 'Requests are not set up yet.' }, 503);
  const text = await request.text();
  if (text.length > 1024) return json({ error: 'bad_request' }, 413);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'bad_request', message: 'Send JSON.' }, 400);
  }
  // The caller's address is hashed before it becomes part of a key, so the store never holds it.
  const who = createHash('sha256').update(ipAddress(request) ?? 'unknown').digest('hex').slice(0, 16);
  try {
    const r = await handleRequest(body, who, upstash(store.url, store.token));
    if (r.status === 200) console.log(JSON.stringify({ service: 'requests', event: 'asked', mix: r.body.mix, state: r.body.state }));
    return json(r.body, r.status);
  } catch (e) {
    console.error(JSON.stringify({ service: 'requests', event: 'error', error: String(e) }));
    return json({ error: 'unavailable', message: 'We could not save your request. Try again in a minute.' }, 503);
  }
}
