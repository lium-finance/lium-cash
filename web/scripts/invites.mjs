#!/usr/bin/env node
// Invite codes for LIUM cash's capped launch (R17). Uses the same Upstash Redis as the quote service.
//
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/invites.mjs issue 20
//   UPSTASH_REDIS_REST_URL=... UPSTASH_REDIS_REST_TOKEN=... node scripts/invites.mjs list
//
// `issue N` creates N new codes (LIUM-XXXX-XXXX) marked "issued" and prints them. `list` prints every code with
// the wallet it is bound to, or "unused". Codes are never overwritten (SET NX).
import { randomBytes } from 'node:crypto';

const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL; // KV_* = Vercel integration names
const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
if (!url || !token) {
  console.error('Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL and KV_REST_API_TOKEN).');
  process.exit(1);
}

async function redis(...command) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(body.error || `HTTP ${res.status}`);
  return body.result;
}

// No 0/O/1/I, so codes read cleanly aloud and on paper.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function code() {
  const b = randomBytes(8);
  const s = Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join('');
  return `LIUM-${s.slice(0, 4)}-${s.slice(4)}`;
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'issue') {
  const n = Number(arg);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw new Error('issue N: N between 1 and 500');
  let made = 0;
  while (made < n) {
    const c = code();
    if ((await redis('SET', `invite:${c}`, 'issued', 'NX')) === 'OK') {
      console.log(c);
      made++;
    }
  }
} else if (cmd === 'list') {
  let cursor = '0';
  do {
    const [next, keys] = await redis('SCAN', cursor, 'MATCH', 'invite:*', 'COUNT', '200');
    cursor = next;
    if (keys.length) {
      const values = await redis('MGET', ...keys);
      keys.forEach((k, i) => console.log(`${k.slice(7)}\t${values[i] === 'issued' ? 'unused' : values[i]}`));
    }
  } while (cursor !== '0');
} else {
  console.error('Usage: node scripts/invites.mjs issue N | list');
  process.exit(1);
}
