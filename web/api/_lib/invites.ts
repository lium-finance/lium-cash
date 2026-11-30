import { getAddress, type Address } from 'viem';

/**
 * Invites (R17): during the capped launch a wallet needs an invite code before it can get a quote.
 *
 * Redis layout (Upstash):
 *   invite:<CODE>      "issued" until redeemed, then the wallet (lower case) it is bound to
 *   admitted:<wallet>  the code the wallet redeemed
 * Codes are issued with web/scripts/invites.mjs. A code that was never issued is refused, and a bound code
 * works only for its wallet. Once admitted, a wallet does not need to send its code again.
 */
export type Admission = 'admitted' | 'invite_required' | 'invite_unknown' | 'invite_taken';

export interface InviteStore {
  /** Throws if the store cannot be reached; the caller refuses the quote. */
  admit(wallet: Address, code: string | undefined): Promise<Admission>;
}

/** Normalises a typed code; null if it cannot be a code. */
export function normaliseCode(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z0-9-]{4,32}$/.test(code) ? code : null;
}

const ADMIT = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 'admitted' end
if ARGV[2] == '' then return 'invite_required' end
local v = redis.call('GET', KEYS[1])
if not v then return 'invite_unknown' end
if v == 'issued' then
  redis.call('SET', KEYS[1], ARGV[1])
  redis.call('SET', KEYS[2], ARGV[2])
  return 'admitted'
end
if v == ARGV[1] then
  redis.call('SET', KEYS[2], ARGV[2])
  return 'admitted'
end
return 'invite_taken'`;

export function upstashInvites(url: string, token: string, fetchImpl: typeof fetch = fetch): InviteStore {
  return {
    async admit(wallet, rawCode) {
      const w = getAddress(wallet).toLowerCase();
      // A blank or malformed code still lets an already-admitted wallet through; only the reply changes.
      const blank = rawCode === undefined || rawCode.trim() === '';
      const normalised = blank ? null : normaliseCode(rawCode);
      const malformed = !blank && normalised === null;
      const code = normalised ?? '';
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(['EVAL', ADMIT, '2', `invite:${code}`, `admitted:${w}`, w, code]),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`invite store: HTTP ${res.status}`);
      const body = (await res.json()) as { result?: unknown; error?: string };
      if (body.error) throw new Error(`invite store: ${body.error}`);
      const r = body.result;
      if (r === 'invite_required' && malformed) return 'invite_unknown';
      if (r === 'admitted' || r === 'invite_required' || r === 'invite_unknown' || r === 'invite_taken') return r;
      throw new Error('invite store: unexpected reply');
    },
  };
}
