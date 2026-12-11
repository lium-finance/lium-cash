import datetime as dt
import json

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
    name, tag, address = "PlanBook", "", "0xBOOK"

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


def test_stock_entries_may_carry_a_ticker_and_a_test_feed(tmp_path):
    import json

    import pytest

    f = tmp_path / "stocks.json"
    entry = {"address": "0x" + "11" * 20, "ticker": "NVDA", "testFeed": "0x" + "22" * 20, "mainnetFeed": "0x" + "33" * 20}
    f.write_text(json.dumps({"84532": {"tNVDAc": entry}, "8453": {"NVDAc": entry}}))
    c = cfgmod.load({"KEEPER_CHAIN_ID": "84532", "STOCKS_FILE": str(f)}, need_chain=False)
    assert c.stocks == {"tNVDAc": "0x" + "11" * 20}
    assert c.tickers == {"tNVDAc": "NVDA"}
    assert c.test_feeds == [("tNVDAc", "0x" + "22" * 20, "0x" + "33" * 20)]
    with pytest.raises(cfgmod.ConfigError):  # never on mainnet
        cfgmod.load({"KEEPER_CHAIN_ID": "8453", "STOCKS_FILE": str(f)}, need_chain=False)


V1_BASKETBOOK = "0xAA9861012eB02b5936AF987507D9FF3a236861DA"  # version 1 on Base: the version-2 ABI must never reach it
V2_BASKETBOOK = "0x" + "22" * 20


def books_file(tmp_path, monkeypatch, books: dict) -> None:
    f = tmp_path / "baskets.json"
    f.write_text(json.dumps({"books": books}))
    monkeypatch.setattr(cfgmod, "BASKETS", f)


def test_the_basketbook_comes_from_own_basket_book_address_else_baskets_json(tmp_path, monkeypatch):
    books_file(tmp_path, monkeypatch, {})
    assert cfg().basketbook == ""  # nothing set, nothing listed: no basket work
    own = lambda env: cfgmod.load({"KEEPER_CHAIN_ID": "8453", **env}, need_chain=False).basketbook
    assert own({"OWN_BASKET_BOOK_ADDRESS": V2_BASKETBOOK}) == V2_BASKETBOOK
    # The old name is never read: the deployment may still hold the version-1 address under it.
    assert own({"BASKETBOOK_ADDRESS": V1_BASKETBOOK}) == ""
    assert own({"BASKETBOOK_ADDRESS": V1_BASKETBOOK, "OWN_BASKET_BOOK_ADDRESS": V2_BASKETBOOK}) == V2_BASKETBOOK
    # The file is the fallback, per chain. `off` switches the basket jobs off, and the old name cannot do that either.
    books_file(tmp_path, monkeypatch, {"8453": V2_BASKETBOOK})
    assert cfg().basketbook == V2_BASKETBOOK
    assert own({"BASKETBOOK_ADDRESS": "off"}) == V2_BASKETBOOK
    assert own({"OWN_BASKET_BOOK_ADDRESS": "off"}) == ""
    assert cfgmod.load({"KEEPER_CHAIN_ID": "84532"}, need_chain=False).basketbook == ""


def test_with_no_basketbook_the_keeper_serves_planbook_alone(tmp_path, monkeypatch):
    """No basket work without a book: BasketBook is never connected, and nothing is said about it."""
    from lium_keeper import __main__ as main
    from lium_keeper.chain import Book

    connected = []

    def connect(cls, rpc_url, address, *rest):
        connected.append((cls.name, address))
        return FakeBook()

    monkeypatch.setattr(Book, "connect", classmethod(connect))  # BasketBook.connect is the same method
    books_file(tmp_path, monkeypatch, {})
    env = {"KEEPER_CHAIN_ID": "8453", "KEEPER_RPC_URL": "http://x", "PLANBOOK_ADDRESS": "0x" + "11" * 20}
    assert len(main.make_keepers(cfgmod.load({**env, "BASKETBOOK_ADDRESS": V1_BASKETBOOK}))) == 1
    assert connected == [("PlanBook", "0x" + "11" * 20)]
    connected.clear()
    assert len(main.make_keepers(cfgmod.load({**env, "OWN_BASKET_BOOK_ADDRESS": V2_BASKETBOOK}))) == 2
    assert connected == [("PlanBook", "0x" + "11" * 20), ("BasketBook", V2_BASKETBOOK)]


def test_baskets_json_never_lists_the_version_1_book_and_holds_the_three_lium_own_baskets():
    from eth_utils import is_address, is_checksum_address

    data = json.loads(cfgmod.BASKETS.read_text())
    assert set(data) == {"note", "books", "8453"}  # the correlation matrix went with basket pricing
    assert all(is_address(a) and a.lower() != V1_BASKETBOOK.lower() for a in data["books"].values())
    assert {b["name"]: [s["symbol"] for s in b["stocks"]] for b in data["8453"]} == {
        "Calm Four": ["BRK.Bc", "KOc", "MCDc", "AAPLc"],
        "NVDA Barbell": ["NVDAc", "BRK.Bc", "KOc", "MCDc", "AAPLc"],
        "Big-Tech Five": ["AAPLc", "MSFTc", "GOOGLc", "AMZNc", "METAc"],
    }
    address_of = {}
    for b in data["8453"]:
        for s in b["stocks"]:
            assert is_checksum_address(s["address"]), s["symbol"]
            assert address_of.setdefault(s["symbol"], s["address"]) == s["address"]  # one token per symbol
    assert len(set(address_of.values())) == len(address_of) == 9
    listed = json.loads(cfgmod.DEFAULT_STOCKS.read_text())["8453"]
    assert all(listed[s] == a for s, a in address_of.items() if s in listed)  # the same tokens the stock product lists
