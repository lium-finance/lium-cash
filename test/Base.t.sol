// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PlanBook} from "../src/PlanBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {OracleMarket} from "../src/testnet/OracleMarket.sol";
import {MockOracleRegistry} from "./mocks/MockOracleRegistry.sol";

/// @dev Shared setup: one test stock at $150 (8 decimals), tUSDC (6), an oracle market, a mock oracle registry, a
///      funder with USDC approved, a quote signer, and a PlanBook with a wide term envelope.
abstract contract BaseTest is Test {
    uint256 internal constant WEDNESDAY_1500 = 1795618800; // 2026-11-25 15:00 UTC
    uint256 internal constant SATURDAY_1200 = 1795867200; // 2026-11-28 12:00 UTC
    uint256 internal constant MONDAY_0030 = 1795998600; // 2026-11-30 00:30 UTC
    uint256 internal constant MONDAY_0130 = 1796002200; // 2026-11-30 01:30 UTC

    int256 internal constant PRICE = 150e8;

    uint256 internal constant SIGNER_KEY = 0xA11CE;
    address internal signer = vm.addr(SIGNER_KEY);
    address internal admin = makeAddr("admin");
    address internal funder = makeAddr("funder");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");

    TestUSDC internal usdc;
    TestStock internal stock;
    TestFeed internal feed;
    OracleMarket internal market;
    MockOracleRegistry internal registry;
    PlanBook internal book;

    // default plan terms
    uint128 internal constant PRINCIPAL = 700e6;
    uint16 internal constant DOWN_BPS = 3000;
    uint32 internal constant RATE_PPB = 10_000_000; // 1% a period
    uint16 internal constant PERIODS = 3;
    uint32 internal constant PERIOD = 30 days;
    uint32 internal constant GRACE = 5 days;
    uint128 internal constant MAX_PRINCIPAL = 1_000_000e6;
    uint128 internal constant MAX_OPEN = type(uint128).max;

    uint256 internal nextNonce;

    function setUp() public virtual {
        vm.warp(WEDNESDAY_1500);
        usdc = new TestUSDC(admin);
        stock = new TestStock("Test NVIDIA", "tNVDAc", admin);
        feed = new TestFeed("tNVDA / USD", admin);
        market = new OracleMarket(address(usdc), admin);
        registry = new MockOracleRegistry();
        book = _newBook(address(0), address(0));

        vm.startPrank(admin);
        stock.setMinter(address(market));
        market.list(address(stock), address(feed));
        feed.setAnswer(PRICE);
        book.setStock(
            address(stock), true, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN
        );
        usdc.mint(funder, 100_000_000e6);
        usdc.mint(buyer, 1_000_000e6);
        usdc.mint(stranger, 1_000_000e6);
        vm.stopPrank();

        _approveAll(address(book));
    }

    /// @dev A wide envelope so every existing scenario fits; the production envelope is tested on its own.
    function _wideTerms() internal pure returns (PlanBook.Terms memory) {
        return PlanBook.Terms({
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
    }

    /// @dev The launch envelope: 1-6 periods of exactly 30 days, grace 3-7 days, 0.5-2% a period, fee up to 2%.
    function _productionTerms() internal pure returns (PlanBook.Terms memory) {
        return PlanBook.Terms({
            minPeriods: 1,
            maxPeriods: 6,
            minPeriod: 30 days,
            maxPeriod: 30 days,
            minGrace: 3 days,
            maxGrace: 7 days,
            minRatePpb: 5_000_000,
            maxRatePpb: 20_000_000,
            maxFeeBps: 200
        });
    }

    function _newBook(address sequencer, address calendar) internal returns (PlanBook) {
        return new PlanBook(address(usdc), sequencer, calendar, address(registry), admin, signer, funder, _wideTerms());
    }

    function _approveAll(address spender) internal {
        vm.prank(funder);
        usdc.approve(spender, type(uint256).max);
        vm.prank(buyer);
        usdc.approve(spender, type(uint256).max);
        vm.prank(stranger);
        usdc.approve(spender, type(uint256).max);
    }

    /// @dev The default quote for `buyer`, with a fresh nonce and a 120-second expiry.
    function _quote() internal returns (PlanBook.Quote memory) {
        return _quoteFor(buyer, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE);
    }

    function _quoteFor(
        address who,
        uint128 principal,
        uint16 downBps,
        uint32 ratePpb,
        uint16 periods,
        uint32 period,
        uint32 grace
    ) internal returns (PlanBook.Quote memory) {
        return PlanBook.Quote({
            buyer: who,
            stock: address(stock),
            principal: principal,
            downBps: downBps,
            ratePpb: ratePpb,
            feeBps: 0,
            periods: periods,
            period: period,
            grace: grace,
            expiry: uint64(block.timestamp + 120),
            nonce: nextNonce++
        });
    }

    function _sign(PlanBook b, PlanBook.Quote memory q) internal view returns (bytes memory) {
        return _signWith(SIGNER_KEY, b, q);
    }

    function _signWith(uint256 key, PlanBook b, PlanBook.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, b.hashQuote(q));
        return abi.encodePacked(r, s, v);
    }

    /// @dev Open the default plan as `buyer`.
    function _open() internal returns (uint256) {
        return _openQuote(book, _quote());
    }

    function _openQuote(PlanBook b, PlanBook.Quote memory q) internal returns (uint256) {
        bytes memory sig = _sign(b, q);
        vm.prank(q.buyer);
        return b.openPlan(q, sig, type(uint256).max, 0);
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
