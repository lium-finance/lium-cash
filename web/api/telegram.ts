import { timingSafeEqual } from 'node:crypto';
import { json } from './_lib/deps.js';
import { storeFromEnv, upstash } from './_lib/redis.js';
import { handleTelegramUpdate } from './_lib/reminders.js';

/**
 * POST /api/telegram: the reminders bot's webhook. Telegram sends the secret given to setWebhook in the
 * X-Telegram-Bot-Api-Secret-Token header; anything without it is refused. Register once:
 *   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
 *     -d url=https://<site>/api/telegram -d secret_token=$TELEGRAM_WEBHOOK_SECRET -d allowed_updates='["message"]'
 */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim();
    const store = storeFromEnv(process.env);
    if (!token || !secret || !store) return json({ error: 'not_configured' }, 503);
    const got = Buffer.from(request.headers.get('x-telegram-bot-api-secret-token') ?? '');
    const want = Buffer.from(secret);
    if (got.length !== want.length || !timingSafeEqual(got, want)) return json({ error: 'forbidden' }, 403);
    let update: unknown;
    try {
      update = await request.json();
    } catch {
      return json({ ok: true }); // never make Telegram retry a malformed update
    }
    const reply = async (chatId: string, text: string) => {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
    };
    try {
      const outcome = await handleTelegramUpdate(update, upstash(store.url, store.token), reply);
      console.log(JSON.stringify({ service: 'telegram', event: outcome }));
    } catch (e) {
      console.error(JSON.stringify({ service: 'telegram', event: 'error', error: String(e).replace(token, '<token>') }));
    }
    return json({ ok: true });
  },
};
