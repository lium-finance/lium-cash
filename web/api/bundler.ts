import { json } from './_lib/deps.js';
import { BUNDLER_METHODS, checkBundlerRequest } from './_lib/bundler.js';
import { paymasterConfig } from './_lib/paymaster.js';

const MAX_BODY = 32 * 1024;

const rpcError = (id: unknown, code: number, message: string, status = 200) =>
  json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);

/**
 * POST /api/bundler: the ERC-4337 bundler for smart accounts the app builds itself (passkey sign-in). Forwards to
 * the CDP endpoint in CDP_PAYMASTER_URL after checking the method, the EntryPoint and that every call is
 * lium.cash's own (see _lib/bundler.ts). Off when sponsorship is not set up.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const cfg = paymasterConfig(process.env);
    if (request.method === 'GET') return json({ enabled: !!cfg, chainId: cfg?.chainId ?? null }, 200, { 'cache-control': 'no-store' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' });
    if (!cfg) return rpcError(null, -32001, 'The bundler is not set up.', 503);

    const text = await request.text();
    if (text.length > MAX_BODY) return rpcError(null, -32600, 'Request too large.', 413);
    let body: { id?: unknown; method?: unknown; params?: unknown };
    try {
      body = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, 'Parse error.', 400);
    }
    const { id, method, params } = body ?? {};
    if (typeof method !== 'string' || !BUNDLER_METHODS.has(method)) return rpcError(id, -32601, 'Method not supported.');
    if (method === 'eth_chainId') return json({ jsonrpc: '2.0', id: id ?? null, result: `0x${cfg.chainId.toString(16)}` });
    const refused = checkBundlerRequest(method, params, cfg.allowed);
    if (refused) {
      console.warn(JSON.stringify({ service: 'bundler', event: 'refused', method, reason: refused }));
      return rpcError(id, -32602, `Not accepted: ${refused}.`);
    }
    try {
      const res = await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
      return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    } catch {
      return rpcError(id, -32603, 'The bundler is unavailable right now.', 502);
    }
  },
};
