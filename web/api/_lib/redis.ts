/** Upstash Redis over REST: one command per request. */
export interface Redis {
  cmd<T = unknown>(...args: (string | number)[]): Promise<T>;
}

/** The store's REST URL and token: Upstash's own names, or the Vercel integration's KV_REST_API_* names. */
export function storeFromEnv(env: Record<string, string | undefined>): { url: string; token: string } | null {
  const url = env.UPSTASH_REDIS_REST_URL?.trim() || env.KV_REST_API_URL?.trim();
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim() || env.KV_REST_API_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

export function upstash(url: string, token: string, fetchImpl: typeof fetch = fetch): Redis {
  return {
    async cmd<T>(...args: (string | number)[]) {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(args.map(String)),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`store: HTTP ${res.status}`);
      const body = (await res.json()) as { result?: T; error?: string };
      if (body.error) throw new Error(`store: ${body.error}`);
      return body.result as T;
    },
  };
}
