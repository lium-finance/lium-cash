#!/usr/bin/env node
// Basket requests for LIUM cash: the mixes buyers asked for on /request, and the team's decision on each.
// Uses the same Upstash Redis as the quote service (web/api/_lib/requests.ts describes the keys).
//
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/basket-requests.mjs list
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/basket-requests.mjs approve AAPL,NVDA,TSLA
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/basket-requests.mjs decline AAPL,NVDA,TSLA
//
// `list` prints every mix with how many callers asked, the dollars they named in all, and its state, pending first.
// `approve` and `decline` record the decision; a buyer who asks for that mix again is told it. Approving opens
// nothing by itself: the basket still has to be added to own-pricing.ts and listed in BasketBook.

const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL; // KV_* = Vercel integration names
const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
if (!url || !token) {
  console.error('Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL and KV_REST_API_TOKEN).');
  process.exit(1);
}

async function redis(...command) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(body.error || `HTTP ${res.status}`);
  return body.result;
}

/** HGETALL answers a flat [field, value, …] list. */
const pairs = (flat) => Object.fromEntries(Array.from({ length: flat.length / 2 }, (_, i) => [flat[2 * i], flat[2 * i + 1]]));

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'list') {
  const [counts, amounts, states] = await Promise.all(['basket-requests', 'basket-request-amounts', 'basket-request-status'].map((k) => redis('HGETALL', k).then(pairs)));
  const rows = Object.keys(counts).map((mix) => ({ mix, asked: Number(counts[mix]), dollars: Number(amounts[mix] ?? 0), state: states[mix] ?? 'pending' }));
  rows.sort((a, b) => Number(a.state !== 'pending') - Number(b.state !== 'pending') || b.asked - a.asked);
  if (rows.length === 0) console.log('No requests yet.');
  for (const r of rows) console.log(`${r.state.padEnd(9)} asked ${String(r.asked).padStart(4)}   $${r.dollars.toLocaleString('en-US').padStart(9)} named   ${r.mix}`);
} else if (cmd === 'approve' || cmd === 'decline') {
  const mix = (arg ?? '').split(',').map((t) => t.trim().toUpperCase()).sort().join(',');
  if (!(await redis('HEXISTS', 'basket-requests', mix))) throw new Error(`Nobody has asked for "${mix}". Run "list" to see the mixes.`);
  const state = cmd === 'approve' ? 'approved' : 'declined';
  await redis('HSET', 'basket-request-status', mix, state);
  console.log(`${mix}: ${state}.`);
} else {
  console.error('Usage: basket-requests.mjs list | approve <MIX> | decline <MIX>   (a mix is tickers joined by commas: AAPL,NVDA,TSLA)');
  process.exit(1);
}
