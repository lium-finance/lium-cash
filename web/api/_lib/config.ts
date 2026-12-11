import { getAddress, isAddress, isHex, type Address, type Hex } from 'viem';

/** Thrown when the deployment is missing or has bad settings. Quotes are refused, never signed. */
export class ConfigError extends Error {}

export const BASE_MAINNET = 8453;
export const BASE_SEPOLIA = 84532;

export interface Config {
  chainId: typeof BASE_MAINNET | typeof BASE_SEPOLIA;
  rpcUrl: string;
  planBook: Address;
  /**
   * BasketBook version 2 (Lium Own baskets), from OWN_BASKET_BOOK_ADDRESS. Null when unset: every basket is priced
   * but not open yet. The old BASKET_BOOK_ADDRESS names the version-1 contract and is not read.
   */
  basketBook: Address | null;
  /** Basket plans: seconds of grace after each instalment date, and the length of one "day" of the schedule. */
  ownGrace: number;
  ownDaySeconds: number;
  signerKey: Hex;
  menuUrl: string;
  /** Seconds a signed quote stays valid. */
  quoteTtl: number;
  /** Refuse to sign while the pool's price is more than this far below the feed's, in basis points. 0 turns the check off. */
  maxPoolDiscountBps: number;
  /** Oldest menu (seconds since `generatedAt`) that may still be quoted. */
  menuMaxAge: number;
  /** Seconds between due dates, and grace after each, written into every quote. */
  period: number;
  grace: number;
  /** Smallest and largest position, in whole cents. */
  minPositionCents: bigint;
  maxPositionCents: bigint;
  /** ISO 3166-1 alpha-2 codes refused both by IP and by Coinbase Verified Country. */
  blockedCountries: Set<string>;
  requireVerifications: boolean;
  requireInvite: boolean;
  upstash: { url: string; token: string } | null;
}

type Env = Record<string, string | undefined>;

function need(env: Env, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new ConfigError(`${key} is not set`);
  return v;
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${key} must be a whole number`);
  const v = Number(raw);
  if (v < min || v > max) throw new ConfigError(`${key} must be between ${min} and ${max}`);
  return v;
}

function flag(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new ConfigError(`${key} must be true or false`);
}

function dollarsToCents(env: Env, key: string, fallback: string): bigint {
  const raw = env[key]?.trim() || fallback;
  if (!/^\d{1,7}$/.test(raw)) throw new ConfigError(`${key} must be whole dollars`);
  return BigInt(raw) * 100n;
}

/**
 * Reads the quote service settings from the environment.
 *
 * On Base mainnet the invite check cannot be turned off, and the invite store must be configured. The Coinbase
 * Verifications check is on there unless REQUIRE_COINBASE_VERIFICATIONS is set to false.
 */
export function loadConfig(env: Env = process.env): Config {
  const chainId = int(env, 'QUOTE_CHAIN_ID', 0, 0, 1e9);
  if (chainId !== BASE_MAINNET && chainId !== BASE_SEPOLIA) {
    throw new ConfigError('QUOTE_CHAIN_ID must be 8453 (Base) or 84532 (Base Sepolia)');
  }
  const mainnet = chainId === BASE_MAINNET;

  const planBook = need(env, 'PLANBOOK_ADDRESS');
  if (!isAddress(planBook)) throw new ConfigError('PLANBOOK_ADDRESS is not an address');
  // A malformed OWN_BASKET_BOOK_ADDRESS leaves baskets not open; it must not stop stock quotes.
  const basketRaw = env.OWN_BASKET_BOOK_ADDRESS?.trim();
  const basketBook = basketRaw && isAddress(basketRaw) ? basketRaw : undefined;
  const signerKey = need(env, 'QUOTE_SIGNER_KEY');
  if (!isHex(signerKey) || signerKey.length !== 66) throw new ConfigError('QUOTE_SIGNER_KEY must be a 32-byte hex key');

  const rpcUrl = need(env, 'QUOTE_RPC_URL');
  const menuUrl = need(env, 'MENU_URL');
  for (const [k, u] of [['QUOTE_RPC_URL', rpcUrl], ['MENU_URL', menuUrl]] as const) {
    if (!/^https:\/\//.test(u) && !(!mainnet && /^http:\/\/(localhost|127\.0\.0\.1)/.test(u))) {
      throw new ConfigError(`${k} must be an https URL`);
    }
  }

  const requireVerifications = flag(env, 'REQUIRE_COINBASE_VERIFICATIONS', mainnet);
  const requireInvite = flag(env, 'REQUIRE_INVITE', mainnet);
  if (mainnet && !requireInvite) throw new ConfigError('Invites cannot be turned off on Base mainnet');

  // Upstash's own names first; the Vercel Upstash integration names them KV_REST_API_URL / KV_REST_API_TOKEN.
  const url = env.UPSTASH_REDIS_REST_URL?.trim() || env.KV_REST_API_URL?.trim();
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim() || env.KV_REST_API_TOKEN?.trim();
  const upstash = url && token ? { url, token } : null;
  if (requireInvite && !upstash) throw new ConfigError('REQUIRE_INVITE is on but the invite store is not configured');

  const blocked = (env.BLOCKED_COUNTRIES?.trim() || 'US,GB').split(',').map((c) => c.trim().toUpperCase());
  if (blocked.some((c) => !/^[A-Z]{2}$/.test(c))) throw new ConfigError('BLOCKED_COUNTRIES must be two-letter codes');
  if (mainnet && (!blocked.includes('US') || !blocked.includes('GB'))) {
    throw new ConfigError('BLOCKED_COUNTRIES must include US and GB on Base mainnet');
  }

  const minPositionCents = dollarsToCents(env, 'MIN_POSITION_USD', '50');
  const maxPositionCents = dollarsToCents(env, 'MAX_POSITION_USD', '1000');
  if (minPositionCents < 100n || minPositionCents > maxPositionCents) {
    throw new ConfigError('MIN_POSITION_USD must be at least 1 and at most MAX_POSITION_USD');
  }

  const period = int(env, 'PLAN_PERIOD_SECONDS', 30 * 86400, 60, 366 * 86400);
  const grace = int(env, 'PLAN_GRACE_SECONDS', 3 * 86400, 0, 366 * 86400);
  if (grace > period) throw new ConfigError('PLAN_GRACE_SECONDS cannot be longer than PLAN_PERIOD_SECONDS');

  // A shorter "day" lets a test network run a basket plan's 98 days in minutes. Never on Base mainnet.
  const ownDaySeconds = int(env, 'OWN_DAY_SECONDS', 86400, 1, 86400);
  if (mainnet && ownDaySeconds !== 86400) throw new ConfigError('OWN_DAY_SECONDS must be 86400 on Base mainnet');

  return {
    chainId,
    rpcUrl,
    planBook: getAddress(planBook),
    basketBook: basketBook ? getAddress(basketBook) : null,
    ownGrace: int(env, 'OWN_GRACE_SECONDS', 0, 0, 366 * 86400),
    ownDaySeconds,
    signerKey: signerKey as Hex,
    menuUrl,
    quoteTtl: int(env, 'QUOTE_TTL_SECONDS', 120, 30, 600),
    // Only Base mainnet trades through pools the check can read; test networks use a test market.
    maxPoolDiscountBps: int(env, 'QUOTE_MAX_POOL_DISCOUNT_BPS', chainId === 8453 ? 100 : 0, 0, 10_000),
    menuMaxAge: int(env, 'MENU_MAX_AGE_SECONDS', 48 * 3600, 3600, 7 * 86400),
    period,
    grace,
    minPositionCents,
    maxPositionCents,
    blockedCountries: new Set(blocked),
    requireVerifications,
    requireInvite,
    upstash,
  };
}
