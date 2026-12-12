import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useAccount, usePublicClient, useReadContract } from 'wagmi';
import { useQueryClient } from '@tanstack/react-query';
import { ownTerms } from '../../api/_lib/own-pricing';
import { AMOUNT_CHIPS, LIST_PATH, MAX_POSITION_CENTS, MIN_POSITION_CENTS, network } from '../config';
import { AccessSheet } from '../components/AccessSheet';
import { AmountSlider } from '../components/AmountSlider';
import { WalletButton } from '../components/Layout';
import { Sheet } from '../components/Sheet';
import { basketBookClientAbi, erc20Abi } from '../lib/abi';
import { useAccess, useAcknowledged } from '../lib/access';
import { BASKET_START, chipsWithin, parseCents, pickedOrStart, sliderRange, UNITS_PER_CENT, type Limits } from '../lib/amount';
import { AVAILABILITY_LABEL, basketAmountError, BUSY_TEXT, closedHoursNote, closedReason, DISCLOSURE, openErrorText, openPlanArgs, quoteProblem, setupSteps, useOwnBaskets, type OwnQuoteResponse } from '../lib/baskets';
import { date, short, usd } from '../lib/format';
import { hasLogo, StockLogo } from '../lib/stocks';
import { contractError, feeLine, isAboveBand, isPoolBusy, isRejection, SponsorUnavailable, TxReverted, useSend, type TxCall } from '../lib/tx';

type Step = { kind: 'idle' } | { kind: 'busy'; text: string } | { kind: 'error'; text: string; retry?: boolean };

const LAUNCH: Limits = { min: MIN_POSITION_CENTS, max: MAX_POSITION_CENTS, reason: 'launch' };
/** Cents as a figure with two decimals: "$299.00". */
const money = (cents: bigint) => usd(cents * UNITS_PER_CENT);
/** What the buyer agrees to before a first basket plan (the keep rule). */
const RULE = 'I pay 25% and a fee today and the rest in three payments. If I stop paying, I keep the tokens I have paid for, the rest go back to the funder, and I owe nothing more.';

/**
 * Set up a basket plan: 25% down and a fee today, three payments, no interest. Every number comes from the pricing
 * rule (own-pricing); the signed quote must match it before anything is sent. A basket that is not open yet shows
 * its price with the button switched off.
 */
export function SetBasket() {
  const { key = '' } = useParams();
  const navigate = useNavigate();
  const view = useOwnBaskets().find((v) => v.basket.key === key);
  const book = network.basketBook;

  const [picked, setAmountText] = useState<string | null>(null);
  const limits = view?.limits ?? LAUNCH;
  const range = sliderRange(limits);
  // Until the buyer picks, the slider sits on an amount a plan can start with.
  const amountText = pickedOrStart(picked, BASKET_START, AMOUNT_CHIPS, limits);
  const cents = parseCents(amountText);
  const terms = cents !== null && cents > 0n ? ownTerms(key, cents) : null;

  const { address, isConnected } = useAccount();
  const client = usePublicClient();
  const tx = useSend();
  const access = useAccess(address);
  const [ack, setAcked] = useAcknowledged(address);
  const queryClient = useQueryClient();
  const balance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'balanceOf', args: address ? [address] : undefined, query: { enabled: !!address } });
  const allowance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: address && book ? [address, book] : undefined, query: { enabled: !!address && !!book } });
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [feeAsk, setFeeAsk] = useState(false);
  const [sheet, setSheet] = useState<'access' | 'review' | null>(null);

  if (!view) {
    return (
      <section className="section">
        <p>We don't have that basket.</p>
        <Link to={LIST_PATH}>See the baskets and stocks</Link>
      </section>
    );
  }

  const { basket } = view;
  const n = basket.tickers.length;
  const amountError = basketAmountError(cents, limits);
  const payToday = terms ? terms.payTodayCents * UNITS_PER_CENT : undefined;
  // Why no plan can start here at all (the wallet does not matter), then why this wallet cannot pay now.
  const blocked = (view.state === 'full' ? amountError : closedReason(view.state, key)) ?? amountError ?? (terms ? null : 'This basket has no price right now.');
  const walletReason =
    step.kind === 'busy' ? step.text
      : isConnected && terms && balance.data !== undefined && balance.data < payToday! ? `You need ${money(terms.payTodayCents)} USDC in this wallet.`
        : isConnected && tx.needsEth ? `You need a little ${network.testnet ? 'Base Sepolia ' : ''}ETH in this wallet for the network fee (about $0.01).`
          : null;
  const disabledReason = blocked ?? walletReason;
  // Said first, above the amount: a basket that cannot take a plan today, whatever the amount or the wallet.
  const cannot = view.state === 'checking' || view.state === 'full' ? null : closedReason(view.state, key);
  const asks = tx.batches || (allowance.data ?? 0n) >= (payToday ?? 0n) ? 1 : 2;

  async function getQuote(): Promise<OwnQuoteResponse | null> {
    setStep({ kind: 'busy', text: 'Getting your price…' });
    const res = await fetch('/api/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buyer: address, basket: key, amountUsd: amountText.replace(/[$,\s]/g, '') }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setStep({ kind: 'error', text: `${body.message ?? 'We could not get a price.'} Nothing was paid.` });
      return null;
    }
    // The quote must be the deal on this screen: the same fee and the same total today. If not, nothing is sent.
    const problem = quoteProblem(body as OwnQuoteResponse, terms!, book, network.chain.id);
    if (problem) {
      setStep({ kind: 'error', text: `${problem} Nothing was paid.` });
      return null;
    }
    return body as OwnQuoteResponse;
  }

  const approveCall = (amount: bigint): TxCall => ({ label: 'allow USDC', address: network.usdc, abi: erc20Abi, functionName: 'approve', args: [book!, amount] });
  const openCall = (r: OwnQuoteResponse): TxCall => ({ label: 'start plan', address: book!, abi: basketBookClientAbi, functionName: 'openPlan', args: openPlanArgs(r), headroom: true });

  /** Pay, as SetPlan: smart wallets confirm approve + start in one go; other wallets allow USDC first, then get the quote. */
  async function start(sponsor = true) {
    if (!address || !client || !book || payToday === undefined) return;
    setFeeAsk(false);
    const busy = (text: string) => setStep({ kind: 'busy', text });
    try {
      if (tx.batches) {
        const r = await getQuote();
        if (!r) return;
        const maxPay = BigInt(r.maxPay);
        await tx.send((allowance.data ?? 0n) < maxPay ? [approveCall(maxPay), openCall(r)] : [openCall(r)], busy, { sponsor });
      } else {
        const needsAllowance = (allowance.data ?? 0n) < payToday;
        if (needsAllowance) {
          await tx.send([approveCall(payToday)], (t) => busy(`Step 1 of 2: allow USDC. ${t}`));
          await allowance.refetch();
        }
        const r = await getQuote(); // its total today equals payToday, or it was refused
        if (!r) return;
        await tx.send([openCall(r)], (t) => busy(needsAllowance ? `Step 2 of 2: start plan. ${t}` : t));
      }
    } catch (e) {
      if (e instanceof SponsorUnavailable) {
        setStep({ kind: 'idle' });
        setFeeAsk(true);
        return;
      }
      // Try again is offered only when nothing can still land: the contract or the market refused, or the network
      // confirmed the failure. After a timeout the transaction may yet go through.
      // The pool's router refuses a buy outside the price band before BasketBook does: the same words as ShortUnits.
      const refusal = openErrorText(contractError(e, basketBookClientAbi) ?? (isAboveBand(e) ? 'ShortUnits' : null));
      setStep({
        kind: 'error',
        retry: !isRejection(e) && (refusal ? refusal.retry : isPoolBusy(e) || e instanceof TxReverted),
        text: isRejection(e) ? 'You cancelled in your wallet. Nothing was paid.'
          : refusal ? refusal.text
            : isPoolBusy(e) ? BUSY_TEXT
              : e instanceof TxReverted ? 'The plan did not start. No USDC was paid. Try again.'
                : 'Something went wrong before the plan started. Nothing was paid unless your wallet shows a confirmed payment. Check Your plans before trying again.',
      });
      return;
    }
    // The plan is open. Failing to find its number must not look like a failed payment.
    busy('Plan started. Opening it…');
    const ids = await client.readContract({ address: book, abi: basketBookClientAbi, functionName: 'planIdsOf', args: [address] }).then((r) => r as readonly bigint[], () => null);
    navigate(ids?.length ? `/plans/basket/${ids[ids.length - 1]}` : '/plans', { state: { started: true } });
  }

  const now = Math.floor(Date.now() / 1000);
  const onDay = (day: number) => date(now + day * 86_400);
  const count = terms?.instalmentCents.length ?? 0;
  const equal = !!terms && terms.instalmentCents.every((c) => c === terms.instalmentCents[0]);
  const total = terms ? terms.positionCents + terms.feeCents : 0n;
  // Paper draws the basket as a row of logos. A stock with no drawn logo is two letters, so its ticker stays under it.
  const named = !basket.tickers.every(hasLogo);
  const status = (
    <div aria-live="polite" className="stack">
      {step.kind === 'busy' && <p className="notice notice-busy">{step.text}</p>}
      {step.kind === 'error' && <p className="notice notice-error">{step.text}</p>}
      {step.kind === 'error' && step.retry && <button className="btn btn-outline btn-sm" disabled={!!disabledReason} onClick={() => start()}>Try again</button>}
      {feeAsk && (
        <div className="notice stack" role="alert">
          <p style={{ margin: 0 }}>Free network fees aren't available right now. You can pay the fee yourself: about $0.01 in ETH. Nothing has been paid yet.</p>
          <button className="btn btn-outline btn-sm" onClick={() => start(false)}>Pay the fee and continue</button>
        </div>
      )}
    </div>
  );

  return (
    <div className="two-col" style={{ marginTop: 'var(--space-4)' }}>
      <section aria-labelledby="basket-h" className="stack-4">
        <Link to={LIST_PATH} className="back-link">‹ Baskets</Link>
        <div className="basket-head">
          <span className="disc disc-lg disc-count" aria-hidden="true">{n}</span>
          <div>
            <h1 id="basket-h" className="title">{basket.name}</h1>
            <p className="row-sub fig" style={{ margin: 0 }}>{n} stock tokens · equal parts</p>
          </div>
        </div>
        {cannot && <p className="notice" role="status">{cannot}</p>}
        <ul className="logo-row" aria-label="In this basket">
          {basket.tickers.map((t) => (
            <li key={t}>
              <StockLogo symbol={t} size={44} />
              <span className={named ? 'row-sub fig' : 'sr-only'}>{t}</span>
            </li>
          ))}
        </ul>
        <p className="legal">
          {basket.blurb} These are Coinbase stock tokens on Base.{terms ? ` About ${money(terms.positionCents / BigInt(n))} of each, bought together at today's prices.` : ''}
        </p>
        {basket.why && <p className="legal"><strong>Why we made it.</strong> {basket.why}</p>}

        <div className="field" style={{ marginTop: 'var(--space-8)' }}>
          <h2 className="label" id="amount-h">How much to buy</h2>
          <div className="chips chips-fill" role="group" aria-labelledby="amount-h">
            {chipsWithin(AMOUNT_CHIPS, limits).map((a) => (
              <button key={a} className="chip" aria-pressed={cents === BigInt(a) * 100n} onClick={() => setAmountText(String(a))}>
                ${a.toLocaleString('en-US')}
              </button>
            ))}
          </div>
          <AmountSlider value={Number(amountText)} range={range} onChange={(a) => setAmountText(String(a))} describedBy="amount-help" />
          {amountError || !range
            ? <p id="amount-help" className="field-error">{amountError}</p>
            : <p id="amount-help" className="field-help">
                {range.max === range.min ? `Only $${range.min} fits today's limit` : `In $${range.step} steps, from $${range.min} to $${range.max.toLocaleString('en-US')}${limits.max < MAX_POSITION_CENTS ? ' today' : ''}`}, split equally across the {n} stock tokens.
              </p>}
        </div>
      </section>

      <section aria-labelledby="deal-h" className="stack-4 basket-deal">
        {terms && (
          <p className="plan-line">
            Pay <strong>{money(terms.payTodayCents)}</strong> today, then{' '}
            <strong>{equal ? `${count} payments of ${money(terms.instalmentCents[0])}` : `${count} payments, ${money(terms.principalCents)} in all`}</strong>. No interest.
          </p>
        )}
        <div className="card">
          <div className="card-head card-head-lined">
            <h2 id="deal-h" className="label">You pay today</h2>
            <span className="fig fig-lg">{terms ? money(terms.payTodayCents) : '–'}</span>
          </div>
          {terms && (
            <>
              <p className="legal" style={{ marginTop: 'var(--space-3)' }}>
                {money(terms.downCents)} down payment ({terms.price.downBps / 100}%) + {money(terms.feeCents)} fee
              </p>
              <ol className="sched sched-boxed">
                {setupSteps(terms).map((s) => (
                  <li key={s.number} className="sched-row" data-state={s.number === 0 ? 'today' : 'later'}>
                    <span className="sched-dot" aria-hidden="true" />
                    <span>{s.number === 0 ? 'Today' : `${s.number} · ${onDay(s.day)}`}</span>
                    <span>{money(s.cents)}</span>
                    <span className="sched-note">{s.ownedAfter}% yours</span>
                  </li>
                ))}
              </ol>
              <dl className="kv-tall">
                <div className="kv"><dt>Stock tokens you get</dt><dd>{money(terms.positionCents)}</dd></div>
                <div className="kv"><dt>Fee, paid today</dt><dd>{money(terms.feeCents)}</dd></div>
                <div className="kv kv-total"><dt>Total you pay</dt><dd>{money(total)}</dd></div>
              </dl>
            </>
          )}
          {view.closedHours && view.state === 'open' && (
            <div className="sunken" style={{ margin: 'var(--space-2) 0 var(--space-3)' }}><p>{closedHoursNote(view.bandBps)}</p></div>
          )}
          {blocked || isConnected ? (
            <>
              <button className="btn btn-primary" disabled={!!disabledReason} onClick={() => setSheet(access.data?.ready && ack ? 'review' : 'access')}>
                Review and pay{terms ? ` ${money(terms.payTodayCents)}` : ''}
              </button>
              {disabledReason && <p className="btn-reason">{cannot ? `${AVAILABILITY_LABEL[view.state]}.` : disabledReason}</p>}
            </>
          ) : (
            <WalletButton onInk={false} label="Connect to continue" />
          )}
          {sheet !== 'review' && <div style={{ marginTop: 'var(--space-3)' }}>{status}</div>}
          {/* Under the button: the review sheet says the same above "Pay", and the button stays on the first screen. */}
          <p className="legal" style={{ margin: 'var(--space-2) 0 0' }}>
            No interest. Each payment makes more of every stock token yours. You can stop at any time: you keep the tokens you have paid for, the rest go back to the funder who paid for them, and you owe nothing more.
            {terms ? ` This basket's fee was last set on ${date(Date.parse(`${terms.price.volsAsOf}T00:00:00Z`) / 1000, 'UTC')}.` : ''} {DISCLOSURE}
          </p>
        </div>
      </section>

      {sheet === 'access' && address && (
        <AccessSheet wallet={address} access={access.data} ack={ack} onAck={setAcked} rule={RULE}
          onUpdate={(a) => queryClient.setQueryData(['access', address.toLowerCase()], a)}
          onReady={() => setSheet('review')} onClose={() => setSheet(null)} />
      )}
      {sheet === 'review' && terms && book && (
        <Sheet labelledBy="review-h" onClose={() => setSheet(null)}>
          <div className="card-head">
            <h2 id="review-h" className="heading">Review your plan</h2>
            <button className="link-btn" onClick={() => setSheet(null)}>Edit</button>
          </div>
          <dl className="kv-sheet">
            <div className="kv"><dt>You get</dt><dd>{money(terms.positionCents)} of {basket.name} · {n} stock tokens</dd></div>
            <div className="kv"><dt>Leaves your wallet now</dt><dd><strong>−{money(terms.payTodayCents).slice(1)} USDC</strong></dd></div>
            <div className="kv">
              <dt>Then</dt>
              <dd>{equal ? `${count} × ${money(terms.instalmentCents[0])}` : `${count} payments, ${money(terms.principalCents)} in all`}, from {onDay(terms.price.dueDays[0])}</dd>
            </div>
            <div className="kv kv-total"><dt>Total you pay</dt><dd>{money(total)}</dd></div>
            <div className="kv"><dt>Held in</dt><dd><a href={`${network.explorer}/address/${book}`} target="_blank" rel="noreferrer">the contract {short(book)} ↗</a></dd></div>
            <div className="kv"><dt>Network fee</dt><dd>{tx.sponsored ? 'None: LIUM cash pays it' : `${network.chain.name} · about $0.01 in ETH`}</dd></div>
          </dl>
          <div className="sunken">
            <p className="label">Your wallet will ask {asks === 1 ? 'once' : 'twice'}</p>
            {asks === 2 && <p>1. Allow USDC: {money(terms.payTodayCents)}, for this plan only.</p>}
            <p>{asks === 2 ? '2. ' : ''}Start plan: pays {money(terms.payTodayCents)} and buys the {n} stock tokens.</p>
          </div>
          <p className="legal">No interest. You can stop at any time: you keep the tokens you have paid for and owe nothing more. {DISCLOSURE}</p>
          {status}
          <button className="btn btn-primary" disabled={!!disabledReason} onClick={() => start()}>Pay {money(terms.payTodayCents)} USDC</button>
          <p className="btn-reason">{walletReason && step.kind !== 'busy' ? walletReason : feeLine(tx, asks)}</p>
        </Sheet>
      )}
    </div>
  );
}
