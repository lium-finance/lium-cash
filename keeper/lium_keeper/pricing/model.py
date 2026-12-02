"""The lium.cash menu model, ported from own/research/2026-11-27-lium-funded-bnpl/menu.py and pick.py.

For each stock and plan length: simulate the stock with month one at the ~30-day put volatility and later months at
the forward volatilities from the 3- and 6-month puts. At each due date the buyer walks away when what is owed is
more than the stock is worth; LIUM then takes all the units and sells them at 1 - exit cost. The break-even APR is
the rate at which what LIUM receives is worth what it put in, funded at `funding`. The quote is break-even + margin,
rounded up to 0.5%. The menu down payment is the smallest of DOWNS (at least MIN_DOWN) whose quote fits the APR cap.

Two period conventions:
- "contract" (production): PlanBook's. Each 30-day period charges APR x 30/365, as `ratePpb` does (12% APR =
  9,863,014 ppb). Time steps are 30/365 of a year.
- "monthly" (research): APR / 12 a month, one-twelfth-year steps. Kept so tests can reproduce the 27 Nov menu exactly.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np

DOWNS = (0.20, 0.25, 0.30, 0.35, 0.40, 0.50)
MIN_DOWN = 0.25
APR_CAP = 0.12
MARGIN = 0.03
EXIT_COST = 0.05
PATHS = 80_000
SEED = 11
RATE_SCALE = 1_000_000_000


def rate_ppb(apr: float) -> int:
    """Per-period rate PlanBook stores for an APR: APR x 30/365 in parts per billion (12% -> 9,863,014)."""
    return round(apr * 30 / 365 * RATE_SCALE)


def sigmas(iv_1m: float, iv_3m: float, iv_6m: float) -> list[float]:
    """Month one at the 1-month vol; months 2-3 at the 1m-to-3m forward vol; months 4-6 at the 3m-to-6m forward."""
    f3 = math.sqrt(max((iv_3m * iv_3m * 3 - iv_1m * iv_1m) / 2, 0.01))
    f6 = math.sqrt(max((iv_6m * iv_6m * 6 - iv_3m * iv_3m * 3) / 3, 0.01))
    return [iv_1m, f3, f3, f6, f6, f6]


@dataclass
class Model:
    funding: float = 0.043
    convention: str = "contract"  # or "monthly"
    paths: int = PATHS
    seed: int = SEED

    def __post_init__(self) -> None:
        if self.convention not in ("contract", "monthly"):
            raise ValueError("convention must be 'contract' or 'monthly'")
        self.z = np.random.default_rng(self.seed).standard_normal((self.paths, 6))
        self.dt = 30 / 365 if self.convention == "contract" else 1 / 12

    def period_rate(self, apr: float) -> float:
        return apr * self.dt

    def run(self, sig: list[float], apr: float, n: int, down: float, exit_cost: float) -> tuple[float, float, float]:
        """PV of what LIUM receives per $1 lent, share of plans walked away from, expected loss per $1 lent."""
        L = 1 - down
        i = self.period_rate(apr)
        E = L * i / (1 - (1 + i) ** -n) if i > 0 else L / n
        R, dt, NP = self.funding, self.dt, self.paths
        S = np.ones(NP)
        B = np.full(NP, L)
        alive = np.ones(NP, bool)
        pv = np.zeros(NP)
        walked = np.zeros(NP, bool)
        loss = np.zeros(NP)
        for t in range(1, n + 1):
            s = sig[t - 1]
            S = S * np.exp((R - s * s / 2) * dt + s * math.sqrt(dt) * self.z[:, t - 1])
            df = math.exp(-R * t * dt)
            owed = B * (1 + i)
            w = alive & (owed > S)
            pv[w] += df * S[w] * (1 - exit_cost)
            loss[w] = owed[w] - S[w] * (1 - exit_cost)
            walked |= w
            alive &= ~w
            pay = np.minimum(E, owed)
            pv[alive] += df * pay[alive]
            B = np.where(alive, owed - pay, B)
        return pv.mean() / L, walked.mean(), loss.mean() / L

    def fair(self, sig: list[float], n: int, down: float, exit_cost: float) -> float | None:
        """Break-even APR (bisection), or None above 300%."""
        lo, hi = 0.0, 3.0
        if self.run(sig, hi, n, down, exit_cost)[0] < 1:
            return None
        for _ in range(22):
            m = (lo + hi) / 2
            if self.run(sig, m, n, down, exit_cost)[0] < 1:
                lo = m
            else:
                hi = m
        return (lo + hi) / 2


def quote(fair_with_exit: float | None, margin: float = MARGIN) -> float | None:
    return None if fair_with_exit is None else math.ceil((fair_with_exit + margin) * 200) / 200


@dataclass(frozen=True)
class Pick:
    periods: int
    down: float
    quote: float
    fair: float
    p_walk: float
    exp_loss_pct_loan: float


def pick(model: Model, iv_1m: float, iv_3m: float, iv_6m: float, n: int, apr_cap: float = APR_CAP,
         downs: tuple[float, ...] = DOWNS, min_down: float = MIN_DOWN, exit_cost: float = EXIT_COST) -> Pick | None:
    """Smallest allowed down payment whose quote fits under the APR cap, or None if none does."""
    sig = sigmas(iv_1m, iv_3m, iv_6m)
    for d in downs:
        if d < min_down:
            continue
        f5 = model.fair(sig, n, d, exit_cost)
        q = quote(f5)
        if q is not None and q <= apr_cap + 1e-9:
            _, pw, el = model.run(sig, q, n, d, exit_cost)
            return Pick(periods=n, down=d, quote=q, fair=f5, p_walk=round(pw, 4), exp_loss_pct_loan=round(el * 100, 2))
    return None
