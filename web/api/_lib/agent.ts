import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { getAddress, isAddress } from 'viem';
import { z } from 'zod';
import { agentBasketPlan, prepareBasketPayment } from './basket-plans.js';
import { json } from './deps.js';
import { ownBasketBook } from './own-deployed.js';
import { OWN_BASKETS, OWN_SETTINGS } from './own-pricing.js';
import { whatIf } from './own-whatif.js';
import { agentPlan, BRAND, preparePayment, walletPlans, type PlansDeps } from './plans.js';

/**
 * The agent connector at POST /api/mcp (Model Context Protocol, stateless, JSON answers). Three read-only tools
 * over api/_lib/plans.ts. prepare_payment builds unsigned transactions; nothing here signs, sends or holds funds.
 * what_if (api/_lib/own-whatif.ts) is arithmetic on the basket price list: it reads no chain and no price. It states
 * BasketBook version 2's terms (the keep rule, the fee, the coupons), so it is offered only where that contract is set.
 * There too, the three plan tools also cover basket plans: each plan has a kind, "stock" (PlanBook) or "basket".
 */

const reply = (body: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(body, null, 1) }] });
const refuse = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });
const planNumber = (s: string) => (/^\d{1,20}$/.test(s.trim()) ? BigInt(s.trim()) : null);
const BAD_WALLET = 'That is not a wallet address. Send the full address, starting with 0x.';
const BAD_PLAN = 'That is not a plan number. Send the number from the plan page link, for example "12".';
const BASKET_KEYS = OWN_BASKETS.map((b) => b.key).join(', ');
const INSTALMENTS = OWN_SETTINGS.dueDays.length;
const KIND = z.enum(['stock', 'basket']).optional().describe('"stock" (the default) or "basket": the two kinds of plan are numbered apart');
const BAD_WHAT_IF =
  `Send a basket (${BASKET_KEYS}), an amount in dollars above 0, a price change in percent (-100 or more), ` +
  `and the instalments already paid (a whole number from 0 to ${INSTALMENTS}).`;

export function agentServer(all: PlansDeps, origin: string, now: () => number, baskets = false): McpServer {
  // Basket plans only where BasketBook version 2 is set; otherwise the plan tools are exactly the stock-only ones.
  const deps: PlansDeps = baskets ? all : { ...all, baskets: undefined };
  const bb = deps.baskets;
  const where = deps.chainId === 8453 ? 'Base' : 'Base Sepolia (test network)';
  const server = new McpServer(
    { name: 'lium-own', version: '1.0.0' },
    {
      instructions:
        `${BRAND} plans on ${where}. A person buys a stock token with a plan: part is paid at the start and the rest in scheduled payments. ` +
        "These tools read a wallet's plans and prepare a payment. Payments are never taken automatically, and nothing here signs or sends a transaction: " +
        "prepare_payment returns unsigned transactions for the paying wallet. Always get the person's approval before sending anything." +
        (bb ? ' A plan is a stock plan or a basket plan (several stocks in one plan). The two kinds are numbered apart: pass kind "basket" with a basket plan\'s number.' : '') +
        (baskets ? ' what_if works out, for a basket plan, what the customer, the funder and LIUM each end with after a price move. It gives figures, not advice.' : ''),
    },
  );

  /** Runs a read and turns a failed chain read into a plain refusal the agent can relay. */
  const read = async (tool: string, fn: () => Promise<ReturnType<typeof reply>>) => {
    try {
      return await fn();
    } catch (e) {
      console.error(JSON.stringify({ service: 'agent', event: 'tool_error', tool, error: String(e) }));
      return refuse(`${BRAND} could not read the plans right now. Try again in a minute.`);
    }
  };

  server.registerTool(
    'list_plans',
    {
      title: "List a wallet's plans",
      description: `Every ${BRAND} plan a wallet owns: ${bb ? 'its kind ("stock" or "basket"), the stock or the basket' : 'the stock'}, payments made, the next payment's amount and due date, the last day to pay it, and the plan page link.`,
      inputSchema: { wallet: z.string().describe('The wallet address that owns the plans, starting with 0x') },
      annotations: { readOnlyHint: true },
    },
    ({ wallet }) => (isAddress(wallet) ? read('list_plans', async () => reply(await walletPlans(getAddress(wallet), deps, origin, now()))) : refuse(BAD_WALLET)),
  );

  server.registerTool(
    'get_plan',
    {
      title: 'Get one plan',
      description: `One ${BRAND} plan by its number: status, payments made, every payment still to come with its due date, and the plan page link.`,
      inputSchema: { plan_id: z.string().describe('The plan number as text, for example "12"'), ...(bb ? { kind: KIND } : {}) },
      annotations: { readOnlyHint: true },
    },
    ({ plan_id, kind }: { plan_id: string; kind?: 'stock' | 'basket' }) => {
      const id = planNumber(plan_id);
      if (id === null) return refuse(BAD_PLAN);
      if (bb && kind === 'basket') {
        return read('get_plan', async () => {
          const { usdc, plan } = await bb.reader.plan(id);
          return plan ? reply(agentBasketPlan(plan, usdc, { ...deps, baskets: bb }, origin)) : refuse(`There is no basket plan ${id} on ${where}.`);
        });
      }
      return read('get_plan', async () => {
        const { usdc, plan } = await deps.reader.plan(id);
        if (plan && bb) return reply({ kind: 'stock', ...agentPlan(plan, usdc, deps, origin) });
        return plan ? reply(agentPlan(plan, usdc, deps, origin)) : refuse(`There is no plan ${id} on ${where}.`);
      });
    },
  );

  server.registerTool(
    'prepare_payment',
    {
      title: 'Prepare the next payment',
      description:
        "Builds the unsigned transactions that pay a plan's next payment from the paying wallet: a USDC approval if it is needed, then the payment. " +
        "It sends nothing. The paying wallet signs and sends them, after the person approves. Each send pays exactly one payment. Send each transaction's data unchanged.",
      inputSchema: {
        plan_id: z.string().describe('The plan number as text, for example "12"'),
        payer: z.string().describe('The wallet that will pay and holds the USDC, starting with 0x. It does not have to be the plan owner.'),
        ...(bb ? { kind: KIND } : {}),
      },
      annotations: { readOnlyHint: true },
    },
    ({ plan_id, payer, kind }: { plan_id: string; payer: string; kind?: 'stock' | 'basket' }) => {
      const id = planNumber(plan_id);
      if (id === null) return refuse(BAD_PLAN);
      if (!isAddress(payer)) return refuse(BAD_WALLET);
      if (bb && kind === 'basket') {
        return read('prepare_payment', async () => {
          const prepared = await prepareBasketPayment(id, getAddress(payer), { ...deps, baskets: bb }, origin);
          if (prepared === null) return refuse(`There is no basket plan ${id} on ${where}.`);
          return typeof prepared === 'string' ? refuse(prepared) : reply(prepared);
        });
      }
      return read('prepare_payment', async () => {
        const prepared = await preparePayment(id, getAddress(payer), deps, origin);
        return prepared ? reply(prepared) : refuse(`There is no plan ${id} on ${where}.`);
      });
    },
  );

  if (baskets) server.registerTool(
    'what_if',
    {
      title: 'What happens if',
      description:
        `What each side of a ${BRAND} basket plan ends with, in dollars, after the basket's price has moved: the customer, the funder and LIUM, ` +
        'if the customer stops now and if they pay to the end. Keep rule: a customer who stops keeps the tokens already paid for and owes nothing more. ' +
        'This is arithmetic on the published prices. It reads no live price and no wallet, and it moves no money. The answer is figures, not advice.',
      inputSchema: {
        basket: z.string().describe(`The basket: one of ${BASKET_KEYS}`),
        amount_usd: z.number().describe('The size of the position in dollars, for example 1000'),
        price_change_pct: z.number().describe("How far the basket's price has moved since the plan opened, in percent. -20 is a fall of 20%."),
        payments_made: z.number().describe(`Instalments paid before stopping, 0 to ${INSTALMENTS}. 0 means only the down payment was paid.`),
      },
      annotations: { readOnlyHint: true },
    },
    ({ basket, amount_usd, price_change_pct, payments_made }) => {
      const answer = whatIf({ basket: basket.trim().toLowerCase(), amountUsd: amount_usd, priceChangePct: price_change_pct, paymentsMade: payments_made });
      return answer ? reply(answer) : refuse(BAD_WHAT_IF);
    },
  );

  return server;
}

/**
 * One request, one server: a stateless transport serves a single request. `baskets` says whether what_if is offered;
 * left out, it is offered where BasketBook version 2 is set (api/_lib/own-deployed.ts).
 */
export async function handleMcp(request: Request, deps: PlansDeps | null, baskets?: boolean): Promise<Response> {
  // No stream is offered, so a GET must not hold the function open.
  if (request.method !== 'POST') {
    return json({ error: 'method_not_allowed', message: `This is the ${BRAND} agent connector. Add this address to your AI agent as a connector, or read /llms.txt.` }, 405, { allow: 'POST' });
  }
  if (!deps) return json({ error: 'unavailable', message: 'The agent connector is unavailable right now.' }, 503);
  const offered = baskets ?? ownBasketBook(deps.chainId, process.env.OWN_BASKET_BOOK_ADDRESS) !== null;
  const server = agentServer(deps, new URL(request.url).origin, () => Math.floor(Date.now() / 1000), offered);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
