"""Keeper settings, from the environment. Dry run is the default: nothing is sent until DRY_RUN=false."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

PACKAGE = Path(__file__).resolve().parent
DEFAULT_STOCKS = PACKAGE.parent / "stocks.json"
BASKETS = PACKAGE.parent / "baskets.json"


class ConfigError(Exception):
    pass


@dataclass(frozen=True)
class Config:
    chain_id: int
    rpc_url: str
    planbook: str
    basketbook: str  # BasketBook (version 2) for this chain, or empty: OWN_BASKET_BOOK_ADDRESS, else `books` in baskets.json
    private_key: str | None
    dry_run: bool
    loop_seconds: int
    pricing_hour_utc: int
    report_hour_utc: int
    funding_rate: float
    pricing_enabled: bool
    prices_enabled: bool  # publish lium-cash/prices.json (chart series); one service per Blob store
    prices_url: str | None  # the published prices.json, read at startup so a restart keeps the last session
    blob_token: str | None
    stocks: dict[str, str]  # symbol -> token address
    tickers: dict[str, str]  # symbol -> exchange ticker, when it is not the symbol minus "c" (test tokens)
    test_feeds: list[tuple[str, str, str]]  # (symbol, test feed, mainnet Chainlink feed) the keeper posts (testnets)
    mainnet_rpc_url: str
    min_sweep_usdc: float
    min_keeper_eth: float
    alert_webhook: str | None
    telegram_token: str | None
    ops_chat_id: str | None
    upstash_url: str | None
    upstash_token: str | None
    resend_key: str | None
    reminder_from: str | None
    app_url: str

    @property
    def mainnet(self) -> bool:
        return self.chain_id == 8453

    @property
    def price_tickers(self) -> list[str]:
        """Exchange tickers for the chart series: the ticker given in stocks.json, else the symbol minus "c"."""
        out = []
        for symbol in self.stocks:
            t = self.tickers.get(symbol) or (symbol[:-1] if symbol.endswith("c") else symbol)
            if t not in out:
                out.append(t)
        return out

    @property
    def keeper_enabled(self) -> bool:
        """False until PlanBook is deployed: the service then only prices and publishes the menu."""
        return bool(self.planbook)


def _flag(env, key: str, default: bool) -> bool:
    v = (env.get(key) or "").strip().lower()
    if not v:
        return default
    if v in ("1", "true", "yes"):
        return True
    if v in ("0", "false", "no"):
        return False
    raise ConfigError(f"{key} must be true or false")


def _int(env, key: str, default: int, lo: int, hi: int) -> int:
    v = (env.get(key) or "").strip()
    if not v:
        return default
    if not v.isdigit() or not lo <= int(v) <= hi:
        raise ConfigError(f"{key} must be a whole number from {lo} to {hi}")
    return int(v)


def _float(env, key: str, default: float, lo: float, hi: float) -> float:
    v = (env.get(key) or "").strip()
    if not v:
        return default
    try:
        f = float(v)
    except ValueError as e:
        raise ConfigError(f"{key} must be a number") from e
    if not lo <= f <= hi:
        raise ConfigError(f"{key} must be from {lo} to {hi}")
    return f


def load(env=None, need_chain: bool = True) -> Config:
    env = os.environ if env is None else env
    chain_id = _int(env, "KEEPER_CHAIN_ID", 0, 0, 10**9)
    if chain_id not in (8453, 84532, 31337):
        raise ConfigError("KEEPER_CHAIN_ID must be 8453 (Base), 84532 (Base Sepolia) or 31337 (local)")
    rpc = (env.get("KEEPER_RPC_URL") or "").strip()
    planbook = (env.get("PLANBOOK_ADDRESS") or "").strip()
    # Without PLANBOOK_ADDRESS the service runs pricing only (before PlanBook is deployed).
    keeper_on = need_chain and bool(planbook)
    if keeper_on and not rpc:
        raise ConfigError("KEEPER_RPC_URL must be set with PLANBOOK_ADDRESS")
    dry_run = _flag(env, "DRY_RUN", True)
    key = (env.get("KEEPER_PRIVATE_KEY") or "").strip() or None
    if keeper_on and not dry_run and not key:
        raise ConfigError("KEEPER_PRIVATE_KEY must be set when DRY_RUN=false")

    pricing_enabled = _flag(env, "PRICING_ENABLED", True)
    blob_token = (env.get("BLOB_READ_WRITE_TOKEN") or "").strip() or None
    if need_chain and not planbook and not pricing_enabled:
        raise ConfigError("nothing to do: set PLANBOOK_ADDRESS, or leave PRICING_ENABLED on")
    if need_chain and pricing_enabled and not dry_run and not blob_token:
        raise ConfigError("BLOB_READ_WRITE_TOKEN must be set to publish the menu (or set PRICING_ENABLED=false)")
    prices_enabled = _flag(env, "PRICES_ENABLED", False)
    if need_chain and prices_enabled and not dry_run and not blob_token:
        raise ConfigError("BLOB_READ_WRITE_TOKEN must be set to publish prices.json (or set PRICES_ENABLED=false)")

    stocks_path = Path((env.get("STOCKS_FILE") or "").strip() or DEFAULT_STOCKS)
    all_stocks = json.loads(stocks_path.read_text())
    stocks: dict[str, str] = {}
    tickers: dict[str, str] = {}
    test_feeds: list[tuple[str, str, str]] = []
    for symbol, entry in (all_stocks.get(str(chain_id)) or {}).items():
        if isinstance(entry, str):
            stocks[symbol] = entry
            continue
        stocks[symbol] = entry["address"]
        if entry.get("ticker"):
            tickers[symbol] = entry["ticker"]
        if entry.get("testFeed") and entry.get("mainnetFeed"):
            if chain_id == 8453:
                raise ConfigError("test feeds are for test networks only")
            test_feeds.append((symbol, entry["testFeed"], entry["mainnetFeed"]))

    return Config(
        chain_id=chain_id,
        rpc_url=rpc,
        planbook=planbook,
        # The version-2 BasketBook: OWN_BASKET_BOOK_ADDRESS (the quote service's name for it), else `books` in
        # baskets.json. Used only with PLANBOOK_ADDRESS. OWN_BASKET_BOOK_ADDRESS=off switches the basket jobs off
        # without a new upload. The old BASKETBOOK_ADDRESS is never read: it may still name the version-1 book, and
        # the version-2 ABI must never be pointed at that.
        basketbook="" if (env.get("OWN_BASKET_BOOK_ADDRESS") or "").strip().lower() == "off"
        else (env.get("OWN_BASKET_BOOK_ADDRESS") or "").strip() or (json.loads(BASKETS.read_text()).get("books") or {}).get(str(chain_id), ""),
        private_key=key,
        dry_run=dry_run,
        loop_seconds=_int(env, "LOOP_SECONDS", 300, 30, 3600),
        pricing_hour_utc=_int(env, "PRICING_HOUR_UTC", 15, 0, 23),
        report_hour_utc=_int(env, "REPORT_HOUR_UTC", 22, 0, 23),
        funding_rate=_float(env, "PRICING_FUNDING_RATE", 0.043, 0.0, 0.2),
        pricing_enabled=pricing_enabled,
        prices_enabled=prices_enabled,
        prices_url=(env.get("PRICES_URL") or "").strip() or None,
        blob_token=blob_token,
        stocks=stocks,
        tickers=tickers,
        test_feeds=test_feeds,
        mainnet_rpc_url=(env.get("MAINNET_RPC_URL") or "").strip() or "https://mainnet.base.org",
        min_sweep_usdc=_float(env, "MIN_SWEEP_USDC", 10.0, 0.0, 1e9),
        min_keeper_eth=_float(env, "MIN_KEEPER_ETH", 0.002, 0.0, 100.0),
        alert_webhook=(env.get("ALERT_WEBHOOK_URL") or "").strip() or None,
        telegram_token=(env.get("TELEGRAM_BOT_TOKEN") or "").strip() or None,
        ops_chat_id=(env.get("OPS_TELEGRAM_CHAT_ID") or "").strip() or None,
        # Upstash's own names, or the Vercel integration's KV_REST_API_* names (same store as the app).
        upstash_url=(env.get("UPSTASH_REDIS_REST_URL") or env.get("KV_REST_API_URL") or "").strip() or None,
        upstash_token=(env.get("UPSTASH_REDIS_REST_TOKEN") or env.get("KV_REST_API_TOKEN") or "").strip() or None,
        resend_key=(env.get("RESEND_API_KEY") or "").strip() or None,
        reminder_from=(env.get("REMINDER_FROM_EMAIL") or "").strip() or None,
        # The site buyers use on this network, so a reminder never links a test plan to the mainnet site.
        app_url=((env.get("APP_URL") or "").strip() or ("https://own.lium.finance" if chain_id == 8453 else "https://lium-strike.vercel.app")).rstrip("/"),
    )
