// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {OracleMarket} from "../src/testnet/OracleMarket.sol";

/// @dev Shared setup: one test stock at $150 (8 decimals), tUSDC (6), an oracle market and a StrikeBook.
abstract contract BaseTest is Test {
    uint256 internal constant WEDNESDAY_1500 = 1795618800; // 2026-11-25 15:00 UTC
    uint256 internal constant SATURDAY_1200 = 1795867200; // 2026-11-28 12:00 UTC
    uint256 internal constant MONDAY_0030 = 1795998600; // 2026-11-30 00:30 UTC
    uint256 internal constant MONDAY_0130 = 1796002200; // 2026-11-30 01:30 UTC

    int256 internal constant PRICE = 150e8;

    address internal admin = makeAddr("admin");
    address internal maker = makeAddr("maker");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");

    TestUSDC internal usdc;
    TestStock internal stock;
    TestFeed internal feed;
    OracleMarket internal market;
    StrikeBook internal book;

    // default offer terms
    uint128 internal constant PRINCIPAL = 700e6;
    uint16 internal constant DOWN_BPS = 3000;
    uint16 internal constant RATE_BPS = 100;
    uint16 internal constant PERIODS = 3;
    uint32 internal constant PERIOD = 30 days;
    uint32 internal constant GRACE = 5 days;

    function setUp() public virtual {
        vm.warp(WEDNESDAY_1500);
        usdc = new TestUSDC(admin);
        stock = new TestStock("Test NVIDIA", "tNVDAc", admin);
        feed = new TestFeed("tNVDA / USD", admin);
        market = new OracleMarket(address(usdc), admin);
        book = new StrikeBook(address(usdc), address(0), address(0), admin, 60, 0);

        vm.startPrank(admin);
        stock.setMinter(address(market));
        market.list(address(stock), address(feed));
        feed.setAnswer(PRICE);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, 1_000_000e6);
        usdc.mint(maker, 1_000_000e6);
        usdc.mint(buyer, 1_000_000e6);
        usdc.mint(stranger, 1_000_000e6);
        vm.stopPrank();

        vm.prank(maker);
        usdc.approve(address(book), type(uint256).max);
        vm.prank(buyer);
        usdc.approve(address(book), type(uint256).max);
        vm.prank(stranger);
        usdc.approve(address(book), type(uint256).max);
    }

    function _offer() internal returns (uint256) {
        vm.prank(maker);
        return book.createOffer(address(stock), PRINCIPAL, DOWN_BPS, RATE_BPS, PERIODS, PERIOD, GRACE);
    }

    function _open(uint256 offerId) internal returns (uint256) {
        vm.prank(buyer);
        return book.openPlan(offerId, type(uint256).max, 0);
    }

    function _setPrice(int256 p) internal {
        vm.prank(admin);
        feed.setAnswer(p);
    }

    /// @dev Move to `t`, keep the feed fresh, and avoid the weekend window by moving forward to Monday 01:30 UTC.
    function _warpLive(uint256 t) internal {
        if (book.marketClosed(t)) {
            uint256 weekday = (t / 1 days + 3) % 7;
            uint256 daysToMonday = (7 - weekday) % 7;
            t = (t / 1 days + daysToMonday) * 1 days + 90 minutes;
        }
        vm.warp(t);
        (, int256 answer,,,) = feed.latestRoundData();
        _setPrice(answer);
    }
}
