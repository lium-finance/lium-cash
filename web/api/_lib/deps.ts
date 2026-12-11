import { createPublicClient, http, type PublicClient } from 'viem';
import { base, baseSepolia } from 'viem/chains';
import { basketBookReader, basketSigner, type BasketQuoteDeps } from './basket.js';
import { planBookReader } from './chain.js';
import { BASE_MAINNET, ConfigError, loadConfig } from './config.js';
import { upstashInvites } from './invites.js';
import { fetchMenu } from './menu.js';
import type { QuoteDeps } from './quote.js';
import { envSigner, randomNonce } from './signer.js';
import { easVerifier } from './verifications.js';

/** Builds the production dependencies from the environment. Throws ConfigError when anything is missing. */
export function productionDeps(env: Record<string, string | undefined> = process.env): QuoteDeps {
  const config = loadConfig(env);
  const chain = config.chainId === BASE_MAINNET ? base : baseSepolia;
  const client = createPublicClient({ chain, transport: http(config.rpcUrl, { timeout: 8000 }) }) as PublicClient;
  const now = () => Math.floor(Date.now() / 1000);
  const invites = config.upstash ? upstashInvites(config.upstash.url, config.upstash.token) : null;
  if (config.requireInvite && !invites) throw new ConfigError('invite store missing');
  return {
    config,
    book: planBookReader(client, config.planBook),
    verifier: config.requireVerifications ? easVerifier(client, config.chainId, now) : null,
    invites: config.requireInvite ? invites : null,
    loadMenu: () => fetchMenu(config.menuUrl),
    signer: envSigner(config.signerKey, config.chainId, config.planBook),
    now,
    randomNonce,
    log: (event, detail) => console.log(JSON.stringify({ service: 'quote', event, ...detail })),
  };
}

/**
 * The same dependencies for basket quotes, without the menu. `book` is null while OWN_BASKET_BOOK_ADDRESS is not
 * set: every basket then answers not_open_yet.
 */
export function productionBasketDeps(env: Record<string, string | undefined> = process.env): BasketQuoteDeps {
  const { config, verifier, invites, now, randomNonce } = productionDeps(env);
  const { basketBook } = config;
  const chain = config.chainId === BASE_MAINNET ? base : baseSepolia;
  const client = createPublicClient({ chain, transport: http(config.rpcUrl, { timeout: 8000 }) }) as PublicClient;
  return {
    config,
    verifier,
    invites,
    now,
    randomNonce,
    book: basketBook
      ? { address: basketBook, reader: basketBookReader(client, basketBook), signer: basketSigner(config.signerKey, config.chainId, basketBook) }
      : null,
    log: (event, detail) => console.log(JSON.stringify({ service: 'basket-quote', event, ...detail })),
  };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}
