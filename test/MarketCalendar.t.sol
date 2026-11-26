// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {MarketCalendar} from "../src/MarketCalendar.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {Closures} from "../script/Closures.sol";
import {BaseTest} from "./Base.t.sol";

contract MarketCalendarTest is Test {
    uint256 internal constant NOW = 1795708800; // Thu 2026-11-26 16:00 UTC
    address internal owner = makeAddr("safe");
    MarketCalendar internal cal;

    function setUp() public {
        vm.warp(NOW);
        cal = new MarketCalendar(owner);
    }

    function _add(uint256 start, uint256 end) internal returns (uint256) {
        vm.prank(owner);
        return cal.addClosure(uint64(start), uint64(end));
    }

    // ---------------------------------------------------------------- rules

    function test_add_needsNotice() public {
        uint256 s = NOW + 48 hours - 1;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.TooSoon.selector, uint64(s), NOW + 48 hours));
        cal.addClosure(uint64(s), uint64(s + 1 hours));
        _add(NOW + 48 hours, NOW + 49 hours); // exactly 48 hours is enough
    }

    function test_add_lengthLimits() public {
        uint256 s = NOW + 3 days;
        vm.startPrank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.BadClosure.selector, uint64(s), uint64(s)));
        cal.addClosure(uint64(s), uint64(s));
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.BadClosure.selector, uint64(s), uint64(s + 2 days + 1)));
        cal.addClosure(uint64(s), uint64(s + 2 days + 1));
        cal.addClosure(uint64(s), uint64(s + 2 days));
        vm.stopPrank();
    }

    function test_add_noOverlap_andTwelveHourGap() public {
        uint256 s = NOW + 3 days;
        uint256 id = _add(s, s + 25 hours);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.Overlaps.selector, id));
        cal.addClosure(uint64(s + 25 hours - 1), uint64(s + 26 hours));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.Overlaps.selector, id));
        cal.addClosure(uint64(s - 1 hours), uint64(s + 1));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.TooClose.selector, id));
        cal.addClosure(uint64(s + 25 hours), uint64(s + 26 hours)); // touching
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.TooClose.selector, id));
        cal.addClosure(uint64(s + 37 hours - 1), uint64(s + 38 hours)); // 1 second short of 12 hours after
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.TooClose.selector, id));
        cal.addClosure(uint64(s - 13 hours), uint64(s - 12 hours + 1)); // ends 1 second short of 12 hours before
        _add(s + 37 hours, s + 38 hours); // exactly 12 hours after
        _add(s - 13 hours, s - 12 hours); // exactly 12 hours before
    }

    function test_budget_capsClosedTimePerPeriod() public {
        // Fill one 365-day bucket (counted from the epoch) with 2-day closures until the 21-day budget is reached.
        uint256 period = NOW / 365 days + 1;
        uint256 s = period * 365 days + 1 days;
        uint256 listed;
        while (listed + 2 days <= 21 days) {
            _add(s, s + 2 days);
            listed += 2 days;
            s += 3 days;
        }
        assertEq(cal.closedIn(period), listed);
        assertEq(listed, 20 days);
        assertEq(s / 365 days, period, "still inside the bucket");
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.BudgetExceeded.selector, period, 22 days));
        cal.addClosure(uint64(s), uint64(s + 2 days));
        _add(s, s + 1 days); // exactly 21 days is allowed
    }

    function test_remove_refundsOnlyBeforeStart() public {
        uint256 s = NOW + 3 days;
        uint256 a = _add(s, s + 1 days);
        uint256 b = _add(s + 2 days, s + 3 days);
        uint256 period = s / 365 days;
        assertEq(cal.closedIn(period), 2 days);
        vm.prank(owner);
        cal.removeClosure(a); // not started: refunded, market reopened
        assertEq(cal.closedIn(period), 1 days);
        assertFalse(cal.isClosed(s + 1 hours));
        vm.warp(s + 2 days + 1 hours); // b has started
        assertTrue(cal.isClosed(block.timestamp));
        vm.prank(owner);
        cal.removeClosure(b);
        assertEq(cal.closedIn(period), 1 days, "time already closed is not refunded");
        assertFalse(cal.isClosed(block.timestamp));
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MarketCalendar.UnknownClosure.selector, b));
        cal.removeClosure(b);
    }

    function test_isClosed_boundaries() public {
        uint256 s = NOW + 3 days + 7 hours;
        _add(s, s + 25 hours);
        assertFalse(cal.isClosed(s - 1));
        assertTrue(cal.isClosed(s));
        assertTrue(cal.isClosed(s + 24 hours)); // second UTC day of the closure
        assertTrue(cal.isClosed(s + 25 hours - 1));
        assertFalse(cal.isClosed(s + 25 hours));
    }

    function test_onlyOwner_batch_renounce() public {
        uint64[] memory st = new uint64[](1);
        uint64[] memory en = new uint64[](2);
        vm.expectRevert();
        cal.addClosure(uint64(NOW + 3 days), uint64(NOW + 4 days));
        vm.prank(owner);
        vm.expectRevert(MarketCalendar.LengthMismatch.selector);
        cal.addClosures(st, en);
        vm.prank(owner);
        vm.expectRevert(MarketCalendar.RenounceDisabled.selector);
        cal.renounceOwnership();
    }

    // ---------------------------------------------------------------- the NYSE list

    function test_nyseList_listsAndMatchesWeekdays() public {
        Closures.Closure[] memory c = Closures.all();
        uint64[] memory st = new uint64[](c.length);
        uint64[] memory en = new uint64[](c.length);
        for (uint256 i; i < c.length; ++i) {
            st[i] = c[i].start;
            en[i] = c[i].end;
            if (i > 0) assertGe(c[i].start, c[i - 1].end + 12 hours, "sorted, 12 hours apart");
            uint256 len = c[i].end - c[i].start;
            uint256 hourOfDay = (c[i].start % 1 days) / 1 hours;
            if (len == 25 hours) assertEq(hourOfDay, 0, "a full holiday starts at 00:00 UTC");
            else assertTrue(hourOfDay == 17 || hourOfDay == 18, "an early close starts at 1 p.m. ET");
            uint256 weekday = (c[i].start / 1 days + 3) % 7; // Monday = 0
            assertLt(weekday, 5, "starts on a weekday");
        }
        vm.prank(owner);
        cal.addClosures(st, en);
        assertEq(cal.closureCount(), Closures.COUNT);

        // Spot checks at mid-session, 15:00 UTC (10:00 ET in winter).
        assertTrue(cal.isClosed(1798210800), "Fri 25 Dec 2026");
        assertTrue(cal.isClosed(1798146000), "Thu 24 Dec 2026 after the 1 p.m. close (21:00 UTC)");
        assertFalse(cal.isClosed(1798124400), "Thu 24 Dec 2026 morning session is open");
        assertFalse(cal.isClosed(1798470000), "Mon 28 Dec 2026 is open");
        assertTrue(cal.isClosed(1800284400), "Mon 18 Jan 2027, MLK Day");
        assertTrue(cal.isClosed(1806073200), "Fri 26 Mar 2027, Good Friday");
        assertFalse(cal.isClosed(1806159600 + 2 days), "Mon 29 Mar 2027 is open");
        assertTrue(cal.isClosed(1846256400 + 20 hours), "Tue 4 Jul 2028 morning");
    }
}

/// @dev StrikeBook with a calendar: listed closures act like the weekend.
contract StrikeBookCalendarTest is BaseTest {
    function test_constructor_refusesBadCalendar() public {
        vm.expectRevert(StrikeBook.BadConfig.selector);
        new StrikeBook(address(usdc), address(0), makeAddr("not a contract"), admin, 60, 0);
        vm.expectRevert(); // a contract without isClosed
        new StrikeBook(address(usdc), address(0), address(usdc), admin, 60, 0);
    }

    function test_listedClosure_blocksPricingNotPaying() public {
        // A closure on Friday 27 Nov 2026 00:00 to Saturday 01:00 UTC, listed with more than 48 hours' notice.
        uint256 fri = WEDNESDAY_1500 + 2 days - 15 hours; // Fri 00:00 UTC
        MarketCalendar c2 = new MarketCalendar(admin);
        StrikeBook b3 = new StrikeBook(address(usdc), address(0), address(c2), admin, 60, 0);
        vm.warp(fri - 49 hours);
        _setPrice(PRICE);
        vm.startPrank(admin);
        c2.addClosure(uint64(fri), uint64(fri + 25 hours));
        b3.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, 1_000_000e6);
        vm.stopPrank();
        vm.prank(maker);
        usdc.approve(address(b3), type(uint256).max);
        vm.prank(buyer);
        usdc.approve(address(b3), type(uint256).max);

        vm.prank(maker);
        uint256 o = b3.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, 1 days, 1 hours);
        vm.prank(buyer);
        uint256 p = b3.openPlan(o, type(uint256).max, 0); // Wednesday: open

        vm.warp(fri + 12 hours); // inside the closure, feed only minutes old
        _setPrice(PRICE);
        assertTrue(b3.marketClosed(block.timestamp));
        assertFalse(book.marketClosed(block.timestamp), "the same moment is open for a book without a calendar");

        vm.prank(maker);
        uint256 o2 = b3.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, 1 days, 1 hours);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.MarketClosed.selector);
        b3.openPlan(o2, type(uint256).max, 0);
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.MarketClosed.selector);
        b3.settle(p);
        vm.prank(buyer);
        b3.pay(p); // paying needs no price
        assertEq(b3.getPlan(p).paid, 1);

        vm.warp(fri + 25 hours + 2 days + 1 hours); // Monday 02:00 UTC, after the closure and the weekend window
        _setPrice(PRICE);
        assertFalse(b3.marketClosed(block.timestamp));
        vm.prank(buyer);
        b3.settle(p);
    }
}
