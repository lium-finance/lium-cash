"""PlanBook and BasketBook on chain: the reads the keeper needs, and sends that are always simulated first."""
from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path

from eth_account import Account
from eth_utils import function_abi_to_4byte_selector, to_checksum_address
from web3 import Web3
from web3.exceptions import ContractCustomError, ContractLogicError

log = logging.getLogger(__name__)

ABI_DIR = Path(__file__).resolve().parent / "abi"
PLANBOOK_ABI = json.loads((ABI_DIR / "PlanBook.json").read_text())
BASKETBOOK_ABI = json.loads((ABI_DIR / "BasketBook.json").read_text())
ERC20_ABI = [
    {"type": "function", "name": "balanceOf", "stateMutability": "view", "inputs": [{"name": "a", "type": "address"}], "outputs": [{"name": "", "type": "uint256"}]},
    {"type": "function", "name": "allowance", "stateMutability": "view", "inputs": [{"name": "o", "type": "address"}, {"name": "s", "type": "address"}], "outputs": [{"name": "", "type": "uint256"}]},
    {"type": "function", "name": "symbol", "stateMutability": "view", "inputs": [], "outputs": [{"name": "", "type": "string"}]},
    {"type": "function", "name": "decimals", "stateMutability": "view", "inputs": [], "outputs": [{"name": "", "type": "uint8"}]},
]

NONE, ACTIVE, REPAID, SETTLED = 0, 1, 2, 3
STOPPED = 3  # BasketBook's name for the same slot: stopped under the keep rule
DRY_RUN_SENDER = "0x000000000000000000000000000000000000dEaD"


@dataclass(frozen=True)
class Plan:
    id: int
    owner: str
    status: int
    periods: int
    paid: int
    rate_ppb: int
    funder: str
    period: int
    grace: int
    stock: str
    start: int
    units: int
    balance: int
    instalment: int
    basket: int = 0  # BasketBook plans: the basket's id; `stock` is then empty
    stocks: tuple[str, ...] = ()  # BasketBook plans: every stock of the basket
    treasury: str = ""  # BasketBook plans: who took the fee and put up the coupons

    @property
    def tokens(self) -> tuple[str, ...]:
        """Every stock the plan holds: one for a PlanBook plan, the basket's for a BasketBook plan."""
        return self.stocks or (self.stock,)


@dataclass(frozen=True)
class SendResult:
    ok: bool
    tx: str | None = None
    error: str | None = None


def _error_names(abi: list[dict]) -> dict[str, str]:
    out = {}
    for e in abi:
        if e.get("type") == "error":
            out["0x" + function_abi_to_4byte_selector(e).hex()] = e["name"]
    return out


class Book:
    """PlanBook: one stock per plan. BasketBook (below) answers the same questions for basket plans."""

    ABI = PLANBOOK_ABI
    name = "PlanBook"
    noun = "Plan"  # how alerts name a plan of this book
    tag = ""  # in front of plan numbers in once-only keys: both books number their plans from 1
    keep_rule = False  # True for BasketBook: an unpaid plan is stopped, not settled at a price

    def __init__(self, w3: Web3, address: str, chain_id: int, private_key: str | None = None, dry_run: bool = True):
        self.w3 = w3
        self.chain_id = chain_id
        self.c = w3.eth.contract(address=to_checksum_address(address), abi=self.ABI)
        self.account = Account.from_key(private_key) if private_key else None
        self.dry_run = dry_run or self.account is None
        self.sender = self.account.address if self.account else DRY_RUN_SENDER
        self._errors = _error_names(self.ABI)
        self._symbols: dict[str, str] = {}

    @classmethod
    def connect(cls, rpc_url: str, address: str, chain_id: int, private_key: str | None, dry_run: bool) -> "Book":
        w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 20}))
        actual = w3.eth.chain_id
        if actual != chain_id:
            raise RuntimeError(f"RPC is on chain {actual}, expected {chain_id}")
        return cls(w3, address, chain_id, private_key, dry_run)

    # ------------------------------------------------------------------ reads

    def now(self) -> int:
        return int(self.w3.eth.get_block("latest")["timestamp"])

    def plan_count(self) -> int:
        return self.c.functions.planCount().call()

    def get_plan(self, plan_id: int) -> Plan:
        p = self.c.functions.getPlan(plan_id).call()
        # (owner, status, periods, paid, ratePpb, funder, period, grace, maxFeedAge, stock, start, stockDecimals,
        #  feedDecimals, feed, units, balance, instalment, principal, down, startPrice, fee)
        return Plan(id=plan_id, owner=p[0], status=p[1], periods=p[2], paid=p[3], rate_ppb=p[4], funder=p[5], period=p[6],
                    grace=p[7], stock=p[9], start=p[10], units=p[14], balance=p[15], instalment=p[16])

    def default_at(self, plan_id: int) -> int:
        return self.c.functions.defaultAt(plan_id).call()

    def next_due(self, plan_id: int) -> int:
        return self.c.functions.nextDue(plan_id).call()

    def market_closed(self, t: int) -> bool:
        return self.c.functions.marketClosed(t).call()

    def registry_paused(self, stock: str) -> bool:
        return self.c.functions.registryPaused(stock).call()

    # What a plan is of (a stock here, a basket in BasketBook): its key for the caps, its name, and its page.

    def group(self, p: Plan):
        return p.stock

    def group_name(self, group) -> str:
        return self.symbol(group)

    def label(self, p: Plan) -> str:
        return self.group_name(self.group(p))

    def paused_for(self, p: Plan) -> bool:
        """True while a corporate action pauses settlement of this plan."""
        return self.registry_paused(self.group(p))

    def path(self, p: Plan) -> str:
        return f"/plans/{p.id}"

    def feed_dead(self, plan_id: int) -> bool:
        return self.c.functions.feedDead(plan_id).call()

    @cached_property
    def fallback_delay(self) -> int:
        return self.c.functions.FALLBACK_DELAY().call()

    @cached_property
    def usdc(self) -> str:
        return self.c.functions.usdc().call()

    @cached_property
    def usdc_decimals(self) -> int:
        return self.c.functions.usdcDecimals().call()

    def funder(self) -> str:
        return self.c.functions.funder().call()

    def paused(self) -> bool:
        return self.c.functions.paused().call()

    def claimable(self, account: str, token: str) -> int:
        return self.c.functions.claimable(account, token).call()

    def open_principal(self, stock: str) -> int:
        return self.c.functions.openPrincipal(stock).call()

    def max_open(self, stock: str) -> int:
        return self.c.functions.stockConfig(stock).call()[9]

    def erc20(self, token: str):
        return self.w3.eth.contract(address=to_checksum_address(token), abi=ERC20_ABI)

    def balance_of(self, token: str, account: str) -> int:
        return self.erc20(token).functions.balanceOf(account).call()

    def allowance(self, token: str, owner: str, spender: str) -> int:
        return self.erc20(token).functions.allowance(owner, spender).call()

    def symbol(self, token: str) -> str:
        if token not in self._symbols:
            try:
                self._symbols[token] = self.erc20(token).functions.symbol().call()
            except Exception:
                self._symbols[token] = token[:10]
        return self._symbols[token]

    def eth_balance(self, account: str) -> int:
        return self.w3.eth.get_balance(account)

    @property
    def address(self) -> str:
        return self.c.address

    # ------------------------------------------------------------------ sends

    def _reason(self, e: Exception) -> str:
        if isinstance(e, ContractCustomError):
            data = e.data if isinstance(e.data, str) else (e.args[1] if len(e.args) > 1 else "")
            sel = str(data)[:10]
            return self._errors.get(sel, f"custom error {sel}")
        return str(e)[:200]

    def send(self, fn_name: str, *args) -> SendResult:
        """Simulates the call; if it would succeed and this is not a dry run, signs, sends and waits for it."""
        return self.send_fn(getattr(self.c.functions, fn_name)(*args))

    def send_fn(self, fn) -> SendResult:
        """`send` for a prepared call on any contract (the keeper's own test feeds on test networks)."""
        try:
            fn.call({"from": self.sender})
        except (ContractLogicError, ContractCustomError) as e:
            return SendResult(False, error=self._reason(e))
        if self.dry_run:
            return SendResult(True, error="dry run: not sent")
        tx = fn.build_transaction({
            "from": self.account.address,
            "nonce": self.w3.eth.get_transaction_count(self.account.address, "pending"),
            "chainId": self.chain_id,
        })
        signed = self.account.sign_transaction(tx)
        h = self.w3.eth.send_raw_transaction(signed.raw_transaction)
        receipt = self.w3.eth.wait_for_transaction_receipt(h, timeout=180)
        if receipt["status"] != 1:
            return SendResult(False, tx=h.hex(), error="reverted on chain")
        return SendResult(True, tx=h.hex())


class BasketBook(Book):
    """Basket plans, version 2 (the keep rule): one plan buys every stock of a basket. An unpaid plan is stopped with
    `stop`, which reads no price: the buyer keeps the units paid for and the funder takes the rest. There is no
    interest, the instalment dates are the plan's own list (`nextDue` and `defaultAt` follow it), and each plan
    has a treasury beside its funder."""

    ABI = BASKETBOOK_ABI
    name = "BasketBook"
    noun = "Basket plan"
    tag = "basket:"
    keep_rule = True

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._baskets: dict[int, tuple] = {}

    def _basket(self, basket: int) -> tuple:
        # (enabled, minDownBps, bandBps, maxFeedAge, maxPrincipal, maxOpen, name, legs); a basket's name and stocks
        # never change, and maxOpen is read fresh where it is reported.
        if basket not in self._baskets:
            self._baskets[basket] = self.c.functions.getBasket(basket).call()
        return self._baskets[basket]

    def get_plan(self, plan_id: int) -> Plan:
        p = self.c.functions.getPlan(plan_id).call()
        # (owner, status, periods, paid, grace, basket, funder, start, treasury, balance, instalment, principal, down,
        #  fee, due[], coupons[], units[])
        stocks = tuple(leg[0] for leg in self._basket(p[5])[7])
        # No interest and no fixed period: rate 0 makes tasks.next_payment the instalment, or what is left.
        return Plan(id=plan_id, owner=p[0], status=p[1], periods=p[2], paid=p[3], rate_ppb=0, funder=p[6], period=0,
                    grace=p[4], stock="", start=p[7], units=sum(p[16]), balance=p[9], instalment=p[10], basket=p[5],
                    stocks=stocks, treasury=p[8])

    def treasury(self) -> str:
        return self.c.functions.treasury().call()

    def group(self, p: Plan):
        return p.basket

    def group_name(self, group) -> str:
        return self._basket(group)[6]

    def path(self, p: Plan) -> str:
        return f"/plans/basket/{p.id}"

    def max_open(self, basket: int) -> int:
        return self.c.functions.getBasket(basket).call()[5]
