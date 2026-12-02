/** Parts per billion, PlanBook.RATE_SCALE. */
export const RATE_SCALE = 1_000_000_000n;

/**
 * The payments PlanBook will take, mirroring PlanBook._pay: each period's interest is balance × rate (rounded
 * down); every payment but the last is the level instalment, and the last is whatever is left plus its interest.
 * `instalment` comes from PlanBook.instalmentFor, so the contract stays the single source of the maths (C2).
 */
export function paymentSchedule(principal: bigint, ratePpb: bigint, periods: number, instalment: bigint): { payments: bigint[]; interest: bigint } {
  let balance = principal;
  const payments: bigint[] = [];
  let interest = 0n;
  for (let n = 1; n <= periods && balance > 0n; n++) {
    const i = (balance * ratePpb) / RATE_SCALE;
    let part: bigint;
    let amount: bigint;
    if (n >= periods) {
      part = balance;
      amount = balance + i;
    } else {
      amount = instalment;
      part = amount - i;
      if (part >= balance) {
        part = balance;
        amount = balance + i;
      }
    }
    balance -= part;
    interest += i;
    payments.push(amount);
  }
  return { payments, interest };
}
