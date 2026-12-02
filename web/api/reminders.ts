import { getAddress, isAddress } from 'viem';
import { json } from './_lib/deps.js';
import { handleReminders, reminderStatus } from './_lib/reminders.js';
import { remindersDeps } from './_lib/remindersDeps.js';

/**
 * GET  /api/reminders?wallet=0x…  {on, email, telegram, pendingEmail, channels} (booleans only)
 * POST /api/reminders  {action: "email" | "verify" | "telegram" | "off", wallet, ...}: see api/_lib/reminders.ts.
 * Without a store (UPSTASH_* or KV_REST_API_*), GET says no channel is available and POST answers 503.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const deps = remindersDeps();
    if (request.method === 'GET') {
      const wallet = new URL(request.url).searchParams.get('wallet') ?? '';
      if (!isAddress(wallet)) return json({ error: 'bad_request', message: 'Send ?wallet=0x…' }, 400);
      if (!deps) return json({ on: false, email: false, telegram: false, pendingEmail: false, channels: { email: false, telegram: false } });
      try {
        return json(await reminderStatus(getAddress(wallet), deps));
      } catch (e) {
        console.error(JSON.stringify({ service: 'reminders', event: 'status_error', error: String(e) }));
        return json({ error: 'unavailable', message: 'Reminders are unavailable right now.' }, 503);
      }
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' });
    if (!deps) return json({ error: 'unavailable', message: 'Reminders are not set up yet.' }, 503);
    const text = await request.text();
    if (text.length > 4096) return json({ error: 'bad_request' }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: 'bad_request', message: 'Send JSON.' }, 400);
    }
    try {
      const r = await handleReminders(body, deps);
      return json(r.body, r.status);
    } catch (e) {
      console.error(JSON.stringify({ service: 'reminders', event: 'unexpected', error: String(e) }));
      return json({ error: 'unavailable', message: 'Reminders are unavailable right now. Try again in a minute.' }, 503);
    }
  },
};
