import { privateKeyToAccount } from 'viem/accounts';
import type { Address, Hex } from 'viem';
import { quoteTypes } from './abi.js';
import type { Quote, QuoteSigner } from './quote.js';

/** PlanBook's EIP-712 domain: name "PlanBook", version "1", bound to the chain and the contract. */
export function quoteDomain(chainId: number, planBook: Address) {
  return { name: 'PlanBook', version: '1', chainId, verifyingContract: planBook } as const;
}

export function quoteMessage(q: Quote) {
  return {
    buyer: q.buyer,
    stock: q.stock,
    principal: q.principal,
    downBps: q.downBps,
    ratePpb: q.ratePpb,
    feeBps: q.feeBps,
    periods: q.periods,
    period: q.period,
    grace: q.grace,
    expiry: q.expiry,
    nonce: q.nonce,
  };
}

/**
 * Signs quotes with a key held in the environment (launch). Its address must equal PlanBook.quoteSigner(), which
 * the quote path checks before signing. A KMS signer can replace this behind the same QuoteSigner interface.
 */
export function envSigner(key: Hex, chainId: number, planBook: Address): QuoteSigner {
  const account = privateKeyToAccount(key);
  const domain = quoteDomain(chainId, planBook);
  return {
    address: account.address,
    sign: (q) => account.signTypedData({ domain, types: quoteTypes, primaryType: 'Quote', message: quoteMessage(q) }),
  };
}

/** A random 256-bit nonce. PlanBook keeps a per-buyer bitmap, so random nonces never need coordinating. */
export function randomNonce(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return BigInt('0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));
}
