// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {DeployPlanBookMainnet} from "../../script/DeployPlanBookMainnet.s.sol";
import {Closures} from "../../script/Closures.sol";
import {Listings} from "../../script/Listings.sol";
import {PlanBook} from "../../src/PlanBook.sol";
import {AeroMarket} from "../../src/AeroMarket.sol";
import {MarketCalendar} from "../../src/MarketCalendar.sol";
import {ISlipstreamPool} from "../../src/interfaces/IAero.sol";
import {IAggregatorV3} from "../../src/interfaces/IAggregatorV3.sol";

/// @dev Rehearsal of script/DeployPlanBookMainnet.s.sol: runs the script itself on a Base mainnet fork, plays the
///      Safe's part, then opens a real plan on every listed stock.
///      Run with: FORK_TESTS=true forge test --match-path test/fork/DeployPlanBookMainnet.fork.t.sol -vv
///      REHEARSAL_BLOCK=0 forks the latest block instead of the pinned one: do that on deploy day.
contract DeployPlanBookMainnetForkTest is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    AeroMarket internal constant MARKET = AeroMarket(0x2021ccFA97d34149dC2BC07C6F50408f6c267805);

    /// @dev Monday 7 Dec 2026 07:16:50 UTC.
    uint256 internal constant PINNED_BLOCK = 67_187_175;
    uint256 internal constant DEPLOYER_KEY = 0xD3910;
    uint256 internal constant SIGNER_KEY = 0xA11CE;

    PlanBook internal book;
    MarketCalendar internal calendar;
    address internal safe = makeAddr("admin safe");
    address internal funder = makeAddr("treasury safe");
    address internal buyer = makeAddr("buyer");
    bool internal offline;

    function setUp() public {
        if (!vm.envOr("FORK_TESTS", false)) {
            offline = true;
            return;
        }
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        uint256 blockNumber = vm.envOr("REHEARSAL_BLOCK", PINNED_BLOCK);
        if (blockNumber == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blockNumber);

        vm.etch(safe, hex"00"); // stand in for the Safes: the script only needs code at the addresses
        vm.etch(funder, hex"00");
        vm.setEnv("MAINNET_DEPLOYER_KEY", vm.toString(DEPLOYER_KEY));
        vm.setEnv("OWNER_SAFE", vm.toString(safe));
        vm.setEnv("FUNDER_SAFE", vm.toString(funder));
        vm.setEnv("QUOTE_SIGNER", vm.toString(vm.addr(SIGNER_KEY)));
        DeployPlanBookMainnet script = new DeployPlanBookMainnet();
        script.run();
        book = script.book();
        calendar = script.calendar();
    }

    modifier forked() {
        vm.skip(offline);
        _;
    }

    /// @dev The deployer owns both contracts until the Safe accepts; after that it can do nothing.
    function test_handover() public forked {
        address deployer = vm.addr(DEPLOYER_KEY);
        assertEq(book.owner(), deployer);
        assertEq(book.pendingOwner(), safe);
        assertEq(calendar.owner(), deployer);
        assertEq(calendar.pendingOwner(), safe);

        _acceptAsSafe();
        assertEq(book.owner(), safe);
        assertEq(calendar.owner(), safe);
        vm.startPrank(deployer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer));
        book.setQuoteSigner(deployer);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, deployer));
        calendar.removeClosure(0);
        vm.stopPrank();
    }

    function test_config() public forked {
        PlanBook.Terms memory t = book.terms();
        assertEq(t.minPeriods, 1);
        assertEq(t.maxPeriods, 6);
        assertEq(t.minPeriod, 30 days);
        assertEq(t.maxPeriod, 30 days);
        assertEq(t.minGrace, 3 days);
        assertEq(t.maxGrace, 7 days);
        assertEq(t.minRatePpb, 5_000_000);
        assertEq(t.maxRatePpb, 20_000_000);
        assertEq(t.maxFeeBps, 200);
        assertEq(book.quoteSigner(), vm.addr(SIGNER_KEY));
        assertEq(book.funder(), funder);
        assertEq(address(book.usdc()), USDC);
        assertEq(address(book.usdc()), address(MARKET.usdc()), "the market buys with the same USDC");
        assertEq(address(book.oracleRegistry()), address(MARKET.oracleRegistry()), "one registry for both");
        assertEq(address(book.sequencerFeed()), 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433);
        assertEq(address(book.calendar()), address(calendar));

        Closures.Closure[] memory all = Closures.all();
        uint256 withNotice;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start >= block.timestamp + 49 hours) ++withNotice;
        }
        assertGt(withNotice, 0);
        assertEq(calendar.closureCount(), withNotice, "every closure that still has notice is listed");

        Listings.Listing[12] memory ls = Listings.all();
        uint256 listed;
        for (uint256 i; i < 12; ++i) {
            PlanBook.StockConfig memory c = book.stockConfig(ls[i].token);
            uint256 cap = IERC20(USDC).balanceOf(MARKET.routeOf(ls[i].token).pool) / 4;
            if (!ls[i].list || cap < 750e6) {
                assertFalse(c.enabled, ls[i].symbol);
                continue;
            }
            ++listed;
            assertTrue(c.enabled, ls[i].symbol);
            assertEq(address(c.feed), ls[i].feed);
            assertEq(address(c.market), address(MARKET));
            assertEq(c.maxFeedAge, 25 hours);
            assertEq(c.minDownBps, 2500);
            assertEq(c.bandBps, 100);
            assertEq(c.maxPrincipal, 750e6);
            assertEq(c.maxOpen, cap - cap % 1e6);
            console2.log(ls[i].symbol, "cap in USDC", c.maxOpen / 1e6);
        }
        assertGt(listed, 0);
    }

    /// @dev Payments are a month apart on mainnet: a correctly signed quote with any other period cannot open.
    function test_onlyThirtyDayPlansOpen() public forked {
        _goLive();
        PlanBook.Quote memory q = _quote(_firstListed(), 1);
        q.period = 1 hours;
        q.grace = 10 minutes;
        _expectBadTerms(q);
        q.period = 31 days;
        q.grace = 3 days;
        _expectBadTerms(q);
        q.period = 30 days;
        q.grace = 10 minutes;
        _expectBadTerms(q);
        q.grace = 3 days;
        q.periods = 7;
        _expectBadTerms(q);
    }

    /// @dev A real plan on every listed stock at the fork's pool prices: open, pay early, then pay off or walk away.
    function test_planOnEveryListedStock() public forked {
        _goLive();
        while (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 1 hours);

        Listings.Listing[12] memory ls = Listings.all();
        string memory refused;
        uint256 opened;
        for (uint256 i; i < 12; ++i) {
            address stock = ls[i].token;
            if (!book.stockConfig(stock).enabled) continue;
            _nextSecond();
            _freeSecond(MARKET.routeOf(stock).pool);
            _freshFeed(ls[i].feed);
            (, int256 answer,,,) = IAggregatorV3(ls[i].feed).latestRoundData();
            uint256 fair = 200e6 * 1e10 / uint256(answer); // 8-decimal stock and feed

            uint256 id;
            try this.openExternal(_quote(stock, i + 1)) returns (uint256 planId) {
                id = planId;
            } catch (bytes memory err) {
                refused = string.concat(refused, " ", ls[i].symbol);
                console2.log(ls[i].symbol, "refused");
                console2.logBytes(err);
                continue;
            }
            ++opened;
            uint256 units = book.getPlan(id).units;
            assertGe(units, fair * 99 / 100, "never fewer units than the 1% band allows");
            console2.log(ls[i].symbol, "units per 10,000 at the feed price", units * 10_000 / fair);

            vm.startPrank(buyer);
            book.pay(id); // paying early is allowed
            if (opened % 2 == 1) {
                book.payoff(id);
                assertEq(book.claimable(buyer, stock), units, "paid off: every unit is the buyer's");
            } else {
                book.settle(id); // walk away
                assertEq(book.claimable(buyer, stock) + book.claimable(funder, stock), units, "units conserved");
                book.claimFor(funder, stock);
            }
            vm.stopPrank();
            book.claimFor(buyer, stock);
            assertEq(book.openPrincipal(stock), 0);
            assertEq(IERC20(stock).balanceOf(address(book)), 0, "book holds no stock afterwards");
        }
        book.claimFor(funder, USDC);
        assertEq(IERC20(USDC).balanceOf(address(book)), 0, "book holds no USDC afterwards");
        assertGt(opened, 0);
        assertEq(bytes(refused).length, 0, string.concat("could not open at this block:", refused));
    }

    /// @dev External so the test can catch a refusal.
    function openExternal(PlanBook.Quote memory q) external returns (uint256) {
        bytes memory sig = _signed(q);
        vm.prank(buyer);
        return book.openPlan(q, sig, 50e6, 0);
    }

    // ---------------------------------------------------------------- helpers

    function _acceptAsSafe() internal {
        vm.startPrank(safe);
        book.acceptOwnership();
        calendar.acceptOwnership();
        vm.stopPrank();
    }

    /// @dev The Safes' part after the deploy: accept ownership, then give PlanBook the launch allowance.
    function _goLive() internal {
        _acceptAsSafe();
        deal(USDC, funder, 10_000e6);
        deal(USDC, buyer, 10_000e6);
        vm.prank(funder);
        IERC20(USDC).approve(address(book), 10_000e6);
        vm.prank(buyer);
        IERC20(USDC).approve(address(book), type(uint256).max);
    }

    function _firstListed() internal view returns (address) {
        Listings.Listing[12] memory ls = Listings.all();
        for (uint256 i; i < 12; ++i) {
            if (book.stockConfig(ls[i].token).enabled) return ls[i].token;
        }
        revert("nothing listed");
    }

    /// @dev A 200 USDC position, 25% upfront, Pay in 3 at 12% a year.
    function _quote(address stock, uint256 nonce) internal view returns (PlanBook.Quote memory) {
        return PlanBook.Quote({
            buyer: buyer,
            stock: stock,
            principal: 150e6,
            downBps: 2500,
            ratePpb: 9_863_014,
            feeBps: 0,
            periods: 3,
            period: 30 days,
            grace: 3 days,
            expiry: uint64(block.timestamp + 120),
            nonce: nonce
        });
    }

    function _signed(PlanBook.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, book.hashQuote(q));
        return abi.encodePacked(r, s, v);
    }

    function _expectBadTerms(PlanBook.Quote memory q) internal {
        bytes memory sig = _signed(q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.BadTerms.selector);
        book.openPlan(q, sig, 50e6, 0);
    }

    /// @dev Keep the real answer but date it now, so a fork taken outside market hours still prices.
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
}
