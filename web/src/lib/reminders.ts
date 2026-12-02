import { useQuery } from '@tanstack/react-query';
import type { Address } from 'viem';
import { normaliseEmail, reminderMessage, type ReminderAction, type ReminderChannel } from '../../api/_lib/reminderMessage';

/** /api/reminders (api/_lib/reminders.ts): booleans only. */
export interface ReminderStatus {
  on: boolean;
  email: boolean;
  telegram: boolean;
  pendingEmail: boolean;
  channels: { email: boolean; telegram: boolean };
}

export function useReminderStatus(wallet?: Address) {
  return useQuery({
    queryKey: ['reminders', wallet?.toLowerCase()],
    queryFn: async (): Promise<ReminderStatus> => {
      const r = await fetch(`/api/reminders?wallet=${wallet}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('reminders unavailable');
      return r.json();
    },
    enabled: !!wallet,
    staleTime: 15_000,
    refetchOnWindowFocus: true, // back from Telegram after pressing Start
    retry: 1,
  });
}

export type Sign = (args: { message: string }) => Promise<`0x${string}`>;

/** Signs the exact change with the wallet and sends it. Throws with the API's message on a refusal. */
export async function changeReminders(sign: Sign, wallet: Address, change: { action: ReminderAction; email?: string; channel?: ReminderChannel }) {
  const email = change.email !== undefined ? normaliseEmail(change.email) : undefined;
  const issued = new Date().toISOString();
  const signature = await sign({ message: reminderMessage({ action: change.action, wallet, email, channel: change.channel, issued }) });
  return postReminders({ ...change, email, wallet, issued, signature });
}

export async function postReminders(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await fetch('/api/reminders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { message?: string }).message ?? 'Reminders are unavailable right now.');
  return j;
}
