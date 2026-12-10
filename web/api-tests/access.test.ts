import { describe, expect, it, vi } from 'vitest';
import { checkAccess, parseAccessRequest, type AccessDeps } from '../api/_lib/access.js';
import type { InviteStore } from '../api/_lib/invites.js';
import type { Verifier } from '../api/_lib/verifications.js';

const W = '0x1111111111111111111111111111111111111111' as const;
const cfg = (over: Partial<AccessDeps['config']> = {}) => ({ blockedCountries: new Set(['US', 'GB']), requireVerifications: true, requireInvite: true, ...over });
const verifier = (r: Awaited<ReturnType<Verifier['check']>> | Error): Verifier => ({ check: vi.fn(async () => { if (r instanceof Error) throw r; return r; }) });
const invites = (r: Awaited<ReturnType<InviteStore['admit']>>): InviteStore & { admit: ReturnType<typeof vi.fn> } => ({ admit: vi.fn(async () => r) });

describe('access checklist (DT2)', () => {
  it('ready when verified in an allowed country and admitted', async () => {
    const inv = invites('admitted');
    const a = await checkAccess(W, 'LIUM-1234', 'SG', { config: cfg(), verifier: verifier({ ok: true, country: 'SG' }), invites: inv });
    expect(a).toEqual({ country: 'ok', coinbase: 'ok', invite: 'ok', ready: true });
    expect(inv.admit).toHaveBeenCalledWith(W, 'LIUM-1234');
  });

  it('three Coinbase outcomes, and the invite is never spent until verification passes', async () => {
    for (const [v, want] of [
      [{ ok: false, reason: 'no_verified_account' }, 'not_verified'],
      [{ ok: false, reason: 'no_verified_country' }, 'no_country'],
      [{ ok: true, country: 'US' }, 'country_blocked'],
    ] as const) {
      const inv = invites('admitted');
      const a = await checkAccess(W, 'LIUM-1234', 'SG', { config: cfg(), verifier: verifier(v), invites: inv });
      expect(a).toMatchObject({ coinbase: want, invite: 'pending', ready: false });
      expect(inv.admit).not.toHaveBeenCalled();
    }
  });

  it('invite outcomes', async () => {
    const ok = verifier({ ok: true, country: 'SG' });
    for (const [r, want] of [['invite_required', 'required'], ['invite_unknown', 'unknown'], ['invite_taken', 'taken']] as const) {
      expect(await checkAccess(W, undefined, 'SG', { config: cfg(), verifier: ok, invites: invites(r) })).toMatchObject({ invite: want, ready: false });
    }
  });

  it('a store or chain failure is "unavailable", never ready', async () => {
    const broken: InviteStore = { admit: async () => { throw new Error('down'); } };
    expect(await checkAccess(W, undefined, 'SG', { config: cfg(), verifier: verifier(new Error('rpc')), invites: broken })).toMatchObject({ coinbase: 'unavailable', invite: 'pending', ready: false });
    expect(await checkAccess(W, undefined, 'SG', { config: cfg(), verifier: verifier({ ok: true, country: 'SG' }), invites: broken })).toMatchObject({ invite: 'unavailable', ready: false });
  });

  it('the test network needs neither check; a blocked or unknown IP country is never ready', async () => {
    const off = { config: cfg({ requireVerifications: false, requireInvite: false }), verifier: null, invites: null };
    expect(await checkAccess(W, undefined, 'SG', off)).toEqual({ country: 'ok', coinbase: 'off', invite: 'off', ready: true });
    expect(await checkAccess(W, undefined, 'GB', off)).toMatchObject({ country: 'blocked', ready: false });
    expect(await checkAccess(W, undefined, undefined, off)).toMatchObject({ country: 'unknown', ready: false });
  });

  it('with the Coinbase check off the invite is checked straight away, and still decides', async () => {
    const off = cfg({ requireVerifications: false });
    expect(await checkAccess(W, undefined, 'SG', { config: off, verifier: null, invites: invites('invite_required') })).toEqual({ country: 'ok', coinbase: 'off', invite: 'required', ready: false });
    expect(await checkAccess(W, 'LIUM-1234', 'SG', { config: off, verifier: null, invites: invites('admitted') })).toEqual({ country: 'ok', coinbase: 'off', invite: 'ok', ready: true });
    for (const [ip, country] of [['US', 'blocked'], [undefined, 'unknown']] as const) {
      const unused = invites('admitted');
      expect(await checkAccess(W, 'LIUM-1234', ip, { config: off, verifier: null, invites: unused })).toEqual({ country, coinbase: 'off', invite: 'pending', ready: false });
      expect(unused.admit).not.toHaveBeenCalled(); // a wallet that cannot start a plan from here does not spend its code
    }
  });

  it('parses only { wallet, invite? }', () => {
    expect(parseAccessRequest({ wallet: W.toUpperCase().replace('0X', '0x') })?.wallet).toBe(W);
    expect(parseAccessRequest({ wallet: 'nope' })).toBeNull();
    expect(parseAccessRequest({ wallet: W, invite: 5 })).toBeNull();
  });
});
