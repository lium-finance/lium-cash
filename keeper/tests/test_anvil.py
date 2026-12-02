"""End to end on a local chain: deploys the real PlanBook (from `forge build` output) with the testnet tokens, opens
plans with signed quotes, then lets the keeper settle and sweep them with real transactions.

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

from lium_keeper.chain import ACTIVE, REPAID, SETTLED, Book
from lium_keeper.notify import Ops
from lium_keeper.tasks import Keeper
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


@pytest.fixture(scope="module")
def chain():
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
