// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployBasketBookMainnet} from "../../script/DeployBasketBookMainnet.s.sol";
import {BasketBook} from "../../src/BasketBook.sol";
import {AeroMarket} from "../../src/AeroMarket.sol";
import {ISlipstreamPool, ISlipstreamRouter} from "../../src/interfaces/IAero.sol";

/// @dev Rehearsal of script/DeployBasketBookMainnet.s.sol (BasketBook version 2, the keep rule): runs the script
///      itself on a Base mainnet fork, plays the Safe's part, then opens a real $1,000 Big-Tech Five plan through
///      the Aerodrome pools at the live Chainlink prices, pays, stops and claims the real stock tokens. It also
///      opens and stops a $1,000 Mag 7 plan. Prices, market calendar and pools are the live ones, not stand-ins.
///      The stand-ins are the Safe (an address with empty code), the USDC balances and the passing of time.
///      Run with: FORK_TESTS=true forge test --match-path test/fork/DeployBasketBookMainnet.fork.t.sol -vv
///      REHEARSAL_BLOCK=0 forks the latest block instead of the pinned one: do that on deploy day.
contract DeployBasketBookMainnetForkTest is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    /// @dev Friday 11 Dec 2026, 17:22 UTC: the US market is open.
    uint256 internal constant PINNED_BLOCK = 69096752;
    /// @dev Saturday 12 Dec 2026, 05:55 UTC: the feeds last published on Friday, the pools trade on.
    uint256 internal constant SATURDAY_BLOCK = 69322712;
    uint256 internal constant MONDAY_0100 = 1797210000; // 14 Dec 2026, 01:00 UTC
    address internal constant ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    uint256 internal constant DEPLOYER_KEY = 0xD3910;
    uint256 internal constant SIGNER_KEY = 0xA11CE;

    // The pricing line's numbers for a $1,000 Big-Tech Five plan (web/api/_lib/own-pricing.ts).
    uint128 internal constant PRINCIPAL = 750e6;
    uint128 internal constant DOWN = 250e6;
    uint128 internal constant FEE = 49e6;
    uint128 internal constant COUPON_1 = 27_710_000;
    uint128 internal constant COUPON_2 = 18_480_000;
    uint128 internal constant COUPON_3 = 7_390_000;
    uint256 internal constant COUPONS = 53_580_000;
    // The same for a $1,000 Mag 7 plan.
    uint128 internal constant MAG7_FEE = 53e6;
    uint128 internal constant MAG7_COUPON_1 = 30_590_000;
    uint128 internal constant MAG7_COUPON_2 = 20_390_000;
    uint128 internal constant MAG7_COUPON_3 = 8_160_000;
    uint256 internal constant LIMIT = 10_000e6;

    BasketBook internal book;
    DeployBasketBookMainnet internal deployScript;
    address internal safe = makeAddr("admin safe");
    /// @dev LIUM's treasury is the funder at launch: one Safe plays both parts.
    address internal treasury = makeAddr("treasury safe");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");
    bool internal offline;
    uint256 internal nonce;

    function setUp() public {
        if (!vm.envOr("FORK_TESTS", false)) {
            offline = true;
            return;
        }
        _deployAt(vm.envOr("REHEARSAL_BLOCK", PINNED_BLOCK));
    }

    /// @dev Forks Base at `blockNumber` (0: the latest block), runs the deploy script there and does the Safes'
    ///      steps. The weekend tests call it again with a Saturday block.
    function _deployAt(uint256 blockNumber) internal {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        if (blockNumber == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blockNumber);

        vm.etch(safe, hex"00"); // stand in for the Safes: the script only needs code at the addresses
        vm.etch(treasury, hex"00");
        vm.setEnv("MAINNET_DEPLOYER_KEY", vm.toString(DEPLOYER_KEY));
        vm.setEnv("OWNER_SAFE", vm.toString(safe));
        vm.setEnv("FUNDER_SAFE", vm.toString(treasury));
        vm.setEnv("TREASURY_SAFE", vm.toString(treasury));
        vm.setEnv("QUOTE_SIGNER", vm.toString(vm.addr(SIGNER_KEY)));
        deployScript = new DeployBasketBookMainnet();
        deployScript.run();
        book = deployScript.book();

        vm.prank(safe);
        book.acceptOwnership();
        deal(USDC, treasury, LIMIT);
        deal(USDC, buyer, 10_000e6);
        deal(USDC, stranger, 10_000e6);
        vm.prank(treasury);
        IERC20(USDC).approve(address(book), LIMIT);
        vm.prank(buyer);
        IERC20(USDC).approve(address(book), type(uint256).max);
        vm.prank(stranger);
        IERC20(USDC).approve(address(book), type(uint256).max);
    }

    modifier forked() {
        vm.skip(offline);
        _;
    }

    function test_handoverAndBasket() public forked {
        assertEq(book.owner(), safe);
        assertEq(book.funder(), treasury);
        assertEq(book.treasury(), treasury);
        assertEq(book.quoteSigner(), vm.addr(SIGNER_KEY));
        assertEq(book.basketCount(), 2);
        BasketBook.Terms memory t = book.terms();
        assertEq(t.minPeriods, 3);
        assertEq(t.maxPeriods, 3);
        assertEq(t.minGap, 28 days);
        assertEq(t.maxGap, 35 days);
        assertEq(t.minGrace, 0);
        assertEq(t.maxFeeBps, 800);
        assertEq(t.maxCouponBps, 800);

        string[7] memory tickers = ["AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA"];
        _checkBasket(1, "Big-Tech Five", tickers, 5);
        _checkBasket(2, "Mag 7", tickers, 7);
    }

    /// @dev The two batches the script writes for the Safe: take ownership and take version 2's allowance away,
    ///      then allow 250 USDC to this book. Read here field by field; web/scripts/fork-demo.ts sends them from
    ///      the Safe on a fork.
    function test_safeBatches() public forked {
        address one = makeAddr("one safe"); // owner, funder and treasury at once, as on Base
        (string memory first, string memory second) = deployScript.safeBatches(one);
        address old = deployScript.VERSION_2();

        assertEq(vm.parseJsonString(first, ".chainId"), "8453");
        assertEq(vm.parseJsonAddress(first, ".meta.createdFromSafeAddress"), one);
        assertEq(vm.parseJsonKeys(first, ".transactions[0].contractInputsValues").length, 0);
        assertEq(vm.parseJsonAddress(first, ".transactions[0].to"), address(book));
        assertEq(vm.parseJsonString(first, ".transactions[0].contractMethod.name"), "acceptOwnership");
        assertEq(vm.parseJsonAddress(first, ".transactions[1].to"), USDC);
        assertEq(vm.parseJsonString(first, ".transactions[1].contractMethod.name"), "approve");
        assertEq(vm.parseJsonAddress(first, ".transactions[1].contractInputsValues.spender"), old);
        assertEq(vm.parseJsonString(first, ".transactions[1].contractInputsValues.amount"), "0");
        assertFalse(vm.keyExistsJson(first, ".transactions[2]"), "two calls, no more");

        assertEq(vm.parseJsonAddress(second, ".meta.createdFromSafeAddress"), one);
        assertEq(vm.parseJsonAddress(second, ".transactions[0].to"), USDC);
        assertEq(vm.parseJsonString(second, ".transactions[0].contractMethod.name"), "approve");
        assertEq(vm.parseJsonAddress(second, ".transactions[0].contractInputsValues.spender"), address(book));
        assertEq(vm.parseJsonString(second, ".transactions[0].contractInputsValues.amount"), "250000000");
        assertFalse(vm.keyExistsJson(second, ".transactions[1]"), "one call, no more");

        // The address of version 2 is the one its deployment recorded.
        assertEq(vm.parseJsonAddress(vm.readFile("deployed/base-mainnet-basketbook-v2.json"), ".BasketBook"), old);
    }

    /// @dev Basket `id` holds the first `n` of `tickers` at equal weights; the last one takes the rounding remainder.
    function _checkBasket(uint32 id, string memory name, string[7] memory tickers, uint256 n) internal view {
        BasketBook.Basket memory b = book.getBasket(id);
        assertEq(b.name, name);
        assertTrue(b.enabled);
        assertEq(b.legs.length, n);
        assertEq(b.minDownBps, 2500);
        assertEq(b.bandBps, 100);
        assertEq(b.maxPrincipal, 750e6);
        assertEq(b.maxOpen, 1_500e6);
        uint256 weights;
        for (uint256 i; i < n; ++i) {
            assertEq(b.legs[i].weightBps, i == n - 1 ? 10_000 - (10_000 / n) * (n - 1) : 10_000 / n);
            weights += b.legs[i].weightBps;
            assertEq(b.legs[i].stockDecimals, 8);
            assertEq(b.legs[i].feedDecimals, 8);
            // the token is the ticker's Coinbase token and the feed is the Coinbase feed for the same ticker
            assertEq(IERC20Symbol(b.legs[i].stock).symbol(), string.concat(tickers[i], "c"));
            string memory d = IFeedDescription(address(b.legs[i].feed)).description();
            string memory plain = string.concat("Coinbase ", tickers[i]);
            bool ok = keccak256(bytes(d)) == keccak256(bytes(plain))
                || keccak256(bytes(d)) == keccak256(bytes(string.concat(plain, " / USD")));
            assertTrue(ok, d);
            assertTrue(AeroMarket(address(b.legs[i].market)).routeOf(b.legs[i].stock).pool != address(0));
        }
        assertEq(weights, 10_000);
    }

    /// @dev Run after the real deploy and before the funder Safe approves any USDC, against the latest block:
    ///      LIVE_BASKET_BOOK=0x... LIVE_OWNER_SAFE=0x... LIVE_FUNDER_SAFE=0x... LIVE_QUOTE_SIGNER=0x... REHEARSAL_BLOCK=0 FORK_TESTS=true
    ///      forge test --match-test test_liveDeploymentMatchesTheScript -vv
    ///      (LIVE_TREASURY_SAFE defaults to the funder.) Checks that nothing was changed between the deploy and the
    ///      handover: owner, signer, funder, treasury, terms, and the basket's stocks, feeds, markets, weights and
    ///      limits equal a fresh run of the script, and the code is the code this repository builds.
    function test_liveDeploymentMatchesTheScript() public forked {
        address liveAddr = vm.envOr("LIVE_BASKET_BOOK", address(0));
        if (liveAddr == address(0)) return;
        BasketBook live = BasketBook(liveAddr);
        address ownerSafe = vm.envAddress("LIVE_OWNER_SAFE");
        address liveFunder = vm.envAddress("LIVE_FUNDER_SAFE");
        assertTrue(live.owner() == ownerSafe || live.pendingOwner() == ownerSafe, "owner");
        assertEq(live.funder(), liveFunder, "funder");
        assertEq(live.treasury(), vm.envOr("LIVE_TREASURY_SAFE", liveFunder), "treasury");
        assertEq(live.quoteSigner(), vm.envAddress("LIVE_QUOTE_SIGNER"), "signer");
        assertFalse(live.paused());
        assertEq(liveAddr.codehash, address(book).codehash, "code");
        assertEq(address(live.usdc()), USDC);
        assertEq(address(live.calendar()), address(book.calendar()));
        assertEq(address(live.sequencerFeed()), address(book.sequencerFeed()));
        assertEq(address(live.oracleRegistry()), address(book.oracleRegistry()));
        assertEq(keccak256(abi.encode(live.terms())), keccak256(abi.encode(book.terms())), "terms");
        assertEq(live.basketCount(), book.basketCount(), "basket count");
        assertEq(live.planCount(), 0);
        for (uint32 id = 1; id <= book.basketCount(); ++id) {
            assertEq(keccak256(abi.encode(live.getBasket(id))), keccak256(abi.encode(book.getBasket(id))), "basket");
        }
    }

    /// @dev The whole life of a plan under the keep rule, on the real tokens: open $1,000, pay the first
    ///      instalment, miss the second, get stopped. The buyer keeps half of every stock; the rest goes to the
    ///      funder. Everyone claims and the book is left empty.
    function test_openPayStop_keepRule() public forked {
        if (_closed()) return;
        uint256 treasuryBefore = IERC20(USDC).balanceOf(treasury);
        uint256 buyerBefore = IERC20(USDC).balanceOf(buyer);
        uint256 planId = _open();
        BasketBook.Basket memory b = book.getBasket(1);
        uint128[] memory units = book.getPlan(planId).units;

        // Day 0: the buyer paid the down payment and the fee; the Safe put in the principal and the coupons.
        assertEq(buyerBefore - IERC20(USDC).balanceOf(buyer), DOWN + FEE);
        assertEq(treasuryBefore - IERC20(USDC).balanceOf(treasury), PRINCIPAL + COUPONS);
        assertEq(IERC20(USDC).allowance(treasury, address(book)), LIMIT - PRINCIPAL - COUPONS);
        assertEq(IERC20(USDC).balanceOf(address(book)), FEE + COUPONS, "all of the position was spent on stock");
        assertEq(book.claimable(treasury, USDC), FEE);
        uint256 value;
        for (uint256 i; i < 5; ++i) {
            assertGt(units[i], 0);
            assertEq(IERC20(b.legs[i].stock).balanceOf(address(book)), units[i]);
            assertEq(book.claimable(buyer, b.legs[i].stock), uint256(units[i]) / 4, "a quarter is the buyer's at once");
            (, int256 answer,,,) = b.legs[i].feed.latestRoundData();
            value += uint256(units[i]) * uint256(answer) / 1e10;
        }
        console2.log("value of the 1,000 USDC position at the feed prices:", value);
        assertGe(value, 990e6);
        assertLe(value, 1010e6);

        // Day 35: the first instalment. The funder gets it with the first coupon; a second quarter is the buyer's.
        vm.warp(book.nextDue(planId));
        assertEq(book.nextPayment(planId), 250e6);
        vm.prank(buyer);
        book.pay(planId);
        assertEq(book.claimable(treasury, USDC), FEE + 250e6 + COUPON_1);
        for (uint256 i; i < 5; ++i) {
            assertEq(book.claimable(buyer, b.legs[i].stock), uint256(units[i]) / 2);
        }

        // Day 70 passes unpaid. Nobody but the buyer can stop the plan until then; after it, anyone can.
        uint256 at = book.defaultAt(planId);
        vm.warp(at);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, planId, at));
        book.stop(planId);
        vm.warp(at + 1);
        vm.prank(stranger);
        book.stop(planId);

        BasketBook.Plan memory p = book.getPlan(planId);
        assertEq(uint8(p.status), uint8(BasketBook.Status.Stopped));
        assertEq(p.balance, 500e6, "what the buyer did not pay, and does not owe");
        assertEq(book.openPrincipal(1), 0);
        // The coupon of the period the plan stopped in is paid; the last coupon goes back to the treasury.
        assertEq(book.claimable(treasury, USDC), FEE + 250e6 + COUPON_1 + COUPON_2 + COUPON_3);
        assertEq(IERC20(USDC).balanceOf(address(book)), book.claimable(treasury, USDC));

        // Everyone pulls what is theirs: real token transfers.
        for (uint256 i; i < 5; ++i) {
            IERC20 stock = IERC20(b.legs[i].stock);
            uint256 kept = uint256(units[i]) / 2;
            assertEq(book.claimable(treasury, address(stock)), units[i] - kept);
            vm.prank(buyer);
            book.claim(address(stock), buyer);
            book.claimFor(treasury, address(stock));
            assertEq(stock.balanceOf(buyer), kept, "the buyer keeps what was paid for");
            assertEq(stock.balanceOf(treasury), units[i] - kept, "the unpaid units are the funder's");
            assertEq(stock.balanceOf(address(book)), 0);
        }
        book.claimFor(treasury, USDC);
        assertEq(IERC20(USDC).balanceOf(address(book)), 0);
        // The Safe is 500 USDC short in cash, holds the unpaid half of the stock, and keeps the fee.
        assertEq(IERC20(USDC).balanceOf(treasury), treasuryBefore - 500e6 + FEE);
    }

    /// @dev Three payments on time: every unit is the buyer's and the funder has the principal and every coupon.
    function test_payEveryInstalment() public forked {
        if (_closed()) return;
        uint256 treasuryBefore = IERC20(USDC).balanceOf(treasury);
        uint256 planId = _open();
        BasketBook.Basket memory b = book.getBasket(1);
        uint128[] memory units = book.getPlan(planId).units;
        for (uint256 i; i < 3; ++i) {
            vm.warp(book.nextDue(planId));
            vm.prank(i == 1 ? stranger : buyer); // anyone may pay for a plan
            assertEq(book.pay(planId), 250e6);
        }
        assertEq(uint8(book.getPlan(planId).status), uint8(BasketBook.Status.Repaid));
        for (uint256 i; i < 5; ++i) {
            book.claimFor(buyer, b.legs[i].stock);
            assertEq(IERC20(b.legs[i].stock).balanceOf(buyer), units[i]);
            assertEq(IERC20(b.legs[i].stock).balanceOf(address(book)), 0);
        }
        book.claimFor(treasury, USDC);
        assertEq(IERC20(USDC).balanceOf(treasury), treasuryBefore + FEE, "principal and coupons back, plus the fee");
        assertEq(IERC20(USDC).balanceOf(address(book)), 0);
    }

    /// @dev The second basket on the real tokens: a $1,000 Mag 7 plan buys all seven stocks through the pools at
    ///      the live prices. The buyer stops at once and keeps the quarter that the down payment paid for.
    function test_magSeven_openAndStop() public forked {
        if (_closed()) return;
        uint256 treasuryBefore = IERC20(USDC).balanceOf(treasury);
        vm.warp(vm.getBlockTimestamp() + 1);
        BasketBook.Quote memory q = _quote();
        q.basket = 2;
        q.fee = MAG7_FEE;
        (q.coupons[0], q.coupons[1], q.coupons[2]) = (MAG7_COUPON_1, MAG7_COUPON_2, MAG7_COUPON_3);
        bytes memory sig = _sign(q);
        vm.prank(buyer);
        uint256 planId = book.openPlan(q, sig, DOWN + MAG7_FEE);

        BasketBook.Basket memory b = book.getBasket(2);
        uint128[] memory units = book.getPlan(planId).units;
        assertEq(units.length, 7);
        assertEq(book.openPrincipal(2), PRINCIPAL);
        assertEq(book.openPrincipal(1), 0);
        assertEq(
            treasuryBefore - IERC20(USDC).balanceOf(treasury), PRINCIPAL + MAG7_COUPON_1 + MAG7_COUPON_2 + MAG7_COUPON_3
        );
        uint256 value;
        for (uint256 i; i < 7; ++i) {
            assertGt(units[i], 0);
            assertEq(IERC20(b.legs[i].stock).balanceOf(address(book)), units[i]);
            (, int256 answer,,,) = b.legs[i].feed.latestRoundData();
            value += uint256(units[i]) * uint256(answer) / 1e10;
        }
        console2.log("value of the 1,000 USDC Mag 7 position at the feed prices:", value);
        assertGe(value, 990e6);
        assertLe(value, 1010e6);

        vm.prank(buyer);
        book.stop(planId);
        for (uint256 i; i < 7; ++i) {
            assertEq(book.claimable(buyer, b.legs[i].stock), uint256(units[i]) / 4);
            assertEq(book.claimable(treasury, b.legs[i].stock), units[i] - uint256(units[i]) / 4);
        }
        assertEq(book.openPrincipal(2), 0);
    }

    /// @dev Stopping reads no price: the buyer can stop on a Saturday, when the feeds are frozen.
    function test_stopAtTheWeekend() public forked {
        if (_closed()) return;
        uint256 planId = _open();
        vm.warp(1797076800); // Saturday 12 Dec 2026, 12:00 UTC
        assertTrue(book.marketClosed(block.timestamp));

        vm.prank(buyer);
        book.stop(planId);
        BasketBook.Basket memory b = book.getBasket(1);
        uint128[] memory units = book.getPlan(planId).units;
        for (uint256 i; i < 5; ++i) {
            assertEq(book.claimable(buyer, b.legs[i].stock), uint256(units[i]) / 4);
            assertEq(book.claimable(treasury, b.legs[i].stock), units[i] - uint256(units[i]) / 4);
        }
        // Stopped in the first period: its coupon is paid, the other two go back.
        assertEq(book.claimable(treasury, USDC), FEE + COUPONS);
    }

    // ------------------------------------------------------------------ closed hours, on a real Saturday block

    /// @dev A plan opens on a Saturday through the real pools, against the price each feed published on Friday.
    ///      Every stock arrives within the 1% band of that price. On Sunday at noon those prices are older than
    ///      the basket's 25 hours, and a plan still opens.
    function test_weekend_planOpensThroughTheRealPools() public forked {
        _deployAt(SATURDAY_BLOCK);
        assertTrue(book.marketClosed(vm.getBlockTimestamp()));
        uint256 treasuryBefore = IERC20(USDC).balanceOf(treasury);
        uint256 planId = _open();
        assertEq(treasuryBefore - IERC20(USDC).balanceOf(treasury), PRINCIPAL + COUPONS);
        assertEq(IERC20(USDC).balanceOf(address(book)), FEE + COUPONS, "all of the position was spent on stock");

        BasketBook.Basket memory b = book.getBasket(1);
        uint128[] memory units = book.getPlan(planId).units;
        for (uint256 i; i < 5; ++i) {
            (, int256 answer,, uint256 updatedAt,) = b.legs[i].feed.latestRoundData();
            uint256 value = uint256(units[i]) * uint256(answer) / 1e10;
            console2.log(
                IERC20Symbol(b.legs[i].stock).symbol(),
                "official price, seconds old:",
                vm.getBlockTimestamp() - updatedAt
            );
            console2.log("  the 200 USDC put into it, valued at that price:", value);
            assertGe(value, 198e6 - 1, "inside the band");
            assertEq(book.claimable(buyer, b.legs[i].stock), uint256(units[i]) / 4);
        }

        vm.warp(1797076800 + 1 days); // Sunday 13 Dec 2026, 12:00 UTC
        for (uint256 i; i < 5; ++i) {
            (,,, uint256 updatedAt,) = b.legs[i].feed.latestRoundData();
            assertGt(vm.getBlockTimestamp() - updatedAt, 25 hours);
        }
        assertEq(uint8(book.getPlan(_open()).status), uint8(BasketBook.Status.Active));
    }

    /// @dev The price band holds on a Saturday. Somebody buys Apple in its pool until it costs over 1% more than
    ///      on Friday and keeps it there for five minutes, so the pool's own average no longer shows the jump and
    ///      the adapter's check passes. The plan is still refused: the purchase would bring less than 99% of
    ///      what Friday's official price gives.
    function test_weekend_refusedWhenAPoolIsAboveTheBand() public forked {
        _deployAt(SATURDAY_BLOCK);
        BasketBook.Leg memory apple = book.getBasket(1).legs[0];
        AeroMarket.Route memory r = AeroMarket(address(apple.market)).routeOf(apple.stock);
        (, int24 before,,,,) = ISlipstreamPool(r.pool).slot0();

        address whale = makeAddr("whale");
        int256 dearerBy;
        for (uint256 i; i < 40 && dearerBy < 200; ++i) {
            deal(USDC, whale, 100_000e6);
            vm.startPrank(whale);
            IERC20(USDC).approve(ROUTER, 100_000e6);
            ISlipstreamRouter(ROUTER)
                .exactInputSingle(
                    ISlipstreamRouter.ExactInputSingleParams({
                        tokenIn: USDC,
                        tokenOut: apple.stock,
                        tickSpacing: r.tickSpacing,
                        recipient: whale,
                        deadline: vm.getBlockTimestamp(),
                        amountIn: 100_000e6,
                        amountOutMinimum: 0,
                        sqrtPriceLimitX96: 0
                    })
                );
            vm.stopPrank();
            (, int24 spot,,,,) = ISlipstreamPool(r.pool).slot0();
            dearerBy = r.usdcIsToken0 ? int256(before) - int256(spot) : int256(spot) - int256(before);
        }
        assertGe(dearerBy, 200, "Apple is about 2% dearer in its pool");
        vm.warp(vm.getBlockTimestamp() + 301);
        vm.roll(block.number + 1505);
        AeroMarket(address(apple.market)).checkBuy(apple.stock); // the adapter alone would let the purchase through

        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(q);
        vm.prank(buyer);
        vm.expectRevert(bytes("Too little received")); // the pool's router, asked for 99% of the official amount
        book.openPlan(q, sig, DOWN + FEE);
        assertEq(book.planCount(), 0);
    }

    /// @dev Monday 01:00 UTC: the market counts as open again and the basket's 25 hours apply. Friday's prices are
    ///      refused until each feed publishes a new one. One second earlier a plan still opens.
    function test_weekend_mondayReopening_needsANewPrice() public forked {
        _deployAt(SATURDAY_BLOCK);
        (,,, uint256 updatedAt,) = book.getBasket(1).legs[0].feed.latestRoundData();
        vm.warp(MONDAY_0100 - 2);
        _open(); // Monday 00:59:59
        assertTrue(book.marketClosed(vm.getBlockTimestamp()));

        vm.warp(MONDAY_0100);
        assertFalse(book.marketClosed(vm.getBlockTimestamp()));
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.StalePrice.selector, updatedAt));
        book.openPlan(q, sig, DOWN + FEE);
    }

    function _closed() internal view returns (bool closed) {
        closed = book.marketClosed(block.timestamp);
        if (closed) console2.log("market closed at this block: nothing to rehearse");
    }

    function _quote() internal returns (BasketBook.Quote memory q) {
        q.buyer = buyer;
        q.basket = 1;
        q.principal = PRINCIPAL;
        q.downBps = 2500;
        q.fee = FEE;
        q.due = new uint32[](3);
        (q.due[0], q.due[1], q.due[2]) = (35 days, 70 days, 98 days);
        q.coupons = new uint128[](3);
        (q.coupons[0], q.coupons[1], q.coupons[2]) = (COUPON_1, COUPON_2, COUPON_3);
        q.grace = 0;
        q.expiry = uint64(vm.getBlockTimestamp() + 120);
        q.nonce = nonce++;
    }

    function _sign(BasketBook.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, book.hashQuote(q));
        return abi.encodePacked(r, s, v);
    }

    /// @dev AeroMarket refuses a pool whose price already moved in the same second (PoolBusy), so each open here
    ///      gets its own second. On mainnet a buyer who hits this retries.
    function _open() internal returns (uint256) {
        vm.warp(vm.getBlockTimestamp() + 1);
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(q);
        vm.prank(buyer);
        return book.openPlan(q, sig, DOWN + FEE);
    }
}

interface IERC20Symbol {
    function symbol() external view returns (string memory);
}

interface IFeedDescription {
    function description() external view returns (string memory);
}
