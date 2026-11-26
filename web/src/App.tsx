import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatUnits, parseUnits, type Address, type Hash } from 'viem';
import { networks, strikeBookAbi } from './generated';
import { ensureChain, erc20Abi, feedAbi, readClient, short, walletClient, type Network } from './chain';

// ---------------------------------------------------------------------------------------------------- types

type OfferT = {
  maker: Address; open: boolean; stockDecimals: number; feedDecimals: number; downBps: number; rateBps: number;
  periods: number; bandBps: number; period: number; grace: number; maxFeedAge: number; stock: Address;
  feed: Address; market: Address; principal: bigint;
};
type PlanT = {
  owner: Address; status: number; rateBps: number; periods: number; paid: number; period: number; grace: number;
  noteholder: Address; start: bigint; maxFeedAge: number; stockDecimals: number; feedDecimals: number;
  stock: Address; feed: Address; units: bigint; balance: bigint; instalment: bigint; principal: bigint;
  down: bigint; startPrice: bigint; offerId: bigint;
};
type StockRow = { symbol: string; token: Address; feed: Address; price?: bigint; updatedAt?: bigint; minDownBps?: number; bandBps?: number; maxPrincipal?: bigint; enabled?: boolean };
type Data = {
  closed?: boolean;
  stocks: StockRow[];
  offers: { id: bigint; o: OfferT; instalment: bigint }[];
  plans: { id: bigint; p: PlanT; value?: bigint }[];
  usdcBalance?: bigint;
  claims: { token: Address; symbol: string; amount: bigint; decimals: number }[];
  owner?: Address;
  minPeriod?: number;
  minGrace?: number;
  loadedAt?: number;
};

const BPS = 10_000n;
const STATUS = ['None', 'Active', 'Repaid', 'Settled'];
const now = () => BigInt(Math.floor(Date.now() / 1000));

// ---------------------------------------------------------------------------------------------------- maths

const quoteDown = (principal: bigint, downBps: number) => {
  const num = principal * BigInt(downBps);
  const den = BPS - BigInt(downBps);
  return (num + den - 1n) / den;
};
const interestOf = (balance: bigint, rateBps: number) => (balance * BigInt(rateBps)) / BPS;
function nextPayment(p: PlanT): bigint {
  const interest = interestOf(p.balance, p.rateBps);
  if (p.paid + 1 >= p.periods) return p.balance + interest;
  const principalPart = p.instalment - interest;
  return principalPart >= p.balance ? p.balance + interest : p.instalment;
}
const payoffOf = (p: PlanT) => p.balance + interestOf(p.balance, p.rateBps);
const nextDue = (p: PlanT) => p.start + BigInt((p.paid + 1) * p.period);
const defaultAt = (p: PlanT) => nextDue(p) + BigInt(p.grace);
const apr = (rateBps: number, period: number) => (rateBps / 100) * ((365 * 86400) / period);

// ---------------------------------------------------------------------------------------------------- formatting

const usd = (v: bigint | undefined, d = 6) => (v === undefined ? '–' : Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const units = (v: bigint, d: number) => Number(formatUnits(v, d)).toLocaleString('en-US', { maximumFractionDigits: 4 });
const price = (v: bigint | undefined) => (v === undefined ? '–' : `$${Number(formatUnits(v, 8)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
const dur = (s: number) => (s % 86400 === 0 ? `${s / 86400} d` : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
const when = (t: bigint) => {
  const d = new Date(Number(t) * 1000);
  const rel = Number(t - now());
  const r = Math.abs(rel) < 3600 ? `${Math.round(rel / 60)} min` : Math.abs(rel) < 172800 ? `${Math.round(rel / 3600)} h` : `${Math.round(rel / 86400)} d`;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC (${rel >= 0 ? 'in ' + r : r.replace('-', '') + ' ago'})`;
};

// ---------------------------------------------------------------------------------------------------- app

export function App() {
  const [netKey, setNetKey] = useState<string>(() => {
    try {
      return localStorage.getItem('strike.net') ?? networks.find((n) => n.testnet)?.key ?? networks[0].key;
    } catch {
      return networks[0].key;
    }
  });
  const net = (networks.find((n) => n.key === netKey) ?? networks[0]) as Network;
  const rc = useMemo(() => readClient(net), [net]);
  const [account, setAccount] = useState<Address | undefined>();
  const [data, setData] = useState<Data>({ stocks: [], offers: [], plans: [], claims: [] });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string; hash?: Hash } | null>(null);
  const [agreed, setAgreed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('strike.terms') === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('strike.net', net.key);
    } catch {
      /* storage blocked */
    }
  }, [net.key]);

  // -------------------------------------------------------------------- reads

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const book = { address: net.book as Address, abi: strikeBookAbi } as const;
      const [closed, offerCount, planCount, owner, minPeriod, minGrace] = await Promise.all([
        rc.readContract({ ...book, functionName: 'marketClosed', args: [now()] }),
        rc.readContract({ ...book, functionName: 'offerCount' }),
        rc.readContract({ ...book, functionName: 'planCount' }),
        rc.readContract({ ...book, functionName: 'owner' }),
        rc.readContract({ ...book, functionName: 'minPeriod' }),
        rc.readContract({ ...book, functionName: 'minGrace' }),
      ]);
      const stocks: StockRow[] = await Promise.all(
        net.stocks.map(async (s) => {
          const [round, cfg] = await Promise.all([
            rc.readContract({ address: s.feed as Address, abi: feedAbi, functionName: 'latestRoundData' }).catch(() => undefined),
            rc.readContract({ ...book, functionName: 'stockConfig', args: [s.token as Address] }),
          ]);
          const c = cfg as unknown as { enabled: boolean; minDownBps: number; bandBps: number; maxPrincipal: bigint };
          return {
            symbol: s.symbol, token: s.token as Address, feed: s.feed as Address,
            price: round ? (round[1] as bigint) : undefined, updatedAt: round ? (round[3] as bigint) : undefined,
            minDownBps: c.minDownBps, bandBps: c.bandBps, maxPrincipal: c.maxPrincipal, enabled: c.enabled,
          };
        }),
      );
      const ids = (n: bigint) => Array.from({ length: Math.min(Number(n), 200) }, (_, i) => n - BigInt(i)).filter((x) => x > 0n);
      const offers = (
        await Promise.all(
          ids(offerCount as bigint).map(async (id) => {
            const o = (await rc.readContract({ ...book, functionName: 'getOffer', args: [id] })) as unknown as OfferT;
            if (!o.open) return null;
            const instalment = (await rc.readContract({ ...book, functionName: 'instalmentFor', args: [o.principal, BigInt(o.rateBps), BigInt(o.periods)] })) as bigint;
            return { id, o, instalment };
          }),
        )
      ).filter((x): x is { id: bigint; o: OfferT; instalment: bigint } => x !== null);
      const plans = await Promise.all(
        ids(planCount as bigint).map(async (id) => {
          const p = (await rc.readContract({ ...book, functionName: 'getPlan', args: [id] })) as unknown as PlanT;
          let value: bigint | undefined;
          if (p.status === 1) value = (await rc.readContract({ ...book, functionName: 'valueNow', args: [id] }).catch(() => undefined)) as bigint | undefined;
          return { id, p, value };
        }),
      );
      let usdcBalance: bigint | undefined;
      const claims: Data['claims'] = [];
      if (account) {
        usdcBalance = (await rc.readContract({ address: net.usdc as Address, abi: erc20Abi, functionName: 'balanceOf', args: [account] })) as bigint;
        const tokens = [{ token: net.usdc as Address, symbol: net.usdcSymbol, decimals: 6 }, ...net.stocks.map((s) => ({ token: s.token as Address, symbol: s.symbol, decimals: 8 }))];
        const amounts = await Promise.all(tokens.map((t) => rc.readContract({ ...book, functionName: 'claimable', args: [account, t.token] })));
        tokens.forEach((t, i) => {
          if ((amounts[i] as bigint) > 0n) claims.push({ ...t, amount: amounts[i] as bigint });
        });
      }
      setData({ closed: closed as boolean, stocks, offers, plans, usdcBalance, claims, owner: owner as Address, minPeriod: Number(minPeriod), minGrace: Number(minGrace), loadedAt: Date.now() });
    } catch (e) {
      setNotice({ kind: 'err', text: `Could not read the contracts: ${(e as Error).message.split('\n')[0]}` });
    } finally {
      setLoading(false);
    }
  }, [rc, net, account]);

  useEffect(() => {
    setData({ stocks: [], offers: [], plans: [], claims: [] });
    load();
  }, [load]);

  useEffect(() => {
    const eth = window.ethereum;
    if (!eth) return;
    eth.request({ method: 'eth_accounts' }).then((a) => setAccount((a as Address[])[0])).catch(() => {});
    const onAccounts = (a: unknown) => setAccount((a as Address[])[0]);
    eth.on?.('accountsChanged', onAccounts);
    return () => eth.removeListener?.('accountsChanged', onAccounts);
  }, []);

  // -------------------------------------------------------------------- writes

  const connect = async () => {
    try {
      const wc = walletClient(net);
      const [a] = await wc.requestAddresses();
      setAccount(a);
    } catch (e) {
      setNotice({ kind: 'err', text: (e as Error).message.split('\n')[0] });
    }
  };

  const symbolOf = (token: Address) => net.stocks.find((s) => s.token.toLowerCase() === token.toLowerCase())?.symbol ?? short(token);

  async function run(label: string, steps: (ctx: { wc: ReturnType<typeof walletClient>; me: Address }) => Promise<Hash>) {
    if (!agreed) {
      setNotice({ kind: 'err', text: 'Read and accept the terms above before sending a transaction.' });
      return;
    }
    setBusy(label);
    setNotice(null);
    try {
      await ensureChain(net);
      const wc = walletClient(net);
      const [me] = await wc.requestAddresses();
      setAccount(me);
      const hash = await steps({ wc, me });
      setNotice({ kind: 'ok', text: `${label}: sent, waiting for confirmation`, hash });
      const r = await rc.waitForTransactionReceipt({ hash });
      setNotice({ kind: r.status === 'success' ? 'ok' : 'err', text: `${label}: ${r.status === 'success' ? 'confirmed' : 'reverted'}`, hash });
      await load();
    } catch (e) {
      const err = e as { shortMessage?: string; message: string };
      setNotice({ kind: 'err', text: `${label}: ${err.shortMessage ?? err.message.split('\n')[0]}` });
    } finally {
      setBusy(null);
    }
  }

  async function approveIfNeeded(wc: ReturnType<typeof walletClient>, me: Address, amount: bigint) {
    const allowance = (await rc.readContract({ address: net.usdc as Address, abi: erc20Abi, functionName: 'allowance', args: [me, net.book as Address] })) as bigint;
    if (allowance >= amount) return;
    setBusy(`Approve ${usd(amount)} ${net.usdcSymbol}`);
    const h = await wc.writeContract({ address: net.usdc as Address, abi: erc20Abi, functionName: 'approve', args: [net.book as Address, amount], account: me, chain: wc.chain });
    await rc.waitForTransactionReceipt({ hash: h });
  }

  const call = (wc: ReturnType<typeof walletClient>, me: Address, functionName: string, args: unknown[]) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    wc.writeContract({ address: net.book as Address, abi: strikeBookAbi, functionName: functionName as any, args: args as any, account: me, chain: wc.chain });

  const takeOffer = (id: bigint, o: OfferT) =>
    run(`Take offer ${id}`, async ({ wc, me }) => {
      const down = quoteDown(o.principal, o.downBps);
      await approveIfNeeded(wc, me, down);
      return call(wc, me, 'openPlan', [id, down, 0n]);
    });
  const cancelOffer = (id: bigint) => run(`Cancel offer ${id}`, ({ wc, me }) => call(wc, me, 'cancelOffer', [id]));
  const pay = (id: bigint, p: PlanT) =>
    run(`Pay plan ${id}`, async ({ wc, me }) => {
      const amount = nextPayment(p);
      await approveIfNeeded(wc, me, amount);
      return call(wc, me, 'pay', [id]);
    });
  const payoff = (id: bigint, p: PlanT) =>
    run(`Pay off plan ${id}`, async ({ wc, me }) => {
      await approveIfNeeded(wc, me, payoffOf(p));
      return call(wc, me, 'payoff', [id]);
    });
  const settle = (id: bigint, walk: boolean) => run(walk ? `Walk away from plan ${id}` : `Settle plan ${id}`, ({ wc, me }) => call(wc, me, 'settle', [id]));
  const claim = (token: Address, symbol: string) => run(`Claim ${symbol}`, ({ wc, me }) => call(wc, me, 'claim', [token, me]));
  const faucet = () =>
    run('Faucet', ({ wc, me }) => wc.writeContract({ address: net.usdc as Address, abi: erc20Abi, functionName: 'faucet', account: me, chain: wc.chain }));

  // -------------------------------------------------------------------- offer form

  const [form, setForm] = useState({ stock: '', principal: '', downPct: '', ratePct: '1', periods: '3', period: '', grace: '' });
  useEffect(() => {
    const s = data.stocks.find((x) => x.enabled);
    setForm((f) => ({
      ...f,
      stock: f.stock && net.stocks.some((x) => x.token === f.stock) ? f.stock : s?.token ?? '',
      downPct: f.downPct || (s?.minDownBps ? String(s.minDownBps / 100) : '30'),
      period: f.period && net.periodPresets.includes(Number(f.period) as never) ? f.period : String(net.periodPresets[0]),
      grace: f.grace || String(Math.max(data.minGrace ?? 60, 60)),
    }));
  }, [data.stocks, data.minGrace, net]);

  const formStock = data.stocks.find((s) => s.token === form.stock);
  // Keep the down payment at or above the selected stock's minimum when the stock or its settings change.
  useEffect(() => {
    if (!formStock?.minDownBps) return;
    const min = formStock.minDownBps / 100;
    setForm((f) => (Number(f.downPct) >= min ? f : { ...f, downPct: String(min) }));
  }, [formStock?.token, formStock?.minDownBps]);
  const formCheck = (() => {
    try {
      const principal = parseUnits(form.principal || '0', 6);
      const downBps = Math.round(Number(form.downPct) * 100);
      const rateBps = Math.round(Number(form.ratePct) * 100);
      const periods = Number(form.periods);
      const period = Number(form.period);
      const grace = Number(form.grace);
      const errors: string[] = [];
      if (principal < 1_000_000n) errors.push('Principal must be at least 1.');
      if (formStock?.maxPrincipal !== undefined && principal > formStock.maxPrincipal) errors.push(`Principal above this stock's cap of ${usd(formStock.maxPrincipal)}.`);
      if (formStock?.minDownBps && downBps < formStock.minDownBps) errors.push(`Down payment below this stock's minimum of ${pct(formStock.minDownBps)}.`);
      if (rateBps > 1000) errors.push('Rate above 10% a period.');
      if (!(periods >= 1 && periods <= 24)) errors.push('Between 1 and 24 instalments.');
      if (data.minPeriod && period < data.minPeriod) errors.push(`Period below the minimum of ${dur(data.minPeriod)}.`);
      if (data.minGrace !== undefined && grace < data.minGrace) errors.push(`Grace below the minimum of ${dur(data.minGrace)}.`);
      if (grace > period) errors.push('Grace cannot be longer than the period.');
      const band = formStock?.bandBps ?? 0;
      if ((10000 + rateBps) * (10000 - downBps) > 10000 * (10000 - band)) errors.push('The plan would start underwater: raise the down payment or lower the rate.');
      return { ok: errors.length === 0, errors, principal, downBps, rateBps, periods, period, grace, down: quoteDown(principal, downBps) };
    } catch {
      return { ok: false, errors: ['Enter amounts as numbers.'], principal: 0n, downBps: 0, rateBps: 0, periods: 0, period: 0, grace: 0, down: 0n };
    }
  })();

  const postOffer = () =>
    run('Post offer', async ({ wc, me }) => {
      await approveIfNeeded(wc, me, formCheck.principal);
      return call(wc, me, 'createOffer', [form.stock as Address, formCheck.principal, formCheck.downBps, formCheck.rateBps, formCheck.periods, formCheck.period, formCheck.grace]);
    });

  // -------------------------------------------------------------------- render

  const me = account?.toLowerCase();
  const myPlans = data.plans.filter((x) => me && (x.p.owner.toLowerCase() === me || x.p.noteholder.toLowerCase() === me));
  const otherPlans = data.plans.filter((x) => !myPlans.includes(x));
  const tx = (h: Hash) => `${net.explorer}/tx/${h}`;

  return (
    <div className="wrap">
      <header className="top">
        <div className="brand">
          <span className="mark">LIUM</span>
          <span className="label">Strike</span>
        </div>
        <div className="controls">
          <label className="label" htmlFor="net">Network</label>
          <select id="net" value={net.key} onChange={(e) => setNetKey(e.target.value)}>
            {networks.map((n) => (
              <option key={n.key} value={n.key}>{n.name}{n.testnet ? ' (test)' : ''}</option>
            ))}
          </select>
          {account ? <span className="mono pill">{short(account)}</span> : <button onClick={connect}>Connect wallet</button>}
        </div>
      </header>

      <div className={`banner ${net.testnet ? '' : 'live'}`}>
        {net.testnet
          ? `${net.name}: test tokens only. Prices mirror Base mainnet Chainlink feeds; stocks are test stand-ins.`
          : 'Base mainnet test deployment with real USDC and real Coinbase stock tokens. Unaudited, owned by a hot test key, 1,000 USDC per note. You can lose what you put in.'}
      </div>

      <section className="hero">
        <h1>Own the stock now. Pay in instalments. No liquidation price.</h1>
        <p className="lead">
          Investors post notes in {net.usdcSymbol}. A buyer takes one by paying the down payment, and the whole position is
          bought and locked. Instalments pay the note's coupon. If the buyer stops paying, the note takes the stock at the
          strike instead of a forced sale; if the buyer pays it off, the note is repaid early.
        </p>
        <div className="stats">
          <div><span className="num">{data.closed === undefined ? '–' : data.closed ? 'Closed' : 'Open'}</span><span className="label">Market (weekend and NYSE holidays close it)</span></div>
          <div><span className="num">{data.offers.length}</span><span className="label">Open notes</span></div>
          <div><span className="num">{data.plans.filter((x) => x.p.status === 1).length}</span><span className="label">Active plans</span></div>
          <div><span className="num">{account ? usd(data.usdcBalance) : '–'}</span><span className="label">Your {net.usdcSymbol}</span></div>
        </div>
      </section>

      <section className="terms">
        <label>
          <input type="checkbox" id="terms" checked={agreed} onChange={(e) => {
            setAgreed(e.target.checked);
            try { localStorage.setItem('strike.terms', e.target.checked ? '1' : '0'); } catch { /* storage blocked */ }
          }} />
          <span>
            I am not a US person or a UK resident. I understand this is unaudited test software, that it is not an offer of
            securities or credit, and that I can lose everything I put in.
          </span>
        </label>
        {net.faucet && <button className="ghost" disabled={!!busy} onClick={faucet}>Get 10,000 test {net.usdcSymbol}</button>}
      </section>

      {notice && (
        <div className={`notice ${notice.kind}`}>
          {notice.text} {notice.hash && <a href={tx(notice.hash)} target="_blank" rel="noreferrer">View transaction</a>}
        </div>
      )}
      {busy && <div className="notice">Working: {busy}. Confirm in your wallet.</div>}

      <section>
        <div className="head"><h2>Stocks</h2><button className="ghost" onClick={load} disabled={loading}>{loading ? 'Loading' : 'Refresh'}</button></div>
        <div className="tbl"><table>
          <thead><tr><th>Token</th><th className="r">Price</th><th className="r">Feed updated</th><th className="r">Min down</th><th className="r">Band</th><th className="r">Cap per note</th></tr></thead>
          <tbody>
            {data.stocks.map((s) => (
              <tr key={s.token}><td>{s.symbol}</td><td className="r">{price(s.price)}</td><td className="r">{s.updatedAt ? when(s.updatedAt) : '–'}</td>
                <td className="r">{s.minDownBps ? pct(s.minDownBps) : '–'}</td><td className="r">{s.bandBps !== undefined ? pct(s.bandBps) : '–'}</td><td className="r">{usd(s.maxPrincipal)}</td></tr>
            ))}
          </tbody>
        </table></div>
      </section>

      <section>
        <h2>Open notes</h2>
        {data.offers.length === 0 ? <p className="muted">No open notes. Post one below.</p> : (
          <div className="tbl"><table>
            <thead><tr><th>#</th><th>Stock</th><th className="r">Note</th><th className="r">Down payment</th><th className="r">Rate</th><th className="r">Instalments</th><th className="r">Strike</th><th>Investor</th><th></th></tr></thead>
            <tbody>
              {data.offers.map(({ id, o, instalment }) => {
                const down = quoteDown(o.principal, o.downBps);
                const strike = ((10000 - o.downBps) * (10000 + o.rateBps)) / 1e6;
                const mine = me && o.maker.toLowerCase() === me;
                return (
                  <tr key={String(id)}>
                    <td>{String(id)}</td><td>{symbolOf(o.stock)}</td><td className="r">{usd(o.principal)}</td>
                    <td className="r">{usd(down)} ({pct(o.downBps)})</td>
                    <td className="r">{pct(o.rateBps)} / {dur(o.period)} ≈ {apr(o.rateBps, o.period).toFixed(1)}% a year</td>
                    <td className="r">{o.periods} × {usd(instalment)}, grace {dur(o.grace)}</td>
                    <td className="r">{strike.toFixed(1)}% of price</td>
                    <td className="mono">{short(o.maker)}</td>
                    <td>{mine ? <button className="ghost" disabled={!!busy} onClick={() => cancelOffer(id)}>Cancel</button> : <button disabled={!!busy || data.closed} onClick={() => takeOffer(id, o)}>Buy for {usd(down)}</button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
        <p className="note">Strike: the price at which the investor would take the stock if the buyer stopped paying after the first instalment, as a share of the price at opening. Opening and settling are paused while the market is closed.</p>
      </section>

      <section>
        <h2>Post a note (investor)</h2>
        <div className="form">
          <label>Stock<select value={form.stock} onChange={(e) => setForm({ ...form, stock: e.target.value })}>
            {data.stocks.filter((s) => s.enabled).map((s) => <option key={s.token} value={s.token}>{s.symbol}</option>)}
          </select></label>
          <label>Principal ({net.usdcSymbol})<input inputMode="decimal" value={form.principal} placeholder="100" onChange={(e) => setForm({ ...form, principal: e.target.value })} /></label>
          <label>Down payment %<input inputMode="decimal" value={form.downPct} onChange={(e) => setForm({ ...form, downPct: e.target.value })} /></label>
          <label>Rate % per period<input inputMode="decimal" value={form.ratePct} onChange={(e) => setForm({ ...form, ratePct: e.target.value })} /></label>
          <label>Instalments<input inputMode="numeric" value={form.periods} onChange={(e) => setForm({ ...form, periods: e.target.value })} /></label>
          <label>Period<select value={form.period} onChange={(e) => setForm({ ...form, period: e.target.value })}>
            {net.periodPresets.map((p) => <option key={p} value={p}>{dur(p)}</option>)}
          </select></label>
          <label>Grace (seconds)<input inputMode="numeric" value={form.grace} onChange={(e) => setForm({ ...form, grace: e.target.value })} /></label>
        </div>
        <p className="note">
          {formCheck.ok
            ? `The buyer pays ${usd(formCheck.down)} down for a ${usd(formCheck.principal + formCheck.down)} position; your coupon is ${(formCheck.rateBps / 100).toFixed(2)}% per period (about ${apr(formCheck.rateBps, formCheck.period || 1).toFixed(1)}% a year).`
            : formCheck.errors.join(' ')}
        </p>
        <button disabled={!formCheck.ok || !!busy} onClick={postOffer}>Post note and lock {usd(formCheck.principal)} {net.usdcSymbol}</button>
      </section>

      <section>
        <h2>{account ? 'Your plans' : 'Plans'}</h2>
        <PlanTable rows={account ? myPlans : data.plans} me={me} net={net} busy={!!busy} closed={!!data.closed} symbolOf={symbolOf} pay={pay} payoff={payoff} settle={settle} />
        {account && otherPlans.length > 0 && (
          <>
            <h3>Other plans</h3>
            <PlanTable rows={otherPlans} me={me} net={net} busy={!!busy} closed={!!data.closed} symbolOf={symbolOf} pay={pay} payoff={payoff} settle={settle} />
          </>
        )}
      </section>

      <section>
        <h2>To claim</h2>
        {!account ? <p className="muted">Connect a wallet to see what you can claim.</p> : data.claims.length === 0 ? <p className="muted">Nothing to claim.</p> : (
          <div className="claims">
            {data.claims.map((c) => (
              <div key={c.token} className="claim"><span className="num">{c.decimals === 6 ? usd(c.amount) : units(c.amount, 8)}</span><span className="label">{c.symbol}</span>
                <button disabled={!!busy} onClick={() => claim(c.token, c.symbol)}>Claim</button></div>
            ))}
          </div>
        )}
      </section>

      <footer>
        <span>StrikeBook <a href={`${net.explorer}/address/${net.book}`} target="_blank" rel="noreferrer" className="mono">{short(net.book)}</a></span>
        <span>Owner <span className="mono">{data.owner ? short(data.owner) : '–'}</span></span>
        <span>Minimum period {data.minPeriod ? dur(data.minPeriod) : '–'}, grace {data.minGrace !== undefined ? dur(data.minGrace) : '–'}</span>
        <span>Test software by LIUM Finance. Not investment advice, not an offer of securities or credit, not for US persons.</span>
      </footer>
    </div>
  );
}

function PlanTable(props: {
  rows: { id: bigint; p: PlanT; value?: bigint }[];
  me?: string;
  net: Network;
  busy: boolean;
  closed: boolean;
  symbolOf: (t: Address) => string;
  pay: (id: bigint, p: PlanT) => void;
  payoff: (id: bigint, p: PlanT) => void;
  settle: (id: bigint, walk: boolean) => void;
}) {
  const { rows, me, busy, closed, symbolOf } = props;
  if (rows.length === 0) return <p className="muted">None yet.</p>;
  return (
    <div className="tbl"><table>
      <thead><tr><th>#</th><th>Stock</th><th>Status</th><th className="r">Locked</th><th className="r">Owed now</th><th className="r">Worth now</th><th className="r">Paid</th><th>Next due</th><th>Role</th><th></th></tr></thead>
      <tbody>
        {rows.map(({ id, p, value }) => {
          const isOwner = me && p.owner.toLowerCase() === me;
          const isNote = me && p.noteholder.toLowerCase() === me;
          const active = p.status === 1;
          const defaulted = active && now() > defaultAt(p);
          return (
            <tr key={String(id)}>
              <td>{String(id)}</td><td>{symbolOf(p.stock)}</td>
              <td><span className={`pill ${defaulted ? 'warn' : ''}`}>{defaulted ? 'In default' : STATUS[p.status]}</span></td>
              <td className="r">{active ? units(p.units, p.stockDecimals) : '–'}</td>
              <td className="r">{active ? usd(payoffOf(p)) : '–'}</td>
              <td className="r">{active ? (value !== undefined ? usd(value) : 'price paused') : '–'}</td>
              <td className="r">{p.paid} / {p.periods}</td>
              <td>{active ? when(nextDue(p)) : '–'}</td>
              <td>{isOwner ? 'Buyer' : isNote ? 'Investor' : '–'}</td>
              <td className="actions">
                {active && <button disabled={busy} onClick={() => props.pay(id, p)}>Pay {usd(nextPayment(p))}</button>}
                {active && isOwner && <button className="ghost" disabled={busy} onClick={() => props.payoff(id, p)}>Pay off</button>}
                {active && isOwner && <button className="ghost" disabled={busy || closed} onClick={() => props.settle(id, true)}>Walk away</button>}
                {defaulted && !isOwner && <button className="ghost" disabled={busy || closed} onClick={() => props.settle(id, false)}>Settle</button>}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table></div>
  );
}
