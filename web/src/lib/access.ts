import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { Address } from 'viem';

/** /api/access (api/_lib/access.ts): who the buyer is, checked the way the quote service checks it. */
export interface Access {
  country: 'ok' | 'blocked' | 'unknown';
  coinbase: 'off' | 'ok' | 'not_verified' | 'no_country' | 'country_blocked' | 'unavailable';
  invite: 'off' | 'ok' | 'required' | 'unknown' | 'taken' | 'pending' | 'unavailable';
  ready: boolean;
}

export async function postAccess(wallet: Address, invite?: string): Promise<Access> {
  const res = await fetch('/api/access', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet, invite }) });
  if (!res.ok) throw new Error('access unavailable');
  return res.json();
}

/** Rechecked whenever the wallet changes (D4). */
export function useAccess(wallet?: Address) {
  return useQuery({ queryKey: ['access', wallet?.toLowerCase()], queryFn: () => postAccess(wallet!), enabled: !!wallet, staleTime: 60_000, retry: 1 });
}

const ackKey = (wallet: string) => `lium.ack.v1.${wallet.toLowerCase()}`;

/** The one-time acknowledgement, remembered per wallet on this device. */
export function useAcknowledged(wallet?: Address): [boolean, () => void] {
  const [ack, setAck] = useState(false);
  useEffect(() => {
    let v = false;
    try { v = !!wallet && localStorage.getItem(ackKey(wallet)) === '1'; } catch { /* storage blocked */ }
    setAck(v);
  }, [wallet]);
  return [ack, () => {
    try { if (wallet) localStorage.setItem(ackKey(wallet), '1'); } catch { /* storage blocked: ask again next visit */ }
    setAck(true);
  }];
}

export const COINBASE_VERIFY_URL = 'https://www.coinbase.com/onchain-verify';
