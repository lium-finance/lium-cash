"""Price series for the web app's charts (Paper, 30 Nov 2026: stock-row sparklines, day-change pills, the plan
chart with 1D / 1W / 1M / 1Y, and each plan's dollar move today).

Published as lium-cash/prices.json in the same public Vercel Blob store as the menu, so the browser needs no
market-data key. Sources need no key either: Nasdaq's quote chart (1-minute points for the current session) and its
historical table (daily closes).

Shape (version 1), keyed by exchange ticker (NVDA, not NVDAc), so one file serves Base and Base Sepolia:

    {"version": 1, "generatedAt": "2026-12-02T15:05:00Z", "source": "nasdaq",
     "stocks": {"NVDA": {
        "session": "2026-12-01",   the US trading day the 1D series covers
        "prevClose": 155.38,       the close before that session: the dashed baseline and the day change
        "last": 156.67,            the last price of that session so far
        "1D": [[t, p], ...],       9:30 to 16:00 ET, one point per 5 minutes (t in unix seconds)
        "1W": [...], "1M": [...], "1Y": [...]   daily closes (t = 16:00 ET), the last point is "last"
     }}}

Before the open, the 1D series stays on the last full session (held from the previous run, or seeded from the
published file after a restart), so the chart, the pill and "today" always describe the same day.
"""
from __future__ import annotations

import datetime as dt
import json
import os
from dataclasses import dataclass, field
from typing import Callable
from zoneinfo import ZoneInfo

import requests

from .chains import HEADERS

ET = ZoneInfo("America/New_York")
CHART_URL = "https://api.nasdaq.com/api/quote/{sym}/chart"
HISTORICAL_URL = "https://api.nasdaq.com/api/quote/{sym}/historical"
OPEN, CLOSE = dt.time(9, 30), dt.time(16, 0)
STEP_1D = 300  # seconds between 1D points
MAX_1Y_POINTS = 130
RANGES = {"1W": 7, "1M": 31, "1Y": 366}  # calendar days
DAILY_REFRESH = dt.timedelta(hours=1)
BLOB_PATH = "lium-cash/prices.json"

Point = tuple[int, float]


class SeriesError(Exception):
    """A stock's series could not be built."""


def et_from_nasdaq(x_ms: int) -> dt.datetime:
    """Nasdaq's chart timestamps are US Eastern wall-clock time written as if it were UTC."""
    naive = dt.datetime.fromtimestamp(x_ms / 1000, dt.timezone.utc).replace(tzinfo=None)
    return naive.replace(tzinfo=ET)


def close_ts(d: dt.date) -> int:
    return int(dt.datetime.combine(d, CLOSE, ET).timestamp())


def _money(v) -> float | None:
    try:
        return float(str(v).replace("$", "").replace(",", ""))
    except (TypeError, ValueError):
        return None


def parse_intraday(payload: dict | None) -> tuple[dt.date | None, list[Point]]:
    """The regular-session points (9:30 to 16:00 ET) of the latest day in a chart payload, one per 5 minutes
    (the last price in each bucket). Pre-market and after-hours points are dropped."""
    raw = ((payload or {}).get("data") or {}).get("chart") or []
    pts: list[tuple[dt.datetime, float]] = []
    for p in raw:
        try:
            t, y = et_from_nasdaq(int(p["x"])), float(p["y"])
        except (KeyError, TypeError, ValueError):
            continue
        if y > 0 and OPEN <= t.time() <= CLOSE:
            pts.append((t, y))
    if not pts:
        return None, []
    day = max(t.date() for t, _ in pts)
    buckets: dict[int, Point] = {}
    for t, y in sorted(p for p in pts if p[0].date() == day):
        ts = int(t.timestamp())
        buckets[ts // STEP_1D] = (ts, round(y, 4))
    return day, sorted(buckets.values())


def parse_daily(payload: dict | None) -> list[tuple[dt.date, float]]:
    rows = (((payload or {}).get("data") or {}).get("tradesTable") or {}).get("rows") or []
    out: dict[dt.date, float] = {}
    for r in rows:
        try:
            d = dt.datetime.strptime(r["date"], "%m/%d/%Y").date()
        except (KeyError, TypeError, ValueError):
            continue
        c = _money(r.get("close"))
        if c and c > 0:
            out[d] = round(c, 4)
    return sorted(out.items())


def _range(closes: list[Point], days: int) -> list[Point]:
    """Points within `days` of the last one, plus the point just before, so the line starts where the range opens."""
    if not closes:
        return []
    start = closes[-1][0] - days * 86400
    first = next((i for i, (t, _) in enumerate(closes) if t >= start), len(closes) - 1)
    return closes[max(0, first - 1):]


def _thin(points: list[Point], most: int) -> list[Point]:
    if len(points) <= most:
        return points
    step = -(-len(points) // most)  # ceiling
    kept = points[::step]
    return kept if kept[-1] == points[-1] else kept + [points[-1]]


def build_stock(intraday: dict | None, daily: list[tuple[dt.date, float]], held: dict | None) -> dict:
    """One stock's entry. `held` is the entry published last time (to keep the last session before the open)."""
    if len(daily) < 2:
        raise SeriesError("no daily closes")
    day, pts = parse_intraday(intraday)
    held_session = dt.date.fromisoformat(held["session"]) if held and held.get("session") else None
    if day and pts:
        before = [c for d, c in daily if d < day]
        if not before:
            raise SeriesError("no close before the session")
        session, prev_close, one_d = day, before[-1], pts
    elif held_session and held.get("1D") and held_session >= daily[-1][0]:
        session, prev_close, one_d = held_session, float(held["prevClose"]), [tuple(p) for p in held["1D"]]
    else:  # restarted before the open with nothing held: the last full day, without intraday points
        (session, _), prev_close, one_d = daily[-1], daily[-2][1], []
    last = one_d[-1][1] if one_d else dict(daily).get(session, daily[-1][1])
    tail = (one_d[-1][0], last) if one_d else (close_ts(session), last)
    closes = [(close_ts(d), c) for d, c in daily if d < session] + [tail]
    entry = {"session": session.isoformat(), "prevClose": prev_close, "last": last, "1D": [list(p) for p in one_d]}
    for name, days in RANGES.items():
        r = _range(closes, days)
        entry[name] = [list(p) for p in (_thin(r, MAX_1Y_POINTS) if name == "1Y" else r)]
    return entry


def market_window(now: dt.datetime) -> bool:
    """Weekdays from 9:25 to 16:10 ET: the job runs every few minutes then, hourly otherwise."""
    et = now.astimezone(ET)
    return et.weekday() < 5 and dt.time(9, 25) <= et.time() <= dt.time(16, 10)


def fetch_json(url: str, params: dict) -> dict:
    res = requests.get(url, params=params, headers=HEADERS, timeout=20)
    res.raise_for_status()
    return res.json()


@dataclass
class PriceSeries:
    """Builds prices.json each run: every 5 minutes while the market is open, hourly otherwise. Daily closes are
    refetched at most hourly; the intraday chart every run."""
    tickers: list[str]
    fetch: Callable[[str, dict], dict] = fetch_json
    every_open: int = 300
    every_closed: int = 3600
    held: dict[str, dict] = field(default_factory=dict)
    daily: dict[str, tuple[dt.datetime, list[tuple[dt.date, float]]]] = field(default_factory=dict)
    last_run: dt.datetime | None = None

    def seed(self, doc: dict | None) -> None:
        """Starts from the published file, so a restart before the open still shows the last session."""
        if doc and doc.get("version") == 1:
            self.held.update({t: e for t, e in (doc.get("stocks") or {}).items() if t in self.tickers})

    def due(self, now: dt.datetime) -> bool:
        if self.last_run is None:
            return True
        every = self.every_open if market_window(now) else self.every_closed
        return (now - self.last_run).total_seconds() >= every - 5

    def _daily(self, t: str, now: dt.datetime) -> list[tuple[dt.date, float]]:
        cached = self.daily.get(t)
        if cached and now - cached[0] < DAILY_REFRESH:
            return cached[1]
        today = now.astimezone(ET).date()
        params = {"assetclass": "stocks", "fromdate": (today - dt.timedelta(days=372)).isoformat(),
                  "todate": today.isoformat(), "limit": 400}
        rows = parse_daily(self.fetch(HISTORICAL_URL.format(sym=t), params))
        if rows:
            self.daily[t] = (now, rows)
        return rows

    def build(self, now: dt.datetime) -> tuple[dict, list[str]]:
        """The document and the tickers that failed (a failed ticker keeps its last entry, if any)."""
        self.last_run = now
        errors: list[str] = []
        for t in self.tickers:
            try:
                intraday = self.fetch(CHART_URL.format(sym=t), {"assetclass": "stocks"})
                self.held[t] = build_stock(intraday, self._daily(t, now), self.held.get(t))
            except Exception as e:  # one stock's failure never drops the others
                errors.append(f"{t}: {type(e).__name__}")
        doc = {"version": 1, "generatedAt": now.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
               "source": "nasdaq", "stocks": {t: self.held[t] for t in self.tickers if t in self.held}}
        return doc, errors


def load_published(url: str | None) -> dict | None:
    if not url:
        return None
    try:
        res = requests.get(url, timeout=10)
        return res.json() if res.ok else None
    except (requests.RequestException, ValueError):
        return None


def publish_prices(doc: dict, token: str) -> str:
    """Uploads prices.json to Vercel Blob (public, overwritten in place, cached 60 s). Returns its URL."""
    from vercel.blob import sync as blob  # imported here so tests and dry runs need no Blob credentials

    os.environ.setdefault("BLOB_READ_WRITE_TOKEN", token)
    res = blob.put_blob(BLOB_PATH, json.dumps(doc, separators=(",", ":")).encode(), access="public",
                        content_type="application/json", allow_overwrite=True, cache_control_max_age=60)
    return res.url
