import { concatHex, numberToHex, stringToHex, type Hex } from 'viem';

/** The last 16 bytes of transaction data that carries a Builder Code (ERC-8021). */
const MARKER: Hex = '0x80218021802180218021802180218021';

/**
 * The data suffix for a Base Builder Code ("bc_…"), ERC-8021 schema 0: the code, its length in one byte, the schema
 * byte, then the marker. Undefined when the code is unset or malformed. The app builds the same bytes with ox
 * (src/lib/tx.ts); a test keeps the two equal.
 */
export function builderDataSuffix(code: string | undefined): Hex | undefined {
  const c = code?.trim() ?? '';
  if (!/^bc_[0-9a-z]+$/i.test(c)) return undefined;
  return concatHex([stringToHex(c), numberToHex(c.length, { size: 1 }), '0x00', MARKER]);
}

/**
 * The suffix for a transaction built here or in the app. MetaMask can send such a transaction through its own contract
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
