import { geolocation } from '@vercel/functions';
import { createPublicClient, http, type PublicClient } from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { checkAccess, parseAccessRequest } from './_lib/access.js';
import { BASE_MAINNET, loadConfig } from './_lib/config.js';
import { json } from './_lib/deps.js';
import { upstashInvites } from './_lib/invites.js';
import { easVerifier } from './_lib/verifications.js';

/**
 * POST /api/access  { wallet, invite? }
 * 200: { country, coinbase, invite, ready } (api/_lib/access.ts). The app's access checklist. Sending an invite
 * binds it to the wallet once the Coinbase check passes, exactly as /api/quote would.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
    const text = await request.text();
    if (text.length > 1024) return json({ error: 'bad_request' }, 413);
    let req;
    try {
      req = parseAccessRequest(JSON.parse(text));
    } catch {
      req = null;
    }
    if (!req) return json({ error: 'bad_request', message: 'Send { wallet, invite? }.' }, 400);
    let config;
    try {
      config = loadConfig();
    } catch (e) {
      console.error(JSON.stringify({ service: 'access', event: 'config_error', error: String(e) }));
      return json({ error: 'access_unavailable', message: 'We could not check access right now. Try again in a few minutes.' }, 503);
    }
    const client = createPublicClient({ chain: config.chainId === BASE_MAINNET ? base : baseSepolia, transport: http(config.rpcUrl, { timeout: 8000 }) }) as PublicClient;
    const access = await checkAccess(req.wallet, req.invite, geolocation(request).country, {
      config,
      verifier: config.requireVerifications ? easVerifier(client, config.chainId, () => Math.floor(Date.now() / 1000)) : null,
      invites: config.requireInvite && config.upstash ? upstashInvites(config.upstash.url, config.upstash.token) : null,
      log: (event, detail) => console.log(JSON.stringify({ service: 'access', event, ...detail })),
    });
    return json(access);
  },
};
