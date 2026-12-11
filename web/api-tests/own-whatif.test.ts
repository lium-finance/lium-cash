import { describe, expect, it } from 'vitest';
import { whatIf } from '../api/_lib/own-whatif.js';

describe('what happens if (keep rule)', () => {
  // The design record's case (real-design, page 30): Big-Tech Five, $1,000, down 21.5% by day 35, the buyer stops.
  it('matches the design record: stop after a 21.5% fall with only the down payment paid', () => {
    const r = whatIf({ basket: 'big-tech-five', amountUsd: 1000, priceChangePct: -21.5, paymentsMade: 0 })!;
    const s = r.ifStopped!;
    expect(s.customer).toEqual({ paidInUsd: 299, shareKeptPct: 25, tokensKeptUsd: 196.25, netUsd: -102.75 });
    expect(s.funder).toEqual({ putInUsd: 750, instalmentsBackUsd: 0, couponsUsd: 27.71, tokensUsd: 588.75, netUsd: -133.54 });
    expect(s.lium).toEqual({ feeUsd: 49, couponsPaidUsd: 27.71, netUsd: 21.29 });
    // Everyone together carries the market move on the whole position, nothing more and nothing less.
    expect(s.customer.netUsd + s.funder.netUsd + s.lium.netUsd).toBeCloseTo(-215, 2);
  });

  it('Calm Four bad month: LIUM keeps the fee less the first coupon', () => {
    const r = whatIf({ basket: 'calm-four', amountUsd: 1000, priceChangePct: -10, paymentsMade: 0 })!;
    expect(r.ifStopped!.lium.netUsd).toBe(15.33); // 33 - 17.67
  });

  it('stopping later keeps more, and pays the coupon of the period in progress', () => {
    const r = whatIf({ basket: 'big-tech-five', amountUsd: 1000, priceChangePct: -30, paymentsMade: 2 })!;
    const s = r.ifStopped!;
    expect(s.customer.shareKeptPct).toBe(75);
    expect(s.customer.paidInUsd).toBe(799);
    expect(s.customer.tokensKeptUsd).toBe(525);
    expect(s.funder.couponsUsd).toBe(53.58); // all three: two paid instalments and the period in progress
    expect(s.funder.netUsd).toBe(-21.42); // 500 back + 53.58 + 175 of tokens - 750
    expect(s.customer.netUsd + s.funder.netUsd + s.lium.netUsd).toBeCloseTo(-300, 2);
  });

  it('paid to the end: the customer has every token and paid the position plus the fee', () => {
    const r = whatIf({ basket: 'nvda-barbell', amountUsd: 500, priceChangePct: 12, paymentsMade: 3 })!;
    expect(r.ifStopped).toBeNull();
    expect(r.ifPaidToTheEnd.customer).toEqual({ paidInUsd: 520.5, tokensUsd: 560, netUsd: 39.5 });
    expect(r.ifPaidToTheEnd.funder.netUsd).toBe(21.87); // 11.31 + 7.54 + 3.02, each coupon rounded to a cent
    expect(r.ifPaidToTheEnd.lium.netUsd).toBe(-1.37); // fee 20.50 less coupons 21.87
  });

  it('refuses bad input', () => {
    expect(whatIf({ basket: 'nope', amountUsd: 1000, priceChangePct: 0, paymentsMade: 0 })).toBeNull();
    expect(whatIf({ basket: 'calm-four', amountUsd: 0, priceChangePct: 0, paymentsMade: 0 })).toBeNull();
    expect(whatIf({ basket: 'calm-four', amountUsd: 1000, priceChangePct: -101, paymentsMade: 0 })).toBeNull();
    expect(whatIf({ basket: 'calm-four', amountUsd: 1000, priceChangePct: 0, paymentsMade: 4 })).toBeNull();
    expect(whatIf({ basket: 'calm-four', amountUsd: 1000, priceChangePct: 0, paymentsMade: 1.5 })).toBeNull();
  });
});
