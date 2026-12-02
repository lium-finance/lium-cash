import { createConfig, http } from 'wagmi';
import { coinbaseWallet, injected } from 'wagmi/connectors';
import { network, PRIVY_APP_ID } from './config';
import { privyOwner } from './lib/passkey';
import { smartAccountConnector } from './lib/smartAccount';

/**
 * Passkey sign-in first when PRIVY_APP_ID is set (spike: a lium.cash smart account owned by the buyer's Privy
 * wallet), then Coinbase Smart Wallet (batched calls, sponsored gas), then any injected wallet.
 */
export const wagmiConfig = createConfig({
  chains: [network.chain],
  connectors: [
    ...(PRIVY_APP_ID ? [smartAccountConnector({ id: 'passkey', name: 'Passkey', owner: privyOwner, chain: network.chain })] : []),
    coinbaseWallet({ appName: 'lium.cash', preference: { options: 'smartWalletOnly' } }),
    injected(),
  ],
  transports: { [network.chain.id]: http() } as Record<number, ReturnType<typeof http>>,
});

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig;
  }
}
