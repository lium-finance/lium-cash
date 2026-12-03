import { getAddress, isAddress, parseEther, type Address, type Hex } from 'viem';

/**
 * Test network faucet run by the server (Base Sepolia only). The buyer's wallet signs nothing: a test-only key
 * (FAUCET_KEY, holding only test USDC and a little test ETH) sends them TestUSDC, plus a little test ETH when they
 * have none, so a browser wallet can pay its own network fee. It tops up, it does not stack: an address that already
 * holds enough gets nothing more.
 */
export const DRIP_USDC = 2_000n * 10n ** 6n;
export const DRIP_ETH = parseEther('0.0003'); // about 100 plans' worth of fees at Base Sepolia gas prices
export const USDC_ENOUGH = 1_000n * 10n ** 6n;
export const ETH_ENOUGH = parseEther('0.0001');
export const SEPOLIA = 84532;

export interface Drip { usdc: bigint; eth: bigint }

/** What to send an address with these balances. */
export function planDrip(balances: { usdc: bigint; eth: bigint }): Drip {
  return {
    usdc: balances.usdc < USDC_ENOUGH ? DRIP_USDC : 0n,
    eth: balances.eth < ETH_ENOUGH ? DRIP_ETH : 0n,
  };
}

export interface FaucetConfig { key: Hex; usdc: Address; rpcUrl?: string }

/** Null unless FAUCET_KEY is set and this deployment is on Base Sepolia. Never on Base mainnet. */
export function faucetConfig(env: Record<string, string | undefined>): FaucetConfig | null {
  const key = env.FAUCET_KEY?.trim();
  const chainId = Number(env.QUOTE_CHAIN_ID?.trim());
  if (chainId !== SEPOLIA || !key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return null;
  return { key: key as Hex, usdc: '0x91071f789DF2DCf654EB5E6005E13Db824d0b635', rpcUrl: env.QUOTE_RPC_URL?.trim() || undefined };
}

export function parseFaucetRequest(body: unknown): Address | null {
  const a = (body as { address?: unknown } | null)?.address;
  return typeof a === 'string' && isAddress(a) ? getAddress(a) : null;
}
