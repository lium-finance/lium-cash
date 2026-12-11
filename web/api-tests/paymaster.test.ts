import { readFileSync } from 'node:fs';
import { encodeFunctionData, parseAbi, toFunctionSelector, type Abi, type AbiFunction, type Address, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../api/paymaster.js';
import { BASKETBOOK_SPONSORED, checkCallData, paymasterConfig, PLANBOOK_SPONSORED, USDC } from '../api/_lib/paymaster.js';
import { planBookClientAbi } from '../src/lib/abi.js';

const PLANBOOK = '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6' as Address;
const ALLOWED = { planBook: PLANBOOK, usdc: USDC[84532] };
const account = parseAbi([
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
  'function execute(address target, uint256 value, bytes data)',
]);
const erc20 = parseAbi(['function approve(address spender, uint256 amount)', 'function transfer(address to, uint256 amount)']);
const batch = (calls: { target: Address; value?: bigint; data: Hex }[]) =>
  encodeFunctionData({ abi: account, functionName: 'executeBatch', args: [calls.map((c) => ({ value: 0n, ...c }))] });
const approve = (spender: Address) => encodeFunctionData({ abi: erc20, functionName: 'approve', args: [spender, 250_000_000n] });
const pay = encodeFunctionData({ abi: planBookClientAbi, functionName: 'pay', args: [1n] });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('what the paymaster sponsors', () => {
  const BASKETBOOK = '0x2e234DAe75C793f67A35089C9d99245E1C58470b' as Address;

  it('lists exactly the BasketBook (version 2) functions a buyer sends, as the compiled contract names them', () => {
    // Run `forge build` at the repo root first.
    const compiled: Abi = JSON.parse(readFileSync(new URL('../../out/BasketBook.sol/BasketBook.json', import.meta.url), 'utf8')).abi;
    const sent = compiled.filter((i): i is AbiFunction => i.type === 'function' && ['openPlan', 'pay', 'payoff', 'stop', 'claim'].includes(i.name));
    expect(sent.map((i) => i.name).sort()).toEqual(['claim', 'openPlan', 'pay', 'payoff', 'stop']);
    expect(new Set(BASKETBOOK_SPONSORED)).toEqual(new Set(sent.map((i) => toFunctionSelector(i))));
    for (const i of sent) {
      const data = `${toFunctionSelector(i)}${'00'.repeat(32)}` as Hex;
      expect(checkCallData(batch([{ target: BASKETBOOK, data }]), { ...ALLOWED, basketBook: BASKETBOOK })).toBeNull();
    }
    // What version 1 took is refused: settle (now stop), and openPlan with the old Quote.
    for (const sig of ['settle(uint256)', 'openPlan((address,uint32,uint128,uint16,uint32,uint16,uint16,uint32,uint32,uint64,uint256),bytes,uint256)']) {
      const data = `${toFunctionSelector(`function ${sig}`)}${'00'.repeat(32)}` as Hex;
      expect(checkCallData(batch([{ target: BASKETBOOK, data }]), { ...ALLOWED, basketBook: BASKETBOOK })).toBe('BasketBook function not sponsored');
    }
  });

  it('sponsors BasketBook calls and approvals only when a BasketBook is set', () => {
    const calls = batch([{ target: USDC[84532], data: approve(BASKETBOOK) }, { target: BASKETBOOK, data: pay }]);
    expect(checkCallData(calls, { ...ALLOWED, basketBook: BASKETBOOK })).toBeNull();
    expect(checkCallData(calls, ALLOWED)).toBe('USDC approval must be for PlanBook');
    expect(checkCallData(batch([{ target: BASKETBOOK, data: pay }]), ALLOWED)).toBe('call target not sponsored');
    const seven = batch(Array.from({ length: 7 }, () => ({ target: BASKETBOOK, data: pay })));
    expect(checkCallData(seven, { ...ALLOWED, basketBook: BASKETBOOK })).toBeNull(); // collecting a basket's stocks is one call per stock
    const env = { CDP_PAYMASTER_URL: 'https://x.example/k', QUOTE_CHAIN_ID: '84532', PLANBOOK_ADDRESS: PLANBOOK };
    expect(paymasterConfig({ ...env, OWN_BASKET_BOOK_ADDRESS: BASKETBOOK })?.allowed.basketBook).toBe(BASKETBOOK);
    expect(paymasterConfig({ ...env, OWN_BASKET_BOOK_ADDRESS: '0x12' })?.allowed.basketBook).toBeUndefined();
    // The old variable names the version-1 contract, whose calls are not sponsored any more.
    expect(paymasterConfig({ ...env, BASKET_BOOK_ADDRESS: BASKETBOOK })?.allowed.basketBook).toBeUndefined();
  });

  it('lists exactly the PlanBook functions a buyer sends, as the app encodes them', () => {
    const app = planBookClientAbi
      .filter((i) => i.type === 'function' && ['openPlan', 'pay', 'payoff', 'settle', 'claim'].includes(i.name))
      .map((i) => toFunctionSelector(i as never));
    expect(new Set(PLANBOOK_SPONSORED)).toEqual(new Set(app));
  });

  it('sponsors approve-then-pay in one batch, and a single execute', () => {
    expect(checkCallData(batch([{ target: USDC[84532], data: approve(PLANBOOK) }, { target: PLANBOOK, data: pay }]), ALLOWED)).toBeNull();
    expect(checkCallData(encodeFunctionData({ abi: account, functionName: 'execute', args: [PLANBOOK, 0n, pay] }), ALLOWED)).toBeNull();
  });

  it('still reads the batch with a Builder Code suffix on the end', () => {
    const suffix = '626173656170700780218021802180218021802180218021';
    expect(checkCallData(`${batch([{ target: PLANBOOK, data: pay }])}${suffix}` as Hex, ALLOWED)).toBeNull();
  });

  it('refuses anything else', () => {
    const someone = '0x1111111111111111111111111111111111111111' as Address;
    expect(checkCallData(batch([{ target: someone, data: pay }]), ALLOWED)).toBe('call target not sponsored');
    expect(checkCallData(batch([{ target: USDC[84532], data: approve(someone) }]), ALLOWED)).toBe('USDC approval must be for PlanBook');
    expect(checkCallData(batch([{ target: USDC[84532], data: encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [someone, 1n] }) }]), ALLOWED)).toBe('only USDC.approve is sponsored');
    expect(checkCallData(batch([{ target: PLANBOOK, data: '0xdeadbeef' }]), ALLOWED)).toBe('PlanBook function not sponsored');
    expect(checkCallData(batch([{ target: PLANBOOK, value: 1n, data: pay }]), ALLOWED)).toBe('calls must not send ETH');
    expect(checkCallData(batch([]), ALLOWED)).toBe('unexpected number of calls');
    expect(checkCallData(pay, ALLOWED)).toBe('not a smart wallet execute call');
    expect(checkCallData(undefined, ALLOWED)).toBe('callData is missing');
  });
});

describe('/api/paymaster handler', () => {
  const env = () => {
    vi.stubEnv('CDP_PAYMASTER_URL', 'https://api.developer.coinbase.com/rpc/v1/base-sepolia/test-key');
    vi.stubEnv('QUOTE_CHAIN_ID', '84532');
    vi.stubEnv('PLANBOOK_ADDRESS', PLANBOOK);
  };
  const rpc = (method: string, callData: Hex, chainId = '0x14a34') =>
    new Request('https://lium.cash/api/paymaster', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: [{ callData }, '0x0000000071727De22E5E9d8BAf0edAc6f37da032', chainId, {}] }),
    });

  it('says sponsorship is off, and refuses to forward, without CDP_PAYMASTER_URL', async () => {
    vi.stubEnv('CDP_PAYMASTER_URL', '');
    expect(await (await handler.fetch(new Request('https://lium.cash/api/paymaster'))).json()).toEqual({ enabled: false, chainId: null });
    expect((await handler.fetch(rpc('pm_getPaymasterStubData', batch([{ target: PLANBOOK, data: pay }])))).status).toBe(503);
  });

  it('forwards an allowed request unchanged and returns CDP’s answer', async () => {
    env();
    const upstream = vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { sponsor: { name: 'CDP' } } })));
    vi.stubGlobal('fetch', upstream);
    expect(await (await handler.fetch(new Request('https://lium.cash/api/paymaster'))).json()).toEqual({ enabled: true, chainId: 84532 });
    const req = rpc('pm_getPaymasterData', batch([{ target: PLANBOOK, data: pay }]));
    const sent = await req.clone().text();
    const res = await handler.fetch(req);
    expect((await res.json()).result.sponsor.name).toBe('CDP');
    expect(upstream).toHaveBeenCalledWith('https://api.developer.coinbase.com/rpc/v1/base-sepolia/test-key', expect.objectContaining({ body: sent }));
  });

  it('refuses other methods, other chains and other calls without calling CDP', async () => {
    env();
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const ok = batch([{ target: PLANBOOK, data: pay }]);
    expect((await (await handler.fetch(rpc('eth_sendUserOperation', ok))).json()).error.code).toBe(-32601);
    expect((await (await handler.fetch(rpc('pm_getPaymasterData', ok, '0x2105'))).json()).error.message).toBe('Wrong chain.');
    const bad = batch([{ target: '0x1111111111111111111111111111111111111111', data: pay }]);
    expect((await (await handler.fetch(rpc('pm_getPaymasterData', bad))).json()).error.message).toMatch(/^Not sponsored/);
    expect(upstream).not.toHaveBeenCalled();
  });
});
