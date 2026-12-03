import {
  createPublicClient,
  http,
  numberToHex,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type Transport,
} from 'viem';
import {
  createBundlerClient,
  createPaymasterClient,
  toCoinbaseSmartAccount,
  UserOperationReceiptNotFoundError,
  type SmartAccount,
} from 'viem/account-abstraction';
import { createConnector } from 'wagmi';

/**
 * A smart account the app builds itself: a Coinbase smart account (v1.1, EntryPoint v0.6) whose owner is any viem
 * account. With the passkey sign-in, the owner is the buyer's Privy embedded wallet. The smoke test uses a test key.
 *
 * It looks like any EIP-5792 wallet to the rest of the app: wallet_getCapabilities says it batches and takes a
 * paymaster, wallet_sendCalls sends one user operation through /api/bundler, with gas sponsored through the
 * paymasterService URL and the dataSuffix capability (Builder Code) appended to the user operation's callData, as
 * Base's builder-code spec asks. So lib/tx.ts needs no special case.
 */

export interface SmartAccountOptions {
  owner: LocalAccount;
  chain: Chain;
  /** Bundler JSON-RPC: /api/bundler in the app. Tests pass a transport that calls the handler in-process. */
  bundler: Transport;
  /** Paymaster service (ERC-7677) for a URL the app passes in capabilities. Defaults to http(url). */
  paymaster?: (url: string) => Transport;
  /** Paymaster for single transactions (eth_sendTransaction), which carry no capabilities. Null: the account pays. */
  defaultPaymasterUrl?: () => Promise<string | null>;
  rpc?: Transport;
}

type Call = { to: Address; data?: Hex; value?: Hex };
type SendCallsParams = { calls: Call[]; capabilities?: { paymasterService?: { url?: string }; dataSuffix?: { value?: Hex } } };

export class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

export async function createSmartAccountProvider(o: SmartAccountOptions) {
  const client = createPublicClient({ chain: o.chain, transport: o.rpc ?? http() });
  const account: SmartAccount = await toCoinbaseSmartAccount({ client, owners: [o.owner], version: '1.1' });
  const chainHex = numberToHex(o.chain.id);
  const paymasterTransport = o.paymaster ?? ((url: string) => http(url));

  const bundlerFor = (paymasterUrl?: string | null, dataSuffix?: Hex) =>
    createBundlerClient({
      account,
      client,
      transport: o.bundler,
      paymaster: paymasterUrl ? createPaymasterClient({ transport: paymasterTransport(paymasterUrl) }) : undefined,
      dataSuffix,
    });

  async function sendCalls(p: SendCallsParams): Promise<Hex> {
    if (!Array.isArray(p?.calls) || p.calls.length === 0) throw new RpcError(-32602, 'No calls.');
    const bundler = bundlerFor(p.capabilities?.paymasterService?.url, p.capabilities?.dataSuffix?.value);
    return bundler.sendUserOperation({
      calls: p.calls.map((c) => ({ to: c.to, data: c.data ?? '0x', value: c.value ? BigInt(c.value) : 0n })),
    });
  }

  async function callsStatus(id: Hex) {
    try {
      const r = await bundlerFor().getUserOperationReceipt({ hash: id });
      const t = r.receipt;
      return {
        version: '2.0.0',
        id,
        chainId: chainHex,
        atomic: true,
        status: r.success ? 200 : 500,
        receipts: [{
          logs: t.logs,
          status: r.success ? '0x1' : '0x0',
          blockHash: t.blockHash,
          blockNumber: numberToHex(t.blockNumber),
          gasUsed: numberToHex(t.gasUsed),
          transactionHash: t.transactionHash,
        }],
      };
    } catch (e) {
      if (e instanceof UserOperationReceiptNotFoundError) return { version: '2.0.0', id, chainId: chainHex, atomic: true, status: 100, receipts: [] };
      throw e;
    }
  }

  async function request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    const p = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_accounts':
      case 'eth_requestAccounts':
        return [account.address];
      case 'eth_chainId':
        return chainHex;
      case 'wallet_switchEthereumChain': {
        const want = (p[0] as { chainId?: string } | undefined)?.chainId;
        if (want && Number(want) !== o.chain.id) throw new RpcError(4902, `This account only works on ${o.chain.name}.`);
        return null;
      }
      case 'wallet_getCapabilities':
        return { [chainHex]: { atomic: { status: 'supported' }, paymasterService: { supported: true }, dataSuffix: { supported: true } } };
      case 'wallet_sendCalls':
        return { id: await sendCalls(p[0] as SendCallsParams) };
      case 'wallet_getCallsStatus':
        return callsStatus(p[0] as Hex);
      case 'eth_sendTransaction': {
        // Single transactions (wagmi writeContract): one user operation, then the hash of the transaction that
        // carried it, which is what the caller waits for.
        const tx = p[0] as Call;
        const pm = (await o.defaultPaymasterUrl?.()) ?? null;
        const hash = await bundlerFor(pm).sendUserOperation({ calls: [{ to: tx.to, data: tx.data ?? '0x', value: tx.value ? BigInt(tx.value) : 0n }] });
        const r = await bundlerFor().waitForUserOperationReceipt({ hash, timeout: 180_000 });
        return r.receipt.transactionHash;
      }
      case 'personal_sign':
        return account.signMessage({ message: { raw: p[0] as Hex } });
      case 'eth_signTypedData_v4':
        return account.signTypedData(JSON.parse(p[1] as string));
      default:
        // Reads go to the chain.
        return client.request({ method, params } as never);
    }
  }

  return { address: account.address, account, request, on: () => {}, removeListener: () => {} };
}

export type SmartAccountProvider = Awaited<ReturnType<typeof createSmartAccountProvider>>;

/** Where the owner comes from: sign-in for the passkey connector. */
export interface OwnerSource {
  /** Signs the buyer in if needed and resolves with the owner. Rejects if they close the sign-in. */
  connect(): Promise<LocalAccount>;
  /** The owner when the buyer is still signed in from an earlier visit, else null. */
  restore(): Promise<LocalAccount | null>;
  disconnect(): Promise<void>;
}

export function smartAccountConnector(c: { id: string; name: string; owner: OwnerSource; chain: Chain }) {
  let provider: SmartAccountProvider | null = null;
  const origin = () => (typeof window === 'undefined' ? '' : window.location.origin);
  const build = (owner: LocalAccount) =>
    createSmartAccountProvider({
      owner,
      chain: c.chain,
      bundler: http(`${origin()}/api/bundler`),
      defaultPaymasterUrl: async () => {
        try {
          const r = (await (await fetch('/api/paymaster')).json()) as { enabled?: boolean; chainId?: number };
          return r.enabled && r.chainId === c.chain.id ? `${origin()}/api/paymaster` : null;
        } catch {
          return null;
        }
      },
    });

  return createConnector<SmartAccountProvider>((config) => ({
    id: c.id,
    name: c.name,
    type: 'smartAccount',
    async connect(params) {
      const owner = (params?.isReconnecting ? await c.owner.restore() : null) ?? (await c.owner.connect());
      provider = await build(owner);
      const accounts = [provider.address] as const;
      return { accounts: (params?.withCapabilities ? accounts.map((address) => ({ address, capabilities: {} })) : accounts) as never, chainId: c.chain.id };
    },
    async disconnect() {
      provider = null;
      await c.owner.disconnect();
    },
    async getAccounts() {
      return provider ? [provider.address] : [];
    },
    async getChainId() {
      return c.chain.id;
    },
    async getProvider() {
      if (!provider) {
        const owner = await c.owner.restore();
        if (owner) provider = await build(owner);
      }
      if (!provider) throw new Error('Sign in first.');
      return provider;
    },
    async isAuthorized() {
      if (provider) return true;
      const owner = await c.owner.restore();
      if (!owner) return false;
      provider = await build(owner);
      return true;
    },
    async switchChain({ chainId }) {
      if (chainId !== c.chain.id) throw new Error(`This account only works on ${c.chain.name}.`);
      return c.chain;
    },
    onAccountsChanged(accounts) {
      config.emitter.emit('change', { accounts: accounts as Address[] });
    },
    onChainChanged() {},
    onDisconnect() {
      provider = null;
      config.emitter.emit('disconnect');
    },
  }));
}
