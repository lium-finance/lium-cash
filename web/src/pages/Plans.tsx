import { Link } from 'react-router-dom';
import { useAccount } from 'wagmi';
import { WalletButton } from '../components/Layout';
import { STATUS } from '../lib/abi';
import { MoveToday } from '../components/Price';
import { RemindersRow } from '../components/Reminders';
import { network } from '../config';
import { useBasketPlanIds, useBasketPlans, type BasketPlanView } from '../lib/baskets';
import { dateTime, timeLeft, units, usd } from '../lib/format';
import { useMenu } from '../lib/hooks';
import { isActive, leftToPay, nextPayment, useFeedPrice, usePlanIds, usePlans, type PlanView } from '../lib/plans';
import { feedDollars, liveFor, planMoveToday, seriesFor, sessionWord, usePrices, type Series } from '../lib/prices';
import { StockLogo, stockName } from '../lib/stocks';

function symbolFor(stock: string, menu?: { address: string; symbol: string }[]) {
  return menu?.find((s) => s.address.toLowerCase() === stock.toLowerCase())?.symbol ?? 'Stock';
}

const cadence = network.testnet ? 'hourly' : 'monthly';

/** "next 27 Dec" (or "next 10:33 UTC" on the test network, where payments are hourly). */
function nextShort(sec: bigint): string {
  const d = new Date(Number(sec) * 1000);
  return network.testnet
    ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'
    : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** "Upfront paid · 1 of 6 monthly payments", with one segment for the upfront payment and one per payment. */
export function Progress({ p }: { p: Pick<PlanView, 'paid' | 'periods' | 'status'> }) {
  const done = p.status === STATUS.Repaid ? p.periods : p.paid;
  return (
    <div className="stack" style={{ marginTop: 'var(--space-3)' }}>
      <div className="progress" aria-hidden="true">
        {Array.from({ length: p.periods + 1 }, (_, i) => <span key={i} data-done={i <= done} />)}
      </div>
      <p className="row-sub" style={{ margin: '6px 0 0' }}>
        {p.status === STATUS.Repaid ? 'Paid off' : `Upfront paid · ${p.paid} of ${p.periods} ${cadence} payments`}
      </p>
    </div>
  );
}

function PlanCard({ p, symbol, now, series }: { p: PlanView; symbol: string; now: number; series?: Series }) {
  const active = isActive(p);
  const inGrace = active && Number(p.nextDue) < now;
  const feed = useFeedPrice(active ? p.feed : undefined);
  const held = Number(p.units) / 10 ** p.stockDecimals;
  const live = feedDollars(feed?.price, p.feedDecimals);
  const move = series && live !== undefined && active
    ? planMoveToday(series, held, liveFor(series, live, now) ?? series.last, Number(p.start), Number(p.startPrice) / 10 ** p.feedDecimals)
    : undefined;
  return (
    <Link to={`/plans/${p.id}`} className="card plan-card" style={{ display: 'block', textDecoration: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
        <StockLogo symbol={symbol} size={40} />
        <div className="row-main">
          <span className="row-name">{stockName(symbol)}</span>
          <span className="row-sub">{active ? `${units(p.units, p.stockDecimals)} ${symbol} · Pay in ${p.periods}` : p.status === STATUS.Repaid ? 'Paid off' : 'Ended'}</span>
          {move !== undefined && series && <MoveToday change={move} word={sessionWord(series, now)} />}
        </div>
        {active && (
          <div className="row-end">
            <span className="fig">{usd(leftToPay(p))} left</span>
            <span className={`row-sub ${inGrace ? 'danger-text' : ''}`}>{!inGrace ? `next ${nextShort(p.nextDue)}` : Number(p.defaultAt) > now ? `late: ${timeLeft(Number(p.defaultAt) - now)}` : 'grace ended'}</span>
          </div>
        )}
      </div>
      {p.status !== STATUS.Settled && <Progress p={p} />}
    </Link>
  );
}

/** A basket plan: every stock of the basket in one plan. */
function BasketPlanCard({ p, name, now }: { p: BasketPlanView; name: string; now: number }) {
  const active = p.status === STATUS.Active;
  const inGrace = active && Number(p.nextDue) < now;
  return (
    <Link to={`/plans/basket/${p.id}`} className="card plan-card" style={{ display: 'block', textDecoration: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
        <span className="disc" style={{ width: 40, height: 40 }} aria-hidden="true">{p.units.length || ''}</span>
        <div className="row-main">
          <span className="row-name">{name}</span>
          <span className="row-sub">{active ? `${p.units.length} stocks · Pay in ${p.periods}` : p.status === STATUS.Repaid ? 'Paid off' : 'Ended'}</span>
        </div>
        {active && (
          <div className="row-end">
            <span className="fig">{usd(leftToPay(p))} left</span>
            <span className={`row-sub ${inGrace ? 'danger-text' : ''}`}>{!inGrace ? `next ${nextShort(p.nextDue)}` : Number(p.defaultAt) > now ? `late: ${timeLeft(Number(p.defaultAt) - now)}` : 'grace ended'}</span>
          </div>
        )}
      </div>
      {p.status !== STATUS.Settled && <Progress p={p} />}
    </Link>
  );
}

export function Plans() {
  const { isConnected, address } = useAccount();
  const ids = usePlanIds();
  const { plans, isLoading, isError, refetch } = usePlans(ids.data ?? []);
  const basketIds = useBasketPlanIds();
  const basketPlans = useBasketPlans(basketIds.data ?? []).plans;
  const menu = useMenu();
  const prices = usePrices();
  const now = Math.floor(Date.now() / 1000);

  if (!isConnected) {
    return (
      <section className="section stack">
        <h1 className="heading">Your plans</h1>
        <p className="lead">Connect the wallet you used to see your plans, pay, or pay off early.</p>
        <div style={{ maxWidth: 320 }}><WalletButton onInk={false} /></div>
      </section>
    );
  }
  if (ids.isError || isError) {
    return (
      <section className="section">
        <p className="notice notice-error">Can't load your plans right now.</p>
        <button className="btn btn-outline btn-sm" style={{ marginTop: 'var(--space-3)' }} onClick={() => { ids.refetch(); refetch(); }}>Retry</button>
      </section>
    );
  }

  const sorted = [...plans].sort((a, b) => (isActive(b) ? 1 : 0) - (isActive(a) ? 1 : 0) || Number(a.nextDue - b.nextDue));
  const basketName = (p: BasketPlanView) => menu.data?.baskets.find((b) => b.id === p.basket)?.name ?? 'Basket';
  // The banner shows the payment due soonest, whether it is for one stock or for a basket.
  const soon = <T extends { nextDue: bigint }>(ps: T[]) => ps.filter((p) => Number(p.nextDue) - now < 3 * 86400).sort((a, b) => Number(a.nextDue - b.nextDue))[0] as T | undefined;
  const dueStock = soon(sorted.filter(isActive));
  const dueBasket = soon(basketPlans.filter((p) => p.status === STATUS.Active));
  const due = dueBasket && (!dueStock || dueBasket.nextDue < dueStock.nextDue)
    ? { plan: dueBasket, name: basketName(dueBasket), to: `/plans/basket/${dueBasket.id}` }
    : dueStock ? { plan: dueStock, name: stockName(symbolFor(dueStock.stock, menu.data?.stocks)), to: `/plans/${dueStock.id}` } : undefined;

  return (
    <section className="section">
      <h1 className="heading">Your plans</h1>
      {due && (
        <div className="ink-card section" role="status">
          <p className="label" style={{ color: 'var(--on-ink-muted)', margin: 0 }}>Payment due</p>
          <p className="title" style={{ margin: 'var(--space-2) 0' }}>{usd(nextPayment(due.plan))} for {due.name}, {dateTime(due.plan.nextDue)}</p>
          <Link to={due.to} className="btn btn-on-ink" style={{ marginTop: 'var(--space-3)' }}>Pay now</Link>
        </div>
      )}
      <div className="section plans-grid">
        {(ids.isLoading || isLoading) && [0, 1].map((i) => <div key={i} className="card skeleton" style={{ height: 112 }} aria-hidden="true" />)}
        {!ids.isLoading && sorted.length === 0 && basketPlans.length === 0 && (
          <div className="card stack">
            <p className="title">No plans yet</p>
            <p className="muted">Pick a stock to start your first plan.</p>
            <Link to="/" className="btn btn-primary">See the stocks</Link>
          </div>
        )}
        {address && sorted.some(isActive) && <RemindersRow wallet={address} />}
        {sorted.map((p) => {
          const symbol = symbolFor(p.stock, menu.data?.stocks);
          return <PlanCard key={String(p.id)} p={p} symbol={symbol} now={now} series={seriesFor(prices.data, symbol)} />;
        })}
        {[...basketPlans].sort((a, b) => (b.status === STATUS.Active ? 1 : 0) - (a.status === STATUS.Active ? 1 : 0) || Number(a.nextDue - b.nextDue)).map((p) => (
          <BasketPlanCard key={`b${p.id}`} p={p} name={basketName(p)} now={now} />
        ))}
      </div>
    </section>
  );
}
