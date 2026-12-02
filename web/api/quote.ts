import { geolocation } from '@vercel/functions';
import { json, productionDeps } from './_lib/deps.js';
import { makeQuote, refuse } from './_lib/quote.js';

/**
 * POST /api/quote  { buyer, stock, amountUsd, periods, invite? }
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
