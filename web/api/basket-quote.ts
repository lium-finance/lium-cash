import { geolocation } from '@vercel/functions';
import { makeBasketQuote } from './_lib/basket.js';
import { json, productionBasketDeps } from './_lib/deps.js';
import { refuse } from './_lib/quote.js';

/**
 * POST /api/basket-quote  { buyer, basket, amountUsd, periods, downBps, invite? }
 * 200: { quote, signature, maxPay, expiresAt, summary, chainId, basketBook }, valid for QUOTE_TTL_SECONDS.
 * Refusals: { error, message } as /api/quote. Without BASKET_BOOK_ADDRESS every request is refused.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
    const text = await request.text();
    if (text.length > 2048) return json({ error: 'bad_request', message: refuse('bad_request').message }, 413);
    const unavailable = () => {
      const r = refuse('quotes_unavailable');
      return json({ error: r.error, message: r.message }, r.status);
    };
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      const r = refuse('bad_request');
      return json({ error: r.error, message: r.message }, r.status);
    }

    let deps;
    try {
      deps = productionBasketDeps();
    } catch (e) {
      console.error(JSON.stringify({ service: 'basket-quote', event: 'config_error', error: String(e) }));
      return unavailable();
    }
    if (!deps) return unavailable();

    try {
      const result = await makeBasketQuote(body, geolocation(request).country, deps);
      if (!result.ok) return json({ error: result.error, message: result.message }, result.status);
      return json(result.body);
    } catch (e) {
      console.error(JSON.stringify({ service: 'basket-quote', event: 'unexpected', error: String(e) }));
      return unavailable();
    }
  },
};
