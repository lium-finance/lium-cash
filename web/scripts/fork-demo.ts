/**
 * LIUM cash on a local copy ("fork") of Base mainnet: the whole life of basket plans, with every quote built and
 * signed by the quote service's own code (api/_lib/basket.ts: makeBasketQuote, basketBookReader, basketSigner) and
 * checked by the real BasketBook contract, the real USDC, the real stock tokens, pools and price feeds.
 *
 *   FORK_RPC_URL=http://127.0.0.1:8599 FORK_BASKET_BOOK=0x… npx tsx scripts/fork-demo.ts
 *
 * Before it: start anvil as a fork of Base (chain id 8453) and run script/DeployBasketBookMainnet.s.sol against it
 * with QUOTE_SIGNER = the address of this script's fork signer (`cast wallet address --private-key $(cast keccak
 * "lium own fork demo: quote signer")`) and OWNER_SAFE = the LIUM Safe.
 * The contract is BasketBook version 3, which also starts plans while the US market is closed: the run works on a
 * weekday and at a weekend, and says which it was.
 * With FORK_SAFE_FILES=<path>/base-mainnet-basketbook-v3 the Safe's part is not written here: the script sends the
 * two files the deploy script wrote for the Safe (…-safe-1-ownership.json, then …-safe-2-allowance.json), as written.
 *
 * Safety: the script refuses any RPC that is not an anvil node on this machine, so nothing can reach a real network.
 * Keys: the buyer and the quote signer are derived from the public strings below and exist only on the fork; anyone
 * can derive them, so they must never hold real money. No environment secret is read: the service's settings are
 * built here, never taken from process.env.
 * Stand-ins: the invite store, the Coinbase Verifications lookup and the caller's country. Everything else is real.
 * The script plays the Safe by impersonation (acceptOwnership, then USDC.approve for 250 USDC; with FORK_SAFE_FILES,
 * the calls in the two files, which also take the USDC allowance of BasketBook version 2 away) and writes fork USDC
 * into the buyer's balance. The node's clock is never moved: every payment is made early, so the fork stays on real
 * time. It leaves three plans: #1 paid in full, #2 (Mag 7) active with one payment made, #3 stopped by the buyer.
 * Last, a trader with fork USDC buys Apple's token in its pool until it costs more than the contract's price band
 * allows, to show the service's refusal; that part is undone with a snapshot of the node.
 * A fork can be used once: the run spends the Safe's allowance. Exits with code 1 on any failed check.
 */
import { readFileSync } from 'node:fs';
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createTestClient, createWalletClient, decodeErrorResult,
  encodeAbiParameters, formatUnits, getAddress, hashTypedData, http, isAddress, keccak256, pad, parseAbi, parseEther,
  recoverTypedDataAddress, toBytes, toHex, TransactionReceiptNotFoundError, type Abi, type Address, type Hex, type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { basketBookAbi, basketBookReader, basketQuoteDomain, basketQuoteTypes, basketSigner, makeBasketQuote, type BasketQuoteDeps } from '../api/_lib/basket';
import { loadConfig } from '../api/_lib/config';
import { randomNonce } from '../api/_lib/signer';
import { basketBookClientAbi, erc20Abi } from '../src/lib/abi';

const SAFE = getAddress('0x56055da65DB89Af96F996232Ab81e2b6611d9b4a');
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
/** BasketBook version 2, live on Base. The Safe's first file takes its USDC allowance away. */
const VERSION_2 = getAddress('0xA5dF5bF566685FD06a4b36F46e50cD0adf60F235');
/** What the owner will sign: USDC.approve(BasketBook, 250 USDC). */
const SAFE_ALLOWANCE = 250_000_000n;
const BUYER_USDC = 500_000_000n;
const SIGNER_KEY = keccak256(toBytes('lium own fork demo: quote signer'));
const BUYER_KEY = keccak256(toBytes('lium own fork demo: buyer'));
const TRADER_KEY = keccak256(toBytes('lium own fork demo: trader'));
/** The Aero Slipstream router the pools trade through (AeroMarket.router). */
const ROUTER = getAddress('0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418');
const DAY = 86_400n;

/**
 * Expected money for a $100 plan, written here by hand from the pricing decisions (not taken from the quote under
 * test). Big-Tech Five: fee $49 per $1,000, coupons 27.71 / 18.48 / 7.39 per $1,000. Mag 7: fee $53, coupons
 * 30.59 / 20.39 / 8.16. In USDC units (6 decimals).
 */
const EXPECT = {
  'big-tech-five': { stocks: 5, principal: 75_000_000n, down: 25_000_000n, fee: 4_900_000n, coupons: [2_770_000n, 1_850_000n, 740_000n] },
  'mag-seven': { stocks: 7, principal: 75_000_000n, down: 25_000_000n, fee: 5_300_000n, coupons: [3_060_000n, 2_040_000n, 820_000n] },
} as const;
type BasketKey = keyof typeof EXPECT;
const INSTALMENT = 25_000_000n;

const adminAbi = parseAbi([
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function acceptOwnership()',
  'function planCount() view returns (uint256)',
  'function claimFor(address account, address token) returns (uint256 amount)',
]);
/** Every error BasketBook can raise, so a refusal is always named. */
const bookErrors = parseAbi([
  'error ZeroAddress()', 'error BasketNotEnabled(uint32 basket)', 'error BadConfig()', 'error BadTerms()', 'error NotBuyer()',
  'error QuoteExpired()', 'error NonceUsed()', 'error BadSignature()', 'error PayTooHigh()',
  'error CapExceeded(uint32 basket, uint256 open, uint256 maxOpen)', 'error CorporateActionPause(address stock)',
  'error NotActive(uint256 planId)', 'error NotInDefault(uint256 planId, uint256 defaultAt)', 'error MarketClosed()', 'error BadPrice()',
  'error StalePrice(uint256 updatedAt)', 'error SequencerDown()', 'error UnspentUsdc()', 'error ShortUnits()', 'error NothingToClaim()',
  'error EnforcedPause()', 'error ReentrancyGuardReentrantCall()', 'error SafeERC20FailedOperation(address token)',
]);
const bookAbi = [...basketBookClientAbi, ...bookErrors] as const;
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256 answer, uint256, uint256, uint80)']);
const marketAbi = parseAbi([
  'struct Route { address pool; int24 tickSpacing; bool usdcIsToken0; }',
  'function routeOf(address stock) view returns (Route)',
]);
const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; int24 tickSpacing; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);

// ------------------------------------------------------------------ the log

let passed = 0;
let failed = 0;
const out = (line = '') => console.log(line);
const head = (title: string) => { out(); out(title); out('-'.repeat(title.length)); };
function check(okay: boolean, text: string, detail = ''): boolean {
  out(`  [${okay ? 'ok' : 'FAILED'}] ${text}${detail ? ` (${detail})` : ''}`);
  if (okay) passed++; else failed++;
  return okay;
}
/** Thrown when going on makes no sense; the reason is printed and the run exits 1. */
class Stop extends Error {}

/** USDC units as dollars: 80360000 -> "$80.36". */
function usd(units: bigint): string {
  const a = units < 0n ? -units : units;
  const text = a % 10_000n === 0n ? `${a / 1_000_000n}.${((a / 10_000n) % 100n).toString().padStart(2, '0')}` : formatUnits(a, 6);
  return `${units < 0n ? '-' : ''}$${text}`;
}
/** Stock token units (8 decimals) as a number of shares. */
const shares = (units: bigint) => formatUnits(units, 8);
const date = (t: bigint) => `${new Date(Number(t) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const sum = (xs: readonly bigint[]) => xs.reduce((a, x) => a + x, 0n);
const num = (x: bigint) => x.toLocaleString('en-US');

/** The contract's own reason for a refusal, by name, with the raw data. */
function reason(e: unknown): string {
  if (!(e instanceof BaseError)) return String(e);
  const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
  if (r instanceof ContractFunctionRevertedError) {
    const raw = r.raw ?? '0x';
    try {
      const d = decodeErrorResult({ abi: bookErrors, data: raw });
      return `${d.errorName}(${(d.args ?? []).join(', ')}), raw data ${raw}`;
    } catch {
      return `${r.reason ?? r.shortMessage}, raw data ${raw}`;
    }
  }
  return e.shortMessage;
}

/** The app's openPlanArgs (src/lib/baskets.ts), copied: that file imports browser-only modules. */
interface OwnQuoteResponse {
  chainId: number;
  basketBook: Address;
  quote: { buyer: Address; basket: number; principal: string; downBps: number; fee: string; due: number[]; coupons: string[]; grace: number; expiry: string; nonce: string };
  signature: Hex;
  maxPay: string;
  expiresAt: string;
  summary: {
    basket: { key: string; name: string; id: number; stocks: { symbol: string; address: Address }[] };
    positionCents: string; downCents: string; feeCents: string; payTodayCents: string;
    instalments: { number: number; dueAt: number; amountCents: string }[];
  };
}
function openPlanArgs(r: OwnQuoteResponse) {
  const q = r.quote;
  const quote = {
    buyer: q.buyer, basket: Number(q.basket), principal: BigInt(q.principal), downBps: Number(q.downBps), fee: BigInt(q.fee),
    due: q.due.map(Number), coupons: q.coupons.map((c) => BigInt(c)), grace: Number(q.grace), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce),
  };
  return [quote, r.signature, BigInt(r.maxPay)] as const;
}

/** A Safe Transaction Builder file, as script/DeployBasketBookMainnet.s.sol writes it. */
interface SafeFile {
  chainId: string;
  meta: { name: string; createdFromSafeAddress: string };
  transactions: {
    to: string; value: string; data: string | null;
    contractMethod: { name: string; payable: boolean; inputs: { name: string; type: string; internalType: string }[] };
    contractInputsValues: Record<string, string>;
  }[];
}

interface Opened {
  id: bigint;
  key: BasketKey;
  name: string;
  start: bigint;
  notional: bigint;
  units: readonly bigint[];
  stocks: { symbol: string; address: Address }[];
}
type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

async function main() {
  // ---------------------------------------------------------------- guards: a local anvil fork of Base, unused
  const rpc = process.env.FORK_RPC_URL ?? '';
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(rpc)) throw new Stop('FORK_RPC_URL must be a node on this machine, like http://127.0.0.1:8599');
  const bookArg = process.env.FORK_BASKET_BOOK ?? '';
  if (!isAddress(bookArg)) throw new Stop('FORK_BASKET_BOOK must be the BasketBook address the deploy script printed for the fork');
  const book = getAddress(bookArg);

  // Reads are tried again when the fork's upstream is slow; a transaction is never sent twice.
  const transport = http(rpc, { timeout: 240_000, retryCount: 0 });
  const pub = createPublicClient({ chain: base, transport: http(rpc, { timeout: 240_000, retryCount: 2, retryDelay: 1000 }), pollingInterval: 100 });
  const node = createTestClient({ chain: base, mode: 'anvil', transport });
  const version = await pub.request({ method: 'web3_clientVersion' });
  if (!/^anvil\//.test(version)) throw new Stop(`${rpc} is not an anvil node (${version}); this script only talks to a local fork`);
  if ((await pub.getChainId()) !== 8453) throw new Stop('The fork must keep Base mainnet\'s chain id, 8453');
  if (!(await pub.getCode({ address: book }))) throw new Stop(`No contract at ${book} on the fork`);
  const read = { address: book, abi: bookAbi } as const;
  if ((await pub.readContract({ address: book, abi: adminAbi, functionName: 'planCount' })) !== 0n) {
    throw new Stop('This fork already has plans. Start a fresh fork and deploy again: a run cannot be repeated on a used fork.');
  }
  const info = await (node.request as unknown as (a: { method: string }) => Promise<{ forkConfig?: { forkUrl?: string; forkBlockNumber?: number } }>)({ method: 'anvil_nodeInfo' });
  if (!info.forkConfig?.forkUrl) throw new Stop('The anvil node is not a fork of Base');
  await node.mine({ blocks: 1 });
  const tip = await pub.getBlock();
  const drift = Number(tip.timestamp) - Math.floor(Date.now() / 1000);
  if (Math.abs(drift) > 180) throw new Stop(`The fork's clock is ${drift} seconds away from the real time. Start a fresh fork.`);

  const buyer = privateKeyToAccount(BUYER_KEY);
  const signerAddress = privateKeyToAccount(SIGNER_KEY).address;
  const trader = privateKeyToAccount(TRADER_KEY);
  const wallets = {
    buyer: createWalletClient({ account: buyer, chain: base, transport }),
    safe: createWalletClient({ account: SAFE, chain: base, transport }),
    trader: createWalletClient({ account: trader, chain: base, transport }),
  };
  const senders = { buyer: buyer.address, safe: SAFE, trader: trader.address };

  const gas: { label: string; used: bigint; estimate: bigint }[] = [];
  /** Sends one transaction to the fork and waits for it. The gas limit is the node's estimate plus half again. */
  async function send(who: keyof typeof wallets, call: Call, label?: string) {
    let estimate: bigint;
    try {
      estimate = await pub.estimateContractGas({ ...call, account: senders[who] });
    } catch (e) {
      throw new Stop(`${call.functionName} would be refused on the fork: ${reason(e)}`);
    }
    // Headroom: sent with the bare estimate, openPlan ran out of gas on this node (see the gas table).
    const limit = (estimate * 3n) / 2n;
    const hash = await wallets[who].writeContract({ ...call, gas: limit });
    // Ask for the receipt directly. viem's waitForTransactionReceipt looks again only when a new block appears, and
    // anvil mines one block per transaction, so it can wait for a block that never comes.
    let r: Awaited<ReturnType<typeof pub.getTransactionReceipt>> | null = null;
    for (let i = 0; i < 2400 && !r; i++) {
      r = await pub.getTransactionReceipt({ hash }).catch((e: unknown) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
      if (!r) await new Promise((wait) => setTimeout(wait, 100));
    }
    if (!r) throw new Stop(`No receipt for ${call.functionName} after four minutes (transaction ${hash})`);
    if (r.status !== 'success') {
      throw new Stop(`${call.functionName} failed on the fork (transaction ${hash})${r.gasUsed >= limit ? `: it ran out of gas at a limit of ${limit}; the node had estimated ${estimate}` : ''}`);
    }
    const b = await pub.getBlock({ blockNumber: r.blockNumber });
    if (label) gas.push({ label, used: r.gasUsed, estimate });
    return { gas: r.gasUsed, estimate, time: b.timestamp };
  }
  const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const allowance = (who: Address) => pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [who, book] });
  const owed = (who: Address, token: Address) => pub.readContract({ ...read, functionName: 'claimable', args: [who, token] });
  const planOf = (id: bigint) => pub.readContract({ ...read, functionName: 'getPlan', args: [id] });
  const ownedOf = (id: bigint) => pub.readContract({ ...read, functionName: 'ownedUnits', args: [id] });
  const nextDueOf = (id: bigint) => pub.readContract({ ...read, functionName: 'nextDue', args: [id] });
  const nextPaymentOf = (id: bigint) => pub.readContract({ ...read, functionName: 'nextPayment', args: [id] });

  out('LIUM cash: END-TO-END CHECK ON A LOCAL COPY OF BASE');
  out('Everything below happens on a private copy of the Base network on this computer (an anvil fork).');
  out('No real money moves and nothing is sent to the real network. Amounts are US dollars of USDC.');
  out(`Copy taken at Base block ${info.forkConfig.forkBlockNumber}; its clock reads ${date(tip.timestamp)} (${drift} seconds from this computer's clock) and is never moved.`);
  out(`Basket contract (BasketBook version 3) on the copy: ${book}`);
  out(`The Safe (owner, funder and treasury): ${SAFE}`);
  out(`The buyer (a wallet that exists only on the copy): ${buyer.address}`);
  out(`The quote signer (a key that exists only on the copy): ${signerAddress}`);

  // ---------------------------------------------------------------- 1. the Safe's two calls
  head('1. The Safe takes over the contract and sets its spending limit');
  const safeStart = await bal(USDC, SAFE);
  out(`  The Safe holds ${usd(safeStart)} of USDC, exactly what it holds on Base. The script never adds to it.`);
  check((await pub.readContract({ address: book, abi: adminAbi, functionName: 'pendingOwner' })) === SAFE, 'The deploy script offered the contract to the Safe');
  await node.impersonateAccount({ address: SAFE });
  await node.setBalance({ address: SAFE, value: parseEther('1') });
  const safeFiles = process.env.FORK_SAFE_FILES;
  if (safeFiles) {
    /** Sends every call of one Safe file as the Safe, exactly as the file states it. */
    const sendFile = async (path: string) => {
      const file = JSON.parse(readFileSync(path, 'utf8')) as SafeFile;
      if (file.chainId !== '8453' || getAddress(file.meta.createdFromSafeAddress) !== SAFE) throw new Stop(`${path} is not for the Safe on Base`);
      out(`  File "${file.meta.name}": ${file.transactions.length} call${file.transactions.length === 1 ? '' : 's'}.`);
      for (const t of file.transactions) {
        const m = t.contractMethod;
        if (t.value !== '0' || t.data !== null || m.payable) throw new Stop(`${path}: a call that sends ETH or raw data is not expected`);
        const abi = [{ type: 'function', name: m.name, stateMutability: 'nonpayable', inputs: m.inputs, outputs: [] }] as Abi;
        const args = m.inputs.map((i) => (i.type === 'uint256' ? BigInt(t.contractInputsValues[i.name]) : getAddress(t.contractInputsValues[i.name])));
        out(`      ${getAddress(t.to)}.${m.name}(${args.join(', ')})`);
        await send('safe', { address: getAddress(t.to), abi, functionName: m.name, args }, `Safe file: ${m.name}`);
      }
    };
    const toVersion2 = () => pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [SAFE, VERSION_2] });
    out(`  Before: BasketBook version 2 (${VERSION_2}) may draw ${usd(await toVersion2())} of the Safe's USDC, as on Base.`);
    await sendFile(`${safeFiles}-safe-1-ownership.json`);
    check((await pub.readContract({ address: book, abi: adminAbi, functionName: 'owner' })) === SAFE, 'File 1: the Safe accepted ownership: it now controls the contract');
    check((await toVersion2()) === 0n, 'File 1: BasketBook version 2 can no longer draw any of the Safe\'s USDC');
    check((await allowance(SAFE)) === 0n, 'After file 1 the new contract can draw nothing yet');
    await sendFile(`${safeFiles}-safe-2-allowance.json`);
  } else {
    await send('safe', { address: book, abi: adminAbi, functionName: 'acceptOwnership' }, 'Safe: acceptOwnership');
    check((await pub.readContract({ address: book, abi: adminAbi, functionName: 'owner' })) === SAFE, 'The Safe accepted ownership: it now controls the contract');
    await send('safe', { address: USDC, abi: erc20Abi, functionName: 'approve', args: [book, SAFE_ALLOWANCE] }, 'Safe: USDC.approve(250)');
  }
  await node.stopImpersonatingAccount({ address: SAFE });
  check((await allowance(SAFE)) === SAFE_ALLOWANCE, `The Safe lets the contract draw up to ${usd(SAFE_ALLOWANCE)} of its USDC, and no more`);
  check((await bal(USDC, SAFE)) === safeStart, 'The Safe\'s USDC balance did not change');

  // ---------------------------------------------------------------- 2. the buyer
  head('2. A buyer with money');
  check(!(await pub.getCode({ address: buyer.address })), 'The buyer is a plain wallet');
  await node.setBalance({ address: buyer.address, value: parseEther('1') });
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [buyer.address, 9n]));
  await node.setStorageAt({ address: USDC, index: slot, value: pad(toHex(BUYER_USDC), { size: 32 }) });
  if (!check((await bal(USDC, buyer.address)) === BUYER_USDC, `The buyer starts with ${usd(BUYER_USDC)} (written into the copy; not real money)`)) {
    throw new Stop('Could not give the buyer USDC on the fork');
  }

  // ---------------------------------------------------------------- 3. the quote service, wired to the fork
  head('3. The quote service reads the contract');
  // deps.ts productionBasketDeps, by hand: config.ts refuses a plain-http RPC on Base mainnet, so the settings carry
  // placeholders and the reader gets a client pointed at the fork. Nothing comes from process.env.
  const config = loadConfig({
    QUOTE_CHAIN_ID: '8453',
    QUOTE_RPC_URL: 'https://unused.invalid',
    PLANBOOK_ADDRESS: '0x000000000000000000000000000000000000dead',
    QUOTE_SIGNER_KEY: SIGNER_KEY,
    MENU_URL: 'https://unused.invalid/menu.json',
    UPSTASH_REDIS_REST_URL: 'https://unused.invalid',
    UPSTASH_REDIS_REST_TOKEN: 'unused',
    OWN_BASKET_BOOK_ADDRESS: book,
  });
  if (config.basketBook !== book) throw new Stop('The service settings did not take the fork\'s contract address');
  // The same client deps.ts builds: Base's chain definition and an 8 second timeout.
  const serviceClient = createPublicClient({ chain: base, transport: http(rpc, { timeout: 8000 }) }) as PublicClient;
  const events: { event: string; detail: Record<string, unknown> }[] = [];
  const deps: BasketQuoteDeps = {
    config,
    verifier: { check: async () => ({ ok: true as const, country: 'SG' }) },
    invites: { admit: async () => 'admitted' as const },
    now: () => Math.floor(Date.now() / 1000),
    randomNonce,
    book: { address: book, reader: basketBookReader(serviceClient, book), signer: basketSigner(config.signerKey, config.chainId, book) },
    log: (event, detail) => { events.push({ event, detail }); },
  };

  // First read on a patient client: a fresh fork fetches state from Base as it goes, which can outlast 8 seconds.
  // A real fault in the reader shows here as an error, not as a timeout.
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  try {
    const patient = basketBookReader(pub as PublicClient, book);
    const snap = await patient.snapshot(nowSec, nowSec + 120n);
    if (!snap) throw new Stop('The service\'s reader does not recognise the contract as a BasketBook (QUOTE_TYPEHASH differs)');
    check(snap.quoteSigner === signerAddress, 'The contract trusts the signer this run uses');
    check(snap.funder === SAFE && snap.treasury === SAFE, 'The Safe is both the funder and the treasury');
    check(!snap.paused, 'The contract is not paused');
    check(snap.closedFeedAge === 5 * 86_400, 'The reader sees version 3: plans also start while the US market is closed, on official prices up to 5 days old');
    out(`  The US market is ${snap.closedNow ? 'CLOSED' : 'open'} at the copy's time${snap.closedNow === snap.closedAtExpiry ? '' : `, and ${snap.closedAtExpiry ? 'closed' : 'open'} two minutes later`}.`);
    check(snap.baskets.length === 2 && snap.baskets[0].legs.length === 5 && snap.baskets[1].legs.length === 7, 'The reader sees two baskets: five stocks and seven stocks');
    for (const b of snap.baskets) {
      const live = await patient.live({ snap, basket: b, principal: 75_000_000n, downBps: 2500, now: nowSec, poolCheck: true });
      const oldest = Math.min(...(await Promise.all(b.legs.map((l) => pub.readContract({ address: l.feed, abi: feedAbi, functionName: 'latestRoundData' })))).map((r) => Number(r[3])));
      check(live.feedsLive && !live.registryPaused, `Basket ${b.id}: every price is live and no stock is paused`,
        `oldest official price: ${((Number(nowSec) - oldest) / 3600).toFixed(1)} hours; pools at most ${live.poolDiscountBps / 100}% below and ${live.poolPremiumBps / 100}% above the official prices; the contract's band is ${b.bandBps / 100}%; down payment for $75.00 funded: ${usd(live.down)}`);
    }
  } catch (e) {
    if (e instanceof Stop) throw e;
    throw new Stop(`The quote service's chain reader failed against the fork: ${e instanceof BaseError ? e.shortMessage : String(e)}\n${e instanceof Error ? e.stack : ''}`);
  }

  async function ask(basket: string, amountUsd: string) {
    events.length = 0;
    const result = await makeBasketQuote({ buyer: buyer.address, basket, amountUsd, invite: 'FORK-DEMO' }, 'SG', deps);
    // What api/quote.ts sends back: the body, or { error, message } with the refusal's status, as JSON text.
    const wire: unknown = JSON.parse(JSON.stringify(result.ok ? result.body : { error: result.error, message: result.message }));
    return { result, wire, log: events.map((e) => ({ ...e })) };
  }
  /** A signed $100 quote from the service, turned into openPlan's arguments the way the app does it. */
  async function quoteFor(key: BasketKey) {
    const signedAt = Date.now();
    const { result, wire, log } = await ask(key, '100');
    if (!result.ok) {
      out(`  The service refused: HTTP ${result.status} ${JSON.stringify(wire)}`);
      out(`  Its log: ${JSON.stringify(log)}`);
      throw new Stop(`The quote service refused a $100 ${key} plan it should have granted`);
    }
    const r = wire as OwnQuoteResponse;
    const [q, signature, maxPay] = openPlanArgs(r);
    return { r, q, signature, maxPay, signedAt };
  }

  const quoteSigner = await pub.readContract({ address: book, abi: basketBookAbi, functionName: 'quoteSigner' });
  const domain = basketQuoteDomain(8453, book);
  /** Is the signature the one the contract will accept? Tells a signing fault from any other refusal. */
  async function fingerprints(o: Awaited<ReturnType<typeof quoteFor>>) {
    const [onchain, recovered] = await Promise.all([
      pub.readContract({ address: book, abi: basketBookAbi, functionName: 'hashQuote', args: [o.q] }),
      recoverTypedDataAddress({ domain, types: basketQuoteTypes, primaryType: 'Quote', message: o.q, signature: o.signature }),
    ]);
    const local = hashTypedData({ domain, types: basketQuoteTypes, primaryType: 'Quote', message: o.q });
    return { onchain, local, recovered };
  }

  /** Steps a and b: a quote from the service, then approve and openPlan as the app sends them, then the checks. */
  async function open(key: BasketKey, title: string): Promise<Opened> {
    head(title);
    const x = EXPECT[key];
    const coupons = sum(x.coupons);
    let o = await quoteFor(key);
    let approved = -1n;
    for (let attempt = 1; ; attempt++) {
      if (approved !== o.maxPay) {
        await send('buyer', { address: USDC, abi: erc20Abi, functionName: 'approve', args: [book, o.maxPay] }, `buyer: USDC.approve before opening (${o.r.summary.basket.name})`);
        approved = o.maxPay;
      }
      let refusal: string | null = null;
      try {
        await pub.simulateContract({ ...read, account: buyer, functionName: 'openPlan', args: [o.q, o.signature, o.maxPay] });
      } catch (e) {
        refusal = reason(e);
      }
      const seconds = Math.round((Date.now() - o.signedAt) / 1000);
      if (attempt === 1 && seconds > 40) {
        out(`  (A first quote was only rehearsed, never sent: the local copy needed ${seconds} seconds to load Base's state, and a quote lasts ${config.quoteTtl} seconds. The service was asked again.)`);
        o = await quoteFor(key);
        continue;
      }
      if (refusal) {
        const f = await fingerprints(o);
        out(`  The quote, as the service sent it: ${JSON.stringify(o.r.quote)}`);
        out(`  Signature: ${o.signature}  maxPay: ${o.maxPay}`);
        out(`  Fingerprint by the contract: ${f.onchain}; by the service's types: ${f.local}; signed by ${f.recovered}; the contract trusts ${quoteSigner}`);
        throw new Stop(`THE CONTRACT REFUSED THE SERVICE'S QUOTE (openPlan, ${key}): ${refusal}`);
      }
      break;
    }
    const { r, q, signature, maxPay } = o;
    const s = r.summary;
    out(`  The service signed a quote for a $100.00 ${s.basket.name} plan (${s.basket.stocks.map((k) => k.symbol).join(', ')}).`);
    out(`  It shows the buyer: pay today ${usd(BigInt(s.payTodayCents) * 10_000n)} = down payment ${usd(BigInt(s.downCents) * 10_000n)} + fee ${usd(BigInt(s.feeCents) * 10_000n)};`);
    out(`  then ${s.instalments.map((i) => `${usd(BigInt(i.amountCents) * 10_000n)} by ${date(BigInt(i.dueAt)).slice(0, 10)}`).join(', ')}. No interest.`);
    out(`  Behind the scenes the Safe funds ${usd(q.principal)} and sets aside coupons of ${q.coupons.map(usd).join(' + ')} = ${usd(sum(q.coupons))}.`);
    out(`  The quote is good until ${r.expiresAt}.`);
    const f = await fingerprints(o);
    check(f.onchain === f.local, 'The contract and the service compute the same fingerprint for this quote');
    check(f.recovered === quoteSigner, 'The signature is by the signer the contract trusts');

    const legs = (await pub.readContract({ ...read, functionName: 'getBasket', args: [q.basket] })).legs;
    const stocks = legs.map((l) => ({ address: l.stock, symbol: s.basket.stocks.find((k) => k.address.toLowerCase() === l.stock.toLowerCase())?.symbol ?? l.stock }));
    const [safeBefore, buyerBefore, allowanceBefore, bookUsdcBefore, safeOwedBefore, ...ownedBefore] = await Promise.all([
      bal(USDC, SAFE), bal(USDC, buyer.address), allowance(SAFE), bal(USDC, book), owed(SAFE, USDC), ...stocks.map((k) => owed(buyer.address, k.address)),
    ]);

    const sent = await send('buyer', { address: book, abi: basketBookClientAbi, functionName: 'openPlan', args: [q, signature, maxPay] }, `openPlan, ${s.basket.name} (${x.stocks} stocks)`);

    const ids = await pub.readContract({ ...read, functionName: 'planIdsOf', args: [buyer.address] });
    const id = ids[ids.length - 1];
    const plan = await planOf(id);
    const [safeAfter, buyerAfter, allowanceAfter, bookUsdcAfter, safeOwedAfter, nextDue, nextPayment, ...ownedAfter] = await Promise.all([
      bal(USDC, SAFE), bal(USDC, buyer.address), allowance(SAFE), bal(USDC, book), owed(SAFE, USDC), nextDueOf(id), nextPaymentOf(id),
      ...stocks.map((k) => owed(buyer.address, k.address)),
    ]);
    const notional = plan.principal + plan.down;
    out(`  The contract accepted the quote and opened plan #${id} at ${date(plan.start)} (${num(sent.gas)} gas; the node had estimated ${num(sent.estimate)}).`);
    check(plan.status === 1 && plan.owner === buyer.address && plan.basket === q.basket, `Plan #${id} is active and belongs to the buyer`);
    check(buyerBefore - buyerAfter === x.down + x.fee, `The buyer paid ${usd(x.down)} down + ${usd(x.fee)} fee = ${usd(x.down + x.fee)}`, `took ${usd(buyerBefore - buyerAfter)}`);
    check(buyerBefore - buyerAfter === BigInt(s.payTodayCents) * 10_000n && buyerBefore - buyerAfter === maxPay, 'That is exactly the "pay today" the service showed, and exactly the most the buyer agreed to');
    check(safeBefore - safeAfter === x.principal + coupons, `The Safe put in ${usd(x.principal)} to fund the plan + ${usd(coupons)} of coupons = ${usd(x.principal + coupons)}`, `took ${usd(safeBefore - safeAfter)}`);
    check(allowanceBefore - allowanceAfter === x.principal + coupons, `The Safe's spending limit went down by the same amount: ${usd(allowanceAfter)} of the ${usd(SAFE_ALLOWANCE)} is left`);
    check(plan.principal === x.principal && plan.down === x.down && plan.fee === x.fee && plan.balance === x.principal, `The plan records ${usd(x.principal)} still to pay`);
    check(plan.periods === 3 && plan.paid === 0 && plan.instalment === INSTALMENT && nextPayment === INSTALMENT, `Three payments of ${usd(INSTALMENT)}; none made yet`);
    check(plan.due.join() === [35n * DAY, 70n * DAY, 98n * DAY].join() && plan.grace === 0, 'Payments fall due 35, 70 and 98 days after the start, with no grace period');
    check(nextDue === plan.start + 35n * DAY, `The first payment is due ${date(nextDue)}: the start plus 35 days`);
    const lag = Number(plan.start) - (s.instalments[0].dueAt - q.due[0]);
    out(`  Note: the service counted its dates from the moment it signed; the contract counts from the block the plan opened in, ${lag} seconds later.`);
    check(plan.coupons.join() === x.coupons.join(), `Coupons set aside for the funder: ${x.coupons.map(usd).join(', ')}`);
    check(bookUsdcAfter - bookUsdcBefore === x.fee + coupons && safeOwedAfter - safeOwedBefore === x.fee, `The whole $100.00 was spent on stock; of this plan's money the contract holds only the fee (the Safe can collect ${usd(x.fee)} now) and the coupons`);

    check(plan.units.length === x.stocks && plan.units.every((u) => u > 0n), `Bought ${x.stocks} stocks, some of each`);
    const answers = await Promise.all(legs.map((l) => pub.readContract({ address: l.feed, abi: feedAbi, functionName: 'latestRoundData' })));
    let value = 0n;
    let quarterOk = true;
    stocks.forEach((k, i) => {
      const mine = ownedAfter[i] - ownedBefore[i];
      const worth = (plan.units[i] * answers[i][1]) / 10n ** 10n;
      value += worth;
      if (mine !== (plan.units[i] * plan.down) / notional) quarterOk = false;
      out(`      ${k.symbol.padEnd(6)} ${shares(plan.units[i]).padStart(11)} shares bought (worth ${usd(worth - (worth % 10_000n))} at the price feed); ${shares(mine)} are the buyer's already`);
    });
    check(quarterOk, 'A quarter of every stock is the buyer\'s from the first minute (the down payment\'s share)');
    check(value >= (notional * 9_890n) / 10_000n, `At the price feeds the stock bought is worth ${usd(value - (value % 10_000n))} for $100.00 spent`, 'the contract allows at most 1% below the feed');
    return { id, key, name: s.basket.name, start: plan.start, notional, units: plan.units, stocks };
  }

  const p1 = await open('big-tech-five', '4. First plan: $100 of Big-Tech Five (quote from the service, opened by the buyer)');
  const p2 = await open('mag-seven', '5. Second plan: $100 of Mag 7 (seven stocks)');
  const p3 = await open('big-tech-five', '6. Third plan: another $100 of Big-Tech Five (to be stopped later)');
  const x5 = EXPECT['big-tech-five'];
  const x7 = EXPECT['mag-seven'];

  // ---------------------------------------------------------------- 7. a quote the Safe's limit cannot cover
  head('7. A fourth plan the Safe\'s limit cannot cover');
  {
    const left = await allowance(SAFE);
    const safeHas = await bal(USDC, SAFE);
    const need = x5.principal + sum(x5.coupons);
    out(`  The Safe's limit has ${usd(left)} left of ${usd(SAFE_ALLOWANCE)}; the Safe itself still holds ${usd(safeHas)}.`);
    out(`  The buyer asks for one more $100.00 Big-Tech Five plan, which needs ${usd(need)} from the Safe.`);
    const { result, wire, log } = await ask('big-tech-five', '100');
    out(`  The service answers: HTTP ${result.ok ? 200 : result.status} ${JSON.stringify(result.ok ? { signed: true } : wire)}`);
    check(!result.ok && result.error === 'quotes_unavailable', 'The service refuses and signs nothing');
    const short = log.find((e) => e.event === 'funding_short');
    out(`  The service's own log line: ${JSON.stringify(short ?? log)}`);
    const d = short?.detail as Record<string, string> | undefined;
    check(!!d && BigInt(d.principal) + BigInt(d.coupons) === need && BigInt(d.funderAllowance) === left && BigInt(d.funderAllowance) < need && BigInt(d.funderBalance) >= need,
      `The reason it logs is the right one: the limit (${usd(left)}) is short of ${usd(need)}, not the Safe's balance`);
    out('  Note: the buyer only sees the general "unavailable" message; the reason is in the service log.');
  }

  // ---------------------------------------------------------------- 8 to 10. paying, paying off, stopping
  async function payStep(p: Opened, kind: 'pay' | 'payoff', amount: bigint, toSafe: bigint, label: string) {
    const [buyerBefore, safeOwedBefore] = await Promise.all([bal(USDC, buyer.address), owed(SAFE, USDC)]);
    await send('buyer', { address: USDC, abi: erc20Abi, functionName: 'approve', args: [book, amount] });
    const sent = await send('buyer', { address: book, abi: basketBookClientAbi, functionName: kind, args: [p.id] }, label);
    const [buyerAfter, safeOwedAfter, plan, owned, nextDue] = await Promise.all([bal(USDC, buyer.address), owed(SAFE, USDC), planOf(p.id), ownedOf(p.id), nextDueOf(p.id)]);
    out(`  ${date(sent.time)}: the buyer ${kind === 'pay' ? 'pays an instalment on' : 'pays off'} plan #${p.id} (${p.name}), ${num(sent.gas)} gas.`);
    check(buyerBefore - buyerAfter === amount, `The buyer paid ${usd(amount)}`, `took ${usd(buyerBefore - buyerAfter)}`);
    check(safeOwedAfter - safeOwedBefore === toSafe, `The Safe can now collect ${usd(toSafe)} more`, `in all ${usd(safeOwedAfter)} is waiting for it`);
    return { plan, owned, nextDue };
  }
  const half = (p: Opened) => p.units.map((u) => (u * (p.notional - 50_000_000n)) / p.notional);

  head('8. The buyer makes the first payment on each plan');
  out('  The first payment is not due for 35 days. Paying early is allowed, and the copy\'s clock is left alone.');
  for (const p of [p1, p2, p3]) {
    const coupon = EXPECT[p.key].coupons[0];
    const { plan, owned, nextDue } = await payStep(p, 'pay', INSTALMENT, INSTALMENT + coupon, `pay, first instalment (plan #${p.id}, ${p.name})`);
    check(plan.status === 1 && plan.paid === 1 && plan.balance === 50_000_000n, `Plan #${p.id}: one payment made, $50.00 still to pay`, `the instalment ${usd(INSTALMENT)} + the first coupon ${usd(coupon)} are the funder's`);
    check(owned.join() === half(p).join(), `Half of every stock in plan #${p.id} is now the buyer's`);
    check(nextDue === p.start + 70n * DAY, `The next payment is due ${date(nextDue)}: the start plus 70 days`);
  }

  head('9. The buyer pays off the first plan early');
  {
    const { plan, owned } = await payStep(p1, 'payoff', 50_000_000n, 50_000_000n + x5.coupons[1] + x5.coupons[2], `payoff, early (plan #${p1.id})`);
    check(plan.status === 2 && plan.balance === 0n && plan.paid === 2, `Plan #${p1.id} is paid in full`);
    check(owned.join() === p1.units.join(), 'Every share of the plan is now the buyer\'s');
    out(`  Of the ${usd(50_000_000n + x5.coupons[1] + x5.coupons[2])}: $50.00 repays the funder, ${usd(x5.coupons[1])} is the second coupon, and the unused third coupon (${usd(x5.coupons[2])}) goes back to the treasury. Here the Safe is all three.`);
    out('  No interest and no early-payment charge: the buyer paid $25.00 + $25.00 + $50.00 = $100.00 for the $100.00 of stock, plus the $4.90 fee on day one.');
  }

  head('10. The buyer stops the third plan (the keep rule)');
  {
    const p = p3;
    const toSafe = x5.coupons[1] + x5.coupons[2];
    const [buyerBefore, safeOwedBefore, before, ...funderBefore] = await Promise.all([bal(USDC, buyer.address), owed(SAFE, USDC), planOf(p.id), ...p.stocks.map((k) => owed(SAFE, k.address))]);
    const sent = await send('buyer', { address: book, abi: basketBookClientAbi, functionName: 'stop', args: [p.id] }, `stop by the buyer (plan #${p.id})`);
    const [buyerAfter, safeOwedAfter, plan, owned, nextPayment, ...funderAfter] = await Promise.all([
      bal(USDC, buyer.address), owed(SAFE, USDC), planOf(p.id), ownedOf(p.id), nextPaymentOf(p.id), ...p.stocks.map((k) => owed(SAFE, k.address)),
    ]);
    const keep = p.units.map((u) => (u * (p.notional - before.balance)) / p.notional);
    out(`  ${date(sent.time)}: the buyer stops plan #${p.id} (${p.name}) with ${usd(before.balance)} unpaid, ${num(sent.gas)} gas.`);
    check(plan.status === 3 && buyerAfter === buyerBefore && nextPayment === 0n, `Plan #${p.id} is stopped; the buyer paid nothing to stop and owes nothing more`);
    check(owned.join() === keep.join() && keep.join() === half(p).join(), 'The buyer keeps half of every stock: the share already paid for');
    check(p.units.every((u, i) => funderAfter[i] - funderBefore[i] === u - keep[i]), 'The other half of every stock is now the funder\'s (the Safe\'s) to collect');
    check(safeOwedAfter - safeOwedBefore === toSafe, `The Safe can collect ${usd(toSafe)} of coupons: ${usd(x5.coupons[1])} for the funder (this period) and ${usd(x5.coupons[2])} back to the treasury (never used)`);
    p.stocks.forEach((k, i) => out(`      ${k.symbol.padEnd(6)} buyer keeps ${shares(keep[i]).padStart(11)}   funder gets ${shares(p.units[i] - keep[i]).padStart(11)}`));
    try {
      await pub.simulateContract({ ...read, account: buyer, functionName: 'pay', args: [p.id] });
      check(false, `A payment on stopped plan #${p.id} should be refused`);
    } catch (e) {
      check(reason(e).startsWith('NotActive'), `Nothing more can be paid into plan #${p.id}`, `the contract answers ${reason(e).split(',')[0]}`);
    }
  }

  // ---------------------------------------------------------------- 11. collecting
  head('11. Collecting');
  const ownedIn = (p: Opened, token: Address, share: bigint) => { const i = p.stocks.findIndex((k) => k.address === token); return i < 0 ? 0n : (p.units[i] * share) / 100n; };
  const five = p1.stocks;
  const extra = p2.stocks.filter((k) => !five.some((f) => f.address === k.address));
  let claimsOk = true;
  for (const k of five) {
    const due = await owed(buyer.address, k.address);
    const before = await bal(k.address, buyer.address);
    const sent = await send('buyer', { address: book, abi: basketBookClientAbi, functionName: 'claim', args: [k.address, buyer.address] }, `claim ${k.symbol} (buyer)`);
    const got = (await bal(k.address, buyer.address)) - before;
    // plan 1 in full, half of plan 2, half of plan 3
    const expected = ownedIn(p1, k.address, 100n) + ownedIn(p2, k.address, 50n) + ownedIn(p3, k.address, 50n);
    if (got !== due || got !== expected || (await owed(buyer.address, k.address)) !== 0n) claimsOk = false;
    out(`      ${k.symbol.padEnd(6)} the buyer's wallet received ${shares(got).padStart(11)} shares (${num(sent.gas)} gas)`);
  }
  check(claimsOk, 'The buyer collected five stock tokens into the wallet: all of plan 1, half of plan 2, half of plan 3, to the last unit');
  const waiting = await Promise.all(extra.map((k) => owed(buyer.address, k.address)));
  check(extra.length === 2 && waiting.every((w, i) => w > 0n && w === ownedIn(p2, extra[i].address, 50n)),
    `Left on purpose: the buyer's ${extra.map((k, i) => `${shares(waiting[i])} ${k.symbol}`).join(' and ')} from the Mag 7 plan are still waiting in the contract to be collected`);

  const fees = x5.fee * 2n + x7.fee;
  const repaid = 125_000_000n; // plan 1: 25 + 50; plan 2: 25; plan 3: 25
  const couponsOut = sum(x5.coupons) * 2n + x7.coupons[0];
  const safeDue = await owed(SAFE, USDC);
  check(safeDue === fees + repaid + couponsOut, `Waiting for the Safe: ${usd(fees)} of fees + ${usd(repaid)} of repayments + ${usd(couponsOut)} of coupons (earned or returned) = ${usd(fees + repaid + couponsOut)}`, `the contract says ${usd(safeDue)}`);
  {
    // claimFor sends an account what it is owed, to the account itself; anyone may call it. The Safe signs nothing.
    const before = await bal(USDC, SAFE);
    await send('buyer', { address: book, abi: adminAbi, functionName: 'claimFor', args: [SAFE, USDC] }, 'claimFor USDC (to the Safe)');
    check((await bal(USDC, SAFE)) - before === safeDue, `The Safe received ${usd(safeDue)} (sent by claimFor: the Safe did not have to sign)`);
    let unitsOk = true;
    for (const k of five) {
      const due = await owed(SAFE, k.address);
      const was = await bal(k.address, SAFE);
      await send('buyer', { address: book, abi: adminAbi, functionName: 'claimFor', args: [SAFE, k.address] }, `claimFor ${k.symbol} (to the Safe)`);
      const got = (await bal(k.address, SAFE)) - was;
      if (got !== due || got !== ownedIn(p3, k.address, 100n) - ownedIn(p3, k.address, 50n)) unitsOk = false;
      out(`      ${k.symbol.padEnd(6)} the Safe received ${shares(got).padStart(11)} shares`);
    }
    check(unitsOk, 'The Safe received the unpaid half of the stopped plan\'s stock');
  }
  const held = await Promise.all([bal(USDC, book), ...p2.stocks.map((k) => bal(k.address, book))]);
  const heldOk = held[0] === x7.coupons[1] + x7.coupons[2]
    && p2.stocks.every((k, i) => held[i + 1] === (five.some((f) => f.address === k.address) ? p2.units[i] - ownedIn(p2, k.address, 50n) : p2.units[i]));
  check(heldOk, `The contract holds only what the open Mag 7 plan still needs: ${usd(held[0])} of coupons not yet earned, the unpaid half of its stock, and the buyer's uncollected NVDA and TSLA`);

  // ---------------------------------------------------------------- the end
  head('Where everyone ended up');
  const [safeEnd, buyerEnd, limitEnd] = await Promise.all([bal(USDC, SAFE), bal(USDC, buyer.address), allowance(SAFE)]);
  const safeOut = (x5.principal + sum(x5.coupons)) * 2n + x7.principal + sum(x7.coupons);
  out(`  The Safe: started with ${usd(safeStart)}, put ${usd(safeOut)} into three plans, collected ${usd(safeDue)}, ends with ${usd(safeEnd)} of USDC,`);
  out(`            plus half of the stopped plan's stock (about $50 at the opening prices). Fees earned: ${usd(fees)}.`);
  out(`            Still to come from the open Mag 7 plan: $50.00 of repayments, or the unpaid stock if the buyer stops.`);
  check(safeEnd === safeStart - safeOut + safeDue, `The Safe's USDC adds up: ${usd(safeStart)} - ${usd(safeOut)} + ${usd(safeDue)} = ${usd(safeEnd)}`);
  check(limitEnd === SAFE_ALLOWANCE - safeOut, `The Safe's spending limit has ${usd(limitEnd)} left; repayments do not top it up, so the owner must approve again to fund more plans`);
  const buyerPaid = BUYER_USDC - buyerEnd;
  out(`  The buyer: paid ${usd(buyerPaid)} in all (${usd(fees)} of it fees) and owns stock bought for $200.00: all of plan 1, half of plan 2, half of plan 3.`);
  check(buyerPaid === 200_000_000n + fees, `The buyer's USDC adds up: $200.00 for stock + ${usd(fees)} of fees = ${usd(buyerPaid)}`);

  // ---------------------------------------------------------------- 12. a pool above the price band
  head('12. A stock that trades above the price band (undone afterwards)');
  {
    const snapshotId = await node.snapshot();
    const reader = basketBookReader(pub as PublicClient, book);
    const t = BigInt(Math.floor(Date.now() / 1000));
    const view = await reader.snapshot(t, t + 120n);
    if (!view) throw new Stop('The service\'s reader no longer recognises the contract');
    const five = view.baskets[0];
    const apple = five.legs[0];
    const premium = async () => (await reader.live({ snap: view, basket: five, principal: 75_000_000n, downBps: 2500, now: t, poolCheck: true })).poolPremiumBps;
    const before = await premium();
    out(`  The contract takes a stock at most ${five.bandBps / 100}% above its official price. Now the dearest of the five is ${before / 100}% above.`);
    out(`  The US market is ${view.closedNow ? 'closed: the official prices are the last ones published and do not move' : 'open'}.`);

    // A trader who exists only on the copy buys Apple's token through the pool's own router until it is over the band.
    const route = await pub.readContract({ address: apple.market, abi: marketAbi, functionName: 'routeOf', args: [apple.stock] });
    await node.setBalance({ address: trader.address, value: parseEther('1') });
    const purse = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [trader.address, 9n]));
    await node.setStorageAt({ address: USDC, index: purse, value: pad(toHex(4_000_000_000_000n), { size: 32 }) });
    await send('trader', { address: USDC, abi: erc20Abi, functionName: 'approve', args: [ROUTER, 4_000_000_000_000n] });
    let spent = 0n;
    let after = before;
    while (after <= five.bandBps + 50 && spent < 4_000_000_000_000n) {
      const deadline = (await pub.getBlock()).timestamp + 600n;
      await send('trader', {
        address: ROUTER, abi: routerAbi, functionName: 'exactInputSingle',
        args: [{ tokenIn: USDC, tokenOut: apple.stock, tickSpacing: route.tickSpacing, recipient: trader.address, deadline, amountIn: 100_000_000_000n, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
      });
      spent += 100_000_000_000n;
      after = await premium();
    }
    out(`  A trader (fork money) buys ${usd(spent)} of AAPL in its pool. The service's reader now sees AAPL ${after / 100}% above its official price.`);
    if (!check(after > five.bandBps, `AAPL is more than ${five.bandBps / 100}% above its official price in its pool`)) throw new Stop('Could not push the pool above the band');

    for (const key of ['big-tech-five', 'mag-seven'] as const) {
      const { result, wire, log } = await ask(key, '100');
      out(`  The buyer asks for a $100.00 ${key === 'big-tech-five' ? 'Big-Tech Five' : 'Mag 7'} plan. The service answers: HTTP ${result.ok ? 200 : result.status} ${JSON.stringify(result.ok ? { signed: true } : wire)}`);
      check(!result.ok && result.error === 'price_above_band' && result.status === 503, 'The service refuses before any wallet step and signs nothing');
      check(!result.ok && result.message.includes(`${five.bandBps / 100}% above its ${view.closedNow ? 'last official price' : 'official price'}`) && result.message.includes(view.closedNow ? 'until the US market reopens' : 'in a few minutes'),
        `The message tells the buyer why, in the words for ${view.closedNow ? 'closed' : 'open'} hours`);
      const line = log.find((e) => e.event === 'pool_above_band');
      check(!!line && Number(line.detail.premiumBps) === after && line.detail.bandBps === five.bandBps && line.detail.closed === view.closedNow, `The service's own log line: ${JSON.stringify(line ?? log)}`);
    }

    await node.revert({ id: snapshotId });
    await node.mine({ blocks: 1 });
    check((await premium()) === before && (await pub.readContract({ address: book, abi: adminAbi, functionName: 'planCount' })) === 3n, `The copy is put back: the pool is at ${before / 100}% again and the three plans are as they were`);
    out('  Note: the contract\'s own refusal for this case ("Too little received", from the pool\'s router) is checked by the fork test');
    out('  test_weekend_refusedWhenAPoolIsAboveTheBand, which can move the clock: the pool\'s five-minute average has to catch up first.');
  }

  head('What is left on the copy (for looking at in the app)');
  out(`  RPC address: ${rpc}   (chain id 8453)`);
  out(`  BasketBook:  ${book}`);
  out(`  Buyer:       ${buyer.address}`);
  out(`  Safe:        ${SAFE}`);
  const stateText = ['none', 'active', 'paid in full', 'stopped'];
  for (const p of [p1, p2, p3]) {
    const [plan, due, next] = await Promise.all([planOf(p.id), nextDueOf(p.id), nextPaymentOf(p.id)]);
    const more = plan.status === 1 ? `, ${usd(plan.balance)} left, next payment ${usd(next)} due ${date(due)}` : plan.status === 3 ? `, ${usd(plan.balance)} was left unpaid` : '';
    out(`  Plan #${p.id}: ${p.name} (${p.stocks.length} stocks), $100.00, ${stateText[plan.status]}, ${plan.paid} payment${plan.paid === 1 ? '' : 's'} made${more}`);
  }

  head('Gas used (for the engineers)');
  out(`  ${'transaction'.padEnd(52)} ${'gas used'.padStart(10)} ${'node estimate'.padStart(14)}`);
  for (const g of gas) out(`  ${g.label.padEnd(52)} ${num(g.used).padStart(10)} ${num(g.estimate).padStart(14)}${g.estimate < g.used ? '   <- estimate below what was used' : ''}`);
  out('  Every transaction was sent with a gas limit of one and a half times the node\'s estimate.');

  out();
  out(failed === 0 ? `RESULT: all ${passed} checks passed.` : `RESULT: ${failed} of ${passed + failed} checks FAILED.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  out();
  out(e instanceof Stop ? `STOPPED: ${e.message}` : `STOPPED on an unexpected error: ${e instanceof BaseError ? `${e.shortMessage}\n${e.message}` : e instanceof Error ? e.stack : String(e)}`);
  out(`RESULT: the run did not finish. ${passed} checks passed and ${failed} failed before it stopped.`);
  process.exitCode = 1;
});
