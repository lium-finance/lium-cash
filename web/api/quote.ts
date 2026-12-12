import { geolocation } from '@vercel/functions';
import { makeBasketQuote } from './_lib/basket.js';
import { json, productionBasketDeps, productionDeps } from './_lib/deps.js';
import { makeQuote, refuse } from './_lib/quote.js';

/**
 * POST /api/quote  { buyer, stock, amountUsd, periods, downBps?, invite? }  downBps picks one of the menu's down
 *   payments for that plan length; without it the lowest one is quoted.
 * POST /api/quote  { buyer, basket: "<key>", amountUsd, invite? }  a LIUM cash basket plan (BasketBook version 2);
 *   the key is one of OWN_BASKETS (api/_lib/own-pricing.ts) and the answer carries basketBook in place of planBook.
 *   Refused with not_open_yet while OWN_BASKET_BOOK_ADDRESS is unset or the contract does not list the basket.
 *   One function serves both because the Vercel Hobby plan allows 12.
 * 200: { quote, signature, maxPay, expiresAt, summary, chainId, planBook }, valid for QUOTE_TTL_SECONDS.
 * Refusals: { error, message } with the status from api/_lib/quote.ts. Every failure refuses; nothing is signed
 * unless every check passed.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
    const text = await request.text();
    if (text.length > 2048) return json({ error: 'bad_request', message: refuse('bad_request').message }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      const r = refuse('bad_request');
      return json({ error: r.error, message: r.message }, r.status);
    }

    if (typeof body === 'object' && body !== null && 'basket' in body) {
      try {
        const result = await makeBasketQuote(body, geolocation(request).country, productionBasketDeps());
        if (!result.ok) return json({ error: result.error, message: result.message }, result.status);
        return json(result.body);
      } catch (e) {
        console.error(JSON.stringify({ service: 'basket-quote', event: 'unexpected', error: String(e) }));
        const r = refuse('quotes_unavailable');
        return json({ error: r.error, message: r.message }, r.status);
      }
    }

    let deps;
    try {
      deps = productionDeps();
    } catch (e) {
      console.error(JSON.stringify({ service: 'quote', event: 'config_error', error: String(e) }));
      const r = refuse('quotes_unavailable');
      return json({ error: r.error, message: r.message }, r.status);
    }

    try {
      const result = await makeQuote(body, geolocation(request).country, deps);
      if (!result.ok) return json({ error: result.error, message: result.message }, result.status);
      return json(result.body);
    } catch (e) {
      console.error(JSON.stringify({ service: 'quote', event: 'unexpected', error: String(e) }));
      const r = refuse('quotes_unavailable');
      return json({ error: r.error, message: r.message }, r.status);
    }
  },
};
