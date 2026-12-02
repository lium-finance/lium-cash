import datetime as dt
import json
from pathlib import Path

import pytest

from lium_keeper import config as cfgmod
from lium_keeper.__main__ import PricingOutcome, loop
from lium_keeper.notify import Ops
from lium_keeper.pricing.series import (
    ET, MAX_1Y_POINTS, PriceSeries, SeriesError, build_stock, close_ts, et_from_nasdaq, market_window, parse_daily,
    parse_intraday,
)

FX = Path(__file__).parent / "fixtures"
PREMARKET = json.loads((FX / "nasdaq_chart_NVDA_premarket.json").read_text())
HISTORICAL = json.loads((FX / "nasdaq_historical_NVDA.json").read_text())
DAILY = parse_daily(HISTORICAL)
UTC = dt.timezone.utc


def nasdaq_x(day: dt.date, h: int, m: int) -> int:
    """Nasdaq writes Eastern wall-clock time as if it were UTC."""
    return int(dt.datetime(day.year, day.month, day.day, h, m, tzinfo=UTC).timestamp() * 1000)


def session_payload(day: dt.date, start=(4, 0), end=(17, 0), base=150.0) -> dict:
    pts, (h, m), i = [], start, 0
    while (h, m) <= end:
        pts.append({"x": nasdaq_x(day, h, m), "y": base + i * 0.01, "z": {}})
        i += 1
        m += 1
        if m == 60:
            h, m = h + 1, 0
    return {"data": {"chart": pts}}


def test_nasdaq_times_are_eastern_wall_clock():
    t = et_from_nasdaq(PREMARKET["data"]["chart"][0]["x"])
    assert (t.date(), t.hour, t.minute) == (dt.date(2026, 12, 2), 4, 0)
    assert t.utcoffset() == dt.timedelta(hours=-5)  # December: EST


def test_pre_market_points_are_not_a_session():
    assert parse_intraday(PREMARKET) == (None, [])


def test_daily_closes_parse_in_order():
    assert DAILY[-1] == (dt.date(2026, 12, 1), 156.67)
    assert DAILY[-2] == (dt.date(2026, 11, 30), 152.55)
    assert all(a[0] < b[0] for a, b in zip(DAILY, DAILY[1:]))


def test_a_session_keeps_9_30_to_16_00_every_5_minutes():
    day = dt.date(2026, 12, 2)
    got_day, pts = parse_intraday(session_payload(day))
    assert got_day == day
    first, last = [dt.datetime.fromtimestamp(t, ET) for t in (pts[0][0], pts[-1][0])]
    assert (first.hour, first.minute) == (9, 34)  # the last price in the 9:30-9:34 bucket
    assert (last.hour, last.minute) == (16, 0)
    assert len(pts) == 79
    assert all(b[0] - a[0] == 300 for a, b in zip(pts, pts[1:-1]))


def test_today_uses_yesterdays_close_as_the_baseline():
    day = dt.date(2026, 12, 2)
    e = build_stock(session_payload(day), DAILY, held=None)
    assert e["session"] == "2026-12-02"
    assert e["prevClose"] == 156.67
    assert e["last"] == e["1D"][-1][1]
    for r in ("1W", "1M", "1Y"):
        assert e[r][-1] == e["1D"][-1]  # every range ends on the live price


def test_before_the_open_the_held_session_stays():
    held = build_stock(session_payload(dt.date(2026, 12, 1)), DAILY[:-1], held=None)  # 1 Dec, before its close was in the table
    e = build_stock(PREMARKET, DAILY, held=held)
    assert e["session"] == "2026-12-01"
    assert e["prevClose"] == 152.55
    assert e["1D"] == held["1D"]


def test_after_a_restart_with_nothing_held_the_last_day_has_no_intraday():
    e = build_stock(PREMARKET, DAILY, held=None)
    assert (e["session"], e["prevClose"], e["last"], e["1D"]) == ("2026-12-01", 152.55, 156.67, [])
    assert e["1W"][-1] == [close_ts(dt.date(2026, 12, 1)), 156.67]


def test_ranges_start_where_they_open_and_the_year_is_thinned():
    e = build_stock(PREMARKET, DAILY, held=None)
    end = e["1W"][-1][0]
    assert e["1W"][0][0] < end - 7 * 86400 <= e["1W"][1][0]
    assert e["1M"][0][0] < end - 31 * 86400 <= e["1M"][1][0]
    assert len(e["1Y"]) <= MAX_1Y_POINTS + 1 and e["1Y"][-1][0] == end


def test_no_daily_closes_is_an_error():
    with pytest.raises(SeriesError):
        build_stock(PREMARKET, DAILY[:1], held=None)


def test_market_window():
    assert market_window(dt.datetime(2026, 12, 2, 14, 30, tzinfo=UTC))  # 9:30 ET
    assert not market_window(dt.datetime(2026, 12, 2, 9, 0, tzinfo=UTC))
    assert not market_window(dt.datetime(2026, 12, 5, 15, 0, tzinfo=UTC))  # Saturday


class FakeNasdaq:
    def __init__(self, fail=()):
        self.calls: list[str] = []
        self.fail = set(fail)

    def __call__(self, url, params):
        self.calls.append(url)
        if any(f"/{t}/" in url for t in self.fail):
            raise ConnectionError("blocked")
        return HISTORICAL if url.endswith("historical") else PREMARKET


def test_a_failed_ticker_keeps_its_last_entry_and_daily_is_cached():
    fake = FakeNasdaq()
    ps = PriceSeries(["NVDA", "AAPL"], fetch=fake)
    t0 = dt.datetime(2026, 12, 2, 9, 0, tzinfo=UTC)
    doc, errors = ps.build(t0)
    assert errors == [] and set(doc["stocks"]) == {"NVDA", "AAPL"}
    fake.fail = {"AAPL"}
    doc, errors = ps.build(t0 + dt.timedelta(minutes=30))
    assert errors == ["AAPL: ConnectionError"] and "AAPL" in doc["stocks"]
    assert sum(u.endswith("historical") for u in fake.calls) == 2  # NVDA's daily closes came from the cache


def test_due_every_5_minutes_when_open_hourly_when_closed():
    ps = PriceSeries(["NVDA"], fetch=FakeNasdaq())
    open_t = dt.datetime(2026, 12, 2, 15, 0, tzinfo=UTC)
    assert ps.due(open_t)
    ps.last_run = open_t
    assert not ps.due(open_t + dt.timedelta(minutes=4))
    assert ps.due(open_t + dt.timedelta(minutes=5))
    closed_t = dt.datetime(2026, 12, 2, 23, 0, tzinfo=UTC)
    ps.last_run = closed_t
    assert not ps.due(closed_t + dt.timedelta(minutes=30))
    assert ps.due(closed_t + dt.timedelta(hours=1))


def test_seed_takes_only_known_tickers():
    ps = PriceSeries(["NVDA"])
    ps.seed({"version": 1, "stocks": {"NVDA": {"session": "2026-12-01"}, "XYZ": {}}})
    ps.seed({"version": 2, "stocks": {"NVDA": {}}})  # an unknown version is ignored
    assert ps.held == {"NVDA": {"session": "2026-12-01"}}


def test_tickers_come_from_stocks_json():
    main = cfgmod.load({"KEEPER_CHAIN_ID": "8453"}, need_chain=False)
    assert main.price_tickers[:3] == ["AAPL", "MSFT", "AMZN"] and "NVDA" in main.price_tickers
    sep = cfgmod.load({"KEEPER_CHAIN_ID": "84532"}, need_chain=False)
    assert "NVDA" in sep.price_tickers and not any(t.startswith("t") for t in sep.price_tickers)


def test_prices_need_a_blob_token_when_live():
    env = {"KEEPER_CHAIN_ID": "8453", "PRICES_ENABLED": "true", "DRY_RUN": "false", "BLOB_READ_WRITE_TOKEN": "x"}
    assert cfgmod.load(env).prices_enabled
    with pytest.raises(cfgmod.ConfigError):
        cfgmod.load({**env, "BLOB_READ_WRITE_TOKEN": ""})


class Posts(Ops):
    def __init__(self):
        super().__init__(None, None, None)
        self.sent: list[str] = []

    def post(self, text: str) -> None:
        self.sent.append(text)


def test_the_loop_publishes_prices_only_when_live():
    published: list[dict] = []
    cfg = cfgmod.load({"KEEPER_CHAIN_ID": "8453", "PRICING_ENABLED": "false", "PRICES_ENABLED": "true",
                       "DRY_RUN": "false", "BLOB_READ_WRITE_TOKEN": "x", "PLANBOOK_ADDRESS": ""}, need_chain=False)
    ps = PriceSeries(["NVDA"], fetch=FakeNasdaq())
    loop(cfg, max_passes=1, sleep=lambda s: None, ops=Posts(), prices=ps, publish_series=lambda d, t: published.append(d),
         pricer=lambda *a, **k: PricingOutcome(0, 0, None, ""))
    assert len(published) == 1 and "NVDA" in published[0]["stocks"]
    dry = cfgmod.load({"KEEPER_CHAIN_ID": "8453", "PRICES_ENABLED": "true"}, need_chain=False)
    loop(dry, max_passes=1, sleep=lambda s: None, ops=Posts(), prices=PriceSeries(["NVDA"], fetch=FakeNasdaq()),
         publish_series=lambda d, t: published.append(d), pricer=lambda *a, **k: PricingOutcome(0, 0, None, ""))
    assert len(published) == 1  # the dry run built prices but published nothing
