from dataclasses import replace

from lium_keeper.chain import ACTIVE, REPAID, SETTLED, Plan, SendResult
from lium_keeper.notify import Ops
from lium_keeper.tasks import Keeper, dollars, next_payment

USDC = "0xUSDC"
NVDA = "0xNVDA"
FUNDER = "0xFUNDER"
BUYER = "0xBUYER"
DAY = 86_400
T0 = 1_796_126_400  # Tue 1 Dec 2026 12:00 UTC


def plan(i=1, **kw) -> Plan:
    base = dict(id=i, owner=BUYER, status=ACTIVE, periods=6, paid=0, rate_ppb=9_863_014, funder=FUNDER, period=30 * DAY,
                grace=3 * DAY, stock=NVDA, start=T0, units=10**18, balance=650_000_000, instalment=112_110_000)
    base.update(kw)
    return Plan(**base)


class FakeBook:
    name, noun, tag = "PlanBook", "Plan", ""

    def group(self, p):
        return p.stock

    def group_name(self, g):
        return self.symbol(g)

    def label(self, p):
        return self.group_name(self.group(p))

    def paused_for(self, p):
        return self.registry_paused(self.group(p))

    def path(self, p):
        return f"/plans/{p.id}"

    def __init__(self, plans):
        self.plans = {p.id: p for p in plans}
        self.closed = False
        self.paused_stock = False
        self.dead = False
        self.claims: dict[tuple[str, str], int] = {}
        self.fail: dict[str, str] = {}
        self.sent: list[tuple] = []
        self.usdc = USDC
        self.usdc_decimals = 6
        self.fallback_delay = 7 * DAY
        self.address = "0xBOOK"
        self.chain_id = 8453
        self.account = None
        self.dry_run = False

    def plan_count(self):
        return max(self.plans) if self.plans else 0

    def get_plan(self, i):
        return self.plans[i]

    def default_at(self, i):
        p = self.plans[i]
        return p.start + (p.paid + 1) * p.period + p.grace

    def next_due(self, i):
        p = self.plans[i]
        return p.start + (p.paid + 1) * p.period

    def market_closed(self, t):
        return self.closed

    def registry_paused(self, s):
        return self.paused_stock

    def feed_dead(self, i):
        return self.dead

    def funder(self):
        return FUNDER

    def claimable(self, a, t):
        return self.claims.get((a, t), 0)

    def symbol(self, t):
        return {NVDA: "NVDAc", USDC: "USDC"}.get(t, t)

    def send(self, fn, *args):
        if fn in self.fail:
            return SendResult(False, error=self.fail[fn])
        self.sent.append((fn, *args))
        if fn == "settle":
            self.plans[args[0]] = replace(self.plans[args[0]], status=SETTLED)
        if fn == "claimFor":
            self.claims[(args[0], args[1])] = 0
        return SendResult(True, tx="0xabc")

    # report helpers
    def open_principal(self, s):
        return 650_000_000

    def max_open(self, s):
        return 216_000_000_000

    def balance_of(self, t, a):
        return 5_000_000_000

    def allowance(self, t, o, s):
        return 10_000_000_000

    def paused(self):
        return False


class Posts(Ops):
    def __init__(self):
        super().__init__(None, None, None)
        self.posts = []

    def post(self, text):
        self.posts.append(text)


class FakeStore:
    def __init__(self, subs):
        self.subs = subs
        self.marked = set()

    def subscription(self, w):
        return self.subs.get(w)

    def sent(self, key):
        return key in self.marked

    def mark(self, key, ttl):
        self.marked.add(key)


def keeper(book, store=None):
    return Keeper(book=book, ops=Posts(), store=store, telegram_token="t", resend_key="k", reminder_from="LIUM <hi@lium.cash>")


# ------------------------------------------------------------------ maths


def test_next_payment_mirrors_planbook():
    p = plan()
    assert next_payment(p) == 112_110_000
    last = plan(paid=5, balance=110_976_349)
    assert next_payment(last) == 110_976_349 + 110_976_349 * 9_863_014 // 10**9
    assert dollars(112_110_000, 6) == "$112.11"
    assert dollars(112_070_912, 6) == "$112.07"  # the docs' last payment
    assert dollars(1_022_620_912, 6) == "$1,022.62"  # the docs' total
    assert dollars(5_000, 6) == "$0.01" and dollars(4_999, 6) == "$0.00"


# ------------------------------------------------------------------ settle


def test_settles_only_after_grace_and_only_while_the_market_is_open():
    b = FakeBook([plan()])
    k = keeper(b)
    due_default = b.default_at(1)
    assert k.settle_due(k.plans(), due_default) == []  # at the deadline itself: not yet
    b.closed = True
    assert k.settle_due(k.plans(), due_default + 1) == []
    assert b.sent == []
    b.closed = False
    ev = k.settle_due(k.plans(), due_default + 1)
    assert ev and "settled plan 1" in ev[0]
    assert b.sent == [("settle", 1)]


def test_corporate_action_pause_waits_and_alerts_once():
    b = FakeBook([plan()])
    b.paused_stock = True
    k = keeper(b)
    t = b.default_at(1) + 1
    k.settle_due(k.plans(), t)
    k.settle_due(k.plans(), t + 300)
    assert b.sent == []
    assert len(k.ops.posts) == 1 and "corporate action" in k.ops.posts[0]


def test_a_dead_feed_after_the_delay_is_alerted_once_and_settle_without_price_is_never_sent():
    b = FakeBook([plan()])
    b.fail["settle"] = "StalePrice"
    k = keeper(b)
    t = b.default_at(1) + 1
    k.settle_due(k.plans(), t)
    assert b.sent == [] and "StalePrice" in k.ops.posts[0]
    b.dead = True
    k.settle_due(k.plans(), t)  # still inside FALLBACK_DELAY: the same alert, not repeated
    assert b.sent == [] and len(k.ops.posts) == 1
    late = b.default_at(1) + 7 * DAY + 1
    assert k.settle_due(k.plans(), late) == []
    assert k.settle_due(k.plans(), late + 300) == []
    assert b.sent == []  # settleWithoutPrice gives every unit to the funder: a person decides, not the keeper
    assert len(k.ops.posts) == 2 and "settleWithoutPrice" in k.ops.posts[1] and "does not send" in k.ops.posts[1]


def test_repaid_and_settled_plans_are_left_alone():
    b = FakeBook([plan(1, status=REPAID), plan(2, status=SETTLED)])
    k = keeper(b)
    assert k.settle_due(k.plans(), T0 + 400 * DAY) == []


# ------------------------------------------------------------------ sweeps


def test_sweeps_funder_usdc_above_the_threshold_and_buyer_stock():
    b = FakeBook([plan(1, status=SETTLED), plan(2)])
    b.claims = {(FUNDER, USDC): 9_999_999, (FUNDER, NVDA): 5, (BUYER, NVDA): 7}
    k = keeper(b)
    k.sweep(k.plans())
    assert ("claimFor", FUNDER, USDC) not in b.sent  # under $10
    assert ("claimFor", FUNDER, NVDA) in b.sent
    assert ("claimFor", BUYER, NVDA) in b.sent
    assert 1 in k.done and 2 not in k.done  # the settled plan is fully swept; never read again
    b.claims[(FUNDER, USDC)] = 10_000_000
    k.sweep(k.plans())
    assert ("claimFor", FUNDER, USDC) in b.sent


def test_a_failed_claim_is_alerted_once_and_the_plan_stays_watched():
    b = FakeBook([plan(1, status=REPAID)])
    b.claims = {(BUYER, NVDA): 7}
    b.fail["claimFor"] = "blocklisted"
    k = keeper(b)
    k.sweep(k.plans())
    k.sweep(k.plans())
    assert len(k.ops.posts) == 1 and "blocklisted" in k.ops.posts[0]
    assert 1 not in k.done


# ------------------------------------------------------------------ reminders


def test_reminders_three_days_and_one_day_before_once_each(monkeypatch):
    sent = []
    monkeypatch.setattr("lium_keeper.tasks.telegram", lambda tok, chat, text: sent.append(("tg", chat, text)) or True)
    monkeypatch.setattr("lium_keeper.tasks.email", lambda key, frm, to, subj, text: sent.append(("mail", to, text, subj)) or True)
    b = FakeBook([plan()])
    store = FakeStore({BUYER: {"telegram": "42", "email": "buyer@example.com"}})
    k = keeper(b, store)
    due = b.next_due(1)
    assert k.remind(k.plans(), due - 4 * DAY) == []
    ev = k.remind(k.plans(), due - 3 * DAY + 60)
    assert ev == ["reminder 3d plan 1: telegram, email"]
    assert k.remind(k.plans(), due - 2 * DAY) == []  # already sent for this payment
    assert store.marked == {"reminded:8453:1:0:3d"}  # the network is in the record: both sites share one store
    ev = k.remind(k.plans(), due - DAY + 60)
    assert ev == ["reminder 1d plan 1: telegram, email"]
    text = sent[0][2]
    assert "payment 1 of 6, $112.11" in text and "/plans/1" in text
    assert sent[1][3] == "Your LIUM Own payment is coming up"
    for word in ("loan", "note", "leverage", "option", "collateral", "liquidat"):
        assert word not in text.lower()


def test_a_failed_reminder_is_retried_and_dry_runs_send_nothing(monkeypatch):
    calls = []
    ok = {"value": False}
    monkeypatch.setattr("lium_keeper.tasks.telegram", lambda *a: calls.append(a) or ok["value"])
    b = FakeBook([plan()])
    store = FakeStore({BUYER: {"telegram": "42"}})
    k = keeper(b, store)
    t = b.next_due(1) - DAY + 60
    assert k.remind(k.plans(), t) == ["reminder 1d plan 1: not delivered, will retry"]
    ok["value"] = True
    assert k.remind(k.plans(), t + 300) == ["reminder 1d plan 1: telegram"]
    assert k.remind(k.plans(), t + 600) == []
    b2 = FakeBook([plan()])
    b2.dry_run = True
    calls.clear()
    assert keeper(b2, FakeStore({BUYER: {"telegram": "42"}})).remind([plan()], t) == ["reminder 1d plan 1: dry run, not sent"]
    assert calls == []


def test_a_reminder_sent_on_one_network_does_not_silence_the_other(monkeypatch):
    monkeypatch.setattr("lium_keeper.tasks.telegram", lambda *a: True)
    store = FakeStore({BUYER: {"telegram": "42"}})
    test_net, mainnet = FakeBook([plan()]), FakeBook([plan()])
    test_net.chain_id = 84532
    t = mainnet.next_due(1) - DAY + 60
    assert keeper(test_net, store).remind([plan()], t) == ["reminder 1d plan 1: telegram"]
    assert keeper(mainnet, store).remind([plan()], t) == ["reminder 1d plan 1: telegram"]  # same plan number, other network
    assert store.marked == {"reminded:84532:1:0:1d", "reminded:8453:1:0:1d"}


def test_no_reminders_without_an_opt_in_or_a_store():
    b = FakeBook([plan()])
    due = b.next_due(1)
    assert keeper(b, FakeStore({})).remind([plan()], due - DAY) == []
    assert keeper(b, None).remind([plan()], due - DAY) == []


# ------------------------------------------------------------------ report


def test_daily_report_lists_exposure_and_funding():
    # plan 2: due a day ago, still inside its 3 grace days; plan 3: past grace.
    b = FakeBook([plan(1), plan(2, start=T0 - 31 * DAY), plan(3, start=T0 - 40 * DAY)])
    k = keeper(b)
    text = k.report(k.plans(), T0 + 60)
    assert text.startswith("LIUM Own daily report, ")
    assert "NVDAc: 3 active, open $650.00 of $216,000.00, 1 in grace, 1 past grace" in text
    assert "allowance to PlanBook $10,000.00" in text


def test_grace_in_words_for_monthly_and_test_plans():
    from lium_keeper.tasks import span
    assert [span(3 * DAY), span(DAY), span(600), span(7200), span(90), span(30)] == ["3 days", "1 day", "10 minutes", "2 hours", "2 minutes", "1 minute"]


def test_the_reminder_store_is_found_under_the_vercel_names():
    from lium_keeper import config as cfgmod
    c = cfgmod.load({"KEEPER_CHAIN_ID": "84532", "KV_REST_API_URL": "https://kv.example", "KV_REST_API_TOKEN": "t"}, need_chain=False)
    assert (c.upstash_url, c.upstash_token) == ("https://kv.example", "t")


def test_reminder_links_go_to_the_site_for_the_keepers_own_network():
    from lium_keeper import config as cfgmod
    site = lambda env: cfgmod.load(env, need_chain=False).app_url
    assert site({"KEEPER_CHAIN_ID": "8453"}) == "https://own.lium.finance"
    assert site({"KEEPER_CHAIN_ID": "84532"}) == "https://lium-strike.vercel.app"
    assert site({"KEEPER_CHAIN_ID": "8453", "APP_URL": " https://other.example/ "}) == "https://other.example"


# ------------------------------------------------------------------ basket plans (BasketBook)

AAPL, MSFT = "0xAAPL", "0xMSFT"


class FakeBasketBook(FakeBook):
    """BasketBook as chain.BasketBook presents it: a plan holds every stock of its basket."""

    name, noun, tag = "BasketBook", "Basket plan", "basket:"

    def group(self, p):
        return p.basket

    def group_name(self, g):
        return {1: "Big Tech 5"}[g]

    def path(self, p):
        return f"/plans/basket/{p.id}"

    def symbol(self, t):
        return {AAPL: "AAPLc", MSFT: "MSFTc", USDC: "USDC"}.get(t, t)


def basket_plan(i=1, **kw) -> Plan:
    return plan(i, stock="", basket=1, stocks=(AAPL, MSFT), **kw)


def test_a_basket_plan_past_grace_is_settled_and_every_stock_is_swept():
    book = FakeBasketBook([basket_plan()])
    k = keeper(book)
    now = T0 + 33 * DAY + 1
    assert k.settle_due(k.plans(), now) == ["settled basket plan 1 (0xabc)"]
    book.claims = {(BUYER, AAPL): 3, (BUYER, MSFT): 4, (FUNDER, AAPL): 7, (FUNDER, MSFT): 8}
    events = k.sweep(k.plans())
    assert sorted(a for f, *a in book.sent if f == "claimFor") == [[BUYER, AAPL], [BUYER, MSFT], [FUNDER, AAPL], [FUNDER, MSFT]]
    assert len(events) == 4
    k.sweep(k.plans())  # everything delivered: the plan is not read again
    assert k.done == {1}


def test_a_basket_plan_waits_while_any_of_its_stocks_is_paused():
    book = FakeBasketBook([basket_plan()])
    book.paused_stock = True
    k = keeper(book)
    assert k.settle_due(k.plans(), T0 + 33 * DAY + 1) == []
    assert k.ops.posts == ["Basket plan 1 is past grace, but Big Tech 5 is paused for a corporate action. Settlement waits."]


def test_basket_reminders_link_the_basket_page_and_never_share_a_key_with_stock_plan_1():
    store = FakeStore({BUYER: {"telegram": "42"}})
    sent = []
    import lium_keeper.tasks as tasks
    real, tasks.telegram = tasks.telegram, lambda token, chat, text: sent.append(text) or True
    try:
        now = T0 + 30 * DAY - DAY // 2
        for book in (FakeBook([plan()]), FakeBasketBook([basket_plan()])):
            k = keeper(book, store)
            k.remind(k.plans(), now)
    finally:
        tasks.telegram = real
    assert len(sent) == 2  # plan 1 of each book: both reminded
    assert "Your NVDAc plan" in sent[0] and "/plans/1\n" in sent[0] and "the stock split" in sent[0]
    assert "Your Big Tech 5 plan" in sent[1] and "/plans/basket/1\n" in sent[1] and "the stocks split" in sent[1]
    assert store.marked == {"reminded:8453:1:0:1d", "reminded:8453:basket:1:0:1d"}


def test_the_basket_report_is_per_basket_and_names_its_book():
    k = keeper(FakeBasketBook([basket_plan()]))
    text = k.report(k.plans(), T0)
    assert text.startswith("LIUM Own daily report, basket plans, ")
    assert "Big Tech 5: 1 active, open $650.00 of $216,000.00, 0 in grace, 0 past grace" in text
    assert "allowance to BasketBook $10,000.00" in text
