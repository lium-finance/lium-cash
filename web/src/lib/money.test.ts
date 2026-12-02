import { describe, expect, it } from 'vitest';
import { paymentSchedule } from '../../api/_lib/schedule';
import { instalmentFor } from '../../api-tests/helpers';
import { usd } from './format';
import { isFinalPayment, leftToPay, nextPayment, paidIn, payoffAmount, walkAwaySplit } from './plans';

const RATE = 9_863_014n; // 12% APR per 30 days, PlanBook ppb
const usdc = (d: number) => BigInt(Math.round(d * 1e6));

describe('money maths match PlanBook', () => {
  it('$1,000 Pay in 6 at 25% down: $129.36 x5, $129.30 last, $1,026.10 in all (Sepolia, 2 Dec)', () => {
    const principal = usdc(750);
    const inst = instalmentFor(principal, RATE, 6n);
    expect(inst).toBe(usdc(129.36));
    const s = paymentSchedule(principal, RATE, 6, inst);
    const LAST = 129_300_706n; // the exact remainder; shown as $129.30
    expect(s.payments).toEqual([...Array(5).fill(usdc(129.36)), LAST]);
    const total = usdc(250) + s.payments.reduce((a, b) => a + b, 0n);
    expect(total).toBe(1_026_100_706n);
    expect([usd(LAST), usd(total)]).toEqual(['$129.30', '$1,026.10']);
  });

  it('the schedule always repays the principal exactly, for every term the menu can offer', () => {
    for (const periods of [1, 2, 3, 6]) {
      for (const principal of [usdc(37.5), usdc(500), usdc(650), usdc(999.99)]) {
        const inst = instalmentFor(principal, RATE, BigInt(periods));
        const s = paymentSchedule(principal, RATE, periods, inst);
        expect(s.payments).toHaveLength(periods);
        expect(s.payments.reduce((a, b) => a + b, 0n)).toBe(principal + s.interest);
        expect(s.payments.slice(0, -1).every((p) => p === inst)).toBe(true);
        expect(s.payments[periods - 1]).toBeLessThanOrEqual(inst);
      }
    }
  });

  const plan = (paid: number) => {
    const principal = usdc(750);
    const inst = instalmentFor(principal, RATE, 6n);
    let balance = principal;
    for (let n = 0; n < paid; n++) balance -= inst - (balance * RATE) / 1_000_000_000n;
    return { principal, instalment: inst, balance, ratePpb: Number(RATE), paid, periods: 6, down: usdc(250), fee: 0n };
  };

  it('nextPayment is the level instalment, then the remainder on the last', () => {
    expect(nextPayment(plan(0))).toBe(usdc(129.36));
    expect(nextPayment(plan(5))).toBe(129_300_706n);
  });

  it('left to pay plus paid in is the plan total at every step', () => {
    for (let paid = 0; paid <= 5; paid++) {
      const p = plan(paid);
      expect(paidIn(p) + leftToPay(p)).toBe(1_026_100_706n);
    }
    expect(leftToPay({ ...plan(5), balance: 0n })).toBe(0n);
  });

  it('the final payment is the sixth, and only the sixth', () => {
    expect([0, 1, 2, 3, 4, 5].map((n) => isFinalPayment(plan(n)))).toEqual([false, false, false, false, false, true]);
  });

  it('paying off costs the balance plus one period of interest', () => {
    const p = plan(2);
    expect(payoffAmount(p)).toBe(p.balance + (p.balance * RATE) / 1_000_000_000n);
    expect(payoffAmount(p)).toBeLessThan(leftToPay(p));
  });
});

describe('walk-away split', () => {
  const p = { units: 6_599_400_000_000_000_000n, stockDecimals: 18, feedDecimals: 8 }; // 6.5994 NVDAc

  it('LIUM takes stock worth what is owed (rounded up); the buyer keeps the rest', () => {
    const px = 151_53_000_000n; // $151.53
    const s = walkAwaySplit(p, usdc(656.5), px);
    expect(s.toLium + s.toYou).toBe(p.units);
    expect((s.toLium * px) / 10n ** 20n).toBeGreaterThanOrEqual(usdc(656.5)); // covers the debt
    expect(s.underwater).toBe(false);
    expect(Number(s.worth) / 1e6).toBeCloseTo(1000.03 - 656.5, 0);
  });

  it('when the stock is worth less than owed, the buyer gets nothing back and owes nothing more', () => {
    const s = walkAwaySplit(p, usdc(656.5), 90_00_000_000n); // $90: 6.5994 x 90 = $593.95 < $656.50
    expect(s).toMatchObject({ toLium: p.units, toYou: 0n, worth: 0n, underwater: true });
  });
});

describe('Builder Code (ERC-8021)', () => {
  it('turns a bc_ code into the schema-0 suffix and ignores anything else', async () => {
    const { builderSuffix } = await import('./tx');
    const s = builderSuffix('bc_abc123')!;
    expect(s.startsWith('0x' + Buffer.from('bc_abc123').toString('hex'))).toBe(true);
    expect(s.endsWith('80218021802180218021802180218021')).toBe(true); // the ERC-8021 marker
    expect(builderSuffix('')).toBeUndefined();
    expect(builderSuffix('not a code')).toBeUndefined();
  });
});
