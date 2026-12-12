import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Address } from 'viem';
import { useAccount, usePublicClient, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { erc20Abi, planBookClientAbi, STATUS } from '../lib/abi';
import { dateTime, price, timeLeft, units, usd } from '../lib/format';
import { useMenu } from '../lib/hooks';
import { isFinalPayment, leftToPay, nextPayment, paidIn, payoffAmount, useFeedPrice, usePlans, walkAwaySplit, type PlanView } from '../lib/plans';
import { feedDollars, liveFor, planMoveToday, seriesFor, sessionWord, usePrices } from '../lib/prices';
import { StockLogo, stockName } from '../lib/stocks';
import { paymentSchedule } from '../../api/_lib/schedule';
import { MoveToday, PriceChart } from '../components/Price';
import { Progress } from './Plans';
import { Sheet } from '../components/Sheet';
import { RemindersRow } from '../components/Reminders';
import { feeLine, isRejection, SponsorUnavailable, useSend, type TxCall } from '../lib/tx';

/** The payments still to come, with their due dates (Paper "Schedule"). */
export function Schedule({ p }: { p: Pick<PlanView, 'balance' | 'ratePpb' | 'periods' | 'paid' | 'instalment' | 'nextDue' | 'period'> }) {
  const left = paymentSchedule(p.balance, BigInt(p.ratePpb), p.periods - p.paid, p.instalment).payments;
  const due = (i: number) => Number(p.nextDue) + i * p.period;
  const day = (sec: number) => (network.testnet ? dateTime(sec) : new Date(sec * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }));
  const shown = left.length > 4 ? left.slice(0, 3) : left;
  const rest = left.slice(shown.length);
  return (
    <section className="section" aria-labelledby="sched-h">
      <h2 id="sched-h" className="label">Schedule</h2>
      <ul className="rows">
        {shown.map((amt, i) => (
          <li key={i} className="row" style={{ minHeight: 44 }}>
            <span className="row-main" style={i === 0 ? { fontWeight: 600 } : { color: 'var(--graphite)' }}>{day(due(i))}{i === 0 ? ' · next' : ''}</span>
            <span className="fig">{usd(amt)}</span>
          </li>
        ))}
        {rest.length > 0 && (
          <li className="row muted" style={{ minHeight: 44 }}>
            <span className="row-main">+{rest.length} more, last on {day(due(left.length - 1))}</span>
            <span className="fig">{usd(rest.reduce((a, b) => a + b, 0n))}</span>
          </li>
        )}
      </ul>
    </section>
  );
}

type Busy = { text: string } | null;

/** When this device first saw the plan's stock waiting to be sent (D8: "Collect now" after 10 minutes). */
function useSendingSince(id: bigint | undefined, sending: boolean): number {
  const key = `lium.sending.${network.name}.${String(id)}`;
  const [since, setSince] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (id === undefined || !sending) return;
    try {
      const seen = Number(localStorage.getItem(key));
      if (seen > 0) setSince(seen);
      else localStorage.setItem(key, String(Math.floor(Date.now() / 1000)));
    } catch { /* storage blocked: count from this visit */ }
  }, [id, sending, key]);
  return since;
}

export function PlanPage() {
  const { id = '0' } = useParams();
  const planId = BigInt(/^\d+$/.test(id) ? id : '0');
  const { plans, isLoading, refetch } = usePlans([planId]);
  const p = plans[0];
  const menu = useMenu();
  const symbol = menu.data?.stocks.find((s) => s.address.toLowerCase() === p?.stock.toLowerCase())?.symbol ?? 'stock';
  const feed = useFeedPrice(p?.feed);
  const prices = usePrices();
  const { address } = useAccount();
  const client = usePublicClient();
  const tx = useSend();
  const now = BigInt(Math.floor(Date.now() / 1000));
  const state = useReadContracts({
    contracts: p
      ? [
          { address: network.planBook!, abi: planBookClientAbi, functionName: 'marketClosed', args: [now] },
          { address: network.planBook!, abi: planBookClientAbi, functionName: 'registryPaused', args: [p.stock] },
          { address: network.planBook!, abi: planBookClientAbi, functionName: 'claimable', args: [p.owner, p.stock] },
        ]
      : [],
    query: { enabled: !!p, refetchInterval: 30_000 },
  });
  const closed = state.data?.[0]?.status === 'success' && (state.data[0].result as boolean);
  const paused = state.data?.[1]?.status === 'success' && (state.data[1].result as boolean);
  const claimable = state.data?.[2]?.status === 'success' ? (state.data[2].result as bigint) : 0n;
  const allowance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: address ? [address, network.planBook!] : undefined, query: { enabled: !!address } });
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const sendingSince = useSendingSince(p?.id, claimable > 0n && p?.status !== STATUS.Active);
  const [feeAsk, setFeeAsk] = useState<{ label: string; amount: bigint | null; fn: 'pay' | 'payoff' | 'settle' | 'claim'; args: readonly unknown[]; claimToo?: boolean } | null>(null);

  if (isLoading) return <p className="section skeleton">Loading…</p>;
  if (!p) return <section className="section"><p>We can't find that plan.</p><Link to="/plans">Your plans</Link></section>;

  const mine = address?.toLowerCase() === p.owner.toLowerCase();
  const active = p.status === STATUS.Active;
  const due = nextPayment(p);
  const off = payoffAmount(p);
  const inGrace = active && p.nextDue < now;
  const series = seriesFor(prices.data, symbol);
  const liveDollars = feedDollars(feed?.price, p.feedDecimals);
  const move = series && liveDollars !== undefined && active
    ? planMoveToday(series, Number(p.units) / 10 ** p.stockDecimals, liveFor(series, liveDollars, Number(now)) ?? series.last, Number(p.start), Number(p.startPrice) / 10 ** p.feedDecimals)
    : undefined;

  type Action = { label: string; amount: bigint | null; fn: 'pay' | 'payoff' | 'settle' | 'claim'; args: readonly unknown[]; claimToo?: boolean };

  /** Approve (when needed) and act: one confirmation on a smart wallet, one transaction per step otherwise (D7). */
  async function run(a: Action, sponsor = true) {
    if (!client || !address) return;
    setError(null);
    setFeeAsk(null);
    const calls: TxCall[] = [];
    if (a.amount !== null && (allowance.data ?? 0n) < a.amount) {
      calls.push({ label: 'allow USDC', address: network.usdc, abi: erc20Abi, functionName: 'approve', args: [network.planBook!, a.amount] });
    }
    calls.push({ label: a.label, address: network.planBook!, abi: planBookClientAbi, functionName: a.fn, args: a.args });
    // D8: smart wallets collect the stock in the same confirmation when it is certainly owed (claim reverts at zero).
    if (tx.batches && a.claimToo) calls.push({ label: 'collect', address: network.planBook!, abi: planBookClientAbi, functionName: 'claim', args: [p!.stock, address] });
    try {
      await tx.send(calls, (text) => setBusy({ text }), { sponsor });
      setSheet(false);
      await Promise.all([refetch(), state.refetch(), allowance.refetch()]);
    } catch (e) {
      if (e instanceof SponsorUnavailable) setFeeAsk(a);
      else setError(isRejection(e) ? 'You cancelled in your wallet. Nothing was paid.' : 'That did not go through. Nothing changed; try again.');
    } finally {
      setBusy(null);
    }
  }

  const split = feed && active ? walkAwaySplit(p, off, feed.price) : null;
  const waitedLong = Number(now) - sendingSince >= 600;
  const walkReason = closed ? 'Walking away waits until the US market opens.' : paused ? 'Paused by Coinbase for a corporate action. Paying still works.' : null;

  return (
    <section className="section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-3)' }}>
        <StockLogo symbol={symbol} size={40} />
        <h1 className="title">{stockName(symbol)} <span className="muted" style={{ fontWeight: 400 }}>· plan {String(p.id)}</span></h1>
      </div>

      <div className="card section">
        <p className="label" style={{ margin: 0 }}>{active ? 'Locked for you' : p.status === STATUS.Repaid ? 'Yours' : 'Plan ended'}</p>
        <p className="money" style={{ margin: 'var(--space-1) 0' }}>{units(p.units, p.stockDecimals)} <span style={{ fontSize: 'var(--text-title)' }}>{symbol}</span></p>
        {feed && p.units > 0n && (
          <p className="row-sub" style={{ margin: 0 }}>
            Worth <span className="fig">{usd((p.units * feed.price * 1_000_000n) / 10n ** BigInt(p.stockDecimals + p.feedDecimals))}</span> now · bought at <span className="fig">{price(p.startPrice, p.feedDecimals)}</span>
          </p>
        )}
        {move !== undefined && series && <MoveToday change={move} word={sessionWord(series, Number(now))} />}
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

      {series && <div className="section"><PriceChart s={series} live={feedDollars(feed?.price, p.feedDecimals)} name={stockName(symbol)} /></div>}

      <div aria-live="polite">
        {busy && <p className="notice notice-busy section">{busy.text}</p>}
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
              : p.defaultAt > now ? `Grace ends ${dateTime(p.defaultAt)}. After that the plan can be ended and the stock split at that day's price.`
                : `The grace ended ${dateTime(p.defaultAt)}. Until someone ends it, paying now keeps your plan going.`}
          </p>
          {mine ? (
            <>
              <button className="btn btn-primary" disabled={!!busy} onClick={() => run({ label: 'pay', amount: due, fn: 'pay', args: [p.id], claimToo: isFinalPayment(p) })}>Pay {usd(due)} now</button>
              <button className="btn btn-outline" disabled={!!busy} onClick={() => run({ label: 'pay off', amount: off, fn: 'payoff', args: [p.id], claimToo: true })}>
                Pay off
                <small>{usd(off)} today</small>
              </button>
              <button className="btn btn-danger-outline" disabled={!!busy || !!walkReason} onClick={() => setSheet(true)}>
                Walk away
                {split && <small>{split.underwater ? 'you get nothing back' : `get about ${units(split.toYou, p.stockDecimals)} ${symbol}`}</small>}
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
          <p className="title">{p.status === STATUS.Repaid ? 'Paid off. The stock is yours.' : 'This plan has ended.'}</p>
          {claimable > 0n ? (
            <>
              <p className="muted" role="status">Sending {units(claimable, p.stockDecimals)} {symbol} to your wallet. It usually arrives within 10 minutes.</p>
              {mine && waitedLong && <button className="btn btn-outline" disabled={!!busy} onClick={() => run({ label: 'collect', amount: null, fn: 'claim', args: [p.stock as Address, address as Address] })}>Collect now</button>}
            </>
          ) : (
            <p className="muted">In your wallet.</p>
          )}
        </div>
      )}

      {active && <Schedule p={p} />}
      {active && mine && address && <RemindersRow wallet={address} />}

      {sheet && split && (
        <Sheet labelledBy="walk-h" onClose={() => setSheet(false)}>
          <h2 id="walk-h" className="heading">Walk away?</h2>
          {split.underwater ? (
            <p>You get nothing back. LIUM takes all {units(p.units, p.stockDecimals)} {symbol}. You owe nothing more.</p>
          ) : (
            <p>You get about <strong className="fig">{units(split.toYou, p.stockDecimals)} {symbol}</strong> (worth {usd(split.worth)}). You get stock, not USDC. LIUM takes {units(split.toLium, p.stockDecimals)} {symbol} for the {usd(off)} still owed.</p>
          )}
          {feed && <p>Price {price(feed.price)}, as of {dateTime(feed.updatedAt)}. The split uses the price when your walk-away goes through. This can't be undone.</p>}
          <button className="btn btn-danger" disabled={!!busy} onClick={() => run({ label: 'walk away', amount: null, fn: 'settle', args: [p.id], claimToo: split.toYou * 20n > p.units })}>Walk away now</button>
          <button className="btn btn-outline" data-autofocus onClick={() => setSheet(false)}>Keep my plan</button>
        </Sheet>
      )}
    </section>
  );
}
