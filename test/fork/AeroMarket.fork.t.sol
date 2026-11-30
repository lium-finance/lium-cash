// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {AeroMarket} from "../../src/AeroMarket.sol";
import {PlanBook} from "../../src/PlanBook.sol";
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
        vm.expectRevert(
            abi.encodeWithSelector(AeroMarket.LowCardinality.selector, 0x14251C616cC0Dbba04436c3fBEd901779EFeCB8f, 1)
        );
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

    // ---------------------------------------------------------------- PlanBook on real pools

    uint256 internal constant SIGNER_KEY = 0xA11CE;

    function _planBook(address owner, address calendar, address funder) internal returns (PlanBook book) {
        PlanBook.Terms memory t = PlanBook.Terms({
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
        book = new PlanBook(USDC, SEQUENCER, calendar, ORACLE_REGISTRY, owner, vm.addr(SIGNER_KEY), funder, t);
    }

    /// @dev The launch quote: $1,000 of NVIDIA, 35% down, Pay in 3 at 12% a year.
    function _launchQuote(address buyer, uint256 nonce) internal view returns (PlanBook.Quote memory) {
        return PlanBook.Quote({
            buyer: buyer,
            stock: NVDA,
            principal: 650e6,
            downBps: 3500,
            ratePpb: 9_863_014,
            feeBps: 0,
            periods: 3,
            period: 30 days,
            grace: 3 days,
            expiry: uint64(block.timestamp + 120),
            nonce: nonce
        });
    }

    function _signed(PlanBook book, PlanBook.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, book.hashQuote(q));
        return abi.encodePacked(r, s, v);
    }

    address internal safeOwner = makeAddr("safe");
    address internal treasury = makeAddr("treasury");
    address internal planBuyer = makeAddr("buyer");

    /// @dev A PlanBook funded by `treasury` with NVDA listed, and the buyer's approval in place.
    function _fundedBook(address calendar, uint128 maxOpen) internal returns (PlanBook book) {
        book = _planBook(safeOwner, calendar, treasury);
        _freshFeed(NVDA_FEED);
        vm.prank(safeOwner);
        book.setStock(NVDA, true, NVDA_FEED, address(market), 25 hours, 2500, 100, 1_000e6, maxOpen);
        _usdc(treasury, 10_000e6);
        _usdc(planBuyer, 10_000e6);
        vm.prank(treasury);
        IERC20(USDC).approve(address(book), 10_000e6); // the treasury's allowance is the launch limit
        vm.prank(planBuyer);
        IERC20(USDC).approve(address(book), type(uint256).max);
    }

    /// @dev Open the launch quote for the buyer in a fresh second, with the feed dated now.
    function _openLaunch(PlanBook book, uint256 nonce) internal returns (uint256) {
        _nextSecond();
        _freeSecond(NVDA_POOL);
        _freshFeed(NVDA_FEED);
        PlanBook.Quote memory q = _launchQuote(planBuyer, nonce);
        bytes memory sig = _signed(book, q);
        vm.prank(planBuyer);
        return book.openPlan(q, sig, 350e6, 0);
    }

    function test_planBook_endToEnd() public forked {
        PlanBook book = _fundedBook(address(0), 1_300e6);

        // Plan 1: paid in full, the buyer receives real NVDAc.
        uint256 fair = _fairUnits(NVDA_FEED, 1000e6);
        uint256 p1 = _openLaunch(book, 1);
        uint256 units1 = book.getPlan(p1).units;
        assertGe(units1, fair * 99 / 100, "never fewer units than the 1% band allows");
        assertEq(book.openPrincipal(NVDA), 650e6);
        for (uint256 i; i < 3; ++i) {
            vm.prank(planBuyer);
            book.pay(p1);
        }
        vm.prank(makeAddr("keeper"));
        book.claimFor(planBuyer, NVDA);
        assertEq(IERC20(NVDA).balanceOf(planBuyer), units1, "buyer holds the stock");
        assertEq(book.openPrincipal(NVDA), 0);

        // Plan 2: the buyer walks away at once; units split at the Chainlink price.
        uint256 p2 = _openLaunch(book, 2);
        uint256 units2 = book.getPlan(p2).units;
        vm.prank(planBuyer);
        book.settle(p2);
        uint256 toFunder = book.claimable(treasury, NVDA);
        assertEq(toFunder + book.claimable(planBuyer, NVDA), units2);
        (, int256 answer,,,) = IAggregatorV3(NVDA_FEED).latestRoundData();
        assertApproxEqAbs(toFunder * uint256(answer) / 1e10, 656.41e6, 0.01e6, "funder gets 650 + one period in stock");

        // Plan 3: the treasury's NVDAc counts against the 1,300 cap, so a third 650 plan is refused.
        vm.expectPartialRevert(PlanBook.CapExceeded.selector);
        this.openLaunchExternal(book, 3);

        vm.startPrank(makeAddr("keeper"));
        book.claimFor(treasury, NVDA);
        book.claimFor(treasury, USDC);
        vm.stopPrank();
        assertEq(IERC20(NVDA).balanceOf(treasury), toFunder, "treasury holds the stock");
        assertEq(IERC20(NVDA).balanceOf(address(book)), units2 - toFunder, "book holds only the buyer's units");
        assertGt(IERC20(USDC).balanceOf(treasury), 10_000e6 - 1_300e6, "repayments swept to the treasury");
    }

    /// @dev External so a test can expect its revert.
    function openLaunchExternal(PlanBook book, uint256 nonce) external returns (uint256) {
        return _openLaunch(book, nonce);
    }

    function test_planBook_payoffAndDefaultSettle() public forked {
        PlanBook book = _fundedBook(address(0), 10_000e6);

        // Pay off after one payment: the buyer gets every unit.
        uint256 p1 = _openLaunch(book, 1);
        uint256 units1 = book.getPlan(p1).units;
        vm.startPrank(planBuyer);
        book.pay(p1);
        book.payoff(p1);
        vm.stopPrank();
        assertEq(book.claimable(planBuyer, NVDA), units1, "paid off: all units to the buyer");

        // Default: nothing paid; after the due date and 3 days' grace anyone settles at the Chainlink price.
        uint256 p2 = _openLaunch(book, 2);
        uint256 units2 = book.getPlan(p2).units;
        vm.warp(book.defaultAt(p2) + 1); // a Tuesday, 33 days on
        _freshFeed(NVDA_FEED);
        vm.prank(makeAddr("keeper"));
        book.settle(p2);
        uint256 toFunder = book.claimable(treasury, NVDA);
        assertEq(toFunder + book.claimable(planBuyer, NVDA) - units1, units2, "units conserved");
        (, int256 answer,,,) = IAggregatorV3(NVDA_FEED).latestRoundData();
        assertApproxEqAbs(toFunder * uint256(answer) / 1e10, 656.41e6, 0.01e6, "funder gets 650 + one period in stock");
        assertEq(book.openPrincipal(NVDA), 0);
    }

    /// @dev Real USDC on Base (FiatToken) accepts the EIP-2612 permit PlanBook applies, so the buyer never approves.
    function test_planBook_openWithRealUsdcPermit() public forked {
        PlanBook book = _fundedBook(address(0), 10_000e6);
        (address pb, uint256 key) = makeAddrAndKey("permit buyer");
        _usdc(pb, 1_000e6);
        _nextSecond();
        _freeSecond(NVDA_POOL);
        _freshFeed(NVDA_FEED);
        PlanBook.Quote memory q = _launchQuote(pb, 1);
        bytes memory sig = _signed(book, q);
        PlanBook.Permit memory pm = _realPermit(key, pb, address(book), 350e6);
        vm.prank(pb);
        uint256 p = book.openPlanWithPermit(q, sig, 350e6, 0, pm);
        assertEq(book.getPlan(p).owner, pb);
        assertEq(IERC20(USDC).balanceOf(pb), 650e6, "paid the down payment without an approve");
        assertEq(IERC20(USDC).allowance(pb, address(book)), 0);
    }

    function _realPermit(uint256 key, address owner, address spender, uint256 value)
        internal
        view
        returns (PlanBook.Permit memory pm)
    {
        IERC20Permit token = IERC20Permit(USDC);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                spender,
                value,
                token.nonces(owner),
                deadline
            )
        );
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(key, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)));
        pm = PlanBook.Permit({value: value, deadline: deadline, v: v, r: r, s: s});
    }

    function test_planBook_corporateActionBlocksWalkAway() public forked {
        PlanBook book = _fundedBook(address(0), 10_000e6);
        uint256 p = _openLaunch(book, 1);
        vm.mockCall(
            ORACLE_REGISTRY, abi.encodeCall(IOracleRegistry.getOracleParams, (NVDA)), abi.encode(uint256(1e18), true)
        );
        vm.prank(planBuyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.CorporateActionPause.selector, NVDA));
        book.settle(p);
        vm.prank(planBuyer);
        book.pay(p); // paying needs no price
        assertEq(book.getPlan(p).paid, 1);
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

        address funder = makeAddr("treasury");
        address buyer = makeAddr("buyer");
        PlanBook plain = _planBook(safe, address(0), funder);
        PlanBook guarded = _planBook(safe, address(cal), funder);
        _usdc(funder, 2_000e6);
        _usdc(buyer, 2_000e6);
        PlanBook[2] memory books = [plain, guarded];
        for (uint256 i; i < 2; ++i) {
            vm.prank(safe);
            books[i].setStock(NVDA, true, NVDA_FEED, address(market), 25 hours, 2500, 100, 1_000e6, 10_000e6);
            vm.prank(funder);
            IERC20(USDC).approve(address(books[i]), type(uint256).max);
            vm.prank(buyer);
            IERC20(USDC).approve(address(books[i]), type(uint256).max);
        }

        assertFalse(plain.marketClosed(pinned));
        assertTrue(guarded.marketClosed(pinned));
        _freeSecond(NVDA_POOL);
        PlanBook.Quote memory q = _launchQuote(buyer, 1);
        bytes memory sig = _signed(plain, q);
        vm.prank(buyer);
        plain.openPlan(q, sig, 350e6, 0); // opens on the frozen holiday price
        bytes memory sig2 = _signed(guarded, q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.MarketClosed.selector);
        guarded.openPlan(q, sig2, 350e6, 0);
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
        for (uint256 i; i < n; ++i) {
            a[i] = ts;
        }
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
        ISlipstreamRouter(ROUTER)
            .exactInputSingle(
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
