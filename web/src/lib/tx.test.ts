import { Attribution } from 'ox/erc8021';
import { concat, encodeErrorResult, encodeFunctionData, getContractError, numberToHex, pad, parseAbi, RawContractError, type Address, type Hex } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createConfig, createConnector, http, type Config } from 'wagmi';
import { connect } from 'wagmi/actions';
import { network } from '../config';
import { sendTokensCalls } from './baskets';
import { DATA_SUFFIX, builderSuffix, contractError, isAboveBand, isPoolBusy, isRejection, TxReverted, txSuffix, useSend, type TxCall } from './tx';

/**
 * A wallet that records what it is asked, behind the real wagmi and viem send path. Only the React hooks are replaced,
 * so useSend() runs as a plain function.
 */
const ME = '0x00000000000000000000000000000000000000aa';
const ETHEREUM = 1;
const wallet = vi.hoisted(() => {
  vi.stubEnv('VITE_BUILDER_CODE', 'bc_test1234'); // ./tx reads it when it loads
  return {
    chain: 1,
    /** What the wallet does when asked to switch network. */
    onSwitch: 'switches' as 'switches' | 'refuses' | 'says yes but stays',
    /** What the wallet says it can do on the app network. Undefined: an ordinary wallet. */
    caps: undefined as object | undefined,
    asked: [] as { method: string; params?: unknown }[],
    /** How a mined transaction ended, and what the node says when the same call is repeated against its block. */
    receipt: 'success' as 'success' | 'reverted',
    replay: undefined as Error | undefined,
    /** What the node says when asked how much gas a call needs. Undefined: a number. */
    estimate: undefined as Error | undefined,
    config: undefined as unknown,
  };
});

vi.mock('@tanstack/react-query', async (original) => ({ ...(await original<object>()), useQuery: () => ({ data: undefined }) }));
vi.mock('wagmi', async (original) => ({
  ...(await original<object>()),
  useAccount: () => ({ address: ME }),
  useBalance: () => ({ data: { value: 1n } }),
  useCapabilities: () => ({ data: wallet.caps ? { [network.chain.id]: wallet.caps } : undefined }),
  useConfig: () => wallet.config,
  usePublicClient: () => ({
    waitForTransactionReceipt: async () => ({ status: wallet.receipt, blockNumber: 7n }),
    simulateContract: async () => { if (wallet.replay) throw wallet.replay; },
    estimateContractGas: async () => { if (wallet.estimate) throw wallet.estimate; return 100_000n; },
  }),
}));

const provider = {
  async request({ method, params }: { method: string; params?: unknown }) {
    wallet.asked.push({ method, params });
    if (method === 'eth_chainId') return numberToHex(wallet.chain);
    if (method === 'eth_sendTransaction') return `0x${'11'.repeat(32)}`;
    if (method === 'wallet_sendCalls') return { id: '0x01' };
    if (method === 'wallet_getCallsStatus') return { version: '2.0.0', id: '0x01', chainId: numberToHex(wallet.chain), status: 200, atomic: true, receipts: [] };
    throw new Error(`the fake wallet does not answer ${method}`);
  },
};

const fakeWallet = createConnector((config) => ({
  id: 'fake',
  name: 'Fake wallet',
  type: 'fake',
  connect: async () => ({ accounts: [ME], chainId: wallet.chain }) as never,
  disconnect: async () => {},
  getAccounts: async () => [ME],
  getChainId: async () => wallet.chain,
  getProvider: async () => provider,
  isAuthorized: async () => true,
  async switchChain({ chainId }) {
    if (wallet.onSwitch === 'refuses') throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
    if (wallet.onSwitch === 'switches') wallet.chain = chainId;
    config.emitter.emit('change', { chainId });
    return config.chains.find((c) => c.id === chainId)!;
  },
  onAccountsChanged() {},
  onChainChanged() {},
  onDisconnect() {},
}));

const APPROVE: TxCall = {
  label: 'allow USDC',
  address: network.usdc,
  abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 'spender', type: 'address' }, { name: 'amount', type: 'uint256' }], outputs: [{ type: 'bool' }] }],
  functionName: 'approve',
  args: [ME, 1n],
};
const asked = (method: string) => wallet.asked.filter((a) => a.method === method);
/** A wallet that batches and appends the Builder Code itself, like the app's own account (smartAccount.ts). */
const TAKES_CODE = { atomic: { status: 'supported' }, dataSuffix: { supported: true } };
const MARKER = '80218021802180218021802180218021'; // every ERC-8021 suffix ends with it

async function connectOn(chain: number, onSwitch: typeof wallet.onSwitch, caps?: object) {
  Object.assign(wallet, { chain, onSwitch, caps, asked: [], receipt: 'success', replay: undefined, estimate: undefined });
  const config = createConfig({ chains: [network.chain], connectors: [fakeWallet], transports: { [network.chain.id]: http() } }) as unknown as Config;
  wallet.config = config;
  await connect(config, { connector: config.connectors[0] });
}

describe('useSend and the wallet network', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks a wallet on another network to switch, then sends on the app network', async () => {
    await connectOn(ETHEREUM, 'switches');
    const steps: string[] = [];
    await useSend().send([APPROVE], (t) => steps.push(t));
    expect(steps[0]).toBe(`Switch your wallet to ${network.chain.name}.`);
    expect(wallet.chain).toBe(network.chain.id);
    expect(asked('eth_sendTransaction')).toHaveLength(1);
  });

  it('sends nothing when the wallet refuses to switch', async () => {
    await connectOn(ETHEREUM, 'refuses');
    const error = await useSend().send([APPROVE], () => {}).catch((e: unknown) => e);
    expect(isRejection(error)).toBe(true);
    expect(asked('eth_sendTransaction')).toHaveLength(0);
  });

  it('sends nothing when the wallet says it switched but stayed on the other network', async () => {
    await connectOn(ETHEREUM, 'says yes but stays');
    await expect(useSend().send([APPROVE], () => {})).rejects.toThrow(/does not match the target chain/);
    expect(asked('eth_sendTransaction')).toHaveLength(0);
  });

  it('does not ask a wallet on the app network to switch', async () => {
    await connectOn(network.chain.id, 'refuses');
    await useSend().send([APPROVE], () => {});
    expect(asked('eth_sendTransaction')).toHaveLength(1);
  });

  it('asks for the switch before a batched send too, and names the app network on it', async () => {
    await connectOn(ETHEREUM, 'switches', TAKES_CODE);
    await useSend().send([APPROVE], () => {});
    expect(asked('wallet_sendCalls')).toHaveLength(1);
    expect((asked('wallet_sendCalls')[0].params as [{ chainId: string }])[0].chainId).toBe(numberToHex(network.chain.id));
  });
});

describe('useSend and the Builder Code', () => {
  beforeEach(() => vi.clearAllMocks());

  it('has a Builder Code in these tests', () => {
    expect(DATA_SUFFIX).toMatch(new RegExp(`${MARKER}$`));
  });

  // A MetaMask smart account says only `atomic`, and drops a dataSuffix it is handed. A plain transaction always
  // carries the code, so such a wallet gets one transaction per call.
  it.each(['supported', 'ready'])('sends one by one, each with the code, to a wallet that batches (%s) but does not take the code', async (status) => {
    await connectOn(network.chain.id, 'switches', { atomic: { status } });
    const tx = useSend();
    expect(tx.batches).toBe(false);
    await tx.send([APPROVE, APPROVE], () => {});
    expect(asked('wallet_sendCalls')).toHaveLength(0);
    const sent = asked('eth_sendTransaction').map((a) => (a.params as [{ data: string }])[0].data);
    expect(sent).toHaveLength(2);
    for (const data of sent) expect(data.endsWith(MARKER)).toBe(true);
  });

  it('batches for a wallet that takes the code, and requires it', async () => {
    await connectOn(network.chain.id, 'switches', TAKES_CODE);
    const tx = useSend();
    expect(tx.batches).toBe(true);
    await tx.send([APPROVE, APPROVE], () => {});
    expect(asked('eth_sendTransaction')).toHaveLength(0);
    const [{ capabilities }] = asked('wallet_sendCalls')[0].params as [{ capabilities: { dataSuffix: object } }];
    expect(capabilities.dataSuffix).toEqual({ value: DATA_SUFFIX }); // not optional: a wallet that cannot append it must refuse
  });

  // MetaMask can send a single transaction through its own contract ("Added protection"), as it did with
  // 0xc345da2c…9480c884 on Base: the call is packed as target + value + calldata into the last argument of
  // redeemDelegations, and the encoding pads it with zeros. Base reads the code only at the very end of the input.
  it('keeps the code last when MetaMask wraps a single transaction', async () => {
    await connectOn(network.chain.id, 'switches');
    await useSend().send([APPROVE], () => {});
    const [{ to, data }] = asked('eth_sendTransaction')[0].params as [{ to: Hex; data: Hex }];
    expect(data.endsWith(MARKER)).toBe(true);
    expect(wrappedByMetaMask(to, data).endsWith(MARKER)).toBe(true);
  });

  // "Send my tokens to my wallet" is one call to Multicall3 that holds a list of calls, each with bytes of its own
  // (lib/baskets.ts). It ends with the code like every other transaction, wrapped by MetaMask or not.
  it('keeps the code last on the one transaction that sends several tokens', async () => {
    await connectOn(network.chain.id, 'switches');
    const multicall3 = network.chain.contracts!.multicall3!.address;
    const tokens = ['AAPL', 'MSFT', 'GOOGL'].map((ticker, i) => ({ stock: `0x${'0'.repeat(39)}${i + 1}` as Address, ticker }));
    const calls = await sendTokensCalls({ book: '0x00000000000000000000000000000000000000b0', account: ME, tokens, batches: false, multicall3, passes: async () => true });
    await useSend().send(calls, () => {});
    const sent = asked('eth_sendTransaction');
    expect(sent).toHaveLength(1);
    const [{ to, data }] = sent[0].params as [{ to: Hex; data: Hex }];
    expect(to.toLowerCase()).toBe(multicall3.toLowerCase());
    expect(Attribution.fromData(data)?.codes).toEqual(['bc_test1234']);
    expect(Attribution.fromData(wrappedByMetaMask(to, data))?.codes).toEqual(['bc_test1234']);
  });
});

describe('a transaction that fails on the network', () => {
  // What viem throws for a revert whose error the ABI in use does not list (PoolBusy comes from the market contract).
  const busy = Object.assign(new Error('The contract function "openPlan" reverted.'), {
    cause: Object.assign(new Error('reverted with the following signature:\n0x7d250782'), { data: `0x7d250782${'00'.repeat(32)}` }),
  });

  it('says the market was busy when the same call against that block is refused for it', async () => {
    await connectOn(network.chain.id, 'switches');
    Object.assign(wallet, { receipt: 'reverted', replay: busy });
    const error = await useSend().send([APPROVE], () => {}).catch((e: unknown) => e);
    expect(isPoolBusy(error)).toBe(true);
    expect(error).toBeInstanceOf(TxReverted);
  });

  it('is a confirmed failure, safe to send again, when the repeated call gives no reason', async () => {
    await connectOn(network.chain.id, 'switches');
    wallet.receipt = 'reverted';
    const error = await useSend().send([APPROVE], () => {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TxReverted);
    expect(isPoolBusy(error)).toBe(false);
  });

  it('reads a busy market from the error name or its selector, at any depth', () => {
    expect(isPoolBusy(busy)).toBe(true);
    expect(isPoolBusy(new Error('PoolBusy(0xabc)'))).toBe(true);
    expect(isPoolBusy(new Error('User rejected the request.'))).toBe(false);
    expect(isPoolBusy(undefined)).toBe(false);
  });

  it('does not ask the wallet when the node already says the buy is outside the price band', async () => {
    await connectOn(network.chain.id, 'switches');
    wallet.estimate = Object.assign(new Error('The contract function "approve" reverted.'), { cause: new Error('reverted with the following reason:\nToo little received') });
    const error = await useSend().send([{ ...APPROVE, headroom: true }], () => {}).catch((e: unknown) => e);
    expect(isAboveBand(error)).toBe(true);
    expect(asked('eth_sendTransaction')).toHaveLength(0);
    // A failure the app cannot name leaves the gas limit to the wallet, as before.
    await connectOn(network.chain.id, 'switches');
    wallet.estimate = new Error('the node is slow');
    await useSend().send([{ ...APPROVE, headroom: true }], () => {});
    expect(asked('eth_sendTransaction')).toHaveLength(1);
  });

  it('reads a buy outside the price band from the router\'s words, their raw bytes or the adapter\'s error, at any depth', () => {
    // What viem throws when the pool's router refuses: a plain reason, which no ABI lists.
    const short = Object.assign(new Error('The contract function "openPlan" reverted.'), { cause: new Error('reverted with the following reason:\nToo little received') });
    expect(isAboveBand(short)).toBe(true);
    expect(isAboveBand(new TxReverted(short))).toBe(true);
    // Error(string) as a wallet that does not decode it hands it over.
    expect(isAboveBand(Object.assign(new Error('execution reverted'), { data: `0x08c379a0${'00'.repeat(31)}20${'00'.repeat(31)}13546f6f206c6974746c65207265636569766564${'00'.repeat(13)}` }))).toBe(true);
    // The error viem itself builds from the router's revert data when it estimates gas for openPlan.
    const reverted = getContractError(new RawContractError({ data: encodeErrorResult({ abi: [{ type: 'error', name: 'Error', inputs: [{ type: 'string' }] }], args: ['Too little received'] }) }), {
      abi: APPROVE.abi, address: APPROVE.address, functionName: 'approve', args: APPROVE.args,
    });
    expect(isAboveBand(reverted)).toBe(true);
    expect(isPoolBusy(reverted)).toBe(false);
    expect(isAboveBand(new Error('ShortReceived(1, 2)'))).toBe(true);
    expect(isAboveBand(Object.assign(new Error('reverted with the following signature:\n0xcf426283'), { data: '0xcf426283' }))).toBe(true);
    expect(isAboveBand(busy)).toBe(false);
    expect(isAboveBand(new Error('User rejected the request.'))).toBe(false);
    expect(isAboveBand(undefined)).toBe(false);
  });
});

describe('txSuffix', () => {
  const TO = '0x0BC879689575e4Ec61F5236765Bbe2B332F7d53E';
  const CALL = `0x095ea7b3${'11'.repeat(64)}` as Hex; // a selector and two 32-byte arguments

  it.each(['bc_a', 'bc_q2ncnjca', 'bc_0123456789abcdefghij'])('keeps %s last in a transaction MetaMask wraps', (code) => {
    const data = concat([CALL, txSuffix(builderSuffix(code))!]);
    expect(Attribution.fromData(data)?.codes).toEqual([code]);
    expect(Attribution.fromData(wrappedByMetaMask(TO, data))?.codes).toEqual([code]);
  });

  it('is nothing without a Builder Code', () => {
    expect(txSuffix(undefined)).toBeUndefined();
    expect(builderSuffix('')).toBeUndefined();
    expect(builderSuffix('not a code')).toBeUndefined();
  });
});

describe('contractError', () => {
  const abi = parseAbi(['error PayTooHigh()', 'error NotInDefault(uint256 planId, uint256 defaultAt)']);
  const raw = encodeErrorResult({ abi, errorName: 'NotInDefault', args: [1n, 2n] });

  it("names a contract's refusal from the decoded error, the message or the raw selector, at any depth", () => {
    expect(contractError({ data: { errorName: 'PayTooHigh' } }, abi)).toBe('PayTooHigh');
    expect(contractError(new Error('The contract function "openPlan" reverted.\n\nError: PayTooHigh()'), abi)).toBe('PayTooHigh');
    expect(contractError(Object.assign(new Error('execution reverted'), { cause: { data: raw } }), abi)).toBe('NotInDefault');
    const replayed = Object.assign(new Error('reverted'), { cause: new Error(`reverted with the following signature:\n${raw.slice(0, 10)}`) });
    expect(contractError(new TxReverted(replayed), abi)).toBe('NotInDefault');
  });

  it('is null for a refusal the ABI does not list, a rejection, or nothing', () => {
    expect(contractError(new Error('PoolBusy(0xabc)'), abi)).toBeNull();
    expect(contractError(new Error('User rejected the request.'), abi)).toBeNull();
    expect(contractError(undefined, abi)).toBeNull();
  });
});

// The module reads VITE_BUILDER_CODE when it loads, so the setting is taken away and the module loaded again.
describe('without a Builder Code', () => {
  it('sends exactly the call, with nothing appended, one by one and batched', async () => {
    vi.resetModules();
    vi.stubEnv('VITE_BUILDER_CODE', '');
    const fresh = await import('./tx');
    vi.stubEnv('VITE_BUILDER_CODE', 'bc_test1234');
    expect(fresh.DATA_SUFFIX).toBeUndefined();
    expect(fresh.TX_SUFFIX).toBeUndefined();

    await connectOn(network.chain.id, 'switches');
    await fresh.useSend().send([APPROVE], () => {});
    const [{ data }] = asked('eth_sendTransaction')[0].params as [{ data: Hex }];
    expect(data).toBe(encodeFunctionData({ abi: APPROVE.abi, functionName: 'approve', args: [ME, 1n] }));

    // With no code to append, a wallet that batches is used as it is, and is handed no dataSuffix.
    await connectOn(network.chain.id, 'switches', { atomic: { status: 'supported' } });
    const tx = fresh.useSend();
    expect(tx.batches).toBe(true);
    await tx.send([APPROVE, APPROVE], () => {});
    const [{ capabilities }] = asked('wallet_sendCalls')[0].params as [{ capabilities?: Record<string, unknown> }];
    expect(capabilities?.dataSuffix).toBeUndefined();
  });
});

const wrappedByMetaMask = (to: Hex, data: Hex) =>
  encodeFunctionData({
    abi: parseAbi(['function redeemDelegations(bytes[] permissionContexts, bytes32[] modes, bytes[] executionCallDatas)']),
    args: [['0x1234'], [pad('0x00')], [concat([to, pad('0x00'), data])]],
  });

