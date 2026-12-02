import { decodeAbiParameters, getAddress, zeroHash, type Address, type Hex, type PublicClient } from 'viem';
import { easAbi, indexerAbi } from './abi.js';
import { BASE_MAINNET, BASE_SEPOLIA } from './config.js';

/**
 * Coinbase Verifications: EAS attestations Coinbase issues to a customer's wallet.
 * Addresses and schema ids from github.com/coinbase/verifications (README, "Contracts" and "EAS Schemas"),
 * read 1 Dec 2026. Coinbase says the attestations are informational; LIUM uses them as one gate among several.
 */
export const COINBASE_VERIFICATIONS: Record<number, { eas: Address; indexer: Address; verifiedAccount: Hex; verifiedCountry: Hex }> = {
  [BASE_MAINNET]: {
    eas: '0x4200000000000000000000000000000000000021',
    indexer: '0x2c7eE1E5f416dfF40054c27A62f7B357C4E8619C',
    verifiedAccount: '0xf8b05c79f090979bf4a80270aba232dff11a10d9ca55c4f88de95317970f0de9',
    verifiedCountry: '0x1801901fabd0e6189356b4fb52bb0ab855276d84f7ec140839fbd1f6801ca065',
  },
  [BASE_SEPOLIA]: {
    eas: '0x4200000000000000000000000000000000000021',
    indexer: '0xd147a19c3B085Fb9B0c15D2EAAFC6CB086ea849B',
    verifiedAccount: '0x2f34a2ffe5f87b2f45fbc7c784896b768d77261e2f24f77341ae43751c765a69',
    verifiedCountry: '0xef54ae90f47a187acc050ce631c55584fd4273c0ca9456ab21750921c3a84028',
  },
};

export type Verification =
  | { ok: true; country: string }
  | { ok: false; reason: 'no_verified_account' | 'no_verified_country' };

export interface Verifier {
  /** Throws if the chain cannot be read; the caller refuses the quote. */
  check(wallet: Address): Promise<Verification>;
}

interface Attestation {
  uid: Hex;
  schema: Hex;
  expirationTime: bigint;
  revocationTime: bigint;
  recipient: Address;
  data: Hex;
}

/** True when the attestation exists, is for `wallet` and `schema`, is not revoked and has not expired. */
export function attestationValid(a: Attestation | null, wallet: Address, schema: Hex, nowSec: bigint): a is Attestation {
  if (!a || a.uid === zeroHash) return false;
  if (getAddress(a.recipient) !== getAddress(wallet)) return false;
  if (a.schema.toLowerCase() !== schema.toLowerCase()) return false;
  if (a.revocationTime !== 0n) return false;
  if (a.expirationTime !== 0n && a.expirationTime <= nowSec) return false;
  return true;
}

export function easVerifier(client: PublicClient, chainId: number, nowSec: () => number): Verifier {
  const c = COINBASE_VERIFICATIONS[chainId];
  if (!c) throw new Error(`no Coinbase Verifications contracts for chain ${chainId}`);

  async function latest(wallet: Address, schema: Hex): Promise<Attestation | null> {
    const uid = await client.readContract({ address: c.indexer, abi: indexerAbi, functionName: 'getAttestationUid', args: [wallet, schema] });
    if (uid === zeroHash) return null;
    return (await client.readContract({ address: c.eas, abi: easAbi, functionName: 'getAttestation', args: [uid] })) as Attestation;
  }

  return {
    async check(wallet) {
      const now = BigInt(nowSec());
      const [account, country] = await Promise.all([latest(wallet, c.verifiedAccount), latest(wallet, c.verifiedCountry)]);
      if (!attestationValid(account, wallet, c.verifiedAccount, now)) return { ok: false, reason: 'no_verified_account' };
      const [verified] = decodeAbiParameters([{ type: 'bool' }], account.data);
      if (!verified) return { ok: false, reason: 'no_verified_account' };
      if (!attestationValid(country, wallet, c.verifiedCountry, now)) return { ok: false, reason: 'no_verified_country' };
      const [code] = decodeAbiParameters([{ type: 'string' }], country.data);
      if (!/^[A-Za-z]{2}$/.test(code)) return { ok: false, reason: 'no_verified_country' };
      return { ok: true, country: code.toUpperCase() };
    },
  };
}
