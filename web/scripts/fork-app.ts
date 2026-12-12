/**
 * LIUM cash in a real browser, on a local copy ("fork") of Base mainnet. The built web app is clicked through with
 * an injected test wallet. It is served next to the real API functions (api/quote.ts, access.ts, menu.ts,
 * paymaster.ts, reminders.ts) and talks to the live BasketBook contract as it stood at the fork block.
 *
 *   VITE_NETWORK=base VITE_BUILDER_CODE=<the site's Builder Code> npm run build
 *   anvil --fork-url <Base RPC> --fork-block-number <a block inside US market hours> --port 8611 --chain-id 8453 --auto-impersonate
 *   FORK_RPC_URL=http://127.0.0.1:8611 npx tsx scripts/fork-app.ts
 *
 * The flow: open a $100 Big-Tech Five plan, pay one instalment, open a $100 Mag 7 plan and stop it, send the kept
 * tokens to the wallet, pay the first plan off, send its tokens. After each step the contract is read and checked.
 * Last, without the browser, a second wallet opens a plan that nobody pays: script/keeper-fork.sh then runs the
 * keeper against the fork. Screenshots and a video of the page go to OUT_DIR (default: test-results/fork-app);
 * every page carries a line saying it is a rehearsal.
 *
 * Safety: the script refuses any RPC that is not an anvil fork on this machine. The buyer and the quote signer are
 * derived from public strings (the same as scripts/fork-demo.ts) and exist only on the fork; they must never hold
 * real money. The buyer's transactions are signed in Node and sent to the fork only. The page's own reads, which
 * the app sends to https://mainnet.base.org, are answered from the fork.
 * Stand-ins: the store (in memory; invites are off, as on the site), the menu (the live site's menu,
 * re-dated), the caller's country (SG) and the clock. A fork taken inside market hours lives in the past, so this
 * process's clock and the page's clock are set to the fork's. On the fork the Safe (by impersonation) makes the
 * fork signer the contract's quote signer; the live signer's key is never read.
 * A fork can be used once. Exits with code 1 on any failed check.
 *
 * A BasketBook that is not live yet (version 3 before its switch-over) can be rehearsed too. Deploy it on the fork
 * with script/DeployBasketBookMainnet.s.sol, a fork-only deployer key and QUOTE_SIGNER set to the fork signer. Build
 * the app with VITE_OWN_BASKET_BOOK=<its address> added, and run this script with FORK_BASKET_BOOK=<its address>.
 * The script then makes the Safe's two batches first. Version 3 starts plans while the US market is closed, so its
 * fork can be taken at any hour; at closed hours the script also checks the page's note about the closed market.
 */
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from '@playwright/test';
import {
  BaseError, createPublicClient, createTestClient, createWalletClient, decodeFunctionData, encodeAbiParameters, formatUnits, getAddress,
  hexToString, http, isAddress, keccak256, multicall3Abi, pad, parseAbi, parseEther, toBytes, toHex, type Abi, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import access from '../api/access';
import { loadConfig } from '../api/_lib/config';
import menu from '../api/menu';
import paymaster from '../api/paymaster';
import quote from '../api/quote';
import reminders from '../api/reminders';
import { basketBookClientAbi, erc20Abi } from '../src/lib/abi';

const SAFE = getAddress('0x56055da65DB89Af96F996232Ab81e2b6611d9b4a');
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
/** Multicall3 on Base, as viem names it: the app sends several tokens through it in one transaction. */
const MULTICALL3 = getAddress(base.contracts.multicall3.address);
/** The single-stock contract on Base (deployed/base-mainnet-planbook.json). The service wants it set; this run never uses it. */
const PLANBOOK = '0x0BC879689575e4Ec61F5236765Bbe2B332F7d53E';
const SIGNER_KEY = keccak256(toBytes('lium own fork demo: quote signer'));
const BUYER_KEY = keccak256(toBytes('lium own fork demo: buyer'));
/**
 * A second fork-only wallet. It rehearses openPlan (eth_call), so the fork has loaded Base's state before the page
 * asks, and at the end it opens the plan that is left unpaid for the keeper.
 */
const WARM = privateKeyToAccount(keccak256(toBytes('lium own fork app: warm-up'))).address;
const BUYER_USDC = 500_000_000n;
/** config.ts wants https addresses on Base mainnet; the fetch wrapper below answers these names locally. */
const RPC_ALIAS = 'https://rpc.fork.invalid';
const STORE_ALIAS = 'https://store.fork.invalid';
const MENU_ALIAS = 'https://menu.fork.invalid/menu.json';
const MENU_SOURCE = process.env.MENU_SOURCE ?? 'https://lium-cash.vercel.app/api/menu';

/**
 * Expected money for a $100 plan, written by hand from the pricing decisions (as in scripts/fork-demo.ts), in USDC
 * units. Big-Tech Five: fee $49 per $1,000. Mag 7: fee $53 per $1,000. The coupons are the treasury's.
 */
const EXPECT = {
  'big-tech-five': { name: 'Big-Tech Five', stocks: 5, fee: 4_900_000n, coupons: 5_360_000n, today: '$29.90' },
  'mag-seven': { name: 'Mag 7', stocks: 7, fee: 5_300_000n, coupons: 5_920_000n, today: '$30.30' },
} as const;
type BasketKey = keyof typeof EXPECT;
const PRINCIPAL = 75_000_000n;
const DOWN = 25_000_000n;
/** The app's closedHoursNote for a 1% band (src/lib/baskets.ts), copied: that file imports browser-only modules. */
const CLOSED_NOTE = 'The US market is closed. Your plan starts now, at the price these stock tokens trade at on Base. It can start only while each one is within 1% of its last official price.';

const adminAbi = parseAbi([
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function acceptOwnership()',
  'function CLOSED_FEED_AGE() view returns (uint256)',
  'function quoteSigner() view returns (address)',
  'function setQuoteSigner(address signer)',
  'function planCount() view returns (uint256)',
  'function marketClosed(uint256 t) view returns (bool)',
  'function defaultAt(uint256 planId) view returns (uint256)',
]);

let passed = 0;
let failed = 0;
/** Saves the video and frees the port; set once the browser is up. */
let cleanup = async () => {};
const out = (line = '') => process.stdout.write(`${line}\n`);
const head = (title: string) => { out(); out(title); out('-'.repeat(title.length)); };
function check(okay: boolean, text: string, detail = ''): boolean {
  out(`  [${okay ? 'ok' : 'FAILED'}] ${text}${detail ? ` (${detail})` : ''}`);
  if (okay) passed++; else failed++;
  return okay;
}
/** The Base Builder Code at the very end of a transaction's data (ERC-8021, schema 0: code, its length, 00, marker), or null. */
function builderCodeOf(data: Hex): string | null {
  const hex = data.slice(2).toLowerCase();
  if (!hex.endsWith('0080218021802180218021802180218021')) return null;
  const length = parseInt(hex.slice(-36, -34), 16);
  const code = hex.slice(-36 - 2 * length, -36);
  return code.length === 2 * length && length > 0 ? hexToString(`0x${code}`) : null;
}
/** Thrown when going on makes no sense; the reason is printed and the run exits 1. */
class Stop extends Error {}
const usd = (units: bigint) => `$${(Number(units) / 1e6).toFixed(2)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const utc = (seconds: number | bigint) => `${new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** Ends the process once everything printed has left it. */
const exit = (code: number) => process.stdout.write('', () => process.exit(code));

async function main() {
  // ---------------------------------------------------------------- guards: a local anvil fork of Base, unused
  const rpc = process.env.FORK_RPC_URL ?? '';
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(rpc)) throw new Stop('FORK_RPC_URL must be a node on this machine, like http://127.0.0.1:8611');
  const transport = http(rpc, { timeout: 240_000, retryCount: 0 });
  const pub = createPublicClient({ chain: base, transport: http(rpc, { timeout: 240_000, retryCount: 2, retryDelay: 1000 }), pollingInterval: 250 });
  const node = createTestClient({ chain: base, mode: 'anvil', transport });
  const version = await pub.request({ method: 'web3_clientVersion' });
  if (!/^anvil\//.test(version)) throw new Stop(`${rpc} is not an anvil node (${version}); this script only talks to a local fork`);
  if ((await pub.getChainId()) !== 8453) throw new Stop('The fork must keep Base mainnet\'s chain id, 8453');
  const info = await (node.request as unknown as (a: { method: string }) => Promise<{ forkConfig?: { forkUrl?: string; forkBlockNumber?: number } }>)({ method: 'anvil_nodeInfo' });
  if (!info.forkConfig?.forkUrl) throw new Stop('The anvil node is not a fork of Base');
  // The page waits for each receipt by watching for new blocks, so the fork must keep producing them.
  await node.setIntervalMining({ interval: 1 });

  // ---------------------------------------------------------------- the clock: this process lives at the fork's time
  const realNow = Date.now;
  const offset = Number((await pub.getBlock()).timestamp) * 1000 - realNow();
  Date.now = () => realNow() + offset;
  const now = () => Math.floor(Date.now() / 1000);

  // ---------------------------------------------------------------- the service's settings (none taken from outside)
  const forkBook = process.env.FORK_BASKET_BOOK;
  if (forkBook !== undefined && !isAddress(forkBook)) throw new Stop('FORK_BASKET_BOOK must be the address of a BasketBook deployed on the fork');
  for (const k of Object.keys(process.env)) {
    if (/^(QUOTE|OWN|PLAN|PLANBOOK|MENU|UPSTASH|KV|CDP|REQUIRE|BLOCKED|MAX|MIN|RESEND|REMINDER|TELEGRAM|FAUCET|USDC|VITE)_/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, {
    QUOTE_CHAIN_ID: '8453', PLANBOOK_ADDRESS: PLANBOOK, QUOTE_SIGNER_KEY: SIGNER_KEY, QUOTE_RPC_URL: RPC_ALIAS, MENU_URL: MENU_ALIAS,
    REQUIRE_COINBASE_VERIFICATIONS: 'false', UPSTASH_REDIS_REST_URL: STORE_ALIAS, UPSTASH_REDIS_REST_TOKEN: 'fork-only',
  });
  /** The BasketBook the committed code names: the live one. */
  const liveBook = loadConfig(process.env).basketBook;
  if (forkBook) process.env.OWN_BASKET_BOOK_ADDRESS = getAddress(forkBook);
  const book = loadConfig(process.env).basketBook;
  if (!book) throw new Stop('The service has no BasketBook address for Base');
  const read = { address: book, abi: basketBookClientAbi } as const;
  if (!(await pub.getCode({ address: book }))) throw new Stop(`No contract at ${book} on the fork: ${forkBook ? 'deploy it there first' : 'fork a block after its deployment'}`);
  if ((await pub.readContract({ address: book, abi: adminAbi, functionName: 'planCount' })) !== 0n) throw new Stop('This fork already has plans. Start a fresh fork: a run cannot be repeated on a used fork.');
  // Version 3 answers CLOSED_FEED_AGE() and starts plans at all hours. Version 2 reverts on that read and starts them
  // in US market hours only.
  const allHours = await pub.readContract({ address: book, abi: adminAbi, functionName: 'CLOSED_FEED_AGE' }).then(() => true, () => false);
  const closed = await pub.readContract({ address: book, abi: adminAbi, functionName: 'marketClosed', args: [BigInt(now())] });
  if (closed && !allHours) {
    throw new Stop(`The fork's clock reads ${utc(now())} and the contract's market is closed then. Fork a block inside US market hours.`);
  }

  const dist = fileURLToPath(new URL('../dist/', import.meta.url));
  // The bundle index.html loads: other chunks are named index-….js too.
  const bundle = /assets\/(index-[\w-]+\.js)/.exec(await readFile(path.join(dist, 'index.html'), 'utf8').catch(() => ''))?.[1];
  if (!bundle || !(await readFile(path.join(dist, 'assets', bundle), 'utf8')).toLowerCase().includes(book.slice(2).toLowerCase())) {
    throw new Stop(`Build the app for Base first: VITE_NETWORK=base${forkBook ? ` VITE_OWN_BASKET_BOOK=${book}` : ''} npm run build`);
  }
  const outDir = process.env.OUT_DIR ?? fileURLToPath(new URL('../test-results/fork-app/', import.meta.url));
  await mkdir(outDir, { recursive: true });

  const buyer = privateKeyToAccount(BUYER_KEY);
  const signer = privateKeyToAccount(SIGNER_KEY).address;
  const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
  const allowance = (who: Address) => pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [who, book] });
  const owed = (who: Address, token: Address) => pub.readContract({ ...read, functionName: 'claimable', args: [who, token] });
  const planOf = (id: bigint) => pub.readContract({ ...read, functionName: 'getPlan', args: [id] });

  out('LIUM cash: THE WEB APP, CLICKED THROUGH ON A LOCAL COPY OF BASE');
  out('Everything below happens on a private copy of the Base network on this computer (an anvil fork).');
  out('No real money moves and nothing is sent to the real network. Amounts are US dollars of USDC.');
  out(`Copy taken at Base block ${info.forkConfig.forkBlockNumber}. Its clock reads ${utc(now())}; this script and the page use that clock (${Math.round(-offset / 360_000) / 10} hours behind this computer).`);
  out(`Basket contract (BasketBook version ${allHours ? 3 : 2}), ${forkBook ? 'deployed on the copy only' : 'the live address'}: ${book}`);
  if (closed) out('The US market is closed at that time. The price feeds hold the last official prices.');
  out(`The Safe (owner, funder and treasury): ${SAFE}`);
  out(`The buyer (a wallet that exists only on the copy): ${buyer.address}`);

  // ---------------------------------------------------------------- 1. the fork: signer, buyer
  head('1. Getting the copy ready');
  /** Sends a transaction as an account the fork impersonates. */
  async function sendAs(who: Address, call: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[]; gas?: bigint }) {
    await node.impersonateAccount({ address: who });
    const hash = await createWalletClient({ account: who, chain: base, transport }).writeContract(call);
    const r = await pub.waitForTransactionReceipt({ hash });
    if (r.status !== 'success') throw new Stop(`${call.functionName} failed on the fork (transaction ${hash})`);
  }
  async function giveUsdc(who: Address, units: bigint) {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, 9n]));
    await node.setStorageAt({ address: USDC, index: slot, value: pad(toHex(units), { size: 32 }) });
  }
  await node.setBalance({ address: SAFE, value: parseEther('1') });
  const handover = forkBook !== undefined && (await pub.readContract({ address: book, abi: adminAbi, functionName: 'pendingOwner' })) === SAFE;
  if (handover) {
    // A contract just deployed on the copy. The Safe's two batches, as the deploy script writes them: take ownership
    // and take the live contract's allowance away; then let the new contract draw the launch limit.
    await sendAs(SAFE, { address: book, abi: adminAbi, functionName: 'acceptOwnership' });
    if (liveBook) await sendAs(SAFE, { address: USDC, abi: erc20Abi, functionName: 'approve', args: [liveBook, 0n] });
    await sendAs(SAFE, { address: USDC, abi: erc20Abi, functionName: 'approve', args: [book, 250_000_000n] });
    const liveLimit = liveBook ? await pub.readContract({ address: USDC, abi: erc20Abi, functionName: 'allowance', args: [SAFE, liveBook] }) : 0n;
    check(liveLimit === 0n, 'On the copy the Safe made its two batches: it took the new contract over, and the live contract can draw none of its USDC');
  }
  if ((await pub.readContract({ address: book, abi: adminAbi, functionName: 'owner' })) !== SAFE) throw new Stop('The Safe does not own the contract at this block');
  const safeUsdc = await bal(USDC, SAFE);
  const safeLimit = await allowance(SAFE);
  out(handover
    ? `  The Safe owns the contract and lets it draw up to ${usd(safeLimit)}. It holds ${usd(safeUsdc)}, as on Base at that block.`
    : `  As on Base at that block: the Safe owns the contract, holds ${usd(safeUsdc)} and lets the contract draw up to ${usd(safeLimit)}. The script adds nothing to either.`);
  await sendAs(SAFE, { address: book, abi: adminAbi, functionName: 'setQuoteSigner', args: [signer] });
  check((await pub.readContract({ address: book, abi: adminAbi, functionName: 'quoteSigner' })) === signer, 'On the copy only, the contract now trusts a signer whose key this script holds');
  for (const who of [buyer.address, WARM]) {
    await node.setBalance({ address: who, value: parseEther('1') });
    await giveUsdc(who, BUYER_USDC);
  }
  check(!(await pub.getCode({ address: buyer.address })) && (await bal(USDC, buyer.address)) === BUYER_USDC, `The buyer is a plain wallet with ${usd(BUYER_USDC)} (written into the copy; not real money) and some ETH for fees`);

  // ---------------------------------------------------------------- 2. the site and its API, served here
  head('2. The site and its API, on this computer');
  const serviceLog: string[] = [];
  for (const level of ['log', 'error', 'warn'] as const) {
    const real = console[level].bind(console);
    console[level] = (...a: unknown[]) => { if (typeof a[0] === 'string' && a[0].startsWith('{"service"')) serviceLog.push(a[0]); else real(...a); };
  }
  const liveMenu = await fetch(MENU_SOURCE).then((r) => r.json() as Promise<{ menu?: object }>).catch(() => ({} as { menu?: object }));
  if (!liveMenu.menu) throw new Stop(`Could not read the menu from ${MENU_SOURCE}`);
  /** The store: Upstash's REST interface, in memory. */
  const kv = new Map<string, string>();
  function store([op, ...a]: string[]): { result?: unknown; error?: string } {
    if (op === 'GET') return { result: kv.get(a[0]) ?? null };
    if (op === 'SET') { kv.set(a[0], a[1]); return { result: 'OK' }; }
    if (op === 'DEL') return { result: kv.delete(a[0]) ? 1 : 0 };
    return { error: `the fork's store does not know ${op}` };
  }
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith(RPC_ALIAS)) return realFetch(rpc, init);
    if (url.startsWith(STORE_ALIAS)) return Response.json(store(JSON.parse(String(init?.body)) as string[]));
    if (url.startsWith(MENU_ALIAS)) return Response.json({ ...liveMenu.menu, generatedAt: new Date(Date.now() - 60_000).toISOString() });
    return realFetch(input, init);
  }) as typeof fetch;

  const handlers: Record<string, { fetch(r: Request): Promise<Response> }> = { access, menu, paymaster, quote, reminders };
  const types: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
    '.jpg': 'image/jpeg', '.webp': 'image/webp', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff',
    '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain',
  };
  const apiCalls: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      if (url.pathname.startsWith('/api/')) {
        const h = handlers[url.pathname.slice(5)];
        if (!h) { res.writeHead(404).end(); return; }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const headers = new Headers({ 'x-vercel-ip-country': 'SG' });
        if (req.headers['content-type']) headers.set('content-type', String(req.headers['content-type']));
        const r = await h.fetch(new Request(url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }));
        apiCalls.push(`${req.method} ${url.pathname} ${r.status}`);
        res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
        return;
      }
      // vercel.json: every other path is the app
      const file = path.join(dist, path.normalize(url.pathname));
      const known = types[path.extname(file)];
      const data = known ? await readFile(file).catch(() => null) : null;
      res.writeHead(200, { 'content-type': data ? known : types['.html'] }).end(data ?? await readFile(path.join(dist, 'index.html')));
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  const port = Number(process.env.PORT ?? 8612);
  await new Promise<void>((ready) => server.listen(port, '127.0.0.1', ready));
  cleanup = async () => { server.close(); };
  const origin = `http://127.0.0.1:${port}`;
  out(`  The built app (dist/) and the API functions answer at ${origin}. Country: SG. Invite codes: not asked for. Coinbase check: off, as on the live site.`);

  /**
   * A signed $100 quote for the second wallet, through the HTTP API, as the arguments of openPlan. The first tries
   * can time out while the fork loads Base's state.
   */
  async function warmQuote(key: BasketKey) {
    let last = '';
    for (let i = 0; i < 40; i++) {
      const res = await realFetch(`${origin}/api/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: WARM, basket: key, amountUsd: '100' }) });
      last = await res.text();
      if (res.status === 200) {
        const r = JSON.parse(last) as { quote: { buyer: Address; basket: number; principal: string; downBps: number; fee: string; due: number[]; coupons: string[]; grace: number; expiry: string; nonce: string }; signature: Hex; maxPay: string };
        const q = r.quote;
        // The app's openPlanArgs (src/lib/baskets.ts), copied: that file imports browser-only modules.
        const args = [{
          buyer: q.buyer, basket: Number(q.basket), principal: BigInt(q.principal), downBps: Number(q.downBps), fee: BigInt(q.fee), due: q.due.map(Number),
          coupons: q.coupons.map((c) => BigInt(c)), grace: Number(q.grace), expiry: BigInt(q.expiry), nonce: BigInt(q.nonce),
        }, r.signature, BigInt(r.maxPay)] as const;
        return { tries: i + 1, args };
      }
      await sleep(3000);
    }
    throw new Stop(`The quote service kept refusing a $100 ${key} plan: ${last}\n  Its log: ${serviceLog.slice(-3).join('\n  ')}`);
  }
  await sendAs(WARM, { address: USDC, abi: erc20Abi, functionName: 'approve', args: [book, BUYER_USDC] });
  for (const key of Object.keys(EXPECT) as BasketKey[]) {
    const { tries, args } = await warmQuote(key);
    try {
      await pub.simulateContract({ ...read, functionName: 'openPlan', args, account: WARM });
      check(true, `POST /api/quote signs a $100 ${EXPECT[key].name} quote and the contract would accept it (rehearsed, not sent)`, `answered on try ${tries}`);
    } catch (e) {
      throw new Stop(`The contract would refuse a $100 ${EXPECT[key].name} plan at this block: ${e instanceof BaseError ? e.shortMessage : String(e)}`);
    }
  }

  // ---------------------------------------------------------------- 3. the browser: phone-sized, with a wallet
  // The scale flag makes the video as sharp as a phone's screen: 390 x 844 points, 780 x 1688 pixels.
  const browser = await chromium.launch({ args: ['--force-device-scale-factor=2'] });
  const context = await browser.newContext({
    ...devices['Pixel 7'], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, serviceWorkers: 'block',
    recordVideo: { dir: outDir, size: { width: 780, height: 1688 } },
  });
  /** Ends the video. */
  const closeBrowser = async () => { await context.close().catch(() => undefined); await browser.close().catch(() => undefined); };
  cleanup = async () => { await closeBrowser(); server.close(); };
  // Code for the page is passed as text: tsx wraps functions in a helper (__name) that a page does not have.
  // The page's clock, moved by the same amount as this process's.
  await context.addInitScript(`(() => {
    const Real = Date, ms = ${offset};
    globalThis.Date = new Proxy(Real, {
      construct(t, args, nt) { return Reflect.construct(t, args.length ? args : [Real.now() + ms], nt); },
      apply() { return new Real(Real.now() + ms).toString(); },
      get(t, p, r) { return p === 'now' ? () => Real.now() + ms : Reflect.get(t, p, r); },
    });
  })();`);
  // A line across the top of every page, so that no screenshot or video of this run can pass for the live site.
  await context.addInitScript(`addEventListener('DOMContentLoaded', () => {
    const d = document.createElement('div');
    d.textContent = 'Rehearsal on a private copy of Base. No real money.';
    d.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;pointer-events:none;font:600 10px/16px system-ui,sans-serif;text-align:center;letter-spacing:.02em;background:#ffd60a;color:#111';
    document.documentElement.appendChild(d);
  });`);
  // The app reads the chain at viem's default address for Base. Answer from the fork.
  await context.route((url) => url.hostname === 'mainnet.base.org', async (route) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: cors }); return; }
    const r = await realFetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '' });
    await route.fulfill({ status: r.status, contentType: 'application/json', headers: cors, body: await r.text() });
  });

  // The wallet, after e2e/wallet.ts: EIP-1193, announced over EIP-6963; it reports no capabilities, so the app sends
  // one transaction per step and the buyer pays gas. Here it is on Base's chain id, it signs for the fork only, and
  // it keeps the gas limit the app asked for.
  const walletClient = createWalletClient({ account: buyer, chain: base, transport });
  const sent: { hash: Hex; to: Address; data: Hex; gasFromApp?: bigint }[] = [];
  let approved = false;
  await context.exposeFunction('__forkWallet', async (method: string, params: unknown[] = []) => {
    switch (method) {
      case 'eth_requestAccounts':
        approved = true;
        return [buyer.address];
      case 'eth_accounts':
        return approved ? [buyer.address] : [];
      case 'eth_chainId':
        return `0x${base.id.toString(16)}`;
      case 'wallet_switchEthereumChain':
      case 'wallet_requestPermissions':
        return null;
      case 'wallet_getCapabilities':
        return {};
      case 'eth_sendTransaction': {
        const tx = params[0] as { to: Address; data?: Hex; value?: Hex; gas?: Hex };
        const gas = tx.gas ? BigInt(tx.gas) : undefined;
        const hash = await walletClient.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ? BigInt(tx.value) : undefined, gas });
        sent.push({ hash, to: getAddress(tx.to), data: tx.data ?? '0x', gasFromApp: gas });
        return hash;
      }
      default:
        return pub.request({ method: method as never, params: params as never });
    }
  });
  await context.addInitScript(`(() => {
    const listeners = new Map();
    const provider = {
      async request({ method, params }) {
        try { return await window.__forkWallet(method, params); }
        catch (e) { throw Object.assign(new Error(String((e && e.message) || e)), { code: -32603 }); }
      },
      on(event, fn) { if (!listeners.has(event)) listeners.set(event, new Set()); listeners.get(event).add(fn); },
      removeListener(event, fn) { const s = listeners.get(event); if (s) s.delete(fn); },
      selectedAddress: ${JSON.stringify(buyer.address)},
    };
    const detail = Object.freeze({
      info: { uuid: '6f1e2b0a-0000-4000-8000-0000000f04c0', name: 'Fork Wallet', icon: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E', rdns: 'test.lium.fork' },
      provider,
    });
    window.addEventListener('eip6963:requestProvider', () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail })));
    window.ethereum = provider;
    window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
  })();`);

  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  const otherHosts = new Set<string>();
  page.on('request', (r) => { const h = new URL(r.url()).host; if (h && h !== `127.0.0.1:${port}` && h !== 'mainnet.base.org') otherHosts.add(h); });

  let shots = 0;
  /** A pause long enough to read the screen in the video, then a screenshot. */
  async function shot(name: string) {
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(outDir, `${String(++shots).padStart(2, '0')}-${name}.png`) });
  }
  const button = (name: string | RegExp) => page.getByRole('button', { name });
  const pageText = async () => (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  /** Whether the page's words include a phrase. Case is ignored: the styles turn some labels into capitals. */
  const says = (text: string, phrase: string) => text.toLowerCase().includes(phrase.toLowerCase());
  const tab = (name: string) => page.locator('.tabbar').getByRole('link', { name });
  /** The result of a payment or a stop shows at the head of the page, and the buttons sit lower: the page must go back up. */
  async function atTop(after: string) {
    let y = -1;
    for (let i = 0; i < 20 && y !== 0; i++) {
      if (i) await page.waitForTimeout(250);
      y = Math.round(Number(await page.evaluate('window.scrollY')));
    }
    check(y === 0, `After ${after} the page is back at its top, where the result shows${y === 0 ? '' : ` (it is ${y} points down)`}`);
  }
  // "Connect to continue" on a basket page, "Connect" on Your plans.
  const connectButton = page.locator('main').getByRole('button', { name: /^Connect( to continue)?$/ });
  /** With one wallet in the browser the app connects at once; with more it asks which. */
  async function connectWallet() {
    await connectButton.click();
    await button(/Fork Wallet/).click({ timeout: 2500 }).catch(() => undefined);
  }
  /** Reads until the answer is the wanted one. When it never is, the page's own words go into the reason. */
  async function until<T>(what: string, readNow: () => Promise<T>, done: (v: T) => boolean, seconds = 120): Promise<T> {
    for (let i = 0; ; i++) {
      const v = await readNow();
      if (done(v)) return v;
      if (i >= seconds * 2) {
        await page.screenshot({ path: path.join(outDir, 'stopped-here.png') });
        throw new Stop(`Waited ${seconds} seconds for ${what}. The page says: "${(await pageText()).slice(-500)}"`);
      }
      await sleep(500);
    }
  }
  const stocksOf = async (basket: number) => (await pub.readContract({ ...read, functionName: 'getBasket', args: [basket] })).legs.map((l) => l.stock);

  /** Home, the basket page, $100, (the first time: connect, the keep-rule tick), review, pay. Returns the new plan. */
  async function openInApp(key: BasketKey, first: boolean) {
    const x = EXPECT[key];
    const [buyerBefore, limitBefore, sentBefore] = [await bal(USDC, buyer.address), await allowance(SAFE), sent.length];
    // A Base build has the homepage at "/" and the list of stocks and baskets at "/stocks".
    if (first) await page.goto(`${origin}/stocks`); else await tab('Baskets').click();
    const card = page.locator('a.basket-row', { hasText: x.name });
    await card.waitFor();
    if (first) await shot('home');
    await card.click();
    await page.locator('#amount').fill('100');
    await page.getByText(x.today).first().waitFor();
    const review = button(`Review and pay ${x.today}`);
    if (first) {
      await connectButton.waitFor();
      check(!says(await pageText(), 'New plans start while the US market is open'), 'The basket page offers a new plan: no "market closed" line');
      if (closed) {
        await until('the note about the closed US market', pageText, (t) => says(t, CLOSED_NOTE), 45);
        check(true, 'The basket page says the US market is closed, that the plan starts now, and that each stock must be within 1% of its last official price');
      } else {
        check(!says(await pageText(), 'The US market is closed'), 'The basket page shows no note about a closed market');
      }
      await shot('basket-before-connecting');
      await connectWallet();
    }
    await review.waitFor();
    await until(`"Review and pay ${x.today}" to be ready to press`, () => review.isEnabled(), Boolean, 45);
    await shot(`basket-${key}`);
    await review.click();
    if (first) {
      await page.getByText('Before your first plan').waitFor();
      await shot('access-sheet');
      check(await page.locator('#invite').count() === 0 && !says(await pageText(), 'Invite'), 'The first-plan sheet asks for no invite code');
      await page.locator('label.ack input').check();
      await button('I understand').click();
      await shot('access-sheet-done');
      await button('Continue to pay').click();
    }
    await page.getByText('Review your plan').waitFor();
    await shot(`review-${key}`);
    await button(`Pay ${x.today} USDC`).click();
    await until('the plan page to open', async () => page.url(), (u) => /\/plans\/basket\/\d+$/.test(u), 180);
    await page.getByText('Plan started').first().waitFor();
    await shot(`plan-started-${key}`);

    const ids = await pub.readContract({ ...read, functionName: 'planIdsOf', args: [buyer.address] });
    const id = ids[ids.length - 1];
    const plan = await planOf(id);
    const stocks = await stocksOf(plan.basket);
    check(page.url().endsWith(`/plans/basket/${id}`) && plan.status === 1 && plan.owner === buyer.address, `The app opened plan #${id} (${x.name}) and shows its page; on the contract it is active and the buyer's`);
    check(buyerBefore - (await bal(USDC, buyer.address)) === DOWN + x.fee, `The buyer paid ${usd(DOWN)} down + ${usd(x.fee)} fee = ${usd(DOWN + x.fee)}: the "${x.today}" on the button`);
    check(plan.principal === PRINCIPAL && plan.down === DOWN && plan.fee === x.fee && plan.balance === PRINCIPAL && plan.periods === 3 && plan.instalment === 25_000_000n, 'The plan records $75.00 still to pay, in three payments of $25.00');
    check(plan.due.join() === [35, 70, 98].map((d) => d * 86_400).join() && plan.grace === 0, 'Payments fall due 35, 70 and 98 days after the start');
    check(limitBefore - (await allowance(SAFE)) === PRINCIPAL + x.coupons, `The Safe funded ${usd(PRINCIPAL)} and set aside ${usd(x.coupons)} of coupons; its limit went down by ${usd(PRINCIPAL + x.coupons)}`);
    check(plan.units.length === x.stocks && plan.units.every((u) => u > 0n), `Bought ${x.stocks} stock tokens, some of each`);
    const mine = sent.slice(sentBefore);
    const open = mine[mine.length - 1];
    const receipt = await pub.getTransactionReceipt({ hash: open.hash });
    check(mine.length === 2 && same(open.to, read.address), 'The wallet was asked for two transactions: allow USDC, then open the plan');
    check(open.gasFromApp !== undefined && open.gasFromApp > receipt.gasUsed, 'The app set the gas limit for opening the plan itself, above what the transaction used',
      `limit ${open.gasFromApp?.toLocaleString('en-US')}, used ${receipt.gasUsed.toLocaleString('en-US')}`);
    return { id, key, name: x.name, units: plan.units, stocks };
  }
  type Opened = Awaited<ReturnType<typeof openInApp>>;
  /** "Send my tokens to my wallet": one transaction for every stock. Returns what was waiting and what arrived, per stock. */
  async function sendTokens(p: Opened) {
    const before = await Promise.all(p.stocks.map((s) => bal(s, buyer.address)));
    const due = await Promise.all(p.stocks.map((s) => owed(buyer.address, s)));
    const signed = sent.length;
    // The line under the button says, before the tap, how often the wallet will ask.
    const line = (await page.locator('button:has-text("Send my tokens to my wallet") + p').first().innerText()).replace(/\s+/g, ' ').trim();
    await button('Send my tokens to my wallet').first().click();
    await until('the tokens to reach the wallet', () => Promise.all(p.stocks.map((s) => owed(buyer.address, s))), (xs) => xs.every((v) => v === 0n), 300);
    const got = (await Promise.all(p.stocks.map((s) => bal(s, buyer.address)))).map((b, i) => b - before[i]);
    await until('the page to say nothing is waiting', pageText, (t) => says(t, 'Nothing is waiting'), 60);
    const asked = sent.slice(signed);
    check(asked.length === 1 && same(asked[0].to, MULTICALL3), `The wallet was asked once for all ${p.stocks.length} tokens: one transaction, sent to Multicall3`,
      asked.length === 1 ? `${(await pub.getTransactionReceipt({ hash: asked[0].hash })).gasUsed.toLocaleString('en-US')} gas` : `${asked.length} transactions`);
    check(line.startsWith(`One confirmation in your wallet for all ${p.stocks.length} tokens, through the Multicall3 helper contract (0xcA11…CA11)`) && says(line, 'or one per token if that cannot go through') && asked.length === 1,
      `Before the tap the page said how often the wallet would ask, and it asked no more often: "${line}"`);
    return { due, got };
  }

  head('3. First plan: $100 of Big-Tech Five, opened in the app');
  const p1 = await openInApp('big-tech-five', true);

  head('4. The first payment, from the plan page');
  // The line under the pay button says, before the tap, how often the wallet will ask.
  const payLine = (await page.locator('button:has-text("Pay $25.00 now") + p').innerText()).replace(/\s+/g, ' ').trim();
  const signedBeforePaying = sent.length;
  await button('Pay $25.00 now').click();
  await until('the payment to arrive', () => planOf(p1.id), (p) => p.paid === 1);
  check(sent.length - signedBeforePaying === 2 && payLine.startsWith('2 confirmations in your wallet.'),
    `Before the tap the page said how often the wallet would ask to pay, and it asked that often: "${payLine}"`, `${sent.length - signedBeforePaying} transactions: allow USDC, then pay`);
  await until('the page to show $50.00 left to pay', pageText, (t) => says(t, 'Left to pay $50.00'), 60);
  await atTop('the payment');
  await shot('after-first-payment');
  {
    const plan = await planOf(p1.id);
    check(plan.status === 1 && plan.paid === 1 && plan.balance === 50_000_000n, `Plan #${p1.id}: one payment made, $50.00 still to pay, and the page says so`);
    const owned = await Promise.all(p1.stocks.map((s) => owed(buyer.address, s)));
    check(owned.every((v, i) => v === (p1.units[i] * 50n) / 100n), 'Half of every stock token in the plan is now the buyer\'s');
  }
  {
    // The plan is still going and half of every token waits. Lower on the page is the second "Send my tokens to my
    // wallet" button, with the same line under it.
    const line = page.locator('button:has-text("Send my tokens to my wallet") + p').first();
    await line.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await shot('tokens-waiting-on-a-plan-still-going');
    const said = (await line.innerText()).replace(/\s+/g, ' ').trim();
    check(said.startsWith(`One confirmation in your wallet for all ${p1.stocks.length} tokens, through the Multicall3 helper contract (0xcA11…CA11)`),
      `Lower on the page of a plan that is still going, the line under "Send my tokens to my wallet" says the same: "${said}"`);
  }

  head('5. Second plan: $100 of Mag 7 (the tick is not asked again)');
  const p2 = await openInApp('mag-seven', false);

  head('6. Stopping the Mag 7 plan (the keep rule)');
  {
    const [buyerBefore, funderBefore] = [await bal(USDC, buyer.address), await Promise.all(p2.stocks.map((s) => owed(SAFE, s)))];
    await page.locator('button.btn-danger-outline', { hasText: 'Stop' }).first().click();
    await page.getByText('Stop this plan?').waitFor();
    await shot('stop-sheet');
    await button('Stop now').click();
    const plan = await until('the plan to stop', () => planOf(p2.id), (p) => p.status === 3);
    await until('the page to say the plan is stopped', pageText, (t) => says(t, 'Plan stopped.'), 60);
    await atTop('"Stop now"');
    await shot('stopped');
    const text = await pageText();
    const keep = p2.units.map((u) => (u * DOWN) / (PRINCIPAL + DOWN));
    check(plan.balance === PRINCIPAL && (await bal(USDC, buyer.address)) === buyerBefore, `Plan #${p2.id} is stopped with $75.00 unpaid; stopping cost the buyer nothing`);
    check(says(text, 'You kept 25% of each token'), 'The page says: "You kept 25% of each token."');
    check(says(text, 'Waiting to be sent to your wallet, across your basket plans'), 'The stopped plan says its waiting tokens are counted across the wallet\'s basket plans: the list also holds plan 1\'s');
    const funderAfter = await Promise.all(p2.stocks.map((s) => owed(SAFE, s)));
    check(p2.units.every((u, i) => funderAfter[i] - funderBefore[i] === u - keep[i]), 'The other 75% of every stock token is the funder\'s (the Safe\'s) to collect');
    const { due, got } = await sendTokens(p2);
    await shot('tokens-sent');
    // What was waiting: a quarter of every Mag 7 token, plus the half of plan 1 the buyer owns so far.
    const want = p2.stocks.map((s, i) => keep[i] + (p1.stocks.includes(s) ? (p1.units[p1.stocks.indexOf(s)] * 50n) / 100n : 0n));
    check(got.every((g, i) => g === due[i] && g === want[i]), '"Send my tokens to my wallet" delivered seven tokens to the wallet, to the last unit', `one transaction; ${formatUnits(got[got.length - 1], 8)} of the last one`);
  }

  head('7. The list of plans');
  await tab('Your plans').click();
  await page.locator('a.plan-card').first().waitFor();
  await page.reload();
  {
    const stayed = await page.locator('a.plan-card').first().waitFor({ timeout: 30_000 }).then(() => true, () => false);
    if (!stayed) await connectWallet();
    await until('the list to show both plans', pageText, (t) => says(t, 'Big-Tech Five') && says(t, 'Mag 7'), 60);
    await shot('plans');
    const text = await pageText();
    check(stayed, 'After the page is loaded again the wallet is still connected');
    check(says(text, 'you own 50%') && says(text, 'you kept 25%'), 'The list shows both plans: "you own 50%" and "you kept 25%"');
  }

  head('8. Paying the first plan off early');
  {
    await page.locator('a.plan-card', { hasText: 'Big-Tech Five' }).click();
    const payoff = button(/Pay everything/);
    await payoff.waitFor();
    const buyerBefore = await bal(USDC, buyer.address);
    await payoff.click();
    const plan = await until('the plan to be paid off', () => planOf(p1.id), (p) => p.status === 2);
    await until('the page to say "Paid in full."', pageText, (t) => says(t, 'Paid in full.'), 60);
    await atTop('"Pay everything"');
    await shot('paid-in-full');
    check(plan.balance === 0n && buyerBefore - (await bal(USDC, buyer.address)) === 50_000_000n, `Plan #${p1.id} is paid in full for $50.00 more: no interest and no charge for paying early`);
    const { due, got } = await sendTokens(p1);
    await shot('all-tokens-sent');
    check(got.every((g, i) => g === due[i] && g === p1.units[i] - (p1.units[i] * 50n) / 100n), 'The rest of the plan\'s five tokens reached the wallet');
  }

  await tab('Your plans').click();
  await until('the list of plans', pageText, (t) => says(t, 'every token is yours') && says(t, 'you kept 25%'), 60);
  await shot('plans-at-the-end');
  await closeBrowser();
  const video = await page.video()?.path();

  // ---------------------------------------------------------------- a plan nobody pays, for the keeper
  head('9. A third plan, left running for the keeper (no browser)');
  {
    const limitBefore = await allowance(SAFE);
    const { args } = await warmQuote('big-tech-five');
    // One and a half times the estimate, as the app sets it: with the bare estimate this call runs out of gas inside a pool.
    const gas = ((await pub.estimateContractGas({ ...read, functionName: 'openPlan', args, account: WARM })) * 3n) / 2n;
    await sendAs(WARM, { ...read, functionName: 'openPlan', args, gas });
    const ids = await pub.readContract({ ...read, functionName: 'planIdsOf', args: [WARM] });
    const id = ids[ids.length - 1];
    const plan = await planOf(id);
    check(plan.status === 1 && plan.paid === 0 && plan.owner === WARM && limitBefore - (await allowance(SAFE)) === PRINCIPAL + EXPECT['big-tech-five'].coupons,
      `Plan #${id}: $100 of Big-Tech Five for a second wallet that exists only on the copy, opened with a quote from the API sent straight to the contract`);
    const stopAfter = await pub.readContract({ address: book, abi: adminAbi, functionName: 'defaultAt', args: [id] });
    out(`  Nobody pays it again. Its first payment falls due on ${utc(stopAfter)}; after that anyone, the keeper included, may stop it.`);
  }

  // ---------------------------------------------------------------- the end
  head('Where everyone ended up');
  {
    const spent = BUYER_USDC - (await bal(USDC, buyer.address));
    const fees = EXPECT['big-tech-five'].fee + EXPECT['mag-seven'].fee;
    check(spent === 125_000_000n + fees, `The buyer paid ${usd(spent)} in all: $100.00 for the first plan, $25.00 down on the second, ${usd(fees)} of fees`);
    const held = await Promise.all(p2.stocks.map((s) => bal(s, buyer.address)));
    const want = p2.stocks.map((s, i) => (p2.units[i] * DOWN) / (PRINCIPAL + DOWN) + (p1.stocks.includes(s) ? p1.units[p1.stocks.indexOf(s)] : 0n));
    check(held.every((h, i) => h === want[i]), 'The buyer\'s wallet holds all of plan 1\'s tokens and a quarter of plan 2\'s');
    const safeOut = safeUsdc - (await bal(USDC, SAFE));
    check(safeOut === 3n * PRINCIPAL + 2n * EXPECT['big-tech-five'].coupons + EXPECT['mag-seven'].coupons,
      `The Safe put in ${usd(safeOut)} for the three plans; the contract may draw ${usd(await allowance(SAFE))} more`);
    out(`  Waiting in the contract for the Safe to collect: ${usd(await owed(SAFE, USDC))}, and its three quarters of the stopped plan's tokens.`);
  }

  head('What the wallet signed');
  const abi = [...basketBookClientAbi, ...erc20Abi, ...multicall3Abi] as Abi;
  out(`  ${'transaction'.padEnd(22)} ${'gas limit from the app'.padStart(22)} ${'gas used'.padStart(10)}`);
  for (const t of sent) {
    const r = await pub.getTransactionReceipt({ hash: t.hash });
    const name = `${decodeFunctionData({ abi, data: t.data }).functionName}${t.to === USDC ? ' (USDC)' : ''}`;
    out(`  ${name.padEnd(22)} ${(t.gasFromApp?.toLocaleString('en-US') ?? 'left to the wallet').padStart(22)} ${r.gasUsed.toLocaleString('en-US').padStart(10)}${r.status === 'success' ? '' : '   <- FAILED'}`);
  }
  check(sent.length === 11, `${sent.length} transactions in all, every one sent to the copy only`);
  const codes = [...new Set(sent.map((t) => builderCodeOf(t.data) ?? 'none'))];
  check(codes.length === 1 && codes[0] !== 'none', `Every one ends with the Base Builder Code the app was built with: ${codes.join(', ')}`);
  out(`  API calls from the page and the warm-up: ${[...new Set(apiCalls)].map((c) => `${c} x${apiCalls.filter((d) => d === c).length}`).join(', ')}`);
  out(`  Hosts the page loaded anything else from: ${[...otherHosts].join(', ') || 'none'}`);
  check(pageErrors.length === 0, 'No errors in the page\'s console', pageErrors.slice(0, 3).join(' | '));

  await cleanup();
  await writeFile(path.join(outDir, 'service-log.txt'), `${serviceLog.join('\n')}\n`);
  out();
  out(`Screenshots, the video (${video ? path.basename(video) : 'none'}) and the service's log are in ${outDir}`);
  out(failed === 0 ? `RESULT: all ${passed} checks passed.` : `RESULT: ${failed} of ${passed + failed} checks FAILED.`);
  exit(failed === 0 ? 0 : 1);
}

main().catch(async (e) => {
  out();
  out(e instanceof Stop ? `STOPPED: ${e.message}` : `STOPPED on an unexpected error: ${e instanceof Error ? e.stack : String(e)}`);
  out(`RESULT: the run did not finish. ${passed} checks passed and ${failed} failed before it stopped.`);
  await cleanup();
  exit(1);
});
