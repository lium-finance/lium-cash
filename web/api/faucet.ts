import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, type Hex } from 'viem';
import { nonceManager, privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { json } from './_lib/deps.js';
import { faucetConfig, parseFaucetRequest, planDrip } from './_lib/faucet.js';
import { storeFromEnv, upstash } from './_lib/redis.js';

const erc20 = parseAbi(['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const PER_IP_PER_HOUR = 10;

/**
 * GET  /api/faucet: {"enabled": true|false}
 * POST /api/faucet  { address }  (Base Sepolia only, see _lib/faucet.ts)
 * 200: { usdc, eth, txs } with what was sent (both "0" when the address already had enough).
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const cfg = faucetConfig(process.env);
    if (request.method === 'GET') return json({ enabled: !!cfg }, 200, { 'cache-control': 'no-store' });
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' });
    if (!cfg) return json({ error: 'faucet_off', message: 'The test faucet is not set up here.' }, 503);

    const text = await request.text();
    if (text.length > 512) return json({ error: 'bad_request' }, 413);
    let address;
    try {
      address = parseFaucetRequest(JSON.parse(text));
    } catch {
      address = null;
    }
    if (!address) return json({ error: 'bad_request', message: 'Send { address }.' }, 400);

    // Soft limit per IP when the store is connected. The faucet only tops up, so this just slows down scripts.
    const store = storeFromEnv(process.env);
    if (store) {
      const ip = (request.headers.get('x-forwarded-for') ?? 'unknown').split(',')[0].trim();
      try {
        const r = upstash(store.url, store.token);
        const n = await r.cmd<number>('INCR', `faucet:ip:${ip}`);
        if (n === 1) await r.cmd('EXPIRE', `faucet:ip:${ip}`, 3600);
        if (n > PER_IP_PER_HOUR) return json({ error: 'slow_down', message: 'Too many faucet requests. Try again in an hour.' }, 429);
      } catch {
        // The store being down should not stop testing.
      }
    }

    const transport = http(cfg.rpcUrl ?? 'https://sepolia.base.org', { timeout: 10_000 });
    const pub = createPublicClient({ chain: baseSepolia, transport });
    const wallet = createWalletClient({ account: privateKeyToAccount(cfg.key, { nonceManager }), chain: baseSepolia, transport });
    try {
      const [usdc, eth] = await Promise.all([
        pub.readContract({ address: cfg.usdc, abi: erc20, functionName: 'balanceOf', args: [address] }),
        pub.getBalance({ address }),
      ]);
      const drip = planDrip({ usdc, eth });
      const txs: Hex[] = [];
      if (drip.usdc > 0n) txs.push(await wallet.writeContract({ address: cfg.usdc, abi: erc20, functionName: 'transfer', args: [address, drip.usdc] }));
      if (drip.eth > 0n) txs.push(await wallet.sendTransaction({ to: address, value: drip.eth }));
      const receipts = await Promise.all(txs.map((hash) => pub.waitForTransactionReceipt({ hash, timeout: 30_000 })));
      if (receipts.some((r) => r.status !== 'success')) throw new Error('a faucet transaction reverted');
      console.log(JSON.stringify({ service: 'faucet', event: 'sent', address, usdc: drip.usdc.toString(), eth: drip.eth.toString() }));
      return json({ usdc: formatUnits(drip.usdc, 6), eth: formatEther(drip.eth), txs });
    } catch (e) {
      console.error(JSON.stringify({ service: 'faucet', event: 'failed', address, error: String((e as Error)?.message ?? e).slice(0, 300) }));
      return json({ error: 'faucet_failed', message: 'The faucet could not send right now. Try again in a minute.' }, 502);
    }
  },
};
