import { useEffect, useId, useRef, useState } from 'react';
import { chartGeometry } from '../lib/chart';
import {
  liveFor, moveOver, RANGE_BASE, RANGE_WORDS, RANGES, SESSION_SECONDS, sessionOpen, sessionWord, signedPct, signedUsd,
  type Point, type Range, type Series,
} from '../lib/prices';

/** Price direction colours (DESIGN.md exception, Paper 30 Nov 2026): price moves only. */
const dir = (up: boolean) => (up ? 'var(--up)' : 'var(--down)');
const nowSec = () => Math.floor(Date.now() / 1000);
const dollars = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function Triangle({ up, color }: { up: boolean; color: string }) {
  return (
    <svg width="7" height="6" viewBox="0 0 7 6" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d={up ? 'M3.5 0L7 6H0Z' : 'M0 0H7L3.5 6Z'} fill={color} />
    </svg>
  );
}

export function MovePill({ pct, small }: { pct: number; small?: boolean }) {
  const up = pct >= 0;
  return (
    <span className={`move-pill${small ? ' move-pill-sm' : ''}`} style={{ background: dir(up) }}>
      <Triangle up={up} color="var(--on-move)" />
      <span>{signedPct(pct)}</span>
    </span>
  );
}

/** "▼ −$25.41 today" on a plan card. */
export function MoveToday({ change, word }: { change: number; word: string }) {
  const up = change >= 0;
  return (
    <span className="move-today" style={{ color: dir(up) }}>
      <Triangle up={up} color="currentColor" />
      {signedUsd(change)} {word}
    </span>
  );
}

/** Stock-row sparkline: the 1D session (9:30 to 16:00 ET) against the previous close. */
export function Sparkline({ s, live }: { s: Series; live?: number }) {
  const m = moveOver(s, '1D', liveFor(s, live, nowSec()));
  const open = sessionOpen(s.session);
  const g = chartGeometry(s['1D'], s.prevClose, { width: 52, height: 22, padTop: 2, padBottom: 2, x0: open, x1: open + SESSION_SECONDS });
  return (
    <svg width="52" height="22" viewBox="0 0 52 22" aria-hidden="true" style={{ flexShrink: 0, overflow: 'visible' }}>
      <line x1="0" x2="52" y1={g.baseY} y2={g.baseY} stroke="var(--spark-baseline)" strokeDasharray="2 2" />
      {g.line && <path d={g.line} fill="none" stroke={dir(m.up)} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

/** The "Today" column on a stock row: sparkline above the day-change pill (the pill alone when there is no 1D yet). */
export function TodayColumn({ s, live }: { s: Series; live?: number }) {
  const m = moveOver(s, '1D', liveFor(s, live, nowSec()));
  return (
    <span className="today">
      {s['1D'].length > 1 && <Sparkline s={s} live={live} />}
      <MovePill pct={m.pct} small />
      <span className="sr-only">{sessionWord(s, nowSec())}</span>
    </span>
  );
}

function useWidth(initial: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(120, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

/** The points to draw: the published series, ending on the live price the plan would lock. */
export function pointsFor(s: Series, range: Range, liveAny: number | undefined, now: number): Point[] {
  const pts = s[range];
  const live = liveFor(s, liveAny, now);
  if (live === undefined || pts.length === 0) return pts;
  const last = pts[pts.length - 1];
  if (range === '1D') {
    const open = sessionOpen(s.session);
    const inSession = now > open && now < open + SESSION_SECONDS;
    return inSession && now > last[0] + 60 ? [...pts, [now, live]] : pts;
  }
  return [...pts.slice(0, -1), [last[0], live]];
}

const H = 100;
const shortDay = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'America/New_York' });
const monthYear = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'America/New_York' });

/** The plan chart (Paper "2 · Set your plan"): price, day-change pill, 1D / 1W / 1M / 1Y. */
export function PriceChart({ s, live, name }: { s: Series; live?: number; name: string }) {
  const [range, setRange] = useState<Range>('1D');
  const [ref, width] = useWidth(358);
  const gradient = useId();
  const now = nowSec();
  const m = moveOver(s, range, liveFor(s, live, now));
  const pts = pointsFor(s, range, live, now);
  const open = sessionOpen(s.session);
  const g = chartGeometry(pts, m.base, {
    width, height: H, padTop: 7, padBottom: 7, padRight: 7, ...(range === '1D' ? { x0: open, x1: open + SESSION_SECONDS } : {}),
  });
  const word = range === '1D' ? sessionWord(s, now) : RANGE_WORDS[range];
  const label = `${name}, ${range === '1D' ? 'one day' : RANGE_WORDS[range]}: ${m.up ? 'up' : 'down'} ${signedPct(m.pct).slice(1)} from ${RANGE_BASE[range].toLowerCase()} ${dollars(m.base)}, now ${dollars(m.price)}.`;
  const first = pts[0]?.[0];
  const last = pts[pts.length - 1]?.[0];

  return (
    <div className="chart" ref={ref}>
      <div className="chart-head">
        <div>
          <div className="chart-price">{dollars(m.price)}</div>
          <div className="chart-change">
            <MovePill pct={m.pct} />
            <span style={{ color: dir(m.up) }}>{signedUsd(m.change)} {word}</span>
          </div>
        </div>
        <div className="range-tabs" role="group" aria-label="Chart range">
          {RANGES.map((r) => (
            <button key={r} type="button" aria-pressed={r === range} onClick={() => setRange(r)}>{r}</button>
          ))}
        </div>
      </div>
      <svg width={width} height={H} viewBox={`0 0 ${width} ${H}`} role="img" aria-label={label} style={{ color: dir(m.up), display: 'block' }}>
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.16" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {g.area && <path d={g.area} fill={`url(#${gradient})`} />}
        <line x1="0" x2={width} y1={g.baseY} y2={g.baseY} stroke="var(--chart-baseline)" strokeDasharray="3 3" />
        {g.line && <path d={g.line} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />}
        {g.end && (
          <>
            <circle cx={g.end.x} cy={g.end.y} r="6.5" fill="currentColor" fillOpacity="0.12" />
            <circle cx={g.end.x} cy={g.end.y} r="3.5" fill="currentColor" />
          </>
        )}
        {pts.length === 0 && (
          <text x={width / 2} y={H / 2 - 8} textAnchor="middle" className="chart-empty">The day chart starts at the next open, 9:30 ET</text>
        )}
      </svg>
      <div className="chart-axis">
        <span className="fig">{range === '1D' ? '9:30' : first ? (range === '1Y' ? monthYear(first) : shortDay(first)) : ''}</span>
        <span><span className="chart-swatch" aria-hidden="true" />{RANGE_BASE[range]} <span className="fig">{dollars(m.base)}</span></span>
        <span className="fig">{range === '1D' ? '16:00 ET' : !last ? '' : liveFor(s, live, now) !== undefined ? 'Now' : shortDay(last)}</span>
      </div>
    </div>
  );
}
