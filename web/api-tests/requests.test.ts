import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from '../api/_lib/redis.js';
import { existingBasket, handleRequest, parseRequest, REQUEST_TICKERS } from '../api/_lib/requests.js';
import menuHandler from '../api/menu.js';

/** Upstash's commands that the requests use, over maps. */
function store() {
  const keys = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const hash = (k: string) => hashes.get(k) ?? hashes.set(k, new Map()).get(k)!;
  const redis: Redis = {
    async cmd<T>(...a: (string | number)[]) {
      const [op, k, f, v] = a.map(String);
      if (op === 'SET') {
        if (a.includes('NX') && keys.has(k)) return null as T;
        keys.set(k, f);
        return 'OK' as T;
      }
      if (op === 'HINCRBY') { hash(k).set(f, String(Number(hash(k).get(f) ?? 0) + Number(v))); return Number(hash(k).get(f)) as T; }
      if (op === 'HSETNX') { if (hash(k).has(f)) return 0 as T; hash(k).set(f, v); return 1 as T; }
      if (op === 'HGET') return (hash(k).get(f) ?? null) as T;
      throw new Error(`the test store does not know ${op}`);
    },
  };
  return { redis, keys, hash };
}

const MIX = { tickers: ['NVDA', 'AAPL', 'TSLA'], amountUsd: 250 };

describe('basket requests', () => {
  it('offers the ten stock tokens LIUM cash baskets can hold', () => {
    expect(REQUEST_TICKERS).toHaveLength(10);
    expect(REQUEST_TICKERS).toEqual(expect.arrayContaining(['AAPL', 'NVDA', 'BRK.B', 'KO']));
  });

  it('takes 2 to 7 known tickers, each once, and an amount in $50 steps from $50 to $1,000', () => {
    expect(parseRequest(MIX)).toEqual({ tickers: ['AAPL', 'NVDA', 'TSLA'], amountUsd: 250 });
    for (const bad of [
      null, 'x', {}, { ...MIX, tickers: ['AAPL'] }, { ...MIX, tickers: REQUEST_TICKERS.slice(0, 8) }, { ...MIX, tickers: ['AAPL', 'AAPL'] },
      { ...MIX, tickers: ['AAPL', 'GME'] }, { ...MIX, tickers: ['AAPL', 7] }, { ...MIX, amountUsd: 25 }, { ...MIX, amountUsd: 1050 },
      { ...MIX, amountUsd: 275 }, { ...MIX, amountUsd: '250' }, { tickers: MIX.tickers },
    ]) expect(parseRequest(bad)).toBeNull();
  });

  it('knows a mix that is already a basket, in any order', () => {
    expect(existingBasket(['META', 'AAPL', 'AMZN', 'GOOGL', 'MSFT'])?.key).toBe('big-tech-five');
    expect(existingBasket(['AAPL', 'NVDA'])).toBeNull();
  });

  it('stores a new mix as pending, and counts a caller once per mix', async () => {
    const s = store();
    expect(await handleRequest(MIX, 'caller-1', s.redis)).toEqual({ status: 200, body: { ok: true, mix: 'AAPL,NVDA,TSLA', state: 'pending' } });
    expect(s.hash('basket-requests').get('AAPL,NVDA,TSLA')).toBe('1');
    expect(s.hash('basket-request-amounts').get('AAPL,NVDA,TSLA')).toBe('250');
    expect(s.hash('basket-request-status').get('AAPL,NVDA,TSLA')).toBe('pending');

    // The same caller a minute later: accepted, not counted twice.
    s.keys.delete('basket-request-rate:caller-1');
    expect((await handleRequest({ ...MIX, amountUsd: 1000 }, 'caller-1', s.redis)).status).toBe(200);
    expect(s.hash('basket-requests').get('AAPL,NVDA,TSLA')).toBe('1');

    // Another caller, the same mix in another order: counted, and the amounts add up.
    expect((await handleRequest({ tickers: ['TSLA', 'NVDA', 'AAPL'], amountUsd: 100 }, 'caller-2', s.redis)).status).toBe(200);
    expect(s.hash('basket-requests').get('AAPL,NVDA,TSLA')).toBe('2');
    expect(s.hash('basket-request-amounts').get('AAPL,NVDA,TSLA')).toBe('350');
  });

  it('allows one request a minute per caller, and writes nothing for the second', async () => {
    const s = store();
    await handleRequest(MIX, 'caller-1', s.redis);
    const again = await handleRequest({ tickers: ['KO', 'MCD'], amountUsd: 50 }, 'caller-1', s.redis);
    expect(again.status).toBe(429);
    expect(s.hash('basket-requests').has('KO,MCD')).toBe(false);
  });

  it('refuses a bad request and a mix that is already listed without touching the store', async () => {
    const s = store();
    expect((await handleRequest({ tickers: ['AAPL'], amountUsd: 250 }, 'c', s.redis)).status).toBe(400);
    const listed = await handleRequest({ tickers: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META'], amountUsd: 250 }, 'c', s.redis);
    expect(listed).toMatchObject({ status: 409, body: { error: 'already_listed', basket: 'big-tech-five' } });
    expect(s.keys.size).toBe(0);
  });

  it("reports the team's decision once there is one, and never changes it", async () => {
    const s = store();
    s.hash('basket-request-status').set('AAPL,NVDA,TSLA', 'approved');
    expect(await handleRequest(MIX, 'caller-1', s.redis)).toMatchObject({ status: 200, body: { state: 'approved' } });
    expect(s.hash('basket-request-status').get('AAPL,NVDA,TSLA')).toBe('approved');
  });
});

describe('POST /api/menu: the request route, served by the menu function', () => {
  afterEach(() => vi.unstubAllEnvs());
  const post = (body: string) => new Request('https://lium.cash/api/menu', { method: 'POST', body, headers: { 'content-type': 'application/json' } });

  it('answers 405 to PUT, and 503 to POST while no store is set', async () => {
    for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN']) vi.stubEnv(k, '');
    expect((await menuHandler.fetch(new Request('https://lium.cash/api/menu', { method: 'PUT' }))).status).toBe(405);
    expect((await menuHandler.fetch(post(JSON.stringify(MIX)))).status).toBe(503);
  });

  it('answers 400 to bad JSON and 413 to a large body', async () => {
    vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.example');
    vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'test-token');
    expect((await menuHandler.fetch(post('{nope'))).status).toBe(400);
    expect((await menuHandler.fetch(post('x'.repeat(2000)))).status).toBe(413);
  });
});
