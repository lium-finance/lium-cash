import { decodeFunctionData, getAddress, isAddress, isHex, parseAbi, slice, toFunctionSelector, type Address, type Hex } from 'viem';

/**
 * Gas sponsorship (ERC-7677) for smart wallets, through a proxy so the CDP paymaster URL (which carries its key)
 * never reaches the browser. The proxy sponsors a user operation only when every call in it is LIUM cash's:
 * a PlanBook action, or USDC.approve with PlanBook as the spender. Anything else is refused before CDP sees it.
 * CDP's own allowlist and per-user limits (set in the CDP dashboard) still apply on top.
 */
import { ownBasketBook } from './own-deployed.js';

export const PAYMASTER_METHODS = new Set(['pm_getPaymasterStubData', 'pm_getPaymasterData']);

export const USDC: Record<number, Address> = {
  8453: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  84532: '0x91071f789DF2DCf654EB5E6005E13Db824d0b635', // TestUSDC on Base Sepolia (deployed/base-sepolia.json)
};

/** The PlanBook functions a buyer's wallet sends. api-tests/paymaster.test.ts checks them against the app's ABI. */
export const PLANBOOK_SPONSORED = [
  'openPlan((address,address,uint128,uint16,uint32,uint16,uint16,uint32,uint32,uint64,uint256),bytes,uint256,uint256)',
  'pay(uint256)',
  'payoff(uint256)',
  'settle(uint256)',
  'claim(address,address)',
].map((sig) => toFunctionSelector(`function ${sig}`));

/** The BasketBook (version 2) functions a buyer's wallet sends. api-tests/paymaster.test.ts checks them against the compiled contract. */
export const BASKETBOOK_SPONSORED = [
  'openPlan((address,uint32,uint128,uint16,uint128,uint32[],uint128[],uint32,uint64,uint256),bytes,uint256)',
  'pay(uint256)',
  'payoff(uint256)',
  'stop(uint256)',
  'claim(address,address)',
].map((sig) => toFunctionSelector(`function ${sig}`));

const accountAbi = parseAbi([
  'function executeBatch((address target, uint256 value, bytes data)[] calls)',
  'function execute(address target, uint256 value, bytes data)',
]);
const approveAbi = parseAbi(['function approve(address spender, uint256 amount)']);

export interface Allowed { planBook: Address; usdc: Address; basketBook?: Address }

/** Null when every call in the user operation is one LIUM cash sponsors; otherwise the reason it is refused. */
export function checkCallData(callData: unknown, allowed: Allowed): string | null {
  if (!isHex(callData) || callData.length < 10) return 'callData is missing';
  let calls: readonly { target: Address; value: bigint; data: Hex }[];
  try {
    const d = decodeFunctionData({ abi: accountAbi, data: callData });
    calls = d.functionName === 'executeBatch'
      ? d.args[0]
      : [{ target: d.args[0], value: d.args[1], data: d.args[2] }];
  } catch {
    return 'not a smart wallet execute call';
  }
  // Up to 16: collecting a basket's stocks is one claim per stock.
  if (calls.length === 0 || calls.length > 16) return 'unexpected number of calls';
  for (const c of calls) {
    if (c.value !== 0n) return 'calls must not send ETH';
    const target = getAddress(c.target);
    if (c.data.length < 10) return 'call has no function';
    const selector = slice(c.data, 0, 4);
    if (target === allowed.planBook) {
      if (!PLANBOOK_SPONSORED.includes(selector)) return 'PlanBook function not sponsored';
    } else if (allowed.basketBook && target === allowed.basketBook) {
      if (!BASKETBOOK_SPONSORED.includes(selector)) return 'BasketBook function not sponsored';
    } else if (target === allowed.usdc) {
      try {
        const a = decodeFunctionData({ abi: approveAbi, data: c.data });
        const spender = getAddress(a.args[0]);
        if (spender !== allowed.planBook && spender !== allowed.basketBook) return 'USDC approval must be for PlanBook';
      } catch {
        return 'only USDC.approve is sponsored';
      }
    } else {
      return 'call target not sponsored';
    }
  }
  return null;
}

export interface PaymasterConfig { url: string; chainId: number; allowed: Allowed }

/** Null when sponsorship is not set up (CDP_PAYMASTER_URL unset): the app then has buyers pay their own fee. */
export function paymasterConfig(env: Record<string, string | undefined>): PaymasterConfig | null {
  const url = env.CDP_PAYMASTER_URL?.trim();
  const chainId = Number(env.QUOTE_CHAIN_ID?.trim());
  const planBook = env.PLANBOOK_ADDRESS?.trim();
  const usdc = env.USDC_ADDRESS?.trim() || USDC[chainId];
  if (!url || !/^https:\/\//.test(url) || !(chainId in USDC) || !planBook || !isAddress(planBook) || !usdc || !isAddress(usdc)) return null;
  // BasketBook version 2 only: the old BASKET_BOOK_ADDRESS names the version-1 contract and is not read.
  const basketBook = ownBasketBook(chainId, env.OWN_BASKET_BOOK_ADDRESS);
  return { url, chainId, allowed: { planBook: getAddress(planBook), usdc: getAddress(usdc), ...(basketBook ? { basketBook } : {}) } };
}
