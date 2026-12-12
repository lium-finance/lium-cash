import type { Address, Chain } from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { ownBasketBook } from '../api/_lib/own-deployed';

/** Which deployment this build talks to. Set VITE_NETWORK per Vercel environment; previews use Base Sepolia. */
export type NetworkName = 'base-sepolia' | 'base';

export interface Network {
  name: NetworkName;
  label: string;
  chain: Chain;
  planBook: Address | null;
  /**
   * BasketBook version 2 (LIUM cash baskets): the address committed in api/_lib/own-deployed.ts, or
   * VITE_OWN_BASKET_BOOK when that is set. Null: the app shows no baskets. The old VITE_BASKET_BOOK named the
   * version-1 contract, whose ABI differs; it is not read.
   */
  basketBook: Address | null;
  usdc: Address;
  explorer: string;
  /** Test network: plans run on a demo clock (hour-long periods). */
  testnet: boolean;
}

const NETWORKS: Record<NetworkName, Omit<Network, 'basketBook'>> = {
  'base-sepolia': {
    name: 'base-sepolia',
    label: 'Base Sepolia',
    chain: baseSepolia,
    planBook: '0xdAEdE4DD59Cd922aC09EeA440495585f2Cf893E6', // deployed/base-sepolia-planbook.json
    usdc: '0x91071f789DF2DCf654EB5E6005E13Db824d0b635', // TestUSDC
    explorer: 'https://sepolia.basescan.org',
    testnet: true,
  },
  base: {
    name: 'base',
    label: 'Base',
    chain: base,
    planBook: '0x0BC879689575e4Ec61F5236765Bbe2B332F7d53E', // deployed/base-mainnet-planbook.json
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorer: 'https://basescan.org',
    testnet: false,
  },
};

const NETWORK = NETWORKS[(import.meta.env.VITE_NETWORK as NetworkName) === 'base' ? 'base' : 'base-sepolia'];
export const network: Network = {
  ...NETWORK,
  basketBook: ownBasketBook(NETWORK.chain.id, import.meta.env.VITE_OWN_BASKET_BOOK as string | undefined),
};
/** Base Builder Code ("bc_…"), from VITE_BUILDER_CODE. lib/tx.ts appends it to every transaction; unset: nothing is appended. */
export const BUILDER_CODE = ((import.meta.env.VITE_BUILDER_CODE as string | undefined) ?? '').trim();
export const DOCS_URL = 'https://docs.lium.cash';
/**
 * The lium.cash homepage (pages/Landing.tsx) takes "/" on the Base build, and the list of stocks and baskets is at
 * "/stocks". VITE_HOMEPAGE=off puts the list back on "/". Base only: the homepage states Base mainnet facts, so on
 * the test network "/" is always the list.
 */
export const HOMEPAGE = !network.testnet && import.meta.env.VITE_HOMEPAGE !== 'off';
export const LIST_PATH = HOMEPAGE ? '/stocks' : '/';
/**
 * Passkey sign-in (Privy) spike: on when this is set. The App ID is public (it ships in the page). The default is
 * for the privy-spike branch only; before merging, move it to VITE_PRIVY_APP_ID per Vercel environment.
 * Test network only: on Base a plan needs Coinbase verifications on the buyer's own wallet, and the account this
 * sign-in creates cannot hold them.
 */
export const PRIVY_APP_ID = network.testnet ? ((import.meta.env.VITE_PRIVY_APP_ID as string | undefined) ?? 'cmx619a3400j00gkx6czpq650').trim() : '';
export const MAX_POSITION_CENTS = 100_000n; // $1,000 a plan during launch (D16)
export const MIN_POSITION_CENTS = 5_000n; // $50
export const AMOUNT_CHIPS = [100, 250, 500, 1000];
