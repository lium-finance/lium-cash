// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {BaseTest} from "./Base.t.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";

/// @dev Drives random sequences of every user action against one StrikeBook.
contract Handler is Test {
    StrikeBook public book;
    TestUSDC public usdc;
    TestStock public stock;
    TestFeed public feed;
    address public admin;
    address[3] public actors;
    uint256[] public offerIds;
    uint256[] public planIds;
    uint256 public opened;
    uint256 public paid;
    uint256 public settled;
    uint256 public paidOff;

    constructor(StrikeBook b, TestUSDC u, TestStock s, TestFeed f, address a, address[3] memory who) {
        book = b;
        usdc = u;
        stock = s;
        feed = f;
        admin = a;
        actors = who;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % 3];
    }

    function createOffer(uint256 seed, uint128 principal, uint16 downBps, uint16 rateBps, uint16 periods) external {
        principal = uint128(bound(principal, 1e6, 100_000e6));
        downBps = uint16(bound(downBps, 1000, 9000));
        rateBps = uint16(bound(rateBps, 0, 1000));
        periods = uint16(bound(periods, 1, 6));
        vm.prank(_actor(seed));
        try book.createOffer(address(stock), principal, downBps, rateBps, periods, 7 days, 2 days) returns (uint256 id) {
            offerIds.push(id);
        } catch {}
    }

    function openPlan(uint256 seed, uint256 which) external {
        if (offerIds.length == 0) return;
        uint256 id = offerIds[which % offerIds.length];
        vm.prank(_actor(seed));
        try book.openPlan(id, type(uint256).max, 0) returns (uint256 p) {
            planIds.push(p);
            ++opened;
        } catch {}
    }

    function cancel(uint256 which) external {
        if (offerIds.length == 0) return;
        uint256 id = offerIds[which % offerIds.length];
        vm.prank(book.getOffer(id).maker);
        try book.cancelOffer(id) {} catch {}
    }

    function pay(uint256 seed, uint256 which) external {
        if (planIds.length == 0) return;
        vm.prank(_actor(seed));
        try book.pay(planIds[which % planIds.length]) {
            ++paid;
        } catch {}
    }

    function payoff(uint256 seed, uint256 which) external {
        if (planIds.length == 0) return;
        vm.prank(_actor(seed));
        try book.payoff(planIds[which % planIds.length]) {
            ++paidOff;
        } catch {}
    }

    function settle(uint256 seed, uint256 which) external {
        if (planIds.length == 0) return;
        uint256 id = planIds[which % planIds.length];
        address caller = seed % 2 == 0 ? book.getPlan(id).owner : _actor(seed);
        vm.prank(caller);
        try book.settle(id) {
            ++settled;
        } catch {}
    }

    function claim(uint256 seed, bool stockToken) external {
        vm.prank(_actor(seed));
        try book.claim(stockToken ? address(stock) : address(usdc), _actor(seed)) {} catch {}
    }

    function movePrice(uint256 bps) external {
        (, int256 answer,,,) = feed.latestRoundData();
        int256 next = answer * int256(bound(bps, 5000, 15000)) / 10_000;
        if (next < 1e6) next = 1e6;
        vm.prank(admin);
        feed.setAnswer(next);
    }

    function warp(uint256 secs) external {
        uint256 t = block.timestamp + bound(secs, 1 hours, 10 days);
        if (book.marketClosed(t)) {
            uint256 weekday = (t / 1 days + 3) % 7;
            t = (t / 1 days + (7 - weekday) % 7) * 1 days + 90 minutes; // next Monday 01:30 UTC
        }
        vm.warp(t);
        (, int256 answer,,,) = feed.latestRoundData();
        vm.prank(admin);
        feed.setAnswer(answer);
    }

    function offerCount() external view returns (uint256) {
        return offerIds.length;
    }

    function planCount() external view returns (uint256) {
        return planIds.length;
    }
}

contract InvariantTest is BaseTest {
    Handler internal handler;
    address[3] internal who;

    function setUp() public override {
        super.setUp();
        who = [maker, buyer, stranger];
        handler = new Handler(book, usdc, stock, feed, admin, who);
        for (uint256 i; i < 3; ++i) {
            vm.prank(admin);
            usdc.mint(who[i], 100_000_000e6);
        }
        targetContract(address(handler));
    }

    /// @dev The book holds exactly the open offers' principal plus every USDC claim.
    function invariant_usdcFullyBacked() public view {
        uint256 owed;
        uint256 n = book.offerCount();
        for (uint256 id = 1; id <= n; ++id) {
            StrikeBook.Offer memory o = book.getOffer(id);
            if (o.open) owed += o.principal;
        }
        for (uint256 i; i < 3; ++i) {
            owed += book.claimable(who[i], address(usdc));
        }
        assertEq(usdc.balanceOf(address(book)), owed);
    }

    /// @dev The book holds exactly the active plans' units plus every stock claim.
    function invariant_stockFullyBacked() public view {
        uint256 owed;
        uint256 n = book.planCount();
        for (uint256 id = 1; id <= n; ++id) {
            StrikeBook.Plan memory p = book.getPlan(id);
            if (p.status == StrikeBook.Status.Active) owed += p.units;
            else assertEq(p.units, 0);
        }
        for (uint256 i; i < 3; ++i) {
            owed += book.claimable(who[i], address(stock));
        }
        assertEq(stock.balanceOf(address(book)), owed);
    }

    function afterInvariant() public view {
        console2.log("opened", handler.opened(), "paid", handler.paid());
        console2.log("paid off", handler.paidOff(), "settled", handler.settled());
    }

    /// @dev A repaid or settled plan owes nothing.
    function invariant_closedPlansOweNothing() public view {
        uint256 n = book.planCount();
        for (uint256 id = 1; id <= n; ++id) {
            StrikeBook.Plan memory p = book.getPlan(id);
            if (p.status != StrikeBook.Status.Active) assertEq(p.balance, 0);
            else assertLe(p.balance, p.principal);
        }
    }
}
