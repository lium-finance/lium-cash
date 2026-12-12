import { Link } from 'react-router-dom';
import { useAccount } from 'wagmi';
import { WalletButton } from '../components/Layout';
import { BASKET_STATUS, STATUS } from '../lib/abi';
import { RemindersRow } from '../components/Reminders';
import { LIST_PATH, network } from '../config';
import { basketName, planPercent, tickerFor, useBasketConfigs, useBasketPlanIds, useBasketPlans, type BasketConfig, type BasketPlanView } from '../lib/baskets';
import { date, dateTime, timeLeft, units, usd } from '../lib/format';
import { useMenu } from '../lib/hooks';
import { isActive, nextPayment, useFeedPrice, usePlanIds, usePlans, type PlanView } from '../lib/plans';
import { signedPct } from '../lib/prices';
import { StockLogo, stockName } from '../lib/stocks';

function symbolFor(stock: string, menu?: { address: string; symbol: string }[]) {
  return menu?.find((s) => s.address.toLowerCase() === stock.toLowerCase())?.symbol ?? 'Stock';
}

const cadence = network.testnet ? 'hourly' : 'monthly';

/** The card's last line: what has been paid or what is late, and a chevron (Paper "Your plans"). */
function CardFoot({ text, late }: { text: string; late: boolean }) {
  return (
    <p className={`plan-card-foot ${late ? 'danger-text' : ''}`}>
      <span>{text}</span>
      <svg className="chev" width="8" height="14" viewBox="0 0 8 14" aria-hidden="true">
        <path d="M1 1L7 7L1 13" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </p>
  );
}

function PlanCard({ p, symbol, now }: { p: PlanView; symbol: string; now: number }) {
  const active = isActive(p);
  const inGrace = active && Number(p.nextDue) < now;
  const feed = useFeedPrice(active ? p.feed : undefined);
  const since = feed && p.startPrice > 0n ? Number(feed.price) / Number(p.startPrice) - 1 : undefined;
  return (
    <Link to={`/plans/${p.id}`} className="card plan-card">
      <div className="plan-card-head">
        <StockLogo symbol={symbol} size={44} />
        <div className="row-main">
          <span className="row-name">{stockName(symbol)}</span>
          <span className="row-sub">{active ? `${units(p.units, p.stockDecimals)} ${symbol} · locked for you` : symbol}</span>
        </div>
        {!active ? (
          <span className="pill pill-lg">{p.status === STATUS.Repaid ? 'Paid off' : 'Ended'}</span>
        ) : feed && (
          <div className="row-end">
            <span className="fig">{usd((p.units * feed.price * 1_000_000n) / 10n ** BigInt(p.stockDecimals + p.feedDecimals))}</span>
            {since !== undefined && <span className="row-sub" style={{ color: since >= 0 ? 'var(--up)' : 'var(--down)' }}>{signedPct(since)} since start</span>}
          </div>
        )}
      </div>
      {active && (
        <>
          {/* One segment for the upfront payment, drawn double width, and one per payment. */}
          <div className="progress" aria-hidden="true">
            {Array.from({ length: p.periods + 1 }, (_, i) => <span key={i} data-done={i <= p.paid} />)}
          </div>
          <CardFoot
            late={inGrace}
            text={!inGrace ? `Upfront paid · ${p.paid} of ${p.periods} ${cadence} payments`
              : Number(p.defaultAt) > now ? `Payment late · pay ${usd(nextPayment(p))} by ${dateTime(p.defaultAt)}`
                : `Payment late · ${usd(nextPayment(p))} is due now`}
          />
        </>
      )}
    </Link>
  );
}

/** A basket plan (LIUM cash): what is left to pay, what is owned and the next payment. Its numbers come from BasketBook. */
function BasketPlanCard({ p, config, now }: { p: BasketPlanView; config?: BasketConfig; now: number }) {
  const active = p.status === BASKET_STATUS.Active;
  const repaid = p.status === BASKET_STATUS.Repaid;
  const late = active && Number(p.nextDue) < now;
  const percent = planPercent(p);
  const tickers = (config?.legs ?? []).flatMap((l) => tickerFor(l.stock, network.chain.id) ?? []);
  return (
    <Link to={`/plans/basket/${p.id}`} className="card plan-card">
      <div className="plan-card-head">
        <span className="disc disc-count" aria-hidden="true">{p.units.length || ''}</span>
        <div className="row-main">
          <span className="row-name">{basketName(config)}</span>
          <span className="row-sub fig">{active ? `you own ${percent}%` : repaid ? 'every token is yours' : `you kept ${percent}%`}</span>
          {tickers.length > 0 && (
            <span className="logo-strip" aria-hidden="true">{tickers.map((t) => <StockLogo key={t} symbol={t} size={20} />)}</span>
          )}
        </div>
        {active ? (
          <div className="row-end">
            <span className="fig">{usd(p.balance)} left</span>
            <span className="row-sub">of {usd(p.principal + p.down)}</span>
          </div>
        ) : (
          <span className="pill pill-lg">{repaid ? 'Paid in full' : 'Stopped'}</span>
        )}
      </div>
      {active && (
        <>
          <div className="progress" aria-hidden="true">
            {Array.from({ length: p.periods + 1 }, (_, i) => <span key={i} data-done={i <= p.paid} />)}
          </div>
          <CardFoot
            late={late}
            text={!late ? `${p.paid === 0 ? 'Down payment paid' : `${p.paid} of ${p.periods} payments made`} · next ${usd(p.nextPayment)} on ${date(p.nextDue)}`
              : Number(p.defaultAt) > now ? `Payment late · pay ${usd(p.nextPayment)} by ${dateTime(p.defaultAt)}`
                : `Payment late · ${usd(p.nextPayment)} is due now`}
          />
        </>
      )}
    </Link>
  );
}

export function Plans() {
  const { isConnected, address } = useAccount();
  const ids = usePlanIds();
  const { plans, isLoading, isError, refetch } = usePlans(ids.data ?? []);
  const basketIds = useBasketPlanIds();
  const basket = useBasketPlans(basketIds.data ?? []);
  const basketPlans = basket.plans;
  const basketConfigs = useBasketConfigs([...new Set(basketPlans.map((p) => p.basket))]).configs;
  const menu = useMenu();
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
  // The banner shows the payment due soonest, whether it is for one stock or for a basket.
  const soon = <T extends { nextDue: bigint }>(ps: T[]) => ps.filter((p) => Number(p.nextDue) - now < 3 * 86400).sort((a, b) => Number(a.nextDue - b.nextDue))[0] as T | undefined;
  const dueStock = soon(sorted.filter(isActive));
  const dueBasket = soon(basketPlans.filter((p) => p.status === BASKET_STATUS.Active));
  const due = dueBasket && (!dueStock || dueBasket.nextDue < dueStock.nextDue)
    ? { amount: dueBasket.nextPayment, at: dueBasket.nextDue, name: basketName(basketConfigs.get(dueBasket.basket)), to: `/plans/basket/${dueBasket.id}` }
    : dueStock ? { amount: nextPayment(dueStock), at: dueStock.nextDue, name: stockName(symbolFor(dueStock.stock, menu.data?.stocks)), to: `/plans/${dueStock.id}` } : undefined;

  const open = sorted.filter(isActive).length + basketPlans.filter((p) => p.status === BASKET_STATUS.Active).length;
  const paidOff = sorted.filter((p) => p.status === STATUS.Repaid).length + basketPlans.filter((p) => p.status === BASKET_STATUS.Repaid).length;
  const dueIn = due ? Number(due.at) - now : 0;

  return (
    <section className="section">
      <div className="plans-head">
        <h1 className="heading">Your plans</h1>
        {open + paidOff > 0 && <span className="fig">{open} open{paidOff > 0 ? ` · ${paidOff} paid off` : ''}</span>}
      </div>
      {due && (
        <div className="ink-card due-card" role="status">
          <div className="due-head">
            <div>
              <p className="label">{dueIn > 0 ? `Payment due in ${timeLeft(dueIn).replace(' left', '')}` : 'Payment late'}</p>
              <p className="money">{usd(due.amount)}</p>
            </div>
            <p className="fig">{due.name}<br />{network.testnet ? dateTime(due.at) : date(due.at)}</p>
          </div>
          <Link to={due.to} className="btn btn-on-ink">Pay {usd(due.amount)} now</Link>
        </div>
      )}
      <div className="plans-grid">
        {(ids.isLoading || isLoading) && [0, 1].map((i) => <div key={i} className="card skeleton" style={{ height: 112 }} aria-hidden="true" />)}
        {!ids.isLoading && sorted.length === 0 && basketPlans.length === 0 && (
          <div className="card stack">
            <p className="title">No plans yet</p>
            <p className="muted">Pick {network.basketBook ? 'a basket or a stock' : 'a stock'} to start your first plan.</p>
            <Link to={LIST_PATH} className="btn btn-primary">See the {network.basketBook ? 'baskets' : 'stocks'}</Link>
          </div>
        )}
        {sorted.map((p) => <PlanCard key={String(p.id)} p={p} symbol={symbolFor(p.stock, menu.data?.stocks)} now={now} />)}
        {[...basketPlans].sort((a, b) => (b.status === BASKET_STATUS.Active ? 1 : 0) - (a.status === BASKET_STATUS.Active ? 1 : 0) || Number(a.nextDue - b.nextDue)).map((p) => (
          <BasketPlanCard key={`b${p.id}`} p={p} config={basketConfigs.get(p.basket)} now={now} />
        ))}
      </div>
      {/* Every plan here has ended: the next step is a new one. */}
      {![ids, basketIds, basket].some((q) => q.isLoading) && !isLoading && open === 0 && sorted.length + basketPlans.length > 0 && (
        <div style={{ maxWidth: 320, marginTop: 'var(--space-5)' }}><Link to={LIST_PATH} className="btn btn-primary">Start a new plan</Link></div>
      )}
      {address && sorted.some(isActive) && <RemindersRow wallet={address} />}
    </section>
  );
}
