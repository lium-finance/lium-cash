import { Link } from 'react-router-dom';
import { useAccount } from 'wagmi';
import { WalletButton } from '../components/Layout';
import { STATUS } from '../lib/abi';
import { dateTime, units, usd } from '../lib/format';
import { isActive, nextPayment, usePlanIds, usePlans, type PlanView } from '../lib/plans';
import { StockLogo, stockName } from '../lib/stocks';
import { useMenu } from '../lib/hooks';

function symbolFor(stock: string, menu?: { address: string; symbol: string }[]) {
  return menu?.find((s) => s.address.toLowerCase() === stock.toLowerCase())?.symbol ?? 'Stock';
}

function PlanCard({ p, symbol, now }: { p: PlanView; symbol: string; now: number }) {
  const inGrace = isActive(p) && Number(p.nextDue) < now;
  return (
    <Link to={`/plans/${p.id}`} className="card" style={{ display: 'block', textDecoration: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
        <StockLogo symbol={symbol} />
        <div className="row-main">
          <span className="row-name">{stockName(symbol)}</span>
          <span className="row-sub fig">{p.status === STATUS.Active ? `${units(p.units, p.stockDecimals)} ${symbol}` : p.status === STATUS.Repaid ? 'Paid off' : 'Ended'}</span>
        </div>
        {isActive(p) && (
          <div className="row-end">
            <span className="fig">{usd(nextPayment(p))}</span>
            <span className={`row-sub ${inGrace ? 'danger-text' : ''}`}>{inGrace ? 'late, in grace' : `due ${dateTime(p.nextDue)}`}</span>
          </div>
        )}
      </div>
    </Link>
  );
}

export function Plans() {
  const { isConnected } = useAccount();
  const ids = usePlanIds();
  const { plans, isLoading, isError, refetch } = usePlans(ids.data ?? []);
  const menu = useMenu();
  const now = Math.floor(Date.now() / 1000);

  if (!isConnected) {
    return (
      <section className="section stack">
        <h1 className="heading">Your plans</h1>
        <p className="lead">Connect the wallet you used to see your plans, pay, or pay off early.</p>
        <div style={{ maxWidth: 240 }}><WalletButton /></div>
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
  const due = sorted.find((p) => isActive(p) && Number(p.nextDue) - now < 3 * 86400);
  const dueSymbol = due ? symbolFor(due.stock, menu.data?.stocks) : '';

  return (
    <section className="section">
      <h1 className="heading">Your plans</h1>
      {due && (
        <div className="ink-card section" role="status">
          <p className="label" style={{ color: 'var(--on-ink-muted)', margin: 0 }}>Payment due</p>
          <p className="title" style={{ margin: 'var(--space-2) 0' }}>{usd(nextPayment(due))} for {stockName(dueSymbol)}, {dateTime(due.nextDue)}</p>
          <Link to={`/plans/${due.id}`} className="btn btn-on-ink" style={{ marginTop: 'var(--space-3)' }}>Pay now</Link>
        </div>
      )}
      <div className="section plans-grid">
        {(ids.isLoading || isLoading) && <div className="card skeleton" style={{ height: 96 }} />}
        {!ids.isLoading && sorted.length === 0 && (
          <div className="card stack">
            <p className="title">No plans yet</p>
            <p className="muted">Pick a stock to start your first plan.</p>
            <Link to="/" className="btn btn-primary">See the stocks</Link>
          </div>
        )}
        {sorted.map((p) => <PlanCard key={String(p.id)} p={p} symbol={symbolFor(p.stock, menu.data?.stocks)} now={now} />)}
      </div>
    </section>
  );
}
