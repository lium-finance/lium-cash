"""End to end on a local chain: deploys the real PlanBook and the real BasketBook (from `forge build` output) with the
testnet tokens, opens plans with signed quotes, then lets the keeper settle or stop them and sweep them with real
transactions.

Needs `anvil` on PATH and `forge build` run at the repo root; skipped otherwise."""
import datetime as dt
import json
import shutil
import socket
import subprocess
import time
from pathlib import Path

import pytest
from eth_account import Account
from eth_account.messages import encode_typed_data
from web3 import Web3

from lium_keeper.chain import ACTIVE, REPAID, SETTLED, STOPPED, BasketBook, Book
from lium_keeper.notify import Ops
from lium_keeper.tasks import Keeper, next_payment
from lium_keeper.testnet import FeedPoster

OUT = Path(__file__).resolve().parents[2] / "out"
MNEMONIC = "test test test test test test test test test test test junk"  # anvil's public test mnemonic
START = 1795618800  # Wednesday 25 Nov 2026 15:00 UTC
DAY = 86_400
PRICE = 150 * 10**8

pytestmark = pytest.mark.skipif(not shutil.which("anvil") or not (OUT / "PlanBook.sol" / "PlanBook.json").exists(),
                                reason="needs anvil and forge build output")

Account.enable_unaudited_hdwallet_features()


def key(i: int):
    return Account.from_mnemonic(MNEMONIC, account_path=f"m/44'/60'/0'/0/{i}")


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def artifact(name: str):
    j = json.loads((OUT / f"{name}.sol" / f"{name}.json").read_text())
    return j["abi"], j["bytecode"]["object"]


def anvil():
    """A local chain whose clock starts at START: yields its address and a connection, then stops it."""
    port = free_port()
    proc = subprocess.Popen(["anvil", "--port", str(port), "--timestamp", str(START), "--silent"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    url = f"http://127.0.0.1:{port}"
    w3 = Web3(Web3.HTTPProvider(url))
    for _ in range(100):
        try:
            if w3.is_connected():
                break
        except Exception:
            pass
        time.sleep(0.1)
    yield url, w3
    proc.terminate()
    proc.wait(timeout=10)


@pytest.fixture(scope="module")
def chain():
    yield from anvil()


def deploy(w3, name, sender, *args):
    abi, code = artifact(name)
    c = w3.eth.contract(abi=abi, bytecode=code)
    h = c.constructor(*args).transact({"from": sender})
    addr = w3.eth.wait_for_transaction_receipt(h)["contractAddress"]
    return w3.eth.contract(address=addr, abi=abi)


def tx(w3, call, sender):
    r = w3.eth.wait_for_transaction_receipt(call.transact({"from": sender}))
    assert r["status"] == 1
    return r


def warp(w3, t):
    w3.provider.make_request("evm_setNextBlockTimestamp", [t])
    w3.provider.make_request("evm_mine", [])


@pytest.fixture(scope="module")
def world(chain):
    url, w3 = chain
    admin, funder, buyer, signer, keeper_acct = (key(i) for i in range(5))
    a = admin.address
    usdc = deploy(w3, "TestUSDC", a, a)
    stock = deploy(w3, "TestStock", a, "Test NVIDIA", "tNVDAc", a)
    feed = deploy(w3, "TestFeed", a, "tNVDA / USD", a)
    market = deploy(w3, "OracleMarket", a, usdc.address, a)
    terms = (1, 6, 30 * DAY, 30 * DAY, 3 * DAY, 7 * DAY, 5_000_000, 20_000_000, 200)
    book = deploy(w3, "PlanBook", a, usdc.address, "0x" + "00" * 20, "0x" + "00" * 20, "0x" + "00" * 20, a, signer.address, funder.address, terms)
    tx(w3, stock.functions.setMinter(market.address), a)
    tx(w3, market.functions.list(stock.address, feed.address), a)
    tx(w3, feed.functions.setAnswer(PRICE), a)
    tx(w3, book.functions.setStock(stock.address, True, feed.address, market.address, 25 * 3600, 1000, 100, 1_000_000 * 10**6, 10_000_000 * 10**6), a)
    for who in (funder.address, buyer.address):
        tx(w3, usdc.functions.mint(who, 1_000_000 * 10**6), a)
        tx(w3, usdc.functions.approve(book.address, 2**256 - 1), who)
    w3.eth.send_transaction({"from": a, "to": keeper_acct.address, "value": 10**18})
    return dict(url=url, w3=w3, admin=admin, funder=funder, buyer=buyer, signer=signer, keeper=keeper_acct, usdc=usdc, stock=stock, feed=feed, book=book)


def open_plan(world, periods: int, down_bps: int, nonce: int) -> int:
    w3, book, buyer, signer = world["w3"], world["book"], world["buyer"], world["signer"]
    principal = 1000 * 10**6 * (10_000 - down_bps) // 10_000
    now = w3.eth.get_block("latest")["timestamp"]
    q = dict(buyer=buyer.address, stock=world["stock"].address, principal=principal, downBps=down_bps, ratePpb=9_863_014, feeBps=0,
             periods=periods, period=30 * DAY, grace=3 * DAY, expiry=now + 120, nonce=nonce)
    typed = {
        "types": {
            "EIP712Domain": [{"name": "name", "type": "string"}, {"name": "version", "type": "string"}, {"name": "chainId", "type": "uint256"}, {"name": "verifyingContract", "type": "address"}],
            "Quote": [{"name": n, "type": t} for n, t in [("buyer", "address"), ("stock", "address"), ("principal", "uint128"), ("downBps", "uint16"), ("ratePpb", "uint32"), ("feeBps", "uint16"),
                                                          ("periods", "uint16"), ("period", "uint32"), ("grace", "uint32"), ("expiry", "uint64"), ("nonce", "uint256")]],
        },
        "primaryType": "Quote",
        "domain": {"name": "PlanBook", "version": "1", "chainId": w3.eth.chain_id, "verifyingContract": book.address},
        "message": q,
    }
    sig = Account.sign_message(encode_typed_data(full_message=typed), signer.key).signature
    tup = tuple(q[k] for k in ("buyer", "stock", "principal", "downBps", "ratePpb", "feeBps", "periods", "period", "grace", "expiry", "nonce"))
    tx(w3, book.functions.openPlan(tup, sig, 10**12, 0), buyer.address)
    return book.functions.planCount().call()


def make_keeper(world, dry_run: bool) -> Keeper:
    b = Book.connect(world["url"], world["book"].address, 31337, world["keeper"].key.hex(), dry_run)
    return Keeper(book=b, ops=Ops(None, None, None), min_sweep_usdc=10.0)


def test_keeper_settles_and_sweeps_real_plans(world):
    w3, book, stock, usdc = world["w3"], world["book"], world["stock"], world["usdc"]
    buyer, funder = world["buyer"].address, world["funder"].address

    p1 = open_plan(world, 3, 3000, 1)  # will default
    p2 = open_plan(world, 3, 3000, 2)  # paid off at once
    tx(w3, book.functions.payoff(p2), buyer)
    assert book.functions.getPlan(p2).call()[1] == REPAID

    # A dry run simulates the buyer's stock sweep but changes nothing.
    dry = make_keeper(world, dry_run=True)
    ev = dry.sweep(dry.plans())
    assert any("claimFor tNVDAc" in e and "dry run" in e for e in ev)
    assert stock.functions.balanceOf(buyer).call() == 0

    k = make_keeper(world, dry_run=False)
    k.sweep(k.plans())
    assert stock.functions.balanceOf(buyer).call() > 0
    assert book.functions.claimable(buyer, stock.address).call() == 0
    funder_usdc_before = usdc.functions.balanceOf(funder).call()
    assert book.functions.claimable(funder, usdc.address).call() == 0  # payoff USDC (> $10) swept to the funder
    assert funder_usdc_before > 1_000_000 * 10**6 - 2 * 700 * 10**6

    # Reverts come back by name: settling before the deadline is NotInDefault.
    early = k.book.send("settle", p1)
    assert not early.ok and early.error == "NotInDefault"

    # Plan 1 misses its first payment. Inside grace nothing happens.
    default_at = book.functions.defaultAt(p1).call()
    warp(w3, default_at - 3600)
    tx(w3, world["feed"].functions.setAnswer(PRICE), world["admin"].address)
    assert k.settle_due(k.plans(), w3.eth.get_block("latest")["timestamp"]) == []

    # Past grace, on a weekday with a fresh price, the keeper settles it.
    t = default_at + 1
    while dt.datetime.fromtimestamp(t, dt.timezone.utc).weekday() >= 5 or dt.datetime.fromtimestamp(t, dt.timezone.utc).hour < 2:
        t += 3600
    warp(w3, t)
    tx(w3, world["feed"].functions.setAnswer(PRICE), world["admin"].address)
    ev = k.settle_due(k.plans(), w3.eth.get_block("latest")["timestamp"])
    assert ev and ev[0].startswith(f"settled plan {p1}")
    assert book.functions.getPlan(p1).call()[1] == SETTLED

    # The settlement split is swept: the funder's share and the buyer's remainder.
    k.sweep(k.plans())
    assert book.functions.claimable(funder, stock.address).call() == 0
    assert book.functions.claimable(buyer, stock.address).call() == 0
    assert stock.functions.balanceOf(funder).call() > 0
    assert {p1, p2} <= k.done

    report = k.report(k.plans() + [k.book.get_plan(p1), k.book.get_plan(p2)], w3.eth.get_block("latest")["timestamp"])
    assert "tNVDAc" in report and "Funder:" in report and "Keeper gas:" in report


def test_feed_poster_copies_the_mainnet_price_into_the_keepers_test_feed(world):
    """On test networks the keeper owns the test feeds and copies the mainnet price into them."""
    w3, admin, keeper_acct = world["w3"], world["admin"].address, world["keeper"].address
    mainnet_feed = deploy(w3, "TestFeed", admin, "mainnet NVDA", admin)  # stands in for the Chainlink feed
    test_feed = deploy(w3, "TestFeed", admin, "tNVDA / USD", keeper_acct)
    tx(w3, mainnet_feed.functions.setAnswer(180 * 10**8), admin)
    k = make_keeper(world, dry_run=False)
    poster = FeedPoster(k.book, w3, [("tNVDAc", test_feed.address, mainnet_feed.address)])
    now = w3.eth.get_block("latest")["timestamp"]
    ev = poster.run(now)
    assert ev and ev[0].startswith("posted tNVDAc 180.00")
    assert test_feed.functions.latestRoundData().call()[1] == 180 * 10**8
    assert poster.run(w3.eth.get_block("latest")["timestamp"]) == []  # unchanged and fresh: nothing sent
    tx(w3, mainnet_feed.functions.setAnswer(181 * 10**8), admin)
    assert poster.run(w3.eth.get_block("latest")["timestamp"])[0].startswith("posted tNVDAc 181.00")


# ------------------------------------------------------------------ BasketBook version 2 (the keep rule)

PRINCIPAL = 650 * 10**6  # what the buyer owes; with 25% down the position is $866.67
FEE = 20 * 10**6  # buyer to treasury when the plan opens
DUE = (35 * DAY, 70 * DAY, 98 * DAY)  # the Lium Own dates, counted from the start: not a fixed period
COUPONS = (12 * 10**6, 8 * 10**6, 4 * 10**6)  # treasury to funder, one for each period
MINTED = 1_000_000 * 10**6
BASKET_QUOTE = [("buyer", "address"), ("basket", "uint32"), ("principal", "uint128"), ("downBps", "uint16"), ("fee", "uint128"),
                ("due", "uint32[]"), ("coupons", "uint128[]"), ("grace", "uint32"), ("expiry", "uint64"), ("nonce", "uint256")]


@pytest.fixture(scope="module")
def basket_chain():
    """A chain of its own: the PlanBook test moves the clock, and the basket dates below are counted from START."""
    yield from anvil()


@pytest.fixture(scope="module")
def basket_world(basket_chain):
    url, w3 = basket_chain
    admin, funder, buyer, signer, keeper_acct, treasury = (key(i) for i in range(6))
    a = admin.address
    usdc = deploy(w3, "TestUSDC", a, a)
    market = deploy(w3, "OracleMarket", a, usdc.address, a)
    stocks, feeds = [], []
    for symbol, price in (("tAAPLc", 150), ("tMSFTc", 400)):
        stock = deploy(w3, "TestStock", a, f"Test {symbol}", symbol, a)
        feed = deploy(w3, "TestFeed", a, f"{symbol} / USD", a)
        tx(w3, stock.functions.setMinter(market.address), a)
        tx(w3, market.functions.list(stock.address, feed.address), a)
        tx(w3, feed.functions.setAnswer(price * 10**8), a)
        stocks.append(stock)
        feeds.append(feed)
    # (minPeriods, maxPeriods, minGap, maxGap, minGrace, maxGrace, maxFeeBps, maxCouponBps)
    terms = (1, 6, 28 * DAY, 35 * DAY, 3 * DAY, 7 * DAY, 500, 500)
    zero = "0x" + "00" * 20
    book = deploy(w3, "BasketBook", a, usdc.address, zero, zero, zero, a, signer.address, funder.address, treasury.address, terms)
    tx(w3, book.functions.addBasket("Test Two", [s.address for s in stocks], [f.address for f in feeds], [market.address] * 2, [5000, 5000],
                                    25 * 3600, 2500, 100, 1_000_000 * 10**6, 10_000_000 * 10**6), a)
    for who in (funder.address, treasury.address, buyer.address):  # the treasury puts up the coupons of every plan
        tx(w3, usdc.functions.mint(who, MINTED), a)
        tx(w3, usdc.functions.approve(book.address, 2**256 - 1), who)
    w3.eth.send_transaction({"from": a, "to": keeper_acct.address, "value": 10**18})
    return dict(url=url, w3=w3, admin=admin, funder=funder, treasury=treasury, buyer=buyer, signer=signer, keeper=keeper_acct,
                usdc=usdc, stocks=stocks, feeds=feeds, book=book)


def open_basket_plan(world, nonce: int) -> int:
    w3, book, buyer, signer = world["w3"], world["book"], world["buyer"], world["signer"]
    now = w3.eth.get_block("latest")["timestamp"]
    q = dict(buyer=buyer.address, basket=1, principal=PRINCIPAL, downBps=2500, fee=FEE, due=list(DUE), coupons=list(COUPONS),
             grace=3 * DAY, expiry=now + 120, nonce=nonce)
    typed = {
        "types": {
            "EIP712Domain": [{"name": "name", "type": "string"}, {"name": "version", "type": "string"}, {"name": "chainId", "type": "uint256"}, {"name": "verifyingContract", "type": "address"}],
            "Quote": [{"name": n, "type": t} for n, t in BASKET_QUOTE],
        },
        "primaryType": "Quote",
        "domain": {"name": "BasketBook", "version": "2", "chainId": w3.eth.chain_id, "verifyingContract": book.address},
        "message": q,
    }
    signable = encode_typed_data(full_message=typed)
    tup = tuple(q[n] for n, _ in BASKET_QUOTE)
    assert Web3.keccak(b"\x19\x01" + signable.header + signable.body) == book.functions.hashQuote(tup).call()  # the contract's own digest
    tx(w3, book.functions.openPlan(tup, Account.sign_message(signable, signer.key).signature, 10**12), buyer.address)
    return book.functions.planCount().call()


def make_basket_keeper(world, dry_run: bool) -> Keeper:
    b = BasketBook.connect(world["url"], world["book"].address, 31337, world["keeper"].key.hex(), dry_run)
    return Keeper(book=b, ops=Ops(None, None, None), min_sweep_usdc=10.0)


class Subscribed:
    """The reminder store, in memory: every wallet has asked for Telegram reminders."""

    def __init__(self):
        self.marked: set[str] = set()

    def subscription(self, wallet):
        return {"telegram": "42"}

    def sent(self, key):
        return key in self.marked

    def mark(self, key, ttl_seconds):
        self.marked.add(key)


def test_keeper_stops_and_sweeps_real_basket_plans(basket_world, monkeypatch):
    world = basket_world
    w3, book, usdc, stocks = world["w3"], world["book"], world["usdc"], world["stocks"]
    buyer, funder, treasury = world["buyer"].address, world["funder"].address, world["treasury"].address

    def now():
        return w3.eth.get_block("latest")["timestamp"]

    def status(p):
        return book.functions.getPlan(p).call()[1]

    def units(p):  # bought when the plan opened, one number for each stock
        return book.functions.getPlan(p).call()[16]

    def owned(p):  # of those, the buyer's so far
        return book.functions.ownedUnits(p).call()

    def held(who):
        return [s.functions.balanceOf(who).call() for s in stocks]

    def owed(who):
        return [book.functions.claimable(who, s.address).call() for s in stocks]

    def owed_usdc(who):
        return book.functions.claimable(who, usdc.address).call()

    def wallet(who):
        return usdc.functions.balanceOf(who).call()

    p1 = open_basket_plan(world, 1)  # never pays: stopped after its first date
    p2 = open_basket_plan(world, 2)  # paid off early
    p3 = open_basket_plan(world, 3)  # pays every instalment

    # The keeper reads a version-2 plan: every stock of the basket, its treasury, no interest.
    k = make_basket_keeper(world, dry_run=False)
    plan = k.book.get_plan(p1)
    assert (plan.status, plan.periods, plan.paid, plan.grace, plan.balance) == (ACTIVE, 3, 0, 3 * DAY, PRINCIPAL)
    assert (plan.owner, plan.funder, plan.treasury) == (buyer, funder, treasury)
    assert plan.stocks == tuple(s.address for s in stocks) and plan.units == sum(units(p1))
    assert next_payment(plan) == book.functions.nextPayment(p1).call() == 216_670_000

    # A dry run simulates every claim (the treasury's fees, the buyer's two stocks) and changes nothing.
    dry = make_basket_keeper(world, dry_run=True)
    ev = dry.sweep(dry.plans())
    assert len(ev) == 3 and all("dry run" in e for e in ev)
    assert held(buyer) == [0, 0] and owed_usdc(treasury) == 3 * FEE

    # All three plans are open, and the sweep already hands the buyer the units the down payments paid for, and the
    # treasury its fees.
    k.sweep(k.plans())
    assert status(p1) == status(p2) == status(p3) == ACTIVE
    assert held(buyer) == [a + b + c for a, b, c in zip(owned(p1), owned(p2), owned(p3))] and min(held(buyer)) > 0
    assert owed(buyer) == [0, 0] and owed_usdc(treasury) == 0 and wallet(treasury) == MINTED - 3 * sum(COUPONS) + 3 * FEE
    assert k.done == set()

    # Plan 2 is paid off early: the funder gets the payoff and the first coupon, the other two coupons go back to the
    # treasury, and the buyer gets every unit of it.
    tx(w3, book.functions.payoff(p2), buyer)
    assert status(p2) == REPAID
    k.sweep(k.plans())
    assert owed_usdc(funder) == 0 and wallet(funder) == MINTED - 3 * PRINCIPAL + PRINCIPAL + COUPONS[0]
    assert owed_usdc(treasury) == 0 and wallet(treasury) == MINTED - 3 * sum(COUPONS) + 3 * FEE + sum(COUPONS[1:])
    assert held(buyer) == [a + b + c for a, b, c in zip(owned(p1), units(p2), owned(p3))] and owed(buyer) == [0, 0]
    assert k.done == {p2}

    # Reverts come back by name: before its stop time only the buyer can stop a plan.
    early = k.book.send("stop", p1)
    assert not early.ok and early.error == "NotInDefault"

    # The dates are the plan's own: 35, 70 and 98 days after it opened, each with 3 days of grace.
    start = k.book.get_plan(p3).start
    assert (k.book.next_due(p3), k.book.default_at(p3)) == (start + 35 * DAY, start + 38 * DAY)
    tx(w3, book.functions.pay(p3), buyer)
    assert (k.book.next_due(p3), k.book.default_at(p3)) == (start + 70 * DAY, start + 73 * DAY)
    assert next_payment(k.book.get_plan(p3)) == book.functions.nextPayment(p3).call() == 216_670_000

    # Plan 1 misses its first payment. At its stop time itself nothing happens yet.
    at = k.book.default_at(p1)
    warp(w3, at)
    assert k.settle_due(k.plans(), now()) == []
    report = k.report(k.plans(), now())
    assert "Test Two: 2 active, open $1,083.33 of $10,000,000.00, 1 in grace, 0 past grace" in report
    assert "Funder: claimable $228.67, wallet $998,712.00, allowance to BasketBook $" in report
    assert "Treasury: claimable $0.00, wallet $1,000,000.00, allowance to BasketBook $" in report and "Keeper gas:" in report

    # One second later the keeper stops it. It is a Saturday and the prices are 38 days old: `stop` reads neither.
    warp(w3, at + 1)
    assert k.book.market_closed(now()) and now() - world["feeds"][0].functions.latestRoundData().call()[3] > 25 * 3600
    ev = k.settle_due(k.plans(), now())
    assert len(ev) == 1 and ev[0].startswith(f"stopped basket plan {p1} under the keep rule (")
    assert status(p1) == STOPPED
    assert status(p3) == ACTIVE  # it paid: its stop time moved to day 73

    # The keep rule: the buyer keeps the units the down payment paid for. The funder takes the rest and this period's
    # coupon, and the coupons of the later periods go back to the treasury.
    to_funder = [u - o for u, o in zip(units(p1), owned(p1))]
    assert owed(funder) == to_funder and min(to_funder) > 0
    assert owed_usdc(funder) == 216_670_000 + 2 * COUPONS[0]  # plan 3's instalment and coupon, plan 1's coupon
    assert owed_usdc(treasury) == sum(COUPONS[1:])
    funder_usdc, treasury_usdc = wallet(funder), wallet(treasury)
    k.sweep(k.plans())
    assert held(funder) == to_funder and owed(funder) == [0, 0] and owed(buyer) == [0, 0]
    assert wallet(funder) == funder_usdc + 216_670_000 + 2 * COUPONS[0] and owed_usdc(funder) == 0
    assert wallet(treasury) == treasury_usdc + sum(COUPONS[1:]) and owed_usdc(treasury) == 0
    assert k.done == {p1, p2}

    # The second payment moves plan 3 to its last date, 28 days on, and the last payment is what is left.
    tx(w3, book.functions.pay(p3), buyer)
    assert (k.book.next_due(p3), k.book.default_at(p3)) == (start + 98 * DAY, start + 101 * DAY)
    assert next_payment(k.book.get_plan(p3)) == book.functions.nextPayment(p3).call() == 216_660_000

    # The reminder a day before that date says what the contract says.
    sent = []
    monkeypatch.setattr("lium_keeper.tasks.telegram", lambda token, chat, text: sent.append(text) or True)
    k.store, k.telegram_token = Subscribed(), "token"
    warp(w3, start + 97 * DAY + 60)
    assert k.remind(k.plans(), now()) == [f"reminder 1d basket plan {p3}: telegram"]
    assert sent == [
        "Your Test Two plan: payment 3 of 3, $216.66, is due Wed 3 Mar 2027.\n"
        f"Pay at https://own.lium.finance/plans/basket/{p3}\n"
        "If it is still unpaid 3 days after the due date, the plan stops: you keep the part of each stock you have paid for, give up the rest, and owe nothing more."
    ]
    assert k.store.marked == {f"reminded:31337:basket:{p3}:2:1d"}

    # The last payment closes the plan. After one more sweep the book holds nothing: every unit and every dollar
    # went to the buyer, the funder or the treasury.
    tx(w3, book.functions.pay(p3), buyer)
    assert status(p3) == REPAID
    k.sweep(k.plans())
    assert k.done == {p1, p2, p3} and k.plans() == []
    assert wallet(book.address) == 0 and held(book.address) == [0, 0]
    assert held(funder) == to_funder
    assert [b + f for b, f in zip(held(buyer), held(funder))] == [sum(u) for u in zip(units(p1), units(p2), units(p3))]
