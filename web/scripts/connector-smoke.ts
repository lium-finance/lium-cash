/**
 * Base Sepolia smoke test for the app's own smart-account wallet (the passkey sign-in path), with a test key as the
 * owner instead of Privy. It drives the EIP-1193 provider exactly as wagmi does:
 *   wallet_getCapabilities → wallet_sendCalls (approve + openPlan, paymasterService + dataSuffix) →
 *   wallet_getCallsStatus until done → personal_sign checked with verifyMessage (ERC-6492 if not deployed).
 * Bundler and paymaster calls go through this repo's /api/bundler and /api/paymaster handlers in-process.
 *
 *   SPONSOR_ENV_FILE=…/keys/cdp-paymaster-sepolia.env E2E_BUYER_KEY_FILE=…/keys/BUYER.json \
 *     npx vite-node scripts/connector-smoke.ts
 *
 * Test network only. The CDP URL is read from the file, never printed, and redacted from errors.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, custom, encodeFunctionData, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import bundlerHandler from '../api/bundler';
import paymasterHandler from '../api/paymaster';
import { planBookClientAbi } from '../src/lib/abi';
import { createSmartAccountProvider } from '../src/lib/smartAccount';
import { builderSuffix } from '../src/lib/tx';

const PLANBOOK = '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6' as Address;
const USDC = '0x91071f789DF2DCf654EB5E6005E13Db824d0b635' as Address;
const STOCK = '0xb39C042F54C4360d08b4C1ae4708AEA19d32226f' as Address; // tNVDAc
const QUOTE_URL = process.env.QUOTE_URL ?? 'https://lium-strike.vercel.app/api/quote';
const SUFFIX = builderSuffix('bc_q2ncnjca')!;
const erc20 = parseAbi(['function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);

const envFile = Object.fromEntries(readFileSync(process.env.SPONSOR_ENV_FILE!, 'utf8').split('\n')
  .filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')]));
const CDP = envFile.CDP_PAYMASTER_URL;
const redact = (s: unknown) => String(s).split(CDP).join('<cdp>').replace(/https:\/\/api\.developer\.coinbase\.com\/\S+/g, '<cdp>');
const keyFile = JSON.parse(readFileSync(process.env.E2E_BUYER_KEY_FILE!, 'utf8'));
const owner = privateKeyToAccount(((Array.isArray(keyFile.data) ? keyFile.data[0] : keyFile.data).private_key) as Hex);

process.env.CDP_PAYMASTER_URL = CDP;
process.env.QUOTE_CHAIN_ID = '84532';
process.env.PLANBOOK_ADDRESS = PLANBOOK;

/** A viem transport that calls one of our Vercel handlers in-process. */
const viaHandler = (h: { fetch(r: Request): Promise<Response> }, name: string) =>
  custom({
    async request({ method, params }) {
      const r = await h.fetch(new Request(`http://local/api/${name}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
      const j = await r.json();
      if (j.error) throw new Error(`${name} proxy (${method}): ${j.error.message}`);
      console.log(`${name} ${method}: ok`);
      return j.result;
    },
  });

async function main() {
  const client = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });
  const provider = await createSmartAccountProvider({
    owner,
    chain: baseSepolia,
    rpc: http('https://sepolia.base.org'),
    bundler: viaHandler(bundlerHandler, 'bundler'),
    paymaster: () => viaHandler(paymasterHandler, 'paymaster'),
  });
  const me = provider.address;
  console.log('smart account', me);

  const caps = (await provider.request({ method: 'wallet_getCapabilities', params: [me] })) as Record<string, unknown>;
  console.log('capabilities', JSON.stringify(caps));

  const bal = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [me] });
  if (bal < 20_000_000n) {
    const w = createWalletClient({ account: owner, chain: baseSepolia, transport: http('https://sepolia.base.org') });
    const h = await w.writeContract({ address: USDC, abi: erc20, functionName: 'transfer', args: [me, 20_000_000n] });
    await client.waitForTransactionReceipt({ hash: h });
    console.log('funded the smart account with 20 test USDC', h);
  }

  const res = await fetch(QUOTE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: me, stock: STOCK, amountUsd: '50', periods: 3 }) });
  const body = await res.json();
  if (!res.ok) throw new Error(`quote refused: ${body.error} ${body.message}`);
  const q = body.quote;
  const tuple = { ...q, principal: BigInt(q.principal), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce) };
  const maxPay = BigInt(body.maxPay);
  const before = await client.readContract({ address: PLANBOOK, abi: planBookClientAbi, functionName: 'planIdsOf', args: [me] });
  const ethBefore = await client.getBalance({ address: me });

  const { id } = (await provider.request({
    method: 'wallet_sendCalls',
    params: [{
      version: '2.0.0', chainId: '0x14a34', from: me, atomicRequired: true,
      calls: [
        { to: USDC, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [PLANBOOK, maxPay] }) },
        { to: PLANBOOK, data: encodeFunctionData({ abi: planBookClientAbi, functionName: 'openPlan', args: [tuple, body.signature, maxPay, 0n] }) },
      ],
      capabilities: { paymasterService: { url: 'http://local/api/paymaster' }, dataSuffix: { value: SUFFIX, optional: true } },
    }],
  })) as { id: Hex };
  console.log('user operation', id);

  let status: { status: number; receipts: { transactionHash: Hex }[] } | undefined;
  for (let i = 0; i < 60; i++) {
    status = (await provider.request({ method: 'wallet_getCallsStatus', params: [id] })) as typeof status;
    if (status!.status !== 100) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  const tx = status!.receipts[0]?.transactionHash;
  const input = tx ? (await client.getTransaction({ hash: tx })).input : '0x';
  const after = await client.readContract({ address: PLANBOOK, abi: planBookClientAbi, functionName: 'planIdsOf', args: [me] });
  const ethAfter = await client.getBalance({ address: me });

  const message = 'lium.cash connector smoke';
  const sig = (await provider.request({ method: 'personal_sign', params: [`0x${Buffer.from(message).toString('hex')}`, me] })) as Hex;
  const sigOk = await client.verifyMessage({ address: me, message, signature: sig });

  console.log(JSON.stringify({
    callsStatus: status!.status,
    tx,
    builderCodeInUserOpCallData: input.toLowerCase().includes(SUFFIX.slice(2).toLowerCase()),
    newPlans: after.filter((x) => !before.includes(x)).map(String),
    smartAccountEthSpent: (ethBefore - ethAfter).toString(),
    personalSignVerifies: sigOk,
  }));
  if (status!.status !== 200 || !sigOk) process.exit(1);
}

main().catch((e) => {
  console.error('FAILED:', redact((e as Error)?.message ?? e).slice(0, 1500));
  process.exit(1);
});
