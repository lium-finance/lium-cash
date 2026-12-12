import { OWN_SETTINGS, ownTerms, type OwnSettings } from './own-pricing.js';

/**
 * "What happens if": the dollars each party ends with when a LIUM cash basket plan stops under the keep rule, and
 * when it is paid to the end, after the basket's price has moved. Arithmetic on the pricing rule only: it reads no
 * chain and no price feed, so it works while the market is closed. Figures, not advice.
 */
export interface WhatIfInput {
  /** Basket key, for example "big-tech-five". */
  basket: string;
  /** Size of the position in dollars. */
  amountUsd: number;
  /** How far the basket's price has moved since the plan opened, in percent. -20 is a fall of 20%. */
  priceChangePct: number;
  /** Instalments paid before stopping. 0 means only the down payment was paid. */
  paymentsMade: number;
}

export interface WhatIf {
  rule: 'keep';
  basket: { key: string; name: string };
  positionUsd: number;
  priceChangePct: number;
  paymentsMade: number;
  /** The plan stops now. Null when every instalment is already paid. */
  ifStopped: {
    customer: { paidInUsd: number; shareKeptPct: number; tokensKeptUsd: number; netUsd: number };
    funder: { putInUsd: number; instalmentsBackUsd: number; couponsUsd: number; tokensUsd: number; netUsd: number };
    lium: { feeUsd: number; couponsPaidUsd: number; netUsd: number };
  } | null;
  /** Every instalment is paid and the price change still holds at the end. */
  ifPaidToTheEnd: {
    customer: { paidInUsd: number; tokensUsd: number; netUsd: number };
    funder: { couponsUsd: number; netUsd: number };
    lium: { feeUsd: number; couponsPaidUsd: number; netUsd: number };
  };
  notes: string[];
}

const usd = (cents: number) => Math.round(cents) / 100;
const sum = (xs: bigint[]) => Number(xs.reduce((a, x) => a + x, 0n));

/** Null when the basket is unknown or an input is out of range. */
export function whatIf(input: WhatIfInput, s: OwnSettings = OWN_SETTINGS): WhatIf | null {
  const { amountUsd, priceChangePct, paymentsMade } = input;
  if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > 1_000_000) return null;
  if (!Number.isFinite(priceChangePct) || priceChangePct < -100 || priceChangePct > 1000) return null;
  const terms = ownTerms(input.basket, BigInt(Math.round(amountUsd * 100)), s);
  if (!terms) return null;
  const n = terms.instalmentCents.length;
  if (!Number.isInteger(paymentsMade) || paymentsMade < 0 || paymentsMade > n) return null;

  const position = Number(terms.positionCents);
  const worth = 1 + priceChangePct / 100;
  const fee = Number(terms.feeCents);
  const allCoupons = sum(terms.couponCents);

  let ifStopped: WhatIf['ifStopped'] = null;
  if (paymentsMade < n) {
    const paidInstalments = sum(terms.instalmentCents.slice(0, paymentsMade));
    const paidFor = Number(terms.downCents) + paidInstalments;
    const kept = (position * worth * paidFor) / position;
    const unpaidTokens = position * worth - kept;
    // The coupon of every paid instalment, and of the period the plan stops in. Later coupons return to LIUM.
    const coupons = sum(terms.couponCents.slice(0, paymentsMade + 1));
    const principal = Number(terms.principalCents);
    ifStopped = {
      customer: {
        paidInUsd: usd(paidFor + fee),
        shareKeptPct: Math.round((paidFor / position) * 10_000) / 100,
        tokensKeptUsd: usd(kept),
        netUsd: usd(kept - paidFor - fee),
      },
      funder: {
        putInUsd: usd(principal),
        instalmentsBackUsd: usd(paidInstalments),
        couponsUsd: usd(coupons),
        tokensUsd: usd(unpaidTokens),
        netUsd: usd(paidInstalments + coupons + unpaidTokens - principal),
      },
      lium: { feeUsd: usd(fee), couponsPaidUsd: usd(coupons), netUsd: usd(fee - coupons) },
    };
  }

  return {
    rule: 'keep',
    basket: { key: terms.price.basket.key, name: terms.price.basket.name },
    positionUsd: usd(position),
    priceChangePct,
    paymentsMade,
    ifStopped,
    ifPaidToTheEnd: {
      customer: { paidInUsd: usd(position + fee), tokensUsd: usd(position * worth), netUsd: usd(position * worth - position - fee) },
      funder: { couponsUsd: usd(allCoupons), netUsd: usd(allCoupons) },
      lium: { feeUsd: usd(fee), couponsPaidUsd: usd(allCoupons), netUsd: usd(fee - allCoupons) },
    },
    notes: [
      'Keep rule: a customer who stops keeps the tokens already paid for and owes nothing more. The unpaid tokens go to the funder.',
      'There is no interest. The fee is the only cost to the customer.',
      'At launch LIUM is both the funder and the platform.',
      `Prices use the volatility table of ${s.volsAsOf}. The price change is the one you gave; no live price was read.`,
      'These are figures, not advice. Stock tokens are not shares. Not offered in the United States or the United Kingdom.',
    ],
  };
}
