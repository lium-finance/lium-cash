/** USDC units -> "$1,022.62" (nearest cent, half up), as the docs show amounts. */
export function usd(units: bigint, decimals = 6, cents = true): string {
  const scale = 10n ** BigInt(decimals);
  const c = (units * 100n + scale / 2n) / scale;
  const whole = (c / 100n).toLocaleString('en-US');
  return cents ? `$${whole}.${(c % 100n).toString().padStart(2, '0')}` : `$${whole}`;
}

/** Cents -> "$1,000" or "$250.50". */
export function usdCents(c: bigint): string {
  const whole = (c / 100n).toLocaleString('en-US');
  const frac = c % 100n;
  return frac === 0n ? `$${whole}` : `$${whole}.${frac.toString().padStart(2, '0')}`;
}

/** Stock units (decimals) -> "6.5994". */
export function units(u: bigint, decimals: number, dp = 4): string {
  const scale = 10n ** BigInt(decimals);
  const whole = u / scale;
  const frac = ((u % scale) * 10n ** BigInt(dp)) / scale;
  return `${whole.toLocaleString('en-US')}.${frac.toString().padStart(dp, '0')}`;
}

/** 8-decimal feed price -> "$153.88". */
export function price(answer: bigint, decimals = 8): string {
  return usd(answer, decimals);
}

/**
 * Unix seconds -> the reader's own time, then UTC: "17 Jan 2027, 00:15 GMT+8 (16 Jan, 16:15 UTC)". The UTC day is
 * left out when it is the reader's day too, and a reader whose clock is UTC sees the time once:
 * "16 Jan 2027, 16:15 UTC". `timeZone` names a zone other than the reader's own (tests).
 */
export function dateTime(sec: bigint | number, timeZone?: string): string {
  const d = new Date(Number(sec) * 1000);
  const time = (zone?: string) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: zone });
  const here = `${date(sec, timeZone)}, ${time(timeZone)}`;
  const utc = `${date(sec, 'UTC')}, ${time('UTC')}`;
  if (here === utc) return `${utc} UTC`;
  const zone = new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value ?? 'your time';
  const utcDay = date(sec, timeZone) === date(sec, 'UTC') ? '' : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}, `;
  return `${here} ${zone} (${utcDay}${time('UTC')} UTC)`;
}

/** Unix seconds -> "27 Dec 2026": the day on the reader's own calendar. `timeZone` names another zone ('UTC' for a calendar date). */
export function date(sec: bigint | number, timeZone?: string): string {
  return new Date(Number(sec) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone });
}

/** Seconds -> "30 days" / "1 hour" / "10 minutes". */
export function duration(sec: number): string {
  if (sec % 86400 === 0) return `${sec / 86400} day${sec === 86400 ? '' : 's'}`;
  if (sec % 3600 === 0) return `${sec / 3600} hour${sec === 3600 ? '' : 's'}`;
  return `${Math.round(sec / 60)} minutes`;
}

export function short(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

/** Seconds left -> "2 days left" / "5 hours left" / "8 minutes left" (grace countdown, no seconds). */
export function timeLeft(sec: number): string {
  if (sec <= 0) return 'ended';
  if (sec >= 2 * 86400) return `${Math.floor(sec / 86400)} days left`;
  if (sec >= 2 * 3600) return `${Math.floor(sec / 3600)} hours left`;
  const m = Math.max(1, Math.ceil(sec / 60));
  return `${m} minute${m === 1 ? '' : 's'} left`;
}
