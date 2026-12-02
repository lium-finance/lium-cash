import { describe, expect, it } from 'vitest';
import { chartGeometry } from './chart';
import { etDay, MAX_AGE, moveOver, parsePrices, planMoveToday, seriesFor, sessionOpen, sessionWord, signedPct, signedUsd, type Series } from './prices';
import { tickerOf } from './stocks';
import { pointsFor } from '../components/Price';

const open = sessionOpen('2026-12-02');
const S: Series = {
  session: '2026-12-02', prevClose: 155.38, last: 151.53,
  '1D': [[open + 300, 154.9], [open + 3600, 152.1], [open + 7200, 151.53]],
  '1W': [[open - 7 * 86400, 165.05], [open - 86400, 156.67], [open + 7200, 151.53]],
  '1M': [[open - 31 * 86400, 204.64], [open + 7200, 151.53]],
  '1Y': [[open - 365 * 86400, 177], [open + 7200, 151.53]],
};
const doc = (over: object = {}) => ({ version: 1, generatedAt: '2026-12-02T16:00:00Z', source: 'nasdaq', stocks: { NVDA: S }, ...over });
const T = Date.parse('2026-12-02T16:05:00Z') / 1000;

describe('prices.json reader', () => {
  it('reads a fresh file', () => {
    expect(parsePrices(doc(), T)?.stocks.NVDA).toEqual(S);
  });

  it('hides everything when the file is stale, the wrong version or unreadable', () => {
    expect(parsePrices(doc(), T + MAX_AGE + 3600)).toBeUndefined();
    expect(parsePrices(doc({ version: 2 }), T)).toBeUndefined();
    expect(parsePrices(null, T)).toBeUndefined();
    expect(parsePrices('<html>', T)).toBeUndefined();
  });

  it('drops a bad stock and keeps the rest', () => {
    const bad = { ...S, prevClose: 0 };
    const got = parsePrices(doc({ stocks: { NVDA: S, AAPL: bad, TSLA: { ...S, '1D': [[1, 'x']] } } }), T);
    expect(Object.keys(got!.stocks)).toEqual(['NVDA']);
  });

  it('an empty 1D (before the first session) is a normal state', () => {
    expect(parsePrices(doc({ stocks: { NVDA: { ...S, '1D': [] } } }), T)?.stocks.NVDA['1D']).toEqual([]);
  });

  it('finds a series by token symbol on both networks', () => {
    const p = parsePrices(doc({ stocks: { NVDA: S, TSLA: S, INTC: S } }), T);
    expect(seriesFor(p, 'NVDAc')).toBe(p!.stocks.NVDA);
    expect(seriesFor(p, 'tNVDAc')).toBe(p!.stocks.NVDA);
    expect(seriesFor(p, 'MSFTc')).toBeUndefined();
    expect([tickerOf('TSLAc'), tickerOf('INTCc'), tickerOf('tTSLAc')]).toEqual(['TSLA', 'INTC', 'TSLA']);
  });
});

describe('moves and labels', () => {
  it('1D is against the previous close; other ranges against their first point', () => {
    const d = moveOver(S, '1D');
    expect(d.up).toBe(false);
    expect(signedPct(d.pct)).toBe('−2.48%');
    expect(signedUsd(d.change)).toBe('−$3.85');
    expect(moveOver(S, '1W').base).toBe(165.05);
    expect(moveOver(S, '1D', 156).up).toBe(true); // the live price wins
  });

  it('zero is not negative', () => {
    expect(signedPct(-0.00001)).toBe('+0.00%');
    expect(signedUsd(-0.001)).toBe('+$0.00');
  });

  it('9:30 New York in winter and in summer', () => {
    expect(new Date(sessionOpen('2026-12-02') * 1000).toISOString()).toBe('2026-12-02T14:30:00.000Z');
    expect(new Date(sessionOpen('2026-07-01') * 1000).toISOString()).toBe('2026-07-01T13:30:00.000Z');
  });

  it('"today" only on the session day in New York', () => {
    expect(etDay(T)).toBe('2026-12-02');
    expect(sessionWord(S, T)).toBe('today');
    expect(sessionWord(S, Date.parse('2026-12-03T13:00:00Z') / 1000)).toBe('on 2 Dec'); // next morning, before the open
  });

  it("a plan's move today uses the previous close, or its own start price when it opened during the session", () => {
    expect(planMoveToday(S, 6.5994, 151.53, open - 86400, 150)).toBeCloseTo(6.5994 * (151.53 - 155.38), 6);
    expect(planMoveToday(S, 6.5994, 151.53, open + 3600, 152.1)).toBeCloseTo(6.5994 * (151.53 - 152.1), 6);
  });

  it('the chart ends on the live price', () => {
    const during = open + 7200 + 600;
    expect(pointsFor(S, '1D', 151.6, during).at(-1)).toEqual([during, 151.6]);
    expect(pointsFor(S, '1D', 151.6, open + 8 * 3600)).toEqual(S['1D']); // after the close: as published
    expect(pointsFor(S, '1W', 151.6, during).at(-1)).toEqual([open + 7200, 151.6]);
    expect(pointsFor({ ...S, '1D': [] }, '1D', 151.6, during)).toEqual([]);
  });
});

describe('chart geometry', () => {
  const frame = { width: 358, height: 100, padTop: 7, padBottom: 7, padRight: 7 };

  it('keeps the baseline on the canvas even when every price is below it', () => {
    const g = chartGeometry(S['1D'], 155.38, frame);
    expect(g.baseY).toBe(7);
    expect(g.end).toEqual({ x: 351, y: 93 });
    expect(g.line.startsWith('M0 ')).toBe(true);
    expect(g.area.endsWith('Z')).toBe(true);
  });

  it('a flat series and a lone point do not divide by zero', () => {
    const flat = chartGeometry([[1, 10], [2, 10]], 10, frame);
    expect(Number.isFinite(flat.baseY) && flat.baseY > 7 && flat.baseY < 93).toBe(true);
    const one = chartGeometry([[5, 10]], 9, frame);
    expect(one.end).not.toBeNull();
    expect(one.area).toBe('');
    expect(Number.isFinite(one.end!.x) && Number.isFinite(one.end!.y)).toBe(true);
  });

  it('an empty series still draws the baseline', () => {
    const g = chartGeometry([], 155.38, frame);
    expect(g).toMatchObject({ line: '', area: '', end: null });
    expect(Number.isFinite(g.baseY)).toBe(true);
  });

  it('1D uses the whole session for x, so a morning fills only the left part', () => {
    const g = chartGeometry(S['1D'], 155.38, { ...frame, x0: open, x1: open + 6.5 * 3600 });
    expect(g.end!.x).toBeCloseTo((7200 / (6.5 * 3600)) * 351, 1);
  });
});
