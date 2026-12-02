import { randomBytes, randomInt } from 'node:crypto';
import { createPublicClient, http, type PublicClient } from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { storeFromEnv, upstash } from './redis.js';
import type { RemindersDeps } from './reminders.js';

/** Builds the reminders dependencies from the environment; null when the store is not configured. */
export function remindersDeps(env: Record<string, string | undefined> = process.env): RemindersDeps | null {
  const store = storeFromEnv(env);
  if (!store) return null;
  const chain = env.QUOTE_CHAIN_ID?.trim() === '8453' ? base : baseSepolia;
  const client = createPublicClient({ chain, transport: http(env.QUOTE_RPC_URL?.trim() || undefined, { timeout: 8000 }) }) as PublicClient;
  const resendKey = env.RESEND_API_KEY?.trim();
  const from = env.REMINDER_FROM_EMAIL?.trim();
  const bot = env.TELEGRAM_BOT_NAME?.trim();
  const telegramReady = !!(bot && env.TELEGRAM_BOT_TOKEN?.trim() && env.TELEGRAM_WEBHOOK_SECRET?.trim());
  return {
    redis: upstash(store.url, store.token),
    verify: (address, message, signature) => client.verifyMessage({ address, message, signature }),
    sendEmail: resendKey && from
      ? async (to, subject, text) => {
          const r = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { authorization: `Bearer ${resendKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ from, to: [to], subject, text }),
            signal: AbortSignal.timeout(8000),
          });
          return r.ok;
        }
      : null,
    telegramBot: telegramReady ? bot!.replace(/^@/, '') : null,
    now: () => Math.floor(Date.now() / 1000),
    randomCode: () => String(randomInt(0, 1_000_000)).padStart(6, '0'),
    randomToken: () => randomBytes(18).toString('base64url'),
    log: (event, detail) => console.log(JSON.stringify({ service: 'reminders', event, ...detail })),
  };
}
