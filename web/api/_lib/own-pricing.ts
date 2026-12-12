/**
 * LIUM cash pricing line: the fee a customer pays and the coupons LIUM's treasury pays the funder, for a basket plan.
 *
 * Source: real-design-model.xlsx, sheets "Pricing line" and "Baskets" (10 Dec 2026), and the decisions of 11 Dec 2026.
 * This file is the only place the rule lives. The quote service signs these numbers and the app shows them, so it
 * imports nothing and reads no environment.
 *
 *   break-even fee  = (slope x volatility + intercept) x unpaid share        (a share of the position)
 *   fee per $1,000  = break-even x 1,000 + margin, rounded to a whole dollar
 *   coupons, total  = coupon factor x break-even, split over the periods by (balance owed x days in the period)
 *   basket volatility: equal weights, one correlation between every pair of stocks
 */

export type Address = `0x${string}`;

export interface OwnSettings {
  /** The day the volatility table was set (ISO date). Shown next to prices; there is no automatic refresh. */
  volsAsOf: string;
  /** Yearly volatility per ticker. */
  vols: Record<string, number>;
  /** Correlation between every pair of stocks in a basket (0.75 is the stressed value; calm markets are near 0.30). */
  correlation: number;
  slope: number;
  intercept: number;
  couponFactor: number;
  /** LIUM's margin on top of the break-even fee, in dollars per $1,000 position. A placeholder, to be set. */
  marginPer1000: number;
  /** Launch offer: when on, every basket's fee is this many dollars per $1,000. Coupons do not change. */
  flatOffer: { on: boolean; feePer1000: number };
  /** Down payment, in basis points of the position. */
  downBps: number;
  /** The day of each instalment, counted from the day the plan opens. */
  dueDays: number[];
}

export const OWN_SETTINGS: OwnSettings = {
  volsAsOf: '2026-12-10',
  vols: { 'BRK.B': 0.19, KO: 0.23, MCD: 0.23, AAPL: 0.28, LLY: 0.36, MSFT: 0.39, AMZN: 0.4, GOOGL: 0.41, META: 0.46, TSLA: 0.5, NVDA: 0.61 },
  correlation: 0.75,
  slope: 0.152925733326602,
  intercept: 0.00495481395466244,
  couponFactor: 1.23038821954485,
  marginPer1000: 5,
  flatOffer: { on: false, feePer1000: 20 },
  downBps: 2500,
  dueDays: [35, 70, 98],
};

export interface OwnBasket {
  /** Stable name used in URLs and in quote requests. */
  key: string;
  name: string;
  /** Equal weights. */
  tickers: string[];
  blurb: string;
  /** Why LIUM cash made this basket, for its own page. Only the baskets that take plans have one. */
  why?: string;
}

/** In the order the home page lists them: the two baskets BasketBook sells come first. */
export const OWN_BASKETS: OwnBasket[] = [
  { key: 'big-tech-five', name: 'Big-Tech Five', tickers: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META'], blurb: 'Apple, Microsoft, Alphabet, Amazon and Meta in equal parts: five of the largest technology companies.', why: 'So you can buy the five together: one plan, one fee and one set of dates instead of five of each.' },
  { key: 'mag-seven', name: 'Mag 7', tickers: ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'NVDA', 'TSLA'], blurb: 'The Big-Tech Five plus Nvidia and Tesla in equal parts: the group often called the Magnificent Seven.', why: 'These seven are talked about as one group, and buying them one at a time means seven plans. Here it is one plan with one fee.' },
  { key: 'calm-four', name: 'Calm Four', tickers: ['BRK.B', 'KO', 'MCD', 'AAPL'], blurb: 'Four steady names.' },
  { key: 'nvda-barbell', name: 'NVDA Barbell', tickers: ['NVDA', 'BRK.B', 'KO', 'MCD', 'AAPL'], blurb: 'One fast name, four steady ones.' },
];

/** Coinbase stock tokens per chain id, by ticker. A basket can only open on a chain that lists every one of its tickers. */
export const OWN_TOKENS: Record<number, Record<string, Address>> = {
  8453: {
    AAPL: '0xb200000000000000000000C2e324d24d7eEcd1fb',
    MSFT: '0xB200000000000000000000Ab99cFa739E253872B',
    AMZN: '0xb200000000000000000000d9192b6B456483C2E8',
    GOOGL: '0xb2000000000000000000002D0BA3164cc74f58B7',
    META: '0xb2000000000000000000008bC8786B856E61707C',
    NVDA: '0xb20000000000000000000078ee7ce2fE4908108C',
    TSLA: '0xb2000000000000000000001e800a7f5189430cD0',
    'BRK.B': '0xb20000000000000000000024170488e788CBbCb4',
    KO: '0xb200000000000000000000ffef181DB6dC5ed6A3',
    MCD: '0xb200000000000000000000d2f4cf2f7DEBB244BB',
  },
};

export function ownBasket(key: string): OwnBasket | null {
  return OWN_BASKETS.find((b) => b.key === key) ?? null;
}

/** Volatility of an equal-weight basket when every pair of stocks has the same correlation. */
export function basketVol(vols: number[], correlation: number): number {
  const sum = vols.reduce((a, v) => a + v, 0);
  const squares = vols.reduce((a, v) => a + v * v, 0);
  return Math.sqrt(squares + correlation * (sum * sum - squares)) / vols.length;
}

/** Share of the coupons each period gets: the balance owed in that period times its days. Equal instalments. */
export function couponWeights(dueDays: number[]): number[] {
  const n = dueDays.length;
  const raw = dueDays.map((day, i) => ((n - i) / n) * (day - (i === 0 ? 0 : dueDays[i - 1])));
  const total = raw.reduce((a, x) => a + x, 0);
  return raw.map((x) => x / total);
}

export interface OwnPrice {
  basket: OwnBasket;
  vol: number;
  /** Break-even fee as a share of the position. */
  breakEven: number;
  /** The customer's fee in whole dollars per $1,000 position. */
  feePer1000: number;
  /** True when the flat launch offer set the fee. */
  flat: boolean;
  /** What the treasury pays the funder for each period, in dollars per $1,000 position (not rounded). */
  couponsPer1000: number[];
  dueDays: number[];
  downBps: number;
  volsAsOf: string;
}

/** The price of one basket. Null when the basket is unknown or a ticker has no volatility set. */
export function priceBasket(key: string, s: OwnSettings = OWN_SETTINGS): OwnPrice | null {
  const basket = ownBasket(key);
  if (!basket) return null;
  const vols = basket.tickers.map((t) => s.vols[t]);
  if (vols.some((v) => typeof v !== 'number' || !(v > 0))) return null;
  const vol = basketVol(vols, s.correlation);
  const breakEven = (s.slope * vol + s.intercept) * (1 - s.downBps / 10_000);
  const total = s.couponFactor * breakEven * 1000;
  return {
    basket,
    vol,
    breakEven,
    feePer1000: s.flatOffer.on ? s.flatOffer.feePer1000 : Math.round(breakEven * 1000 + s.marginPer1000),
    flat: s.flatOffer.on,
    couponsPer1000: couponWeights(s.dueDays).map((w) => total * w),
    dueDays: [...s.dueDays],
    downBps: s.downBps,
    volsAsOf: s.volsAsOf,
  };
}

export interface OwnTerms {
  price: OwnPrice;
  positionCents: bigint;
  downCents: bigint;
  /** What the funder puts in: the position less the down payment. */
  principalCents: bigint;
  feeCents: bigint;
  /** Down payment plus fee. */
  payTodayCents: bigint;
  /** Equal instalments rounded up to a cent; the last one is the exact remainder. The same rule as BasketBook. */
  instalmentCents: bigint[];
  /** The treasury's coupon for each period. */
  couponCents: bigint[];
}

/** Every dollar amount of a plan of `positionCents` in basket `key`. Null when the basket cannot be priced. */
export function ownTerms(key: string, positionCents: bigint, s: OwnSettings = OWN_SETTINGS): OwnTerms | null {
  const price = priceBasket(key, s);
  if (!price || positionCents <= 0n) return null;
  const downCents = (positionCents * BigInt(s.downBps) + 9_999n) / 10_000n;
  const principalCents = positionCents - downCents;
  const feeCents = (positionCents * BigInt(price.feePer1000) + 500n) / 1000n;
  const n = BigInt(s.dueDays.length);
  const each = (principalCents + n - 1n) / n;
  const instalmentCents: bigint[] = [];
  let left = principalCents;
  for (let i = 0; i < s.dueDays.length; i++) {
    const pay = i === s.dueDays.length - 1 || each > left ? left : each;
    instalmentCents.push(pay);
    left -= pay;
  }
  const dollars = Number(positionCents) / 100;
  const couponCents = price.couponsPer1000.map((c) => BigInt(Math.round((c * dollars) / 10)));
  return { price, positionCents, downCents, principalCents, feeCents, payTodayCents: downCents + feeCents, instalmentCents, couponCents };
}

/** A basket as BasketBook lists it: its id and its stock tokens. */
export interface OnchainBasket {
  id: number;
  enabled: boolean;
  stocks: readonly string[];
}

/** The tokens of basket `key` on `chainId`, in the basket's own order. Null when the chain lacks one of them. */
export function ownTokens(key: string, chainId: number): Address[] | null {
  const basket = ownBasket(key);
  const tokens = OWN_TOKENS[chainId];
  if (!basket || !tokens) return null;
  const out = basket.tickers.map((t) => tokens[t]);
  return out.every(Boolean) ? out : null;
}

/**
 * The BasketBook basket that holds exactly this basket's tokens and takes new plans. Null when there is none: the
 * basket is then shown as priced but not open yet.
 */
export function findOnchainBasket(key: string, chainId: number, onchain: readonly OnchainBasket[]): OnchainBasket | null {
  const want = ownTokens(key, chainId);
  if (!want) return null;
  const set = new Set(want.map((a) => a.toLowerCase()));
  return (
    onchain.find((b) => b.enabled && b.stocks.length === set.size && b.stocks.every((a) => set.has(a.toLowerCase()))) ?? null
  );
}
