"""Builds, checks and publishes menu.json (docs/lium-cash/menu.schema.json) for the quote service."""
from __future__ import annotations

import datetime as dt
import json
import logging
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable

import jsonschema

from .chains import ChainError, FetchError, Vols, chain_date, fetch_nasdaq, parse_nasdaq, vols_from_chain
from .model import APR_CAP, Model, Pick, pick, rate_ppb

log = logging.getLogger(__name__)

# A copy of docs/lium-cash/menu.schema.json, so the keeper deploys on its own (tests check the two are identical).
SCHEMA_PATH = Path(__file__).with_name("menu.schema.json")
TERMS = (3, 6)
# Stop a run after this many fetches fail in a row: the source is down or blocking us, and the keeper loop must not
# spend minutes waiting on it.
MAX_FETCH_FAILURES_IN_A_ROW = 3


@dataclass
class StockResult:
    symbol: str
    address: str
    vols: Vols | None = None
    picks: list[Pick] = field(default_factory=list)
    error: str | None = None


@dataclass
class MenuRun:
    menu: dict | None
    results: list[StockResult]

    @property
    def failed(self) -> list[StockResult]:
        return [r for r in self.results if r.error]


def ticker(symbol: str) -> str:
    """Coinbase token symbol -> exchange ticker (NVDAc -> NVDA)."""
    return symbol[:-1] if symbol.endswith("c") else symbol


def build_menu(
    chain_id: int,
    stocks: dict[str, str],
    vols_for: Callable[[str], Vols],
    model: Model,
    now: dt.datetime,
    apr: float = APR_CAP,
    fee_bps: int = 0,
    tickers: dict[str, str] | None = None,
) -> MenuRun:
    """Prices every stock. A stock whose vols cannot be read, or with no plan length under the cap, is left out.
    After MAX_FETCH_FAILURES_IN_A_ROW fetch failures the rest are not tried."""
    results: list[StockResult] = []
    entries = []
    fetch_failures = 0
    for symbol, address in stocks.items():
        r = StockResult(symbol=symbol, address=address)
        results.append(r)
        if fetch_failures >= MAX_FETCH_FAILURES_IN_A_ROW:
            r.error = "not tried: the option data source is failing"
            continue
        try:
            r.vols = vols_for((tickers or {}).get(symbol) or ticker(symbol))
            fetch_failures = 0
        except FetchError as e:
            fetch_failures += 1
            r.error = str(e)
            log.warning("pricing: %s left out: %s", symbol, e)
            continue
        except ChainError as e:
            fetch_failures = 0
            r.error = str(e)
            log.warning("pricing: %s left out: %s", symbol, e)
            continue
        for n in TERMS:
            p = pick(model, r.vols.iv_1m, r.vols.iv_3m, r.vols.iv_6m, n, apr_cap=apr)
            if p:
                r.picks.append(p)
        if not r.picks:
            r.error = "no plan length fits under the APR cap"
            continue
        entries.append({
            "symbol": symbol,
            "address": address,
            "terms": [{"periods": p.periods, "downBps": round(p.down * 10_000), "ratePpb": rate_ppb(apr), "feeBps": fee_bps} for p in r.picks],
        })
    if not entries:
        return MenuRun(menu=None, results=results)
    menu = {
        "version": 1,
        "chainId": chain_id,
        "generatedAt": now.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "stocks": entries,
    }
    validate(menu)
    return MenuRun(menu=menu, results=results)


def validate(menu: dict) -> None:
    """Raises jsonschema.ValidationError unless `menu` matches docs/lium-cash/menu.schema.json."""
    jsonschema.validate(menu, json.loads(SCHEMA_PATH.read_text()))
    addresses = [s["address"].lower() for s in menu["stocks"]]
    if len(addresses) != len(set(addresses)):
        raise jsonschema.ValidationError("a stock is listed twice")
    for s in menu["stocks"]:
        periods = [t["periods"] for t in s["terms"]]
        if len(periods) != len(set(periods)):
            raise jsonschema.ValidationError(f"{s['symbol']} lists a plan length twice")
    ids = [b["id"] for b in menu.get("baskets", [])]
    if len(ids) != len(set(ids)):
        raise jsonschema.ValidationError("a basket is listed twice")
    for b in menu.get("baskets", []):
        pairs = [(t["periods"], t["downBps"]) for t in b["terms"]]
        if len(pairs) != len(set(pairs)):
            raise jsonschema.ValidationError(f"basket {b['name']} lists a plan length and down payment twice")


def nasdaq_vols(as_of: dt.date, funding: float) -> Callable[[str], Vols]:
    def get(t: str) -> Vols:
        payload = fetch_nasdaq(t, as_of)
        spot, chain = parse_nasdaq(payload)
        return vols_from_chain(spot, chain, as_of, funding, chain_as_of=chain_date(payload))
    return get


def publish(menu: dict, chain_id: int, token: str) -> str:
    """Uploads menu.json to Vercel Blob (public, overwritten in place, cached 60 s). Returns its URL (MENU_URL)."""
    from vercel.blob import sync as blob  # imported here so tests and dry runs need no Blob credentials

    import os

    os.environ.setdefault("BLOB_READ_WRITE_TOKEN", token)
    body = json.dumps(menu, separators=(",", ":")).encode()
    res = blob.put_blob(
        f"lium-cash/menu-{chain_id}.json",
        body,
        access="public",
        content_type="application/json",
        allow_overwrite=True,
        cache_control_max_age=60,
    )
    return res.url


def summary(run: MenuRun) -> str:
    lines = []
    for r in run.results:
        if r.error:
            lines.append(f"{r.symbol}: left out ({r.error})")
            continue
        v = r.vols
        terms = ", ".join(f"Pay in {p.periods} at {round(p.down * 100)}% down (break-even {p.fair * 100:.1f}%)" for p in r.picks)
        lines.append(f"{r.symbol}: vols {v.iv_1m:.2f}/{v.iv_3m:.2f}/{v.iv_6m:.2f}; {terms}")
    return "\n".join(lines)


def detail(run: MenuRun) -> list[dict]:
    """Machine-readable details for logs: vols and picks per stock."""
    out = []
    for r in run.results:
        out.append({
            "symbol": r.symbol,
            "error": r.error,
            "vols": None if r.vols is None else {**asdict(r.vols), "as_of": r.vols.as_of.isoformat()},  # includes the strikes used
            "picks": [asdict(p) for p in r.picks],
        })
    return out
