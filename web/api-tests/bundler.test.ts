import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../api/bundler.js';
import { checkBundlerRequest, ENTRY_POINT_V06 } from '../api/_lib/bundler.js';
import { USDC } from '../api/_lib/paymaster.js';
import { planBookClientAbi } from '../src/lib/abi.js';
import { Attribution } from 'ox/erc8021';

const PLANBOOK = '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6' as Address;
const ALLOWED = { planBook: PLANBOOK, usdc: USDC[84532] };
const account = parseAbi(['function executeBatch((address target, uint256 value, bytes data)[] calls)']);
const erc20 = parseAbi(['function approve(address spender, uint256 amount)', 'function transfer(address to, uint256 amount)']);
const batch = (calls: { target: Address; data: Hex }[]) =>
  encodeFunctionData({ abi: account, functionName: 'executeBatch', args: [calls.map((c) => ({ value: 0n, ...c }))] });
const pay = encodeFunctionData({ abi: planBookClientAbi, functionName: 'pay', args: [1n] });
const approve = encodeFunctionData({ abi: erc20, functionName: 'approve', args: [PLANBOOK, 1_000_000n] });
const transfer = encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [PLANBOOK, 1_000_000n] });
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const suffix = Attribution.toDataSuffix({ codes: ['bc_q2ncnjca'] });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('what the bundler proxy accepts', () => {
  const good = batch([{ target: USDC[84532], data: approve }, { target: PLANBOOK, data: pay }]);

  it('sends and estimates lium.cash calls on the v0.6 EntryPoint, Builder Code suffix included', () => {
    for (const m of ['eth_sendUserOperation', 'eth_estimateUserOperationGas']) {
      expect(checkBundlerRequest(m, [{ callData: good }, ENTRY_POINT_V06], ALLOWED)).toBeNull();
      expect(checkBundlerRequest(m, [{ callData: `${good}${suffix.slice(2)}` }, ENTRY_POINT_V06.toLowerCase()], ALLOWED)).toBeNull();
    }
  });

  it('refuses other calls, other EntryPoints and other methods', () => {
    const bad = batch([{ target: USDC[84532], data: transfer }]);
    expect(checkBundlerRequest('eth_sendUserOperation', [{ callData: bad }, ENTRY_POINT_V06], ALLOWED)).toBe('only USDC.approve is sponsored');
    expect(checkBundlerRequest('eth_sendUserOperation', [{ callData: good }, '0x0000000071727De22E5E9d8BAf0edAc6f37da032'], ALLOWED)).toBe('unsupported EntryPoint');
    expect(checkBundlerRequest('eth_sendRawTransaction', ['0x'], ALLOWED)).toBe('method not supported');
    expect(checkBundlerRequest('debug_bundler_dumpMempool', [], ALLOWED)).toBe('method not supported');
  });

  it('passes the read methods viem needs, with a real hash only', () => {
    expect(checkBundlerRequest('eth_getUserOperationReceipt', [HASH], ALLOWED)).toBeNull();
    expect(checkBundlerRequest('eth_getUserOperationByHash', [HASH], ALLOWED)).toBeNull();
    expect(checkBundlerRequest('eth_getUserOperationReceipt', ['0x1234'], ALLOWED)).toBe('invalid user operation hash');
    expect(checkBundlerRequest('eth_supportedEntryPoints', [], ALLOWED)).toBeNull();
  });
});

describe('/api/bundler', () => {
  const post = (body: unknown) => handler.fetch(new Request('http://x/api/bundler', { method: 'POST', body: JSON.stringify(body) }));
  const env = () => {
    vi.stubEnv('CDP_PAYMASTER_URL', 'https://cdp.example/rpc/secret-key');
    vi.stubEnv('QUOTE_CHAIN_ID', '84532');
    vi.stubEnv('PLANBOOK_ADDRESS', PLANBOOK);
  };

  it('is off without the CDP URL', async () => {
    vi.stubEnv('CDP_PAYMASTER_URL', '');
    const r = await post({ jsonrpc: '2.0', id: 1, method: 'eth_supportedEntryPoints', params: [] });
    expect(r.status).toBe(503);
  });

  it('forwards an accepted request to CDP and refuses the rest without calling it', async () => {
    env();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: HASH })));
    vi.stubGlobal('fetch', fetchMock);
    const ok = await (await post({ jsonrpc: '2.0', id: 1, method: 'eth_sendUserOperation', params: [{ callData: batch([{ target: PLANBOOK, data: pay }]) }, ENTRY_POINT_V06] })).json();
    expect(ok.result).toBe(HASH);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('https://cdp.example/rpc/secret-key');

    const no = await (await post({ jsonrpc: '2.0', id: 2, method: 'eth_sendUserOperation', params: [{ callData: batch([{ target: USDC[84532], data: transfer }]) }, ENTRY_POINT_V06] })).json();
    expect(no.error.message).toMatch(/Not accepted/);
    expect(JSON.stringify(no)).not.toContain('secret-key');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers eth_chainId itself', async () => {
    env();
    const r = await (await post({ jsonrpc: '2.0', id: 3, method: 'eth_chainId', params: [] })).json();
    expect(r.result).toBe('0x14a34');
  });
});
