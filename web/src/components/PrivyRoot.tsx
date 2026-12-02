import { PrivyProvider, toViemAccount, useLogin, usePrivy, useWallets } from '@privy-io/react-auth';
import { useEffect } from 'react';
import type { LocalAccount } from 'viem';
import { network } from '../config';
import { passkeyBridge } from '../lib/passkey';

/**
 * Passkey sign-in (spike). Privy holds the buyer's key in its secure enclave and unlocks it with their passkey; that
 * key owns the buyer's lium.cash smart account (lib/smartAccount.ts). Rendered beside the app, not around it: only
 * Bridge needs Privy's hooks, and the rest of the app talks to it through the wagmi connector.
 */
function Bridge() {
  const { ready, authenticated, logout } = usePrivy();
  const { wallets } = useWallets();
  const { login } = useLogin({ onError: (e) => passkeyBridge.set({ error: String(e) }) });

  useEffect(() => {
    passkeyBridge.set({ ready, authenticated, login: () => login(), logout });
  }, [ready, authenticated, login, logout]);

  useEffect(() => {
    const embedded = wallets.find((w) => w.walletClientType === 'privy');
    if (!authenticated || !embedded) {
      passkeyBridge.set({ owner: null });
      return;
    }
    let live = true;
    toViemAccount({ wallet: embedded }).then((a) => live && passkeyBridge.set({ owner: a as unknown as LocalAccount }));
    return () => {
      live = false;
    };
  }, [authenticated, wallets]);

  return null;
}

export default function PrivyRoot({ appId }: { appId: string }) {
  return (
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: ['passkey', 'email'],
        defaultChain: network.chain,
        supportedChains: [network.chain],
        embeddedWallets: {
          ethereum: { createOnLogin: 'users-without-wallets' },
          // The app shows what is being confirmed; Privy's own prompt would only show a raw hash.
          showWalletUIs: false,
        },
        appearance: { theme: 'light', accentColor: '#0A0A0A', landingHeader: 'Sign in to lium.cash', showWalletLoginFirst: false },
      }}
    >
      <Bridge />
    </PrivyProvider>
  );
}
