import '../styles/landing.css';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ownTerms, priceBasket } from '../../api/_lib/own-pricing';
import { Mark } from '../components/Layout';
import { Sheet } from '../components/Sheet';
import { DOCS_URL, LIST_PATH, MAX_POSITION_CENTS, MIN_POSITION_CENTS, network } from '../config';
import { SLIDER_STEP } from '../lib/amount';
import { short, usd, usdCents } from '../lib/format';
import { StockLogo } from '../lib/stocks';
import { WHY_BASKETS } from './Home';

/** The baskets the page names: the two that take plans on Base. The ticker line is the one drawn in Paper. */
const SHOWN = [
  { key: 'big-tech-five', tickers: 'AAPL · MSFT · GOOGL · AMZN · META' },
  { key: 'mag-seven', tickers: 'The Five + NVDA · TSLA' },
];
const EXAMPLE_CENTS = 10_000n;

const money = (cents: bigint) => usd(cents, 2);
const list = (xs: (string | number)[]) => `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

function Brand() {
  return (
    <Link to="/" className="brand" aria-label="LIUM cash home">
      <Mark />
      <span><span className="brand-lium">LIUM</span> cash</span>
    </Link>
  );
}

const Lium = () => <span className="lp-lium">LIUM</span>;

function Facts({ title, rows }: { title: string; rows: string[][] }) {
  return (
    <div>
      <p className="lp-label">{title}</p>
      <dl>
        {rows.map(([name, text]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

const WRONG = [
  ['Prices fall', 'Your tokens can be worth less than you paid. The price you pay is fixed on day one and does not follow the market down.'],
  ['The fee stays paid', 'It is not returned if you stop, and it does not shrink if you pay everything early.'],
  ['A missed date ends it', 'Once a payment is late, anyone can end the plan. You keep what you paid for and lose the right to buy the rest at the day-one price.'],
  ['The contract is new', 'It has had no outside audit. Limits are small on purpose. A fault in the code could lose funds.'],
  ["The tokens are Coinbase's", 'Coinbase issues the stock tokens and can pause or freeze them. A pause holds new plans and token transfers until it ends.'],
];
const NOT = [
  ['Not shares', 'Stock tokens are not shares and give no shareholder rights: no vote, no seat at the company.'],
  ['Not a promise of profit', 'Nothing here says the price will rise. You can lose money.'],
  ['Not advice', 'This page is not financial advice and not an offer to buy or sell securities.'],
  ['Not for everyone', 'New plans are not offered in the United States or the United Kingdom.'],
  ['Not a bank or a broker', 'It is a contract between wallets on Base. No deposit insurance and no investor protection scheme covers it.'],
];

/**
 * The lium.cash homepage (Paper "LIUM cash website", artboards 03 and 04). Every dollar amount, fee and date comes
 * from the pricing rule (own-pricing), so the page cannot disagree with what a quote charges. The sentences around
 * them are fixed copy for Base mainnet: the page is routed only there (config.HOMEPAGE).
 */
export function Landing() {
  const [menu, setMenu] = useState(false);
  const t = ownTerms(SHOWN[0].key, EXAMPLE_CENTS);
  if (!t) return null;
  // The menu closes first: closing gives the focus back to its button, at the top of the page. Then the page moves.
  const jump = (id: string) => (e: React.MouseEvent) => {
    e.preventDefault();
    setMenu(false);
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView());
  };
  const days = t.price.dueDays;
  const weeks = Math.round(days[days.length - 1] / 7);
  const downPct = t.price.downBps / 100;
  const partPct = (100 - downPct) / days.length;
  const total = t.positionCents + t.feeCents;
  const count = t.price.basket.tickers.length;
  // What has been paid, and the share of the tokens owned, after the down payment and after each instalment.
  const steps = [t.payTodayCents, ...t.instalmentCents].map((_, i, all) => ({
    paid: all.slice(0, i + 1).reduce((a, b) => a + b, 0n),
    owned: downPct + partPct * i,
  }));
  const whens = ['Today', ...days.map((d) => `Day ${d}`)];
  const book = network.basketBook;
  const bookUrl = book && `${network.explorer}/address/${book}`;

  return (
    <div className="lp">
      <header className="lp-sec lp-ink lp-hero">
        <div className="lp-wrap">
          <div className="lp-nav">
            <Brand />
            <nav aria-label="Main">
              <a href="#how" className="lp-wide">How it works</a>
              <a href="#baskets" className="lp-wide">Baskets</a>
              <a href="#faq" className="lp-wide">FAQ</a>
              <Link to="/plans" className="lp-wide">Your plans</Link>
              <a href={DOCS_URL} className="lp-wide">Docs</a>
              <Link to={LIST_PATH} className="lp-btn lp-btn-sm">Start a plan</Link>
              {/* Below 1280px the links above are not drawn: the same four open from here. */}
              <button type="button" className="lp-menu-btn lp-narrow" aria-haspopup="dialog" onClick={() => setMenu(true)}>Menu</button>
            </nav>
          </div>
          <div className="lp-hero-body">
            <div className="lp-hero-text">
              <p className="lp-badge"><i aria-hidden="true" />Live on Base mainnet · Pay in USDC</p>
              <h1 className="lp-display">Lock today's price. <em>Pay in four.</em></h1>
              <p className="lp-lead">
                Buy now, pay later for a basket of tokenized stocks on Base. Pay {downPct}% and a one-time fee in USDC. The whole basket is bought today. Then {days.length} payments. A basket plan has no interest.
              </p>
              <div className="lp-cta">
                <Link to={LIST_PATH} className="lp-btn">Start a plan</Link>
                <Link to="/plans" className="lp-link">Have a plan? Manage it</Link>
              </div>
              <p className="lp-lead">You can lose money. Not available in the United States or the United Kingdom.</p>
            </div>
            <div className="lp-card lp-plan">
              <div className="lp-plan-head">
                <span className="disc disc-count" aria-hidden="true">{count}</span>
                <div>
                  <p className="lp-plan-name">{usdCents(EXAMPLE_CENTS)} of {t.price.basket.name}</p>
                  <p className="lp-plan-sub">{count} stock tokens · equal parts</p>
                </div>
              </div>
              <div className="lp-plan-pay">
                <div>
                  <p className="lp-label">You pay today</p>
                  <p className="lp-plan-fig">{money(t.payTodayCents)}</p>
                </div>
                <p className="lp-plan-then">then {days.length} × {money(t.instalmentCents[0])}<br />no interest on a basket</p>
              </div>
              <ol className="lp-bar">
                {whens.map((w, i) => <li key={w} className={i === 0 ? 'on' : undefined}>{w}</li>)}
              </ol>
              <p className="lp-plan-total"><span>Total you pay</span><span className="fig">{money(total)}</span></p>
            </div>
          </div>
        </div>
      </header>

      <main>
        <section id="how" className="lp-sec lp-plain">
          <div className="lp-wrap lp-stack">
            <div className="lp-head">
              <p className="lp-label">How it works</p>
              <h2 className="lp-h2">A plan runs <em>{weeks} weeks.</em></h2>
            </div>
            <ol className="lp-steps">
              {[
                ['Pay today', `Pick Big-Tech Five or Mag 7, from ${usdCents(MIN_POSITION_CENTS)} up to today's limit, in $${SLIDER_STEP} steps. Pay ${downPct}% and a one-time fee in USDC. A funder (today, LIUM itself) pays the other ${100 - downPct}%. Every stock token is bought at once, at today's price.`],
                ['Make three payments', `On days ${list(days)}. A basket plan has no interest. Each one makes another ${partPct}% of every token yours. You send each payment yourself.`],
                ['Stop any time', "Keep the tokens you've paid for, and owe nothing more. Or send them to your wallet. Paying the rest early costs nothing extra."],
              ].map(([title, text], i) => (
                <li key={title}>
                  <span className="lp-num" aria-hidden="true">{i + 1}</span>
                  <div>
                    <h3 className="lp-h3">{title}</h3>
                    <p className="lp-body">{text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="lp-sec lp-ink">
          <div className="lp-wrap lp-split lp-stop">
            <div className="lp-head">
              <p className="lp-label">If you stop</p>
              <h2 className="lp-display lp-display-sm">Stop any time. <em>Keep what you paid for.</em></h2>
              <p className="lp-lead">There is no liquidation. The tokens you've paid for stay yours. The unpaid ones go back to the funder, and you owe nothing more. Nothing is sold and no price is checked.</p>
            </div>
            <div>
              <div className="lp-keep" role="table" aria-label="What you keep if you stop">
                <div className="lp-row lp-row-head" role="row">
                  <span role="columnheader" className="when"><span className="lp-wide">{usdCents(EXAMPLE_CENTS)} plan · </span>You stop</span>
                  <span role="columnheader" className="num">You paid</span>
                  <span role="columnheader" className="num">You keep</span>
                </div>
                {steps.slice(0, -1).map((s, i) => (
                  <div className="lp-row" role="row" key={i}>
                    <span role="rowheader" className="when">{i === 0 ? "After today's payment" : `After payment ${i}`}</span>
                    <span role="cell" className="num fig">{money(s.paid)}</span>
                    <span role="cell" className="num fig">{s.owned}%<span className="lp-wide"> of tokens</span></span>
                  </div>
                ))}
              </div>
              <p className="lp-small lp-wide">What those tokens are worth depends on the price that day. It can be less than you paid.</p>
            </div>
            <p className="lp-small">
              <span className="lp-narrow">"You keep" is the share of the tokens, not a dollar value. What they are worth depends on the price that day and can be less than you paid. </span>
              The fee is not returned. A payment still unpaid after its last day to pay ends the plan the same way. The app shows that day before you pay.
            </p>
          </div>
        </section>

        <section className="lp-sec lp-plain">
          <div className="lp-wrap lp-split lp-worked">
            <div className="lp-head">
              <p className="lp-label">A {usdCents(EXAMPLE_CENTS)} plan</p>
              <h2 className="lp-h2">{usdCents(EXAMPLE_CENTS)} of stock tokens costs <em>{money(total)}.</em></h2>
              <p className="lp-body">
                {money(t.payTodayCents)} today, then {days.length} × {money(t.instalmentCents[0])}. {money(total)} in all, with the one-time fee. {usdCents(EXAMPLE_CENTS)} of {t.price.basket.name} is about {usdCents(EXAMPLE_CENTS / BigInt(count))} of each of its {count} stock tokens. The dates are fixed when the plan opens. Nothing is taken from your wallet automatically.
              </p>
            </div>
            <div className="lp-card lp-sched" role="table" aria-label={`Payments of a ${usdCents(EXAMPLE_CENTS)} plan`}>
              <div className="lp-row lp-row-head" role="row">
                <span role="columnheader" className="when">When</span>
                <span role="columnheader" className="what">What</span>
                <span role="columnheader" className="pay">You pay</span>
                <span role="columnheader" className="yours">Yours</span>
              </div>
              {steps.map((s, i) => (
                <div className="lp-row" role="row" key={whens[i]}>
                  <span role="rowheader" className="when">{whens[i]}</span>
                  <span role="cell" className="what">{i === 0 ? `${money(t.downCents)} down + ${money(t.feeCents)} fee` : `Payment ${i}`}</span>
                  <span role="cell" className="pay fig">{money(i === 0 ? t.payTodayCents : t.instalmentCents[i - 1])}</span>
                  <span role="cell" className="yours fig">{s.owned}%</span>
                </div>
              ))}
              <div className="lp-row lp-row-total" role="row">
                <span role="rowheader" className="when">Total you pay</span>
                <span role="cell" className="pay fig">{money(total)}</span>
                <span role="cell" className="sum">{usdCents(t.positionCents)} + {money(t.feeCents)}</span>
              </div>
            </div>
            <p className="lp-small">
              The fee for this basket is ${t.price.feePer1000} per $1,000: {money(t.feeCents)} here, paid once. The network fee is separate: about $0.01 in ETH for each step when your own wallet pays it.
            </p>
          </div>
        </section>

        <section id="baskets" className="lp-sec">
          <div className="lp-wrap lp-stack">
            <div className="lp-head lp-head-split">
              <div>
                <p className="lp-label">The baskets</p>
                <h2 className="lp-h2">Big Tech, <em>in four payments.</em></h2>
              </div>
              <p className="lp-body">{WHY_BASKETS} <Lium /> cash buys Coinbase's tokenized stocks on Base. On a basket, the one-time fee is the only <Lium /> cash charge, and there is no interest. A single-stock plan is separate and charges 12% APR. A network fee in ETH is separate.</p>
            </div>
            <div className="lp-baskets">
              {SHOWN.map(({ key, tickers }) => {
                const p = priceBasket(key);
                if (!p) return null;
                return (
                  <Link to={`/basket/${key}`} className="lp-card lp-basket" key={key}>
                    <div className="lp-basket-head">
                      <span className="disc disc-count" aria-hidden="true">{p.basket.tickers.length}</span>
                      <div>
                        <h3 className="lp-h3">{p.basket.name}</h3>
                        <p className="lp-tickers">{tickers}</p>
                      </div>
                      <span className="logo-strip lp-wide" aria-hidden="true">
                        {p.basket.tickers.map((s) => <StockLogo key={s} symbol={s} size={20} />)}
                      </span>
                      <svg className="chev" width="8" height="14" viewBox="0 0 8 14" aria-hidden="true">
                        <path d="M1 1L7 7L1 13" fill="none" stroke="currentColor" strokeWidth="1.5" />
                      </svg>
                    </div>
                    <div className="lp-basket-foot">
                    <dl className="lp-stats">
                      <div>
                        <dt className="lp-label">Fee</dt>
                        <dd>${p.feePer1000}</dd>
                        <dd className="lp-stat-note lp-wide">per $1,000, paid once today</dd>
                      </div>
                      <div className="lp-wide">
                        <dt className="lp-label">Today</dt>
                        <dd>{downPct}%</dd>
                        <dd className="lp-stat-note">of the basket, plus the fee</dd>
                      </div>
                      <div className="lp-wide">
                        <dt className="lp-label">Then</dt>
                        <dd>{days.length} × {partPct}%</dd>
                        <dd className="lp-stat-note">on days {list(days)}</dd>
                      </div>
                    </dl>
                    <p className="lp-stat-note lp-narrow">per $1,000, paid once today<br />then {days.length} × {partPct}% on days {days.join(', ')}</p>
                    </div>
                    <span className="sr-only">Set up a {p.basket.name} plan</span>
                  </Link>
                );
              })}
            </div>
            <dl className="lp-notes">
              <div>
                <dt>{usdCents(MIN_POSITION_CENTS)} to {usdCents(MAX_POSITION_CENTS)}<span className="lp-wide"> a plan</span></dt>
                <dd><span className="lp-narrow">A plan, in ${SLIDER_STEP} steps.</span><span className="lp-wide">In ${SLIDER_STEP} steps.</span> The app shows today's limit, which can be lower.</dd>
              </div>
              <div>
                <dt>Open at weekends</dt>
                <dd>A plan can start at any hour, as long as each stock token trades within 1% of its last official price.</dd>
              </div>
              <div>
                <dt>Pay or stop <span className="lp-wide">at </span>any hour</dt>
                <dd>Paying, paying off and stopping do not wait for the market.</dd>
              </div>
              <div>
                <dt>Two more to come</dt>
                <dd>Calm Four and NVDA Barbell are priced and not open yet.</dd>
              </div>
            </dl>
            <div className="lp-card lp-ask">
              <div>
                <p className="lp-label">Your own basket</p>
                <h3 className="lp-h3">Want a different mix?</h3>
              </div>
              <p className="lp-body">Pick the stock tokens you'd put on one plan and send the mix to the <Lium /> cash team. They read every request and decide which baskets to open.</p>
              <Link to="/request" className="lp-btn lp-btn-ink">Build your own basket</Link>
            </div>
          </div>
        </section>

        <section id="trust" className="lp-sec lp-lined">
          <div className="lp-wrap lp-stack">
            <div className="lp-head">
              <p className="lp-label">On Base</p>
              <h2 className="lp-h2">Live on mainnet. <em>Read the contract.</em></h2>
            </div>
            <dl className="lp-notes">
              <div>
                <dt>Base mainnet</dt>
                <dd>Chain {network.chain.id}. You pay in USDC. New plans are live.</dd>
              </div>
              <div>
                <dt>The contract</dt>
                <dd>BasketBook v3{book && bookUrl ? <> · <a href={bookUrl}>{book}</a></> : null}. Source is on BaseScan.</dd>
              </div>
              <div>
                <dt>Coinbase tokens</dt>
                <dd>Stock tokens bought through Aerodrome. Not shares, and not a Coinbase product.</dd>
              </div>
              <div>
                <dt>Chainlink prices</dt>
                <dd>A plan opens only while each token trades within 1% of its Chainlink price.</dd>
              </div>
            </dl>
          </div>
        </section>

        <section id="faq" className="lp-sec">
          <div className="lp-wrap lp-stack">
            <div className="lp-head">
              <p className="lp-label">FAQ</p>
              <h2 className="lp-h2">The short version.</h2>
            </div>
            <dl className="lp-faq">
              <div>
                <dt>Is there interest on a basket?</dt>
                <dd>No. On a basket plan you pay one fee, once, on day one. A single-stock plan is separate and charges 12% APR. A network fee in ETH is separate: about $0.01 when your wallet pays it.</dd>
              </div>
              <div>
                <dt>What if I stop?</dt>
                <dd>You keep the tokens you've paid for and owe nothing more. The unpaid tokens go to the funder. The fee is not returned. There is no liquidation.</dd>
              </div>
              <div>
                <dt>Are these shares?</dt>
                <dd>No. Stock tokens are not shares. They give no vote and no rights in the company.</dd>
              </div>
              <div>
                <dt>Who sends the payments?</dt>
                <dd>You do. Nothing is taken from your wallet automatically. A late payment lets anyone end the plan. You keep what you paid for.</dd>
              </div>
              <div>
                <dt>Where can I open a plan?</dt>
                <dd>Not in the United States or the United Kingdom. You can lose money.</dd>
              </div>
            </dl>
          </div>
        </section>

        <section className="lp-sec lp-lined">
          <div className="lp-wrap lp-stack">
            <div className="lp-head">
              <p className="lp-label">Before you start</p>
              <h2 className="lp-h2">You can lose money. <em>Here is how.</em></h2>
            </div>
            <div className="lp-facts">
              <Facts title="What can go wrong" rows={WRONG} />
              <Facts title="What this is not" rows={NOT} />
            </div>
            <div className="lp-card lp-other">
              <div>
                <p className="lp-label">Who is on the other side</p>
                <h3 className="lp-h3">One <Lium /> account, today.</h3>
              </div>
              <p className="lp-body">
                The funder who pays the other {100 - downPct}%, the treasury that takes the fee, and the owner of the contract are the same account. It is a Safe: a shared wallet that needs 2 of its 3 keys to act. There are no outside funders yet.
              </p>
              {book && bookUrl && (
                <div className="lp-contract">
                  <p className="lp-label lp-wide">Basket contract · Base</p>
                  <p className="fig">{short(book)}<span className="lp-narrow"> · Base</span></p>
                  <a href={bookUrl}>Read it on BaseScan</a>
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-sec lp-ink lp-end">
        <div className="lp-wrap">
          <div className="lp-closing">
            <h2 className="lp-display">See every number <em>before you pay a cent.</em></h2>
            <p className="lp-lead">Pick a basket and an amount. Each payment and its date is on the page, and you don't need a wallet to look.</p>
            <div className="lp-cta">
              <Link to={LIST_PATH} className="lp-btn">Start a plan</Link>
              <a href={DOCS_URL} className="lp-link">Read the docs</a>
            </div>
          </div>
          <div className="lp-foot">
            <div className="lp-foot-top">
              <Brand />
              <nav aria-label="Footer">
                <Link to={LIST_PATH}>Baskets</Link>
                <a href="#faq">FAQ</a>
                <Link to="/plans">Your plans</Link>
                <a href={DOCS_URL} className="lp-docs">{new URL(DOCS_URL).host}</a>
                {bookUrl && <a href={bookUrl}>Contract on BaseScan</a>}
              </nav>
              <p className="lp-by">
                by
                <svg width="18" height="18" viewBox="0 0 32 32" aria-hidden="true">
                  <rect width="32" height="32" fill="var(--on-ink)" />
                  <path d="M9 7h5v13h6v5H9z" fill="var(--ink)" />
                  <rect x="22" y="20" width="5" height="5" fill="var(--ink)" />
                </svg>
                <Lium />
              </p>
            </div>
            <div className="lp-foot-bottom">
              <p className="lp-chain"><i aria-hidden="true" />Base mainnet · chain {network.chain.id}</p>
              <p className="lp-small">
                Stock tokens are not shares and give no shareholder rights. Prices move and you can lose money. Not available in the United States or the United Kingdom. This is not financial advice. Built for Base Stocks Maxxing. Formerly <Lium /> Own.
              </p>
            </div>
          </div>
        </div>
      </footer>

      {menu && (
        <Sheet labelledBy="menu-h" onClose={() => setMenu(false)}>
          <h2 id="menu-h" className="sr-only">Menu</h2>
          <nav className="lp-menu" aria-label="Menu">
            <a href="#how" onClick={jump('how')}>How it works</a>
            <a href="#baskets" onClick={jump('baskets')}>Baskets</a>
            <a href="#faq" onClick={jump('faq')}>FAQ</a>
            <Link to="/plans">Your plans</Link>
            <a href={DOCS_URL}>Docs</a>
          </nav>
          <button type="button" className="btn btn-outline" onClick={() => setMenu(false)}>Close</button>
        </Sheet>
      )}
    </div>
  );
}
