import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { formatAbiParameters, type AbiFunction, type AbiParameter } from 'abitype';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Attribution } from 'ox/erc8021';
import { decodeFunctionData, erc20Abi, getAddress, type Abi, type Address, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { handleMcp } from '../api/_lib/agent.js';
import { basketBookAbi } from '../api/_lib/basket.js';
import { agentBasketPlan, basketPaymentsToCome, basketPlansReader, type BasketPlans, type RawBasketPlan } from '../api/_lib/basket-plans.js';
import { builderDataSuffix, txSuffix } from '../api/_lib/builder-code.js';
import { calendarFeed } from '../api/_lib/calendar.js';
import { OWN_BASKET_BOOK } from '../api/_lib/own-deployed.js';
import { OWN_TOKENS } from '../api/_lib/own-pricing.js';
import { plansFromEnv, walletPlans, type PlansDeps, type RawPlan, type Usdc } from '../api/_lib/plans.js';
import { BUYER, NOW, NVDA, PLANBOOK, RATE_12_APR } from './helpers.js';

const USDC: Usdc = { address: getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), decimals: 6 };
const PAYER: Address = getAddress('0x3333333333333333333333333333333333333333');
const BASKETBOOK: Address = getAddress('0x00000000000000000000000000000000000000b2');
const OTHER: Address = getAddress('0x4444444444444444444444444444444444444444');
const ORIGIN = 'https://lium.cash';
const DAY = 86400;
const compiled: Abi = JSON.parse(readFileSync(new URL('../../out/BasketBook.sol/BasketBook.json', import.meta.url), 'utf8')).abi;
const T = OWN_TOKENS[8453];

/** A basket plan: $750 left over 3 payments of $250, one paid; the next is due in 5 days. */
function basketPlan(over: Partial<RawBasketPlan> = {}): RawBasketPlan {
  const start = BigInt(NOW - 25 * DAY);
  return {
    id: 12n, owner: BUYER, status: 1, periods: 4, paid: 1, grace: 3 * DAY, start, due: [0, 30 * DAY, 60 * DAY, 90 * DAY],
    balance: 750_000_000n, instalment: 250_000_000n, basketName: 'Mag 7', stocks: [T.AAPL, T.NVDA, OTHER],
    nextAmount: 250_000_000n, nextDue: start + BigInt(30 * DAY), defaultAt: start + BigInt(33 * DAY), ...over,
  };
}

/** A stock plan with the same number 12, so the two kinds must be told apart. */
const stockPlan: RawPlan = {
  id: 12n, owner: BUYER, status: 1, periods: 6, paid: 2, ratePpb: RATE_12_APR, period: 30 * DAY, grace: 3 * DAY,
  stock: NVDA, symbol: 'NVDAc', balance: 440_000_000n, instalment: 112_070_000n, nextDue: BigInt(NOW + 5 * DAY), defaultAt: BigInt(NOW + 8 * DAY),
};

function deps(baskets: RawBasketPlan[] | null, payer = { allowance: 0n, balance: 500_000_000n }): PlansDeps {
  const d: PlansDeps = {
    chainId: 8453,
    planBook: PLANBOOK,
    reader: {
      plansOf: async () => ({ usdc: USDC, plans: [stockPlan], notListed: 0 }),
      plan: async (id) => ({ usdc: USDC, plan: id === stockPlan.id ? stockPlan : null }),
      payer: async () => payer,
    },
  };
  if (!baskets) return d;
  const b: BasketPlans = {
    book: BASKETBOOK,
    reader: {
      plansOf: async () => ({ usdc: USDC, plans: baskets, notListed: 0 }),
      plan: async (id) => ({ usdc: USDC, plan: baskets.find((p) => p.id === id) ?? null }),
      payer: async () => payer,
    },
  };
  return { ...d, baskets: b };
}

async function connect(d: PlansDeps, baskets: boolean) {
  const transport = new StreamableHTTPClientTransport(new URL('https://lium.cash/api/mcp'), {
    fetch: (input, init) => handleMcp(new Request(input as string | URL, init as RequestInit), d, baskets),
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0].text;
const call = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args });
  return { isError: r.isError === true, body: r.isError ? textOf(r) : JSON.parse(textOf(r)) };
};

describe('basket plans for an agent', () => {
  it('lists the payments still to come as the app schedules them, the next amount from BasketBook', () => {
    const p = basketPlan();
    expect(basketPaymentsToCome(p).map((c) => [c.number, c.amount, Number(c.due - p.start) / DAY])).toEqual([[2, 250_000_000n, 30], [3, 250_000_000n, 60], [4, 250_000_000n, 90]]);
    expect(basketPaymentsToCome(p)[0].lastDay).toBe(p.defaultAt);
    expect(basketPaymentsToCome(p)[1].lastDay).toBe(p.start + BigInt(63 * DAY));
    // The payment that ends the plan is whatever is left.
    expect(basketPaymentsToCome(basketPlan({ balance: 600_000_000n })).map((c) => c.amount)).toEqual([250_000_000n, 250_000_000n, 100_000_000n]);
    expect(basketPaymentsToCome(basketPlan({ status: 3 }))).toEqual([]);
  });

  it('describes an open basket plan: kind, basket, tickers, next payment, the keep rule and its page', () => {
    const a = agentBasketPlan(basketPlan(), USDC, deps([]) as PlansDeps & { baskets: BasketPlans }, ORIGIN);
    expect(a).toMatchObject({
      id: '12', kind: 'basket', basket: { name: 'Mag 7', tickers: ['AAPL', 'NVDA', OTHER] }, owner: BUYER, status: 'open',
      paymentsMade: 1, paymentsTotal: 4, url: 'https://lium.cash/plans/basket/12',
      nextPayment: { number: 2, amount: '250.00', amountUnits: '250000000', due: new Date((NOW + 5 * DAY) * 1000).toISOString(), lastDayToPay: new Date((NOW + 8 * DAY) * 1000).toISOString() },
    });
    expect(a.paymentsToCome).toHaveLength(3);
    expect(a.keepRule).toBe('If the owner stops this plan, they keep the tokens already paid for and owe nothing more. The unpaid tokens go to the funder.');
    expect(JSON.stringify(a)).not.toMatch(/interest|rate|apr/i);
    const stopped = agentBasketPlan(basketPlan({ status: 3, nextAmount: 0n }), USDC, deps([]) as PlansDeps & { baskets: BasketPlans }, ORIGIN);
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(stopped).not.toHaveProperty('nextPayment');
    expect(stopped).not.toHaveProperty('keepRule');
  });

  it('lists both kinds where BasketBook is set, each with its kind', async () => {
    const body = await walletPlans(BUYER, deps([basketPlan()]), ORIGIN, NOW);
    expect(body.plans.map((p) => [('kind' in p ? p.kind : undefined), p.id])).toEqual([['stock', '12'], ['basket', '12']]);
    expect(body).toMatchObject({ planBook: PLANBOOK, basketBook: BASKETBOOK });
    expect(body.notes.join(' ')).toMatch(/numbered apart/);
  });
});

describe('the connector with basket plans', () => {
  it('takes an optional kind on get_plan and prepare_payment, and none on list_plans', async () => {
    const { tools } = await (await connect(deps([basketPlan()]), true)).listTools();
    const schema = (n: string) => tools.find((t) => t.name === n)!.inputSchema;
    expect(Object.keys(schema('list_plans').properties!)).toEqual(['wallet']);
    for (const n of ['get_plan', 'prepare_payment']) {
      expect(schema(n).properties!.kind).toMatchObject({ type: 'string', enum: ['stock', 'basket'] });
      expect(schema(n).required).not.toContain('kind');
    }
  });

  it('lists both kinds, and gets a stock plan by default and a basket plan by kind', async () => {
    const c = await connect(deps([basketPlan()]), true);
    expect((await call(c, 'list_plans', { wallet: BUYER })).body.plans.map((p: { kind: string }) => p.kind)).toEqual(['stock', 'basket']);
    expect((await call(c, 'get_plan', { plan_id: '12' })).body).toMatchObject({ kind: 'stock', stock: { symbol: 'NVDAc' }, url: 'https://lium.cash/plans/12' });
    expect((await call(c, 'get_plan', { plan_id: '12', kind: 'stock' })).body).toMatchObject({ kind: 'stock' });
    expect((await call(c, 'get_plan', { plan_id: '12', kind: 'basket' })).body).toMatchObject({ kind: 'basket', basket: { name: 'Mag 7' }, url: 'https://lium.cash/plans/basket/12' });
    expect(await call(c, 'get_plan', { plan_id: '99', kind: 'basket' })).toEqual({ isError: true, body: 'There is no basket plan 99 on Base.' });
  });

  it('prepares a basket payment: approve BasketBook for exactly nextPayment, then BasketBook.pay, with the Builder Code', async () => {
    const code = 'bc_q2ncnjca';
    const dataSuffix = txSuffix(builderDataSuffix(code))!;
    const c = await connect({ ...deps([basketPlan({ nextAmount: 249_990_000n })]), dataSuffix }, true);
    const { isError, body } = await call(c, 'prepare_payment', { plan_id: '12', payer: PAYER, kind: 'basket' });
    expect(isError).toBe(false);
    expect(body.summary).toBe(`Payment 2 of 4 for the Mag 7 basket plan 12 (owner ${BUYER}): $249.99 USDC, due 6 Dec 2026, 12:00 UTC, on Base.`);
    const [approve, pay] = body.transactions;
    expect(approve).toEqual({ to: USDC.address, data: approve.data, value: '0', chainId: 8453 });
    expect(pay).toEqual({ to: BASKETBOOK, data: pay.data, value: '0', chainId: 8453 });
    expect(decodeFunctionData({ abi: erc20Abi, data: approve.data })).toEqual({ functionName: 'approve', args: [BASKETBOOK, 249_990_000n] });
    expect(decodeFunctionData({ abi: compiled, data: pay.data })).toEqual({ functionName: 'pay', args: [12n] });
    for (const t of body.transactions) {
      expect(t.data.endsWith(dataSuffix.slice(2))).toBe(true);
      expect(Attribution.fromData(t.data)?.codes).toEqual([code]);
    }
    expect(body.steps[0]).toMatch(/^Approve: let BasketBook take \$249\.99 USDC/);
    expect(body.payer).toEqual({ address: PAYER, usdcBalance: '500.00', hasEnough: true, allowanceCoversIt: false });
  });

  it('leaves the approval out when the allowance for BasketBook covers the payment', async () => {
    const c = await connect(deps([basketPlan()], { allowance: 250_000_000n, balance: 1_000_000n }), true);
    const { body } = await call(c, 'prepare_payment', { plan_id: '12', payer: PAYER, kind: 'basket' });
    expect(body.transactions.map((t: { to: Address }) => t.to)).toEqual([BASKETBOOK]);
    expect(body.payer).toMatchObject({ hasEnough: false, allowanceCoversIt: true });
  });

  it('refuses a basket plan that is not open, in plain words', async () => {
    const c = await connect(deps([basketPlan({ status: 3, nextAmount: 0n }), basketPlan({ id: 13n, status: 2, paid: 4, balance: 0n, nextAmount: 0n })]), true);
    expect(await call(c, 'prepare_payment', { plan_id: '12', payer: PAYER, kind: 'basket' })).toEqual({ isError: true, body: 'Basket plan 12 has stopped. There is nothing to pay.' });
    expect(await call(c, 'prepare_payment', { plan_id: '13', payer: PAYER, kind: 'basket' })).toEqual({ isError: true, body: 'Basket plan 13 is paid off. There is nothing to pay.' });
    expect((await call(c, 'prepare_payment', { plan_id: '99', payer: PAYER, kind: 'basket' })).body).toBe('There is no basket plan 99 on Base.');
  });

  it('with the gate off, describes and answers exactly as without basket plans', async () => {
    for (const whatIf of [false, true]) {
      // Gate off: the switch is off, or there is no basket reader.
      const ways = [await connect(deps([basketPlan()]), false), await connect(deps(null), whatIf)];
      const plain = await connect(deps(null), false);
      const planTools = async (c: Client) => (await c.listTools()).tools.filter((t) => t.name !== 'what_if');
      for (const c of ways) {
        expect(await planTools(c)).toEqual(await planTools(plain));
        expect(c.getInstructions()?.replace(/ what_if.*$/, '')).toBe(plain.getInstructions());
        for (const [name, args] of [['list_plans', { wallet: BUYER }], ['get_plan', { plan_id: '12' }], ['prepare_payment', { plan_id: '12', payer: PAYER }]] as const) {
          expect(await call(c, name, args)).toEqual(await call(plain, name, args));
        }
      }
    }
    const listed = JSON.stringify((await call(await connect(deps([basketPlan()]), false), 'list_plans', { wallet: BUYER })).body);
    expect(listed).not.toMatch(/kind|basket/i);
  });
});

describe('the calendar feed with basket plans', () => {
  it('adds one event per basket payment still to come, after the stock plan events', () => {
    const feed = calendarFeed([stockPlan], USDC, deps(null), ORIGIN, NOW, { book: BASKETBOOK, usdc: USDC, plans: [basketPlan(), basketPlan({ id: 13n, status: 3 })] });
    const lines = feed.split('\r\n');
    const flat = feed.replace(/\r\n /g, '');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(4 + 3);
    expect(lines).toContain(`UID:basket-12-2@${BASKETBOOK.toLowerCase()}.8453`);
    expect(lines).toContain('URL:https://lium.cash/plans/basket/12');
    expect(flat).toContain('SUMMARY:LIUM cash: $250.00 due for your Mag 7 basket plan (payment 2 of 4)');
    expect(flat).toContain('the plan can be stopped: you keep the tokens already paid for\\, and the unpaid tokens go to the funder.');
    for (const l of lines) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(calendarFeed([stockPlan], USDC, deps(null), ORIGIN, NOW)).not.toMatch(/basket/i);
  });
});

describe('the basket plans reader', () => {
  it('reads plans newest first, with dates, the next amount and one getBasket per basket', async () => {
    const calls: string[][] = [];
    const record = { owner: BUYER, status: 1, periods: 4, paid: 1, grace: 3 * DAY, basket: 2, start: 1000n, balance: 750n, instalment: 250n, due: [0, 30, 60, 90] };
    const answer = (c: { functionName: string; args?: readonly unknown[] }) => {
      const id = c.args?.[0] as bigint;
      switch (c.functionName) {
        case 'planIdsOf': return [1n, 2n];
        case 'usdc': return USDC.address;
        case 'usdcDecimals': return 6;
        case 'getPlan': return id <= 2n ? record : { ...record, status: 0 };
        case 'nextDue': return 1030n;
        case 'defaultAt': return 1033n;
        case 'nextPayment': return 250n;
        case 'getBasket': return { name: 'Mag 7', legs: [{ stock: T.AAPL }, { stock: T.MSFT }] };
        case 'allowance': return 7n;
        case 'balanceOf': return 9n;
        default: throw new Error(c.functionName);
      }
    };
    const multicall = async ({ contracts }: { contracts: { functionName: string; args?: readonly unknown[] }[] }) => {
      calls.push(contracts.map((c) => c.functionName));
      return contracts.map(answer);
    };
    const reader = basketPlansReader({ multicall } as unknown as PublicClient, BASKETBOOK);
    const { usdc, plans } = await reader.plansOf(BUYER);
    expect(usdc).toEqual(USDC);
    expect(plans.map((p) => [p.id, p.basketName, p.stocks, p.nextAmount, p.nextDue, p.defaultAt, p.start])).toEqual([
      [2n, 'Mag 7', [T.AAPL, T.MSFT], 250n, 1030n, 1033n, 1000n],
      [1n, 'Mag 7', [T.AAPL, T.MSFT], 250n, 1030n, 1033n, 1000n],
    ]);
    expect(calls).toEqual([['planIdsOf', 'usdc', 'usdcDecimals'], ['getPlan', 'nextDue', 'defaultAt', 'nextPayment', 'getPlan', 'nextDue', 'defaultAt', 'nextPayment'], ['getBasket']]);
    expect((await reader.plan(9n)).plan).toBeNull();
    expect(await reader.payer(USDC.address, PAYER)).toEqual({ allowance: 7n, balance: 9n });
  });

  it('is built from the settings only where a BasketBook version 2 address is set', () => {
    const env = { PLANBOOK_ADDRESS: PLANBOOK, QUOTE_CHAIN_ID: '8453', QUOTE_RPC_URL: 'https://rpc.invalid' };
    // With no setting, the committed address decides (own-deployed.ts): Base has one, the test network has none.
    expect(plansFromEnv(env)?.baskets?.book ?? null).toBe(OWN_BASKET_BOOK[8453]);
    expect(plansFromEnv({ ...env, QUOTE_CHAIN_ID: '84532' })?.baskets).toBeUndefined();
    expect(plansFromEnv({ ...env, OWN_BASKET_BOOK_ADDRESS: 'off' })?.baskets).toBeUndefined();
    expect(plansFromEnv({ ...env, OWN_BASKET_BOOK_ADDRESS: BASKETBOOK })?.baskets?.book).toBe(BASKETBOOK);
  });

  it('relies only on BasketBook functions the compiled contract has', () => {
    const names = ['planIdsOf', 'getPlan', 'nextDue', 'defaultAt', 'nextPayment', 'getBasket', 'usdc', 'usdcDecimals', 'pay'];
    // The same shape check as api-tests/basket.test.ts: name, inputs, mutability and outputs, without parameter names' bookkeeping.
    const fmt = (ps: readonly AbiParameter[]) => (ps.length ? formatAbiParameters(ps as [AbiParameter, ...AbiParameter[]]) : '');
    const sig = (abi: Abi, n: string) => {
      const f = abi.find((i): i is AbiFunction => i.type === 'function' && i.name === n);
      return f && `${f.name}(${fmt(f.inputs)}) ${f.stateMutability} returns (${fmt(f.outputs)})`;
    };
    for (const n of names) expect(sig(basketBookAbi as Abi, n)).toBe(sig(compiled, n));
  });
});
