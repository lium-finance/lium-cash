import datetime as dt

from lium_keeper import config as cfgmod
from lium_keeper.__main__ import PricingOutcome, PricingSchedule, loop
from lium_keeper.notify import Ops

UTC = dt.timezone.utc


def at(h, m=0, day=1):
    return dt.datetime(2026, 12, day, h, m, tzinfo=UTC)


def test_schedule_waits_for_the_hour_then_retries_hourly_up_to_four_times():
    s = PricingSchedule(hour_utc=15)
    assert not s.due(at(14, 59))
    assert s.due(at(15))
    s.record(at(15), PricingOutcome(0, 10, None, "blocked"), dry_run=False)
    assert not s.due(at(15, 30))
    for h in (16, 17, 18):
        assert s.due(at(h))
        s.record(at(h), PricingOutcome(0, 10, None, "blocked"), dry_run=False)
    assert not s.due(at(19))  # four attempts used
    assert s.due(at(15, day=2))  # a new day starts over


def test_a_complete_published_run_ends_the_day_and_partial_runs_keep_the_best():
    s = PricingSchedule(hour_utc=15)
    s.due(at(15))
    s.record(at(15), PricingOutcome(8, 10, "https://blob/menu.json", ""), dry_run=False)
    assert s.best == 8 and not s.done
    s.due(at(16))
    s.record(at(16), PricingOutcome(10, 10, "https://blob/menu.json", ""), dry_run=False)
    assert s.done and not s.due(at(17))


class FakeBook:
    dry_run = True

    def now(self):
        return 0


class FakeKeeper:
    def __init__(self):
        self.ops = Posts()
        self.book = FakeBook()

    def plans(self):
        return []

    def settle_due(self, plans, now):
        return []

    def sweep(self, plans):
        return []

    def remind(self, plans, now):
        return []

    def health(self, now):
        pass

    def report(self, plans, now, menu):
        return f"report: {menu}"


class Posts(Ops):
    def __init__(self):
        super().__init__(None, None, None)
        self.posts = []

    def post(self, text):
        self.posts.append(text)


def cfg():
    return cfgmod.load({"KEEPER_CHAIN_ID": "8453", "KEEPER_RPC_URL": "http://x", "PLANBOOK_ADDRESS": "0x" + "11" * 20})


def test_a_blocked_source_does_not_stall_the_loop_or_spam_ops():
    """Pricing that keeps failing runs once an hour, not every 5-minute pass, and alerts once a day."""
    times = iter([at(15) + dt.timedelta(minutes=5 * i) for i in range(30)])  # 30 passes over 2.5 hours
    calls = []

    def pricer(c, publish_it, out, min_stocks):
        calls.append(publish_it)
        raise RuntimeError("HTTP 403 from https://api.nasdaq.com/?key=secret")

    k = FakeKeeper()
    loop(cfg(), max_passes=30, sleep=lambda s: None, clock=lambda: next(times), keeper=k, pricer=pricer)
    assert len(calls) == 3  # 15:00, 16:00, 17:00
    assert calls == [False, False, False]  # dry run: never asked to publish
    failures = [p for p in k.ops.posts if p.startswith("Pricing failed")]
    assert failures == ["Pricing failed: RuntimeError. Retrying hourly."]
    assert "secret" not in "".join(k.ops.posts)


def test_dry_run_pricing_is_reported_as_not_published():
    times = iter([at(22, 0)])
    k = FakeKeeper()
    loop(cfg(), max_passes=1, sleep=lambda s: None, clock=lambda: next(times), keeper=k,
         pricer=lambda c, publish_it, out, min_stocks: PricingOutcome(10, 10, None, "ok"))
    assert k.ops.posts == ["report: Menu: priced 01 Dec 22:00 UTC, 10 of 10 stocks (dry run, not published)."]


def test_pricing_only_mode_runs_without_planbook_or_keeper_key():
    """Before PlanBook is deployed the service only prices; with DRY_RUN=false it publishes."""
    c = cfgmod.load({"KEEPER_CHAIN_ID": "8453", "DRY_RUN": "false", "BLOB_READ_WRITE_TOKEN": "tok"})
    assert not c.keeper_enabled
    calls = []
    ops = Posts()
    times = iter([at(15), at(22)])
    loop(c, max_passes=2, sleep=lambda s: None, clock=lambda: next(times), ops=ops,
         pricer=lambda cfg_, publish_it, out, min_stocks: calls.append(publish_it) or PricingOutcome(10, 10, "https://blob/menu-8453.json", "ok"))
    assert calls == [True]  # priced once, asked to publish; no keeper pass, no report
    assert ops.posts == []


def test_pricing_only_still_needs_a_blob_token_to_go_live():
    import pytest

    with pytest.raises(cfgmod.ConfigError):
        cfgmod.load({"KEEPER_CHAIN_ID": "8453", "DRY_RUN": "false"})
