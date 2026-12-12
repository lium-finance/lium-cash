import { parseAbi } from 'viem';

/** The PlanBook functions the app uses. api-tests/contract.test.ts checks each against the compiled contract. */
export const planBookClientAbi = parseAbi([
  'struct Plan { address owner; uint8 status; uint16 periods; uint16 paid; uint32 ratePpb; address funder; uint32 period; uint32 grace; uint32 maxFeedAge; address stock; uint64 start; uint8 stockDecimals; uint8 feedDecimals; address feed; uint128 units; uint128 balance; uint128 instalment; uint128 principal; uint128 down; uint128 startPrice; uint128 fee; }',
  'struct StockConfig { bool enabled; uint8 stockDecimals; uint8 feedDecimals; uint16 minDownBps; uint16 bandBps; uint32 maxFeedAge; address feed; address market; uint128 maxPrincipal; uint128 maxOpen; }',
  'struct Quote { address buyer; address stock; uint128 principal; uint16 downBps; uint32 ratePpb; uint16 feeBps; uint16 periods; uint32 period; uint32 grace; uint64 expiry; uint256 nonce; }',
  'function planIdsOf(address owner_) view returns (uint256[])',
  'function getPlan(uint256 planId) view returns (Plan)',
  'function nextDue(uint256 planId) view returns (uint256)',
  'function defaultAt(uint256 planId) view returns (uint256)',
  'function owedNow(uint256 planId) view returns (uint256)',
  'function valueNow(uint256 planId) view returns (uint256)',
  'function stockConfig(address stock) view returns (StockConfig)',
  'function capacityLeft(address stock) view returns (uint256)',
  'function marketClosed(uint256 t) view returns (bool)',
  'function registryPaused(address stock) view returns (bool)',
  'function claimable(address account, address token) view returns (uint256)',
  'function quoteDown(uint256 principal, uint256 downBps) pure returns (uint256)',
  'function instalmentFor(uint256 principal, uint256 ratePpb, uint256 periods) view returns (uint256)',
  'function openPlan(Quote q, bytes sig, uint256 maxPay, uint256 minUnits) returns (uint256 planId)',
  'function pay(uint256 planId) returns (uint256 amount)',
  'function payoff(uint256 planId) returns (uint256 amount)',
  'function settle(uint256 planId)',
  'function claim(address token, address to) returns (uint256 amount)',
]);

/**
 * The BasketBook (version 2 and 3) functions the app calls and the errors it puts in plain words. The app reads no
 * events. api-tests/basket.test.ts checks each function against the compiled contract. CLOSED_FEED_AGE exists on
 * version 3 only; MarketClosed is version 2's only.
 */
export const basketBookClientAbi = parseAbi([
  'struct Leg { address stock; uint16 weightBps; uint8 stockDecimals; uint8 feedDecimals; address feed; address market; }',
  'struct Basket { bool enabled; uint16 minDownBps; uint16 bandBps; uint32 maxFeedAge; uint128 maxPrincipal; uint128 maxOpen; string name; Leg[] legs; }',
  'struct Plan { address owner; uint8 status; uint16 periods; uint16 paid; uint32 grace; uint32 basket; address funder; uint64 start; address treasury; uint128 balance; uint128 instalment; uint128 principal; uint128 down; uint128 fee; uint32[] due; uint128[] coupons; uint128[] units; }',
  'struct Quote { address buyer; uint32 basket; uint128 principal; uint16 downBps; uint128 fee; uint32[] due; uint128[] coupons; uint32 grace; uint64 expiry; uint256 nonce; }',
  'function planIdsOf(address owner_) view returns (uint256[])',
  'function getPlan(uint256 planId) view returns (Plan)',
  'function nextDue(uint256 planId) view returns (uint256)',
  'function defaultAt(uint256 planId) view returns (uint256)',
  'function nextPayment(uint256 planId) view returns (uint256)',
  'function ownedUnits(uint256 planId) view returns (uint256[] owned)',
  'function basketCount() view returns (uint32)',
  'function getBasket(uint32 id) view returns (Basket)',
  'function capacityLeft(uint32 basket) view returns (uint256)',
  'function marketClosed(uint256 t) view returns (bool)',
  'function CLOSED_FEED_AGE() view returns (uint256)',
  'function claimable(address account, address token) view returns (uint256)',
  'function openPlan(Quote q, bytes sig, uint256 maxPay) returns (uint256 planId)',
  'function pay(uint256 planId) returns (uint256 amount)',
  'function payoff(uint256 planId) returns (uint256 amount)',
  'function stop(uint256 planId)',
  'function claim(address token, address to) returns (uint256 amount)',
  'function claimFor(address account, address token) returns (uint256 amount)',
  'error MarketClosed()',
  'error StalePrice(uint256 updatedAt)',
  'error CorporateActionPause(address stock)',
  'error CapExceeded(uint32 basket, uint256 open, uint256 maxOpen)',
  'error QuoteExpired()',
  'error PayTooHigh()',
  'error ShortUnits()',
  'error UnspentUsdc()',
  'error NotInDefault(uint256 planId, uint256 defaultAt)',
  'error NotActive(uint256 planId)',
  'error BasketNotEnabled(uint32 basket)',
  'error BadTerms()',
  'error NothingToClaim()',
]);

/** PlanBook and BasketBook both name the wallet that funds new plans. */
export const funderAbi = parseAbi(['function funder() view returns (address)']);

export const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)']);

export const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

export const STATUS = { None: 0, Active: 1, Repaid: 2, Settled: 3 } as const;
/** BasketBook.Status: a basket plan ends Repaid (every token is the buyer's) or Stopped (keep rule). */
export const BASKET_STATUS = { None: 0, Active: 1, Repaid: 2, Stopped: 3 } as const;
