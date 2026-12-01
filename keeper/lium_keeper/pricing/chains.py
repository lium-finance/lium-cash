"""Implied volatilities from listed put options, as in the 25-27 Nov research
(own/research/2026-11-26-autocallables: iv.py, analyse_all.chain_iv, termstructure.iv_near).

- 1 month: the put nearest 72% of spot, on the expiry nearest 30 days. Mid of any two-sided quote: these puts
  are far out of the money and their spreads are wide (bid 0.07 / ask 0.50 for AAPL on 25 Nov), and the research
  priced them from the mid. That errs high, which means larger down payments.
- 3 and 6 months: the put nearest 75% of spot, on the expiry nearest 91 and 182 days (within 45 days), using only
  quotes whose spread is under 60% of the mid.
Inverted with Black-Scholes at the funding rate.

Guards (a stock that fails one is left out of the menu): the chosen strike must be within MAX_MONEYNESS_GAP of its
target, and the chain's "as of" date within MAX_CHAIN_AGE_DAYS, so an old chain never gets a fresh menu date.
"""
from __future__ import annotations

import datetime as dt
import math
import re
import time
from dataclasses import dataclass, field

import requests

NASDAQ_URL = "https://api.nasdaq.com/api/quote/{sym}/option-chain"
HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Accept": "application/json"}
MAX_MONEYNESS_GAP = 0.05
MAX_CHAIN_AGE_DAYS = 4  # a long weekend plus a holiday

Chain = dict[dt.date, list[tuple[float, float, float]]]  # expiry -> [(strike, put mid, spread / mid)]


class ChainError(Exception):
    """The option chain gave no usable volatility."""


class FetchError(ChainError):
    """The option chain could not be fetched at all (network, blocking, bad response)."""


@dataclass(frozen=True)
class Vols:
    spot: float
    iv_1m: float
    iv_3m: float
    iv_6m: float
    as_of: dt.date
    used: dict = field(default_factory=dict)  # per term: expiry, days, strike, moneyness, source


def _num(x) -> float | None:
    try:
        return float(str(x).replace(",", ""))
    except (TypeError, ValueError):
        return None


def _ncdf(x: float) -> float:
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def bs_put(S: float, K: float, T: float, s: float, r: float) -> float:
    d1 = (math.log(S / K) + (r + s * s / 2) * T) / (s * math.sqrt(T))
    d2 = d1 - s * math.sqrt(T)
    return K * math.exp(-r * T) * _ncdf(-d2) - S * _ncdf(-d1)


def implied(S: float, K: float, T: float, price: float, r: float) -> float | None:
    """Black-Scholes put implied volatility by bisection; None outside no-arbitrage bounds."""
    lo, hi = 0.01, 4.0
    if price <= max(0.0, K * math.exp(-r * T) - S) + 1e-9 or bs_put(S, K, T, lo, r) > price:
        return None
    if bs_put(S, K, T, hi, r) < price:
        return None
    for _ in range(70):
        m = (lo + hi) / 2
        if bs_put(S, K, T, m, r) > price:
            hi = m
        else:
            lo = m
    return (lo + hi) / 2


def chain_date(payload: dict) -> dt.date | None:
    """The date in Nasdaq's "LAST TRADE: $… (AS OF DEC 1, 2026)"."""
    m = re.search(r"AS OF ([A-Z]{3}) (\d{1,2}), (\d{4})", ((payload.get("data") or {}).get("lastTrade") or "").upper())
    if not m:
        return None
    try:
        return dt.datetime.strptime(f"{m.group(1).title()} {m.group(2)} {m.group(3)}", "%b %d %Y").date()
    except ValueError:
        return None


def parse_nasdaq(payload: dict) -> tuple[float, Chain]:
    """Spot and put chain from a Nasdaq option-chain response."""
    d = payload.get("data") or {}
    m = re.search(r"\$([\d.,]+)", d.get("lastTrade") or "")
    if not m:
        raise ChainError("no last trade")
    spot = float(m.group(1).replace(",", ""))
    chain: Chain = {}
    expiry = None
    for row in (d.get("table") or {}).get("rows") or []:
        if row.get("expirygroup"):
            try:
                expiry = dt.datetime.strptime(row["expirygroup"], "%B %d, %Y").date()
            except ValueError:
                expiry = None
            continue
        K, b, a = _num(row.get("strike")), _num(row.get("p_Bid")), _num(row.get("p_Ask"))
        if expiry and K and b and a and b > 0 and a >= b:
            mid = (a + b) / 2
            chain.setdefault(expiry, []).append((K, mid, (a - b) / mid))
    if spot <= 0 or not chain:
        raise ChainError("no usable puts")
    return spot, chain


def _iv_near(spot: float, chain: Chain, as_of: dt.date, days: int, moneyness: float, r: float, max_gap: int | None,
             max_spread: float | None) -> tuple[float, dict] | None:
    usable = {e: [q for q in qs if max_spread is None or q[2] < max_spread] for e, qs in chain.items()}
    usable = {e: qs for e, qs in usable.items() if qs and (e - as_of).days > 0}
    if not usable:
        return None
    expiry = min(usable, key=lambda e: abs((e - as_of).days - days))
    if max_gap is not None and abs((expiry - as_of).days - days) > max_gap:
        return None
    K, mid, spread = min(usable[expiry], key=lambda k: abs(k[0] / spot - moneyness))
    if abs(K / spot - moneyness) > MAX_MONEYNESS_GAP:
        return None
    iv = implied(spot, K, (expiry - as_of).days / 365, mid, r)
    if iv is None:
        return None
    return iv, {"expiry": expiry.isoformat(), "days": (expiry - as_of).days, "strike": K, "moneyness": round(K / spot, 3), "spread": round(spread, 2)}


def vols_from_chain(spot: float, chain: Chain, as_of: dt.date, r: float, chain_as_of: dt.date | None = None) -> Vols:
    if chain_as_of is not None and (as_of - chain_as_of).days > MAX_CHAIN_AGE_DAYS:
        raise ChainError(f"chain is from {chain_as_of}, too old")
    r3 = _iv_near(spot, chain, as_of, 91, 0.75, r, 45, 0.6)
    r6 = _iv_near(spot, chain, as_of, 182, 0.75, r, 45, 0.6)
    r1 = _iv_near(spot, chain, as_of, 30, 0.72, r, 20, None)
    used: dict = {}
    if r3:
        used["3m"] = {**r3[1], "source": "3m put"}
    if r6:
        used["6m"] = {**r6[1], "source": "6m put"}
    # The research used one term for the other when a term was missing; recorded in `used`.
    if not r3 and r6:
        r3, used["3m"] = r6, {**r6[1], "source": "6m put (no usable 3m)"}
    if not r6 and r3:
        r6, used["6m"] = r3, {**r3[1], "source": "3m put (no usable 6m)"}
    if r1:
        used["1m"] = {**r1[1], "source": "1m put"}
    elif r3:
        r1, used["1m"] = r3, {**r3[1], "source": "3m put (no usable 1m)"}
    if not (r1 and r3 and r6):
        raise ChainError("no usable put near 72-75% of spot for 1, 3 or 6 months")
    for v in (r1[0], r3[0], r6[0]):
        if not 0.05 <= v <= 3.0:
            raise ChainError(f"implied volatility out of range: {v:.3f}")
    return Vols(spot=spot, iv_1m=r1[0], iv_3m=r3[0], iv_6m=r6[0], as_of=as_of, used=used)


def fetch_nasdaq(symbol: str, as_of: dt.date, session: requests.Session | None = None, retries: int = 2) -> dict:
    """Delayed option chain for `symbol` (a plain ticker such as NVDA), expiries 1 day to 220 days out."""
    s = session or requests.Session()
    params = {
        "assetclass": "stocks",
        "limit": "2000",
        "fromdate": (as_of + dt.timedelta(days=1)).isoformat(),
        "todate": (as_of + dt.timedelta(days=220)).isoformat(),
        "money": "all",
    }
    last = "no attempt"
    for attempt in range(retries):
        try:
            res = s.get(NASDAQ_URL.format(sym=symbol.replace(".", "-")), params=params, headers=HEADERS, timeout=20)
            res.raise_for_status()
            return res.json()
        except requests.HTTPError as e:
            last = f"HTTP {e.response.status_code if e.response is not None else '?'}"
        except (requests.RequestException, ValueError) as e:
            last = type(e).__name__
        if attempt + 1 < retries:
            time.sleep(2)
    raise FetchError(f"{symbol}: fetch failed ({last})")
