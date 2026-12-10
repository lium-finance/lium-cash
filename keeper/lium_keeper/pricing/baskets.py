"""Pooled basket pricing for BasketBook, ported from own/research/2026-11-30-baskets/basket.py.

One plan buys every stock of a basket in equal parts and all of them secure one loan. The model is model.py's with
correlated stocks: the buyer walks away when what is owed is more than the whole basket is worth, and LIUM then takes
every unit and sells at 1 - exit cost. A one-stock basket is model.py's stock model.

Pricing rule (11 Dec 2026): quote = break-even + 1.5%, rounded up to 0.1%, for each plan length and each down
payment in DOWNS, so the rate falls as the buyer puts more down. Repriced with every menu run from that day's
option prices. A term whose quote is above the APR cap is left out; a basket with any stock whose option prices
cannot be read is left out whole (no stand-in volatility is ever used).
"""
from __future__ import annotations

import json
import logging
import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import numpy as np

from .chains import ChainError, FetchError, Vols
from .model import APR_CAP, EXIT_COST, PATHS, SEED, rate_ppb, sigmas

log = logging.getLogger(__name__)

BASKETS_PATH = Path(__file__).resolve().parents[2] / "baskets.json"
DOWNS = (0.25, 0.30, 0.40, 0.50)
TERMS = (3, 6)
MARGIN = 0.015
QUOTE_STEP = 0.001


class BasketModel:
    """Monte Carlo over correlated stocks, in PlanBook's convention: 30-day periods charging APR x 30/365."""

    def __init__(self, tickers: list[str], matrix: list[list[float]], funding: float = 0.043, paths: int = PATHS, seed: int = SEED):
        self.tickers = list(tickers)
        self.rho = np.array(matrix, float)
        if self.rho.shape != (len(tickers), len(tickers)) or not np.allclose(self.rho, self.rho.T) or not np.allclose(np.diag(self.rho), 1):
            raise ValueError("correlation must be a symmetric matrix with ones on the diagonal, one row per ticker")
        self.funding = funding
        self.paths = paths
        self.dt = 30 / 365
        self.z = np.random.default_rng(seed).standard_normal((paths, 6, len(tickers)))

    def shocks(self, names: list[str]) -> np.ndarray:
        """Standard normal shocks (paths, 6, k) with the tickers' correlation."""
        idx = [self.tickers.index(n) for n in names]  # ValueError for a ticker with no correlation row
        chol = np.linalg.cholesky(self.rho[np.ix_(idx, idx)])
        return self.z[:, :, : len(idx)] @ chol.T

    def run(self, sig: np.ndarray, x: np.ndarray, apr: float, n: int, down: float, exit_cost: float = EXIT_COST) -> tuple[float, float, float]:
        """PV of what LIUM receives per $1 lent, share of plans walked away from, expected loss per $1 lent.
        `sig` is (k, 6): each stock's volatility for each month. Stocks are equally weighted."""
        k = sig.shape[0]
        L = 1 - down
        i = apr * self.dt
        E = L * i / (1 - (1 + i) ** -n) if i > 0 else L / n
        R, dt = self.funding, self.dt
        log_s = np.zeros((self.paths, k))
        B = np.full(self.paths, L)
        alive = np.ones(self.paths, bool)
        pv = np.zeros(self.paths)
        walked = np.zeros(self.paths, bool)
        loss = np.zeros(self.paths)
        for t in range(1, n + 1):
            s = sig[:, t - 1]
            log_s += (R - s * s / 2) * dt + s * math.sqrt(dt) * x[:, t - 1, :]
            V = np.exp(log_s).mean(axis=1)
            df = math.exp(-R * t * dt)
            owed = B * (1 + i)
            w = alive & (owed > V)
            pv[w] += df * V[w] * (1 - exit_cost)
            loss[w] = owed[w] - V[w] * (1 - exit_cost)
            walked |= w
            alive &= ~w
            pay = np.minimum(E, owed)
            pv[alive] += df * pay[alive]
            B = np.where(alive, owed - pay, B)
        return pv.mean() / L, walked.mean(), loss.mean() / L

    def fair(self, sig: np.ndarray, x: np.ndarray, n: int, down: float, exit_cost: float = EXIT_COST) -> float | None:
        """Break-even APR (bisection), or None above 300%."""
        lo, hi = 0.0, 3.0
        if self.run(sig, x, hi, n, down, exit_cost)[0] < 1:
            return None
        for _ in range(22):
            m = (lo + hi) / 2
            if self.run(sig, x, m, n, down, exit_cost)[0] < 1:
                lo = m
            else:
                hi = m
        return (lo + hi) / 2


def quote(fair: float | None, margin: float = MARGIN) -> float | None:
    """Break-even + margin, rounded up to 0.1%."""
    return None if fair is None else math.ceil(round((fair + margin) / QUOTE_STEP, 6)) * QUOTE_STEP


@dataclass(frozen=True)
class BasketPick:
    periods: int
    down: float
    quote: float
    fair: float
    p_walk: float
    exp_loss_pct_loan: float


@dataclass
class BasketResult:
    id: int
    name: str
    picks: list[BasketPick] = field(default_factory=list)
    error: str | None = None


def load_baskets(chain_id: int, path: Path = BASKETS_PATH) -> tuple[list[dict], dict]:
    """The baskets listed for `chain_id` and the correlation data, from keeper/baskets.json."""
    data = json.loads(path.read_text())
    return data.get(str(chain_id)) or [], data["correlation"]


def build_baskets(
    baskets: list[dict],
    model: BasketModel,
    vols_for: Callable[[str], Vols],
    known: dict[str, Vols],
    ticker_of: Callable[[str], str],
    apr_cap: float = APR_CAP,
    fee_bps: int = 0,
) -> tuple[list[dict], list[BasketResult]]:
    """Menu entries for every basket that can be priced. `known` holds vols already read in this run, by ticker;
    missing ones are fetched with `vols_for` and added to it."""
    entries: list[dict] = []
    results: list[BasketResult] = []
    failed: dict[str, str] = {}
    for b in baskets:
        r = BasketResult(id=b["id"], name=b["name"])
        results.append(r)
        names = [ticker_of(s["symbol"]) for s in b["stocks"]]
        for t in names:
            if t in known or t in failed:
                continue
            try:
                known[t] = vols_for(t)
            except (FetchError, ChainError) as e:
                failed[t] = str(e)
        missing = [t for t in names if t not in known]
        if missing:
            r.error = "; ".join(f"{t}: {failed[t]}" for t in missing)
            log.warning("pricing: basket %s left out: %s", b["name"], r.error)
            continue
        try:
            x = model.shocks(names)
        except ValueError as e:
            r.error = f"no correlation data: {e}"
            log.warning("pricing: basket %s left out: %s", b["name"], r.error)
            continue
        sig = np.array([sigmas(known[t].iv_1m, known[t].iv_3m, known[t].iv_6m) for t in names])
        for n in TERMS:
            for d in DOWNS:
                f = model.fair(sig, x, n, d)
                q = quote(f)
                if q is None or q > apr_cap + 1e-9:
                    continue
                _, pw, el = model.run(sig, x, q, n, d)
                r.picks.append(BasketPick(periods=n, down=d, quote=round(q, 4), fair=f, p_walk=round(float(pw), 4), exp_loss_pct_loan=round(float(el) * 100, 2)))
        if not r.picks:
            r.error = "no term fits under the APR cap"
            continue
        entries.append({
            "id": b["id"],
            "name": b["name"],
            "stocks": [{"symbol": s["symbol"], "address": s["address"]} for s in b["stocks"]],
            "terms": [{"periods": p.periods, "downBps": round(p.down * 10_000), "ratePpb": rate_ppb(p.quote), "feeBps": fee_bps} for p in r.picks],
        })
    return entries, results


def summary(results: list[BasketResult]) -> str:
    lines = []
    for r in results:
        if r.error:
            lines.append(f"Basket {r.name}: left out ({r.error})")
            continue
        terms = ", ".join(f"Pay in {p.periods} at {round(p.down * 100)}% down {p.quote * 100:.1f}% (break-even {p.fair * 100:.1f}%)" for p in r.picks)
        lines.append(f"Basket {r.name}: {terms}")
    return "\n".join(lines)
