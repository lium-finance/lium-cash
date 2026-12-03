import { isHex, type Hex } from 'viem';
import { checkCallData, type Allowed } from './paymaster.js';

/**
 * ERC-4337 bundler calls for lium.cash's own smart accounts (the passkey sign-in), through a proxy so the CDP URL
 * (which carries its key and serves both the bundler and the paymaster) never reaches the browser.
 *
 * Coinbase Smart Wallet and other wallet apps bring their own bundler; only accounts the app builds itself use
 * this. It accepts the same calls the paymaster sponsors (checkCallData), on the one EntryPoint the Coinbase smart
 * account v1.1 uses, and passes through only the read methods viem needs to wait for a result.
 */
export const ENTRY_POINT_V06 = '0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789';

const SEND_METHODS = new Set(['eth_sendUserOperation', 'eth_estimateUserOperationGas']);
const READ_BY_HASH = new Set(['eth_getUserOperationReceipt', 'eth_getUserOperationByHash']);
const NO_PARAMS = new Set(['eth_supportedEntryPoints', 'eth_chainId']);

export const BUNDLER_METHODS = new Set([...SEND_METHODS, ...READ_BY_HASH, ...NO_PARAMS]);

const isHash = (v: unknown): v is Hex => isHex(v) && v.length === 66;

/** Null when the request may go to the bundler; otherwise the reason it is refused. */
export function checkBundlerRequest(method: string, params: unknown, allowed: Allowed): string | null {
  if (!BUNDLER_METHODS.has(method)) return 'method not supported';
  if (NO_PARAMS.has(method)) return null;
  if (!Array.isArray(params)) return 'invalid params';
  if (READ_BY_HASH.has(method)) return isHash(params[0]) ? null : 'invalid user operation hash';
  const [userOp, entryPoint] = params as [{ callData?: unknown } | null, unknown];
  if (typeof entryPoint !== 'string' || entryPoint.toLowerCase() !== ENTRY_POINT_V06.toLowerCase()) return 'unsupported EntryPoint';
  return checkCallData(userOp?.callData, allowed);
}
