// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AeroMarket} from "../../src/AeroMarket.sol";
import {StrikeBook} from "../../src/StrikeBook.sol";
import {MarketCalendar} from "../../src/MarketCalendar.sol";
import {ISlipstreamPool, ISlipstreamRouter, IOracleRegistry} from "../../src/interfaces/IAero.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";

/// @dev Base mainnet fork tests. Run with: FORK_TESTS=true forge test --match-path test/fork/*
///      Optional BASE_RPC_URL (default https://mainnet.base.org) and FORK_BLOCK.
contract AeroMarketForkTest is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address internal constant ORACLE_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;
    address internal constant SEQUENCER = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;

    address internal constant NVDA = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant NVDA_FEED = 0x04689a41629776563E6822F76f2e57D148d28513;
    address internal constant NVDA_POOL = 0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC;
    address internal constant AAPL = 0xb200000000000000000000C2e324d24d7eEcd1fb;

    /// @dev Thursday 26 Nov 2026 16:33:02 UTC.
    uint256 internal constant PINNED_BLOCK = 62_602_036;

    AeroMarket internal market;
    bool internal offline;

    function setUp() public {
        if (!vm.envOr("FORK_TESTS", false)) {
            offline = true;
            return;
        }
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc, vm.envOr("FORK_BLOCK", PINNED_BLOCK));
        market = _deploy(_all12(), _spacings(12, 10));
    }

    modifier forked() {
        vm.skip(offline);
        _;
    }

    // ---------------------------------------------------------------- deployment

    function test_routes_all12() public forked {
        address[] memory s = _all12();
        for (uint256 i; i < s.length; ++i) {
            AeroMarket.Route memory r = market.routeOf(s[i]);
            assertTrue(r.pool != address(0));
            assertEq(r.tickSpacing, 10);
            assertTrue(r.usdcIsToken0);
        }
        assertEq(market.routeOf(NVDA).pool, NVDA_POOL);
    }

    function test_constructor_rejectsLowCardinality() public forked {
        address[] memory s = new address[](1);
        s[0] = NVDA;
        int24[] memory ts = _spacings(1, 1); // the tick-spacing-1 NVDA pool keeps one observation
        vm.expectRevert(abi.encodeWithSelector(AeroMarket.LowCardinality.selector, 0x14251C616cC0Dbba04436c3fBEd901779EFeCB8f, 1));
        new AeroMarket(USDC, ROUTER, ORACLE_REGISTRY, s, ts);
    }

    function test_constructor_rejectsMissingPoolAndDuplicates() public forked {
        address[] memory s = new address[](1);
        s[0] = AAPL;
        vm.expectRevert(abi.encodeWithSelector(AeroMarket.NoPool.selector, AAPL, int24(200)));
        new AeroMarket(USDC, ROUTER, ORACLE_REGISTRY, s, _spacings(1, 200));

        address[] memory d = new address[](2);
        d[0] = AAPL;
        d[1] = AAPL;
        vm.expectRevert(abi.encodeWithSelector(AeroMarket.DuplicateRoute.selector, AAPL));
        new AeroMarket(USDC, ROUTER, ORACLE_REGISTRY, d, _spacings(2, 10));
    }

    // ---------------------------------------------------------------- buying

    function test_buy_nvdaNearChainlink() public forked {
        _freeSecond(NVDA_POOL);
        uint256 fair = _fairUnits(NVDA_FEED, 1000e6);
        _usdc(address(this), 1000e6);
        IERC20(USDC).approve(address(market), 1000e6);
        address to = makeAddr("recipient");
        uint256 units = market.buy(NVDA, 1000e6, fair * 97 / 100, to);
        assertEq(IERC20(NVDA).balanceOf(to), units, "units delivered");
        assertApproxEqRel(units, fair, 0.03e18, "within 3% of Chainlink");
        assertEq(IERC20(USDC).balanceOf(address(market)), 0, "market keeps no USDC");
        assertEq(IERC20(NVDA).balanceOf(address(market)), 0, "market keeps no stock");
        assertEq(IERC20(USDC).allowance(address(market), ROUTER), 0, "router allowance reset");
    }

    function test_buy_minUnitsTooHighReverts() public forked {
        _freeSecond(NVDA_POOL);
        uint256 fair = _fairUnits(NVDA_FEED, 1000e6);
        _usdc(address(this), 1000e6);
        IERC20(USDC).approve(address(market), 1000e6);
        vm.expectRevert();
        market.buy(NVDA, 1000e6, fair * 110 / 100, address(this));
    }

    function test_buy_rejectsSameSecond() public forked {
        _freeSecond(NVDA_POOL);
        _routerSwap(makeAddr("other trader"), 5_000e6); // moves the tick, so the pool records this second
        _usdc(address(this), 100e6);
        IERC20(USDC).approve(address(market), 100e6);
        vm.expectRevert(abi.encodeWithSelector(AeroMarket.PoolBusy.selector, NVDA_POOL));
        market.buy(NVDA, 100e6, 1, address(this));
    }

    function test_buy_rejectsPushedPool() public forked {
        _freeSecond(NVDA_POOL);
        // 150k USDC moved this pool only 49 ticks on 26 Nov (just inside the limit); 400k is well past it.
        _routerSwap(makeAddr("whale"), 400_000e6); // push NVDAc up in the pool
        _nextSecond();
        (, int24 spot,,,,) = ISlipstreamPool(NVDA_POOL).slot0();
        _usdc(address(this), 100e6);
        IERC20(USDC).approve(address(market), 100e6);
        vm.expectPartialRevert(AeroMarket.PoolMoved.selector);
        market.buy(NVDA, 100e6, 1, address(this));
        assertTrue(spot != 0);
    }

    function test_buy_rejectsCorporateActionPause() public forked {
        _freeSecond(NVDA_POOL);
        vm.mockCall(
            ORACLE_REGISTRY, abi.encodeCall(IOracleRegistry.getOracleParams, (NVDA)), abi.encode(uint256(1e18), true)
        );
        vm.expectRevert(abi.encodeWithSelector(AeroMarket.CorporateActionPause.selector, NVDA));
        market.checkBuy(NVDA);
    }

    function test_buy_rejectsUnknownStockAndZero() public forked {
        vm.expectRevert(abi.encodeWithSelector(AeroMarket.UnknownStock.selector, USDC));
        market.buy(USDC, 1e6, 1, address(this));
        vm.expectRevert(AeroMarket.ZeroAmount.selector);
        market.buy(NVDA, 1e6, 0, address(this));
    }

    // ---------------------------------------------------------------- StrikeBook on real pools

    function test_strikeBook_endToEnd() public forked {
        address owner = makeAddr("safe");
        StrikeBook book = new StrikeBook(USDC, SEQUENCER, address(0), owner, 60, 0);
        _freshFeed(NVDA_FEED);
        vm.prank(owner);
        book.setStock(NVDA, true, NVDA_FEED, address(market), 25 hours, 3500, 100, 10_000e6);

        address noteholder = makeAddr("noteholder");
        address buyer = makeAddr("buyer");
        _usdc(noteholder, 10_000e6);
        _usdc(buyer, 10_000e6);
        vm.prank(noteholder);
        IERC20(USDC).approve(address(book), type(uint256).max);
        vm.prank(buyer);
        IERC20(USDC).approve(address(book), type(uint256).max);

        vm.startPrank(noteholder);
        uint256 o1 = book.createOffer(NVDA, 650e6, 3500, 100, 3, 30 days, 5 days);
        uint256 o2 = book.createOffer(NVDA, 650e6, 3500, 100, 3, 30 days, 5 days);
        vm.stopPrank();

        // Plan 1: paid in full, the buyer receives real NVDAc.
        _freeSecond(NVDA_POOL);
        uint256 fair = _fairUnits(NVDA_FEED, 1000e6);
        vm.prank(buyer);
        uint256 p1 = book.openPlan(o1, 350e6, 0);
        uint256 units1 = book.getPlan(p1).units;
        assertGe(units1, fair * 99 / 100, "never fewer units than the 1% band allows");
        // On this block the pool was about 1.2% cheaper than the (holiday-frozen) feed, so more units came back.
        for (uint256 i; i < 3; ++i) {
            vm.prank(buyer);
            book.pay(p1);
        }
        vm.prank(buyer);
        book.claim(NVDA, buyer);
        assertEq(IERC20(NVDA).balanceOf(buyer), units1, "buyer holds the stock");

        // Plan 2: the buyer walks away at once; units split at the Chainlink price.
        _nextSecond();
        _freshFeed(NVDA_FEED);
        vm.prank(buyer);
        uint256 p2 = book.openPlan(o2, 350e6, 0);
        uint256 units2 = book.getPlan(p2).units;
        vm.prank(buyer);
        book.settle(p2);
        uint256 toNote = book.claimable(noteholder, NVDA);
        uint256 toBuyer = book.claimable(buyer, NVDA);
        assertEq(toNote + toBuyer, units2);
        (, int256 answer,,,) = IAggregatorV3(NVDA_FEED).latestRoundData();
        assertApproxEqAbs(toNote * uint256(answer) / 1e10, 656.5e6, 0.01e6, "note gets 650 + 1% in stock");
        vm.prank(noteholder);
        book.claim(NVDA, noteholder);
        assertEq(IERC20(NVDA).balanceOf(noteholder), toNote, "noteholder holds the stock");
        assertEq(IERC20(NVDA).balanceOf(address(book)), toBuyer, "book holds only the buyer's unclaimed units");
    }

    // ---------------------------------------------------------------- the holiday this block falls on

    /// @dev The pinned block is Thanksgiving 2026, 16:33 UTC. The NVDA feed last updated at 00:17 UTC, so it is
    ///      16 hours old and passes the 25-hour limit although the market is shut. Without a calendar a plan opens
    ///      on that frozen price; with Thanksgiving listed, it is refused.
    function test_thanksgiving_calendarBlocksFrozenFeed() public forked {
        uint256 pinned = block.timestamp;
        (,,, uint256 updatedAt,) = IAggregatorV3(NVDA_FEED).latestRoundData();
        assertGt(pinned - updatedAt, 12 hours, "feed frozen for the holiday");
        assertLt(pinned - updatedAt, 25 hours, "but still inside the 25-hour limit");

        address safe = makeAddr("safe");
        vm.warp(pinned - 4 days); // list the closure with notice
        MarketCalendar cal = new MarketCalendar(safe);
        vm.prank(safe);
        cal.addClosure(uint64(1795651200), uint64(1795651200 + 25 hours)); // Thu 26 Nov 00:00 to Fri 01:00 UTC
        vm.warp(pinned);

        StrikeBook plain = new StrikeBook(USDC, SEQUENCER, address(0), safe, 60, 0);
        StrikeBook guarded = new StrikeBook(USDC, SEQUENCER, address(cal), safe, 60, 0);
        address noteholder = makeAddr("noteholder");
        address buyer = makeAddr("buyer");
        _usdc(noteholder, 2_000e6);
        _usdc(buyer, 2_000e6);
        StrikeBook[2] memory books = [plain, guarded];
        uint256[2] memory offers;
        for (uint256 i; i < 2; ++i) {
            vm.prank(safe);
            books[i].setStock(NVDA, true, NVDA_FEED, address(market), 25 hours, 3500, 100, 10_000e6);
            vm.startPrank(noteholder);
            IERC20(USDC).approve(address(books[i]), type(uint256).max);
            offers[i] = books[i].createOffer(NVDA, 650e6, 3500, 100, 3, 30 days, 5 days);
            vm.stopPrank();
            vm.prank(buyer);
            IERC20(USDC).approve(address(books[i]), type(uint256).max);
        }

        assertFalse(plain.marketClosed(pinned));
        assertTrue(guarded.marketClosed(pinned));
        _freeSecond(NVDA_POOL);
        vm.prank(buyer);
        plain.openPlan(offers[0], 350e6, 0); // opens on the frozen holiday price
        vm.prank(buyer);
        vm.expectRevert(StrikeBook.MarketClosed.selector);
        guarded.openPlan(offers[1], 350e6, 0);
    }

    // ---------------------------------------------------------------- helpers

    function _deploy(address[] memory s, int24[] memory ts) internal returns (AeroMarket) {
        return new AeroMarket(USDC, ROUTER, ORACLE_REGISTRY, s, ts);
    }

    function _all12() internal pure returns (address[] memory s) {
        s = new address[](12);
        s[0] = AAPL;
        s[1] = 0xB200000000000000000000Ab99cFa739E253872B; // MSFTc
        s[2] = 0xb200000000000000000000d9192b6B456483C2E8; // AMZNc
        s[3] = 0xb2000000000000000000002D0BA3164cc74f58B7; // GOOGLc
        s[4] = 0xb2000000000000000000008bC8786B856E61707C; // METAc
        s[5] = 0xb2000000000000000000001e800a7f5189430cD0; // TSLAc
        s[6] = NVDA;
        s[7] = 0xb2000000000000000000007b9fcbd005511aCBd5; // SPCXc
        s[8] = 0xB2000000000000000000004AFF16039bA04bdFBc; // INTCc
        s[9] = 0xB20000000000000000000019f6E7C675b73C2e4D; // CRCLc
        s[10] = 0xb2000000000000000000004884b426556b92883d; // MSTRc
        s[11] = 0xb200000000000000000000397293Cb8cda9a10c5; // SNDKc
    }

    function _spacings(uint256 n, int24 ts) internal pure returns (int24[] memory a) {
        a = new int24[](n);
        for (uint256 i; i < n; ++i) a[i] = ts;
    }

    function _usdc(address who, uint256 amount) internal {
        deal(USDC, who, IERC20(USDC).balanceOf(who) + amount);
    }

    function _fairUnits(address feed, uint256 usdcAmount) internal view returns (uint256) {
        (, int256 answer,,,) = IAggregatorV3(feed).latestRoundData();
        return usdcAmount * 1e10 / uint256(answer);
    }

    /// @dev Keep the real answer but date it now (the feed is not updated on a US holiday such as this block's).
    function _freshFeed(address feed) internal {
        (uint80 id, int256 answer,,, uint80 answeredIn) = IAggregatorV3(feed).latestRoundData();
        vm.mockCall(
            feed,
            abi.encodeCall(IAggregatorV3.latestRoundData, ()),
            abi.encode(id, answer, block.timestamp, block.timestamp, answeredIn)
        );
    }

    function _freeSecond(address pool) internal {
        (,, uint16 index,,,) = ISlipstreamPool(pool).slot0();
        (uint32 ts,,,) = ISlipstreamPool(pool).observations(index);
        if (ts == block.timestamp) _nextSecond();
    }

    function _nextSecond() internal {
        vm.warp(block.timestamp + 1);
        vm.roll(block.number + 1);
    }

    function _routerSwap(address trader, uint256 usdcIn) internal {
        _usdc(trader, usdcIn);
        vm.startPrank(trader);
        IERC20(USDC).approve(ROUTER, usdcIn);
        ISlipstreamRouter(ROUTER).exactInputSingle(
            ISlipstreamRouter.ExactInputSingleParams({
                tokenIn: USDC,
                tokenOut: NVDA,
                tickSpacing: 10,
                recipient: trader,
                deadline: block.timestamp,
                amountIn: usdcIn,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            })
        );
        vm.stopPrank();
    }
}
