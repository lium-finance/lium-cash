import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, getAddress, type Address, type Hex } from 'viem';
import { ownTerms, ownTokens } from '../../api/_lib/own-pricing';
import { BASKET_STATUS, basketBookClientAbi } from './abi';
import type { Limits } from './amount';
import {
  availability, AVAILABILITY_LABEL, basketAmountError, BUSY_TEXT, closedHoursNote, closedReason, fundedPrincipal, lowestRate, openErrorText, openPlanArgs, ownBasketOf, ownedPercent,
  paidSoFar, planErrorText, planPercent, planSchedule, quoteProblem, sendTokensCalls, sendTokensLine, setupSteps, stopNow, tickerFor, waitsForFeed, wholeDollars, yearlyRate, type OwnQuoteResponse,
} from './baskets';
import { feeLine, type TxCall } from './tx';
import { amountLimits } from './amount';

const U = 1_000_000n; // one USDC
const DAY = 86_400;

describe('basket amounts are whole dollars', () => {
  const limits: Limits = { min: 5_000n, max: 100_000n, reason: 'launch' };

  it('refuses cents and keeps the other amount rules', () => {
    expect(basketAmountError(33_333n, limits)).toBe('Enter a whole-dollar amount, like 250.');
    expect(basketAmountError(null, limits)).toBe('Enter a whole-dollar amount, like 250.');
    expect(basketAmountError(25_000n, limits)).toBeNull();
    expect(basketAmountError(4_900n, limits)).toBe('The smallest plan is $50.');
    expect(basketAmountError(100_100n, limits)).toBe('Up to $1,000 per plan during launch.');
  });

  it('rounds the largest amount down to a whole dollar', () => {
    expect(wholeDollars({ min: 5_000n, max: 33_333n, reason: 'funds' })).toEqual({ min: 5_000n, max: 33_300n, reason: 'funds' });
  });

  it('gives a down payment BasketBook takes in whole cents, which an amount with cents does not', () => {
    // BasketBook.quoteDown: principal * downBps / (10,000 - downBps), rounded up, in USDC units (a millionth of a dollar).
    const taken = (cents: bigint) => (ownTerms('big-tech-five', cents)!.principalCents * 10_000n * 2_500n + 7_499n) / 7_500n;
    for (const dollars of [50n, 51n, 99n, 100n, 333n, 1_000n]) {
      expect(taken(dollars * 100n)).toBe(ownTerms('big-tech-five', dollars * 100n)!.downCents * 10_000n);
    }
    expect(taken(33_333n)).not.toBe(ownTerms('big-tech-five', 33_333n)!.downCents * 10_000n);
  });
});

describe('the largest plan the treasury can fund counts the coupons it also pays', () => {
  // What the treasury puts into a plan: the financed part and the three coupons, as the quote service works them out.
  const fromTreasury = (key: string, cents: bigint) => {
    const t = ownTerms(key, cents)!;
    return (t.principalCents + t.couponCents.reduce((a, b) => a + b, 0n)) * 10_000n;
  };
  const largest = (key: string, funded: bigint) => {
    const price = ownTerms(key, 100_000n)!.price;
    return wholeDollars(amountLimits({ minCents: 5_000n, launchMaxCents: 100_000n, downBps: price.downBps, funded: fundedPrincipal(funded, price) })).max;
  };

  it.each([['big-tech-five', 250n * U, 31_100n], ['mag-seven', 250n * U, 30_800n], ['big-tech-five', 169_640_000n, 21_100n]])(
    '%s with %s USDC units to spend: %s cents', (key, funded, max) => {
      expect(largest(key, funded)).toBe(max);
      expect(fromTreasury(key, max)).toBeLessThanOrEqual(funded); // this plan can be funded
      expect(fromTreasury(key, max + 100n)).toBeGreaterThan(funded); // one dollar more cannot
    });

  it('never offers a plan the treasury cannot fund, whatever it holds', () => {
    for (let funded = 40n * U; funded < 900n * U; funded += 7_370_000n) {
      for (const key of ['big-tech-five', 'mag-seven']) {
        const max = largest(key, funded);
        if (max >= 5_000n) expect(fromTreasury(key, max)).toBeLessThanOrEqual(funded);
      }
    }
    expect(fundedPrincipal(20_000n, ownTerms('mag-seven', 100_000n)!.price)).toBe(0n);
  });
});

describe('single-stock rates', () => {
  it('shows the yearly rate from the 30-day rate', () => {
    expect(yearlyRate(6_986_301)).toBe('8.5');
    expect(yearlyRate(8_219_178)).toBe('10');
    expect(yearlyRate(9_863_014)).toBe('12');
  });
  it('picks the lowest rate a stock offers', () => {
    expect(lowestRate([{ periods: 6, downBps: 2500, ratePpb: 8_219_178, feeBps: 0 }, { periods: 6, downBps: 5000, ratePpb: 6_986_301, feeBps: 0 }])).toBe(6_986_301);
  });
});

describe('what the buyer owns (BasketBook._ownedOf)', () => {
  it('is the paid part of the position, as a percent', () => {
    expect(ownedPercent(1000n * U, 750n * U)).toBe(25);
    expect(ownedPercent(1000n * U, 500n * U)).toBe(50);
    expect(ownedPercent(1000n * U, 250n * U)).toBe(75);
    expect(ownedPercent(1000n * U, 0n)).toBe(100);
    expect(ownedPercent(3n, 2n)).toBe(33.3); // rounded down to one decimal
    expect(ownedPercent(0n, 0n)).toBe(0);
  });
  it('reads it from a plan: the position is what the funder put in plus the down payment', () => {
    expect(planPercent({ principal: 750n * U, down: 250n * U, balance: 500n * U })).toBe(50);
  });
  it('adds up what the buyer has paid in: down payment, fee and payments', () => {
    expect(paidSoFar({ principal: 750n * U, down: 250n * U, fee: 49n * U, balance: 750n * U })).toBe(299n * U);
    expect(paidSoFar({ principal: 750n * U, down: 250n * U, fee: 49n * U, balance: 500n * U })).toBe(549n * U);
  });
});

describe('a new plan, step by step', () => {
  it('asks for the down payment and the fee today, then three payments on days 35, 70 and 98', () => {
    const t = ownTerms('big-tech-five', 100_000n)!;
    expect(t.payTodayCents).toBe(25_000n + t.feeCents);
    expect(setupSteps(t)).toEqual([
      { number: 0, day: 0, cents: t.payTodayCents, ownedAfter: 25 },
      { number: 1, day: 35, cents: 25_000n, ownedAfter: 50 },
      { number: 2, day: 70, cents: 25_000n, ownedAfter: 75 },
      { number: 3, day: 98, cents: 25_000n, ownedAfter: 100 },
    ]);
  });
});

describe('an open plan', () => {
  const plan = (over: Partial<Parameters<typeof planSchedule>[0]> = {}) => ({
    status: BASKET_STATUS.Active as number, periods: 3, paid: 0, start: 1_000n, due: [35 * DAY, 70 * DAY, 98 * DAY],
    instalment: 250n * U, principal: 750n * U, down: 250n * U, balance: 750n * U, ...over,
  });

  it('lists the payments to come: each is due at start + due[i]', () => {
    expect(planSchedule(plan())).toEqual([
      { number: 1, dueAt: 1_000n + 3_024_000n, amount: 250n * U, state: 'next', ownedAfter: 50 },
      { number: 2, dueAt: 1_000n + 6_048_000n, amount: 250n * U, state: 'later', ownedAfter: 75 },
      { number: 3, dueAt: 1_000n + 8_467_200n, amount: 250n * U, state: 'later', ownedAfter: 100 },
    ]);
  });

  it('marks what is paid and what comes next', () => {
    const rows = planSchedule(plan({ paid: 1, balance: 500n * U }));
    expect(rows.map((r) => r.state)).toEqual(['paid', 'next', 'later']);
    expect(rows.map((r) => r.ownedAfter)).toEqual([50, 75, 100]);
  });

  it('makes the last payment whatever is left (BasketBook._nextAmount)', () => {
    const rows = planSchedule(plan({ principal: 100n * U, down: 0n, balance: 100n * U, instalment: 33_340_000n }));
    expect(rows.map((r) => r.amount)).toEqual([33_340_000n, 33_340_000n, 33_320_000n]);
  });

  it('shows one payment for a plan paid in full early: the payment took everything that was left', () => {
    expect(planSchedule(plan({ status: BASKET_STATUS.Repaid, paid: 1, balance: 0n }))).toEqual([
      { number: 1, dueAt: 1_000n + 3_024_000n, amount: 750n * U, state: 'paid', ownedAfter: 100 },
    ]);
    const late = planSchedule(plan({ status: BASKET_STATUS.Repaid, paid: 2, balance: 0n }));
    expect(late.map((r) => r.amount)).toEqual([250n * U, 500n * U]);
  });

  it('lists only the payments made once a plan is stopped', () => {
    const rows = planSchedule(plan({ status: BASKET_STATUS.Stopped, paid: 1, balance: 500n * U }));
    expect(rows).toEqual([{ number: 1, dueAt: 1_000n + 3_024_000n, amount: 250n * U, state: 'paid', ownedAfter: 50 }]);
  });

  it('keep rule: stopping keeps the tokens already paid for and sends the rest back', () => {
    const s = stopNow({ principal: 750n * U, down: 250n * U, balance: 500n * U, units: [10n, 7n], owned: [5n, 3n] });
    expect(s).toEqual({ percent: 50, keep: [5n, 3n], back: [5n, 4n], unpaid: 500n * U });
  });
});

describe('whether a basket can take a plan', () => {
  const open = { book: true, loading: false, failed: false, listed: true, closed: false, buysWhileClosed: false, limits: { min: 5_000n, max: 100_000n, reason: 'launch' as const } };

  it('is open only with an address, a listed basket, room and an open market', () => {
    expect(availability(open)).toBe('open');
    expect(availability({ ...open, listed: false })).toBe('not-open');
    expect(availability({ ...open, failed: true })).toBe('unavailable');
    expect(availability({ ...open, loading: true })).toBe('checking');
    expect(availability({ ...open, limits: { min: 5_000n, max: 4_999n, reason: 'room' } })).toBe('full');
    expect(availability({ ...open, closed: true })).toBe('closed');
  });

  it('version 2 stays closed while the market is closed; version 3 stays open', () => {
    expect(availability({ ...open, closed: true, buysWhileClosed: false })).toBe('closed');
    expect(AVAILABILITY_LABEL.closed).toBe('Market closed');
    expect(closedReason('closed')).toBe('New plans start while the US market is open, Monday to Friday.');
    expect(availability({ ...open, closed: true, buysWhileClosed: true })).toBe('open');
    expect(AVAILABILITY_LABEL.open).toBe('Open');
    // Version 3 changes nothing else: a full basket is still full, a failed read still unavailable.
    expect(availability({ ...open, closed: true, buysWhileClosed: true, limits: { min: 5_000n, max: 4_999n, reason: 'room' } })).toBe('full');
    expect(availability({ ...open, closed: true, buysWhileClosed: true, failed: true })).toBe('unavailable');
  });

  it('notes the closed market by the pay button with the basket\'s band, or without a number', () => {
    expect(closedHoursNote(100)).toBe('The US market is closed. Your plan starts now, at the price these stock tokens trade at on Base. It can start only while each one is within 1% of its last official price.');
    expect(closedHoursNote(150)).toMatch(/within 1\.5% of its last official price\.$/);
    expect(closedHoursNote(null)).toMatch(/only while each one is close to its last official price\.$/);
    expect(closedHoursNote(100)).not.toMatch(/\u2014/);
  });

  it('is not open yet when this build has no BasketBook address, whatever else is true', () => {
    expect(availability({ ...open, book: false })).toBe('not-open');
    expect(availability({ ...open, book: false, loading: true, failed: true })).toBe('not-open');
  });

  it('gives the reason for the disabled button, and none when a plan can start', () => {
    expect(closedReason('open')).toBeNull();
    expect(closedReason('not-open')).toMatch(/^Not open yet\./);
    expect(closedReason('not-open', 'big-tech-five')).toMatch(/^Not open yet\./);
    for (const key of ['calm-four', 'nvda-barbell']) {
      expect(closedReason('not-open', key)).toMatch(/^Not open yet\. Not every stock token in this basket has an official price on Base yet, and a plan needs one for each\. /);
      expect(closedReason('not-open', key)).not.toMatch(/feed/);
    }
    expect(closedReason('open', 'calm-four')).toBeNull();
    expect(waitsForFeed('calm-four')).toBe(true);
    expect(waitsForFeed('mag-seven')).toBe(false);
    expect(AVAILABILITY_LABEL['not-open']).toBe('Not open yet'); // the list row; the basket page gives the exact reason
    for (const a of ['checking', 'unavailable', 'full', 'closed'] as const) expect(closedReason(a)).toBeTruthy();
  });
});

describe('naming a plan from its tokens', () => {
  const tokens = ownTokens('big-tech-five', 8453)!;

  it('finds the ticker of a token, in any letter case', () => {
    expect(tickerFor(tokens[0], 8453)).toBe('AAPL');
    expect(tickerFor(tokens[0].toLowerCase(), 8453)).toBe('AAPL');
    expect(tickerFor(tokens[0], 84532)).toBeNull(); // the pricing rule lists no tokens on Base Sepolia
  });

  it('finds the basket that holds exactly these tokens, in any order', () => {
    expect(ownBasketOf([...tokens].reverse(), 8453)?.key).toBe('big-tech-five');
    expect(ownBasketOf(tokens.slice(1), 8453)).toBeNull();
    expect(ownBasketOf(tokens, 84532)).toBeNull();
  });
});

describe('the signed quote', () => {
  const BOOK = '0x00000000000000000000000000000000000000B0' as Address;
  const ME = '0x00000000000000000000000000000000000000aa' as Address;
  const t = ownTerms('big-tech-five', 100_000n)!;
  const response = (over: Partial<OwnQuoteResponse> = {}, quote: Partial<OwnQuoteResponse['quote']> = {}): OwnQuoteResponse => ({
    chainId: 8453, basketBook: BOOK, signature: '0x1234', maxPay: String(t.payTodayCents * 10_000n),
    quote: {
      buyer: ME, basket: 3, principal: '750000000', downBps: 2500, fee: String(t.feeCents * 10_000n), due: [35 * DAY, 70 * DAY, 98 * DAY],
      coupons: ['1', '2', '3'], grace: 3 * DAY, expiry: '1800000000', nonce: '42', ...quote,
    },
    ...over,
  });

  it('becomes the arguments of openPlan, with the coupons untouched', () => {
    const [q, signature, maxPay] = openPlanArgs(response());
    expect(q).toEqual({
      buyer: ME, basket: 3, principal: 750_000_000n, downBps: 2500, fee: t.feeCents * 10_000n, due: [35 * DAY, 70 * DAY, 98 * DAY],
      coupons: [1n, 2n, 3n], grace: 3 * DAY, expiry: 1_800_000_000n, nonce: 42n,
    });
    expect(signature).toBe('0x1234');
    expect(maxPay).toBe(t.payTodayCents * 10_000n);
  });

  // The send path takes a function name and a loose list of arguments, so these are the checks that each call the
  // screens build fits BasketBook's own list: the same arguments SetBasket and BasketPlanPage pass, encoded and read back.
  it('fits openPlan as the contract lists it', () => {
    const args = openPlanArgs(response());
    const read = decodeFunctionData({ abi: basketBookClientAbi, data: encodeFunctionData({ abi: basketBookClientAbi, functionName: 'openPlan', args }) });
    expect(read.functionName).toBe('openPlan');
    expect(read.args).toEqual([{ ...args[0], buyer: getAddress(ME) }, '0x1234', t.payTodayCents * 10_000n]);
  });
  it('fits pay, payoff and stop (the plan number) and claim (the token, then the wallet that receives it)', () => {
    const STOCK = '0x0000000000000000000000000000000000000001' as Address;
    for (const functionName of ['pay', 'payoff', 'stop'] as const) {
      const read = decodeFunctionData({ abi: basketBookClientAbi, data: encodeFunctionData({ abi: basketBookClientAbi, functionName, args: [7n] }) });
      expect(read).toEqual({ functionName, args: [7n] });
    }
    const claim = basketBookClientAbi.find((i) => i.type === 'function' && i.name === 'claim');
    expect(claim?.type === 'function' && claim.inputs.map((i) => i.name)).toEqual(['token', 'to']);
    const read = decodeFunctionData({ abi: basketBookClientAbi, data: encodeFunctionData({ abi: basketBookClientAbi, functionName: 'claim', args: [STOCK, ME] }) });
    expect(read).toEqual({ functionName: 'claim', args: [getAddress(STOCK), getAddress(ME)] });
  });

  it('is accepted when its fee and its total today are what the screen showed', () => {
    expect(quoteProblem(response(), t, BOOK, 8453)).toBeNull();
    expect(quoteProblem(response({ basketBook: BOOK.toLowerCase() as Address }), t, BOOK, 8453)).toBeNull();
  });

  it('is refused when the fee or the total today differs, even by a cent', () => {
    const changed = 'The price changed. Try again.';
    expect(quoteProblem(response({}, { fee: String(t.feeCents * 10_000n + 10_000n) }), t, BOOK, 8453)).toBe(changed);
    expect(quoteProblem(response({ maxPay: String(t.payTodayCents * 10_000n - 10_000n) }), t, BOOK, 8453)).toBe(changed);
  });

  // Known gap, reported: the pricing rule rounds the down payment up from the position; BasketBook.quoteDown rounds it
  // up from the principal. For a position that is not a multiple of 4 cents the two differ by a cent, so such an amount
  // is refused every time.
  it('refuses $333.33: the screen shows $83.34 down, the contract asks $83.33', () => {
    const odd = ownTerms('big-tech-five', 33_333n)!;
    expect(odd.downCents).toBe(8_334n);
    const principal = odd.principalCents * 10_000n;
    const down = (principal * 2500n + 7499n) / 7500n; // BasketBook.quoteDown(principal, 2500)
    expect(down).toBe(83_330_000n);
    const r = response({ maxPay: String(down + odd.feeCents * 10_000n) }, { principal: String(principal), fee: String(odd.feeCents * 10_000n) });
    expect(quoteProblem(r, odd, BOOK, 8453)).toBe('The price changed. Try again.');
  });

  it('is refused when it is for another network or contract, or a number is missing', () => {
    const off = 'New plans are unavailable right now.';
    expect(quoteProblem(response({ chainId: 1 }), t, BOOK, 8453)).toBe(off);
    expect(quoteProblem(response({ basketBook: ME }), t, BOOK, 8453)).toBe(off);
    expect(quoteProblem(response(), t, null, 8453)).toBe(off);
    expect(quoteProblem(response({ maxPay: undefined as never }), t, BOOK, 8453)).toBe(off);
  });
});

describe("BasketBook's refusals in plain words", () => {
  it('says that no USDC was paid for every refusal to open a plan', () => {
    for (const name of ['MarketClosed', 'StalePrice', 'CorporateActionPause', 'CapExceeded', 'QuoteExpired', 'PayTooHigh', 'ShortUnits', 'UnspentUsdc', 'BasketNotEnabled', 'BadTerms']) {
      expect(openErrorText(name)?.text).toMatch(/No USDC was paid/);
    }
  });

  it('says what happened when a stock cost too much or an official price was too old', () => {
    expect(openErrorText('ShortUnits')?.text).toBe(
      'A stock token cost more than the allowed amount above its official price at that moment, so the plan did not start. No USDC was paid. Try again in a few minutes.',
    );
    expect(openErrorText('ShortUnits')?.text).not.toBe(BUSY_TEXT);
    expect(openErrorText('StalePrice')?.text).toBe('The official price of a stock token was too old, so the plan did not start. No USDC was paid. Try again later.');
    expect(openErrorText('MarketClosed')?.text).toMatch(/US market is closed/); // version 2 still reverts with it
  });

  it('offers Try again only for refusals that clear on their own', () => {
    expect(openErrorText('PayTooHigh')?.retry).toBe(true);
    expect(openErrorText('ShortUnits')?.retry).toBe(true);
    expect(openErrorText('MarketClosed')?.retry).toBe(false);
    expect(openErrorText('SomethingElse')).toBeNull();
    expect(openErrorText(null)).toBeNull();
  });

  it('explains a refused payment, stop or send', () => {
    expect(planErrorText('NotActive')).toMatch(/already ended/);
    expect(planErrorText('NotInDefault')).toMatch(/Nothing changed/);
    expect(planErrorText('NothingToClaim')).toMatch(/already sent/);
    expect(planErrorText('SomethingElse')).toBeNull();
    expect(planErrorText(null)).toBeNull();
  });
});

describe('"Send my tokens to my wallet"', () => {
  const BOOK = '0x00000000000000000000000000000000000000B0' as Address;
  const ME = '0x00000000000000000000000000000000000000aa' as Address;
  const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address;
  const tokens = ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META'].map((ticker, i) => ({ stock: getAddress(`0x${(i + 1).toString(16).padStart(40, '0')}`), ticker }));
  /** The answer to "would this go through if it were sent now?", and what was asked. */
  const trial = (answer: boolean) => {
    const tried: TxCall[] = [];
    return { tried, passes: async (call: TxCall) => { tried.push(call); return answer; } };
  };
  /** A wallet that sends one call at a time, like MetaMask. */
  const plainWallet = { book: BOOK, account: ME, tokens, batches: false, multicall3: MULTICALL3 as Address | undefined };
  const onePerToken = tokens.map((t) => ({ label: `send ${t.ticker}`, address: BOOK, abi: basketBookClientAbi, functionName: 'claim', args: [t.stock, ME] }));

  it('is one transaction for a wallet that sends one call at a time: Multicall3 asks BasketBook to send each token to its owner', async () => {
    const calls = await sendTokensCalls({ ...plainWallet, passes: trial(true).passes });
    expect(calls).toHaveLength(1);
    expect(calls[0].address).toBe(MULTICALL3);
    const sent = decodeFunctionData({ abi: calls[0].abi, data: encodeFunctionData({ abi: calls[0].abi, functionName: calls[0].functionName, args: calls[0].args }) });
    expect(sent.functionName).toBe('aggregate3');
    const inner = sent.args![0] as { target: Address; allowFailure: boolean; callData: Hex }[];
    expect(inner.map((c) => c.target)).toEqual(tokens.map(() => getAddress(BOOK)));
    // All or nothing: a confirmed transaction means every token arrived.
    expect(inner.map((c) => c.allowFailure)).toEqual(tokens.map(() => false));
    // claimFor(account, token): anyone may call it, and the token goes to `account` and nowhere else.
    expect(inner.map((c) => decodeFunctionData({ abi: basketBookClientAbi, data: c.callData }))).toEqual(tokens.map((t) => ({ functionName: 'claimFor', args: [getAddress(ME), t.stock] })));
  });

  it('is tried first without sending anything, and gives way to one claim per token when it would not go through', async () => {
    const { tried, passes } = trial(false);
    expect(await sendTokensCalls({ ...plainWallet, passes })).toEqual(onePerToken);
    expect(tried.map((c) => c.functionName)).toEqual(['aggregate3']);
  });

  it.each([
    ['a wallet that confirms several calls at once', { batches: true }],
    ['a single token', { tokens: tokens.slice(0, 1) }],
    ['a network with no Multicall3', { multicall3: undefined }],
  ])('stays one claim per token, with nothing tried, for %s', async (_, change) => {
    const { tried, passes } = trial(true);
    const o = { ...plainWallet, ...change };
    expect(await sendTokensCalls({ ...o, passes })).toEqual(onePerToken.slice(0, o.tokens.length));
    expect(tried).toHaveLength(0);
  });

  describe('the line under the button', () => {
    const plain = { batches: false, sponsored: false };
    const once = 'One confirmation in your wallet. Network fee about $0.01, paid by you in ETH.';

    it('says one confirmation for a wallet that confirms several calls at once, and for a single token', () => {
      expect(sendTokensLine({ batches: true, sponsored: false }, 5, MULTICALL3)).toBe(once);
      expect(sendTokensLine(plain, 1, MULTICALL3)).toBe(once);
    });

    it('names both outcomes for a wallet that sends one call at a time: one confirmation through Multicall3, or one per token', () => {
      expect(sendTokensLine(plain, 5, MULTICALL3)).toBe(
        'One confirmation in your wallet for all 5 tokens, through the Multicall3 helper contract (0xcA11…CA11), or one per token if that cannot go through. Network fee about $0.01, paid by you in ETH.');
    });

    it('shows the helper contract as the wallet and BaseScan show it, whatever the letter case the network definition uses', () => {
      // viem's definition of Base spells the address in lower case; MetaMask shows 0xcA11b...6CA11.
      expect(sendTokensLine(plain, 5, '0xca11bde05977b3631167028862be2a173976ca11')).toContain('(0xcA11…CA11)');
    });

    it('says one confirmation per token on a network with no Multicall3', () => {
      expect(sendTokensLine(plain, 5, undefined)).toBe('5 confirmations in your wallet. Network fee about $0.01, paid by you in ETH.');
    });

    it('never promises fewer confirmations than the wallet is asked for, whatever the wallet, the tokens and the network', async () => {
      for (const batches of [true, false]) {
        for (const n of [1, 2, 5]) {
          for (const multicall3 of [MULTICALL3, undefined]) {
            const o = { ...plainWallet, batches, tokens: tokens.slice(0, n), multicall3 };
            // A wallet that batches confirms once whatever the calls; any other is asked once per call.
            const asked = async (goesThrough: boolean) => (batches ? 1 : (await sendTokensCalls({ ...o, passes: trial(goesThrough).passes })).length);
            const [fewest, most] = [await asked(true), await asked(false)];
            const line = sendTokensLine({ batches, sponsored: false }, n, multicall3);
            const which = `batches ${batches}, ${n} tokens, Multicall3 ${multicall3 ? 'there' : 'missing'}`;
            if (fewest === most) expect(line, which).toBe(feeLine(plain, most));
            else expect(line, which).toMatch(new RegExp(`^One confirmation in your wallet for all ${most} tokens, .*, or one per token if that cannot go through\\.`));
          }
        }
      }
    });
  });
});
