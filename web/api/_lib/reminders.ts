import { createHash } from 'node:crypto';
import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';
import type { Redis } from './redis.js';
import { BRAND } from './plans.js';
import { EMAIL_RE, normaliseEmail, reminderMessage, type ReminderAction, type ReminderChannel } from './reminderMessage.js';

/**
 * Payment reminders opt-in (DT9, D10). The keeper (keeper/lium_keeper/tasks.py) sends a reminder 3 days and 1 day
 * before each due date to whatever is at remind:<wallet>. This module is the only writer of that key.
 *
 * Redis layout (the same Upstash store as the invites):
 *   remind:<wallet>          {"email"?: address, "telegram"?: chat id}   verified channels only
 *   remind-code:<wallet>     {"email", "hash", "tries"}   an email waiting for its code, 15 minutes
 *   remind-rate:<wallet>     "1"   one code email a minute per wallet
 *   tglink:<token>           <wallet>   a Telegram /start link, 15 minutes
 *   tgchat:<chat id>         <wallet>   so /stop in Telegram knows whose reminders to stop
 *
 * Every change is signed by the wallet (reminderMessage). An email is stored only after its 6-digit code comes
 * back; a Telegram chat only after the buyer presses Start in the bot. Nothing touches the chain.
 */
export const CODE_TTL = 15 * 60;
export const LINK_TTL = 15 * 60;
export const MAX_TRIES = 5;
export const SIGNATURE_WINDOW = 10 * 60;

export interface RemindersDeps {
  redis: Redis;
  /** EOA, ERC-1271 and ERC-6492 (undeployed smart wallet) signatures. */
  verify(wallet: Address, message: string, signature: Hex): Promise<boolean>;
  sendEmail: ((to: string, subject: string, text: string) => Promise<boolean>) | null;
  telegramBot: string | null; // the bot's username, for t.me links
  now(): number; // unix seconds
  randomCode(): string; // 6 digits
  randomToken(): string; // URL-safe, at least 16 bytes
  log?(event: string, detail: Record<string, unknown>): void;
}

export interface Status {
  on: boolean;
  email: boolean;
  telegram: boolean;
  pendingEmail: boolean;
  channels: { email: boolean; telegram: boolean };
}

type Reply = { status: number; body: object };
const err = (status: number, error: string, message: string): Reply => ({ status, body: { error, message } });

const hashCode = (wallet: string, code: string) => createHash('sha256').update(`${wallet.toLowerCase()}:${code}`).digest('hex');

async function readSub(redis: Redis, wallet: Address): Promise<{ email?: string; telegram?: string }> {
  const raw = await redis.cmd<string | null>('GET', `remind:${wallet.toLowerCase()}`);
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return typeof v === 'object' && v ? v : {};
  } catch {
    return {};
  }
}

async function writeSub(redis: Redis, wallet: Address, sub: { email?: string; telegram?: string }) {
  const key = `remind:${wallet.toLowerCase()}`;
  if (!sub.email && !sub.telegram) await redis.cmd('DEL', key);
  else await redis.cmd('SET', key, JSON.stringify(sub));
}

/** Booleans only: whether reminders are on, never the address or chat. */
export async function reminderStatus(wallet: Address, d: RemindersDeps): Promise<Status> {
  const sub = await readSub(d.redis, wallet);
  const pending = await d.redis.cmd<string | null>('GET', `remind-code:${wallet.toLowerCase()}`);
  return {
    on: !!(sub.email || sub.telegram),
    email: !!sub.email,
    telegram: !!sub.telegram,
    pendingEmail: !!pending,
    channels: { email: !!d.sendEmail, telegram: !!d.telegramBot },
  };
}

async function checkSigned(b: Record<string, unknown>, action: ReminderAction, wallet: Address, d: RemindersDeps, extra: { email?: string; channel?: ReminderChannel }): Promise<Reply | null> {
  if (typeof b.issued !== 'string' || !isHex(b.signature)) return err(400, 'bad_request', 'Sign the change in your wallet first.');
  const t = Date.parse(b.issued) / 1000;
  if (!Number.isFinite(t) || Math.abs(d.now() - t) > SIGNATURE_WINDOW) return err(400, 'signature_expired', 'That signature is too old. Try again.');
  const message = reminderMessage({ action, wallet, issued: b.issued, ...extra });
  let ok = false;
  try {
    ok = await d.verify(wallet, message, b.signature);
  } catch (e) {
    d.log?.('reminders_verify_error', { error: String(e) });
    return err(503, 'unavailable', 'We could not check your signature right now. Try again in a minute.');
  }
  return ok ? null : err(401, 'bad_signature', 'That signature is not from this wallet.');
}

/** POST /api/reminders: { action: "email" | "verify" | "telegram" | "off", wallet, ... }. */
export async function handleReminders(raw: unknown, d: RemindersDeps): Promise<Reply> {
  if (typeof raw !== 'object' || raw === null) return err(400, 'bad_request', 'Send a JSON object.');
  const b = raw as Record<string, unknown>;
  if (typeof b.wallet !== 'string' || !isAddress(b.wallet)) return err(400, 'bad_request', 'Send the wallet address.');
  const wallet = getAddress(b.wallet);
  const w = wallet.toLowerCase();

  if (b.action === 'email') {
    if (!d.sendEmail) return err(503, 'email_off', 'Email reminders are not available yet.');
    const email = typeof b.email === 'string' ? normaliseEmail(b.email) : '';
    if (!EMAIL_RE.test(email) || email.length > 254) return err(400, 'bad_email', 'Check the email address.');
    const bad = await checkSigned(b, 'email', wallet, d, { email });
    if (bad) return bad;
    const fresh = await d.redis.cmd<string | null>('SET', `remind-rate:${w}`, '1', 'NX', 'EX', 60);
    if (fresh !== 'OK') return err(429, 'slow_down', 'We just sent a code. Wait a minute before asking for another.');
    const code = d.randomCode();
    await d.redis.cmd('SET', `remind-code:${w}`, JSON.stringify({ email, hash: hashCode(w, code), tries: 0 }), 'EX', CODE_TTL);
    const sent = await d.sendEmail(email, `Your ${BRAND} code`, `Your ${BRAND} code is ${code}. It works for 15 minutes.\n\nYou asked for payment reminders for wallet ${wallet}. If that wasn't you, ignore this email.`);
    if (!sent) return err(502, 'email_failed', 'We could not send the code. Check the address and try again.');
    return { status: 200, body: { sent: true } };
  }

  if (b.action === 'verify') {
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    const raw = await d.redis.cmd<string | null>('GET', `remind-code:${w}`);
    if (!raw) return err(410, 'code_expired', 'That code has expired. Ask for a new one.');
    const pending = JSON.parse(raw) as { email: string; hash: string; tries: number };
    if (!/^\d{6}$/.test(code) || hashCode(w, code) !== pending.hash) {
      pending.tries += 1;
      if (pending.tries >= MAX_TRIES) {
        await d.redis.cmd('DEL', `remind-code:${w}`);
        return err(410, 'code_expired', 'Too many wrong codes. Ask for a new one.');
      }
      await d.redis.cmd('SET', `remind-code:${w}`, JSON.stringify(pending), 'KEEPTTL');
      return err(400, 'bad_code', 'That code is not right. Check the email and try again.');
    }
    await d.redis.cmd('DEL', `remind-code:${w}`);
    const sub = await readSub(d.redis, wallet);
    await writeSub(d.redis, wallet, { ...sub, email: pending.email });
    d.log?.('reminders_email_on', {});
    return { status: 200, body: await reminderStatus(wallet, d) };
  }

  if (b.action === 'telegram') {
    if (!d.telegramBot) return err(503, 'telegram_off', 'Telegram reminders are not available yet.');
    const bad = await checkSigned(b, 'telegram', wallet, d, {});
    if (bad) return bad;
    const token = d.randomToken();
    await d.redis.cmd('SET', `tglink:${token}`, w, 'EX', LINK_TTL);
    return { status: 200, body: { link: `https://t.me/${d.telegramBot}?start=${token}` } };
  }

  if (b.action === 'off') {
    const channel = b.channel === 'email' || b.channel === 'telegram' || b.channel === 'all' ? b.channel : null;
    if (!channel) return err(400, 'bad_request', 'Say which reminders to stop.');
    const bad = await checkSigned(b, 'off', wallet, d, { channel });
    if (bad) return bad;
    const sub = await readSub(d.redis, wallet);
    if ((channel === 'telegram' || channel === 'all') && sub.telegram) await d.redis.cmd('DEL', `tgchat:${sub.telegram}`);
    if (channel === 'all') await d.redis.cmd('DEL', `remind-code:${w}`);
    await writeSub(d.redis, wallet, {
      email: channel === 'email' || channel === 'all' ? undefined : sub.email,
      telegram: channel === 'telegram' || channel === 'all' ? undefined : sub.telegram,
    });
    return { status: 200, body: await reminderStatus(wallet, d) };
  }

  return err(400, 'bad_request', 'Unknown action.');
}

/**
 * The Telegram bot's webhook: "/start <token>" links the chat to the wallet that asked for the link; "/stop" turns
 * Telegram reminders off for whichever wallet the chat is linked to. Replies go back through `reply`.
 */
export async function handleTelegramUpdate(update: unknown, redis: Redis, reply: (chatId: string, text: string) => Promise<void>): Promise<string> {
  const msg = (update as { message?: { chat?: { id?: number | string }; text?: string } })?.message;
  const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : null;
  const text = msg?.text?.trim() ?? '';
  if (!chatId) return 'ignored';
  const start = text.match(/^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{16,64})$/);
  if (start) {
    const wallet = await redis.cmd<string | null>('GET', `tglink:${start[1]}`);
    if (!wallet) {
      await reply(chatId, `That link has expired. Open ${BRAND} and press "Link Telegram" again.`);
      return 'expired';
    }
    await redis.cmd('DEL', `tglink:${start[1]}`);
    const sub = await readSub(redis, wallet as Address);
    if (sub.telegram && sub.telegram !== chatId) await redis.cmd('DEL', `tgchat:${sub.telegram}`);
    await writeSub(redis, wallet as Address, { ...sub, telegram: chatId });
    await redis.cmd('SET', `tgchat:${chatId}`, wallet);
    await reply(chatId, `Reminders are on for wallet ${wallet.slice(0, 6)}…${wallet.slice(-4)}. We'll message you before each payment is due. Send /stop to turn them off.`);
    return 'linked';
  }
  if (/^\/stop(?:@\w+)?$/.test(text)) {
    const wallet = await redis.cmd<string | null>('GET', `tgchat:${chatId}`);
    if (wallet) {
      const sub = await readSub(redis, wallet as Address);
      if (sub.telegram === chatId) await writeSub(redis, wallet as Address, { ...sub, telegram: undefined });
      await redis.cmd('DEL', `tgchat:${chatId}`);
    }
    await reply(chatId, `Telegram reminders are off. You can turn them on again on ${BRAND}.`);
    return 'stopped';
  }
  await reply(chatId, `This bot sends ${BRAND} payment reminders. Turn them on from your plan on ${BRAND}.`);
  return 'help';
}
