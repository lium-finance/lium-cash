import { useQuery } from '@tanstack/react-query';
import { Attribution } from 'ox/erc8021';
import { keccak256, toHex, type Abi, type Address, type Hex } from 'viem';
import { useAccount, useBalance, useCapabilities, useConfig, usePublicClient, type Config } from 'wagmi';
import { getAccount, sendCalls, switchChain, waitForCallsStatus, writeContract } from 'wagmi/actions';
import { txSuffix } from '../../api/_lib/builder-code';
import { BUILDER_CODE, network } from '../config';

/**
 * Every transaction the app sends goes through this module (D7, DT5):
 * - Builder Code: the ERC-8021 suffix from VITE_BUILDER_CODE (read in config.ts) goes on every call (Base docs: wagmi
 *   does not apply a config-level dataSuffix to connected wallets, so it is passed per call). Unset: no suffix.
 *   A transaction the app builds itself gets TX_SUFFIX, which keeps the code last when MetaMask re-routes it.
 * - Smart wallets that batch: one confirmation for approve + action, with gas sponsored through /api/paymaster when
 *   the server has CDP_PAYMASTER_URL. If sponsorship fails, the buyer is asked to pay the fee instead.
 *   With a Builder Code, only wallets that say they append it (the dataSuffix capability) batch: a MetaMask smart
 *   account batches but drops the code, so it counts as an other wallet.
 * - Other wallets: one transaction per call, the buyer pays the network fee.
 * - Network: a wallet on another network is asked to switch first, and every send names the app's chain, so the
 *   wallet refuses rather than send the call anywhere else.
 */
export function builderSuffix(code: string): Hex | undefined {
  return /^bc_[0-9a-z]+$/i.test(code) ? Attribution.toDataSuffix({ codes: [code] }) : undefined;
}
export const DATA_SUFFIX = builderSuffix(BUILDER_CODE);

/** The suffix for a transaction the app builds itself: api/_lib/builder-code.ts, shared with the agent connector. */
export { txSuffix };
export const TX_SUFFIX = txSuffix(DATA_SUFFIX);

export interface TxCall {
  label: string; // "allow USDC", "start plan"
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  /**
   * For a call whose gas moves between the estimate and the block it lands in (a basket buys several stocks in one
   * transaction): the app sets the gas limit itself, one and a half times the node's estimate.
   */
  headroom?: boolean;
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

/**
 * The buy was refused because a stock costs more in its pool than BasketBook's price band allows above its official
 * price, so the pool would hand over too few tokens. The pool's router says "Too little received" (also read from the
 * raw bytes of that text); the market adapter's own check is AeroMarket.ShortReceived (selector 0xcf426283).
 * BasketBook's ShortUnits is in its ABI and is read by contractError. Read as isPoolBusy reads.
 */
export function isAboveBand(e: unknown): boolean {
  const err = e as { message?: string; data?: unknown; cause?: unknown } | undefined;
  if (/Too little received|546f6f206c6974746c65207265636569766564|ShortReceived|0xcf426283/i.test(`${err?.message ?? e} ${typeof err?.data === 'string' ? err.data : ''}`)) return true;
  return err?.cause !== undefined && err.cause !== e && isAboveBand(err.cause);
}

/**
 * The name of the contract's own refusal behind a failed send ("MarketClosed"), or null when it is none of the
 * errors `abi` lists. Read as isPoolBusy reads: the decoded name, or the error's 4-byte selector when the wallet or
 * bundler did not decode it, at any depth of `cause` (a TxReverted carries the reason there).
 */
export function contractError(e: unknown, abi: Abi): string | null {
  const known = abi.flatMap((i) => (i.type === 'error' ? [{ name: i.name, selector: keccak256(toHex(`${i.name}(${i.inputs.map((x) => x.type).join(',')})`)).slice(0, 10) }] : []));
  let err = e as { message?: string; data?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; err !== undefined && err !== null && depth < 8; depth++) {
    const data = err.data as { errorName?: string } | string | null | undefined;
    const text = `${err.message ?? err} ${typeof data === 'string' ? data : ''}`;
    const hit = known.find((k) => (typeof data === 'object' && data?.errorName === k.name) || new RegExp(`\\b${k.name}\\b`).test(text) || text.includes(k.selector));
    if (hit) return hit.name;
    err = err.cause as typeof err;
  }
  return null;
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

  /**
   * The gas limit for a call marked `headroom`: one and a half times the node's estimate, as the recorded fork run
   * sends it (web/scripts/fork-demo.ts: with the bare estimate, opening a basket plan ran out of gas there). A refusal
   * by the contract is thrown before the wallet is asked, for the page to put in plain words. Any other failure of
   * the estimate leaves the limit to the wallet, as for every other call.
   */
  async function gasWithHeadroom(c: TxCall): Promise<bigint | undefined> {
    try {
      const estimate = await client!.estimateContractGas({ account: getAccount(config).address, address: c.address, abi: c.abi, functionName: c.functionName, args: c.args, dataSuffix: TX_SUFFIX } as never);
      return (estimate * 3n) / 2n;
    } catch (e) {
      if (isPoolBusy(e) || isAboveBand(e) || contractError(e, c.abi)) throw e;
      return undefined;
    }
  }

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
        // The contract's own refusal (the market is closed, the quote ran out) is not a sponsorship failure:
        // paying the fee would not help, so the page gets the reason.
        if (sponsorIt && !isRejection(e) && !isPoolBusy(e) && !isAboveBand(e) && !calls.some((c) => contractError(e, c.abi))) throw new SponsorUnavailable();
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
      const gas = c.headroom ? await gasWithHeadroom(c) : undefined;
      onStep(`${step}Confirm in your wallet.`);
      const hash = await writeContract(config, { address: c.address, abi: c.abi, functionName: c.functionName, args: c.args, chainId, dataSuffix: TX_SUFFIX, ...(gas === undefined ? {} : { gas }) } as never);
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
  const confirms = w.batches || calls <= 1 ? 'One confirmation in your wallet.' : `${calls} confirmations in your wallet.`;
  return `${confirms} ${feeText(w)}`;
}

/** Who pays the network fee, as one sentence. */
export function feeText(w: { sponsored: boolean }): string {
  return w.sponsored ? 'No network fee: LIUM cash pays it.' : 'Network fee about $0.01, paid by you in ETH.';
}
