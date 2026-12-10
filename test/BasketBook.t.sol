// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {BasketBook} from "../src/BasketBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {OracleMarket} from "../src/testnet/OracleMarket.sol";
import {MockOracleRegistry} from "./mocks/MockOracleRegistry.sol";

/// @dev One basket of three test stocks at $150, $400 and $20, weighted 50 / 30 / 20, filled at the oracle price.
contract BasketBookTest is Test {
    uint256 internal constant WEDNESDAY_1500 = 1795618800; // 2026-11-25 15:00 UTC
    uint256 internal constant SATURDAY_1200 = 1795867200; // 2026-11-28 12:00 UTC
    uint256 internal constant SIGNER_KEY = 0xA11CE;

    address internal signer = vm.addr(SIGNER_KEY);
    address internal admin = makeAddr("admin");
    address internal funder = makeAddr("funder");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");

    TestUSDC internal usdc;
    OracleMarket internal market;
    MockOracleRegistry internal registry;
    BasketBook internal book;
    TestStock[3] internal stocks;
    TestFeed[3] internal feeds;
    int256[3] internal prices = [int256(150e8), 400e8, 20e8];
    uint16[3] internal weights = [5000, 3000, 2000];
    uint32 internal basket;

    uint128 internal constant PRINCIPAL = 750e6; // with 25% down: a $1,000 position
    uint16 internal constant DOWN_BPS = 2500;
    uint32 internal constant RATE_PPB = 10_000_000; // 1% a period
    uint16 internal constant PERIODS = 3;
    uint32 internal constant PERIOD = 30 days;
    uint32 internal constant GRACE = 5 days;
    uint256 internal nextNonce;

    function setUp() public {
        vm.warp(WEDNESDAY_1500);
        usdc = new TestUSDC(admin);
        market = new OracleMarket(address(usdc), admin);
        registry = new MockOracleRegistry();
        book = _newBook();
        string[3] memory names = ["tAAAc", "tBBBc", "tCCCc"];
        vm.startPrank(admin);
        for (uint256 i; i < 3; ++i) {
            stocks[i] = new TestStock(names[i], names[i], admin);
            feeds[i] = new TestFeed(names[i], admin);
            stocks[i].setMinter(address(market));
            market.list(address(stocks[i]), address(feeds[i]));
            feeds[i].setAnswer(prices[i]);
        }
        usdc.mint(funder, 100_000_000e6);
        usdc.mint(buyer, 1_000_000e6);
        usdc.mint(stranger, 1_000_000e6);
        vm.stopPrank();
        basket = _addBasket(book, 1_000_000e6, type(uint128).max);
        address[3] memory who = [funder, buyer, stranger];
        for (uint256 i; i < 3; ++i) {
            vm.prank(who[i]);
            usdc.approve(address(book), type(uint256).max);
        }
    }

    // ------------------------------------------------------------------ helpers

    function _newBook() internal returns (BasketBook) {
        BasketBook.Terms memory t = BasketBook.Terms({
            minPeriods: 1,
            maxPeriods: 24,
            minPeriod: 60,
            maxPeriod: 366 days,
            minGrace: 0,
            maxGrace: 30 days,
            minRatePpb: 0,
            maxRatePpb: 100_000_000,
            maxFeeBps: 1000
        });
        return new BasketBook(address(usdc), address(0), address(0), address(registry), admin, signer, funder, t);
    }

    function _legs()
        internal
        view
        returns (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w)
    {
        s = new address[](3);
        f = new address[](3);
        m = new address[](3);
        w = new uint16[](3);
        for (uint256 i; i < 3; ++i) {
            s[i] = address(stocks[i]);
            f[i] = address(feeds[i]);
            m[i] = address(market);
            w[i] = weights[i];
        }
    }

    function _addBasket(BasketBook b, uint128 maxPrincipal, uint128 maxOpen) internal returns (uint32) {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        vm.prank(admin);
        return b.addBasket("Test Three", s, f, m, w, 25 hours, 2500, 100, maxPrincipal, maxOpen);
    }

    function _quote(uint128 principal, uint16 downBps, uint32 ratePpb) internal returns (BasketBook.Quote memory) {
        return BasketBook.Quote({
            buyer: buyer,
            basket: basket,
            principal: principal,
            downBps: downBps,
            ratePpb: ratePpb,
            feeBps: 0,
            periods: PERIODS,
            period: PERIOD,
            grace: GRACE,
            expiry: uint64(vm.getBlockTimestamp() + 120),
            nonce: nextNonce++
        });
    }

    function _sign(BasketBook b, BasketBook.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, b.hashQuote(q));
        return abi.encodePacked(r, s, v);
    }

    function _openQuote(BasketBook.Quote memory q) internal returns (uint256) {
        bytes memory sig = _sign(book, q);
        vm.prank(q.buyer);
        return book.openPlan(q, sig, type(uint256).max);
    }

    function _open() internal returns (uint256) {
        return _openQuote(_quote(PRINCIPAL, DOWN_BPS, RATE_PPB));
    }

    function _setPrice(uint256 i, int256 p) internal {
        vm.prank(admin);
        feeds[i].setAnswer(p);
    }

    /// @dev Move to `t` (forward to Monday 01:30 UTC if the market is closed) and refresh every feed.
    function _warpLive(uint256 t) internal {
        if (book.marketClosed(t)) {
            uint256 weekday = (t / 1 days + 3) % 7;
            t = (t / 1 days + (7 - weekday) % 7) * 1 days + 90 minutes;
        }
        vm.warp(t);
        for (uint256 i; i < 3; ++i) {
            (, int256 answer,,,) = feeds[i].latestRoundData();
            _setPrice(i, answer);
        }
    }

    function _toDefault(uint256 id) internal {
        _warpLive(book.defaultAt(id) + 1);
    }

    function _value(uint256 i, uint256 units) internal view returns (uint256) {
        (, int256 answer,,,) = feeds[i].latestRoundData();
        return units * uint256(answer) / 1e10; // 8 + 8 decimals to 6
    }

    function _claims(address who) internal view returns (uint256[3] memory c) {
        for (uint256 i; i < 3; ++i) {
            c[i] = book.claimable(who, address(stocks[i]));
        }
    }

    // ------------------------------------------------------------------ open

    function test_open_buysEveryStockByWeight() public {
        uint256 funderBefore = usdc.balanceOf(funder);
        uint256 buyerBefore = usdc.balanceOf(buyer);
        uint256 id = _open();

        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(p.owner, buyer);
        assertEq(p.funder, funder);
        assertEq(p.basket, basket);
        assertEq(p.balance, PRINCIPAL);
        assertEq(p.down, 250e6);
        assertEq(p.units.length, 3);
        // $500 at $150, $300 at $400, $200 at $20
        assertEq(p.units[0], uint256(500e6) * 1e10 / 150e8);
        assertEq(p.units[1], 0.75e8);
        assertEq(p.units[2], 10e8);
        for (uint256 i; i < 3; ++i) {
            assertEq(stocks[i].balanceOf(address(book)), p.units[i]);
        }
        assertEq(funderBefore - usdc.balanceOf(funder), PRINCIPAL);
        assertEq(buyerBefore - usdc.balanceOf(buyer), 250e6);
        assertEq(usdc.balanceOf(address(book)), 0);
        assertEq(book.openPrincipal(basket), PRINCIPAL);
        assertEq(book.valueNow(id), 1000e6 - 1); // one unit of rounding on the first stock
        assertEq(book.planIdsOf(buyer).length, 1);
    }

    function testFuzz_open_spendsEveryCent(uint128 principal, uint16 downBps) public {
        principal = uint128(bound(principal, 1e6, 100_000e6));
        downBps = uint16(bound(downBps, 2500, 9000));
        uint256 id = _openQuote(_quote(principal, downBps, RATE_PPB));
        assertEq(usdc.balanceOf(address(book)), 0);
        assertApproxEqAbs(book.valueNow(id), uint256(principal) + book.quoteDown(principal, downBps), 10);
    }

    function test_open_feeGoesToFunder() public {
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        q.feeBps = 100;
        uint256 id = _openQuote(q);
        assertEq(book.getPlan(id).fee, 10e6);
        assertEq(book.claimable(funder, address(usdc)), 10e6);
    }

    function test_open_reverts() public {
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        bytes memory sig = _sign(book, q);

        vm.prank(stranger);
        vm.expectRevert(BasketBook.NotBuyer.selector);
        book.openPlan(q, sig, type(uint256).max);

        vm.prank(buyer);
        vm.expectRevert(BasketBook.PayTooHigh.selector);
        book.openPlan(q, sig, 250e6 - 1);

        vm.prank(buyer);
        book.openPlan(q, sig, 250e6);
        vm.prank(buyer);
        vm.expectRevert(BasketBook.NonceUsed.selector);
        book.openPlan(q, sig, 250e6);

        q = _quote(PRINCIPAL, 2499, RATE_PPB); // under the basket's minimum down payment
        vm.expectRevert(BasketBook.BadTerms.selector);
        this.openExternal(q);

        q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        q.expiry = uint64(vm.getBlockTimestamp() - 1);
        vm.expectRevert(BasketBook.QuoteExpired.selector);
        this.openExternal(q);

        vm.warp(SATURDAY_1200);
        q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        vm.expectRevert(BasketBook.MarketClosed.selector);
        this.openExternal(q);
    }

    function openExternal(BasketBook.Quote memory q) external returns (uint256) {
        return _openQuote(q);
    }

    /// @dev The digest is the standard EIP-712 one for domain (BasketBook, 1, chain id, this contract).
    function test_hashQuote_isStandardEip712() public {
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("BasketBook"),
                keccak256("1"),
                block.chainid,
                address(book)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Quote(address buyer,uint32 basket,uint128 principal,uint16 downBps,uint32 ratePpb,uint16 feeBps,uint16 periods,uint32 period,uint32 grace,uint64 expiry,uint256 nonce)"
                ),
                q.buyer,
                q.basket,
                q.principal,
                q.downBps,
                q.ratePpb,
                q.feeBps,
                q.periods,
                q.period,
                q.grace,
                q.expiry,
                q.nonce
            )
        );
        assertEq(book.hashQuote(q), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        assertEq(book.domainSeparator(), domain);
        vm.chainId(999);
        assertTrue(book.domainSeparator() != domain);
    }

    function test_open_quoteForAnotherBookFails() public {
        BasketBook other = _newBook();
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        bytes memory sig = _sign(other, q);
        vm.prank(buyer);
        vm.expectRevert(BasketBook.BadSignature.selector);
        book.openPlan(q, sig, type(uint256).max);
    }

    function test_open_capAndCapacity() public {
        vm.prank(admin);
        book.setBasketLimits(basket, true, 1_000_000e6, 1000e6);
        uint256 id = _open();
        assertEq(book.capacityLeft(basket), 250e6);
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.CapExceeded.selector, basket, 1500e6, 1000e6));
        this.openExternal(q);

        vm.prank(buyer);
        book.pay(id);
        assertGt(book.capacityLeft(basket), 250e6);

        vm.prank(admin);
        book.setBasketLimits(basket, false, 1_000_000e6, 1000e6);
        q = _quote(100e6, DOWN_BPS, RATE_PPB);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.BasketNotEnabled.selector, basket));
        this.openExternal(q);
    }

    function test_open_blockedByPauseOnAnyStock() public {
        registry.setPaused(address(stocks[2]), true);
        assertTrue(book.registryPaused(basket));
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.CorporateActionPause.selector, address(stocks[2])));
        this.openExternal(q);
    }

    function test_open_blockedByStaleFeedOnAnyStock() public {
        vm.warp(WEDNESDAY_1500 + 26 hours);
        _setPrice(0, prices[0]);
        _setPrice(1, prices[1]); // the third feed is now 26 hours old
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500));
        this.openExternal(q);
    }

    // ------------------------------------------------------------------ pay

    function test_payToTheEnd_buyerGetsEveryStock() public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        uint256 paid;
        for (uint256 i; i < PERIODS; ++i) {
            vm.prank(buyer);
            paid += book.pay(id);
        }
        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(uint8(p.status), uint8(BasketBook.Status.Repaid));
        assertEq(p.balance, 0);
        assertEq(p.units.length, 0);
        assertEq(book.openPrincipal(basket), 0);
        assertEq(book.claimable(funder, address(usdc)), paid);
        assertGt(paid, PRINCIPAL);
        for (uint256 i; i < 3; ++i) {
            assertEq(book.claimable(buyer, address(stocks[i])), units[i]);
            assertEq(book.claimable(funder, address(stocks[i])), 0);
            book.claimFor(buyer, address(stocks[i]));
            assertEq(stocks[i].balanceOf(buyer), units[i]);
        }
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.NotActive.selector, id));
        book.pay(id);
    }

    function test_payoff() public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        vm.prank(buyer);
        uint256 amount = book.payoff(id);
        assertEq(amount, 750e6 + 7.5e6);
        assertEq(uint8(book.getPlan(id).status), uint8(BasketBook.Status.Repaid));
        assertEq(book.openPrincipal(basket), 0);
        for (uint256 i; i < 3; ++i) {
            assertEq(book.claimable(buyer, address(stocks[i])), units[i]);
        }
    }

    function test_pay_worksWhileAStockIsPausedAndMarketClosed() public {
        uint256 id = _open();
        registry.setPaused(address(stocks[0]), true);
        vm.warp(SATURDAY_1200);
        vm.prank(buyer);
        book.pay(id);
        assertEq(book.getPlan(id).paid, 1);
    }

    // ------------------------------------------------------------------ settle

    function test_settle_needsDefaultUnlessOwner() public {
        uint256 id = _open();
        uint256 at = book.defaultAt(id);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, id, at));
        book.settle(id);

        vm.prank(buyer); // the owner may walk away at any time
        book.settle(id);
        assertEq(uint8(book.getPlan(id).status), uint8(BasketBook.Status.Settled));
    }

    function test_settle_sameShareOfEveryStock() public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        _toDefault(id);
        uint256 owed = book.owedNow(id);
        uint256 value = book.valueNow(id);
        vm.prank(stranger);
        book.settle(id);

        uint256[3] memory f = _claims(funder);
        uint256[3] memory o = _claims(buyer);
        uint256 funderValue;
        for (uint256 i; i < 3; ++i) {
            assertEq(f[i] + o[i], units[i]);
            assertEq(f[i], (uint256(units[i]) * owed + value - 1) / value); // owed / value of each stock, rounded up
            funderValue += _value(i, f[i]);
        }
        assertApproxEqAbs(funderValue, owed, 10);
        assertEq(book.openPrincipal(basket), 0);
        assertEq(book.getPlan(id).units.length, 0);
    }

    /// @dev The point of pooling: one stock collapsing does not cost the funder while the basket covers the debt.
    function test_settle_oneStockCollapses_funderStillWhole() public {
        uint256 id = _open();
        _toDefault(id);
        _setPrice(2, 0.2e8); // the 20% stock loses 99%
        uint256 owed = book.owedNow(id);
        assertGt(book.valueNow(id), owed);
        book.settle(id);
        uint256[3] memory f = _claims(funder);
        uint256 funderValue = _value(0, f[0]) + _value(1, f[1]) + _value(2, f[2]);
        assertApproxEqAbs(funderValue, owed, 10);
        assertGt(book.claimable(buyer, address(stocks[0])), 0);
    }

    function test_settle_basketWorthLessThanOwed_funderTakesAll() public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        _toDefault(id);
        for (uint256 i; i < 3; ++i) {
            _setPrice(i, prices[i] / 2);
        }
        book.settle(id);
        for (uint256 i; i < 3; ++i) {
            assertEq(book.claimable(funder, address(stocks[i])), units[i]);
            assertEq(book.claimable(buyer, address(stocks[i])), 0);
        }
    }

    function test_settle_blockedByPauseOrStaleFeedOnAnyStock() public {
        uint256 id = _open();
        _toDefault(id);
        registry.setPaused(address(stocks[1]), true);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.CorporateActionPause.selector, address(stocks[1])));
        book.settle(id);
        registry.setPaused(address(stocks[1]), false);

        uint256 stamp = vm.getBlockTimestamp();
        vm.warp(stamp + 26 hours);
        _setPrice(0, prices[0]);
        _setPrice(2, prices[2]);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.StalePrice.selector, stamp));
        book.settle(id);
    }

    function testFuzz_settle_conservesUnitsAndPaysFunder(uint256 a, uint256 b, uint256 c, uint8 paidFirst) public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        for (uint256 i; i < paidFirst % 3; ++i) {
            vm.prank(buyer);
            book.pay(id);
        }
        _toDefault(id);
        _setPrice(0, int256(bound(a, 1e6, 3000e8)));
        _setPrice(1, int256(bound(b, 1e6, 3000e8)));
        _setPrice(2, int256(bound(c, 1e6, 3000e8)));
        uint256 owed = book.owedNow(id);
        uint256 value = book.valueNow(id);
        book.settle(id);

        uint256[3] memory f = _claims(funder);
        uint256[3] memory o = _claims(buyer);
        uint256 funderValue;
        for (uint256 i; i < 3; ++i) {
            assertEq(f[i] + o[i], units[i]);
            funderValue += _value(i, f[i]);
        }
        if (value <= owed) {
            assertEq(o[0] + o[1] + o[2], 0);
        } else {
            assertGe(funderValue + 3, owed); // never short by more than rounding
            assertLe(funderValue, owed + 100); // never over by more than one unit of each stock
        }
        assertEq(book.openPrincipal(basket), 0);
    }

    // ------------------------------------------------------------------ settle without a price

    function test_settleWithoutPrice_whenOneFeedIsDead() public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        uint256 readyAt = book.defaultAt(id) + 7 days;
        vm.expectRevert(abi.encodeWithSelector(BasketBook.FallbackNotReady.selector, id, readyAt));
        book.settleWithoutPrice(id);

        _warpLive(readyAt + 1);
        assertFalse(book.feedDead(id));
        vm.expectRevert(abi.encodeWithSelector(BasketBook.PriceLive.selector, id));
        book.settleWithoutPrice(id);

        // one feed stops for 30 days; the other two keep publishing
        uint256 t = vm.getBlockTimestamp() + 30 days + 1;
        if (book.marketClosed(t)) t += 2 days;
        vm.warp(t);
        _setPrice(0, prices[0]);
        _setPrice(1, prices[1]);
        assertTrue(book.feedDead(id));
        vm.prank(stranger);
        book.settleWithoutPrice(id);
        for (uint256 i; i < 3; ++i) {
            assertEq(book.claimable(funder, address(stocks[i])), units[i]);
        }
        assertEq(uint8(book.getPlan(id).status), uint8(BasketBook.Status.Settled));
    }

    // ------------------------------------------------------------------ admin

    function test_addBasket_validation() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);

        vm.startPrank(admin);
        w[2] = 1999; // weights must add up to 10,000
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        w[2] = 2000;

        s[1] = s[0]; // the same stock twice
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        s[1] = address(stocks[1]);

        vm.expectRevert(BasketBook.BadConfig.selector); // price band too wide
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 301, 1, 1);

        vm.expectRevert(BasketBook.BadConfig.selector); // no such basket
        book.setBasketLimits(99, true, 1, 1);

        uint32 id = book.addBasket("Second", s, f, m, w, 25 hours, 3000, 100, 5, 6);
        vm.stopPrank();
        BasketBook.Basket memory bk = book.getBasket(id);
        assertEq(id, basket + 1);
        assertEq(bk.name, "Second");
        assertEq(bk.legs.length, 3);
        assertEq(bk.legs[1].stock, address(stocks[1]));
        assertEq(bk.legs[1].weightBps, 3000);
        assertEq(bk.minDownBps, 3000);
    }

    function test_pause_stopsOpensOnly() public {
        uint256 id = _open();
        vm.prank(admin);
        book.pause();
        BasketBook.Quote memory q = _quote(PRINCIPAL, DOWN_BPS, RATE_PPB);
        vm.expectRevert();
        this.openExternal(q);
        vm.prank(buyer);
        book.pay(id);
    }
}
