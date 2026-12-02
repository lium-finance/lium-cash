import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { createPublicClient, createWalletClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';

/**
 * An injected browser wallet for tests (EIP-1193, announced over EIP-6963 as "E2E Wallet"). Reads go to Base
 * Sepolia; transactions are signed in Node with a test key, so the key never enters the page. It reports no
 * wallet_getCapabilities, so the app takes the one-transaction-per-step path (D7) and the buyer pays gas.
 *
 * E2E_BUYER_KEY_FILE: a JSON key file ({"data": {"private_key": "0x…"}} or the same in a list) for a Base Sepolia
 * test wallet. Never a mainnet key.
 */
export function buyerKey(): Hex | null {
  const file = process.env.E2E_BUYER_KEY_FILE;
  if (!file) return null;
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const d = Array.isArray(raw.data) ? raw.data[0] : raw.data ?? raw;
  return (d.private_key ?? d.privateKey) as Hex;
}

export async function injectWallet(page: Page, key: Hex) {
  const account = privateKeyToAccount(key);
  const transport = http(process.env.E2E_RPC_URL ?? 'https://sepolia.base.org');
  const reader = createPublicClient({ chain: baseSepolia, transport });
  const signer = createWalletClient({ account, chain: baseSepolia, transport });
  const sent: Hex[] = [];
  let approved = false; // like a real wallet: no accounts until the user approves a connection

  await page.exposeFunction('__e2eWallet', async (method: string, params: unknown[] = []) => {
    switch (method) {
      case 'eth_requestAccounts':
        approved = true;
        return [account.address];
      case 'eth_accounts':
        return approved ? [account.address] : [];
      case 'eth_chainId':
        return `0x${baseSepolia.id.toString(16)}`;
      case 'wallet_switchEthereumChain':
      case 'wallet_addEthereumChain':
      case 'wallet_requestPermissions':
        return null;
      case 'wallet_getCapabilities':
        return {};
      case 'personal_sign':
        return account.signMessage({ message: { raw: params[0] as Hex } });
      case 'eth_signTypedData_v4':
        return account.signTypedData(JSON.parse(params[1] as string));
      case 'eth_sendTransaction': {
        const tx = params[0] as { to: Hex; data?: Hex; value?: Hex; gas?: Hex };
        const hash = await signer.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ? BigInt(tx.value) : undefined });
        sent.push(hash);
        return hash;
      }
      default:
        return reader.request({ method: method as never, params: params as never });
    }
  });

  await page.addInitScript((address) => {
    const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
    const provider = {
      isE2E: true,
      async request({ method, params }: { method: string; params?: unknown[] }) {
        try {
          return await (window as unknown as { __e2eWallet: (m: string, p?: unknown[]) => Promise<unknown> }).__e2eWallet(method, params);
        } catch (e) {
          throw Object.assign(new Error(String((e as Error)?.message ?? e)), { code: -32603 });
        }
      },
      on(event: string, fn: (...a: unknown[]) => void) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(fn);
      },
      removeListener(event: string, fn: (...a: unknown[]) => void) {
        listeners.get(event)?.delete(fn);
      },
      selectedAddress: address,
    };
    const announce = () =>
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: Object.freeze({ info: { uuid: '6f1e2b0a-0000-4000-8000-00000000e2e0', name: 'E2E Wallet', icon: 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E', rdns: 'test.lium.e2e' }, provider }),
      }));
    window.addEventListener('eip6963:requestProvider', announce);
    (window as unknown as { ethereum: unknown }).ethereum = provider;
    announce();
  }, account.address);

  return { address: account.address, sent };
}

/** Connects through the app's wallet picker. */
export async function connect(page: Page) {
  await page.getByRole('button', { name: 'Connect', exact: true }).first().click();
  await page.getByRole('button', { name: /E2E Wallet/ }).click();
}
