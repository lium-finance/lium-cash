import { parseAbi } from 'viem';

/**
 * The PlanBook functions the quote service reads. api-tests/contract.test.ts checks every entry against the compiled
 * contract (out/PlanBook.sol/PlanBook.json), so a contract change cannot silently break the service.
 */
export const planBookAbi = parseAbi([
  'struct StockConfig { bool enabled; uint8 stockDecimals; uint8 feedDecimals; uint16 minDownBps; uint16 bandBps; uint32 maxFeedAge; address feed; address market; uint128 maxPrincipal; uint128 maxOpen; }',
  'struct Terms { uint16 minPeriods; uint16 maxPeriods; uint32 minPeriod; uint32 maxPeriod; uint32 minGrace; uint32 maxGrace; uint32 minRatePpb; uint32 maxRatePpb; uint16 maxFeeBps; }',
  'struct Quote { address buyer; address stock; uint128 principal; uint16 downBps; uint32 ratePpb; uint16 feeBps; uint16 periods; uint32 period; uint32 grace; uint64 expiry; uint256 nonce; }',
  'function quoteSigner() view returns (address)',
  'function funder() view returns (address)',
  'function usdc() view returns (address)',
  'function usdcDecimals() view returns (uint8)',
  'function paused() view returns (bool)',
  'function marketClosed(uint256 t) view returns (bool)',
  'function registryPaused(address stock) view returns (bool)',
  'function capacityLeft(address stock) view returns (uint256)',
  'function stockConfig(address stock) view returns (StockConfig)',
  'function terms() view returns (Terms)',
  'function quoteDown(uint256 principal, uint256 downBps) pure returns (uint256)',
  'function quoteFee(uint256 principal, uint256 downBps, uint256 feeBps) pure returns (uint256)',
  'function instalmentFor(uint256 principal, uint256 ratePpb, uint256 periods) view returns (uint256)',
  'function hashQuote(Quote q) view returns (bytes32)',
  'function nonceUsed(address buyer, uint256 nonce) view returns (bool)',
  'function MAX_DOWN_BPS() view returns (uint256)',
  // The agent links (api/_lib/plans.ts) read plans and build the pay call.
  'struct Plan { address owner; uint8 status; uint16 periods; uint16 paid; uint32 ratePpb; address funder; uint32 period; uint32 grace; uint32 maxFeedAge; address stock; uint64 start; uint8 stockDecimals; uint8 feedDecimals; address feed; uint128 units; uint128 balance; uint128 instalment; uint128 principal; uint128 down; uint128 startPrice; uint128 fee; }',
  'function planIdsOf(address owner_) view returns (uint256[])',
  'function getPlan(uint256 planId) view returns (Plan)',
  'function nextDue(uint256 planId) view returns (uint256)',
  'function defaultAt(uint256 planId) view returns (uint256)',
  'function pay(uint256 planId) returns (uint256 amount)',
  'error MarketClosed()',
  'error BadPrice(int256 answer)',
  'error StalePrice(uint256 updatedAt)',
  'error SequencerDown()',
]);

/** EIP-712 type of a PlanBook quote. Must match PlanBook.QUOTE_TYPEHASH (checked in api-tests/contract.test.ts). */
export const quoteTypes = {
  Quote: [
    { name: 'buyer', type: 'address' },
    { name: 'stock', type: 'address' },
    { name: 'principal', type: 'uint128' },
    { name: 'downBps', type: 'uint16' },
    { name: 'ratePpb', type: 'uint32' },
    { name: 'feeBps', type: 'uint16' },
    { name: 'periods', type: 'uint16' },
    { name: 'period', type: 'uint32' },
    { name: 'grace', type: 'uint32' },
    { name: 'expiry', type: 'uint64' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

/** Coinbase Indexer: latest Coinbase attestation uid for a recipient and schema. */
export const indexerAbi = parseAbi([
  'function getAttestationUid(address recipient, bytes32 schemaUid) view returns (bytes32)',
]);

/** EAS predeploy (0x4200…0021). */
export const easAbi = parseAbi([
  'struct Attestation { bytes32 uid; bytes32 schema; uint64 time; uint64 expirationTime; uint64 revocationTime; bytes32 refUID; address recipient; address attester; bool revocable; bytes data; }',
  'function getAttestation(bytes32 uid) view returns (Attestation)',
]);
