import { afterEach, describe, expect, it, vi } from 'vitest';
import handler from '../api/faucet.js';
import { DRIP_ETH, DRIP_USDC, ETH_ENOUGH, faucetConfig, parseFaucetRequest, planDrip, USDC_ENOUGH } from '../api/_lib/faucet.js';

const KEY = `0x${'11'.repeat(32)}`;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('what the faucet sends', () => {
  it('sends 2,000 test USDC and a little ETH to an empty wallet', () => {
    expect(planDrip({ usdc: 0n, eth: 0n })).toEqual({ usdc: DRIP_USDC, eth: DRIP_ETH });
  });
  it('tops up only what is missing, and nothing to a wallet that has enough', () => {
    expect(planDrip({ usdc: USDC_ENOUGH, eth: 0n })).toEqual({ usdc: 0n, eth: DRIP_ETH });
    expect(planDrip({ usdc: 0n, eth: ETH_ENOUGH })).toEqual({ usdc: DRIP_USDC, eth: 0n });
    expect(planDrip({ usdc: USDC_ENOUGH, eth: ETH_ENOUGH })).toEqual({ usdc: 0n, eth: 0n });
  });
});

describe('faucet config', () => {
  it('is on only on Base Sepolia with a well-formed key', () => {
    expect(faucetConfig({ FAUCET_KEY: KEY, QUOTE_CHAIN_ID: '84532' })).not.toBeNull();
    expect(faucetConfig({ FAUCET_KEY: KEY, QUOTE_CHAIN_ID: '8453' })).toBeNull();
    expect(faucetConfig({ FAUCET_KEY: '0x1234', QUOTE_CHAIN_ID: '84532' })).toBeNull();
    expect(faucetConfig({ QUOTE_CHAIN_ID: '84532' })).toBeNull();
  });
  it('reads a checksummed address from the request', () => {
    expect(parseFaucetRequest({ address: '0x83b27f929b5d92817621d3e48aded96d8297966e' })).toBe('0x83b27f929B5D92817621d3E48aDed96D8297966E');
    expect(parseFaucetRequest({ address: 'nope' })).toBeNull();
    expect(parseFaucetRequest(null)).toBeNull();
  });
});

describe('/api/faucet', () => {
  const post = (body: unknown) => handler.fetch(new Request('http://x/api/faucet', { method: 'POST', body: JSON.stringify(body) }));

  it('says it is off, and refuses, without a key or on mainnet', async () => {
    vi.stubEnv('FAUCET_KEY', KEY);
    vi.stubEnv('QUOTE_CHAIN_ID', '8453');
    expect(await (await handler.fetch(new Request('http://x/api/faucet'))).json()).toEqual({ enabled: false });
    expect((await post({ address: '0x83b27f929B5D92817621d3E48aDed96D8297966E' })).status).toBe(503);
  });

  it('refuses a bad address before touching the chain', async () => {
    vi.stubEnv('FAUCET_KEY', KEY);
    vi.stubEnv('QUOTE_CHAIN_ID', '84532');
    vi.stubEnv('KV_REST_API_URL', '');
    vi.stubEnv('UPSTASH_REDIS_REST_URL', '');
    expect((await post({ address: '0xnope' })).status).toBe(400);
  });
});
