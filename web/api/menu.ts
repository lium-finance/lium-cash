import { json } from './_lib/deps.js';
import { fetchMenu, menuAge } from './_lib/menu.js';
import { requestRoute } from './_lib/request-route.js';

/**
 * GET /api/menu: today's down payments and rates per stock and plan length, as published by the pricing job.
 * `stale` is true when the menu is older than MENU_MAX_AGE_SECONDS (quotes are then refused).
 * Reads only MENU_URL and MENU_MAX_AGE_SECONDS, so the menu still shows if the rest of the quote config is broken.
 *
 * POST /api/menu: a buyer asks for a basket to be put on the menu (`requestRoute` in api/_lib/request-route.ts). It shares
 * this file because the build is at the Hobby plan's limit of 12 functions.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'POST') return requestRoute(request);
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' });
    const url = process.env.MENU_URL?.trim();
    const maxAge = Number(process.env.MENU_MAX_AGE_SECONDS || 48 * 3600);
    if (!url) return json({ error: 'prices_unavailable', message: 'Prices are updating. Try again in a few minutes.' }, 503);
    try {
      const menu = await fetchMenu(url);
      const ageSeconds = menuAge(menu, Math.floor(Date.now() / 1000));
      return json({ menu, ageSeconds, stale: ageSeconds > maxAge || ageSeconds < -300 }, 200, {
        'cache-control': 'public, s-maxage=60, stale-while-revalidate=60',
      });
    } catch (e) {
      console.error(JSON.stringify({ service: 'menu', event: 'menu_error', error: String(e) }));
      return json({ error: 'prices_unavailable', message: 'Prices are updating. Try again in a few minutes.' }, 503);
    }
  },
};
