import { existsSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Attribution } from 'ox/erc8021';
import { concat, decodeFunctionData, erc20Abi, getAddress, type Abi, type Address, type PublicClient } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import calendarHandler from '../api/agent/calendar.js';
import plansHandler from '../api/agent/plans.js';
import mcpHandler from '../api/mcp.js';
import { handleMcp } from '../api/_lib/agent.js';
import { builderDataSuffix, txSuffix } from '../api/_lib/builder-code.js';
import { calendarFeed } from '../api/_lib/calendar.js';
import { agentPlan, cents, paymentsToCome, paymentTxs, plansFromEnv, plansReader, preparePayment, walletPlans, type PlansDeps, type RawPlan, type Usdc } from '../api/_lib/plans.js';
import { paymentSchedule } from '../api/_lib/schedule.js';
import { BUYER, NOW, NVDA, PLANBOOK, RATE_12_APR } from './helpers.js';

const USDC: Usdc = { address: getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), decimals: 6 };
const PAYER: Address = getAddress('0x3333333333333333333333333333333333333333');
const PB = { address: PLANBOOK, name: 'PlanBook' };
const ORIGIN = 'https://lium.cash';
const DAY = 86400;
const compiled: Abi = JSON.parse(readFileSync(new URL('../../out/PlanBook.sol/PlanBook.json', import.meta.url), 'utf8')).abi;

/** $650 over 6 payments at 12% APR: the level payment is $112.07 (docs example). Two are paid. */
function plan(over: Partial<RawPlan> = {}): RawPlan {
  const instalment = 112_070_000n;
  let balance = 650_000_000n;
  for (let n = 0; n < 2; n++) balance -= instalment - (balance * BigInt(RATE_12_APR)) / 1_000_000_000n;
  return {
    id: 12n, owner: BUYER, status: 1, periods: 6, paid: 2, ratePpb: RATE_12_APR, period: 30 * DAY, grace: 3 * DAY,
    stock: NVDA, symbol: 'NVDAc', balance, instalment, nextDue: BigInt(NOW + 5 * DAY), defaultAt: BigInt(NOW + 8 * DAY), ...over,
  };
}

function deps(plans: RawPlan[], payer = { allowance: 0n, balance: 500_000_000n }, notListed = 0): PlansDeps {
  return {
    chainId: 8453,
    planBook: PLANBOOK,
    reader: {
      plansOf: async () => ({ usdc: USDC, plans, notListed }),
      plan: async (id) => ({ usdc: USDC, plan: plans.find((p) => p.id === id) ?? null }),
      payer: async () => payer,
    },
  };
}

afterEach(() => vi.unstubAllEnvs());

describe('plans for an agent', () => {
  it('lists every payment still to come, the same amounts PlanBook._pay will take', () => {
    const p = plan();
    const coming = paymentsToCome(p);
    expect(coming.map((c) => c.number)).toEqual([3, 4, 5, 6]);
    expect(coming.map((c) => c.amount)).toEqual(paymentSchedule(p.balance, BigInt(p.ratePpb), 4, p.instalment).payments);
    expect(coming[0].amount).toBe(112_070_000n);
    expect(coming[3].amount).not.toBe(112_070_000n); // the last payment is what is left plus its interest
    expect(coming.map((c) => Number(c.due - p.nextDue) / DAY)).toEqual([0, 30, 60, 90]);
    expect(coming[0].lastDay).toBe(p.defaultAt);
    expect(coming[1].lastDay).toBe(coming[1].due + BigInt(3 * DAY));
  });

  it('describes an open plan with its next payment and plan page link', () => {
    const a = agentPlan(plan(), USDC, deps([]), ORIGIN);
    expect(a).toMatchObject({ id: '12', status: 'open', paymentsMade: 2, paymentsTotal: 6, url: 'https://lium.cash/plans/12', stock: { symbol: 'NVDAc', address: NVDA }, owner: BUYER });
    expect(a.nextPayment).toMatchObject({ number: 3, amount: '112.07', amountUnits: '112070000', due: new Date((NOW + 5 * DAY) * 1000).toISOString(), lastDayToPay: new Date((NOW + 8 * DAY) * 1000).toISOString() });
    expect(a.paymentsToCome).toHaveLength(4);
  });

  it('gives a paid-off or ended plan no payment and no transactions', () => {
    // PlanBook's own count: paying off early ends the plan without adding to it, so the answer says so instead.
    const paidOff = agentPlan(plan({ status: 2, balance: 0n, paid: 4 }), USDC, deps([]), ORIGIN);
    expect(paidOff).toMatchObject({ status: 'paid_off', paymentsMade: 4, paymentsTotal: 6, paidOffEarly: true });
    expect(paidOff.nextPayment).toBeUndefined();
    const onSchedule = agentPlan(plan({ status: 2, balance: 0n, paid: 6 }), USDC, deps([]), ORIGIN);
    expect(onSchedule).toMatchObject({ status: 'paid_off', paymentsMade: 6 });
    expect(onSchedule).not.toHaveProperty('paidOffEarly');
    const ended = agentPlan(plan({ status: 3 }), USDC, deps([]), ORIGIN);
    expect(ended).toMatchObject({ status: 'ended', paymentsMade: 2 });
    expect(ended.nextPayment).toBeUndefined();
  });

  it('rounds amounts to the cent, half up, as the app does', () => {
    expect(cents(112_070_912n, 6)).toBe('112.07');
    expect(cents(111_985_000n, 6)).toBe('111.99');
    expect(cents(5_000n, 6)).toBe('0.01');
  });

  it('answers with the wallet, the network and buyer words only', async () => {
    const body = await walletPlans(BUYER, deps([plan()]), ORIGIN, NOW);
    expect(body).toMatchObject({ service: 'LIUM cash', network: { name: 'Base', chainId: 8453 }, planBook: PLANBOOK, wallet: BUYER, asOf: new Date(NOW * 1000).toISOString() });
    expect(body.more).toEqual({ calendar: `https://lium.cash/api/agent/calendar?wallet=${BUYER}`, connector: 'https://lium.cash/api/mcp', guide: 'https://lium.cash/llms.txt' });
    expect(JSON.stringify(body)).not.toMatch(/\b(loan|leverage|option|note|certificate|instalment|down payment)\b/i);
    expect(body).not.toHaveProperty('olderPlansNotListed');
  });

  it('says so when older plans are left out of the list', async () => {
    const body = await walletPlans(BUYER, deps([plan()], undefined, 3), ORIGIN, NOW);
    expect(body).toMatchObject({ olderPlansNotListed: 3 });
    expect(body.notes[0]).toBe("Only this wallet's newest 50 plans are listed. 3 older plans are left out and may still be open: read one by its number.");
  });
});

describe('payment transactions', () => {
  it('approve exactly the payment, then call PlanBook.pay, as the compiled contract defines it', () => {
    const { steps, transactions } = paymentTxs(deps([]), PB, USDC, 12n, 112_070_000n);
    const [approve, pay] = transactions;
    // The plain shape wallets and wallet services take: exactly these four fields.
    expect(approve).toEqual({ to: USDC.address, data: approve.data, value: '0', chainId: 8453 });
    expect(steps).toEqual([
      "Approve: let PlanBook take $112.07 USDC from the paying wallet. Skip this when the wallet's USDC allowance for PlanBook already covers it.",
      'Pay: the next payment of plan 12, $112.07 USDC. Each send pays exactly one payment.',
    ]);
    expect(decodeFunctionData({ abi: erc20Abi, data: approve.data })).toEqual({ functionName: 'approve', args: [PLANBOOK, 112_070_000n] });
    expect(pay).toEqual({ to: PLANBOOK, data: pay.data, value: '0', chainId: 8453 });
    expect(decodeFunctionData({ abi: compiled, data: pay.data })).toEqual({ functionName: 'pay', args: [12n] });
  });

  it("end with LIUM's Builder Code when the site has one, and decode to the same calls", () => {
    const code = 'bc_q2ncnjca';
    // The same bytes the app puts on its own transactions (src/lib/tx.ts builds them with ox).
    expect(builderDataSuffix(code)).toBe(Attribution.toDataSuffix({ codes: [code] }));
    expect(builderDataSuffix(` ${code} `)).toBe(builderDataSuffix(code));
    for (const bad of [undefined, '', 'not a code', 'bc_']) expect(builderDataSuffix(bad)).toBeUndefined();

    const dataSuffix = txSuffix(builderDataSuffix(code))!;
    const plain = paymentTxs(deps([]), PB, USDC, 12n, 112_070_000n).transactions;
    const coded = paymentTxs({ ...deps([]), dataSuffix }, PB, USDC, 12n, 112_070_000n).transactions;
    coded.forEach((t, i) => {
      expect(t.data).toBe(concat([plain[i].data, dataSuffix]));
      expect(Attribution.fromData(t.data)?.codes).toEqual([code]);
      expect({ ...t, data: plain[i].data }).toEqual(plain[i]);
    });
    expect(decodeFunctionData({ abi: erc20Abi, data: coded[0].data })).toEqual({ functionName: 'approve', args: [PLANBOOK, 112_070_000n] });
    expect(decodeFunctionData({ abi: compiled, data: coded[1].data })).toEqual({ functionName: 'pay', args: [12n] });

    const env = { PLANBOOK_ADDRESS: PLANBOOK, QUOTE_CHAIN_ID: '8453', QUOTE_RPC_URL: 'https://rpc.invalid' };
    expect(plansFromEnv({ ...env, VITE_BUILDER_CODE: code })?.dataSuffix).toBe(dataSuffix);
    expect(plansFromEnv(env)?.dataSuffix).toBeUndefined();
  });

  it('leave the approval out only when the allowance already covers the payment', () => {
    const order = (allowance?: bigint) => {
      const { steps, transactions } = paymentTxs(deps([]), PB, USDC, 12n, 100n, allowance);
      expect(steps).toHaveLength(transactions.length);
      return transactions.map((t) => (t.to === PLANBOOK ? 'pay' : 'approve'));
    };
    expect(order(100n)).toEqual(['pay']);
    expect(order(99n)).toEqual(['approve', 'pay']);
    expect(order()).toEqual(['approve', 'pay']);
  });

  it('are prepared for a paying wallet with the amount, the owner, the network and the one-payment rule', async () => {
    const r = (await preparePayment(12n, PAYER, deps([plan()]), ORIGIN))!;
    expect(r.summary).toBe(`Payment 3 of 6 for the NVDAc plan 12 (owner ${BUYER}): $112.07 USDC, due 6 Dec 2026, 12:00 UTC, on Base.`);
    expect(r.transactions.map((t) => t.to)).toEqual([USDC.address, PLANBOOK]);
    expect(r.steps.map((s) => s.split(':')[0])).toEqual(['Approve', 'Pay']);
    expect(r.payer).toEqual({ address: PAYER, usdcBalance: '500.00', hasEnough: true, allowanceCoversIt: false });
    expect(r.rules!.join(' ')).toMatch(/approval first/);
    expect(r.rules!.join(' ')).toMatch(/exactly one payment/);
    // PlanBook.pay takes no payment number: if someone else pays first, the same transaction pays the next one.
    expect(r.rules!.join(' ')).toMatch(/If paymentsMade is no longer 2, stop/);
    expect(r.rules!.join(' ')).toMatch(/paymentsMade should be 3/);
  });

  it('warn when the paying wallet holds too little, and skip the approval when it is already given', async () => {
    const r = (await preparePayment(12n, PAYER, deps([plan()], { allowance: 112_070_000n, balance: 1_000_000n }), ORIGIN))!;
    expect(r.transactions.map((t) => t.to)).toEqual([PLANBOOK]);
    expect(r.payer).toMatchObject({ hasEnough: false, allowanceCoversIt: true });
    expect(r.rules!.at(-1)).toMatch(/holds \$1\.00 USDC, less than the payment/);
  });

  it('are empty for a plan that is not open, and there is no answer for an unknown plan', async () => {
    const r = (await preparePayment(12n, PAYER, deps([plan({ status: 2, balance: 0n })]), ORIGIN))!;
    expect(r).toMatchObject({ summary: 'Plan 12 is paid off. There is nothing to pay.', steps: [], transactions: [] });
    expect(await preparePayment(99n, PAYER, deps([plan()]), ORIGIN)).toBeNull();
  });
});

describe('the chain reader', () => {
  /** A stand-in for viem's multicall that answers by function name. */
  function client(ids: bigint[]) {
    const calls: string[][] = [];
    const record = { owner: BUYER, status: 1, periods: 6, paid: 2, ratePpb: RATE_12_APR, period: 30 * DAY, grace: 3 * DAY, stock: NVDA, balance: 400n, instalment: 112_070_000n, funder: PAYER };
    const answer = (c: { functionName: string; args?: readonly unknown[] }) => {
      const id = c.args?.[0] as bigint;
      switch (c.functionName) {
        case 'planIdsOf': return ids;
        case 'usdc': return USDC.address;
        case 'usdcDecimals': return 6;
        case 'getPlan': return ids.includes(id) ? { ...record, paid: Number(id) } : { ...record, status: 0, stock: '0x0000000000000000000000000000000000000000' };
        case 'nextDue': return 1000n + id;
        case 'defaultAt': return 2000n + id;
        case 'symbol': return 'NVDAc';
        case 'allowance': return 7n;
        case 'balanceOf': return 9n;
        default: throw new Error(c.functionName);
      }
    };
    const multicall = async ({ contracts, allowFailure }: { contracts: { functionName: string; args?: readonly unknown[] }[]; allowFailure: boolean }) => {
      calls.push(contracts.map((c) => c.functionName));
      return contracts.map((c) => (allowFailure ? { status: 'success', result: answer(c) } : answer(c)));
    };
    return { reader: plansReader({ multicall } as unknown as PublicClient, PLANBOOK), calls };
  }

  it("reads a wallet's plans newest first, each with its own dates and one symbol read per stock", async () => {
    const { reader, calls } = client([1n, 2n, 3n]);
    const { usdc, plans } = await reader.plansOf(BUYER);
    expect(usdc).toEqual(USDC);
    expect(plans.map((p) => [p.id, p.paid, p.nextDue, p.defaultAt, p.symbol])).toEqual([[3n, 3, 1003n, 2003n, 'NVDAc'], [2n, 2, 1002n, 2002n, 'NVDAc'], [1n, 1, 1001n, 2001n, 'NVDAc']]);
    expect(calls).toEqual([['planIdsOf', 'usdc', 'usdcDecimals'], ['getPlan', 'nextDue', 'defaultAt', 'getPlan', 'nextDue', 'defaultAt', 'getPlan', 'nextDue', 'defaultAt'], ['symbol']]);
  });

  it('lists the newest 50 plans and counts the older ones it left out', async () => {
    const { reader } = client(Array.from({ length: 53 }, (_, i) => BigInt(i + 1)));
    const { plans, notListed } = await reader.plansOf(BUYER);
    expect([plans.length, plans[0].id, plans.at(-1)!.id, notListed]).toEqual([50, 53n, 4n, 3]);
    expect((await client([1n]).reader.plansOf(BUYER)).notListed).toBe(0);
  });

  it('treats a plan number that was never used as not found', async () => {
    const { reader } = client([1n]);
    expect((await reader.plan(1n)).plan?.id).toBe(1n);
    expect((await reader.plan(99n)).plan).toBeNull();
  });

  it('reads nothing more for a wallet with no plans', async () => {
    const { reader, calls } = client([]);
    expect((await reader.plansOf(BUYER)).plans).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("reads the paying wallet's allowance for PlanBook and its balance", async () => {
    expect(await client([]).reader.payer(USDC.address, PAYER)).toEqual({ allowance: 7n, balance: 9n });
  });
});

describe('the calendar feed', () => {
  const feed = calendarFeed([plan(), plan({ id: 13n, status: 2, balance: 0n })], USDC, deps([]), ORIGIN, NOW);
  const lines = feed.split('\r\n');

  it('has one event per payment still to come, with alerts 3 days and 1 day before', () => {
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(4);
    expect(lines.filter((l) => l === 'TRIGGER:-P3D')).toHaveLength(4);
    expect(lines.filter((l) => l === 'TRIGGER:-P1D')).toHaveLength(4);
    expect(lines).toContain(`UID:plan-12-3@${PLANBOOK.toLowerCase()}.8453`);
    expect(lines).toContain('DTSTART:20261206T120000Z');
    expect(lines).toContain('DTSTAMP:20261201T120000Z');
    expect(lines).toContain('URL:https://lium.cash/plans/12');
    expect(feed.replace(/\r\n /g, '')).toContain('SUMMARY:LIUM cash: $112.07 due for your NVDAc plan (payment 3 of 6)');
    expect(feed.replace(/\r\n /g, '')).toContain("still unpaid after 9 Dec 2026\\, 12:00 UTC\\, the plan can be ended and the stock split at that day's price.");
  });

  it('is well formed: CRLF line ends, a closing line, and no line over 75 octets', () => {
    expect(lines[0]).toBe('BEGIN:VCALENDAR');
    expect(lines.at(-2)).toBe('END:VCALENDAR');
    expect(lines.at(-1)).toBe('');
    expect(feed.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    for (const l of lines) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
  });

  it('is empty but valid for a wallet with nothing to pay', () => {
    const empty = calendarFeed([], USDC, deps([]), ORIGIN, NOW);
    expect(empty).toContain('BEGIN:VCALENDAR');
    expect(empty).not.toContain('VEVENT');
  });
});

describe('the handlers', () => {
  it('refuse a bad wallet with 400 and another method with 405', async () => {
    for (const handler of [plansHandler, calendarHandler]) {
      expect((await handler.fetch(new Request('https://lium.cash/api/agent/x?wallet=nope'))).status).toBe(400);
      expect((await handler.fetch(new Request('https://lium.cash/api/agent/x'))).status).toBe(400);
      expect((await handler.fetch(new Request(`https://lium.cash/api/agent/x?wallet=${BUYER}`, { method: 'POST' }))).status).toBe(405);
    }
  });

  it('answer 503 when the site has no PlanBook set, and never hold a GET open on the connector', async () => {
    vi.stubEnv('PLANBOOK_ADDRESS', '');
    expect((await plansHandler.fetch(new Request(`https://lium.cash/api/agent/plans?wallet=${BUYER}`))).status).toBe(503);
    expect((await calendarHandler.fetch(new Request(`https://lium.cash/api/agent/calendar?wallet=${BUYER}`))).status).toBe(503);
    expect((await mcpHandler.fetch(new Request('https://lium.cash/api/mcp', { method: 'POST', body: '{}' }))).status).toBe(503);
    const get = await mcpHandler.fetch(new Request('https://lium.cash/api/mcp'));
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');
  });
});

describe('the agent connector, driven by the protocol library\'s own client', () => {
  // 'settings': what_if is offered where BasketBook version 2 is set, as on the deployed site.
  async function connect(d: PlansDeps, baskets: boolean | 'settings' = true) {
    const transport = new StreamableHTTPClientTransport(new URL('https://lium.cash/api/mcp'), {
      fetch: (input, init) => handleMcp(new Request(input as string | URL, init as RequestInit), d, baskets === 'settings' ? undefined : baskets),
    });
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(transport);
    return client;
  }
  const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);

  it('offers four read-only tools', async () => {
    const client = await connect(deps([plan()]));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(['list_plans', 'get_plan', 'prepare_payment', 'what_if']);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    expect(client.getInstructions()).toMatch(/never taken automatically/);
  });

  it('offers what_if only where BasketBook version 2 is set', async () => {
    const names = async (baskets: boolean | 'settings') => (await (await connect(deps([plan()]), baskets)).listTools()).tools.map((t) => t.name);
    expect(await names(false)).toEqual(['list_plans', 'get_plan', 'prepare_payment']);
    expect((await connect(deps([plan()]), false)).getInstructions()).not.toMatch(/what_if/);
    // Left to the settings: "off" (or any value that is not an address) switches baskets off; an address switches them on.
    vi.stubEnv('OWN_BASKET_BOOK_ADDRESS', 'off');
    expect(await names('settings')).toEqual(['list_plans', 'get_plan', 'prepare_payment']);
    vi.stubEnv('OWN_BASKET_BOOK_ADDRESS', '0x00000000000000000000000000000000000000b2');
    expect(await names('settings')).toContain('what_if');
  });

  it('lists plans, gets one and prepares a payment', async () => {
    const client = await connect(deps([plan()]));
    const listed = JSON.parse(textOf(await client.callTool({ name: 'list_plans', arguments: { wallet: BUYER } })));
    expect(listed.plans[0]).toMatchObject({ id: '12', status: 'open', nextPayment: { amount: '112.07' } });
    const one = JSON.parse(textOf(await client.callTool({ name: 'get_plan', arguments: { plan_id: '12' } })));
    expect(one.url).toBe('https://lium.cash/plans/12');
    const prepared = JSON.parse(textOf(await client.callTool({ name: 'prepare_payment', arguments: { plan_id: '12', payer: PAYER } })));
    expect(prepared.steps).toHaveLength(2);
    expect(Object.keys(prepared.transactions[0]).sort()).toEqual(['chainId', 'data', 'to', 'value']);
    expect(prepared.transactions[1].to).toBe(PLANBOOK);
  });

  it('refuses a bad wallet, a bad plan number and an unknown plan in plain words', async () => {
    const client = await connect(deps([plan()]));
    const bad = await client.callTool({ name: 'list_plans', arguments: { wallet: '0x123' } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/not a wallet address/);
    expect(textOf(await client.callTool({ name: 'get_plan', arguments: { plan_id: 'twelve' } }))).toMatch(/not a plan number/);
    const missing = await client.callTool({ name: 'prepare_payment', arguments: { plan_id: '99', payer: PAYER } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toBe('There is no plan 99 on Base.');
  });

  it('answers what_if under the keep rule without reading the chain', async () => {
    const d = deps([]);
    d.reader.plansOf = async () => { throw new Error('what_if must not read the chain'); };
    d.reader.plan = async () => { throw new Error('what_if must not read the chain'); };
    const client = await connect(d);
    // The design record's case: Big-Tech Five, $1,000, down 21.5%, the buyer stops with only the down payment paid.
    const args = { basket: 'big-tech-five', amount_usd: 1000, price_change_pct: -21.5, payments_made: 0 };
    const r = JSON.parse(textOf(await client.callTool({ name: 'what_if', arguments: args })));
    expect(r).toMatchObject({ rule: 'keep', basket: { name: 'Big-Tech Five' }, positionUsd: 1000 });
    expect(r.ifStopped.customer).toMatchObject({ paidInUsd: 299, tokensKeptUsd: 196.25, netUsd: -102.75 });
    expect(r.ifStopped.funder.netUsd).toBe(-133.54);
    expect(r.ifStopped.lium.netUsd).toBe(21.29);
    const bad = await client.callTool({ name: 'what_if', arguments: { ...args, basket: 'mag-7' } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/big-tech-five, mag-seven, calm-four, nvda-barbell/);
    const late = await client.callTool({ name: 'what_if', arguments: { ...args, payments_made: 4 } });
    expect(late.isError).toBe(true);
  });

  it('turns a failed chain read into a refusal, not a crash', async () => {
    const d = deps([]);
    d.reader.plansOf = async () => { throw new Error('rpc down'); };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await (await connect(d)).callTool({ name: 'list_plans', arguments: { wallet: BUYER } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/could not read the plans right now/);
    errors.mockRestore();
  });
});

it('has the compiled PlanBook to check against', () => {
  expect(existsSync(new URL('../../out/PlanBook.sol/PlanBook.json', import.meta.url))).toBe(true);
});
