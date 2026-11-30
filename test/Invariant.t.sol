// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {BaseTest} from "./Base.t.sol";
import {PlanBook} from "../src/PlanBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";

/// @dev Drives random sequences of every user and admin action against one PlanBook, with two funders.
contract Handler is Test {
    PlanBook public book;
    TestUSDC public usdc;
    TestStock public stock;
    TestFeed public feed;
    address public admin;
    uint256 internal signerKey;
    address[3] public actors;
    address[2] public funders;
    uint256[] public planIds;
    uint256 internal nonce;
    uint256 public opened;
    uint256 public paid;
    uint256 public settled;
    uint256 public paidOff;
    uint256 public claimed;
    /// @dev Opens that failed on the quote signature: must stay zero, or the suite would test nothing.
    uint256 public signatureFailures;

    constructor(
        PlanBook b,
        TestUSDC u,
        TestStock s,
        TestFeed f,
        address a,
        uint256 key,
        address[3] memory who,
        address[2] memory funders_
    ) {
        book = b;
        usdc = u;
        stock = s;
        feed = f;
        admin = a;
        signerKey = key;
        actors = who;
        funders = funders_;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % 3];
    }

    function openPlan(uint256 seed, uint128 principal, uint16 downBps, uint32 ratePpb, uint16 periods) public {
        PlanBook.Quote memory q = PlanBook.Quote({
            buyer: _actor(seed),
            stock: address(stock),
            principal: uint128(bound(principal, 1e6, 100_000e6)),
            downBps: uint16(bound(downBps, 1000, 9000)),
            ratePpb: uint32(bound(ratePpb, 0, 100_000_000)),
            feeBps: uint16(seed % 3 == 0 ? 0 : bound(seed >> 8, 0, 200)),
            periods: uint16(bound(periods, 1, 6)),
            period: 7 days,
            grace: 2 days,
            expiry: uint64(block.timestamp + 120),
            nonce: nonce++
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, book.hashQuote(q));
        vm.prank(q.buyer);
        try book.openPlan(q, abi.encodePacked(r, s, v), type(uint256).max, 0) returns (uint256 p) {
            planIds.push(p);
            ++opened;
        } catch (bytes memory reason) {
            if (bytes4(reason) == PlanBook.BadSignature.selector) ++signatureFailures;
        }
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

    function settleWithoutPrice(uint256 which) external {
        if (planIds.length == 0) return;
        try book.settleWithoutPrice(planIds[which % planIds.length]) {
            ++settled;
        } catch {}
    }

    function claim(uint256 seed, bool stockToken) external {
        vm.prank(_actor(seed));
        try book.claim(stockToken ? address(stock) : address(usdc), _actor(seed)) {
            ++claimed;
        } catch {}
    }

    function claimFor(uint256 seed, bool stockToken, bool forFunder) external {
        address account = forFunder ? funders[seed % 2] : _actor(seed);
        try book.claimFor(account, stockToken ? address(stock) : address(usdc)) {
            ++claimed;
        } catch {}
    }

    function rotateFunder(uint256 seed) external {
        vm.prank(admin);
        book.setFunder(funders[seed % 2]);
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

    function planCount() external view returns (uint256) {
        return planIds.length;
    }
}

contract InvariantTest is BaseTest {
    Handler internal handler;
    address[3] internal who;
    address[2] internal funders;

    function setUp() public override {
        super.setUp();
        who = [buyer, stranger, makeAddr("third")];
        funders = [funder, makeAddr("second funder")];
        handler = new Handler(book, usdc, stock, feed, admin, SIGNER_KEY, who, funders);
        for (uint256 i; i < 3; ++i) {
            vm.prank(admin);
            usdc.mint(who[i], 100_000_000e6);
            vm.prank(who[i]);
            usdc.approve(address(book), type(uint256).max);
        }
        for (uint256 i; i < 2; ++i) {
            vm.prank(admin);
            usdc.mint(funders[i], 100_000_000e6);
            vm.prank(funders[i]);
            usdc.approve(address(book), type(uint256).max);
        }
        // Every run starts with two open plans, so the invariants never pass on an empty book.
        handler.openPlan(1, 700e6, 3000, 10_000_000, 3);
        handler.openPlan(2, 2_000e6, 5000, 5_000_000, 6);
        require(handler.opened() == 2, "setup plans did not open");
        targetContract(address(handler));
    }

    function _accounts() internal view returns (address[5] memory a) {
        a = [who[0], who[1], who[2], funders[0], funders[1]];
    }

    /// @dev The book holds exactly the USDC it owes: payments and fees not yet claimed. Nothing else stays here.
    function invariant_usdcFullyBacked() public view {
        uint256 owed;
        address[5] memory a = _accounts();
        for (uint256 i; i < a.length; ++i) {
            owed += book.claimable(a[i], address(usdc));
        }
        assertEq(usdc.balanceOf(address(book)), owed);
    }

    /// @dev The book holds exactly the active plans' units plus every stock claim.
    function invariant_stockFullyBacked() public view {
        uint256 owed;
        uint256 n = book.planCount();
        for (uint256 id = 1; id <= n; ++id) {
            PlanBook.Plan memory p = book.getPlan(id);
            if (p.status == PlanBook.Status.Active) owed += p.units;
            else assertEq(p.units, 0);
        }
        address[5] memory a = _accounts();
        for (uint256 i; i < a.length; ++i) {
            owed += book.claimable(a[i], address(stock));
        }
        assertEq(stock.balanceOf(address(book)), owed);
    }

    /// @dev Open principal per stock is the sum of the active plans' balances.
    function invariant_openPrincipalMatchesPlans() public view {
        uint256 sum;
        uint256 n = book.planCount();
        for (uint256 id = 1; id <= n; ++id) {
            PlanBook.Plan memory p = book.getPlan(id);
            if (p.status == PlanBook.Status.Active) sum += p.balance;
        }
        assertEq(book.openPrincipal(address(stock)), sum);
    }

    /// @dev A repaid or settled plan owes nothing.
    function invariant_closedPlansOweNothing() public view {
        uint256 n = book.planCount();
        for (uint256 id = 1; id <= n; ++id) {
            PlanBook.Plan memory p = book.getPlan(id);
            if (p.status != PlanBook.Status.Active) assertEq(p.balance, 0);
            else assertLe(p.balance, p.principal);
        }
    }

    /// @dev Every plan id is listed under its owner, once.
    function invariant_planIdsListed() public view {
        uint256 listed;
        for (uint256 i; i < 3; ++i) {
            uint256[] memory ids = book.planIdsOf(who[i]);
            listed += ids.length;
            for (uint256 j; j < ids.length; ++j) {
                assertEq(book.getPlan(ids[j]).owner, who[i]);
            }
        }
        assertEq(listed, book.planCount());
    }

    /// @dev Quotes signed by the handler always verify, so failed opens are about terms or prices, never the setup.
    function invariant_quotesVerify() public view {
        assertEq(handler.signatureFailures(), 0);
        assertGe(handler.opened(), 2);
    }

    function afterInvariant() public view {
        console2.log("opened", handler.opened(), "paid", handler.paid());
        console2.log("paid off", handler.paidOff(), "settled", handler.settled());
    }
}
