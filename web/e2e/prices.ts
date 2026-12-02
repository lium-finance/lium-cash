import type { Page } from '@playwright/test';

/** Unix seconds of 9:30 New York on a YYYY-MM-DD date. */
export function sessionOpen(day: string): number {
  for (const off of ['-05:00', '-04:00']) {
    const t = Date.parse(`${day}T09:30:00${off}`) / 1000;
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(t * 1000));
    if (hm === '09:30') return t;
  }
  throw new Error('no 9:30');
}

export const todayET = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/** A deterministic wiggle: the same chart on every run. */
function walk(seed: number, n: number, start: number, drift: number, vol: number): number[] {
  let x = start;
  let s = seed;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    s = (s * 16807) % 2147483647;
    x *= 1 + drift + vol * ((s / 2147483647) - 0.5);
    out.push(Math.round(x * 100) / 100);
  }
  return out;
}

/** prices.json for NVDA (down today), AAPL (up), TSLA (up), with the session today, three hours in. */
export function pricesFixture(day = todayET()) {
  const open = sessionOpen(day);
  const stock = (seed: number, prev: number, drift: number) => {
    const intraday = walk(seed, 37, prev, drift, 0.004).map((p, i) => [open + 300 * (i + 1), p]);
    const daily = (days: number, step: number) => walk(seed + 7, days, prev * 0.9, 0.001, 0.03).map((p, i) => [open - (days - i) * step, p]);
    const last = intraday[intraday.length - 1];
    return {
      session: day, prevClose: prev, last: last[1], '1D': intraday,
      '1W': [...daily(6, 86400), last], '1M': [...daily(22, 86400), last], '1Y': [...daily(126, 2 * 86400), last],
    };
  };
  return {
    version: 1, generatedAt: new Date().toISOString(), source: 'fixture',
    stocks: { NVDA: stock(11, 155.38, -0.0008), AAPL: stock(23, 350.1, 0.0004), TSLA: stock(37, 413.73, 0.0006) },
  };
}

/** Serves the fixture instead of the published prices.json, and freezes the page clock at 12:30 New York. */
export async function usePricesFixture(page: Page) {
  const day = todayET();
  await page.clock.setFixedTime(new Date((sessionOpen(day) + 3 * 3600) * 1000));
  await page.route('**/lium-cash/prices.json', (route) => route.fulfill({ json: pricesFixture(day), headers: { 'access-control-allow-origin': '*' } }));
}
