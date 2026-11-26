// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {BaseTest} from "./Base.t.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {IStockMarket} from "../src/interfaces/IStockMarket.sol";

/// @dev A market that delivers fewer units than asked (ignores minUnits) or spends less USDC than asked.
contract BadMarket is IStockMarket {
    TestStock public stock;
    IERC20 public usdc;
    uint256 public unitsBps; // share of fair units delivered
    uint256 public spendBps; // share of usdcIn pulled

    constructor(TestStock s, IERC20 u, uint256 unitsBps_, uint256 spendBps_) {
        stock = s;
        usdc = u;
        unitsBps = unitsBps_;
        spendBps = spendBps_;
    }

    function buy(address, uint256 usdcIn, uint256, address recipient) external returns (uint256 units) {
        usdc.transferFrom(msg.sender, address(this), usdcIn * spendBps / 10_000);
        units = (usdcIn * 1e10 / 150e8) * unitsBps / 10_000;
        stock.mint(recipient, units);
    }
}

contract StrikeBookTest is BaseTest {
    // ---------------------------------------------------------------- open

    function test_open_paysDownAndLocksUnits() public {
        uint256 o = _offer();
        uint256 buyerBefore = usdc.balanceOf(buyer);
        uint256 p = _open(o);

        StrikeBook.Plan memory plan = book.getPlan(p);
        assertEq(plan.down, 300e6, "down");
        assertEq(buyerBefore - usdc.balanceOf(buyer), 300e6, "buyer paid down");
        assertEq(plan.units, 666_666_666, "units = 1000 USDC / $150");
        assertEq(stock.balanceOf(address(book)), 666_666_666, "units held");
        assertEq(plan.balance, PRINCIPAL);
        assertEq(plan.noteholder, maker);
        assertEq(plan.owner, buyer);
        assertEq(uint8(plan.status), uint8(StrikeBook.Status.Active));
        assertEq(plan.instalment, book.instalmentFor(PRINCIPAL, RATE_BPS, PERIODS));
        assertFalse(book.getOffer(o).open, "offer used");
        assertEq(usdc.balanceOf(address(market)), 1000e6, "market got the notional");
    }

    function test_open_twiceReverts() public {
        uint256 o = _offer();
        _open(o);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.OfferNotOpen.selector, o));
        book.openPlan(o, type(uint256).max, 0);
    }

    function test_open_downAboveMaxReverts() public {
        uint256 o = _offer();
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.DownTooHigh.selector, 300e6, 299e6));
        book.openPlan(o, 299e6, 0);
    }

    function test_open_minUnitsReverts() public {
        uint256 o = _offer();
        vm.prank(buyer);
        vm.expectRevert(); // the market refuses before StrikeBook does
        book.openPlan(o, type(uint256).max, 666_666_667);
    }

    function test_open_shortMarketReverts() public {
        BadMarket bad = new BadMarket(stock, usdc, 9_800, 10_000); // 2% short, band is 1%
        vm.startPrank(admin);
        stock.setMinter(address(bad));
        book.setStock(address(stock), true, address(feed), address(bad), 25 hours, 1000, 100, 1_000_000e6);
        vm.stopPrank();
        uint256 o = _offer();
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.ShortUnits.selector, 653_333_332, 659_999_999));
        book.openPlan(o, type(uint256).max, 0);
    }

    function test_open_partialSpendReverts() public {
        BadMarket bad = new BadMarket(stock, usdc, 10_000, 9_000);
        vm.startPrank(admin);
        stock.setMinter(address(bad));
        book.setStock(address(stock), true, address(feed), address(bad), 25 hours, 1000, 100, 1_000_000e6);
        vm.stopPrank();
        uint256 o = _offer();
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.UnspentUsdc.selector, 900e6, 1000e6));
        book.openPlan(o, type(uint256).max, 0);
    }

    function test_open_stalePriceReverts() public {
        uint256 o = _offer();
        vm.warp(block.timestamp + 25 hours + 1);
        vm.prank(buyer);
        vm.expectRevert();
        book.openPlan(o, type(uint256).max, 0);
    }

    function test_open_weekendReverts() public {
        uint256 o = _offer();
        vm.warp(SATURDAY_1200);
        _setPrice(PRICE);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.MarketClosed.selector);
        book.openPlan(o, type(uint256).max, 0);
    }

    // ---------------------------------------------------------------- paying

    function test_payAll_deliversUnitsAndPaysNote() public {
        uint256 p = _open(_offer());
        uint256 total;
        for (uint256 i; i < PERIODS; ++i) {
            vm.prank(buyer);
            total += book.pay(p);
        }
        StrikeBook.Plan memory plan = book.getPlan(p);
        assertEq(uint8(plan.status), uint8(StrikeBook.Status.Repaid));
        assertEq(plan.balance, 0);
        assertEq(plan.units, 0);
        assertEq(book.claimable(maker, address(usdc)), total, "note gets every payment");
        assertGt(total, PRINCIPAL, "interest paid");
        assertLe(total - PRINCIPAL, uint256(PRINCIPAL) * RATE_BPS * PERIODS / 10_000, "interest bounded");
        assertEq(book.claimable(buyer, address(stock)), 666_666_666, "units to owner");

        vm.prank(buyer);
        book.claim(address(stock), buyer);
        assertEq(stock.balanceOf(buyer), 666_666_666);
        vm.prank(maker);
        book.claim(address(usdc), maker);
        assertEq(stock.balanceOf(address(book)), 0);
        assertEq(usdc.balanceOf(address(book)), 0);
    }

    function test_pay_anyoneCanPay() public {
        uint256 p = _open(_offer());
        vm.prank(stranger);
        book.pay(p);
        assertEq(book.getPlan(p).paid, 1);
    }

    function test_pay_afterRepaidReverts() public {
        uint256 p = _open(_offer());
        vm.prank(buyer);
        book.payoff(p);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.NotActive.selector, p));
        book.pay(p);
    }

    function test_payoff_afterOne() public {
        uint256 p = _open(_offer());
        vm.prank(buyer);
        uint256 first = book.pay(p);
        uint256 bal = book.getPlan(p).balance;
        vm.prank(buyer);
        uint256 rest = book.payoff(p);
        assertEq(rest, bal + bal * RATE_BPS / 10_000);
        assertEq(book.claimable(maker, address(usdc)), first + rest);
        assertEq(book.claimable(buyer, address(stock)), 666_666_666);
        assertEq(uint8(book.getPlan(p).status), uint8(StrikeBook.Status.Repaid));
    }

    function test_pay_worksOnWeekendAndWhenPaused() public {
        uint256 p = _open(_offer());
        vm.prank(admin);
        book.pause();
        vm.warp(SATURDAY_1200);
        vm.prank(buyer);
        book.pay(p);
        assertEq(book.getPlan(p).paid, 1);
    }

    // ---------------------------------------------------------------- default and walk-away

    function test_settle_strangerBeforeDefaultReverts() public {
        uint256 p = _open(_offer());
        uint256 at = book.defaultAt(p);
        assertEq(at, WEDNESDAY_1500 + PERIOD + GRACE);
        vm.warp(at);
        _setPrice(PRICE);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.NotInDefault.selector, p, at));
        book.settle(p);
    }

    function test_settle_belowStrike_allUnitsToNote() public {
        uint256 p = _open(_offer());
        _warpLive(book.defaultAt(p) + 1);
        _setPrice(100e8); // -33%: 666.67 USDC of stock against 707 owed
        vm.prank(stranger);
        book.settle(p);
        assertEq(book.claimable(maker, address(stock)), 666_666_666);
        assertEq(book.claimable(buyer, address(stock)), 0);
        assertEq(uint8(book.getPlan(p).status), uint8(StrikeBook.Status.Settled));
    }

    function test_settle_aboveStrike_split() public {
        uint256 p = _open(_offer());
        _warpLive(book.defaultAt(p) + 1);
        vm.prank(stranger);
        book.settle(p);
        // owed = 700 + 1% = 707 USDC; at $150 that is 471,333,333.33 units, rounded up for the note
        assertEq(book.claimable(maker, address(stock)), 471_333_334);
        assertEq(book.claimable(buyer, address(stock)), 666_666_666 - 471_333_334);
    }

    function test_settle_ownerWalksAwayAnyTime() public {
        uint256 p = _open(_offer());
        vm.prank(buyer);
        book.settle(p);
        assertEq(book.claimable(maker, address(stock)) + book.claimable(buyer, address(stock)), 666_666_666);
        assertEq(uint8(book.getPlan(p).status), uint8(StrikeBook.Status.Settled));
    }

    function test_settle_lateButCuredMovesDefault() public {
        uint256 p = _open(_offer());
        uint256 due = book.nextDue(p);
        vm.warp(due + 1 days); // late, within grace
        vm.prank(buyer);
        book.pay(p);
        assertEq(book.defaultAt(p), WEDNESDAY_1500 + 2 * PERIOD + GRACE);
        _warpLive(due + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert();
        book.settle(p);
    }

    function test_settle_weekendAndStaleRevert() public {
        uint256 p = _open(_offer());
        vm.warp(SATURDAY_1200);
        _setPrice(PRICE);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.MarketClosed.selector);
        book.settle(p);

        vm.warp(MONDAY_0130 + 26 hours); // Tuesday, feed last set Saturday
        vm.prank(buyer);
        vm.expectRevert();
        book.settle(p);
    }

    function test_settle_secondTimeReverts() public {
        uint256 p = _open(_offer());
        vm.prank(buyer);
        book.settle(p);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.NotActive.selector, p));
        book.settle(p);
    }

    // ---------------------------------------------------------------- offers, pause, claims, admin

    function test_cancelOffer_refundsOnlyMaker() public {
        uint256 o = _offer();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.NotMaker.selector, o));
        book.cancelOffer(o);
        uint256 before = usdc.balanceOf(maker);
        vm.prank(maker);
        book.cancelOffer(o);
        assertEq(usdc.balanceOf(maker) - before, PRINCIPAL);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.OfferNotOpen.selector, o));
        book.openPlan(o, type(uint256).max, 0);
    }

    function test_createOffer_badTermsRevert() public {
        vm.startPrank(maker);
        vm.expectRevert(StrikeBook.BadTerms.selector); // down below the stock's minimum
        book.createOffer(address(stock), PRINCIPAL, 999, RATE_BPS, PERIODS, PERIOD, GRACE);
        vm.expectRevert(StrikeBook.BadTerms.selector); // too many periods
        book.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, 25, PERIOD, GRACE);
        vm.expectRevert(StrikeBook.BadTerms.selector); // rate too high
        book.createOffer(address(stock), PRINCIPAL, DOWN_BPS, 1001, PERIODS, PERIOD, GRACE);
        vm.expectRevert(StrikeBook.BadTerms.selector); // grace longer than period
        book.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, PERIOD + 1);
        vm.expectRevert(StrikeBook.BadTerms.selector); // period below the minimum
        book.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, 59, 0);
        vm.expectRevert(StrikeBook.BadTerms.selector); // above the stock's cap
        book.createOffer(address(stock), 1_000_001e6, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.StockNotEnabled.selector, address(usdc)));
        book.createOffer(address(usdc), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);
        vm.stopPrank();
    }

    function test_pause_blocksNewOnly() public {
        uint256 o = _offer();
        uint256 p = _open(_offer());
        vm.prank(admin);
        book.pause();
        vm.prank(maker);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);
        vm.prank(buyer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.openPlan(o, type(uint256).max, 0);
        vm.prank(maker);
        book.cancelOffer(o);
        vm.prank(buyer);
        book.settle(p);
        vm.prank(buyer);
        book.claim(address(stock), buyer);
    }

    function test_disabledStock_blocksOpenOfExistingOffer() public {
        uint256 o = _offer();
        vm.prank(admin);
        book.setStock(address(stock), false, address(feed), address(market), 25 hours, 1000, 100, 1_000_000e6);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.StockNotEnabled.selector, address(stock)));
        book.openPlan(o, type(uint256).max, 0);
        vm.prank(maker);
        book.cancelOffer(o); // the maker can still get out
    }

    function test_feedChangeDoesNotAffectOpenPlan() public {
        uint256 p = _open(_offer());
        TestFeed other = new TestFeed("other", admin);
        vm.startPrank(admin);
        other.setAnswer(1e8);
        book.setStock(address(stock), true, address(other), address(market), 25 hours, 1000, 100, 1_000_000e6);
        vm.stopPrank();
        vm.prank(buyer);
        book.settle(p); // still priced off the plan's own feed at $150
        assertEq(book.claimable(maker, address(stock)), 471_333_334);
    }

    function test_claim_toOtherAddressAndEmptyReverts() public {
        uint256 p = _open(_offer());
        vm.prank(buyer);
        book.payoff(p);
        address cold = makeAddr("cold");
        vm.prank(buyer);
        book.claim(address(stock), cold);
        assertEq(stock.balanceOf(cold), 666_666_666);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.NothingToClaim.selector);
        book.claim(address(stock), cold);
    }

    function test_adminOnly() public {
        vm.startPrank(stranger);
        vm.expectRevert();
        book.pause();
        vm.expectRevert();
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, 1);
        vm.expectRevert();
        book.setBounds(1, 0);
        vm.stopPrank();
    }

    function test_setStock_badConfigReverts() public {
        vm.startPrank(admin);
        vm.expectRevert(StrikeBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 0, 100, 1);
        vm.expectRevert(StrikeBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 301, 1);
        vm.expectRevert(StrikeBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 0, 1000, 100, 1);
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- market hours and sequencer

    function test_marketClosedWindow() public view {
        assertFalse(book.marketClosed(WEDNESDAY_1500));
        assertTrue(book.marketClosed(SATURDAY_1200));
        assertTrue(book.marketClosed(SATURDAY_1200 + 1 days)); // Sunday
        assertTrue(book.marketClosed(MONDAY_0030));
        assertFalse(book.marketClosed(MONDAY_0130));
        assertFalse(book.marketClosed(SATURDAY_1200 - 12 hours - 1)); // Friday 23:59:59
        assertTrue(book.marketClosed(SATURDAY_1200 - 12 hours)); // Saturday 00:00
    }

    function test_sequencerFeed() public {
        TestFeed seq = new TestFeed("sequencer", admin);
        StrikeBook b2 = new StrikeBook(address(usdc), address(seq), address(0), admin, 60, 0);
        vm.prank(admin);
        b2.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, 1_000_000e6);
        vm.prank(maker);
        usdc.approve(address(b2), type(uint256).max);
        vm.prank(buyer);
        usdc.approve(address(b2), type(uint256).max);
        vm.prank(maker);
        uint256 o = b2.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);

        vm.prank(admin);
        seq.setAnswer(1); // down
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.SequencerDown.selector);
        b2.openPlan(o, type(uint256).max, 0);

        vm.prank(admin);
        seq.setAnswer(0); // back up just now
        vm.warp(block.timestamp + 30 minutes);
        _setPrice(PRICE);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.SequencerDown.selector);
        b2.openPlan(o, type(uint256).max, 0);

        vm.warp(block.timestamp + 31 minutes);
        _setPrice(PRICE);
        vm.prank(buyer);
        b2.openPlan(o, type(uint256).max, 0);
    }

    // ---------------------------------------------------------------- maths

    function test_instalment_knownValue() public view {
        // 700 at 1% for 3 periods: 700 * 0.01 * 1.030301 / 0.030301 = 238.0154780..., rounded up
        assertEq(book.instalmentFor(700e6, 100, 3), 238_015_479);
        assertEq(book.instalmentFor(700e6, 0, 3), 233_333_334);
        assertEq(book.quoteDown(700e6, 3000), 300e6);
        assertEq(book.quoteDown(1e6, 2500), 333_334);
    }

    function testFuzz_amortisation(uint128 principal, uint16 rateBps, uint16 periods) public {
        principal = uint128(bound(principal, 1e6, 1_000_000e6));
        rateBps = uint16(bound(rateBps, 0, 1000));
        periods = uint16(bound(periods, 1, 24));
        vm.prank(admin);
        usdc.mint(buyer, 100_000_000e6);
        vm.prank(maker);
        uint256 o = book.createOffer(address(stock), principal, DOWN_BPS, rateBps, periods, PERIOD, GRACE);
        uint256 p = _open(o);
        uint256 total;
        for (uint256 i; i < periods; ++i) {
            vm.prank(buyer);
            total += book.pay(p);
        }
        StrikeBook.Plan memory plan = book.getPlan(p);
        assertEq(uint8(plan.status), uint8(StrikeBook.Status.Repaid));
        assertEq(plan.balance, 0);
        assertGe(total, principal);
        assertLe(total - principal, uint256(principal) * rateBps * periods / 10_000 + periods);
        assertEq(book.claimable(maker, address(usdc)), total);
    }

    function testFuzz_settleSplit(int256 price, uint8 paid) public {
        price = bound(price, 1e6, 10_000e8);
        paid = uint8(bound(paid, 0, PERIODS - 1));
        uint256 p = _open(_offer());
        for (uint256 i; i < paid; ++i) {
            vm.prank(buyer);
            book.pay(p);
        }
        _setPrice(price);
        uint256 owed = book.owedNow(p);
        vm.prank(buyer);
        book.settle(p);
        uint256 toNote = book.claimable(maker, address(stock));
        uint256 toOwner = book.claimable(buyer, address(stock));
        assertEq(toNote + toOwner, 666_666_666, "units conserved");
        uint256 noteValue = toNote * uint256(price) * 1e6 / 1e16;
        if (toOwner > 0) {
            assertGe(noteValue + 1, owed, "note covered when the owner keeps units");
            uint256 oneUnitValue = uint256(price) * 1e6 / 1e16 + 1;
            assertLe(noteValue, owed + oneUnitValue, "note takes no more than one unit extra");
        }
    }

    // ---------------------------------------------------------------- review fixes

    function test_adminCannotRedirectOpenOffer() public {
        uint256 o = _offer();
        BadMarket evil = new BadMarket(stock, usdc, 0, 10_000); // takes the USDC, sends nothing
        TestFeed evilFeed = new TestFeed("evil", admin);
        vm.startPrank(admin);
        evilFeed.setAnswer(1e30);
        book.setStock(address(stock), true, address(evilFeed), address(evil), 25 hours, 1000, 100, 1_000_000e6);
        vm.stopPrank();
        uint256 p = _open(o); // still uses the offer's own market and feed
        assertEq(book.getPlan(p).units, 666_666_666);
        assertEq(address(book.getPlan(p).feed), address(feed));
        assertEq(usdc.balanceOf(address(evil)), 0);
    }

    function test_createOffer_underwaterReverts() public {
        vm.prank(admin);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 200, 1_000_000e6);
        vm.prank(maker);
        vm.expectRevert(StrikeBook.BadTerms.selector); // 10% down, 10%/period, 2% band: 1.1 * 0.9 > 0.98
        book.createOffer(address(stock), PRINCIPAL, 1000, 1000, PERIODS, PERIOD, GRACE);
        vm.prank(maker);
        book.createOffer(address(stock), PRINCIPAL, 1000, 880, PERIODS, PERIOD, GRACE); // 1.088 * 0.9 <= 0.98
    }

    function test_createOffer_dustReverts() public {
        vm.prank(maker);
        vm.expectRevert(StrikeBook.BadTerms.selector);
        book.createOffer(address(stock), 999_999, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);
    }

    function test_setStock_feedAgeCapped() public {
        vm.prank(admin);
        vm.expectRevert(StrikeBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours + 1, 1000, 100, 1);
    }

    function test_renounceDisabled() public {
        vm.prank(admin);
        vm.expectRevert(StrikeBook.RenounceDisabled.selector);
        book.renounceOwnership();
        assertEq(book.owner(), admin);
    }

    function test_sequencerUninitialisedRoundIsDown() public {
        TestFeed seq = new TestFeed("sequencer", admin); // never set: startedAt == 0
        StrikeBook b2 = new StrikeBook(address(usdc), address(seq), address(0), admin, 60, 0);
        vm.prank(admin);
        b2.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, 1_000_000e6);
        vm.prank(maker);
        usdc.approve(address(b2), type(uint256).max);
        vm.prank(maker);
        uint256 o = b2.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);
        vm.prank(buyer);
        usdc.approve(address(b2), type(uint256).max);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.SequencerDown.selector);
        b2.openPlan(o, type(uint256).max, 0);
    }

    function test_settleWithoutPrice_paths() public {
        uint256 p = _open(_offer());
        uint256 readyAt = book.defaultAt(p) + book.FALLBACK_DELAY();

        _warpLive(readyAt); // not yet: exactly at readyAt
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.FallbackNotReady.selector, p, readyAt));
        book.settleWithoutPrice(p);

        _warpLive(readyAt + 1 days); // ready, but the feed is live: use settle
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(StrikeBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);

        vm.warp(block.timestamp + 26 hours); // feed now stale
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        vm.prank(stranger);
        vm.expectRevert(); // normal settle cannot price it
        book.settle(p);
        vm.prank(stranger);
        book.settleWithoutPrice(p);
        assertEq(book.claimable(maker, address(stock)), 666_666_666);
        assertEq(book.claimable(buyer, address(stock)), 0);
        assertEq(uint8(book.getPlan(p).status), uint8(StrikeBook.Status.Settled));
    }

    function test_settleWithoutPrice_weekendReverts() public {
        uint256 p = _open(_offer());
        uint256 t = book.defaultAt(p) + book.FALLBACK_DELAY() + 1;
        while (!book.marketClosed(t)) t += 1 hours;
        vm.warp(t);
        vm.prank(stranger);
        vm.expectRevert(StrikeBook.MarketClosed.selector);
        book.settleWithoutPrice(p);
    }
}
