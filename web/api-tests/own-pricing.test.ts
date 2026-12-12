import { describe, expect, it } from 'vitest';
import { basketVol, couponWeights, findOnchainBasket, OWN_BASKETS, OWN_SETTINGS, OWN_TOKENS, ownTerms, ownTokens, priceBasket } from '../api/_lib/own-pricing.js';

const THOUSAND = 100_000n; // $1,000 in cents

describe('LIUM cash pricing line', () => {
  // The nine numbers of the decision record (11 Dec 2026): fee and three coupons per $1,000 position.
  // Mag 7 is the record's "Megacap seven": fee $53 on the 10 December volatilities.
  it.each([
    ['calm-four', 3300n, [1767n, 1178n, 471n]],
    ['nvda-barbell', 4100n, [2263n, 1509n, 603n]],
    ['big-tech-five', 4900n, [2771n, 1848n, 739n]],
    ['mag-seven', 5300n, [3059n, 2039n, 816n]],
  ])('%s: fee and coupons on $1,000', (key, fee, coupons) => {
    const t = ownTerms(key, THOUSAND)!;
    expect(t.feeCents).toBe(fee);
    expect(t.couponCents).toEqual(coupons);
    expect(t.downCents).toBe(25_000n);
    expect(t.principalCents).toBe(75_000n);
    expect(t.payTodayCents).toBe(25_000n + fee);
    expect(t.instalmentCents).toEqual([25_000n, 25_000n, 25_000n]);
    expect(t.price.dueDays).toEqual([35, 70, 98]);
  });

  it('matches the workbook to eight places (Calm Four)', () => {
    const p = priceBasket('calm-four')!;
    expect(p.vol).toBeCloseTo(0.20972452, 8);
    expect(p.breakEven).toBeCloseTo(0.02777032, 8);
    expect(p.couponsPer1000[0]).toBeCloseTo(17.67324399, 6);
    expect(p.couponsPer1000[1]).toBeCloseTo(11.78216266, 6);
    expect(p.couponsPer1000[2]).toBeCloseTo(4.71286506, 6);
  });

  it('splits coupons 15 : 10 : 4 over days 35, 70 and 98', () => {
    const w = couponWeights([35, 70, 98]);
    expect(w[0]).toBeCloseTo(15 / 29, 12);
    expect(w[1]).toBeCloseTo(10 / 29, 12);
    expect(w[2]).toBeCloseTo(4 / 29, 12);
  });

  it('coupons total 1.23 times the break-even fee', () => {
    for (const b of OWN_BASKETS) {
      const p = priceBasket(b.key)!;
      const total = p.couponsPer1000.reduce((a, c) => a + c, 0);
      expect(total / (p.breakEven * 1000)).toBeCloseTo(OWN_SETTINGS.couponFactor, 12);
    }
  });

  it('basket volatility: one stock is its own, and correlation 1 is the average', () => {
    expect(basketVol([0.3], 0.75)).toBeCloseTo(0.3, 12);
    expect(basketVol([0.2, 0.4], 1)).toBeCloseTo(0.3, 12);
    expect(basketVol([0.2, 0.4], 0)).toBeCloseTo(Math.sqrt(0.04 + 0.16) / 2, 12);
  });

  it('scales with the position and keeps instalments in whole cents', () => {
    const t = ownTerms('big-tech-five', 33_333n)!; // $333.33
    expect(t.downCents).toBe(8_334n); // rounded up, like BasketBook.quoteDown
    expect(t.principalCents).toBe(24_999n);
    expect(t.instalmentCents).toEqual([8_333n, 8_333n, 8_333n]);
    expect(t.instalmentCents.reduce((a, x) => a + x, 0n)).toBe(t.principalCents);
    expect(t.feeCents).toBe(1_633n); // 333.33 x 4.9% = 16.333
    const uneven = ownTerms('calm-four', 10_001n)!; // principal $75.00 after a down payment of $25.01
    expect(uneven.instalmentCents.reduce((a, x) => a + x, 0n)).toBe(uneven.principalCents);
  });

  it('flat launch offer: $20 per $1,000 for every basket, same coupons', () => {
    const flat = { ...OWN_SETTINGS, flatOffer: { on: true, feePer1000: 20 } };
    for (const b of OWN_BASKETS) {
      const t = ownTerms(b.key, THOUSAND, flat)!;
      expect(t.feeCents).toBe(2_000n);
      expect(t.price.flat).toBe(true);
      expect(t.couponCents).toEqual(ownTerms(b.key, THOUSAND)!.couponCents);
    }
  });

  it('the margin is a setting', () => {
    const t = ownTerms('calm-four', THOUSAND, { ...OWN_SETTINGS, marginPer1000: 0 })!;
    expect(t.feeCents).toBe(2_800n); // break-even 27.77 rounds to 28
  });

  it('refuses an unknown basket and a ticker without a volatility', () => {
    expect(priceBasket('no-such-basket')).toBeNull();
    expect(ownTerms('calm-four', 0n)).toBeNull();
    const { KO: _ko, ...vols } = OWN_SETTINGS.vols;
    expect(priceBasket('calm-four', { ...OWN_SETTINGS, vols })).toBeNull();
  });

  it('lists Big-Tech Five and Mag 7 first: the home page shows the baskets in this order', () => {
    expect(OWN_BASKETS.map((b) => b.key)).toEqual(['big-tech-five', 'mag-seven', 'calm-four', 'nvda-barbell']);
  });

  it('finds the basket BasketBook lists by its tokens, whatever their order', () => {
    const tokens = ownTokens('big-tech-five', 8453)!;
    expect(tokens).toHaveLength(5);
    const onchain = [
      { id: 1, enabled: true, stocks: [...tokens].reverse().map((a) => a.toLowerCase()) },
      { id: 2, enabled: true, stocks: tokens.slice(0, 4) },
    ];
    expect(findOnchainBasket('big-tech-five', 8453, onchain)?.id).toBe(1);
    expect(findOnchainBasket('big-tech-five', 8453, [{ ...onchain[0], enabled: false }])).toBeNull();
    expect(findOnchainBasket('calm-four', 8453, onchain)).toBeNull();
    expect(findOnchainBasket('big-tech-five', 84532, onchain)).toBeNull(); // no tokens listed on the test network
    expect(Object.keys(OWN_TOKENS[8453])).toHaveLength(10);
  });
});
