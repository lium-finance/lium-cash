/**
 * Base Sepolia smoke test for the server faucet: a brand-new browser-style wallet (an EOA with nothing in it) asks
 * /api/faucet (this repo's handler, in-process) for test USDC, then opens a $50 Pay in 3 plan by itself:
 * USDC.approve, then PlanBook.openPlan, paying its own fee with the test ETH the faucet sent.
 *
 *   FAUCET_KEY_FILE=…/keys/SEPOLIA_FAUCET.json npx vite-node scripts/faucet-smoke.ts
 *
 * Test network only. The faucet key is read from the file and never printed.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import faucet from '../api/faucet';
import { planBookClientAbi } from '../src/lib/abi';
import { DATA_SUFFIX } from '../src/lib/tx';

const PLANBOOK = '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6' as Address;
const USDC = '0x91071f789DF2DCf654EB5E6005E13Db824d0b635' as Address;
const STOCK = '0xb39C042F54C4360d08b4C1ae4708AEA19d32226f' as Address; // tNVDAc
const QUOTE_URL = process.env.QUOTE_URL ?? 'https://lium-strike.vercel.app/api/quote';
const erc20 = parseAbi(['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);

const k = JSON.parse(readFileSync(process.env.FAUCET_KEY_FILE!, 'utf8'));
process.env.FAUCET_KEY = (Array.isArray(k.data) ? k.data[0] : k.data).private_key;
process.env.QUOTE_CHAIN_ID = '84532';

async function main() {
  const pub = createPublicClient({ chain: baseSepolia, transport: http('https://sepolia.base.org') });
  const buyer = privateKeyToAccount(generatePrivateKey());
  console.log('new wallet', buyer.address);

  const res = await faucet.fetch(new Request('http://local/api/faucet', { method: 'POST', body: JSON.stringify({ address: buyer.address }) }));
  console.log('faucet', res.status, JSON.stringify(await res.json()));
  const again = await (await faucet.fetch(new Request('http://local/api/faucet', { method: 'POST', body: JSON.stringify({ address: buyer.address }) }))).json();
  console.log('faucet again (should send nothing)', JSON.stringify(again));

  const q = await (await fetch(QUOTE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, stock: STOCK, amountUsd: '50', periods: 3 }) })).json();
  if (!q.quote) throw new Error(`quote refused: ${q.error} ${q.message}`);
  const tuple = { ...q.quote, principal: BigInt(q.quote.principal), expiry: BigInt(q.quote.expiry), nonce: BigInt(q.quote.nonce) };
  const maxPay = BigInt(q.maxPay);

  const w = createWalletClient({ account: buyer, chain: baseSepolia, transport: http('https://sepolia.base.org') });
  const h1 = await w.writeContract({ address: USDC, abi: erc20, functionName: 'approve', args: [PLANBOOK, maxPay], dataSuffix: DATA_SUFFIX });
  await pub.waitForTransactionReceipt({ hash: h1 });
  const h2 = await w.writeContract({ address: PLANBOOK, abi: planBookClientAbi, functionName: 'openPlan', args: [tuple, q.signature as Hex, maxPay, 0n], dataSuffix: DATA_SUFFIX });
  const r2 = await pub.waitForTransactionReceipt({ hash: h2 });
  const plans = await pub.readContract({ address: PLANBOOK, abi: planBookClientAbi, functionName: 'planIdsOf', args: [buyer.address] });
  console.log(JSON.stringify({
    approveTx: h1, openPlanTx: h2, openPlanStatus: r2.status, plans: plans.map(String),
    usdcLeft: formatUnits(await pub.readContract({ address: USDC, abi: erc20, functionName: 'balanceOf', args: [buyer.address] }), 6),
    ethLeft: formatEther(await pub.getBalance({ address: buyer.address })),
  }));
  if (r2.status !== 'success' || plans.length === 0) process.exit(1);
}

main().catch((e) => {
  console.error('FAILED:', String((e as Error)?.message ?? e).slice(0, 1200));
  process.exit(1);
});
