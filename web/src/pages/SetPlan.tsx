import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { Address, Hex } from 'viem';
import { useAccount, usePublicClient, useReadContract, useReadContracts } from 'wagmi';
import { paymentSchedule } from '../../api/_lib/schedule';
import { AMOUNT_CHIPS, LIST_PATH, MAX_POSITION_CENTS, MIN_POSITION_CENTS, network } from '../config';
import { erc20Abi, planBookClientAbi } from '../lib/abi';
import { amountError as checkAmount, amountLimits, chipsWithin, clampCents, parseCents, startAmount, UNITS_PER_CENT } from '../lib/amount';
import { date, dateTime, duration, price, usd, usdCents } from '../lib/format';
import { yearlyRate } from '../lib/baskets';
import { useMarket, useMenu, useStocks } from '../lib/hooks';
import { StockLogo, stockName } from '../lib/stocks';
import { feedDollars, seriesFor, usePrices } from '../lib/prices';
import { PriceChart } from '../components/Price';
import { feeLine, isPoolBusy, isRejection, SponsorUnavailable, TxReverted, useSend, type TxCall } from '../lib/tx';
import { useFunded } from '../lib/plans';
import { useAccess, useAcknowledged } from '../lib/access';
import { AccessSheet } from '../components/AccessSheet';
import { WalletButton } from '../components/Layout';
import { useQueryClient } from '@tanstack/react-query';

const PERIOD = network.testnet ? 3600 : 30 * 86400;
const GRACE = network.testnet ? 600 : 3 * 86400;

type Step = { kind: 'idle' } | { kind: 'busy'; text: string } | { kind: 'error'; text: string; retry?: boolean };

interface QuoteResponse {
  quote: { buyer: Address; stock: Address; principal: string; downBps: number; ratePpb: number; feeBps: number; periods: number; period: number; grace: number; expiry: string; nonce: string };
  signature: Hex;
  maxPay: string;
}

export function SetPlan() {
  const { symbol = '' } = useParams();
  const navigate = useNavigate();
  const menu = useMenu();
  const stock = menu.data?.stocks.find((s) => s.symbol === symbol);
  const [live] = useStocks(stock ? [stock.address] : []);
  const market = useMarket();
  const prices = usePrices();
  const closed = market.data?.[0]?.status === 'success' ? (market.data[0].result as boolean) : false;

  // A plan length comes at one or more down payments; the rate falls as the down payment rises (as SetBasket).
  const lengths = useMemo(() => [...new Set((stock?.terms ?? []).map((t) => t.periods))].sort((a, b) => a - b), [stock]);
  const [periodsPick, setPeriods] = useState<number | null>(null);
  const [downPick, setDown] = useState<number | null>(null);
  const periods = periodsPick !== null && lengths.includes(periodsPick) ? periodsPick : lengths[lengths.length - 1];
  const downs = useMemo(() => (stock?.terms ?? []).filter((t) => t.periods === periods).sort((a, b) => a.downBps - b.downBps), [stock, periods]);
  const term = downs.find((t) => t.downBps === downPick) ?? downs[0];
  const [typed, setAmountText] = useState<string | null>(null);
  const room = useReadContract({
    address: network.planBook!, abi: planBookClientAbi, functionName: 'capacityLeft', args: stock ? [stock.address] : undefined,
    query: { enabled: !!stock && !!network.planBook, refetchInterval: 60_000 },
  });
  const funded = useFunded(network.planBook);
  const limits = amountLimits({
    minCents: MIN_POSITION_CENTS, launchMaxCents: MAX_POSITION_CENTS, downBps: term?.downBps ?? 0,
    maxPrincipal: live?.config?.maxPrincipal, room: room.data as bigint | undefined, funded,
  });
  // Until the buyer types, the field holds an amount a plan can start with.
  const amountText = typed ?? startAmount(1000, AMOUNT_CHIPS, limits);
  const cents = parseCents(amountText);
  const amountError = checkAmount(cents, limits);

  const principal = cents !== null && term ? (cents * UNITS_PER_CENT * BigInt(10_000 - term.downBps)) / 10_000n : 0n;
  const reads = useReadContracts({
    contracts: [
      { address: network.planBook!, abi: planBookClientAbi, functionName: 'quoteDown', args: [principal, BigInt(term?.downBps ?? 0)] },
      { address: network.planBook!, abi: planBookClientAbi, functionName: 'instalmentFor', args: [principal, BigInt(term?.ratePpb ?? 0), BigInt(term?.periods ?? 1)] },
    ],
    query: { enabled: !!term && principal > 0n && !amountError },
  });
  const down = reads.data?.[0]?.status === 'success' ? (reads.data[0].result as bigint) : undefined;
  const instalment = reads.data?.[1]?.status === 'success' ? (reads.data[1].result as bigint) : undefined;
  const schedule = term && instalment !== undefined ? paymentSchedule(principal, BigInt(term.ratePpb), term.periods, instalment) : null;
  const total = down !== undefined && schedule ? down + schedule.payments.reduce((a, b) => a + b, 0n) : undefined;

  const { address, isConnected } = useAccount();
  const client = usePublicClient();
  const tx = useSend();
  const [feeAsk, setFeeAsk] = useState(false);
  const access = useAccess(address);
  const [ack, setAcked] = useAcknowledged(address);
  const [accessOpen, setAccessOpen] = useState(false);
  const queryClient = useQueryClient();
  const balance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'balanceOf', args: address ? [address] : undefined, query: { enabled: !!address } });
  const allowance = useReadContract({ address: network.usdc, abi: erc20Abi, functionName: 'allowance', args: address ? [address, network.planBook!] : undefined, query: { enabled: !!address } });
  const [step, setStep] = useState<Step>({ kind: 'idle' });

  if (menu.isLoading) return <p className="section skeleton">Loading…</p>;
  if (!stock || !term) {
    return (
      <section className="section">
        <p>That stock isn't offered right now.</p>
        <Link to={LIST_PATH}>See the stocks</Link>
      </section>
    );
  }

  const payToday = down;
  const disabledReason =
    menu.data?.stale ? 'Prices are updating. Try again in a few minutes.'
      : closed ? 'New plans start while the US market is open, Monday to Friday.'
        : live?.config && !live.config.enabled ? 'This stock is not taking new plans right now.'
          : amountError ? amountError
            : step.kind === 'busy' ? step.text
              : isConnected && payToday !== undefined && balance.data !== undefined && balance.data < payToday ? `You need ${usd(payToday)} USDC in this wallet.`
                : isConnected && tx.needsEth ? `You need a little ${network.testnet ? 'Base Sepolia ' : ''}ETH in this wallet for the network fee (about $0.01).`
                  : null;

  async function getQuote(): Promise<QuoteResponse | null> {
    setStep({ kind: 'busy', text: 'Getting your price…' });
    const res = await fetch('/api/quote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buyer: address, stock: stock!.address, amountUsd: amountText.replace(/[$,\s]/g, ''), periods: term!.periods, downBps: term!.downBps }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setStep({ kind: 'error', text: `${body.message ?? 'We could not get a price.'} Nothing was paid.` });
      return null;
    }
    const q = (body as QuoteResponse).quote;
    if (q.downBps !== term!.downBps || q.ratePpb !== term!.ratePpb) {
      await menu.refetch();
      setStep({ kind: 'error', text: 'Price updated. Check the numbers and press the button again.' });
      return null;
    }
    return body as QuoteResponse;
  }

  const approveCall = (amount: bigint): TxCall => ({ label: 'allow USDC', address: network.usdc, abi: erc20Abi, functionName: 'approve', args: [network.planBook!, amount] });
  const openCall = (r: QuoteResponse): TxCall => {
    const q = r.quote;
    const tuple = {
      buyer: q.buyer, stock: q.stock, principal: BigInt(q.principal), downBps: q.downBps, ratePpb: q.ratePpb, feeBps: q.feeBps,
      periods: q.periods, period: q.period, grace: q.grace, expiry: BigInt(q.expiry), nonce: BigInt(q.nonce),
    };
    return { label: 'start plan', address: network.planBook!, abi: planBookClientAbi, functionName: 'openPlan', args: [tuple, r.signature, BigInt(r.maxPay), 0n] };
  };

  /**
   * Pay (D6, D7): smart wallets get the quote first and confirm approve + start in one go; other wallets allow USDC
   * first (it takes a block), then get the quote, so the quote's two minutes are not spent waiting on the approval.
   */
  async function start(sponsor = true) {
    if (!address || payToday === undefined || !client) return;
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
        const r = await getQuote();
        if (!r) return;
        const maxPay = BigInt(r.maxPay);
        if (((await allowance.refetch()).data ?? 0n) < maxPay) await tx.send([approveCall(maxPay)], (t) => busy(`Allow USDC. ${t}`));
        await tx.send([openCall(r)], (t) => busy(needsAllowance ? `Step 2 of 2: start plan. ${t}` : t));
      }
    } catch (e) {
      if (e instanceof SponsorUnavailable) {
        setStep({ kind: 'idle' });
        setFeeAsk(true);
        return;
      }
      // Try again is offered only when nothing can still land: the market refused before anything was sent, or the
      // network confirmed the failure. After a timeout the first transaction may yet go through.
      setStep({
        kind: 'error', retry: !isRejection(e) && (isPoolBusy(e) || e instanceof TxReverted),
        text: isRejection(e) ? 'You cancelled in your wallet. Nothing was paid.'
          : isPoolBusy(e) ? 'The market was busy for a moment, so the plan did not start. No USDC was paid. Try again: it usually works the second time.'
            : e instanceof TxReverted ? 'The plan did not start. No USDC was paid. Try again.'
              : 'Something went wrong before the plan started. Nothing was paid unless your wallet shows a confirmed payment. Check Your plans before trying again.',
      });
      return;
    }
    // The plan is open. Failing to find its number must not look like a failed payment.
    busy('Plan started. Opening it…');
    const ids = await client.readContract({ address: network.planBook!, abi: planBookClientAbi, functionName: 'planIdsOf', args: [address] }).then((r) => r as readonly bigint[], () => null);
    navigate(ids?.length ? `/plans/${ids[ids.length - 1]}` : '/plans');
  }

  const now = Math.floor(Date.now() / 1000);
  const every = network.testnet ? 'hourly' : 'monthly';
  const series = seriesFor(prices.data, stock.symbol);
  const each = feedDollars(live?.price);
  const about = cents !== null && !amountError && each ? (Number(cents) / 100 / each).toLocaleString('en-US', { maximumSignificantDigits: 3 }) : null;
  const pays = schedule?.payments ?? [];
  // Every payment but the last is the same; the last is whatever is left, so it is named when it differs.
  const lastDiffers = pays.length > 1 && pays[pays.length - 1] !== pays[0];
  return (
    <div className="two-col" style={{ marginTop: 'var(--space-4)' }}>
      <section aria-labelledby="stock-h" className="plan-form">
        <Link to={LIST_PATH} className="back-link">‹ Stocks</Link>
        <div className="basket-head">
          <StockLogo symbol={stock.symbol} size={56} />
          <div>
            <h1 id="stock-h" className="title">{stockName(stock.symbol)}</h1>
            <p className="row-sub fig" style={{ margin: 0 }}>
              {stock.symbol} · {live?.price !== undefined ? price(live.price) : '…'} today's price
            </p>
          </div>
        </div>
        {series && <PriceChart s={series} live={each} name={stockName(stock.symbol)} />}

        <div className="field">
          <h2 className="label" id="amount-h">How much stock</h2>
          <div className="chips chips-fill" role="group" aria-labelledby="amount-h">
            {chipsWithin(AMOUNT_CHIPS, limits).map((a) => (
              <button key={a} className="chip" aria-pressed={cents === BigInt(a) * 100n} onClick={() => setAmountText(String(a))}>
                ${a.toLocaleString('en-US')}
              </button>
            ))}
          </div>
          <label className="sr-only" htmlFor="amount">Amount in dollars</label>
          <div className="input-box">
            <span aria-hidden="true">$</span>
            <input id="amount" inputMode="decimal" value={amountText}
              aria-invalid={!!amountError} aria-describedby="amount-help" onChange={(e) => setAmountText(e.target.value)}
              onBlur={() => { const c = clampCents(cents, limits); if (c !== null && c !== cents) setAmountText(usdCents(c).slice(1)); }} />
            {about && <span className="input-note">about {about} {stock.symbol}</span>}
          </div>
          {amountError ? <p id="amount-help" className="field-error">{amountError}</p> : <p id="amount-help" className="field-help">From {usdCents(limits.min)} up to {usdCents(limits.max)} per plan.</p>}
        </div>

        <fieldset className="field">
          <legend className="label">Pay in</legend>
          <div className="segmented">
            {lengths.map((n) => {
              const options = (stock.terms ?? []).filter((t) => t.periods === n).map((t) => t.downBps);
              return (
                <span key={n} style={{ display: 'contents' }}>
                  <input type="radio" id={`p${n}`} name="periods" checked={periods === n} onChange={() => setPeriods(n)} />
                  <label htmlFor={`p${n}`}>
                    Pay in {n}
                    <small>{options.length > 1 ? 'from ' : ''}{Math.min(...options) / 100}% now</small>
                  </label>
                </span>
              );
            })}
          </div>
        </fieldset>

        <div className="field">
          <h2 className="label" id="down-h">Pay now</h2>
          <div className="chips" role="group" aria-labelledby="down-h">
            {downs.map((t) => (
              <button key={t.downBps} className="chip" aria-pressed={term.downBps === t.downBps} onClick={() => setDown(t.downBps)}>
                {t.downBps / 100}%{network.testnet ? '' : ` · ${yearlyRate(t.ratePpb)}% a year`}
              </button>
            ))}
          </div>
          {downs.length > 1 && <p className="field-help">Paying more now lowers the interest rate on the rest.</p>}
        </div>
      </section>

      <section aria-labelledby="deal-h" className="stack-4 basket-deal">
        {payToday !== undefined && pays.length > 0 && (
          <p className="plan-line">
            Pay <strong>{usd(payToday)}</strong> today, then{' '}
            <strong>{pays.length} {every} payments of {usd(pays[0])}</strong>{lastDiffers ? `, the last ${usd(pays[pays.length - 1])}` : ''}.
          </p>
        )}
        <div className="card" aria-busy={reads.isLoading}>
        <div className="card-head card-head-lined">
          <h2 id="deal-h" className="label">You pay today</h2>
          <span className="fig fig-lg">{payToday !== undefined ? usd(payToday) : <span className="skeleton">$000.00</span>}</span>
        </div>
        {pays.length > 0 && (
          <ol className="sched sched-boxed">
            {pays.map((amt, i) => (
              <li key={i} className="sched-row" data-state={i === 0 ? 'today' : 'later'}>
                <span className="sched-dot" aria-hidden="true" />
                <span><span className="sr-only">Payment </span>{i + 1} · {(network.testnet ? dateTime : date)(now + (i + 1) * PERIOD)}</span>
                <span>{usd(amt)}</span>
              </li>
            ))}
          </ol>
        )}
        <dl className="kv-tall">
          {schedule && (
            <div className="kv">
              <dt>{network.testnet ? 'Interest (test clock)' : `Interest, ${yearlyRate(term.ratePpb)}% APR`}</dt>
              <dd>{usd(schedule.interest)}</dd>
            </div>
          )}
          {total !== undefined && (
            <div className="kv kv-total">
              <dt>Total you pay</dt>
              <dd>{usd(total)}</dd>
            </div>
          )}
        </dl>
        <p className="legal" style={{ margin: 'var(--space-2) 0 var(--space-4)' }}>
          You get the whole position, held for you until it's paid. Each payment is due every {duration(PERIOD)}, with {duration(GRACE)} of grace. Borrowing money costs money. The most you can lose is what you've paid in.
        </p>
        {!isConnected ? (
          <WalletButton onInk={false} label="Connect to continue" />
        ) : (
          <>
            <button className="btn btn-primary" disabled={!!disabledReason || payToday === undefined} onClick={() => (access.data?.ready && ack ? start() : setAccessOpen(true))}>
              Pay {payToday !== undefined ? usd(payToday) : ''} USDC
            </button>
            {disabledReason ? <p className="btn-reason">{disabledReason}</p> : <p className="btn-reason">{feeLine(tx, (allowance.data ?? 0n) < (payToday ?? 0n) ? 2 : 1)}</p>}
            {feeAsk && (
              <div className="notice stack" role="alert" style={{ marginTop: 'var(--space-3)' }}>
                <p style={{ margin: 0 }}>Free network fees aren't available right now. You can pay the fee yourself: about $0.01 in ETH. Nothing has been paid yet.</p>
                <button className="btn btn-outline btn-sm" onClick={() => start(false)}>Pay the fee and continue</button>
              </div>
            )}
          </>
        )}
        {accessOpen && address && (
          <AccessSheet wallet={address} access={access.data} ack={ack} onAck={setAcked}
            onUpdate={(a) => queryClient.setQueryData(['access', address.toLowerCase()], a)}
            onReady={() => { setAccessOpen(false); start(); }} onClose={() => setAccessOpen(false)} />
        )}
        <div aria-live="polite">
          {step.kind === 'error' && <p className="notice notice-error" style={{ marginTop: 'var(--space-3)' }}>{step.text}</p>}
          {step.kind === 'error' && step.retry && <button className="btn btn-outline btn-sm" style={{ marginTop: 'var(--space-3)' }} disabled={!!disabledReason} onClick={() => start()}>Try again</button>}
        </div>
        </div>
      </section>
    </div>
  );
}
