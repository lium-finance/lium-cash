/**
 * The text a wallet signs to change its payment reminders (DT9). Built the same way by the app (which asks the
 * wallet to sign it) and by /api/reminders (which checks the signature against it), so a signature only ever
 * covers the exact change shown to the buyer. No contact data goes on chain; the signature never leaves the API.
 */
export type ReminderAction = 'email' | 'telegram' | 'off';
export type ReminderChannel = 'email' | 'telegram' | 'all';

export interface ReminderRequest {
  action: ReminderAction;
  wallet: string; // checksummed
  email?: string; // for "email"
  channel?: ReminderChannel; // for "off"
  issued: string; // ISO time; the API accepts 10 minutes either side
}

export function reminderMessage(r: ReminderRequest): string {
  const what =
    r.action === 'email' ? `Send payment reminders to ${r.email}`
      : r.action === 'telegram' ? 'Send payment reminders on Telegram'
        : r.channel === 'all' ? 'Stop all payment reminders' : `Stop payment reminders by ${r.channel === 'email' ? 'email' : 'Telegram'}`;
  // The name is BRAND in plans.ts, written out because this file also ships in the browser (reminders.test.ts checks they agree).
  return ['LIUM cash reminders', what, `Wallet: ${r.wallet}`, `Issued: ${r.issued}`].join('\n');
}

export const EMAIL_RE = /^[^\s@<>(),;:"]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/i;

/** Trimmed and lower-cased: the form that is signed, checked and stored. The app normalises before signing. */
export const normaliseEmail = (raw: string) => raw.trim().toLowerCase();
