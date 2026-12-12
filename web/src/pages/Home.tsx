import { keepPreviousData } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAccount, useReadContract } from 'wagmi';
import { network } from '../config';
import { basketBookClientAbi, planBookClientAbi } from '../lib/abi';
import { availabilityLabel, useOwnBaskets } from '../lib/baskets';
import { price } from '../lib/format';
import { useMenu, useStocks, type MenuStock } from '../lib/hooks';
import { feedDollars, seriesFor, usePrices } from '../lib/prices';
import { TodayColumn } from '../components/Price';
import { LogoStrip, StockLogo, stockName, tickerOf } from '../lib/stocks';

/** How many stocks the list shows before "Show N more stocks" (Paper artboard 10). */
const FIRST_STOCKS = 4;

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

/** A stock's longest plan, as one row can say it: its down payment, then how many payments follow. */
function headline(stock: MenuStock) {
  const longest = stock.terms.reduce((a, b) => (b.periods > a.periods || (b.periods === a.periods && b.downBps < a.downBps) ? b : a));
  return { down: `${longest.downBps / 100}% now`, then: `then ${longest.periods} ${network.testnet ? 'hourly' : 'monthly'}` };
}

/**
 * Whether a plan can start now, as BasketBook's own market-hours check answers it (the same read the baskets use).
 * Undefined where there is no BasketBook or the read has not answered: the page then says nothing about the market.
 */
function useMarketOpen(): boolean | undefined {
  const minute = BigInt(Math.floor(Date.now() / 60_000) * 60);
  const closed = useReadContract({
    address: network.basketBook ?? undefined, abi: basketBookClientAbi, functionName: 'marketClosed', args: [minute],
    query: { enabled: !!network.basketBook, refetchInterval: 60_000, placeholderData: keepPreviousData },
  });
  return closed.data === undefined ? undefined : !closed.data;
}

export function Home() {
  useSmartLanding();
  const menu = useMenu();
  const stocks = menu.data?.stocks ?? [];
  const live = useStocks(stocks.map((s) => s.address));
  const prices = usePrices();
  const baskets = useOwnBaskets();
  const marketOpen = useMarketOpen();
  const [allStocks, setAllStocks] = useState(false);
  const hidden = allStocks ? 0 : Math.max(0, stocks.length - FIRST_STOCKS);

  return (
    <>
      <section className="section intro">
        <h1 className="display">
          Buy it today.
          <br />
          <em>Pay in 3 or 6.</em>
        </h1>
        <p className="intro-sub">No liquidation price. The most you can lose is what you've paid in.</p>
        {marketOpen !== undefined && (
          <p className="market" data-open={marketOpen}><i aria-hidden="true" />US market {marketOpen ? 'open' : 'closed'}</p>
        )}
      </section>

      <section className="section" aria-labelledby="stocks-h">
        <div className="section-head"><h2 id="stocks-h" className="label">Stocks</h2></div>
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
            if (i >= stocks.length - hidden) return null;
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
                        <span className="fig fig-full">Full for now</span>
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
        {hidden > 0 && (
          <button type="button" className="more-link" onClick={() => setAllStocks(true)}>
            Show {hidden} more {hidden === 1 ? 'stock' : 'stocks'}
          </button>
        )}
      </section>

      {/* LIUM cash baskets, where BasketBook version 2 is set (the fees and the keep rule are that contract's terms).
          There every basket is listed with its fee: one that cannot be bought yet says so; it is never hidden. */}
      {network.basketBook && <section className="section section-tight" aria-labelledby="baskets-h">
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
                  <LogoStrip symbols={b.tickers} />
                </span>
                <span className="row-end">
                  <span className="fig">{p ? `$${p.feePer1000} per $1,000` : 'No price yet'}</span>
                  <span className="row-sub">Fee · {availabilityLabel(state, b.key)}</span>
                </span>
                <svg className="chev" width="8" height="14" viewBox="0 0 8 14" aria-hidden="true">
                  <path d="M1 1L7 7L1 13" fill="none" stroke="currentColor" strokeWidth="1.5" />
                </svg>
                <span className="sr-only">Set up a {b.name} plan: {b.tickers.join(', ')}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>}
    </>
  );
}
