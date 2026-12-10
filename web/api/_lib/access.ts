import { getAddress, isAddress } from 'viem';
import type { Config } from './config.js';
import type { InviteStore } from './invites.js';
import type { Verifier } from './verifications.js';

/**
 * The access checklist (DT2, D4, R7, R17): what stands between a connected wallet and a quote, in the order the
 * quote service checks it. The app shows it as a sheet after Connect; /plans is never gated by it.
 *
 *   country   the request's IP country (R18)
 *   coinbase  Coinbase Verified Account + Country (R7), "off" when the deployment does not require it
 *   invite    the wallet's invite (R17), "off" when not required. A code is bound to the wallet only after the
 *             country and Coinbase checks pass, as in the quote service, so a wallet that cannot use it never
 *             spends it.
 */
export type CountryState = 'ok' | 'blocked' | 'unknown';
export type CoinbaseState = 'off' | 'ok' | 'not_verified' | 'no_country' | 'country_blocked' | 'unavailable';
export type InviteState = 'off' | 'ok' | 'required' | 'unknown' | 'taken' | 'pending' | 'unavailable';

export interface Access {
  country: CountryState;
  coinbase: CoinbaseState;
  invite: InviteState;
  /** True when a quote would not be refused for who the buyer is (amount and market checks still apply). */
  ready: boolean;
}

export interface AccessDeps {
  config: Pick<Config, 'blockedCountries' | 'requireVerifications' | 'requireInvite'>;
  verifier: Verifier | null;
  invites: InviteStore | null;
  log?(event: string, detail: Record<string, unknown>): void;
}

export function parseAccessRequest(raw: unknown): { wallet: `0x${string}`; invite?: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.wallet !== 'string' || !isAddress(r.wallet)) return null;
  if (r.invite !== undefined && r.invite !== null && typeof r.invite !== 'string') return null;
  return { wallet: getAddress(r.wallet), invite: typeof r.invite === 'string' ? r.invite : undefined };
}

export async function checkAccess(wallet: `0x${string}`, invite: string | undefined, ipCountry: string | undefined, d: AccessDeps): Promise<Access> {
  const cc = ipCountry?.trim().toUpperCase();
  const country: CountryState = !cc ? 'unknown' : d.config.blockedCountries.has(cc) ? 'blocked' : 'ok';

  let coinbase: CoinbaseState = 'off';
  if (d.config.requireVerifications) {
    if (!d.verifier) coinbase = 'unavailable';
    else {
      try {
        const v = await d.verifier.check(wallet);
        coinbase = !v.ok ? (v.reason === 'no_verified_account' ? 'not_verified' : 'no_country') : d.config.blockedCountries.has(v.country) ? 'country_blocked' : 'ok';
      } catch (e) {
        d.log?.('access_verification_error', { error: String(e) });
        coinbase = 'unavailable';
      }
    }
  }

  let inviteState: InviteState = 'off';
  if (d.config.requireInvite) {
    if (country !== 'ok' || (coinbase !== 'ok' && coinbase !== 'off')) inviteState = 'pending';
    else if (!d.invites) inviteState = 'unavailable';
    else {
      try {
        const a = await d.invites.admit(wallet, invite);
        inviteState = a === 'admitted' ? 'ok' : a === 'invite_required' ? 'required' : a === 'invite_unknown' ? 'unknown' : 'taken';
      } catch (e) {
        d.log?.('access_invite_error', { error: String(e) });
        inviteState = 'unavailable';
      }
    }
  }

  const ready = country === 'ok' && (coinbase === 'ok' || coinbase === 'off') && (inviteState === 'ok' || inviteState === 'off');
  return { country, coinbase, invite: inviteState, ready };
}
