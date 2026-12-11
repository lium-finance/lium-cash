"""LIUM Own keeper and pricing job.

  python -m lium_keeper run                      keeper loop + daily pricing + daily report (Railway start command)
  python -m lium_keeper once                     one keeper pass (settle, sweep, remind), then exit
  python -m lium_keeper pricing [--publish] [--out menu.json]
  python -m lium_keeper prices [--publish] [--out prices.json]   chart series (lium-cash/prices.json)
  python -m lium_keeper report

DRY_RUN defaults to true: every transaction is simulated and logged, none is sent, no reminder goes out and the menu
is not published. Set DRY_RUN=false to act.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import logging
import sys
import time
from dataclasses import asdict, dataclass

from . import config as cfgmod
from .chain import BasketBook, Book
from .notify import Ops, Store, redact
from .pricing.baskets import BasketModel, build_baskets, load_baskets
from .pricing.baskets import summary as basket_summary
from .pricing.menu import build_menu, detail, nasdaq_vols, publish, summary, ticker, validate
from .pricing.model import Model
from .pricing.series import PriceSeries, load_published, publish_prices
from .tasks import Keeper
from .testnet import FeedPoster

log = logging.getLogger("lium_keeper")


def make_keepers(cfg: cfgmod.Config) -> list[Keeper]:
    """One keeper per book: PlanBook first, then BasketBook when this chain has one. They share the ops channel."""
    ops = Ops(cfg.alert_webhook, cfg.telegram_token, cfg.ops_chat_id)
    store = Store(cfg.upstash_url, cfg.upstash_token) if cfg.upstash_url and cfg.upstash_token else None
    books = [Book.connect(cfg.rpc_url, cfg.planbook, cfg.chain_id, cfg.private_key, cfg.dry_run)]
    if cfg.basketbook:
        books.append(BasketBook.connect(cfg.rpc_url, cfg.basketbook, cfg.chain_id, cfg.private_key, cfg.dry_run))
    return [Keeper(book=book, ops=ops, store=store, resend_key=cfg.resend_key, reminder_from=cfg.reminder_from,
                   telegram_token=cfg.telegram_token, app_url=cfg.app_url, min_sweep_usdc=cfg.min_sweep_usdc,
                   min_keeper_eth=cfg.min_keeper_eth) for book in books]


def keeper_pass(k: Keeper, poster: FeedPoster | None = None) -> list[str]:
    now = k.book.now()
    events: list[str] = []
    if poster:  # test networks: fresh prices first; a mainnet RPC failure must not stop settlement
        try:
            events = poster.run(now)
        except Exception as e:
            events = [f"posting test prices failed: {type(e).__name__}"]
    plans = k.plans()
    events += k.settle_due(plans, now)
    plans = k.plans()  # settlement changes statuses
    events += k.sweep(plans)
    events += k.remind(plans, now)
    k.health(now)
    return events


@dataclass
class PricingOutcome:
    priced: int
    total: int
    published: str | None  # the menu URL, when uploaded
    text: str


def run_pricing(cfg: cfgmod.Config, publish_it: bool, out: str | None, min_stocks: int = 1) -> PricingOutcome:
    """Prices every stock. Publishes only when asked and when at least `min_stocks` priced (a retry never replaces a
    fuller menu published earlier the same day). A run that prices nothing publishes nothing: the last menu stays
    valid until the quote service's 48-hour limit."""
    now = dt.datetime.now(dt.timezone.utc)
    if not cfg.stocks:
        return PricingOutcome(0, 0, None, f"no stocks listed for chain {cfg.chain_id} in stocks.json")
    run = build_menu(cfg.chain_id, cfg.stocks, nasdaq_vols(now.date(), cfg.funding_rate), Model(funding=cfg.funding_rate), now,
                     tickers=cfg.tickers)
    log.info("pricing detail: %s", json.dumps(detail(run)))
    priced = len(run.menu["stocks"]) if run.menu else 0
    text = summary(run)
    listed, correlation = load_baskets(cfg.chain_id)
    if run.menu and listed:
        # Baskets ride on the stock menu: same file, same run, same option prices.
        known = {(cfg.tickers.get(r.symbol) or ticker(r.symbol)): r.vols for r in run.results if r.vols}
        entries, results = build_baskets(
            listed, BasketModel(correlation["tickers"], correlation["matrix"], funding=cfg.funding_rate),
            nasdaq_vols(now.date(), cfg.funding_rate), known, lambda symbol: cfg.tickers.get(symbol) or ticker(symbol))
        log.info("basket pricing detail: %s", json.dumps([asdict(r) for r in results]))
        if entries:
            run.menu["baskets"] = entries
            validate(run.menu)
        text += "\n" + basket_summary(results)
    if run.menu and out:
        with open(out, "w") as f:
            json.dump(run.menu, f, indent=2)
    url = None
    if run.menu and publish_it and priced >= min_stocks:
        if not cfg.blob_token:
            raise cfgmod.ConfigError("BLOB_READ_WRITE_TOKEN is not set")
        url = publish(run.menu, cfg.chain_id, cfg.blob_token)
        log.info("pricing: published %s (%d of %d stocks)", url, priced, len(cfg.stocks))
    return PricingOutcome(priced, len(cfg.stocks), url, text)


@dataclass
class PricingSchedule:
    """When the loop prices: once a day from `hour_utc`. A run that leaves stocks out (or fails) is retried every
    `retry_seconds`, at most `max_attempts` times a day, so a blocked data source never stalls the keeper."""

    hour_utc: int
    retry_seconds: int = 3600
    max_attempts: int = 4
    day: dt.date | None = None
    attempts: int = 0
    done: bool = False
    last_attempt: float = 0.0
    best: int = 0  # stocks in the fullest menu published today

    def due(self, now: dt.datetime) -> bool:
        if now.date() != self.day:
            self.day, self.attempts, self.done, self.last_attempt, self.best = now.date(), 0, False, 0.0, 0
        if self.done or now.hour < self.hour_utc or self.attempts >= self.max_attempts:
            return False
        return now.timestamp() - self.last_attempt >= self.retry_seconds

    def record(self, now: dt.datetime, outcome: PricingOutcome | None, dry_run: bool) -> None:
        self.attempts += 1
        self.last_attempt = now.timestamp()
        if outcome is None:
            return
        if outcome.published:
            self.best = max(self.best, outcome.priced)
        complete = outcome.total > 0 and outcome.priced == outcome.total
        if complete and (outcome.published or dry_run):
            self.done = True


def loop(cfg: cfgmod.Config, max_passes: int | None = None, sleep=time.sleep, clock=lambda: dt.datetime.now(dt.timezone.utc),
         keeper: Keeper | None = None, pricer=run_pricing, ops: Ops | None = None,
         prices: PriceSeries | None = None, publish_series=publish_prices) -> None:
    """The service. Without PLANBOOK_ADDRESS it only prices (pricing-only mode, before PlanBook is deployed)."""
    keepers = [keeper] if keeper else make_keepers(cfg) if cfg.keeper_enabled else []
    k = keepers[0] if keepers else None
    poster = FeedPoster.connect(k.book, cfg.mainnet_rpc_url, cfg.test_feeds) if k and cfg.test_feeds and keeper is None else None
    ops = k.ops if k else (ops or Ops(cfg.alert_webhook, cfg.telegram_token, cfg.ops_chat_id))
    dry_run = k.book.dry_run if k else cfg.dry_run
    if not ops.configured:
        log.warning("no ops channel configured (ALERT_WEBHOOK_URL or TELEGRAM_BOT_TOKEN + OPS_TELEGRAM_CHAT_ID)")
    if k:
        log.info("keeper started: chain %s, %s, %s", cfg.chain_id, ", ".join(f"{x.book.name} {x.book.address}" for x in keepers), "DRY RUN" if dry_run else "LIVE")
    else:
        log.info("pricing-only mode (no PLANBOOK_ADDRESS): chain %s, menu %s", cfg.chain_id, "not published (dry run)" if dry_run else "published")
    schedule = PricingSchedule(cfg.pricing_hour_utc)
    if cfg.prices_enabled and prices is None:
        prices = PriceSeries(cfg.price_tickers)
        prices.seed(load_published(cfg.prices_url))
    reported_on: dt.date | None = None
    last_menu = "Menu: not published by this process yet."
    passes = 0
    while max_passes is None or passes < max_passes:
        passes += 1
        started = time.time()
        now = clock()
        for x in keepers:  # each book has its own pass, so a failure on one never stops the other
            try:
                for e in keeper_pass(x, poster if x is k else None):
                    log.info(e)
            except Exception as e:  # keep the loop alive; error text can hold RPC keys, so only the type goes out
                log.error("keeper pass failed (%s): %s: %s", x.book.name, type(e).__name__, redact(str(e)))
                ops.once(f"pass:{x.book.tag}{now.date()}:{type(e).__name__}", f"Keeper pass failed on {x.book.name}: {type(e).__name__}. See the service logs.")
        if cfg.pricing_enabled and schedule.due(now):
            outcome = None
            try:
                outcome = pricer(cfg, publish_it=not dry_run, out=None, min_stocks=max(1, schedule.best))
                if outcome.published:
                    last_menu = f"Menu: published {now:%d %b %H:%M} UTC, {outcome.priced} of {outcome.total} stocks."
                elif dry_run and outcome.priced:
                    last_menu = f"Menu: priced {now:%d %b %H:%M} UTC, {outcome.priced} of {outcome.total} stocks (dry run, not published)."
                if outcome.priced == 0:
                    ops.once(f"pricing-none:{now.date()}", f"Pricing failed: no stock could be priced. Retrying hourly; quotes stop once the last menu is 48 hours old.\n{outcome.text}")
                elif outcome.priced < outcome.total:
                    ops.once(f"pricing-partial:{now.date()}", f"Pricing left out {outcome.total - outcome.priced} of {outcome.total} stocks; retrying hourly.\n{outcome.text}")
            except Exception as e:
                log.error("pricing failed: %s: %s", type(e).__name__, redact(str(e)))
                ops.once(f"pricing-error:{now.date()}", f"Pricing failed: {type(e).__name__}. Retrying hourly.")
            schedule.record(now, outcome, dry_run)
        if prices is not None and prices.due(now):
            try:
                doc, errors = prices.build(now)
                if doc["stocks"] and not dry_run:
                    publish_series(doc, cfg.blob_token)
                if errors:
                    log.warning("prices: %s", ", ".join(errors))
                    if not doc["stocks"]:
                        ops.once(f"prices-none:{now.date()}", "Chart prices failed for every stock; the app shows charts as unavailable.")
            except Exception as e:  # charts are informational: log, alert once a day, keep going
                log.error("prices failed: %s: %s", type(e).__name__, redact(str(e)))
                ops.once(f"prices-error:{now.date()}", f"Chart prices failed: {type(e).__name__}.")
        if k and reported_on != now.date() and now.hour >= cfg.report_hour_utc:
            reports = []
            for x in keepers:  # one book's report failing must not hold back the other's
                try:
                    reports.append(x.report(x.plans(), x.book.now(), last_menu if x is k else ""))
                except Exception as e:
                    log.error("report failed (%s): %s: %s", x.book.name, type(e).__name__, redact(str(e)))
            if len(reports) == len(keepers):
                reported_on = now.date()
            if reports and (reported_on == now.date() or now.hour == 23):  # a book still failing: post the rest before the day ends
                ops.post("\n\n".join(reports))
                reported_on = now.date()
        if max_passes is None or passes < max_passes:
            sleep(max(5.0, cfg.loop_seconds - (time.time() - started)))


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stdout)
    ap = argparse.ArgumentParser(prog="lium_keeper")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("run")
    sub.add_parser("once")
    sub.add_parser("report")
    p = sub.add_parser("pricing")
    p.add_argument("--publish", action="store_true")
    p.add_argument("--out")
    q = sub.add_parser("prices")
    q.add_argument("--publish", action="store_true")
    q.add_argument("--out")
    args = ap.parse_args(argv)

    if args.cmd == "prices":
        cfg = cfgmod.load(need_chain=False)
        ps = PriceSeries(cfg.price_tickers)
        ps.seed(load_published(cfg.prices_url))
        doc, errors = ps.build(dt.datetime.now(dt.timezone.utc))
        if args.out:
            with open(args.out, "w") as f:
                json.dump(doc, f, indent=1)
        url = publish_prices(doc, cfg.blob_token) if args.publish and doc["stocks"] and cfg.blob_token else None
        print(f"{len(doc['stocks'])} of {len(cfg.price_tickers)} stocks" + (f"; failed: {', '.join(errors)}" if errors else "")
              + (f"; published {url}" if url else "; not published"))
        return 0 if doc["stocks"] else 1

    if args.cmd == "pricing":
        cfg = cfgmod.load(need_chain=False)
        o = run_pricing(cfg, args.publish, args.out)
        print(o.text)
        print(f"{o.priced} of {o.total} stocks priced" + (f"; published {o.published}" if o.published else "; not published"))
        return 0 if o.priced else 1
    cfg = cfgmod.load()
    if args.cmd == "run":
        loop(cfg)
        return 0
    if not cfg.keeper_enabled:
        print("PLANBOOK_ADDRESS is not set: nothing to do for this command")
        return 1
    keepers = make_keepers(cfg)
    if args.cmd == "once":
        poster = FeedPoster.connect(keepers[0].book, cfg.mainnet_rpc_url, cfg.test_feeds) if cfg.test_feeds else None
        for k in keepers:
            for e in keeper_pass(k, poster if k is keepers[0] else None):
                print(e)
        return 0
    print("\n\n".join(k.report(k.plans(), k.book.now()) for k in keepers))
    return 0


if __name__ == "__main__":
    sys.exit(main())
