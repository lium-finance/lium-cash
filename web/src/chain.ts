import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  http,
  type Address,
  type Chain,
  type EIP1193Provider,
} from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { networks } from './generated';

export type Network = (typeof networks)[number];

export const arcTestnet = defineChain({
  id: 5042002,
  name: 'Arc Testnet',
  nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.testnet.arc.io'] } },
  blockExplorers: { default: { name: 'Arc Explorer', url: 'https://explorer.testnet.arc.io' } },
  testnet: true,
});

export function chainOf(n: Network): Chain {
  if (n.chainId === 8453) return base;
  if (n.chainId === 84532) return baseSepolia;
  return arcTestnet;
}

export function readClient(n: Network) {
  return createPublicClient({ chain: chainOf(n), transport: http(n.rpc) });
}

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export function walletClient(n: Network) {
  if (!window.ethereum) throw new Error('No browser wallet found. Install MetaMask, Coinbase Wallet or Rabby.');
  return createWalletClient({ chain: chainOf(n), transport: custom(window.ethereum) });
}

/** Ask the wallet to switch to `n`, adding the chain first when the wallet does not know it. */
export async function ensureChain(n: Network) {
  const eth = window.ethereum;
  if (!eth) throw new Error('No browser wallet found.');
  const hex = `0x${n.chainId.toString(16)}` as `0x${string}`;
  try {
    await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex }] });
  } catch (e: unknown) {
    const code = (e as { code?: number }).code;
    if (code !== 4902) throw e;
    const c = chainOf(n);
    await eth.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: hex,
          chainName: c.name,
          nativeCurrency: c.nativeCurrency,
          rpcUrls: [n.rpc],
          blockExplorerUrls: [n.explorer],
        },
      ],
    });
  }
}

export const erc20Abi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ name: 'o', type: 'address' }, { name: 's', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'v', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'faucet', stateMutability: 'nonpayable', inputs: [], outputs: [] },
] as const;

export const feedAbi = [
  {
    type: 'function',
    name: 'latestRoundData',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
] as const;

export const short = (a: Address | string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
