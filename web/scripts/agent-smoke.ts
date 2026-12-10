/**
 * Base Sepolia smoke test for the agent links: a brand-new wallet gets test USDC from the faucet, opens a $50
 * Pay in 3 plan, and then plays the AI agent. It reads the plan through GET /api/agent/plans, asks the connector
 * (/api/mcp, this repo's handlers, in-process) to prepare the next payment, sends exactly the unsigned
 * transactions it was given, and checks that the plan moved on by one payment.
 *
 *   FAUCET_KEY_FILE=…/keys/SEPOLIA_FAUCET.json npx vite-node scripts/agent-smoke.ts
 *
 * Test network only. The faucet key is read from the file and never printed.
 */
import { readFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import plansHandler from '../api/agent/plans';
import calendarHandler from '../api/agent/calendar';
import faucet from '../api/faucet';
import mcpHandler from '../api/mcp';
import { planBookClientAbi } from '../src/lib/abi';
import { DATA_SUFFIX } from '../src/lib/tx';

const PLANBOOK = '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6' as Address;
const USDC = '0x91071f789DF2DCf654EB5E6005E13Db824d0b635' as Address;
const STOCK = '0xb39C042F54C4360d08b4C1ae4708AEA19d32226f' as Address; // tNVDAc
const QUOTE_URL = process.env.QUOTE_URL ?? 'https://lium-strike.vercel.app/api/quote';
const RPC = 'https://sepolia.base.org';
const ORIGIN = 'http://local';
const erc20 = parseAbi(['function approve(address,uint256) returns (bool)']);

const k = JSON.parse(readFileSync(process.env.FAUCET_KEY_FILE!, 'utf8'));
process.env.FAUCET_KEY = (Array.isArray(k.data) ? k.data[0] : k.data).private_key;
process.env.QUOTE_CHAIN_ID = '84532';
process.env.QUOTE_RPC_URL = RPC;
process.env.PLANBOOK_ADDRESS = PLANBOOK;

interface Tx { to: Address; data: Hex; value: string; chainId: number }

async function tool(name: string, args: Record<string, string>) {
  const res = await mcpHandler.fetch(new Request(`${ORIGIN}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const { result } = await res.json();
  if (result.isError) throw new Error(`${name} refused: ${result.content[0].text}`);
  return JSON.parse(result.content[0].text);
}

const plansOf = async (wallet: Address) => (await plansHandler.fetch(new Request(`${ORIGIN}/api/agent/plans?wallet=${wallet}`))).json();

async function main() {
  const pub = createPublicClient({ chain: baseSepolia, transport: http(RPC) });
  const buyer = privateKeyToAccount(generatePrivateKey());
  const w = createWalletClient({ account: buyer, chain: baseSepolia, transport: http(RPC) });
  console.log('new wallet', buyer.address);

  const res = await faucet.fetch(new Request(`${ORIGIN}/api/faucet`, { method: 'POST', body: JSON.stringify({ address: buyer.address }) }));
  console.log('faucet', res.status);

  const q = await (await fetch(QUOTE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, stock: STOCK, amountUsd: '50', periods: 3 }) })).json();
  if (!q.quote) throw new Error(`quote refused: ${q.error} ${q.message}`);
  const tuple = { ...q.quote, principal: BigInt(q.quote.principal), expiry: BigInt(q.quote.expiry), nonce: BigInt(q.quote.nonce) };
  const maxPay = BigInt(q.maxPay);
  await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: USDC, abi: erc20, functionName: 'approve', args: [PLANBOOK, maxPay], dataSuffix: DATA_SUFFIX }) });
  const opened = await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: PLANBOOK, abi: planBookClientAbi, functionName: 'openPlan', args: [tuple, q.signature as Hex, maxPay, 0n], dataSuffix: DATA_SUFFIX }) });
  if (opened.status !== 'success') throw new Error('openPlan failed');

  // From here on the script is the agent: it knows only the wallet address and the links.
  const before = (await plansOf(buyer.address)).plans[0];
  console.log('plan as the agent sees it', JSON.stringify({ id: before.id, status: before.status, paymentsMade: before.paymentsMade, paymentsTotal: before.paymentsTotal, next: { number: before.nextPayment.number, amount: before.nextPayment.amount, due: before.nextPayment.due, lastDayToPay: before.nextPayment.lastDayToPay } }));
  const ics = await (await calendarHandler.fetch(new Request(`${ORIGIN}/api/agent/calendar?wallet=${buyer.address}`))).text();
  console.log('calendar events', (ics.match(/BEGIN:VEVENT/g) ?? []).length);

  const prepared = await tool('prepare_payment', { plan_id: before.id, payer: buyer.address });
  console.log('prepared', prepared.summary, '| steps:', prepared.steps.join(' / '), '| payer:', JSON.stringify(prepared.payer));
  const hashes: string[] = [];
  for (const [i, t] of (prepared.transactions as Tx[]).entries()) {
    const step = String(prepared.steps[i]).split(':')[0];
    if (t.chainId !== baseSepolia.id) throw new Error(`wrong network in the prepared transaction: ${t.chainId}`);
    const hash = await w.sendTransaction({ to: t.to, data: t.data, value: BigInt(t.value) });
    const receipt = await pub.waitForTransactionReceipt({ hash });
    if (receipt.status !== 'success') throw new Error(`${step} failed: ${hash}`);
    hashes.push(`${step} ${hash}`);
  }

  const after = await tool('get_plan', { plan_id: before.id });
  const again = await tool('prepare_payment', { plan_id: before.id, payer: buyer.address });
  console.log(JSON.stringify({ sent: hashes, paymentsMadeBefore: before.paymentsMade, paymentsMadeAfter: after.paymentsMade, nextNumberAfter: after.nextPayment?.number, nextStepsAfter: again.steps.length }));
  if (after.paymentsMade !== before.paymentsMade + 1) throw new Error('the plan did not move on by one payment');
  console.log('OK: the agent paid exactly one payment with the transactions it was given');
}

main().catch((e) => {
  console.error('FAILED:', String((e as Error)?.message ?? e).slice(0, 1200));
  process.exit(1);
});
