import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Address } from 'viem';
import { useAccount, usePublicClient, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { Sheet } from '../components/Sheet';
import { basketBookClientAbi, erc20Abi, STATUS } from '../lib/abi';
import { basketSplit, legValue, useBasket, useBasketPlans } from '../lib/baskets';
import { dateTime, timeLeft, units, usd } from '../lib/format';
import { useMenu } from '../lib/hooks';
import { isFinalPayment, leftToPay, nextPayment, paidIn, payoffAmount } from '../lib/plans';
import { StockLogo, stockName } from '../lib/stocks';
import { isRejection, SponsorUnavailable, useSend, type TxCall } from '../lib/tx';
import { Schedule } from './PlanPage';
import { Progress } from './Plans';

type Busy = { text: string } | null;
type Action = { label: string; amount: bigint | null; fn: 'pay' | 'payoff' | 'settle' | 'claim'; claimToo?: boolean };

/** One basket plan: what is held of each stock, what it is worth now, and pay / pay off / walk away (as PlanPage). */
export function BasketPlanPage() {
  const { id = '0' } = useParams();
  const planId = BigInt(/^\d+$/.test(id) ? id : '0');
  const book = network.basketBook!;
  const { plans, isLoading, refetch } = useBasketPlans(network.basketBook ? [planId] : []);
  const p = plans[0];
  const basket = useBasket(p?.basket);
  const { legs, prices } = basket;
  const menu = useMenu();
  const { address } = useAccount();
  const client = usePublicClient();
  const tx = useSend();
  const now = BigInt(Math.floor(Date.now() / 1000));
  const state = useReadContracts({
    contracts: p
      ? [
          { address: book, abi: basketBookClientAbi, functionName: 'marketClosed', args: [now] },
          { address: book, abi: basketBookClientAbi, functionName: 'registryPaused', args: [p.basket] },
        ]
      : [],
    query: { enabled: !!p, refetchInterval: 30_000 },
  });
  const closed = state.data?.[0]?.status === 'success' && (state.data[0].result as boolean);
  const paused = state.data?.[1]?.status === 'success' && (state.data[1].result as boolean);
  const owed = useReadContracts({
    contracts: p ? legs.map((l) => ({ address: book, abi: basketBookClientAbi, functionName: 'claimable' as const, args: [p.owner, l.stock] as const })) : [],
    query: { enabled: !!p && legs.length > 0, refetchInterval: 30_000 },
  });
  const allowance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: address ? [address, book] : undefined, query: { enabled: !!address && !!network.basketBook } });
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const [feeAsk, setFeeAsk] = useState<Action | null>(null);

  if (isLoading) return <p className="section skeleton">Loading…</p>;
  if (!p) return <section className="section"><p>We can't find that plan.</p><Link to="/plans">Your plans</Link></section>;

  const name = basket.config?.name ?? menu.data?.baskets.find((b) => b.id === p.basket)?.name ?? 'Basket';
  const symbolOf = (stock: Address) => menu.data?.stocks.find((s) => s.address.toLowerCase() === stock.toLowerCase())?.symbol
    ?? menu.data?.baskets.flatMap((b) => b.stocks).find((s) => s.address.toLowerCase() === stock.toLowerCase())?.symbol ?? 'stock';
  const mine = address?.toLowerCase() === p.owner.toLowerCase();
  const active = p.status === STATUS.Active;
  const due = nextPayment(p);
  const off = payoffAmount(p);
  const inGrace = active && p.nextDue < now;
  const held = active && p.units.length === legs.length ? p.units : undefined;
  const values = held && prices ? held.map((u, i) => legValue(u, prices[i], legs[i])) : undefined;
  const split = held && values ? basketSplit(held, values, off) : null;
  const claimable = legs.map((l, i) => ({ leg: l, amount: owed.data?.[i]?.status === 'success' ? (owed.data[i].result as bigint) : 0n })).filter((c) => c.amount > 0n);
  const walkReason = closed ? 'Walking away waits until the US market opens.' : paused ? 'Paused by Coinbase for a corporate action. Paying still works.' : null;

  /** Approve (when needed) and act: one confirmation on a smart wallet, one transaction per step otherwise. */
  async function run(a: Action, sponsor = true) {
    if (!client || !address) return;
    setError(null);
    setFeeAsk(null);
    const claim = (stock: Address): TxCall => ({ label: `collect ${symbolOf(stock)}`, address: book, abi: basketBookClientAbi, functionName: 'claim', args: [stock, address] });
    const calls: TxCall[] = [];
    if (a.amount !== null && (allowance.data ?? 0n) < a.amount) {
      calls.push({ label: 'allow USDC', address: network.usdc, abi: erc20Abi, functionName: 'approve', args: [book, a.amount] });
    }
    if (a.fn === 'claim') calls.push(...claimable.map((c) => claim(c.leg.stock)));
    else calls.push({ label: a.label, address: book, abi: basketBookClientAbi, functionName: a.fn, args: [p!.id] });
    // Smart wallets collect every stock in the same confirmation when it is certainly owed (claim reverts at zero).
    if (tx.batches && a.claimToo) calls.push(...legs.map((l) => claim(l.stock)));
    try {
      await tx.send(calls, (text) => setBusy({ text }), { sponsor });
      setSheet(false);
      await Promise.all([refetch(), state.refetch(), owed.refetch(), allowance.refetch()]);
    } catch (e) {
      if (e instanceof SponsorUnavailable) setFeeAsk(a);
      else setError(isRejection(e) ? 'You cancelled in your wallet. Nothing was paid.' : 'That did not go through. Nothing changed; try again.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="section">
      <h1 className="title">{name} <span className="muted" style={{ fontWeight: 400 }}>· plan {String(p.id)}</span></h1>

      <div className="card section">
        <p className="label" style={{ margin: 0 }}>{active ? 'Locked for you' : p.status === STATUS.Repaid ? 'Yours' : 'Plan ended'}</p>
        {active && <p className="money" style={{ margin: 'var(--space-1) 0' }}>{split ? usd(split.value) : <span className="skeleton">$000.00</span>}</p>}
        {active && <p className="row-sub" style={{ margin: 0 }}>What your {legs.length || ''} stocks are worth now. They are held together until the plan is paid.</p>}
        {active && (
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 'var(--space-4)' }}>
            <div>
              <p className="label" style={{ margin: 0 }}>You've paid</p>
              <p className="fig" style={{ margin: 0, fontSize: 16 }}>{usd(paidIn(p))}</p>
            </div>
            <div style={{ textAlign: 'right' }}>
              <p className="label" style={{ margin: 0 }}>Left to pay</p>
              <p className="fig" style={{ margin: 0, fontSize: 16 }}>{usd(leftToPay(p))}</p>
            </div>
          </div>
        )}
        {p.status !== STATUS.Settled && <Progress p={p} />}
      </div>

      {held && (
        <section className="section" aria-labelledby="held-h">
          <h2 id="held-h" className="label">In this plan</h2>
          <ul className="rows">
            {legs.map((l, i) => {
              const symbol = symbolOf(l.stock);
              return (
                <li key={l.stock} className="row" style={{ minHeight: 44 }}>
                  <StockLogo symbol={symbol} size={32} />
                  <span className="row-main">
                    <span className="row-name">{stockName(symbol)}</span>
                    <span className="row-sub">{units(held[i], l.stockDecimals)} {symbol}</span>
                  </span>
                  <span className="fig">{values ? usd(values[i]) : '…'}</span>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div aria-live="polite">
        {busy && <p className="notice section">{busy.text}</p>}
        {error && <p className="notice notice-error section">{error}</p>}
        {feeAsk && (
          <div className="notice stack section" role="alert">
            <p style={{ margin: 0 }}>Free network fees aren't available right now. You can pay the fee yourself: about $0.01 in ETH. Nothing has been paid yet.</p>
            <button className="btn btn-outline btn-sm" onClick={() => run(feeAsk, false)}>Pay the fee and continue</button>
          </div>
        )}
      </div>

      {active ? (
        <div className="card section stack">
          <p className="label" style={{ margin: 0 }}>{!inGrace ? 'Next payment' : p.defaultAt > now ? `Late: ${timeLeft(Number(p.defaultAt - now))} to pay` : 'Late: the grace has ended'}</p>
          <p className="money" style={{ margin: 0 }}>{usd(due)}</p>
          <p className={inGrace ? 'danger-text' : 'muted'} style={{ margin: 0 }}>
            {!inGrace ? `Due ${dateTime(p.nextDue)}, payment ${p.paid + 1} of ${p.periods}.`
              : p.defaultAt > now ? `Grace ends ${dateTime(p.defaultAt)}. After that the plan can be ended and the stocks split at that day's prices.`
                : `The grace ended ${dateTime(p.defaultAt)}. Until someone ends it, paying now keeps your plan going.`}
          </p>
          {mine ? (
            <>
              <button className="btn btn-primary" disabled={!!busy} onClick={() => run({ label: 'pay', amount: due, fn: 'pay', claimToo: isFinalPayment(p) })}>Pay {usd(due)} now</button>
              <button className="btn btn-outline" disabled={!!busy} onClick={() => run({ label: 'pay off', amount: off, fn: 'payoff', claimToo: true })}>
                Pay off
                <small>{usd(off)} today</small>
              </button>
              <button className="btn btn-danger-outline" disabled={!!busy || !!walkReason || !split} onClick={() => setSheet(true)}>
                Walk away
                {split && <small>{split.underwater ? 'you get nothing back' : `get stocks worth about ${usd(split.worth)}`}</small>}
              </button>
              {walkReason && <p className="btn-reason">{walkReason}</p>}
            </>
          ) : (
            <p className="legal">Connect the wallet that owns this plan to pay or walk away. Anyone can pay a plan's next payment.</p>
          )}
          <dl style={{ margin: 0 }}>
            <div className="kv"><dt>Paid so far</dt><dd>{p.paid} of {p.periods} payments</dd></div>
            <div className="kv"><dt>To pay off today</dt><dd>{usd(off)}</dd></div>
          </dl>
        </div>
      ) : (
        <div className="card section stack">
          <p className="title">{p.status === STATUS.Repaid ? 'Paid off. The stocks are yours.' : 'This plan has ended.'}</p>
          {claimable.length > 0 ? (
            <>
              <p className="muted" role="status">Ready to collect: {claimable.map((c) => `${units(c.amount, c.leg.stockDecimals)} ${symbolOf(c.leg.stock)}`).join(', ')}.</p>
              {mine && <button className="btn btn-outline" disabled={!!busy} onClick={() => run({ label: 'collect', amount: null, fn: 'claim' })}>Collect your stocks</button>}
            </>
          ) : (
            <p className="muted">Nothing left to collect from this plan.</p>
          )}
        </div>
      )}

      {active && <Schedule p={p} />}

      {sheet && split && held && (
        <Sheet labelledBy="walk-h" onClose={() => setSheet(false)}>
          <h2 id="walk-h" className="heading">Walk away?</h2>
          {split.underwater ? (
            <p>You get nothing back. LIUM takes all the stocks in this plan. You owe nothing more.</p>
          ) : (
            <p>You get part of every stock, worth about <strong className="fig">{usd(split.worth)}</strong> together: {legs.map((l, i) => `${units(split.toYou[i], l.stockDecimals)} ${symbolOf(l.stock)}`).join(', ')}. You get stock, not USDC. LIUM takes the rest for the {usd(off)} still owed.</p>
          )}
          <p>The split uses the prices when your walk-away goes through. This can't be undone.</p>
          <button className="btn btn-danger" disabled={!!busy} onClick={() => run({ label: 'walk away', amount: null, fn: 'settle', claimToo: split.worth * 20n > split.value })}>Walk away now</button>
          <button className="btn btn-outline" data-autofocus onClick={() => setSheet(false)}>Keep my plan</button>
        </Sheet>
      )}
    </section>
  );
}
