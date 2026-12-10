import { verifyMessage, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import remindersHandler from '../api/reminders.js';
import telegramHandler from '../api/telegram.js';
import { BRAND } from '../api/_lib/plans.js';
import type { Redis } from '../api/_lib/redis.js';
import { normaliseEmail, reminderMessage, type ReminderRequest } from '../api/_lib/reminderMessage.js';
import { handleReminders, handleTelegramUpdate, MAX_TRIES, reminderStatus, type RemindersDeps } from '../api/_lib/reminders.js';

const buyer = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const other = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const NOW = Date.parse('2026-12-02T12:00:00Z') / 1000;
const ISSUED = '2026-12-02T11:59:00.000Z';

/** Enough of Redis for the reminders: GET, SET (NX, EX, KEEPTTL), DEL. */
function memoryRedis() {
  const m = new Map<string, string>();
  const redis: Redis = {
    async cmd<T>(...args: (string | number)[]) {
      const [op, key, value, ...opts] = args.map(String);
      if (op === 'GET') return (m.get(key) ?? null) as T;
      if (op === 'DEL') return (m.delete(key) ? 1 : 0) as T;
      if (op === 'SET') {
        if (opts.includes('NX') && m.has(key)) return null as T;
        m.set(key, value);
        return 'OK' as T;
      }
      throw new Error(`unsupported ${op}`);
    },
  };
  return { m, redis };
}

function deps(over: Partial<RemindersDeps> = {}) {
  const { m, redis } = memoryRedis();
  const mails: { to: string; text: string }[] = [];
  const d: RemindersDeps = {
    redis,
    verify: (address, message, signature) => verifyMessage({ address, message, signature }),
    sendEmail: async (to, _s, text) => { mails.push({ to, text }); return true; },
    telegramBot: 'liumcash_bot',
    now: () => NOW,
    randomCode: () => '123456',
    randomToken: () => 'tok_0123456789abcdefXYZ',
    ...over,
  };
  return { d, m, mails };
}

const signed = async (r: Omit<ReminderRequest, 'wallet' | 'issued'>, by = buyer, issued = ISSUED) => ({
  ...r, wallet: buyer.address, issued, signature: await by.signMessage({ message: reminderMessage({ ...r, wallet: buyer.address, issued }) }),
});
const key = `remind:${buyer.address.toLowerCase()}`;

describe('reminders opt-in (DT9)', () => {
  it('starts off, and says which channels this deployment has', async () => {
    const { d } = deps({ telegramBot: null });
    expect(await reminderStatus(buyer.address, d)).toEqual({ on: false, email: false, telegram: false, pendingEmail: false, channels: { email: true, telegram: false } });
  });

  it('email: signed request, a code by email, then the address is stored', async () => {
    const { d, m, mails } = deps();
    const r = await handleReminders(await signed({ action: 'email', email: normaliseEmail(' Buyer@Example.com ') }), d);
    expect(r).toEqual({ status: 200, body: { sent: true } });
    expect(mails).toEqual([{ to: 'buyer@example.com', text: expect.stringContaining('123456') }]);
    expect(m.has(key)).toBe(false); // nothing stored until the code comes back
    expect((await reminderStatus(buyer.address, d)).pendingEmail).toBe(true);
    const ok = await handleReminders({ action: 'verify', wallet: buyer.address, code: '123456' }, d);
    expect(ok.body).toMatchObject({ on: true, email: true, pendingEmail: false });
    expect(JSON.parse(m.get(key)!)).toEqual({ email: 'buyer@example.com' });
  });

  it('refuses a bad address, another wallet’s signature and an old signature', async () => {
    const { d, mails } = deps();
    expect((await handleReminders(await signed({ action: 'email', email: 'not-an-email' }), d)).body).toMatchObject({ error: 'bad_email' });
    expect((await handleReminders(await signed({ action: 'email', email: 'a@b.co' }, other), d)).status).toBe(401);
    expect((await handleReminders(await signed({ action: 'email', email: 'a@b.co' }, buyer, '2026-12-02T11:00:00.000Z'), d)).body).toMatchObject({ error: 'signature_expired' });
    // A signature for one address cannot be reused for another.
    const s = await signed({ action: 'email', email: 'a@b.co' });
    expect((await handleReminders({ ...s, email: 'attacker@evil.co' }, d)).status).toBe(401);
    expect(mails).toHaveLength(0);
  });

  it('one code a minute, and five wrong codes end it', async () => {
    const { d, m } = deps();
    await handleReminders(await signed({ action: 'email', email: 'a@b.co' }), d);
    expect((await handleReminders(await signed({ action: 'email', email: 'a@b.co' }), d)).status).toBe(429);
    for (let i = 1; i < MAX_TRIES; i++) {
      expect((await handleReminders({ action: 'verify', wallet: buyer.address, code: '000000' }, d)).body).toMatchObject({ error: 'bad_code' });
    }
    expect((await handleReminders({ action: 'verify', wallet: buyer.address, code: '000000' }, d)).body).toMatchObject({ error: 'code_expired' });
    expect((await handleReminders({ action: 'verify', wallet: buyer.address, code: '123456' }, d)).body).toMatchObject({ error: 'code_expired' });
    expect(m.has(key)).toBe(false);
  });

  it('telegram: a signed link, then /start in the bot links the chat, /stop unlinks it', async () => {
    const { d, m } = deps();
    const r = await handleReminders(await signed({ action: 'telegram' }), d);
    expect(r.body).toEqual({ link: 'https://t.me/liumcash_bot?start=tok_0123456789abcdefXYZ' });
    const replies: string[] = [];
    const reply = async (_c: string, t: string) => { replies.push(t); };
    expect(await handleTelegramUpdate({ message: { chat: { id: 4242 }, text: '/start tok_0123456789abcdefXYZ' } }, d.redis, reply)).toBe('linked');
    expect(JSON.parse(m.get(key)!)).toEqual({ telegram: '4242' });
    expect(replies[0]).toMatch(/^Reminders are on for wallet 0x/);
    // The link works once.
    expect(await handleTelegramUpdate({ message: { chat: { id: 9999 }, text: '/start tok_0123456789abcdefXYZ' } }, d.redis, reply)).toBe('expired');
    expect(await handleTelegramUpdate({ message: { chat: { id: 4242 }, text: '/stop' } }, d.redis, reply)).toBe('stopped');
    expect(m.has(key)).toBe(false);
  });

  it('off: stop one channel or all, signed', async () => {
    const { d, m } = deps();
    m.set(key, JSON.stringify({ email: 'a@b.co', telegram: '4242' }));
    m.set('tgchat:4242', buyer.address.toLowerCase());
    expect((await handleReminders(await signed({ action: 'off', channel: 'email' }), d)).body).toMatchObject({ on: true, email: false, telegram: true });
    expect((await handleReminders(await signed({ action: 'off', channel: 'all' }, other), d)).status).toBe(401);
    expect((await handleReminders(await signed({ action: 'off', channel: 'all' }), d)).body).toMatchObject({ on: false });
    expect(m.has(key) || m.has('tgchat:4242')).toBe(false);
  });

  it('a channel this deployment does not have is refused before anything is signed or sent', async () => {
    const { d } = deps({ sendEmail: null, telegramBot: null });
    expect((await handleReminders(await signed({ action: 'email', email: 'a@b.co' }), d)).body).toMatchObject({ error: 'email_off' });
    expect((await handleReminders(await signed({ action: 'telegram' }), d)).body).toMatchObject({ error: 'telegram_off' });
  });

  it('the message says exactly what is being changed', () => {
    const msg = reminderMessage({ action: 'email', wallet: buyer.address as Address, email: 'a@b.co', issued: ISSUED });
    expect(msg).toBe(`${BRAND} reminders\nSend payment reminders to a@b.co\nWallet: ${buyer.address}\nIssued: ${ISSUED}`);
  });
});

describe('reminders handlers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('without a store: GET says nothing is available, POST answers 503', async () => {
    for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) vi.stubEnv(k, '');
    const g = await remindersHandler.fetch(new Request(`https://lium.cash/api/reminders?wallet=${buyer.address}`));
    expect(await g.json()).toMatchObject({ on: false, channels: { email: false, telegram: false } });
    const p = await remindersHandler.fetch(new Request('https://lium.cash/api/reminders', { method: 'POST', body: '{}' }));
    expect(p.status).toBe(503);
  });

  it('the Telegram webhook refuses calls without the secret', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '123:abc');
    vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', 's3cret-s3cret');
    vi.stubEnv('KV_REST_API_URL', 'https://kv.example');
    vi.stubEnv('KV_REST_API_TOKEN', 'kv');
    const r = await telegramHandler.fetch(new Request('https://lium.cash/api/telegram', { method: 'POST', body: '{}', headers: { 'x-telegram-bot-api-secret-token': 'wrong' } }));
    expect(r.status).toBe(403);
  });

});
