import { createConfig, http } from 'wagmi';
import { injected } from 'wagmi/connectors';
import { network, PRIVY_APP_ID } from './config';
import { privyOwner } from './lib/passkey';
import { smartAccountConnector } from './lib/smartAccount';

/**
 * The LIUM cash account first: a smart account the app builds itself, owned by the buyer's Privy wallet (email or
 * passkey sign-in), with batched calls and gas paid through /api/paymaster. Then any browser wallet.
 * Coinbase Smart Wallet is off for now: new accounts cannot send on test networks (base/account-sdk#363).
 */
export const wagmiConfig = createConfig({
  chains: [network.chain],
  connectors: [
    ...(PRIVY_APP_ID ? [smartAccountConnector({ id: 'privy', name: 'LIUM cash account', owner: privyOwner, chain: network.chain })] : []),
    injected(),
  ],
  transports: { [network.chain.id]: http() } as Record<number, ReturnType<typeof http>>,
});

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig;
  }
}
