import { useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { useAccount, usePublicClient, useReadContract, useReadContracts } from 'wagmi';
import { network } from '../config';
import { Sheet } from '../components/Sheet';
import { BASKET_STATUS, basketBookClientAbi, erc20Abi } from '../lib/abi';
import { basketName, DISCLOSURE, paidSoFar, planErrorText, planPercent, planSchedule, sendTokensCalls, sendTokensLine, stopNow, tickerFor, useBasketConfigs, useBasketPlans } from '../lib/baskets';
import { date, dateTime, short, units, usd } from '../lib/format';
import { StockLogo, stockName } from '../lib/stocks';
import { contractError, feeLine, isRejection, SponsorUnavailable, useSend, type TxCall } from '../lib/tx';

type Action = { label: string; amount: bigint | null; fn: 'pay' | 'payoff' | 'stop' | 'claim' };

/**
 * One basket plan (BasketBook version 2): what is paid and owned, the next payment, pay everything, stop, and sending
 * paid-for tokens to the wallet. Keep rule: stopping keeps the tokens already paid for; nothing more is owed. Every
 * figure comes from the contract, and no price is read.
 */
export function BasketPlanPage() {
  const { id = '0' } = useParams();
  const planId = BigInt(/^\d+$/.test(id) ? id : '0');
  const started = (useLocation().state as { started?: boolean } | null)?.started === true;
  const book = network.basketBook;
  const { plans, isLoading, refetch } = useBasketPlans(book ? [planId] : []);
  const p = plans[0];
  const config = useBasketConfigs(p ? [p.basket] : []).configs.get(p?.basket ?? 0);
  const legs = config?.legs ?? [];
  const { address } = useAccount();
  const client = usePublicClient();
  const tx = useSend();
  // Paid-for tokens BasketBook holds for the plan's wallet. The count is per wallet and token, across its basket plans.
  const owed = useReadContracts({
    contracts: p && book ? legs.map((l) => ({ address: book, abi: basketBookClientAbi, functionName: 'claimable' as const, args: [p.owner, l.stock] as const })) : [],
    query: { enabled: !!p && legs.length > 0, refetchInterval: 30_000 },
  });
  const allowance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: address && book ? [address, book] : undefined, query: { enabled: !!address && !!book } });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sheet, setSheet] = useState(false);
  const [feeAsk, setFeeAsk] = useState<Action | null>(null);
  const [paidNow, setPaidNow] = useState(false);

  if (!book) return <section className="section"><p>Basket plans are not open yet.</p><Link to="/plans">Your plans</Link></section>;
  if (isLoading) return <p className="section skeleton">Loading…</p>;
  if (!p) return <section className="section"><p>We can't find that plan.</p><Link to="/plans">Your plans</Link></section>;

  const now = BigInt(Math.floor(Date.now() / 1000));
  const name = basketName(config);
  const ticker = (i: number) => (legs[i] ? tickerFor(legs[i].stock, network.chain.id) ?? short(legs[i].stock) : '…');
  const amount = (u: bigint, i: number) => `${units(u, legs[i]?.stockDecimals ?? 18)} ${ticker(i)}`;
  const mine = address?.toLowerCase() === p.owner.toLowerCase();
  const active = p.status === BASKET_STATUS.Active;
  const repaid = p.status === BASKET_STATUS.Repaid;
  const late = active && p.nextDue < now;
  const percent = planPercent(p);
  const paid = paidSoFar(p);
  const rows = planSchedule(p);
  const next = rows.find((r) => r.state === 'next');
  const stop = stopNow(p);
  const waiting = legs.map((_, i) => ({ i, amount: owed.data?.[i]?.status === 'success' ? (owed.data[i].result as bigint) : 0n })).filter((c) => c.amount > 0n);
  const waitingText = waiting.map((c) => amount(c.amount, c.i)).join(', ');
  const multicall3 = network.chain.contracts?.multicall3?.address;
  // Said under "Send my tokens to my wallet", before the tap: how often the wallet will ask.
  const sendLine = sendTokensLine(tx, waiting.length, multicall3);

  /** Approve (when needed) and act: one confirmation on a smart wallet, one transaction per step otherwise. */
  async function run(a: Action, sponsor = true) {
    if (!client || !address || !book || !p) return;
    setError(null);
    setFeeAsk(null);
    const calls: TxCall[] = [];
    if (a.amount !== null && (allowance.data ?? 0n) < a.amount) {
      calls.push({ label: 'allow USDC', address: network.usdc, abi: erc20Abi, functionName: 'approve', args: [book, a.amount] });
    }
    // Sending tokens never rides with a payment or a stop: one token paused for transfers would undo them with it.
    if (a.fn !== 'claim') calls.push({ label: a.label, address: book, abi: basketBookClientAbi, functionName: a.fn, args: [p.id] });
    try {
      if (a.fn === 'claim') {
        setBusy('Getting your tokens ready…');
        calls.push(...(await sendTokensCalls({
          book,
          account: address,
          tokens: waiting.map((c) => ({ stock: legs[c.i].stock, ticker: ticker(c.i) })),
          batches: tx.batches,
          multicall3,
          // The same call, run on the network's current state. Nothing is sent and the wallet is not asked.
          passes: (c) => client.simulateContract({ account: address, address: c.address, abi: c.abi, functionName: c.functionName, args: c.args } as never).then(() => true, () => false),
        })));
      }
      await tx.send(calls, setBusy, { sponsor });
      setSheet(false);
      await Promise.all([refetch(), owed.refetch(), allowance.refetch()]);
      if (a.fn === 'pay') setPaidNow(true);
      // The result shows at the head of the page; "Pay everything" and "Stop" are near its foot.
      if (a.fn !== 'claim') window.scrollTo(0, 0);
    } catch (e) {
      if (e instanceof SponsorUnavailable) setFeeAsk(a);
      else {
        setError(isRejection(e) ? 'You cancelled in your wallet. Nothing changed.'
          : planErrorText(contractError(e, basketBookClientAbi)) ?? 'That did not go through. Wait a minute and check this page before trying again.');
      }
    } finally {
      setBusy(null);
    }
  }

  const sendTokens = () => run({ label: 'send tokens', amount: null, fn: 'claim' });
  const status = (
    <div aria-live="polite" className="stack">
      {busy && <p className="notice notice-busy">{busy}</p>}
      {error && <p className="notice notice-error">{error}</p>}
      {feeAsk && (
        <div className="notice stack" role="alert">
          <p style={{ margin: 0 }}>Free network fees aren't available right now. You can pay the fee yourself: about $0.01 in ETH. Nothing has changed yet.</p>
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
          {(started || paidNow) && (
            <div className="ink-card stack" role="status">
              {/* By the plan's own count, so the banner never says "started" over a plan that has taken a payment. */}
              <p className="notice-title"><span className="check-mark" aria-hidden="true">✓</span>{p.paid > 0 ? 'Payment received' : 'Plan started'}</p>
              <p className="muted" style={{ marginBottom: 0 }}>
                {p.paid > 0 ? `You've paid ${usd(paid)} so far.` : `You paid ${usd(paid)}.`} {percent}% of each stock token is yours.{next ? ` Next payment ${usd(next.amount)} on ${date(next.dueAt)}.` : ''}
              </p>
            </div>
          )}
          <header className="plan-head" style={{ marginTop: 'var(--space-5)' }}>
            <p className="label">{name} · {late ? 'Payment late' : 'Active'}</p>
            <h1 className="money">{usd(p.principal + p.down)}</h1>
            <p style={{ color: 'var(--graphite)' }}>of {p.units.length} stock tokens, bought {date(p.start)}. You own {percent}% of each.</p>
          </header>
          <div className="tiles" style={{ marginTop: 'var(--space-5)' }}>
            <div className="tile"><p className="label">You've paid</p><p className="fig">{usd(paid)}</p></div>
            <div className="tile"><p className="label">Left to pay</p><p className="fig">{usd(p.balance)}</p></div>
          </div>

          <div className="card stack" style={{ marginTop: 'var(--space-3)' }}>
            <div className="card-head">
              <h2 className="label">{late ? 'Payment late' : 'Next payment'}</h2>
              <span className="fig fig-lg">{usd(p.nextPayment)}</span>
            </div>
            <p className={late ? 'danger-text' : undefined} style={late ? undefined : { color: 'var(--graphite)' }}>
              {!late ? `Due ${dateTime(p.nextDue)}, payment ${p.paid + 1} of ${p.periods}.${next ? ` Paying it makes ${next.ownedAfter}% of each stock token yours.` : ''}`
                : p.defaultAt > now ? `This payment was due ${dateTime(p.nextDue)}. There is no late fee. Pay by ${dateTime(p.defaultAt)} to keep the plan going. After that the plan can be stopped: you keep the ${percent}% you have paid for and owe nothing more.`
                  : `The time to pay ended ${dateTime(p.defaultAt)}. There is no late fee. Until the plan is stopped, paying now keeps it going. If it is stopped, you keep the ${percent}% you have paid for and owe nothing more.`}
            </p>
            {mine ? (
              <>
                <button className="btn btn-primary" disabled={!!busy} onClick={() => run({ label: 'pay', amount: p.nextPayment, fn: 'pay' })}>Pay {usd(p.nextPayment)} now</button>
                <p className="btn-reason">{feeLine(tx, (allowance.data ?? 0n) < p.nextPayment ? 2 : 1)}</p>
              </>
            ) : <p className="legal">Connect the wallet that owns this plan to pay, stop it or send its tokens.</p>}
          </div>
        </>
      ) : (
        <>
          <div className="ink-card ink-card-lg stack" style={{ marginTop: 'var(--space-3)' }}>
            <p className="label">{name} · {repaid ? 'Paid in full' : 'Stopped'}</p>
            <h1 className="heading">
              {repaid ? 'Paid in full.' : 'Plan stopped.'}
              <br />
              <em>{repaid ? 'Every token is yours.' : `You kept ${percent}% of each token.`}</em>
            </h1>
            {!repaid && <p className="muted">The tokens not paid for went back to the funder. You owe nothing more.</p>}
            {!owed.isLoading && (
              <div className="ink-rule stack">
                {waiting.length > 0 ? (
                  <>
                    <p className="label">Waiting to be sent to your wallet, across your basket plans</p>
                    <p className="fig" role="status">{waitingText}</p>
                    {mine ? (
                      <>
                        <button className="btn btn-on-ink" disabled={!!busy} onClick={sendTokens}>Send my tokens to my wallet</button>
                        <p className="legal muted">{sendLine}</p>
                      </>
                    ) : <p className="muted">Connect the wallet that owns this plan to send them.</p>}
                  </>
                ) : (
                  <p className="muted">Nothing is waiting: the tokens were sent to the wallet.</p>
                )}
              </div>
            )}
          </div>
          <dl style={{ margin: 'var(--space-5) 0 0' }}>
            <div className="kv"><dt>You paid in total</dt><dd>{usd(paid)}</dd></div>
            <div className="kv"><dt>Of which fee</dt><dd>{usd(p.fee)}</dd></div>
            {!repaid && <div className="kv"><dt>Not paid, and not owed</dt><dd>{usd(p.balance)}</dd></div>}
          </dl>
        </>
      )}

      {!sheet && <div style={{ marginTop: 'var(--space-3)' }}>{status}</div>}

      <section className="section" aria-labelledby="held-h">
        <div className="section-head">
          <h2 id="held-h" className="label">In this plan</h2>
          <span className="row-sub">yours, of all bought</span>
        </div>
        <ul className="rows">
          {p.units.map((all, i) => (
            <li key={i} className="hold-row">
              <StockLogo symbol={ticker(i)} size={32} />
              <span>{stockName(ticker(i))}</span>
              <span className="fig">{units(p.owned[i] ?? 0n, legs[i]?.stockDecimals ?? 18)} <span className="muted">of {amount(all, i)}</span></span>
            </li>
          ))}
        </ul>
        {active && waiting.length > 0 && (
          <div className="stack" style={{ marginTop: 'var(--space-4)' }}>
            <p className="legal" role="status">Paid-for tokens waiting to be sent to your wallet, across your basket plans: {waitingText}.</p>
            {mine && (
              <>
                <button className="btn btn-outline" disabled={!!busy} onClick={sendTokens}>Send my tokens to my wallet</button>
                <p className="btn-reason">{sendLine}</p>
              </>
            )}
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="sched-h">
        <h2 id="sched-h" className="label">Schedule</h2>
        <ol className="sched sched-lined">
          <li className="sched-row" data-state="paid">
            <span className="sched-dot" aria-hidden="true" />
            <span>Start · {date(p.start)}</span>
            <span>{usd(p.down + p.fee)}</span>
            <span className="sched-note">Paid</span>
          </li>
          {rows.map((r) => (
            <li key={r.number} className="sched-row" data-state={r.state}>
              <span className="sched-dot" aria-hidden="true" />
              <span>{r.number} · {date(r.dueAt)}</span>
              <span>{usd(r.amount)}</span>
              <span className="sched-note">{r.state === 'paid' ? 'Paid' : r.state === 'next' ? (late ? 'Late' : 'Due next') : ''}</span>
            </li>
          ))}
        </ol>
      </section>

      {active && mine && (
        <section className="section stack" aria-labelledby="any-h">
          <h2 id="any-h" className="label">Or, any time</h2>
          <div className="btn-pair">
            {p.nextPayment < p.balance && (
              <button className="btn btn-outline" disabled={!!busy} onClick={() => run({ label: 'pay everything', amount: p.balance, fn: 'payoff' })}>
                Pay everything
                <small>{usd(p.balance)} today</small>
              </button>
            )}
            <button className="btn btn-danger-outline" disabled={!!busy} onClick={() => setSheet(true)}>
              Stop
              <small>keep {percent}%</small>
            </button>
          </div>
          <p className="legal">Paying everything today makes every token yours. Stopping ends the plan: you keep the {percent}% you have paid for and owe nothing more.</p>
        </section>
      )}

      <section className="section" aria-labelledby="chain-h">
        <h2 id="chain-h" className="label">On chain</h2>
        <p className="chain-row"><span>Held in the contract</span><a href={`${network.explorer}/address/${book}`} target="_blank" rel="noreferrer">{short(book)} ↗</a></p>
        <p className="chain-row"><span>Plan number</span><span>{String(p.id)}</span></p>
      </section>
      <p className="legal section">{DISCLOSURE}</p>

      {sheet && active && (
        <Sheet labelledBy="stop-h" onClose={() => setSheet(false)}>
          <div className="sheet-head">
            <h2 id="stop-h" className="heading">Stop this plan?</h2>
            <p>You keep {stop.percent}% of each stock token. The rest goes back to the funder. Nothing more to pay.</p>
          </div>
          <div className="split">
            <div className="split-row">
              <div><p><strong>You keep</strong></p><p className="row-sub">the tokens you have paid for</p></div>
              <span className="fig">{stop.keep.map(amount).join('\n')}</span>
            </div>
            <div className="split-row">
              <div><p><strong>Goes to the funder</strong></p><p className="row-sub">the tokens not paid for</p></div>
              <span className="fig" style={{ color: 'var(--graphite)' }}>{stop.back.map(amount).join('\n')}</span>
            </div>
            <div className="split-row">
              <p style={{ color: 'var(--graphite)' }}>You've paid so far</p>
              <span className="fig" style={{ color: 'var(--graphite)' }}>{usd(paid)}</span>
            </div>
          </div>
          <p>You owe nothing more: the {usd(stop.unpaid)} left is not collected. The {usd(p.fee)} fee you paid is not returned. This can't be undone.</p>
          {status}
          <div className="sheet-actions">
            <button className="btn btn-primary" data-autofocus onClick={() => setSheet(false)}>Keep my plan</button>
            <button className="btn btn-danger-outline" disabled={!!busy} onClick={() => run({ label: 'stop', amount: null, fn: 'stop' })}>Stop now</button>
          </div>
        </Sheet>
      )}
    </section>
  );
}
