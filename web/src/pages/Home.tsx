import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAccount, useReadContract } from 'wagmi';
import { network } from '../config';
import { planBookClientAbi } from '../lib/abi';
import { availabilityLabel, lowestRate, useOwnBaskets, yearlyRate } from '../lib/baskets';
import { price } from '../lib/format';
import { useMenu, useStocks, type MenuStock } from '../lib/hooks';
import { feedDollars, seriesFor, usePrices } from '../lib/prices';
import { TodayColumn } from '../components/Price';
import { StockLogo, stockName, tickerOf } from '../lib/stocks';

/** Smart landing (D3): a connected wallet with plans goes to Your plans once per visit. */
function useSmartLanding() {
  const { address } = useAccount();
  const navigate = useNavigate();
  const ids = useReadContract({
    address: network.planBook!, abi: planBookClientAbi, functionName: 'planIdsOf', args: address ? [address] : undefined,
    query: { enabled: !!address && !!network.planBook },
  });
  useEffect(() => {
    let landed = false;
    try { landed = sessionStorage.getItem('landed') === '1'; } catch { /* storage blocked */ }
    if (!landed && ids.data && ids.data.length > 0) {
      try { sessionStorage.setItem('landed', '1'); } catch { /* storage blocked */ }
      navigate('/plans');
    }
  }, [ids.data, navigate]);
}

/** The lowest down payment and the lowest rate a stock offers (the two can be different terms, as for baskets). */
function headline(stock: MenuStock) {
  const down = Math.min(...stock.terms.map((t) => t.downBps));
  const longest = Math.max(...stock.terms.map((t) => t.periods));
  return { down: `from ${down / 100}% now`, then: network.testnet ? `then ${longest} hourly` : `from ${yearlyRate(lowestRate(stock.terms))}% a year` };
}

export function Home() {
  useSmartLanding();
  const menu = useMenu();
  const stocks = menu.data?.stocks ?? [];
  const live = useStocks(stocks.map((s) => s.address));
  const prices = usePrices();
  const baskets = useOwnBaskets();

  return (
    <>
      <section className="section" style={{ marginTop: 'var(--space-10)' }}>
        <h1 className="display">
          Buy it today.
          <br />
          <em>Pay in 3 or 6.</em>
        </h1>
        <p className="lead" style={{ marginTop: 'var(--space-3)' }}>
          Pay some now and we buy the whole position at today's price and hold it for you. No liquidation price. The most you can lose is what you've paid in.
        </p>
        <p style={{ marginTop: 'var(--space-3)' }}><Link to="/plans">Have a plan? Manage it</Link></p>
      </section>

      <section className="section" aria-labelledby="stocks-h">
        <h2 id="stocks-h" className="label">Stocks</h2>
        {menu.isError && <p className="notice notice-error">Prices are updating. Try again in a few minutes.</p>}
        {menu.data?.stale && <p className="notice">Prices are updating, so new plans are paused for a moment.</p>}
        <ul className="rows">
          {menu.isLoading &&
            [0, 1, 2].map((i) => (
              <li key={i} className="row" aria-hidden="true">
                <span className="disc skeleton" />
                <span className="row-main"><span className="skeleton">NVIDIA</span><span className="row-sub skeleton">NVDAc · $000.00</span></span>
              </li>
            ))}
          {stocks.map((s, i) => {
            const h = headline(s);
            const p = live[i]?.price;
            const series = seriesFor(prices.data, s.symbol);
            const minDown = Math.min(...s.terms.map((t) => t.downBps));
            // Full: the room left cannot finance even the smallest plan ($50 at the lowest down payment).
            const full = live[i]?.room !== undefined && live[i].room! * 10_000n < 50_000_000n * BigInt(10_000 - minDown);
            const other = full ? stocks.find((o, j) => j !== i && live[j]?.room !== undefined && live[j].room! > 0n) : undefined;
            return (
              <li key={s.address}>
                <Link to={`/plan/${s.symbol}`} className="row stock-row">
                  <StockLogo symbol={s.symbol} size={40} />
                  <span className="row-main">
                    <span className="row-name">{stockName(s.symbol)}</span>
                    <span className="row-sub">
                      {s.symbol} · {p !== undefined ? price(p) : '…'}
                    </span>
                  </span>
                  {series && <TodayColumn s={series} live={feedDollars(p)} />}
                  <span className="row-end">
                    {full ? (
                      <>
                        <span className="fig">Full for now</span>
                        <span className="row-sub">{other ? `try ${stockName(other.symbol)}` : 'back soon'}</span>
                      </>
                    ) : (
                      <>
                        <span className="fig">{h.down}</span>
                        <span className="row-sub">{h.then}</span>
                      </>
                    )}
                  </span>
                  <svg className="chev" width="8" height="14" viewBox="0 0 8 14" aria-hidden="true">
                    <path d="M1 1L7 7L1 13" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                  <span className="sr-only">Start a {tickerOf(s.symbol)} plan</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </section>

      {/* LIUM cash baskets, where BasketBook version 2 is set (the fees and the keep rule are that contract's terms).
          There every basket is listed with its fee: one that cannot be bought yet says so; it is never hidden. */}
      {network.basketBook && <section className="section" aria-labelledby="baskets-h">
        <div className="section-head">
          <h2 id="baskets-h" className="label">Baskets <span className="pill" aria-hidden="true">New</span></h2>
          <span className="row-sub">25% down, 3 payments, no interest</span>
        </div>
        <ul className="rows">
          {baskets.map(({ basket: b, price: p, state }) => (
            <li key={b.key}>
              <Link to={`/basket/${b.key}`} className="row basket-row">
                <span className="disc disc-count" style={{ width: 40, height: 40 }} aria-hidden="true">{b.tickers.length}</span>
                <span className="row-main">
                  <span className="row-name">{b.name}</span>
                  <span className="logo-strip" aria-hidden="true">
                    {b.tickers.map((t) => <StockLogo key={t} symbol={t} size={20} />)}
                  </span>
                  <span className="row-sub">{b.tickers.join(' · ')}</span>
                </span>
                <span className="row-end">
                  <span className="fig">{p ? `$${p.feePer1000} per $1,000` : 'No price yet'}</span>
                  <span className="row-sub">Fee · {availabilityLabel(state, b.key)}</span>
                </span>
                <svg className="chev" width="8" height="14" viewBox="0 0 8 14" aria-hidden="true">
                  <path d="M1 1L7 7L1 13" fill="none" stroke="currentColor" strokeWidth="1.5" />
                </svg>
                <span className="sr-only">Set up a {b.name} plan</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>}
    </>
  );
}
