import { createConfig, http } from 'wagmi';
import { coinbaseWallet, injected } from 'wagmi/connectors';
import { network } from './config';

/** Coinbase Smart Wallet first (passkeys, batched calls, sponsored gas), any injected wallet second. */
export const wagmiConfig = createConfig({
  chains: [network.chain],
  connectors: [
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
