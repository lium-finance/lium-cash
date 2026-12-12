import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { Address } from 'viem';
import { useAccount, usePublicClient, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { erc20Abi, planBookClientAbi, STATUS } from '../lib/abi';
import { date, dateTime, duration, price, short, timeLeft, units, usd } from '../lib/format';
import { useMenu } from '../lib/hooks';
import { isFinalPayment, leftToPay, nextPayment, paidIn, payoffAmount, useFeedPrice, usePlans, walkAwaySplit, type PlanView } from '../lib/plans';
import { signedPct } from '../lib/prices';
import { StockLogo, stockName } from '../lib/stocks';
import { paymentSchedule } from '../../api/_lib/schedule';
import { Sheet } from '../components/Sheet';
import { feeLine, isRejection, SponsorUnavailable, useSend, type TxCall } from '../lib/tx';

/** Every payment with its due date: the upfront payment, those made, the next one and those to come (Paper "Schedule"). */
export function Schedule({ p, late }: { p: Pick<PlanView, 'balance' | 'ratePpb' | 'periods' | 'paid' | 'instalment' | 'nextDue' | 'period' | 'principal' | 'down' | 'fee' | 'start'>; late: boolean }) {
  const rate = BigInt(p.ratePpb);
  // Payments made come from the plan's full schedule, as in paidIn, so the rows add up to "You've paid".
  const made = paymentSchedule(p.principal, rate, p.periods, p.instalment).payments.slice(0, p.paid);
  const left = paymentSchedule(p.balance, rate, p.periods - p.paid, p.instalment).payments;
  // The test network pays hourly, so its rows show the time; mainnet rows show the day.
  const when = (sec: number) => (network.testnet ? new Date(sec * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC' : date(sec));
  return (
    <section className="section" aria-labelledby="sched-h">
      <h2 id="sched-h" className="label">Schedule</h2>
      <ol className="sched sched-lined">
        <li className="sched-row" data-state="paid">
          <span className="sched-dot" aria-hidden="true" />
          <span>Upfront · {network.testnet ? when(Number(p.start)) : new Date(Number(p.start) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}</span>
          <span>{usd(p.down + p.fee)}</span>
          <span className="sched-note">Paid</span>
        </li>
        {[...made, ...left].map((amt, i) => {
          const state = i < p.paid ? 'paid' : i === p.paid ? 'next' : 'upcoming';
          return (
            <li key={i} className="sched-row" data-state={state}>
              <span className="sched-dot" aria-hidden="true" />
              <span>{i + 1} · {when(Number(p.nextDue) + (i - p.paid) * p.period)}</span>
              <span>{usd(amt)}</span>
              <span className="sched-note">{state === 'paid' ? 'Paid' : state === 'next' ? (late ? 'Late' : 'Due next') : ''}</span>
            </li>
          );
        })}
      </ol>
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
  const repaid = p.status === STATUS.Repaid;
  const left = leftToPay(p);
  const since = feed && p.startPrice > 0n ? Number(feed.price) / Number(p.startPrice) - 1 : undefined;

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

  const status = (
    <div aria-live="polite" className="stack">
      {busy && <p className="notice notice-busy">{busy.text}</p>}
      {error && <p className="notice notice-error">{error}</p>}
      {feeAsk && (
        <div className="notice stack" role="alert">
          <p style={{ margin: 0 }}>Free network fees aren't available right now. You can pay the fee yourself: about $0.01 in ETH. Nothing has been paid yet.</p>
          <button className="btn btn-outline btn-sm" onClick={() => run(feeAsk, false)}>Pay the fee and continue</button>
        </div>
      )}
    </div>
  );

  return (
    <section className="plan-detail" style={{ marginTop: 'var(--space-4)' }}>
      <Link to="/plans" className="back-link">‹ Your plans</Link>

      {active ? (
        <>
          <header className="plan-hero">
            <StockLogo symbol={symbol} size={64} />
            <div className="plan-head">
              <p className="label">Locked for you</p>
              <h1 className="money">{units(p.units, p.stockDecimals)} {symbol}</h1>
            </div>
          </header>
          {feed && p.units > 0n && (
            <p className="plan-worth">
              Worth <span className="fig">{usd((p.units * feed.price * 1_000_000n) / 10n ** BigInt(p.stockDecimals + p.feedDecimals))}</span> now · bought at <span className="fig">{price(p.startPrice, p.feedDecimals)}</span>
              {since !== undefined && <> · <span className="fig" style={{ color: since >= 0 ? 'var(--up)' : 'var(--down)' }}>{signedPct(since)}</span></>}
            </p>
          )}
          <div className="tiles tiles-flat" style={{ marginTop: 'var(--space-5)' }}>
            <div className="tile"><p className="label">You've paid</p><p className="fig">{usd(paidIn(p))}</p></div>
            <div className="tile"><p className="label">Left to pay</p><p className="fig">{usd(left)}</p></div>
          </div>

          <div className="card stack" style={{ marginTop: 'var(--space-3)' }}>
            <div className="card-head">
              <h2 className="label">{!inGrace ? 'Next payment' : p.defaultAt > now ? `Late: ${timeLeft(Number(p.defaultAt - now))} to pay` : 'Late: the grace has ended'}</h2>
              <span className="fig fig-lg">{usd(due)}</span>
            </div>
            <p className={inGrace ? 'danger-text' : undefined} style={inGrace ? undefined : { color: 'var(--graphite)' }}>
              {!inGrace ? `Due ${dateTime(p.nextDue)}, payment ${p.paid + 1} of ${p.periods}. You have ${duration(p.grace)} of grace after that.`
                : p.defaultAt > now ? `Grace ends ${dateTime(p.defaultAt)}. After that the plan can be ended and the stock split at that day's price.`
                  : `The grace ended ${dateTime(p.defaultAt)}. Until someone ends it, paying now keeps your plan going.`}
            </p>
            {mine
              ? <button className="btn btn-primary" disabled={!!busy} onClick={() => run({ label: 'pay', amount: due, fn: 'pay', args: [p.id], claimToo: isFinalPayment(p) })}>Pay {usd(due)} now</button>
              : <p className="legal">Connect the wallet that owns this plan to pay or walk away. Anyone can pay a plan's next payment.</p>}
          </div>
        </>
      ) : (
        <div className="ink-card ink-card-lg stack" style={{ marginTop: 'var(--space-3)' }}>
          <p className="label">{stockName(symbol)} · {repaid ? 'Paid off' : 'Ended'}</p>
          <h1 className="heading">
            {repaid ? <>Paid off.<br /><em>The stock is yours.</em></> : 'This plan has ended.'}
          </h1>
          <div className="ink-rule stack">
            {claimable > 0n ? (
              <>
                <p className="muted" role="status">Sending {units(claimable, p.stockDecimals)} {symbol} to your wallet. It usually arrives within 10 minutes.</p>
                {mine && waitedLong && <button className="btn btn-on-ink" disabled={!!busy} onClick={() => run({ label: 'collect', amount: null, fn: 'claim', args: [p.stock as Address, address as Address] })}>Collect now</button>}
              </>
            ) : (
              <p className="muted">In your wallet.</p>
            )}
          </div>
        </div>
      )}

      {!sheet && <div style={{ marginTop: 'var(--space-3)' }}>{status}</div>}

      {active && <Schedule p={p} late={inGrace} />}

      {active && mine && (
        <section className="section stack" aria-labelledby="any-h">
          <h2 id="any-h" className="label">Or, any time</h2>
          <div className="btn-pair">
            <button className="btn btn-outline" disabled={!!busy} onClick={() => run({ label: 'pay off', amount: off, fn: 'payoff', args: [p.id], claimToo: true })}>
              Pay off
              <small>{usd(off)} today</small>
            </button>
            <button className="btn btn-danger-outline" disabled={!!busy || !!walkReason} onClick={() => setSheet(true)}>
              Walk away
              {split && <small>{split.underwater ? 'you get nothing back' : `get about ${units(split.toYou, p.stockDecimals)} ${symbol}`}</small>}
            </button>
          </div>
          {walkReason && <p className="btn-reason">{walkReason}</p>}
          <p className="legal">{off < left ? 'Paying off today costs less than the payments left. ' : ''}Walking away ends the plan; you owe nothing more.</p>
        </section>
      )}

      <section className="section" aria-labelledby="chain-h">
        <h2 id="chain-h" className="label">On chain</h2>
        <p className="chain-row"><span>{active ? 'Held in PlanBook' : 'PlanBook'}</span><a href={`${network.explorer}/address/${network.planBook}`} target="_blank" rel="noreferrer">{short(network.planBook!)} ↗</a></p>
        <p className="chain-row"><span>Plan number</span><span>{String(p.id)}</span></p>
      </section>

      {sheet && split && (
        <Sheet labelledBy="walk-h" onClose={() => setSheet(false)}>
          <div className="sheet-head">
            <h2 id="walk-h" className="heading">Walk away?</h2>
            <p>
              {split.underwater
                ? `You get nothing back. LIUM takes all ${units(p.units, p.stockDecimals)} ${symbol}. You owe nothing more.`
                : `You get about ${units(split.toYou, p.stockDecimals)} ${symbol} (worth ${usd(split.worth)}). You get stock, not USDC. LIUM takes ${units(split.toLium, p.stockDecimals)} ${symbol} for the ${usd(off)} still owed.`}
            </p>
          </div>
          <div className="split">
            <div className="split-row">
              <div><p><strong>You get</strong></p><p className="row-sub">stock, not USDC</p></div>
              <span className="fig">{split.underwater ? 'nothing' : `about ${units(split.toYou, p.stockDecimals)} ${symbol}`}</span>
            </div>
            <div className="split-row">
              <div><p><strong>LIUM takes</strong></p><p className="row-sub">for the {usd(off)} still owed</p></div>
              <span className="fig" style={{ color: 'var(--graphite)' }}>{units(split.underwater ? p.units : split.toLium, p.stockDecimals)} {symbol}</span>
            </div>
            <div className="split-row">
              <p style={{ color: 'var(--graphite)' }}>You've paid so far</p>
              <span className="fig" style={{ color: 'var(--graphite)' }}>{usd(paidIn(p))}</span>
            </div>
          </div>
          {feed && <p className="legal">Price {price(feed.price)}, as of {dateTime(feed.updatedAt)}. The split uses the price when your walk-away goes through. This can't be undone.</p>}
          {status}
          <div className="sheet-actions">
            <button className="btn btn-primary" data-autofocus onClick={() => setSheet(false)}>Keep my plan</button>
            <button className="btn btn-danger-outline" disabled={!!busy} onClick={() => run({ label: 'walk away', amount: null, fn: 'settle', args: [p.id], claimToo: split.toYou * 20n > p.units })}>Walk away now</button>
          </div>
        </Sheet>
      )}
    </section>
  );
}
