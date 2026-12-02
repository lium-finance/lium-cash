import { json } from './_lib/deps.js';
import { checkCallData, PAYMASTER_METHODS, paymasterConfig } from './_lib/paymaster.js';

const MAX_BODY = 32 * 1024;

const rpcError = (id: unknown, code: number, message: string, status = 200) =>
  json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }, status);

/**
 * GET /api/paymaster: {"enabled": true|false}. The app only asks wallets for sponsored gas when this says true.
 * POST /api/paymaster: the ERC-7677 paymaster service URL given to the wallet. Forwards pm_getPaymasterStubData and
 * pm_getPaymasterData to CDP_PAYMASTER_URL after checking the chain and that every call is lium.cash's own.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const cfg = paymasterConfig(process.env);
    if (request.method === 'GET') {
      return json({ enabled: !!cfg, chainId: cfg?.chainId ?? null }, 200, { 'cache-control': 'public, s-maxage=300' });
    }
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' });
    if (!cfg) return rpcError(null, -32001, 'Gas sponsorship is not set up.', 503);

    const text = await request.text();
    if (text.length > MAX_BODY) return rpcError(null, -32600, 'Request too large.', 413);
    let body: { id?: unknown; method?: unknown; params?: unknown };
    try {
      body = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, 'Parse error.', 400);
    }
    const { id, method, params } = body ?? {};
    if (typeof method !== 'string' || !PAYMASTER_METHODS.has(method)) return rpcError(id, -32601, 'Method not supported.');
    if (!Array.isArray(params) || params.length < 3) return rpcError(id, -32602, 'Invalid params.');
    const [userOp, , chainIdHex] = params as [{ callData?: unknown } | null, unknown, unknown];
    if (typeof chainIdHex !== 'string' || Number(chainIdHex) !== cfg.chainId) return rpcError(id, -32602, 'Wrong chain.');
    const refused = checkCallData(userOp?.callData, cfg.allowed);
    if (refused) {
      console.warn(JSON.stringify({ service: 'paymaster', event: 'refused', reason: refused }));
      return rpcError(id, -32602, `Not sponsored: ${refused}.`);
    }
    try {
      const res = await fetch(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
      return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    } catch {
      return rpcError(id, -32603, 'Gas sponsorship is unavailable right now.', 502);
    }
  },
};
