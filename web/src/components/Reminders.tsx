import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Address } from 'viem';
import { useSignMessage } from 'wagmi';
import { DOCS_URL, network } from '../config';
import { EMAIL_RE } from '../../api/_lib/reminderMessage';
import { changeReminders, postReminders, useReminderStatus, type ReminderStatus } from '../lib/reminders';
import { isRejection } from '../lib/tx';
import { Sheet } from './Sheet';

const CADENCE = network.testnet ? 'before each payment' : '3 days and 1 day before each payment';

function Bell() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M9 2.5C6.5 2.5 4.75 4.4 4.75 6.75V10L3.5 12.5H14.5L13.25 10V6.75C13.25 4.4 11.5 2.5 9 2.5Z" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M7.25 14.5C7.6 15.3 8.25 15.75 9 15.75C9.75 15.75 10.4 15.3 10.75 14.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

const NO_CHANNELS: ReminderStatus = { on: false, email: false, telegram: false, pendingEmail: false, channels: { email: false, telegram: false } };

/**
 * The reminders row (Paper "You own it", D10, DT9): "Remind me" when off, "Reminders on" when on. When this
 * deployment has no email or Telegram channel (or its status cannot be read), the row still opens the sheet for
 * the calendar and AI agent links, which need neither.
 */
export function RemindersRow({ wallet }: { wallet: Address }) {
  const status = useReminderStatus(wallet);
  const [open, setOpen] = useState(false);
  const s = status.data ?? (status.isError ? NO_CHANNELS : undefined);
  if (!s) return null;
  const messages = s.channels.email || s.channels.telegram;
  const by = [s.email && 'email', s.telegram && 'Telegram'].filter(Boolean).join(' and ');
  return (
    <div className="remind-row section">
      <Bell />
      <p style={{ margin: 0, flex: 1 }}>
        {!messages ? 'See every due date in your calendar or your AI agent.' : s.on ? `Reminders on: ${CADENCE}, by ${by}.` : s.pendingEmail ? 'Check your email for your code.' : `Get a reminder ${CADENCE}.`}
      </p>
      <button className="btn btn-outline btn-sm" onClick={() => setOpen(true)}>{!messages ? 'Set up' : s.on ? 'Change' : s.pendingEmail ? 'Enter code' : 'Remind me'}</button>
      {open && <RemindersSheet wallet={wallet} status={s} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** A link the buyer copies into another app. Read-only: nothing here asks the wallet to sign. */
function CopyLink({ id, labelledBy, link }: { id: string; labelledBy: string; link: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      (document.getElementById(id) as HTMLInputElement | null)?.select(); // no clipboard access: leave it selected to copy by hand
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }
  return (
    <div className="invite-form">
      <input id={id} className="input" readOnly value={link} aria-labelledby={labelledBy} onFocus={(e) => e.currentTarget.select()} style={{ textTransform: 'none' }} />
      <button type="button" className="btn btn-outline btn-sm" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
      <span className="sr-only" role="status">{copied ? 'Link copied' : ''}</span>
    </div>
  );
}

function RemindersSheet({ wallet, status, onClose }: { wallet: Address; status: ReminderStatus; onClose: () => void }) {
  const { signMessageAsync } = useSignMessage();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(status.pendingEmail);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = (s?: unknown): void => {
    if (s) queryClient.setQueryData(['reminders', wallet.toLowerCase()], s);
    else void queryClient.invalidateQueries({ queryKey: ['reminders', wallet.toLowerCase()] });
  };

  async function act(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(isRejection(e) ? 'You cancelled in your wallet. Nothing changed.' : (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const emailOk = EMAIL_RE.test(email.trim());
  const messages = status.channels.email || status.channels.telegram;
  const base = `${window.location.origin}/api/agent`;
  return (
    <Sheet labelledBy="remind-h" onClose={onClose}>
      <h2 id="remind-h" className="heading">Payment reminders</h2>
      <p className="muted" style={{ margin: 0 }}>
        {messages
          ? `We'll message you ${CADENCE}. Your wallet asks you to sign each change; it costs nothing.`
          : 'See every due date in your calendar, or let your AI agent keep track of your payments.'}
      </p>

      {status.channels.email && (
        <section className="remind-channel" aria-labelledby="remind-email-h">
          <h3 id="remind-email-h" className="row-name" style={{ margin: 0 }}>Email</h3>
          {status.email ? (
            <div className="remind-on">
              <span>On</span>
              <button className="link-btn" disabled={!!busy} onClick={() => act('off-email', async () => refresh(await changeReminders(signMessageAsync, wallet, { action: 'off', channel: 'email' })))}>Turn off</button>
            </div>
          ) : !codeSent ? (
            <form className="invite-form" onSubmit={(e) => { e.preventDefault(); act('email', async () => { await changeReminders(signMessageAsync, wallet, { action: 'email', email }); setCodeSent(true); refresh(); }); }}>
              <label htmlFor="remind-email" className="sr-only">Email address</label>
              <input id="remind-email" className="input" type="email" inputMode="email" autoComplete="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} data-autofocus />
              <button className="btn btn-outline btn-sm" disabled={!emailOk || !!busy}>{busy === 'email' ? 'Sending code…' : 'Send code'}</button>
            </form>
          ) : (
            <form className="invite-form" onSubmit={(e) => { e.preventDefault(); act('verify', async () => { refresh(await postReminders({ action: 'verify', wallet, code })); setCodeSent(false); setCode(''); }); }}>
              <label htmlFor="remind-code" className="sr-only">6-digit code from the email</label>
              <input id="remind-code" className="input" inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} data-autofocus />
              <button className="btn btn-outline btn-sm" disabled={code.length !== 6 || !!busy}>Confirm</button>
              <p className="field-help" style={{ flexBasis: '100%' }}>
                We emailed you a code. It works for 15 minutes.{' '}
                <button type="button" className="link-btn" onClick={() => setCodeSent(false)}>Use another address</button>
              </p>
            </form>
          )}
        </section>
      )}

      {status.channels.telegram && (
        <section className="remind-channel" aria-labelledby="remind-tg-h">
          <h3 id="remind-tg-h" className="row-name" style={{ margin: 0 }}>Telegram</h3>
          {status.telegram ? (
            <div className="remind-on">
              <span>On</span>
              <button className="link-btn" disabled={!!busy} onClick={() => act('off-tg', async () => refresh(await changeReminders(signMessageAsync, wallet, { action: 'off', channel: 'telegram' })))}>Turn off</button>
            </div>
          ) : link ? (
            <div className="stack">
              <a className="btn btn-primary btn-sm" href={link} target="_blank" rel="noreferrer">Open Telegram</a>
              <p className="field-help" style={{ margin: 0 }}>
                Press Start in the bot, then come back. The link works once, for 15 minutes.{' '}
                <button type="button" className="link-btn" onClick={() => refresh()}>Check again</button>
              </p>
            </div>
          ) : (
            <button className="btn btn-outline btn-sm" disabled={!!busy} onClick={() => act('tg', async () => setLink(String((await changeReminders(signMessageAsync, wallet, { action: 'telegram' })).link)))}>
              {busy === 'tg' ? 'Confirm in your wallet…' : 'Link Telegram'}
            </button>
          )}
        </section>
      )}

      <section className="remind-channel" aria-labelledby="remind-cal-h">
        <h3 id="remind-cal-h" className="row-name" style={{ margin: 0 }}>Calendar</h3>
        <CopyLink id="remind-cal" labelledBy="remind-cal-h" link={`${base}/calendar?wallet=${wallet}`} />
        <p className="field-help">Add this link to your calendar app as a subscription. It shows every due date and keeps itself up to date. Alerts depend on your calendar app.</p>
      </section>

      <section className="remind-channel" aria-labelledby="remind-agent-h">
        <h3 id="remind-agent-h" className="row-name" style={{ margin: 0 }}>AI agent</h3>
        <CopyLink id="remind-agent" labelledBy="remind-agent-h" link={`${base}/plans?wallet=${wallet}`} />
        <p className="field-help">
          Give this link to your AI agent, such as Claude or ChatGPT. It can read your plans and due dates and get a payment ready for you to approve. The link cannot move money.{' '}
          <a href={`${DOCS_URL}/using/ai-agent`} target="_blank" rel="noreferrer">How to set it up</a>
        </p>
      </section>

      <div aria-live="polite">{error && <p className="notice notice-error" role="alert">{error}</p>}</div>
      {messages && <p className="legal">We use your email or Telegram only for these reminders. Nothing goes on chain. Turn them off here any time, or send /stop to the bot.</p>}
      <p className="legal">Anyone who has a link can see this wallet's plans and due dates, which are already public on the network. The links cannot change anything.</p>
      {status.on && (
        <button className="btn btn-outline" disabled={!!busy} onClick={() => act('off-all', async () => refresh(await changeReminders(signMessageAsync, wallet, { action: 'off', channel: 'all' })))}>
          Turn all reminders off
        </button>
      )}
      <button className="btn btn-primary" onClick={onClose}>Done</button>
    </Sheet>
  );
}
