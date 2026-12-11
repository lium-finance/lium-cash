import { describe, expect, it } from 'vitest';
import { basketSplit, legValue, lowestRate, yearlyRate } from './baskets';

describe('basket rates', () => {
  it('shows the yearly rate from the 30-day rate', () => {
    expect(yearlyRate(6_986_301)).toBe('8.5');
    expect(yearlyRate(8_219_178)).toBe('10');
    expect(yearlyRate(9_863_014)).toBe('12');
  });
  it('picks the lowest rate a basket offers', () => {
    expect(lowestRate([{ periods: 6, downBps: 2500, ratePpb: 8_219_178, feeBps: 0 }, { periods: 6, downBps: 5000, ratePpb: 6_986_301, feeBps: 0 }])).toBe(6_986_301);
  });
});

describe('basket value and walking away (BasketBook._valueOf, _close)', () => {
  const leg = { stockDecimals: 18, feedDecimals: 8 };
  it('values units at the feed price in USDC', () => {
    expect(legValue(2n * 10n ** 18n, 150n * 10n ** 8n, leg)).toBe(300_000_000n);
  });

  it('LIUM takes the same share of every stock, rounded up; the buyer keeps the rest', () => {
    const units = [10n ** 18n, 3n * 10n ** 18n];
    const values = [400_000_000n, 600_000_000n];
    const s = basketSplit(units, values, 750_000_000n);
    expect(s.value).toBe(1_000_000_000n);
    expect(s.toYou).toEqual([25n * 10n ** 16n, 75n * 10n ** 16n]);
    expect(s.worth).toBe(250_000_000n);
    expect(s.underwater).toBe(false);
    // Rounding goes LIUM's way: 1 unit owed 1/3 leaves the buyer nothing of it.
    expect(basketSplit([1n], [3n], 1n).toYou).toEqual([0n]);
  });

  it('gives the buyer nothing when what is owed covers the whole basket', () => {
    const s = basketSplit([10n ** 18n, 10n ** 18n], [100_000_000n, 100_000_000n], 200_000_000n);
    expect(s.toYou).toEqual([0n, 0n]);
    expect(s.worth).toBe(0n);
    expect(s.underwater).toBe(true);
  });
});
