"""The keeper's jobs, for one book (PlanBook or BasketBook): settle plans past grace (BasketBook: stop them under the
keep rule), sweep claimable balances to their owners (R10, design D8), send opt-in payment reminders (design D10), and
the daily book report. Every on-chain step is simulated before it is sent."""
from __future__ import annotations

import datetime as dt
import logging
from dataclasses import dataclass, field

from .chain import ACTIVE, REPAID, SETTLED, Book, Plan
from .notify import Ops, Store, email, telegram

log = logging.getLogger(__name__)

RATE_SCALE = 1_000_000_000
DAY = 86_400


def span(seconds: int) -> str:
    """3 days / 1 day / 10 minutes / 2 hours: the grace in words (test plans have minutes, not days)."""
    for unit, size in (("day", DAY), ("hour", 3600), ("minute", 60)):
        if seconds >= size and seconds % size == 0:
            n = seconds // size
            return f"{n} {unit}{'' if n == 1 else 's'}"
    n = max(1, -(-seconds // 60))
    return f"{n} minute{'' if n == 1 else 's'}"


def next_payment(p: Plan) -> int:
    """What PlanBook.pay will take next, mirroring PlanBook._pay. A BasketBook plan has no interest (rate 0), so this
    is its instalment, or what is left when that is less or it is the last payment (BasketBook._nextAmount)."""
    interest = p.balance * p.rate_ppb // RATE_SCALE
    if p.paid + 1 >= p.periods:
        return p.balance + interest
    part = p.instalment - interest
    return p.balance + interest if part >= p.balance else p.instalment


def dollars(units: int, decimals: int) -> str:
    """To the nearest cent, half up, as the docs show amounts ($112.070912 -> $112.07)."""
    scale = 10**decimals
    cents = (units * 100 + scale // 2) // scale
    return f"${cents // 100:,}.{cents % 100:02d}"


@dataclass
class Keeper:
    book: Book
    ops: Ops
    store: Store | None = None
    resend_key: str | None = None
    reminder_from: str | None = None
    telegram_token: str | None = None
    app_url: str = "https://own.lium.finance"
    min_sweep_usdc: float = 10.0
    min_keeper_eth: float = 0.002
    done: set[int] = field(default_factory=set)  # plans closed and fully swept: never read again

    # ------------------------------------------------------------------ plans

    def plans(self) -> list[Plan]:
        n = self.book.plan_count()
        return [self.book.get_plan(i) for i in range(1, n + 1) if i not in self.done]

    # ------------------------------------------------------------------ settle

    def settle_due(self, plans: list[Plan], now: int) -> list[str]:
        if self.book.keep_rule:
            return self.stop_due(plans, now)
        events: list[str] = []
        closed = None
        tag, noun = self.book.tag, self.book.noun
        for p in plans:
            if p.status != ACTIVE:
                continue
            at = self.book.default_at(p.id)
            if now <= at:
                continue
            if closed is None:
                closed = self.book.market_closed(now)
            if closed:
                continue  # prices are frozen; settle would revert. Try again when the market opens.
            if self.book.paused_for(p):
                self.ops.once(f"ca:{tag}{p.id}", f"{noun} {p.id} is past grace, but {self.book.label(p)} is paused for a corporate action. Settlement waits.")
                continue
            r = self.book.send("settle", p.id)
            if r.ok:
                events.append(f"settled {noun.lower()} {p.id}" + (f" ({r.tx})" if r.tx else f" [{r.error}]"))
                continue
            if now > at + self.book.fallback_delay and self.book.feed_dead(p.id):
                # Never sent from here: settleWithoutPrice gives every unit to the funder, so a person decides.
                self.ops.once(f"deadfeed:{tag}{p.id}", f"{noun} {p.id} is past grace and could not be settled ({r.error}), and its price feed looks dead. settleWithoutPrice is open and would give every unit to the funder. The keeper does not send it: check the feed and decide.")
                continue
            self.ops.once(f"stuck:{tag}{p.id}:{r.error}", f"{noun} {p.id} is past grace but could not be settled: {r.error}")
        return events

    def stop_due(self, plans: list[Plan], now: int) -> list[str]:
        """BasketBook: stops each plan whose instalment is still unpaid after its grace period (the keep rule). `stop`
        reads no price, so nothing is waited for: not the market, not a corporate-action pause, not a feed."""
        events: list[str] = []
        tag, noun = self.book.tag, self.book.noun
        for p in plans:
            if p.status != ACTIVE:
                continue
            at = self.book.default_at(p.id)
            if at == 0 or now <= at:  # 0: the plan was paid off or stopped after it was read
                continue
            r = self.book.send("stop", p.id)
            if r.ok:
                events.append(f"stopped {noun.lower()} {p.id} under the keep rule" + (f" ({r.tx})" if r.tx else f" [{r.error}]"))
                continue
            self.ops.once(f"stuck:{tag}{p.id}:{r.error}", f"{noun} {p.id} is past grace but could not be stopped: {r.error}")
        return events

    # ------------------------------------------------------------------ sweeps

    def sweep(self, plans: list[Plan]) -> list[str]:
        """Pushes claimable balances to their own accounts (claimFor never sends anywhere else):
        - the funder's USDC (instalments, payoffs, fees; on BasketBook instalments and coupons) once it reaches
          MIN_SWEEP_USDC, and any stock it took;
        - BasketBook: the treasury's USDC (fees, and coupons that came back), from the same amount;
        - each buyer's stock from repaid or settled plans. On BasketBook also from open plans: the units a payment
          pays for are the buyer's at once."""
        events: list[str] = []
        book = self.book
        usdc = book.usdc
        min_usdc = int(self.min_sweep_usdc * 10**book.usdc_decimals)
        funders = {book.funder()} | {p.funder for p in plans}
        stocks = {t for p in plans for t in p.tokens}
        for f in sorted(funders):
            for token in [usdc, *sorted(stocks)]:
                amt = book.claimable(f, token)
                if amt == 0 or (token == usdc and amt < min_usdc):
                    continue
                events += self._claim_for(f, token, amt, f"funder:{f}:{token}")
        if book.keep_rule:
            # An account that is both funder and treasury was swept just above.
            for t in sorted(({book.treasury()} | {p.treasury for p in plans}) - funders):
                amt = book.claimable(t, usdc)
                if amt == 0 or amt < min_usdc:
                    continue
                events += self._claim_for(t, usdc, amt, f"treasury:{t}:{usdc}")
        seen: set[tuple[str, str]] = set()
        for p in plans:
            closed = p.status in (REPAID, SETTLED)  # SETTLED is also BasketBook's STOPPED
            if not closed and not book.keep_rule:
                continue
            for stock in p.tokens:
                key = (p.owner, stock)
                if key not in seen:
                    seen.add(key)
                    amt = book.claimable(p.owner, stock)
                    if amt:
                        events += self._claim_for(p.owner, stock, amt, f"buyer:{p.owner}:{stock}")
            if closed and all(book.claimable(p.owner, s) == 0 and book.claimable(p.funder, s) == 0 for s in p.tokens):
                self.done.add(p.id)
        return events

    def _claim_for(self, account: str, token: str, amount: int, key: str) -> list[str]:
        r = self.book.send("claimFor", account, token)
        if r.ok:
            return [f"claimFor {self.book.symbol(token)} {amount} -> {account}" + (f" ({r.tx})" if r.tx else f" [{r.error}]")]
        self.ops.once(f"claim:{self.book.tag}{key}:{r.error}", f"claimFor {self.book.symbol(token)} to {account} failed: {r.error}")
        return []

    # ------------------------------------------------------------------ reminders

    def remind(self, plans: list[Plan], now: int) -> list[str]:
        """Opt-in reminders 3 days and 1 day before each due date, each sent once per payment. A reminder counts as
        sent only once a channel delivered it, so a failed send is retried next loop. Dry runs send nothing."""
        if not self.store:
            return []
        events: list[str] = []
        for p in plans:
            if p.status != ACTIVE:
                continue
            due = self.book.next_due(p.id)
            left = due - now
            if left <= 0:
                continue
            window = "1d" if left <= DAY else "3d" if left <= 3 * DAY else None
            if not window:
                continue
            sub = self.store.subscription(p.owner)
            if not sub:
                continue
            # The network is in the key: the mainnet and test sites share one store, and plan numbers start at 1 on both.
            key = f"reminded:{self.book.chain_id}:{self.book.tag}{p.id}:{p.paid}:{window}"
            if self.store.sent(key):
                continue
            text = self.reminder_text(p, due)
            if self.book.dry_run:
                events.append(f"reminder {window} {self.book.noun.lower()} {p.id}: dry run, not sent")
                continue
            sent = []
            if sub.get("telegram") and self.telegram_token and telegram(self.telegram_token, str(sub["telegram"]), text):
                sent.append("telegram")
            if sub.get("email") and self.resend_key and self.reminder_from and email(self.resend_key, self.reminder_from, sub["email"], "Your LIUM Own payment is coming up", text):
                sent.append("email")
            if sent:
                self.store.mark(key, 10 * DAY)
            events.append(f"reminder {window} {self.book.noun.lower()} {p.id}: {', '.join(sent) or 'not delivered, will retry'}")
        return events

    def reminder_text(self, p: Plan, due: int) -> str:
        amount = dollars(next_payment(p), self.book.usdc_decimals)
        day = dt.datetime.fromtimestamp(due, dt.timezone.utc).strftime("%a %-d %b %Y")
        name = self.book.label(p)
        if self.book.keep_rule:
            late = "the plan stops: you keep the part of each stock you have paid for, give up the rest, and owe nothing more."
        else:
            late = "the plan can be ended and the stock split at that day's price."
        return (
            f"Your {name} plan: payment {p.paid + 1} of {p.periods}, {amount}, is due {day}.\n"
            f"Pay at {self.app_url}{self.book.path(p)}\n"
            f"If it is still unpaid {span(p.grace)} after the due date, {late}"
        )

    # ------------------------------------------------------------------ report and health

    def report(self, plans: list[Plan], now: int, menu_note: str = "") -> str:
        book = self.book
        lines = [f"LIUM Own daily report{', basket plans' if book.tag else ''}, {dt.datetime.fromtimestamp(now, dt.timezone.utc):%a %d %b %Y %H:%M} UTC"]
        dec = book.usdc_decimals
        by_stock: dict = {}
        for p in plans:
            by_stock.setdefault(book.group(p), []).append(p)
        for stock, ps in sorted(by_stock.items(), key=lambda kv: book.group_name(kv[0])):
            active = [p for p in ps if p.status == ACTIVE]
            in_grace = [p for p in active if book.next_due(p.id) < now <= book.default_at(p.id)]
            past = [p for p in active if now > book.default_at(p.id)]
            lines.append(
                f"{book.group_name(stock)}: {len(active)} active, open {dollars(book.open_principal(stock), dec)} of {dollars(book.max_open(stock), dec)}, "
                f"{len(in_grace)} in grace, {len(past)} past grace"
            )
        f = book.funder()
        lines.append(
            f"Funder: claimable {dollars(book.claimable(f, book.usdc), dec)}, wallet {dollars(book.balance_of(book.usdc, f), dec)}, "
            f"allowance to {book.name} {dollars(book.allowance(book.usdc, f, book.address), dec)}"
        )
        if book.keep_rule:  # the treasury puts up every new plan's coupons: its wallet and allowance gate new plans too
            t = book.treasury()
            lines.append(
                f"Treasury: claimable {dollars(book.claimable(t, book.usdc), dec)}, wallet {dollars(book.balance_of(book.usdc, t), dec)}, "
                f"allowance to {book.name} {dollars(book.allowance(book.usdc, t, book.address), dec)}"
            )
        if book.account:
            lines.append(f"Keeper gas: {book.eth_balance(book.account.address) / 1e18:.4f} ETH")
        if book.paused():
            lines.append(f"{book.name} is PAUSED: new plans are stopped.")
        if menu_note:
            lines.append(menu_note)
        return "\n".join(lines)

    def health(self, now: int) -> None:
        """Low keeper gas: alerted at most once a day."""
        book = self.book
        if book.account:
            eth = book.eth_balance(book.account.address) / 1e18
            if eth < self.min_keeper_eth:
                self.ops.once(f"gas:{now // DAY}", f"Keeper gas is low: {eth:.4f} ETH. Top up {book.account.address}.")
