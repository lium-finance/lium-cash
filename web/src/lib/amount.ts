/**
 * The amount control (DT12): chips plus a typed dollar amount, clamped to the launch cap, the stock's per-plan
 * limit and the room left under the stock's cap, with a $50 minimum. Pure, so the clamp is unit-tested.
 */
export const UNITS_PER_CENT = 10_000n; // USDC has 6 decimals

export function parseCents(text: string): bigint | null {
  const m = text.replace(/,/g, '').match(/^\s*\$?\s*(\d{1,7})(?:\.(\d{1,2}))?\s*$/);
  if (!m) return null;
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'));
}

export interface Limits {
  min: bigint; // cents
  max: bigint; // cents
  reason: 'launch' | 'stock' | 'room'; // what sets the maximum
}

/**
 * The largest position the plan allows, in cents. PlanBook limits the financed part (principal = position × (1 −
 * down)): `maxPrincipal` per plan and `room` (capacityLeft) under the stock's cap, both in USDC units. The launch cap
 * limits the whole position.
 */
export function amountLimits(o: { minCents: bigint; launchMaxCents: bigint; downBps: number; maxPrincipal?: bigint; room?: bigint }): Limits {
  const financed = BigInt(10_000 - o.downBps);
  const toPosition = (principal: bigint) => (principal * 10_000n) / financed / UNITS_PER_CENT; // rounds down
  let max = o.launchMaxCents;
  let reason: Limits['reason'] = 'launch';
  if (o.maxPrincipal !== undefined && toPosition(o.maxPrincipal) < max) {
    max = toPosition(o.maxPrincipal);
    reason = 'stock';
  }
  if (o.room !== undefined && toPosition(o.room) < max) {
    max = toPosition(o.room);
    reason = 'room';
  }
  return { min: o.minCents, max, reason };
}

const dollars = (c: bigint) => {
  const whole = (c / 100n).toLocaleString('en-US');
  return c % 100n === 0n ? `$${whole}` : `$${whole}.${(c % 100n).toString().padStart(2, '0')}`;
};

/** The message under the field, or null when the amount can start a plan. */
export function amountError(cents: bigint | null, l: Limits): string | null {
  if (cents === null) return 'Enter an amount in dollars, like 250 or 250.50.';
  if (l.max < l.min) return 'This stock is full for now. Try another stock or come back later.';
  if (cents < l.min) return `The smallest plan is ${dollars(l.min)}.`;
  if (cents > l.max) {
    return l.reason === 'launch' ? `Up to ${dollars(l.max)} per plan during launch.`
      : l.reason === 'stock' ? `Up to ${dollars(l.max)} per plan for this stock.`
        : `Up to ${dollars(l.max)} for this stock right now.`;
  }
  return null;
}

/** The value to put in the field when the buyer leaves it: anything above the maximum becomes the maximum. */
export function clampCents(cents: bigint | null, l: Limits): bigint | null {
  if (cents === null || l.max < l.min) return cents;
  return cents > l.max ? l.max : cents;
}

/** Chips the buyer can actually pick. */
export function chipsWithin(chips: number[], l: Limits): number[] {
  return chips.filter((a) => BigInt(a) * 100n >= l.min && BigInt(a) * 100n <= l.max);
}
