import datetime as dt
import json
from pathlib import Path

import jsonschema
import pytest

from lium_keeper.pricing.chains import ChainError, FetchError, chain_date, parse_nasdaq, vols_from_chain
from lium_keeper.pricing.menu import MIN_APR, MIN_RATE_PPB, SCHEMA_PATH, build_menu, price_stock, validate
from lium_keeper.pricing.model import Model, pick, rate_ppb, sigmas
from lium_keeper.pricing.chains import Vols

FX = Path(__file__).parent / "fixtures"
REPO = Path(__file__).resolve().parents[2]
RESEARCH = json.loads((FX / "research_2026-11-25.json").read_text())


@pytest.fixture(scope="module")
def monthly():
    return Model(convention="monthly")


@pytest.fixture(scope="module")
def contract():
    return Model(convention="contract")


def test_rate_ppb_matches_planbook():
    assert rate_ppb(0.12) == 9_863_014


def test_reproduces_the_27_nov_reconcile(monthly):
    """AAPL 3m at 25% down: break-even 6.04% (no exit cost); at the 10.5% quote, walk-aways 4.72%, loss 0.52%."""
    v = RESEARCH["vols"]["AAPL"]
    sig = sigmas(v["iv_1m"], v["iv_3m"], v["iv_6m"])
    assert round(monthly.fair(sig, 3, 0.25, 0.0), 4) == 0.0604
    _, walk, loss = monthly.run(sig, 0.105, 3, 0.25, 0.05)
    assert round(walk, 4) == 0.0472
    assert round(loss * 100, 2) == 0.52


@pytest.mark.parametrize("sym", ["AAPL", "MSFT", "AMZN", "GOOGL", "META", "TSLA", "NVDA", "INTC", "CRCL", "MSTR"])
def test_reproduces_the_27_nov_menu(monthly, sym):
    """With the research convention, every menu down payment, quote, walk rate and loss of 27 Nov comes back."""
    v = RESEARCH["vols"][sym]
    for n in (3, 6):
        want = RESEARCH["picks"][sym][f"{n}m"]
        got = pick(monthly, v["iv_1m"], v["iv_3m"], v["iv_6m"], n)
        if want is None:
            assert got is None
            continue
        assert round(got.down * 100) == want["down"]
        assert got.quote == pytest.approx(want["quote"])
        assert got.p_walk == pytest.approx(want["p_walk"], abs=1e-4)
        assert got.exp_loss_pct_loan == pytest.approx(want["exp_loss_pct_loan"], abs=0.01)


def test_contract_convention_keeps_the_launch_menu(contract):
    """PlanBook's 30-day periods (12% APR = 0.986% a period) give the same down payments as the 27 Nov menu
    for the launch stocks. The worked example (NVIDIA, Pay in 6) stays at 35% down."""
    changed = {}
    for sym in ["AAPL", "MSFT", "AMZN", "GOOGL", "META", "TSLA", "NVDA", "INTC", "CRCL", "MSTR"]:
        v = RESEARCH["vols"][sym]
        for n in (3, 6):
            want = RESEARCH["picks"][sym][f"{n}m"]
            got = pick(contract, v["iv_1m"], v["iv_3m"], v["iv_6m"], n)
            if (want and want["down"]) != (got and round(got.down * 100)):
                changed[f"{sym} {n}m"] = (want and want["down"], got and round(got.down * 100))
    nvda6 = pick(contract, *RESEARCH["vols"]["NVDA"].values(), 6)
    assert round(nvda6.down * 100) == 35
    assert changed == {}, f"down payments moved under the contract convention: {changed}"


def test_parses_a_real_nasdaq_chain():
    """The 25 Nov AAPL chain gives the research's vols: 1m 0.5605, 3m 0.40, 6m 0.3567 (out/term_structure_tierA.json)."""
    payload = json.loads((FX / "nasdaq_AAPL_2026-11-25.json").read_text())
    spot, chain = parse_nasdaq(payload)
    assert spot == 355.58
    v = vols_from_chain(spot, chain, dt.date(2026, 11, 25), 0.043)
    assert v.iv_1m == pytest.approx(0.5605, abs=0.002)
    assert v.iv_3m == pytest.approx(0.40, abs=0.002)
    assert v.iv_6m == pytest.approx(0.3567, abs=0.002)


def test_records_the_strikes_used_and_refuses_old_or_off_target_chains():
    payload = json.loads((FX / "nasdaq_AAPL_2026-11-25.json").read_text())
    assert chain_date(payload) == dt.date(2026, 11, 25)
    spot, chain = parse_nasdaq(payload)
    v = vols_from_chain(spot, chain, dt.date(2026, 11, 25), 0.043, chain_as_of=dt.date(2026, 11, 25))
    assert v.used["1m"]["moneyness"] == pytest.approx(0.72, abs=0.01) and v.used["1m"]["source"] == "1m put"
    assert v.used["3m"]["moneyness"] == pytest.approx(0.75, abs=0.02)
    with pytest.raises(ChainError, match="too old"):
        vols_from_chain(spot, chain, dt.date(2026, 12, 1), 0.043, chain_as_of=dt.date(2026, 11, 25))
    # Keep only near-the-money strikes: nothing within 5 points of 72-75% of spot, so the stock is left out.
    near = {e: [q for q in qs if q[0] / spot > 0.85] for e, qs in chain.items()}
    with pytest.raises(ChainError):
        vols_from_chain(spot, near, dt.date(2026, 11, 25), 0.043)


def test_a_failing_source_stops_the_run_after_three_fetches(contract):
    tried = []

    def vols_for(t):
        tried.append(t)
        raise FetchError(f"{t}: fetch failed (HTTP 403)")

    stocks = {f"S{i}c": f"0x{i:040x}" for i in range(1, 8)}
    run = build_menu(8453, stocks, vols_for, contract, dt.datetime(2026, 12, 1, 15, tzinfo=dt.timezone.utc))
    assert run.menu is None
    assert tried == ["S1", "S2", "S3"]
    assert all("not tried" in r.error for r in run.results[3:])


def test_bad_chains_are_refused():
    with pytest.raises(ChainError):
        parse_nasdaq({"data": {"lastTrade": "n/a", "table": {"rows": []}}})
    with pytest.raises(ChainError):
        parse_nasdaq({"data": {"lastTrade": "LAST TRADE: $10", "table": {"rows": []}}})


def test_schema_copy_is_identical_to_the_docs():
    assert SCHEMA_PATH.read_text() == (REPO / "docs" / "lium-cash" / "menu.schema.json").read_text()


def _vols(sym: str) -> Vols:
    v = RESEARCH["vols"][sym]
    return Vols(spot=100.0, iv_1m=v["iv_1m"], iv_3m=v["iv_3m"], iv_6m=v["iv_6m"], as_of=dt.date(2026, 11, 25))


def test_builds_a_valid_menu_and_leaves_out_failures(contract):
    stocks = {"NVDAc": "0xb20000000000000000000078ee7ce2fE4908108C", "AAPLc": "0xb200000000000000000000C2e324d24d7eEcd1fb", "XYZc": "0x0000000000000000000000000000000000000001"}

    def vols_for(t):
        if t == "XYZ":
            raise ChainError("no usable puts")
        return _vols(t)

    run = build_menu(8453, stocks, vols_for, contract, dt.datetime(2026, 12, 1, 15, tzinfo=dt.timezone.utc))
    m = run.menu
    assert m["version"] == 1 and m["chainId"] == 8453 and m["generatedAt"] == "2026-12-01T15:00:00Z"
    assert [s["symbol"] for s in m["stocks"]] == ["NVDAc", "AAPLc"]
    nvda, aapl = (s["terms"] for s in m["stocks"])
    # NVIDIA is too volatile for the low down payments; Apple gets all eight terms.
    assert [(t["periods"], t["downBps"]) for t in nvda] == [(n, d) for n in (3, 6) for d in (3500, 4000, 5000)]
    assert [(t["periods"], t["downBps"]) for t in aapl] == [(n, d) for n in (3, 6) for d in (2500, 3000, 3500, 4000, 5000)]
    for terms in (nvda, aapl):
        assert all(MIN_RATE_PPB <= t["ratePpb"] <= 9_863_014 and t["feeBps"] == 0 for t in terms)
        for n in (3, 6):  # more down never costs more
            rates = [t["ratePpb"] for t in terms if t["periods"] == n]
            assert rates == sorted(rates, reverse=True)
    assert [r.symbol for r in run.failed] == ["XYZc"]
    validate(m)


def test_stock_rule_is_break_even_plus_margin_above_the_contract_floor(contract):
    assert MIN_APR == pytest.approx(0.061) and rate_ppb(MIN_APR) >= MIN_RATE_PPB > rate_ppb(MIN_APR - 0.001)
    picks = {(p.periods, round(p.down * 100)): p for p in price_stock(contract, _vols("NVDA"))}
    p = picks[(6, 40)]
    assert p.quote == pytest.approx(basket_quote(p.fair)) and p.quote - p.fair >= 0.015
    floor = price_stock(contract, _vols("AAPL"))[-1]  # 6 payments, 50% down: break-even + 1.5% is under PlanBook's lowest rate
    assert (floor.periods, floor.down) == (6, 0.5) and floor.fair + 0.015 < MIN_APR and floor.quote == pytest.approx(MIN_APR)
    assert (3, 25) not in picks  # above the 12% cap: left out, never capped
    assert price_stock(contract, _vols("NVDA"), apr_cap=0.05) == []


def test_tickers_map_test_tokens_to_real_tickers(contract):
    seen = []

    def vols_for(t):
        seen.append(t)
        return _vols(t)

    run = build_menu(84532, {"tNVDAc": "0xb39C042F54C4360d08b4C1ae4708AEA19d32226f"}, vols_for, contract,
                     dt.datetime(2026, 12, 2, 15, tzinfo=dt.timezone.utc), tickers={"tNVDAc": "NVDA"})
    assert seen == ["NVDA"] and run.menu["stocks"][0]["symbol"] == "tNVDAc"


def test_no_priced_stock_means_no_menu(contract):
    def vols_for(t):
        raise ChainError("blocked")

    run = build_menu(8453, {"NVDAc": "0xb20000000000000000000078ee7ce2fE4908108C"}, vols_for, contract, dt.datetime.now(dt.timezone.utc))
    assert run.menu is None


def test_validate_rejects_duplicates_and_bad_terms():
    good = {"version": 1, "chainId": 8453, "generatedAt": "2026-12-01T15:00:00Z",
            "stocks": [{"symbol": "NVDAc", "address": "0xb20000000000000000000078ee7ce2fE4908108C", "terms": [{"periods": 3, "downBps": 4000, "ratePpb": 9863014, "feeBps": 0}]}]}
    validate(good)
    with pytest.raises(jsonschema.ValidationError):
        validate({**good, "stocks": good["stocks"] * 2})
    with pytest.raises(jsonschema.ValidationError):
        validate({**good, "stocks": [{**good["stocks"][0], "terms": [{"periods": 3, "downBps": 9500, "ratePpb": 1, "feeBps": 0}]}]})
    with pytest.raises(jsonschema.ValidationError):
        validate({**good, "extra": 1})
    two = {"periods": 3, "downBps": 5000, "ratePpb": 5013699, "feeBps": 0}
    validate({**good, "stocks": [{**good["stocks"][0], "terms": good["stocks"][0]["terms"] + [two]}]})  # one length, two down payments
    with pytest.raises(jsonschema.ValidationError):
        validate({**good, "stocks": [{**good["stocks"][0], "terms": [two, two]}]})


# ---------------------------------------------------------------------------------------------- baskets

from lium_keeper.pricing.baskets import BASKETS_PATH, BasketModel, build_baskets, load_baskets  # noqa: E402
from lium_keeper.pricing.baskets import quote as basket_quote  # noqa: E402
import numpy as np  # noqa: E402

BIG_TECH = ["AAPL", "MSFT", "AMZN", "GOOGL", "META"]


def research_vols(t: str) -> Vols:
    v = RESEARCH["vols"][t]
    return Vols(spot=100.0, iv_1m=v["iv_1m"], iv_3m=v["iv_3m"], iv_6m=v["iv_6m"], as_of=dt.date(2026, 11, 25))


@pytest.fixture(scope="module")
def basket_model():
    _, corr = load_baskets(8453)
    return BasketModel(corr["tickers"], corr["matrix"])


def sig_for(names):
    return np.array([sigmas(*(RESEARCH["vols"][t][k] for k in ("iv_1m", "iv_3m", "iv_6m"))) for t in names])


def test_basket_file_matches_the_deploy_script():
    """Ids 1 to 4 in the order DeployBasketBookMainnet adds them, every ticker with a correlation row."""
    listed, corr = load_baskets(8453)
    assert [(b["id"], b["name"], len(b["stocks"])) for b in listed] == [
        (1, "Big Tech 5", 5), (2, "Mag 7", 7), (3, "AI Stack 6", 6), (4, "Streaming and Shopping", 4)]
    script = (REPO / "script" / "DeployBasketBookMainnet.s.sol").read_text() + (REPO / "script" / "Listings.sol").read_text()
    for b in listed:
        for s in b["stocks"]:
            assert s["address"] in script, s["symbol"]
            assert s["symbol"][:-1] in corr["tickers"]
    np.linalg.cholesky(np.array(corr["matrix"]))
    assert load_baskets(84532)[0] == []


def test_one_stock_basket_is_the_stock_model(basket_model, contract):
    """Different random draws, same model: break-even within 0.4 points of model.py's."""
    v = RESEARCH["vols"]["AAPL"]
    sig = sigmas(v["iv_1m"], v["iv_3m"], v["iv_6m"])
    for n, d in ((3, 0.25), (6, 0.25), (6, 0.40)):
        single = contract.fair(sig, n, d, 0.05)
        pooled = basket_model.fair(sig_for(["AAPL"]), basket_model.shocks(["AAPL"]), n, d)
        assert pooled == pytest.approx(single, abs=0.004)


def test_pooling_lowers_the_break_even_and_matches_the_research(basket_model):
    """Big Tech 5, Pay in 6 at 25% down: 5.2% in the 11 Dec research run (monthly convention), well under any of
    its stocks alone (6.1% to 8.0%). More down payment never raises it."""
    x = basket_model.shocks(BIG_TECH)
    sig = sig_for(BIG_TECH)
    fair = basket_model.fair(sig, x, 6, 0.25)
    assert fair == pytest.approx(0.052, abs=0.004)
    lowest_single = min(basket_model.fair(sig_for([t]), basket_model.shocks([t]), 6, 0.25) for t in BIG_TECH)
    assert fair < lowest_single
    fairs = [basket_model.fair(sig, x, 6, d) for d in (0.25, 0.30, 0.40, 0.50)]
    assert fairs == sorted(fairs, reverse=True)
    assert fairs[-1] == pytest.approx(0.043, abs=0.002)  # at 50% down only the funding cost is left


def test_perfect_correlation_gives_no_pooling_benefit():
    m = BasketModel(["A", "B"], [[1.0, 0.999999], [0.999999, 1.0]], paths=20_000)
    v = RESEARCH["vols"]["TSLA"]
    one = np.array([sigmas(v["iv_1m"], v["iv_3m"], v["iv_6m"])])
    two = np.repeat(one, 2, axis=0)
    assert m.fair(two, m.shocks(["A", "B"]), 6, 0.25) == pytest.approx(m.fair(one, m.shocks(["A"]), 6, 0.25), abs=0.002)


def test_basket_quote_rule():
    assert basket_quote(0.052) == pytest.approx(0.067)
    assert basket_quote(0.0521) == pytest.approx(0.068)  # rounded up to 0.1%
    assert basket_quote(None) is None


def test_builds_basket_entries_and_leaves_out_unpriced(basket_model):
    listed, _ = load_baskets(8453)
    known = {t: research_vols(t) for t in ("AAPL", "MSFT")}
    fetched = []

    def vols_for(t):
        fetched.append(t)
        if t in RESEARCH["vols"]:
            return research_vols(t)
        raise FetchError(f"{t}: no chain")

    entries, results = build_baskets(listed, basket_model, vols_for, known, lambda s: s[:-1])
    # AMD, ORCL, PLTR and NFLX have no option data here: their two baskets are left out, never priced on a guess.
    assert [e["name"] for e in entries] == ["Big Tech 5", "Mag 7"]
    assert [r.error is None for r in results] == [True, True, False, False]
    assert "AMD" in results[2].error and "NFLX" in results[3].error
    assert "AAPL" not in fetched and fetched.count("AMD") == 1  # known vols reused; a failure is not retried
    for e in entries:
        pairs = [(t["periods"], t["downBps"]) for t in e["terms"]]
        assert pairs == [(n, d) for n in (3, 6) for d in (2500, 3000, 4000, 5000)]
        for n in (3, 6):
            rates = [t["ratePpb"] for t in e["terms"] if t["periods"] == n]
            assert rates == sorted(rates, reverse=True)  # more down, lower rate
            assert rates[-1] >= 4_000_000  # BasketBook's rate floor
        assert all(t["ratePpb"] <= rate_ppb(0.12) for t in e["terms"])
    menu = {"version": 1, "chainId": 8453, "generatedAt": "2026-12-11T15:00:00Z",
            "stocks": [{"symbol": "AAPLc", "address": "0xb200000000000000000000C2e324d24d7eEcd1fb",
                        "terms": [{"periods": 3, "downBps": 2500, "ratePpb": 9863014, "feeBps": 0}]}],
            "baskets": entries}
    validate(menu)
    menu["baskets"].append(dict(entries[0]))
    with pytest.raises(jsonschema.ValidationError):
        validate(menu)
    print({e["name"]: [(t["periods"], t["downBps"], round(t["ratePpb"] / 1e9 * 365 / 30 * 100, 1)) for t in e["terms"]] for e in entries})
