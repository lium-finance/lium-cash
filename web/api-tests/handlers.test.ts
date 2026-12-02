import { afterEach, describe, expect, it, vi } from 'vitest';
import menuHandler from '../api/menu.js';
import quoteHandler from '../api/quote.js';
import { REQUEST } from './helpers.js';

const post = (body: string, headers: Record<string, string> = {}) =>
  new Request('https://lium.cash/api/quote', { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('POST /api/quote handler', () => {
  it('refuses cleanly, without signing, when the deployment has no settings', async () => {
    for (const k of ['QUOTE_CHAIN_ID', 'PLANBOOK_ADDRESS', 'QUOTE_SIGNER_KEY', 'QUOTE_RPC_URL', 'MENU_URL']) vi.stubEnv(k, '');
    const res = await quoteHandler.fetch(post(JSON.stringify(REQUEST), { 'x-vercel-ip-country': 'SG' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'quotes_unavailable', message: expect.any(String) });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 405 to GET, 400 to bad JSON and 413 to a large body', async () => {
    expect((await quoteHandler.fetch(new Request('https://lium.cash/api/quote'))).status).toBe(405);
    expect((await quoteHandler.fetch(post('{nope'))).status).toBe(400);
    expect((await quoteHandler.fetch(post('x'.repeat(3000)))).status).toBe(413);
  });
});

describe('GET /api/menu handler', () => {
  it('reports prices unavailable without MENU_URL', async () => {
    vi.stubEnv('MENU_URL', '');
    const res = await menuHandler.fetch(new Request('https://lium.cash/api/menu'));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('prices_unavailable');
  });

  it('serves the menu with its age and a stale flag', async () => {
    vi.stubEnv('MENU_URL', 'https://menu.example/menu.json');
    const generatedAt = new Date(Date.now() - 3600_000).toISOString();
    const menu = { version: 1, chainId: 8453, generatedAt, stocks: [{ symbol: 'NVDAc', address: '0xb20000000000000000000078ee7ce2fe4908108c', terms: [{ periods: 3, downBps: 4000, ratePpb: 9863014, feeBps: 0 }] }] };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(menu))));
    const res = await menuHandler.fetch(new Request('https://lium.cash/api/menu'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.stale).toBe(false);
    expect(body.ageSeconds).toBeGreaterThanOrEqual(3599);
    expect(body.menu.stocks[0].symbol).toBe('NVDAc');
  });
});
