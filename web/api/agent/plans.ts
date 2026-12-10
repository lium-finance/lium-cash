import { getAddress, isAddress } from 'viem';
import { json } from '../_lib/deps.js';
import { plansFromEnv, walletPlans } from '../_lib/plans.js';

/**
 * GET /api/agent/plans?wallet=0x…  A wallet's plans for an AI agent: what is due, when, and the unsigned
 * transactions that pay it. Public chain data, no sign-in, readable from every country. Never cached: an agent
 * reads this again right after paying, and a stale answer could make it pay twice.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const open = { 'access-control-allow-origin': '*' };
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' });
    const url = new URL(request.url);
    const wallet = url.searchParams.get('wallet') ?? '';
    if (!isAddress(wallet)) return json({ error: 'bad_request', message: 'Send ?wallet=0x… (the wallet that owns the plans).' }, 400, open);
    const deps = plansFromEnv();
    if (!deps) return json({ error: 'unavailable', message: 'Plans are unavailable right now.' }, 503, open);
    try {
      return json(await walletPlans(getAddress(wallet), deps, url.origin, Math.floor(Date.now() / 1000)), 200, open);
    } catch (e) {
      console.error(JSON.stringify({ service: 'agent', event: 'plans_error', error: String(e) }));
      return json({ error: 'unavailable', message: 'Plans are unavailable right now. Try again in a minute.' }, 503, open);
    }
  },
};
