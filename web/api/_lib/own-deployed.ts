import { getAddress, isAddress, type Address } from 'viem';

/**
 * Where LIUM cash's basket contract (BasketBook version 2) lives, per chain id. It is filled in after the owner
 * deploys the contract and confirms its address; the deploy script records it in
 * deployed/base-mainnet-basketbook-v2.json. Null: every basket shows its price and "Not open yet".
 * The settings OWN_BASKET_BOOK_ADDRESS (quote service) and VITE_OWN_BASKET_BOOK (app) override it.
 * The keeper reads the same address from `books` in keeper/baskets.json.
 */
export const OWN_BASKET_BOOK: Record<number, Address | null> = {
  8453: '0xA5dF5bF566685FD06a4b36F46e50cD0adf60F235', // deployed/base-mainnet-basketbook-v2.json
};

/**
 * The basket contract to use on `chainId`. A setting wins over the address above. A setting that is not an
 * address (for example "off") switches baskets off: a typing mistake never points at another contract.
 */
export function ownBasketBook(chainId: number, setting: string | undefined): Address | null {
  const raw = setting?.trim();
  if (raw) return isAddress(raw) ? getAddress(raw) : null;
  const committed = OWN_BASKET_BOOK[chainId];
  return committed ? getAddress(committed) : null;
}
