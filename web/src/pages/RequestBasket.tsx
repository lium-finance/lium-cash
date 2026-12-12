import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { existingBasket, REQUEST_MAX, REQUEST_MIN, REQUEST_TICKERS, type RequestState } from '../../api/_lib/requests';
import { AmountSlider } from '../components/AmountSlider';
import { LIST_PATH, MAX_POSITION_CENTS, MIN_POSITION_CENTS } from '../config';
import { DISCLOSURE } from '../lib/baskets';
import { StockLogo, stockName } from '../lib/stocks';

type Step = { kind: 'idle' } | { kind: 'busy' } | { kind: 'error'; text: ReactNode } | { kind: 'sent'; mix: string[]; state: RequestState };

/** The brand rule: the word LIUM is always set in the LIUM face. */
function Lium() { return <span className="lium">LIUM</span>; }

const list = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
/** What the buyer is told once the request is in, by the team's decision on that mix so far. */
const SENT: Record<RequestState, ReactNode> = {
  pending: <>It is waiting for the <Lium /> cash team. If they approve it, it appears in the list of baskets.</>,
  approved: <>The <Lium /> cash team has already approved this mix. It appears in the list of baskets when it opens.</>,
  declined: <>The <Lium /> cash team has looked at this mix before and decided not to open it.</>,
};
const RANGE = { min: Number(MIN_POSITION_CENTS / 100n), max: Number(MAX_POSITION_CENTS / 100n), step: 50 };

/**
 * Ask for a basket of your own (the owner's decision of 13 Dec 2026). The buyer picks 2 to 7 of the stock tokens a
 * LIUM cash basket can hold and about how much they would put in; the request goes to /api/requests and waits for the
 * team's review. Nothing is bought and nothing is paid on this page, and no wallet is needed.
 */
export function RequestBasket() {
  const [picked, setPicked] = useState<string[]>([]);
  const [amount, setAmount] = useState(250);
  const [step, setStep] = useState<Step>({ kind: 'idle' });

  const same = existingBasket(picked);
  const full = picked.length >= REQUEST_MAX;
  const reason = picked.length < REQUEST_MIN ? `Pick at least ${REQUEST_MIN} stock tokens.`
    : same ? `That mix is ${same.name}. It is already in the list.`
      : step.kind === 'busy' ? 'Sending…' : null;

  async function send() {
    setStep({ kind: 'busy' });
    try {
      const res = await fetch('/api/requests', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tickers: picked, amountUsd: amount }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return setStep({ kind: 'error', text: `${body.message ?? 'We could not send your request.'} Nothing was sent.` });
      setStep({ kind: 'sent', mix: picked, state: body.state as RequestState });
    } catch {
      setStep({ kind: 'error', text: <>We could not reach <Lium /> cash. Nothing was sent. Check your connection and try again.</> });
    }
  }

  if (step.kind === 'sent') {
    return (
      <section className="section stack-4 request" aria-labelledby="request-h">
        <h1 id="request-h" className="heading">Sent <em>for review.</em></h1>
        <div className="notice notice-ink" role="status">
          <p className="notice-title">{list(step.mix)}</p>
          <p style={{ margin: 'var(--space-2) 0 0' }}>{SENT[step.state]}</p>
        </div>
        <p className="legal">A request is not a plan. Nothing was bought and nothing was paid.</p>
        <Link to={LIST_PATH} className="btn btn-primary">See the baskets you can buy today</Link>
        <button type="button" className="btn btn-outline" onClick={() => { setPicked([]); setStep({ kind: 'idle' }); }}>Ask for another mix</button>
      </section>
    );
  }

  return (
    <section className="section stack-4 request" aria-labelledby="request-h">
      <Link to={LIST_PATH} className="back-link">‹ Baskets</Link>
      <h1 id="request-h" className="heading">Build <em>your own basket.</em></h1>
      <p className="intro-sub">
        Pick the stock tokens you want on one plan. The <Lium /> cash team reviews every request and decides which baskets to open. Nothing is bought and nothing is paid on this page.
      </p>

      <div className="field">
        <h2 className="label" id="mix-h">Pick {REQUEST_MIN} to {REQUEST_MAX}</h2>
        <div className="chips chips-stock" role="group" aria-labelledby="mix-h">
          {REQUEST_TICKERS.map((t) => {
            const on = picked.includes(t);
            return (
              <button key={t} type="button" className="chip" aria-pressed={on} disabled={!on && full} aria-describedby="mix-help"
                onClick={() => setPicked(on ? picked.filter((p) => p !== t) : [...picked, t])}>
                <StockLogo symbol={t} size={20} />
                <span>{t}<span className="sr-only">, {stockName(t)}</span></span>
              </button>
            );
          })}
        </div>
        <p id="mix-help" className="field-help">
          {picked.length === 0 ? 'A basket is always split in equal dollar parts.'
            : full ? `${REQUEST_MAX} is the most a basket holds. Take one out to add another.`
              : `${picked.length} picked${picked.length >= REQUEST_MIN ? `: ${(100 / picked.length).toFixed(picked.length === 3 || picked.length > 5 ? 1 : 0)}% each` : ''}.`}
        </p>
      </div>

      <div className="field">
        <h2 className="label" id="amount-h">About how much you would put in</h2>
        <AmountSlider value={amount} range={RANGE} onChange={setAmount} describedBy="amount-help" />
        <p id="amount-help" className="field-help">This tells the team how much interest there is in the mix. It is not an order.</p>
      </div>

      <div aria-live="polite">
        {step.kind === 'error' && <p className="notice notice-error" role="alert">{step.text}</p>}
      </div>
      <div>
        <button type="button" className="btn btn-primary" disabled={!!reason} onClick={send}>Send for review</button>
        {reason && <p className="btn-reason">{reason}</p>}
      </div>
      <p className="legal">
        A request is not a plan, and <Lium /> cash may decide not to open a basket. {DISCLOSURE}
      </p>
    </section>
  );
}
