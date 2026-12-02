/**
 * Base Sepolia smoke test for sponsored gas (D7): a Coinbase smart account (owned by a test key) sends
 * USDC.approve + PlanBook.openPlan as ONE user operation. The bundler is CDP; every paymaster call goes through
 * this repo's /api/paymaster handler in-process, so its allowlist is what is being tested.
 *
 *   SPONSOR_ENV_FILE=…/keys/cdp-paymaster-sepolia.env E2E_BUYER_KEY_FILE=…/keys/BUYER.json \
 *     npx vite-node scripts/sponsored-smoke.ts
 *
 * Test network only. The CDP URL carries its key: it is read from the file, never printed, and redacted from errors.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, custom, encodeFunctionData, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createBundlerClient, createPaymasterClient, toCoinbaseSmartAccount } from 'viem/account-abstraction';
import { baseSepolia } from 'viem/chains';
import handler from '../api/paymaster';
import { planBookClientAbi } from '../src/lib/abi';

const PLANBOOK = '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6' as Address;
const USDC = '0x91071f789DF2DCf654EB5E6005E13Db824d0b635' as Address;
const STOCK = '0xb39C042F54C4360d08b4C1ae4708AEA19d32226f' as Address; // tNVDAc
const QUOTE_URL = process.env.QUOTE_URL ?? 'https://lium-strike.vercel.app/api/quote';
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

async function main() {
  const client = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });
  const account = await toCoinbaseSmartAccount({ client, owners: [owner], version: '1.1' });
  console.log('smart account', account.address);

  // 1. The down payment: $50 Pay in 3 at 30% is $15. Top the account up from the owner if needed (owner pays gas).
  const bal = await client.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [account.address] });
  if (bal < 20_000_000n) {
    const w = createWalletClient({ account: owner, chain: baseSepolia, transport: http('https://sepolia.base.org') });
    const h = await w.writeContract({ address: USDC, abi: erc20, functionName: 'transfer', args: [account.address, 20_000_000n] });
    await client.waitForTransactionReceipt({ hash: h });
    console.log('funded the smart account with 20 test USDC', h);
  }

  // 2. A signed quote for the smart account, from the live quote service.
  const res = await fetch(QUOTE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: account.address, stock: STOCK, amountUsd: '50', periods: 3 }) });
  const body = await res.json();
  if (!res.ok) throw new Error(`quote refused: ${body.error} ${body.message}`);
  const q = body.quote;
  const tuple = { ...q, principal: BigInt(q.principal), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce) };
  const maxPay = BigInt(body.maxPay);
  console.log('quote', { principal: q.principal, downBps: q.downBps, maxPay: body.maxPay });

  // 3. Paymaster calls through our proxy handler (allowlist), bundler calls straight to CDP.
  const paymaster = createPaymasterClient({
    transport: custom({
      async request({ method, params }) {
        const r = await handler.fetch(new Request('http://local/api/paymaster', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
        const j = await r.json();
        if (j.error) throw new Error(`paymaster proxy: ${j.error.message}`);
        console.log(`proxy ${method}: ok`);
        return j.result;
      },
    }),
  });
  const bundler = createBundlerClient({ account, client, paymaster, transport: http(CDP) });
  const calls = [
    { to: USDC, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [PLANBOOK, maxPay] }) },
    { to: PLANBOOK, data: encodeFunctionData({ abi: planBookClientAbi, functionName: 'openPlan', args: [tuple, body.signature, maxPay, 0n] }) },
  ];
  const ethBefore = await client.getBalance({ address: account.address });
  const hash = await bundler.sendUserOperation({ calls });
  console.log('user operation', hash);
  const receipt = await bundler.waitForUserOperationReceipt({ hash, timeout: 120_000 });
  const ethAfter = await client.getBalance({ address: account.address });
  const ids = await client.readContract({ address: PLANBOOK, abi: planBookClientAbi, functionName: 'planIdsOf', args: [account.address] });
  console.log(JSON.stringify({
    success: receipt.success, tx: receipt.receipt.transactionHash, paymaster: receipt.paymaster,
    smartAccountEthSpent: (ethBefore - ethAfter).toString(), plans: ids.map(String),
  }));
}

main().catch((e) => {
  console.error('FAILED:', redact((e as Error)?.message ?? e).slice(0, 1500));
  process.exit(1);
});
