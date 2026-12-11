import { useQuery } from '@tanstack/react-query';
import { Attribution } from 'ox/erc8021';
import type { Abi, Address, Hex } from 'viem';
import { useAccount, useBalance, useCapabilities, useConfig, usePublicClient, type Config } from 'wagmi';
import { getAccount, sendCalls, switchChain, waitForCallsStatus, writeContract } from 'wagmi/actions';
import { network } from '../config';

/**
 * Every transaction the app sends goes through this module (D7, DT5):
 * - Builder Code: the ERC-8021 suffix from VITE_BUILDER_CODE goes on every call (Base docs: wagmi does not apply a
 *   config-level dataSuffix to connected wallets, so it is passed per call). Unset: no suffix.
 *   A transaction the app builds itself gets TX_SUFFIX, which keeps the code last when MetaMask re-routes it.
 * - Smart wallets that batch: one confirmation for approve + action, with gas sponsored through /api/paymaster when
 *   the server has CDP_PAYMASTER_URL. If sponsorship fails, the buyer is asked to pay the fee instead.
 *   With a Builder Code, only wallets that say they append it (the dataSuffix capability) batch: a MetaMask smart
 *   account batches but drops the code, so it counts as an other wallet.
 * - Other wallets: one transaction per call, the buyer pays the network fee.
 * - Network: a wallet on another network is asked to switch first, and every send names the app's chain, so the
 *   wallet refuses rather than send the call anywhere else.
 */
const CODE = ((import.meta.env.VITE_BUILDER_CODE as string | undefined) ?? '').trim();

export function builderSuffix(code: string): Hex | undefined {
  return /^bc_[0-9a-z]+$/i.test(code) ? Attribution.toDataSuffix({ codes: [code] }) : undefined;
}
export const DATA_SUFFIX = builderSuffix(CODE);

/**
 * The suffix for a transaction the app builds itself. MetaMask can send such a transaction through its own contract
 * ("Added protection", seen on Base in 0xc345da2c…9480c884): it packs target (20 bytes) + value (32) + calldata into
 * the last argument of that call, which the encoding zero-pads to a multiple of 32 bytes. Base reads the code only at
 * the very end of the input, so the padding hides it. Zero bytes in front of the suffix (after a 4-byte selector and
 * 32-byte arguments) make the packed length a multiple of 32: nothing follows the code, re-routed or not.
 */
export function txSuffix(suffix: Hex | undefined): Hex | undefined {
  if (!suffix) return undefined;
  const zeros = (32 - ((20 + 32 + 4 + (suffix.length - 2) / 2) % 32)) % 32;
  return `0x${'00'.repeat(zeros)}${suffix.slice(2)}`;
}
export const TX_SUFFIX = txSuffix(DATA_SUFFIX);

export interface TxCall {
  label: string; // "allow USDC", "start plan"
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
}

/**
 * The network confirmed the transaction and it failed: nothing it asked for happened, so sending it again is safe.
 * Any other failure after a send (a timeout, a dropped connection) may still land. `cause` is the reason, when the
 * node gave one.
 */
export class TxReverted extends Error {
  constructor(public cause?: unknown) {
    super('The transaction did not go through.');
  }
}

/** Sponsored gas was refused or failed: ask the buyer to pay the fee themselves. */
export class SponsorUnavailable extends Error {}

export function isRejection(e: unknown): boolean {
  const err = e as { code?: number; name?: string; message?: string; cause?: unknown } | undefined;
  if (err?.code === 4001 || err?.name === 'UserRejectedRequestError') return true;
  return /reject|denied|cancel/i.test(String(err?.message ?? e)) || (err?.cause !== undefined && err.cause !== e && isRejection(err.cause));
}

/**
 * The market refused the buy because the stock's pool already traded in the same second (AeroMarket.PoolBusy,
 * selector 0x7d250782). It happens to about 1 buy in 20 per stock and clears a second later, so the buyer is told
 * to try again. Read from the error as viem reports it: by name, or by selector when the ABI in use does not list it.
 */
export function isPoolBusy(e: unknown): boolean {
  const err = e as { message?: string; data?: unknown; cause?: unknown } | undefined;
  if (/PoolBusy|0x7d250782/.test(`${err?.message ?? e} ${typeof err?.data === 'string' ? err.data : ''}`)) return true;
  return err?.cause !== undefined && err.cause !== e && isPoolBusy(err.cause);
}

/** Asks a wallet that sits on another network to switch to the app's. Callers also name the chain on the send itself. */
export async function switchToAppChain(config: Config, onAsk: () => void = () => {}): Promise<void> {
  const walletChain = getAccount(config).chainId;
  if (walletChain === undefined || walletChain === network.chain.id) return;
  onAsk();
  await switchChain(config, { chainId: network.chain.id });
}

/** What the connected wallet can do here. */
export function useWallet() {
  const { address } = useAccount();
  const caps = useCapabilities({ query: { enabled: !!address, retry: 0 } });
  const sponsor = useQuery({
    queryKey: ['paymaster'],
    queryFn: async () => (await fetch('/api/paymaster')).json() as Promise<{ enabled?: boolean; chainId?: number }>,
    staleTime: 300_000,
    retry: 0,
  });
  const eth = useBalance({ address, query: { enabled: !!address, refetchInterval: 60_000 } });
  const c = (caps.data as Record<number, { atomic?: { status?: string }; paymasterService?: { supported?: boolean }; dataSuffix?: { supported?: boolean } }> | undefined)?.[network.chain.id];
  const batches = (c?.atomic?.status === 'supported' || c?.atomic?.status === 'ready') && (!DATA_SUFFIX || !!c?.dataSuffix?.supported);
  const sponsored = batches && !!c?.paymasterService?.supported && sponsor.data?.enabled === true && sponsor.data.chainId === network.chain.id;
  return {
    batches,
    sponsored,
    /** No ETH and no sponsor: the network fee cannot be paid. Undefined while loading. */
    needsEth: sponsored ? false : eth.data ? eth.data.value === 0n : undefined,
  };
}

export function useSend() {
  const config = useConfig();
  const client = usePublicClient();
  const wallet = useWallet();

  /** Sends the calls; resolves once they are confirmed, throws if they fail, revert or are rejected. */
  async function send(calls: TxCall[], onStep: (text: string) => void, opts: { sponsor: boolean } = { sponsor: true }): Promise<void> {
    const chainId = network.chain.id;
    await switchToAppChain(config, () => onStep(`Switch your wallet to ${network.chain.name}.`));
    if (wallet.batches) {
      const sponsorIt = opts.sponsor && wallet.sponsored;
      const capabilities = {
        ...(DATA_SUFFIX ? { dataSuffix: { value: DATA_SUFFIX } } : {}), // required: a wallet that cannot append it refuses
        ...(sponsorIt ? { paymasterService: { url: `${window.location.origin}/api/paymaster` } } : {}),
      };
      onStep('Confirm in your wallet.');
      let id: string;
      try {
        ({ id } = await sendCalls(config, {
          calls: calls.map((c) => ({ to: c.address, abi: c.abi, functionName: c.functionName, args: c.args })) as never,
          capabilities,
          chainId,
          forceAtomic: true,
        }));
      } catch (e) {
        if (sponsorIt && !isRejection(e) && !isPoolBusy(e)) throw new SponsorUnavailable();
        throw e;
      }
      onStep('Waiting for the network…');
      const r = await waitForCallsStatus(config, { id, timeout: 180_000 });
      if (r.status !== 'success') throw new TxReverted();
      return;
    }
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      const step = calls.length > 1 ? `Step ${i + 1} of ${calls.length}: ${c.label}. ` : '';
      onStep(`${step}Confirm in your wallet.`);
      const hash = await writeContract(config, { address: c.address, abi: c.abi, functionName: c.functionName, args: c.args, chainId, dataSuffix: TX_SUFFIX } as never);
      onStep(`${step}Waiting for the network…`);
      const receipt = await client!.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        // A mined transaction that failed carries no reason. The same call against that block repeats a refusal
        // that depends on the block (the market being busy), and throws it for the page to put in plain words.
        const why = await client!.simulateContract({ account: getAccount(config).address, address: c.address, abi: c.abi, functionName: c.functionName, args: c.args, blockNumber: receipt.blockNumber } as never)
          .then(() => undefined, (e: unknown) => e);
        throw new TxReverted(why);
      }
    }
  }

  return { ...wallet, send };
}

/** The line under a pay button (D7): who pays the network fee, and how many confirmations to expect. */
export function feeLine(w: { batches: boolean; sponsored: boolean }, calls: number): string {
  const fee = w.sponsored ? 'No network fee: LIUM Own pays it.' : 'Network fee about $0.01, paid by you in ETH.';
  const confirms = w.batches || calls <= 1 ? 'One confirmation in your wallet.' : `${calls} confirmations in your wallet.`;
  return `${confirms} ${fee}`;
}
