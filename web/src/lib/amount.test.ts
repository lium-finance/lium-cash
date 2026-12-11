import { describe, expect, it } from 'vitest';
import { amountError, amountLimits, chipsWithin, clampCents, parseCents, startAmount } from './amount';

const base = { minCents: 5_000n, launchMaxCents: 100_000n, downBps: 2500 };

describe('amount control (DT12)', () => {
  it('parses dollars and cents', () => {
    expect(parseCents('250')).toBe(25_000n);
    expect(parseCents('$1,000.5')).toBe(100_050n);
    expect(parseCents(' 99.99 ')).toBe(9_999n);
    for (const bad of ['', 'abc', '1.234', '-5', '12345678']) expect(parseCents(bad)).toBeNull();
  });

  it('$2,500 is impossible: the launch cap holds, and leaving the field clamps it', () => {
    const l = amountLimits(base);
    expect(l).toEqual({ min: 5_000n, max: 100_000n, reason: 'launch' });
    expect(amountError(parseCents('2500'), l)).toBe('Up to $1,000 per plan during launch.');
    expect(clampCents(parseCents('2500'), l)).toBe(100_000n);
    expect(amountError(100_000n, l)).toBeNull();
  });

  it('under $50 is refused', () => {
    expect(amountError(4_999n, amountLimits(base))).toBe('The smallest plan is $50.');
  });

  it("the stock's per-plan limit caps the position through the financed part", () => {
    // 600 USDC of principal at 25% down = an $800 position
    const l = amountLimits({ ...base, maxPrincipal: 600_000_000n });
    expect(l).toMatchObject({ max: 80_000n, reason: 'stock' });
    expect(amountError(90_000n, l)).toBe('Up to $800 per plan for this stock.');
  });

  it("the room left under the stock's cap wins when it is smaller", () => {
    const l = amountLimits({ ...base, maxPrincipal: 1_000_000_000n, room: 300_000_000n });
    expect(l).toMatchObject({ max: 40_000n, reason: 'room' });
    expect(chipsWithin([100, 250, 500, 1000], l)).toEqual([100, 250]);
  });

  it('a full stock says so instead of offering an impossible range', () => {
    const l = amountLimits({ ...base, room: 0n });
    expect(amountError(10_000n, l)).toBe('This stock is full for now. Try another stock or come back later.');
    expect(chipsWithin([100, 250], l)).toEqual([]);
  });

  it('names LIUM’s funding, not the stock, when that is the limit', () => {
    const l = amountLimits({ ...base, room: 5_000_000_000n, funded: 425_000_000n });
    expect(l.reason).toBe('funds');
    expect(amountError(100_000n, l)).toMatch(/^Up to \$[\d.,]+ per plan right now\.$/);
    expect(amountError(10_000n, amountLimits({ ...base, funded: 0n }))).toBe('No new plans can start right now. Come back later.');
    expect(amountLimits({ ...base, room: 100_000_000n, funded: 425_000_000n }).reason).toBe('room');
  });

  it('starts the field at an amount a plan can start with', () => {
    const chips = [100, 250, 500, 1000];
    expect(startAmount(1000, chips, amountLimits(base))).toBe('1000');
    const l = amountLimits({ ...base, funded: 425_000_000n });
    expect(startAmount(1000, chips, l)).toBe('500');
    expect(amountError(parseCents(startAmount(1000, chips, l)), l)).toBeNull();
    const small = amountLimits({ ...base, funded: 60_000_000n });
    expect(amountError(parseCents(startAmount(1000, chips, small)), small)).toBeNull();
    expect(startAmount(1000, chips, amountLimits({ ...base, funded: 0n }))).toBe('1000');
  });
});
