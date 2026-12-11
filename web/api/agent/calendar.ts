import { getAddress, isAddress } from 'viem';
import { calendarFeed } from '../_lib/calendar.js';
import { json } from '../_lib/deps.js';
import { plansFromEnv } from '../_lib/plans.js';

/**
 * GET /api/agent/calendar?wallet=0x…  The wallet's payments still to come as a calendar feed (iCalendar).
 * Public chain data, no sign-in. Calendar apps fetch it every few hours, so the edge may keep it for 5 minutes.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
    const url = new URL(request.url);
    const wallet = url.searchParams.get('wallet') ?? '';
    if (!isAddress(wallet)) return json({ error: 'bad_request', message: 'Send ?wallet=0x… (the wallet that owns the plans).' }, 400);
    const deps = plansFromEnv();
    if (!deps) return json({ error: 'unavailable', message: 'The calendar is unavailable right now.' }, 503);
    try {
      const [{ usdc, plans }, baskets] = await Promise.all([deps.reader.plansOf(getAddress(wallet)), deps.baskets?.reader.plansOf(getAddress(wallet))]);
      const basketDates = baskets && deps.baskets ? { book: deps.baskets.book, usdc: baskets.usdc, plans: baskets.plans } : undefined;
      return new Response(calendarFeed(plans, usdc, deps, url.origin, Math.floor(Date.now() / 1000), basketDates), {
        headers: {
          'content-type': 'text/calendar; charset=utf-8',
          'content-disposition': 'inline; filename="lium-own-payments.ics"',
          'cache-control': 'public, max-age=0, s-maxage=300',
          'access-control-allow-origin': '*',
        },
      });
    } catch (e) {
      console.error(JSON.stringify({ service: 'agent', event: 'calendar_error', error: String(e) }));
      return json({ error: 'unavailable', message: 'The calendar is unavailable right now. Try again in a minute.' }, 503);
    }
  },
};
