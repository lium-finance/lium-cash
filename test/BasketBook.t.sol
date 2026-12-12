// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, stdError} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {BasketBook} from "../src/BasketBook.sol";
import {IAggregatorV3} from "../src/interfaces/IAggregatorV3.sol";
import {IMarketCalendar} from "../src/interfaces/IMarketCalendar.sol";
import {IStockMarket} from "../src/interfaces/IStockMarket.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {OracleMarket} from "../src/testnet/OracleMarket.sol";
import {MockOracleRegistry} from "./mocks/MockOracleRegistry.sol";

/// @dev A market that ignores `minUnits`: it mints the share `unitsBps` of the units the feed price gives and pulls
///      the share `spendBps` of `usdcIn`.
contract LooseMarket is IStockMarket {
    IERC20 public immutable usdc;
    IAggregatorV3 public immutable feed;
    uint256 public unitsBps = 10_000;
    uint256 public spendBps = 10_000;

    constructor(IERC20 usdc_, IAggregatorV3 feed_) {
        usdc = usdc_;
        feed = feed_;
    }

    function set(uint256 unitsBps_, uint256 spendBps_) external {
        unitsBps = unitsBps_;
        spendBps = spendBps_;
    }

    function buy(address stock, uint256 usdcIn, uint256, address recipient) external returns (uint256 units) {
        require(usdc.transferFrom(msg.sender, address(this), usdcIn * spendBps / 10_000), "pull failed");
        (, int256 price,,,) = feed.latestRoundData();
        units = (usdcIn * 1e10 / uint256(price)) * unitsBps / 10_000;
        TestStock(stock).mint(recipient, units);
    }
}

/// @dev A market calendar with one closure [from, to).
contract OneClosure is IMarketCalendar {
    uint256 public from;
    uint256 public to;

    function set(uint256 from_, uint256 to_) external {
        from = from_;
        to = to_;
    }

    function isClosed(uint256 t) external view returns (bool) {
        return t >= from && t < to;
    }
}

/// @dev A market that sells nothing: when asked to buy it calls the book back with `data` and passes on the
///      failure.
contract ReentrantMarket is IStockMarket {
    address public immutable book;
    bytes public data;

    constructor(address book_) {
        book = book_;
    }

    function set(bytes calldata data_) external {
        data = data_;
    }

    function buy(address, uint256, uint256, address) external returns (uint256) {
        (bool ok, bytes memory err) = book.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(err, 0x20), mload(err))
            }
        }
        return 0;
    }
}

/// @dev A contract wallet (ERC-1271): a signature is good when `holder` made it.
contract WalletSigner {
    address public immutable holder;

    constructor(address holder_) {
        holder = holder_;
    }

    function isValidSignature(bytes32 hash, bytes calldata sig) external view returns (bytes4) {
        return ECDSA.recover(hash, sig) == holder ? this.isValidSignature.selector : bytes4(0);
    }
}

/// @dev Shared setup. One basket of three test stocks at $150, $400 and $20, weighted 50 / 30 / 20, filled at the
///      oracle price by the test market. A funder, a treasury, a buyer and a stranger, each with USDC approved.
///      The default plan is the research row: a $1,000 position with 25% down (the funder puts in $750), a $33 fee,
///      three instalments due 35, 70 and 98 days after the start, and a coupon for each of them.
abstract contract BasketBookBase is Test {
    uint256 internal constant WEDNESDAY_1500 = 1795618800; // 2026-11-25 15:00 UTC
    uint256 internal constant FRIDAY_2000 = 1795809600; // 2026-11-27 20:00 UTC: the last prices before the weekend
    uint256 internal constant SATURDAY_1200 = 1795867200; // 2026-11-28 12:00 UTC
    uint256 internal constant MONDAY_0030 = 1795998600; // 2026-11-30 00:30 UTC
    uint256 internal constant SIGNER_KEY = 0xA11CE;
    uint256 internal constant MAX = type(uint256).max;
    /// @dev USDC every account starts with.
    uint256 internal constant MINTED = 100_000_000e6;

    address internal signer = vm.addr(SIGNER_KEY);
    address internal admin = makeAddr("admin");
    address internal funder = makeAddr("funder");
    address internal treasury = makeAddr("treasury");
    address internal buyer = makeAddr("buyer");
    address internal stranger = makeAddr("stranger");

    TestUSDC internal usdc;
    OracleMarket internal market;
    MockOracleRegistry internal registry;
    BasketBook internal book;
    TestStock[3] internal stocks;
    TestFeed[3] internal feeds;
    int256[3] internal prices = [int256(150e8), 400e8, 20e8];
    uint16[3] internal weights = [5000, 3000, 2000];
    uint32 internal basket;

    uint128 internal constant PRINCIPAL = 750e6;
    uint16 internal constant DOWN_BPS = 2500;
    uint256 internal constant DOWN = 250e6;
    uint256 internal constant NOTIONAL = 1000e6;
    uint128 internal constant FEE = 33e6;
    uint256 internal constant INSTALMENT = 250e6;
    uint32 internal constant GRACE = 5 days;
    uint128 internal constant MAX_PRINCIPAL = 1_000_000e6;
    /// @dev The default plan's coupons, and their sum.
    uint128[3] internal coupon = [uint128(17_670_000), 11_780_000, 4_710_000];
    uint256 internal constant COUPONS = 34_160_000;
    /// @dev Units the default $1,000 position buys: $500 at $150, $300 at $400 and $200 at $20 (8 decimals).
    uint256[3] internal bought = [uint256(333_333_333), 75_000_000, 1_000_000_000];

    uint256 internal nextNonce;

    function setUp() public virtual {
        vm.warp(WEDNESDAY_1500);
        usdc = new TestUSDC(admin);
        market = new OracleMarket(address(usdc), admin);
        registry = new MockOracleRegistry();
        string[3] memory names = ["tAAAc", "tBBBc", "tCCCc"];
        address[4] memory who = [funder, treasury, buyer, stranger];
        vm.startPrank(admin);
        for (uint256 i; i < 3; ++i) {
            stocks[i] = new TestStock(names[i], names[i], admin);
            feeds[i] = new TestFeed(names[i], admin);
            stocks[i].setMinter(address(market));
            market.list(address(stocks[i]), address(feeds[i]));
            feeds[i].setAnswer(prices[i]);
        }
        for (uint256 i; i < 4; ++i) {
            usdc.mint(who[i], MINTED);
        }
        vm.stopPrank();
        book = _newBook(address(0), address(0), funder, treasury);
        basket = 1;
    }

    // ------------------------------------------------------------------ helpers: books and baskets

    /// @dev A wide envelope so every scenario fits; narrower ones are set by the tests that check the limits.
    function _wideTerms() internal pure returns (BasketBook.Terms memory) {
        return BasketBook.Terms({
            minPeriods: 1,
            maxPeriods: 24,
            minGap: 60,
            maxGap: 366 days,
            minGrace: 0,
            maxGrace: 30 days,
            maxFeeBps: 1000,
            maxCouponBps: 1000
        });
    }

    /// @dev A book with the three-stock basket as its basket 1 and every account's USDC approved.
    function _newBook(address sequencer, address calendar, address funder_, address treasury_)
        internal
        returns (BasketBook b)
    {
        b = new BasketBook(
            address(usdc), sequencer, calendar, address(registry), admin, signer, funder_, treasury_, _wideTerms()
        );
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        vm.prank(admin);
        uint32 id = b.addBasket("Test Three", s, f, m, w, 25 hours, 2500, 100, MAX_PRINCIPAL, type(uint128).max);
        assertEq(id, 1);
        address[6] memory who = [funder, treasury, buyer, stranger, funder_, treasury_];
        for (uint256 i; i < 6; ++i) {
            vm.prank(who[i]);
            usdc.approve(address(b), MAX);
        }
    }

    function _legs()
        internal
        view
        returns (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w)
    {
        s = new address[](3);
        f = new address[](3);
        m = new address[](3);
        w = new uint16[](3);
        for (uint256 i; i < 3; ++i) {
            s[i] = address(stocks[i]);
            f[i] = address(feeds[i]);
            m[i] = address(market);
            w[i] = weights[i];
        }
    }

    // ------------------------------------------------------------------ helpers: quotes

    function _due3() internal pure returns (uint32[] memory d) {
        return _dueOf(35 days, 70 days, 98 days);
    }

    function _dueOf(uint256 a, uint256 b, uint256 c) internal pure returns (uint32[] memory d) {
        d = new uint32[](3);
        (d[0], d[1], d[2]) = (uint32(a), uint32(b), uint32(c));
    }

    /// @dev `n` dates, `gap` apart.
    function _dueEvery(uint256 n, uint256 gap) internal pure returns (uint32[] memory d) {
        d = new uint32[](n);
        for (uint256 i; i < n; ++i) {
            d[i] = uint32((i + 1) * gap);
        }
    }

    function _coupons3() internal view returns (uint128[] memory) {
        return _couponsOf(coupon[0], coupon[1], coupon[2]);
    }

    function _couponsOf(uint256 a, uint256 b, uint256 c) internal pure returns (uint128[] memory r) {
        r = new uint128[](3);
        (r[0], r[1], r[2]) = (uint128(a), uint128(b), uint128(c));
    }

    /// @dev The default quote for `buyer`, with a fresh nonce and a 120-second expiry.
    function _quote() internal returns (BasketBook.Quote memory) {
        return _quoteOf(PRINCIPAL, DOWN_BPS, FEE, _due3(), _coupons3(), GRACE);
    }

    /// @dev A quote with no fee and no coupons and `periods` dates 30 days apart, so that only the value under test
    ///      can break the terms.
    function _plainQuote(uint256 principal, uint256 downBps, uint256 periods)
        internal
        returns (BasketBook.Quote memory)
    {
        return _quoteOf(
            uint128(principal), uint16(downBps), 0, _dueEvery(periods, 30 days), new uint128[](periods), GRACE
        );
    }

    function _quoteOf(
        uint128 principal,
        uint16 downBps,
        uint128 fee,
        uint32[] memory due,
        uint128[] memory coupons,
        uint32 grace
    ) internal returns (BasketBook.Quote memory) {
        return BasketBook.Quote({
            buyer: buyer,
            basket: basket,
            principal: principal,
            downBps: downBps,
            fee: fee,
            due: due,
            coupons: coupons,
            grace: grace,
            expiry: uint64(vm.getBlockTimestamp() + 120),
            nonce: nextNonce++
        });
    }

    function _sign(BasketBook b, BasketBook.Quote memory q) internal view returns (bytes memory) {
        return _signWith(SIGNER_KEY, b, q);
    }

    function _signWith(uint256 key, BasketBook b, BasketBook.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, b.hashQuote(q));
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------------ helpers: actions

    /// @dev Sign `q` for `b` and open it as its buyer.
    function _openOn(BasketBook b, BasketBook.Quote memory q) internal returns (uint256) {
        bytes memory sig = _sign(b, q);
        vm.prank(q.buyer);
        return b.openPlan(q, sig, MAX);
    }

    function _openQuote(BasketBook.Quote memory q) internal returns (uint256) {
        return _openOn(book, q);
    }

    /// @dev Open the default plan as `buyer`.
    function _open() internal returns (uint256) {
        return _openQuote(_quote());
    }

    /// @dev Sign `q` for `b` and expect opening it to revert with exactly `err`. The signature is made first: any
    ///      call to the book between `expectRevert` and `openPlan` would take the expectation.
    function _expectOpenRevertOn(BasketBook b, BasketBook.Quote memory q, bytes memory err) internal {
        bytes memory sig = _sign(b, q);
        vm.expectRevert(err);
        vm.prank(q.buyer);
        b.openPlan(q, sig, MAX);
    }

    function _expectOpenRevert(BasketBook.Quote memory q, bytes memory err) internal {
        _expectOpenRevertOn(book, q, err);
    }

    function _expectOpenRevert(BasketBook.Quote memory q, bytes4 err) internal {
        _expectOpenRevertOn(book, q, abi.encodeWithSelector(err));
    }

    function _pay(uint256 id) internal returns (uint256) {
        vm.prank(buyer);
        return book.pay(id);
    }

    function _setPrice(uint256 i, int256 p) internal {
        vm.prank(admin);
        feeds[i].setAnswer(p);
    }

    /// @dev Give every feed a fresh timestamp at its usual price.
    function _refreshFeeds() internal {
        for (uint256 i; i < 3; ++i) {
            _setPrice(i, prices[i]);
        }
    }

    // ------------------------------------------------------------------ helpers: reading and checking

    /// @dev USDC `who` can claim.
    function _owed(address who) internal view returns (uint256) {
        return book.claimable(who, address(usdc));
    }

    /// @dev Units of stock `i` that `who` can claim.
    function _owedUnits(address who, uint256 i) internal view returns (uint256) {
        return book.claimable(who, address(stocks[i]));
    }

    function _assertOwedUnits(address who, uint256 a, uint256 b, uint256 c) internal view {
        assertEq(_owedUnits(who, 0), a, "units of the first stock");
        assertEq(_owedUnits(who, 1), b, "units of the second stock");
        assertEq(_owedUnits(who, 2), c, "units of the third stock");
    }

    /// @dev The units a position of `notional` buys: by weight, the last stock taking the remainder, each at its
    ///      feed price rounded down.
    function _unitsBought(uint256 notional) internal view returns (uint256[3] memory units) {
        uint256 left = notional;
        for (uint256 i; i < 3; ++i) {
            uint256 part = i == 2 ? left : notional * weights[i] / 10_000;
            left -= part;
            units[i] = part * 1e10 / uint256(prices[i]); // 6 + 8 + 8 decimals
        }
    }

    function _status(uint256 id) internal view returns (BasketBook.Status) {
        return book.getPlan(id).status;
    }

    function _assertStatus(uint256 id, BasketBook.Status expected) internal view {
        assertEq(uint8(_status(id)), uint8(expected), "status");
    }
}

contract BasketBookOpenTest is BasketBookBase {
    // ------------------------------------------------------------------ open

    function test_open_moneyFlows() public {
        _open();
        assertEq(MINTED - usdc.balanceOf(funder), PRINCIPAL, "the funder puts in the principal");
        assertEq(MINTED - usdc.balanceOf(treasury), COUPONS, "the treasury puts in the coupons");
        assertEq(MINTED - usdc.balanceOf(buyer), DOWN + FEE, "the buyer pays the down payment and the fee");
        assertEq(usdc.balanceOf(address(market)), NOTIONAL, "the whole position is spent on stock");
        assertEq(usdc.balanceOf(address(book)), FEE + COUPONS, "the book holds the fee and the coupons");
        assertEq(_owed(treasury), FEE, "the fee is the treasury's to claim");
        assertEq(_owed(funder), 0);
        assertEq(_owed(buyer), 0);
        assertEq(usdc.allowance(address(book), address(market)), 0, "no allowance left with the market");
    }

    function test_open_buysEveryStockByWeight() public {
        uint256 id = _open();
        uint128[] memory units = book.getPlan(id).units;
        assertEq(units.length, 3);
        assertEq(units[0], 333_333_333, "$500 at $150");
        assertEq(units[1], 75_000_000, "$300 at $400");
        assertEq(units[2], 1_000_000_000, "$200 at $20");
        for (uint256 i; i < 3; ++i) {
            assertEq(stocks[i].balanceOf(address(book)), units[i], "the book holds what was bought");
            assertEq(stocks[i].balanceOf(buyer), 0, "nothing is pushed to the buyer");
        }
    }

    /// @dev A $1.333335 position: the 50% and 30% parts round down and the last stock takes what is left.
    function test_open_lastStockTakesTheRemainder() public {
        BasketBook.Quote memory q = _plainQuote(1_000_001, DOWN_BPS, 3);
        bytes memory sig = _sign(book, q);
        uint256[3] memory part = [uint256(666_667), 400_000, 266_668]; // 20% would be 266_667
        uint256[3] memory units = [uint256(444_444), 100_000, 1_333_340];
        for (uint256 i; i < 3; ++i) {
            vm.expectEmit(address(market));
            emit OracleMarket.Bought(address(book), address(stocks[i]), part[i], units[i], address(book));
        }
        vm.prank(buyer);
        uint256 id = book.openPlan(q, sig, MAX);

        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(p.down, 333_334, "a quarter of the position, rounded up");
        for (uint256 i; i < 3; ++i) {
            assertEq(p.units[i], units[i]);
        }
        assertEq(usdc.balanceOf(address(book)), 0, "nothing unspent");
    }

    function test_open_downPaymentShareIsTheBuyersAtOnce() public {
        uint256 id = _open();
        // a quarter of 3.33333333, 0.75 and 10 shares, rounded down
        _assertOwedUnits(buyer, 83_333_333, 18_750_000, 250_000_000);
        _assertOwedUnits(funder, 0, 0, 0);
        uint256[] memory owned = book.ownedUnits(id);
        for (uint256 i; i < 3; ++i) {
            assertEq(owned[i], bought[i] * DOWN / NOTIONAL);
            assertEq(_owedUnits(buyer, i), owned[i]);
        }

        // and they can be taken out on day 0
        vm.prank(buyer);
        book.claim(address(stocks[0]), buyer);
        assertEq(stocks[0].balanceOf(buyer), 83_333_333);
    }

    function test_open_storesThePlan() public {
        BasketBook.Quote memory q = _quote();
        uint256 id = _openQuote(q);
        assertEq(id, 1);
        assertEq(book.planCount(), 1);

        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(p.owner, buyer);
        _assertStatus(id, BasketBook.Status.Active);
        assertEq(p.periods, 3);
        assertEq(p.paid, 0);
        assertEq(p.grace, GRACE);
        assertEq(p.basket, basket);
        assertEq(p.funder, funder);
        assertEq(p.start, WEDNESDAY_1500);
        assertEq(p.treasury, treasury);
        assertEq(p.balance, PRINCIPAL);
        assertEq(p.instalment, INSTALMENT);
        assertEq(p.principal, PRINCIPAL);
        assertEq(p.down, DOWN);
        assertEq(p.fee, FEE);
        assertEq(abi.encode(p.due), abi.encode(q.due), "due dates as quoted");
        assertEq(abi.encode(p.coupons), abi.encode(q.coupons), "coupons as quoted");

        assertEq(book.openPrincipal(basket), PRINCIPAL);
        uint256[] memory ids = book.planIdsOf(buyer);
        assertEq(ids.length, 1);
        assertEq(ids[0], id);
        assertEq(book.planIdsOf(stranger).length, 0);
    }

    function test_open_emitsPlanOpened() public {
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);

        BasketBook.Plan memory p;
        p.owner = buyer;
        p.status = BasketBook.Status.Active;
        p.periods = 3;
        p.grace = GRACE;
        p.basket = basket;
        p.funder = funder;
        p.start = uint64(WEDNESDAY_1500);
        p.treasury = treasury;
        p.balance = PRINCIPAL;
        p.instalment = uint128(INSTALMENT);
        p.principal = PRINCIPAL;
        p.down = uint128(DOWN);
        p.fee = FEE;
        p.due = q.due;
        p.coupons = q.coupons;
        p.units = new uint128[](3);
        for (uint256 i; i < 3; ++i) {
            p.units[i] = uint128(bought[i]);
        }

        vm.expectEmit(address(book));
        emit BasketBook.PlanOpened(1, buyer, basket, q.nonce, p);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);
    }

    /// @dev `maxPay` covers the down payment plus the fee. The reverted call does not spend the quote.
    function test_open_maxPay() public {
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.expectRevert(BasketBook.PayTooHigh.selector);
        vm.prank(buyer);
        book.openPlan(q, sig, DOWN + FEE - 1);

        vm.prank(buyer);
        book.openPlan(q, sig, DOWN + FEE);
        assertEq(MINTED - usdc.balanceOf(buyer), DOWN + FEE);
    }

    function test_open_planIdsCountUp() public {
        uint256 a = _open();
        uint256 b = _open();
        BasketBook.Quote memory q = _quote();
        q.buyer = stranger;
        uint256 c = _openQuote(q);

        assertEq(a, 1);
        assertEq(b, 2);
        assertEq(c, 3);
        assertEq(book.planCount(), 3);
        uint256[] memory mine = book.planIdsOf(buyer);
        assertEq(mine.length, 2);
        assertEq(mine[0], 1);
        assertEq(mine[1], 2);
        uint256[] memory theirs = book.planIdsOf(stranger);
        assertEq(theirs.length, 1);
        assertEq(theirs[0], 3);
        assertEq(book.getPlan(c).owner, stranger);
        assertEq(book.openPrincipal(basket), 3 * uint256(PRINCIPAL));
        assertEq(_owed(treasury), 3 * uint256(FEE));
    }

    /// @dev With no fee and no coupons the treasury is not touched: it does not even need an allowance.
    function test_open_withoutFeeOrCoupons_leavesTheTreasuryAlone() public {
        vm.prank(treasury);
        usdc.approve(address(book), 0);
        uint256 id = _openQuote(_plainQuote(PRINCIPAL, DOWN_BPS, 3));
        assertEq(usdc.balanceOf(treasury), MINTED);
        assertEq(usdc.balanceOf(address(book)), 0);

        for (uint256 i; i < 3; ++i) {
            _pay(id);
        }
        _assertStatus(id, BasketBook.Status.Repaid);
        assertEq(_owed(funder), PRINCIPAL, "the funder gets the principal back and no more");
        assertEq(_owed(treasury), 0);
    }

    /// @dev The principal, the coupons and the buyer's payment are pulled with `transferFrom`, in that order.
    function test_open_needsEveryPayersApproval() public {
        address[3] memory who = [funder, treasury, buyer];
        uint256[3] memory needed = [uint256(PRINCIPAL), COUPONS, DOWN + FEE];
        for (uint256 i; i < 3; ++i) {
            vm.prank(who[i]);
            usdc.approve(address(book), needed[i] - 1);
            _expectOpenRevert(
                _quote(),
                abi.encodeWithSelector(
                    IERC20Errors.ERC20InsufficientAllowance.selector, address(book), needed[i] - 1, needed[i]
                )
            );
            vm.prank(who[i]);
            usdc.approve(address(book), needed[i]);
        }
        _open();
    }

    function testFuzz_open_spendsEverythingAndCreditsTheDownShare(uint256 principal, uint256 downBps) public {
        principal = bound(principal, 1e6, MAX_PRINCIPAL);
        downBps = bound(downBps, 2500, 9000);
        uint256 down = (principal * downBps + (10_000 - downBps) - 1) / (10_000 - downBps); // rounded up
        uint256 notional = principal + down;

        uint256 id = _openQuote(_plainQuote(principal, downBps, 3));
        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(p.down, down);
        assertEq(MINTED - usdc.balanceOf(buyer), down);
        assertEq(usdc.balanceOf(address(market)), notional, "every unit of USDC of the position is spent");
        assertEq(usdc.balanceOf(address(book)), 0);
        uint256[3] memory units = _unitsBought(notional);
        for (uint256 i; i < 3; ++i) {
            assertEq(p.units[i], units[i]);
            assertEq(_owedUnits(buyer, i), units[i] * down / notional, "the down payment's share, rounded down");
        }
    }
}

contract BasketBookQuoteTest is BasketBookBase {
    /// @dev A narrow envelope the default quote sits exactly inside: 2 to 4 instalments 28 to 35 days apart, 1 to 7
    ///      days of grace, a fee up to 4% and coupons up to 3.5% of the position.
    function _useNarrowTerms() internal {
        vm.prank(admin);
        book.setTerms(
            BasketBook.Terms({
                minPeriods: 2,
                maxPeriods: 4,
                minGap: 28 days,
                maxGap: 35 days,
                minGrace: 1 days,
                maxGrace: 7 days,
                maxFeeBps: 400,
                maxCouponBps: 350
            })
        );
    }

    function _expectBadSignature(BasketBook.Quote memory q, bytes memory sig) internal {
        vm.expectRevert(BasketBook.BadSignature.selector);
        vm.prank(q.buyer);
        book.openPlan(q, sig, MAX);
    }

    // ------------------------------------------------------------------ quote checks

    function test_quote_notBuyer() public {
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.expectRevert(BasketBook.NotBuyer.selector);
        vm.prank(stranger);
        book.openPlan(q, sig, MAX);
    }

    function test_quote_expired() public {
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.warp(q.expiry + 1);
        vm.expectRevert(BasketBook.QuoteExpired.selector);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);

        vm.warp(q.expiry); // the last second it is good for
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);
    }

    function test_quote_nonceUsed() public {
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);
        vm.expectRevert(BasketBook.NonceUsed.selector);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);

        // another quote for the same buyer with that nonce is refused too
        BasketBook.Quote memory again = _quote();
        again.nonce = q.nonce;
        again.fee = 1e6;
        _expectOpenRevert(again, BasketBook.NonceUsed.selector);

        // nonces are counted per buyer
        BasketBook.Quote memory other = _quote();
        other.buyer = stranger;
        other.nonce = q.nonce;
        _openQuote(other);
    }

    function test_quote_badSignature_wrongKey() public {
        BasketBook.Quote memory q = _quote();
        _expectBadSignature(q, _signWith(0xB0B, book, q));
        _openQuote(q);
    }

    /// @dev The quote signer may be a contract wallet: the book asks the wallet whether the signature is good.
    function test_quote_signerMayBeAContractWallet() public {
        uint256 holderKey = 0xB0B;
        WalletSigner wallet = new WalletSigner(vm.addr(holderKey));
        vm.prank(admin);
        book.setQuoteSigner(address(wallet));

        BasketBook.Quote memory q = _quote();
        _expectBadSignature(q, _sign(book, q)); // the key the wallet does not answer for
        _expectBadSignature(q, new bytes(65)); // a signature the wallet cannot read at all
        bytes memory sig = _signWith(holderKey, book, q);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);
        assertEq(book.planCount(), 1);
    }

    /// @dev Every field is covered by the signature: changing any of them after signing is refused.
    function test_quote_badSignature_tamperedAfterSigning() public {
        BasketBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);

        q.fee -= 1;
        _expectBadSignature(q, sig);
        q.fee += 1;

        q.due[1] += 1;
        _expectBadSignature(q, sig);
        q.due[1] -= 1;

        q.coupons[2] -= 1;
        _expectBadSignature(q, sig);
        q.coupons[2] += 1;

        q.principal += 1;
        _expectBadSignature(q, sig);
        q.principal -= 1;

        q.downBps += 1;
        _expectBadSignature(q, sig);
        q.downBps -= 1;

        q.basket += 1;
        _expectBadSignature(q, sig);
        q.basket -= 1;

        q.grace += 1;
        _expectBadSignature(q, sig);
        q.grace -= 1;

        q.expiry += 1;
        _expectBadSignature(q, sig);
        q.expiry -= 1;

        q.nonce += 1;
        _expectBadSignature(q, sig);
        q.nonce -= 1;

        q.buyer = stranger; // and the stranger sends it
        _expectBadSignature(q, sig);
        q.buyer = buyer;

        // swapping two dates or two coupons changes the quote as well
        (q.due[0], q.due[1]) = (q.due[1], q.due[0]);
        _expectBadSignature(q, sig);
        (q.due[0], q.due[1]) = (q.due[1], q.due[0]);
        (q.coupons[0], q.coupons[1]) = (q.coupons[1], q.coupons[0]);
        _expectBadSignature(q, sig);
        (q.coupons[0], q.coupons[1]) = (q.coupons[1], q.coupons[0]);

        // untouched, the same signature opens the plan
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);
    }

    function test_quote_badSignature_forAnotherBookOrChain() public {
        BasketBook other = _newBook(address(0), address(0), funder, treasury);
        BasketBook.Quote memory q = _quote();
        _expectBadSignature(q, _sign(other, q));

        bytes memory sig = _sign(book, q);
        uint256 chain = block.chainid;
        vm.chainId(999);
        _expectBadSignature(q, sig);
        vm.chainId(chain);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX);
    }

    function test_quote_badSignature_malformed() public {
        BasketBook.Quote memory q = _quote();
        _expectBadSignature(q, "");
        _expectBadSignature(q, hex"1234");
        _expectBadSignature(q, new bytes(65));
    }

    /// @dev The digest is the standard EIP-712 one for domain (BasketBook, 2, chain id, this contract): an array
    ///      is the hash of its members, each padded to 32 bytes.
    function test_hashQuote_isStandardEip712() public {
        BasketBook.Quote memory q = _quote();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("BasketBook"),
                keccak256("2"),
                block.chainid,
                address(book)
            )
        );
        bytes32[] memory words = new bytes32[](11);
        words[0] = keccak256(
            "Quote(address buyer,uint32 basket,uint128 principal,uint16 downBps,uint128 fee,uint32[] due,uint128[] coupons,uint32 grace,uint64 expiry,uint256 nonce)"
        );
        words[1] = bytes32(uint256(uint160(q.buyer)));
        words[2] = bytes32(uint256(q.basket));
        words[3] = bytes32(uint256(q.principal));
        words[4] = bytes32(uint256(q.downBps));
        words[5] = bytes32(uint256(q.fee));
        words[6] = keccak256(abi.encode(uint256(q.due[0]), uint256(q.due[1]), uint256(q.due[2])));
        words[7] = keccak256(abi.encode(uint256(q.coupons[0]), uint256(q.coupons[1]), uint256(q.coupons[2])));
        words[8] = bytes32(uint256(q.grace));
        words[9] = bytes32(uint256(q.expiry));
        words[10] = bytes32(q.nonce);

        assertEq(book.QUOTE_TYPEHASH(), words[0]);
        assertEq(book.hashQuote(q), keccak256(abi.encodePacked("\x19\x01", domain, keccak256(abi.encodePacked(words)))));
        assertEq(book.domainSeparator(), domain);
        vm.chainId(999);
        assertTrue(book.domainSeparator() != domain, "the domain follows the chain id");
    }

    /// @dev The same digest from Foundry's own EIP-712 implementation, fed the typed data a wallet or the quote
    ///      service would sign (eth_signTypedData_v4 JSON).
    function test_hashQuote_matchesTypedDataJson() public {
        BasketBook.Quote memory q = _quote();
        q.nonce = 2 ** 255 + 12345; // a full-width nonce
        string memory types = string.concat(
            '{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},',
            '{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],',
            '"Quote":[{"name":"buyer","type":"address"},{"name":"basket","type":"uint32"},',
            '{"name":"principal","type":"uint128"},{"name":"downBps","type":"uint16"},',
            '{"name":"fee","type":"uint128"},{"name":"due","type":"uint32[]"},{"name":"coupons","type":"uint128[]"},',
            '{"name":"grace","type":"uint32"},{"name":"expiry","type":"uint64"},{"name":"nonce","type":"uint256"}]}'
        );
        string memory domain = string.concat(
            '{"name":"BasketBook","version":"2","chainId":"',
            vm.toString(block.chainid),
            '","verifyingContract":"',
            vm.toString(address(book)),
            '"}'
        );
        string memory message = string.concat(
            '{"buyer":"',
            vm.toString(q.buyer),
            '","basket":"',
            vm.toString(uint256(q.basket)),
            '","principal":"',
            vm.toString(uint256(q.principal)),
            '","downBps":"',
            vm.toString(uint256(q.downBps)),
            '","fee":"',
            vm.toString(uint256(q.fee))
        );
        message = string.concat(
            message,
            '","due":["3024000","6048000","8467200"],"coupons":["17670000","11780000","4710000"],"grace":"',
            vm.toString(uint256(q.grace)),
            '","expiry":"',
            vm.toString(uint256(q.expiry)),
            '","nonce":"',
            vm.toString(q.nonce),
            '"}'
        );
        string memory json =
            string.concat('{"types":', types, ',"primaryType":"Quote","domain":', domain, ',"message":', message, "}");
        assertEq(book.hashQuote(q), vm.eip712HashTypedData(json));
    }

    // ------------------------------------------------------------------ terms checks

    function test_terms_defaultQuoteFitsTheNarrowEnvelope() public {
        _useNarrowTerms();
        _open();
    }

    function test_terms_principal() public {
        vm.prank(admin);
        book.setBasketLimits(basket, true, 5_000e6, type(uint128).max);

        _expectOpenRevert(_plainQuote(1e6 - 1, DOWN_BPS, 3), BasketBook.BadTerms.selector); // under $1
        _openQuote(_plainQuote(1e6, DOWN_BPS, 3));
        _openQuote(_plainQuote(5_000e6, DOWN_BPS, 3));
        _expectOpenRevert(_plainQuote(5_000e6 + 1, DOWN_BPS, 3), BasketBook.BadTerms.selector); // over the basket's limit
    }

    /// @dev A plan keeps its amounts in 128 bits. A basket with no limit of its own still refuses a position whose
    ///      down payment or instalment would not fit.
    function test_terms_amountsMustFitThePlan() public {
        vm.prank(admin);
        book.setBasketLimits(basket, true, type(uint128).max, type(uint128).max);
        uint256 most = type(uint128).max;

        // 90% down is nine times the principal
        _expectOpenRevert(_plainQuote(most / 9 + 1, 9000, 3), BasketBook.BadTerms.selector);
        // one instalment of everything, rounded up to the cent
        _expectOpenRevert(_plainQuote(most, DOWN_BPS, 1), BasketBook.BadTerms.selector);
    }

    function test_terms_downPayment() public {
        assertEq(book.MAX_DOWN_BPS(), 9000);
        _expectOpenRevert(_plainQuote(PRINCIPAL, 2499, 3), BasketBook.BadTerms.selector); // under the basket's minimum
        _openQuote(_plainQuote(PRINCIPAL, 2500, 3));
        uint256 id = _openQuote(_plainQuote(PRINCIPAL, 9000, 3));
        assertEq(book.getPlan(id).down, 9 * uint256(PRINCIPAL));
        _expectOpenRevert(_plainQuote(PRINCIPAL, 9001, 3), BasketBook.BadTerms.selector); // over MAX_DOWN_BPS
    }

    /// @dev At 100% or more the down payment cannot be worked out at all: `quoteDown` runs before the terms are
    ///      checked, so the call fails in the arithmetic (a Panic) instead of `BadTerms`. It still cannot open.
    function test_terms_downPaymentOfEverythingCannotOpen() public {
        _expectOpenRevert(_plainQuote(PRINCIPAL, 10_000, 3), stdError.divisionError); // divides by 100% - 100%
        _expectOpenRevert(_plainQuote(PRINCIPAL, 10_001, 3), stdError.arithmeticError); // 100% - 100.01%
    }

    function test_terms_numberOfInstalments() public {
        // none at all is never allowed, and 24 is the most under the widest envelope
        _expectOpenRevert(_plainQuote(PRINCIPAL, DOWN_BPS, 0), BasketBook.BadTerms.selector);
        _openQuote(_plainQuote(PRINCIPAL, DOWN_BPS, 1));
        _openQuote(_plainQuote(PRINCIPAL, DOWN_BPS, 24));
        _expectOpenRevert(_plainQuote(PRINCIPAL, DOWN_BPS, 25), BasketBook.BadTerms.selector);

        _useNarrowTerms(); // 2 to 4
        _expectOpenRevert(_plainQuote(PRINCIPAL, DOWN_BPS, 1), BasketBook.BadTerms.selector);
        _openQuote(_plainQuote(PRINCIPAL, DOWN_BPS, 2));
        _openQuote(_plainQuote(PRINCIPAL, DOWN_BPS, 4));
        _expectOpenRevert(_plainQuote(PRINCIPAL, DOWN_BPS, 5), BasketBook.BadTerms.selector);
    }

    function test_terms_oneCouponPerInstalment() public {
        BasketBook.Quote memory q = _quote();
        q.coupons = new uint128[](2);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.coupons = new uint128[](4);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.coupons = new uint128[](0);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.coupons = new uint128[](3);
        _openQuote(q);
    }

    function test_terms_grace() public {
        _useNarrowTerms(); // 1 to 7 days
        BasketBook.Quote memory q = _quote();
        q.grace = 1 days - 1;
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.grace = 7 days + 1;
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.grace = 1 days;
        _openQuote(q);
        q = _quote();
        q.grace = 7 days;
        _openQuote(q);
    }

    /// @dev Dates count from the start and must increase. A date that goes back is `BadTerms`, not an underflow.
    function test_terms_datesMustIncrease() public {
        BasketBook.Quote memory q = _quote();
        q.due = _dueOf(35 days, 35 days, 98 days); // the same date twice
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(35 days, 34 days, 98 days); // back in time
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(70 days, 35 days, 98 days);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(0, 35 days, 70 days); // the first instalment due at the start
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _due3();
        _openQuote(q);
    }

    /// @dev The gap is checked from the start to the first date and between every two dates.
    function test_terms_gapBetweenDates() public {
        _useNarrowTerms(); // 28 to 35 days
        BasketBook.Quote memory q = _quote();

        q.due = _dueOf(28 days - 1, 56 days, 84 days);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(28 days, 56 days - 1, 84 days);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(28 days, 56 days, 84 days - 1);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);

        q.due = _dueOf(35 days + 1, 70 days, 105 days);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(35 days, 70 days + 1, 105 days);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.due = _dueOf(35 days, 70 days, 105 days + 1);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);

        q.due = _dueOf(28 days, 56 days, 84 days); // every gap the shortest allowed
        _openQuote(q);
        q = _quote();
        q.due = _dueOf(35 days, 70 days, 105 days); // every gap the longest allowed
        _openQuote(q);
    }

    /// @dev The ceiling is a share of the position ($1,000), not of the principal ($750): 4% is $40.
    function test_terms_feeCeiling() public {
        _useNarrowTerms();
        BasketBook.Quote memory q = _quote();
        q.fee = 40e6 + 1;
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.fee = 40e6;
        uint256 id = _openQuote(q);
        assertEq(book.getPlan(id).fee, 40e6);
        assertEq(_owed(treasury), 40e6);
    }

    /// @dev The ceiling is on the sum of the coupons, as a share of the position: 3.5% of $1,000 is $35.
    function test_terms_couponCeiling() public {
        _useNarrowTerms();
        BasketBook.Quote memory q = _quote();
        q.coupons = _couponsOf(17_670_000, 11_780_000, 5_550_001);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);
        q.coupons = _couponsOf(0, 0, 35e6 + 1);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);

        q.coupons = _couponsOf(17_670_000, 11_780_000, 5_550_000);
        _openQuote(q);
        q = _quote();
        q.coupons = _couponsOf(35e6, 0, 0); // however they are spread
        _openQuote(q);
        assertEq(MINTED - usdc.balanceOf(treasury), 70e6);
    }

    function test_open_basketNotEnabled() public {
        vm.prank(admin);
        book.setBasketLimits(basket, false, MAX_PRINCIPAL, type(uint128).max);
        BasketBook.Quote memory q = _quote();
        _expectOpenRevert(q, abi.encodeWithSelector(BasketBook.BasketNotEnabled.selector, basket));

        BasketBook.Quote memory unknown = _quote();
        unknown.basket = 99; // never added
        _expectOpenRevert(unknown, abi.encodeWithSelector(BasketBook.BasketNotEnabled.selector, 99));

        vm.prank(admin);
        book.setBasketLimits(basket, true, MAX_PRINCIPAL, type(uint128).max);
        _openQuote(q);
    }

    function test_open_capExceeded() public {
        vm.prank(admin);
        book.setBasketLimits(basket, true, MAX_PRINCIPAL, 1000e6);
        uint256 id = _open();
        assertEq(book.capacityLeft(basket), 250e6);
        _expectOpenRevert(_quote(), abi.encodeWithSelector(BasketBook.CapExceeded.selector, basket, 1500e6, 1000e6));
        _expectOpenRevert(
            _plainQuote(250e6 + 1, DOWN_BPS, 3),
            abi.encodeWithSelector(BasketBook.CapExceeded.selector, basket, 1000e6 + 1, 1000e6)
        );
        uint256 small = _openQuote(_plainQuote(250e6, DOWN_BPS, 3)); // exactly up to the cap
        assertEq(book.capacityLeft(basket), 0);

        // paying and stopping free the room again
        _pay(id);
        assertEq(book.capacityLeft(basket), 250e6);
        vm.prank(buyer);
        book.stop(small);
        assertEq(book.capacityLeft(basket), 500e6);
        _expectOpenRevert(
            _plainQuote(500e6 + 1, DOWN_BPS, 3),
            abi.encodeWithSelector(BasketBook.CapExceeded.selector, basket, 1000e6 + 1, 1000e6)
        );
        _openQuote(_plainQuote(500e6, DOWN_BPS, 3));
        assertEq(book.openPrincipal(basket), 1000e6);
        assertEq(book.capacityLeft(basket), 0);
    }

    function test_open_whilePaused() public {
        vm.prank(admin);
        book.pause();
        BasketBook.Quote memory q = _quote();
        _expectOpenRevert(q, Pausable.EnforcedPause.selector);

        vm.prank(admin);
        book.unpause();
        _openQuote(q);
    }
}

contract BasketBookMarketTest is BasketBookBase {
    /// @dev A second basket whose last stock is bought on a market that ignores `minUnits`.
    function _looseBasket() internal returns (LooseMarket loose, uint32 id) {
        loose = new LooseMarket(usdc, feeds[2]);
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        m[2] = address(loose);
        vm.startPrank(admin);
        stocks[2].setMinter(address(loose));
        id = book.addBasket("Loose", s, f, m, w, 25 hours, 2500, 100, MAX_PRINCIPAL, type(uint128).max);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ market checks at open

    /// @dev The feeds last published on Friday at 20:00 UTC. A plan opens at every closed hour of the weekend
    ///      against that price, although by then it is older than the basket's 25 hours.
    function test_market_opensAtTheWeekend() public {
        uint256 saturday0000 = SATURDAY_1200 - 12 hours;
        vm.warp(FRIDAY_2000);
        _refreshFeeds();
        uint256[5] memory closed =
            [saturday0000, SATURDAY_1200, SATURDAY_1200 + 1 days, MONDAY_0030, MONDAY_0030 + 30 minutes - 1];
        for (uint256 i; i < 5; ++i) {
            uint256 snapshot = vm.snapshotState();
            vm.warp(closed[i]);
            assertTrue(book.marketClosed(closed[i]));
            _assertStatus(_open(), BasketBook.Status.Active);
            vm.revertToState(snapshot);
        }
    }

    /// @dev Monday 01:00 UTC: the market counts as open again, so the basket's own 25 hours apply. Friday's price
    ///      is refused until the feeds publish a new one.
    function test_market_mondayReopening_needsANewPrice() public {
        vm.warp(FRIDAY_2000);
        _refreshFeeds();
        vm.warp(MONDAY_0030 + 30 minutes - 1); // Monday 00:59:59: still closed, Friday's price is 53 hours old
        uint256 snapshot = vm.snapshotState();
        _open();
        vm.revertToState(snapshot);

        vm.warp(MONDAY_0030 + 30 minutes); // Monday 01:00:00
        assertFalse(book.marketClosed(vm.getBlockTimestamp()));
        _expectOpenRevert(_quote(), abi.encodeWithSelector(BasketBook.StalePrice.selector, FRIDAY_2000));
        _refreshFeeds();
        _open();
    }

    /// @dev A closure listed in the calendar works like the weekend: a plan opens, and a price older than the
    ///      basket's 25 hours is accepted until the closure ends.
    function test_market_opensDuringAListedClosure() public {
        OneClosure calendar = new OneClosure();
        BasketBook b = _newBook(address(0), address(calendar), funder, treasury);
        assertEq(address(b.calendar()), address(calendar));
        calendar.set(WEDNESDAY_1500, WEDNESDAY_1500 + 2 days);
        assertTrue(b.marketClosed(WEDNESDAY_1500));
        assertFalse(b.marketClosed(WEDNESDAY_1500 + 2 days));

        vm.warp(WEDNESDAY_1500 + 26 hours);
        uint256 snapshot = vm.snapshotState();
        _openOn(b, _quote());
        vm.revertToState(snapshot);

        vm.warp(WEDNESDAY_1500 + 2 days); // the closure is over: the 25 hours apply again
        _expectOpenRevertOn(b, _quote(), abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500));
        _refreshFeeds();
        _openOn(b, _quote());
    }

    /// @dev While the market is closed a price is accepted until it is CLOSED_FEED_AGE old, and no longer: a feed
    ///      that stopped publishing still stops new plans. A closure of ten days shows it.
    function test_market_closedHours_priceOlderThanFiveDaysIsRefused() public {
        OneClosure calendar = new OneClosure();
        BasketBook b = _newBook(address(0), address(calendar), funder, treasury);
        calendar.set(WEDNESDAY_1500, WEDNESDAY_1500 + 10 days);
        assertEq(b.CLOSED_FEED_AGE(), 5 days);
        bytes memory stale = abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500);

        vm.warp(WEDNESDAY_1500 + 5 days); // exactly five days old is still good
        assertTrue(b.marketClosed(vm.getBlockTimestamp()));
        uint256 snapshot = vm.snapshotState();
        _openOn(b, _quote());
        vm.revertToState(snapshot);

        vm.warp(WEDNESDAY_1500 + 5 days + 1);
        _expectOpenRevertOn(b, _quote(), stale);

        // one stale feed is enough, whichever stock it is
        for (uint256 i; i < 3; ++i) {
            snapshot = vm.snapshotState();
            for (uint256 j; j < 3; ++j) {
                if (j != i) _setPrice(j, prices[j]);
            }
            _expectOpenRevertOn(b, _quote(), stale);
            vm.revertToState(snapshot);
        }
        _refreshFeeds();
        _openOn(b, _quote());
    }

    /// @dev The price band is the same while the market is closed. On a Saturday the test market sells the
    ///      second stock above Friday's official price: just outside the 1% band it refuses, just inside the
    ///      plan opens.
    function test_market_closedHours_dearerThanTheBandIsRefused() public {
        vm.warp(FRIDAY_2000);
        _refreshFeeds();
        TestFeed dear = new TestFeed("dear", admin);
        vm.startPrank(admin);
        market.list(address(stocks[1]), address(dear));
        dear.setAnswer(404.05e8);
        vm.stopPrank();
        vm.warp(SATURDAY_1200);
        assertTrue(book.marketClosed(vm.getBlockTimestamp()));

        uint256 got = uint256(300e6) * 1e10 / 404.05e8;
        _expectOpenRevert(_quote(), abi.encodeWithSelector(OracleMarket.ShortOut.selector, got, 74_250_000));

        vm.prank(admin);
        dear.setAnswer(404.04e8); // just inside the band
        uint256 id = _open();
        assertEq(book.getPlan(id).units[1], 74_250_074);
    }

    /// @dev And the book's own check on what was delivered holds on a Saturday too.
    function test_market_closedHours_shortUnits() public {
        (LooseMarket loose, uint32 id) = _looseBasket();
        vm.warp(FRIDAY_2000);
        _refreshFeeds();
        vm.warp(SATURDAY_1200);
        BasketBook.Quote memory q = _quote();
        q.basket = id;
        loose.set(9_899, 10_000);
        _expectOpenRevert(q, BasketBook.ShortUnits.selector);
        loose.set(9_900, 10_000);
        _openQuote(q);
    }

    /// @dev Every feed was last set at WEDNESDAY_1500 and the basket allows 25 hours.
    function test_market_stalePrice() public {
        bytes memory stale = abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500);
        vm.warp(WEDNESDAY_1500 + 25 hours);
        _open(); // exactly 25 hours old is still good
        vm.warp(WEDNESDAY_1500 + 25 hours + 1);
        _expectOpenRevert(_quote(), stale);

        // one stale feed is enough, whichever stock it is
        for (uint256 i; i < 3; ++i) {
            uint256 snapshot = vm.snapshotState();
            for (uint256 j; j < 3; ++j) {
                if (j != i) _setPrice(j, prices[j]);
            }
            _expectOpenRevert(_quote(), stale);
            vm.revertToState(snapshot);
        }
        _refreshFeeds();
        _open();
    }

    function test_market_priceFromTheFutureIsRefused() public {
        vm.warp(WEDNESDAY_1500 - 1);
        _expectOpenRevert(_quote(), abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500));
    }

    function test_market_badPrice() public {
        for (uint256 i; i < 3; ++i) {
            _setPrice(i, 0);
            _expectOpenRevert(_quote(), BasketBook.BadPrice.selector);
            _setPrice(i, -1);
            _expectOpenRevert(_quote(), BasketBook.BadPrice.selector);
            _setPrice(i, prices[i]);
        }
        _open();
    }

    function test_market_corporateActionPause() public {
        for (uint256 i; i < 3; ++i) {
            registry.setPaused(address(stocks[i]), true);
            assertTrue(book.registryPaused(basket));
            _expectOpenRevert(
                _quote(), abi.encodeWithSelector(BasketBook.CorporateActionPause.selector, address(stocks[i]))
            );
            registry.setPaused(address(stocks[i]), false);
        }
        assertFalse(book.registryPaused(basket));
        _open();
    }

    /// @dev A registry that stops answering blocks opening until the owner switches the check off (one way).
    function test_market_registryCheckCanBeSwitchedOff() public {
        registry.setPaused(address(stocks[1]), true);
        registry.setBroken(true);
        _expectOpenRevert(_quote(), abi.encodeWithSignature("Error(string)", "registry down"));

        vm.expectEmit(address(book));
        emit BasketBook.OracleRegistrySet(address(0));
        vm.prank(admin);
        book.disableRegistryCheck();
        assertEq(address(book.oracleRegistry()), address(0));
        assertFalse(book.registryPaused(basket));
        _open();
    }

    function test_market_sequencerDown() public {
        TestFeed sequencer = new TestFeed("sequencer", admin);
        BasketBook b = _newBook(address(sequencer), address(0), funder, treasury);
        bytes memory down = abi.encodeWithSelector(BasketBook.SequencerDown.selector);

        _expectOpenRevertOn(b, _quote(), down); // the feed has never reported

        vm.prank(admin);
        sequencer.setAnswer(1); // down
        vm.warp(WEDNESDAY_1500 + 2 hours);
        _expectOpenRevertOn(b, _quote(), down); // however long ago that was reported

        vm.prank(admin);
        sequencer.setAnswer(0); // back up at 17:00
        _expectOpenRevertOn(b, _quote(), down);
        vm.warp(WEDNESDAY_1500 + 2 hours - 1);
        _expectOpenRevertOn(b, _quote(), down); // a report dated in the future
        vm.warp(WEDNESDAY_1500 + 3 hours - 1);
        _expectOpenRevertOn(b, _quote(), down); // not yet up for an hour

        vm.warp(WEDNESDAY_1500 + 3 hours);
        _openOn(b, _quote());
    }

    function test_market_sequencerCheckCanBeSwitchedOff() public {
        TestFeed sequencer = new TestFeed("sequencer", admin);
        BasketBook b = _newBook(address(sequencer), address(0), funder, treasury);
        assertEq(address(b.sequencerFeed()), address(sequencer));
        vm.prank(admin);
        sequencer.setAnswer(1);
        _expectOpenRevertOn(b, _quote(), abi.encodeWithSelector(BasketBook.SequencerDown.selector));

        vm.expectEmit(address(b));
        emit BasketBook.SequencerFeedSet(address(0));
        vm.prank(admin);
        b.disableSequencerCheck();
        assertEq(address(b.sequencerFeed()), address(0));
        _openOn(b, _quote());
    }

    /// @dev The test market prices the second stock off its own feed. The book asks for at least 99% of the 0.75
    ///      shares that $300 buys at the basket's $400 feed, and the market refuses when it cannot give that.
    function test_market_fillOutsideTheBand_theMarketRefuses() public {
        TestFeed dear = new TestFeed("dear", admin);
        vm.startPrank(admin);
        market.list(address(stocks[1]), address(dear));
        dear.setAnswer(404.05e8);
        vm.stopPrank();
        uint256 got = uint256(300e6) * 1e10 / 404.05e8;
        assertEq(got, 74_248_236);
        _expectOpenRevert(_quote(), abi.encodeWithSelector(OracleMarket.ShortOut.selector, got, 74_250_000));

        vm.prank(admin);
        dear.setAnswer(404.04e8); // just inside the band
        uint256 id = _open();
        assertEq(book.getPlan(id).units[1], 74_250_074);
    }

    /// @dev A market that delivers short without reverting is caught by the book itself.
    function test_market_fillOutsideTheBand_shortUnits() public {
        (LooseMarket loose, uint32 id) = _looseBasket();
        BasketBook.Quote memory q = _quote();
        q.basket = id;
        loose.set(9_899, 10_000); // $200 at $20 is 10 shares; 9.899 is outside the 1% band
        _expectOpenRevert(q, BasketBook.ShortUnits.selector);

        loose.set(9_900, 10_000); // 9.9 shares: on the band
        uint256 planId = _openQuote(q);
        assertEq(book.getPlan(planId).units[2], 990_000_000, "the plan holds what was delivered");
        assertEq(_owedUnits(buyer, 2), 247_500_000, "and the buyer's quarter is a quarter of that");
    }

    function test_market_mustSpendExactlyTheUsdc() public {
        (LooseMarket loose, uint32 id) = _looseBasket();
        BasketBook.Quote memory q = _quote();
        q.basket = id;
        loose.set(10_000, 9_999);
        _expectOpenRevert(q, BasketBook.UnspentUsdc.selector);
        loose.set(10_000, 10_000);
        _openQuote(q);
    }

    /// @dev At $100 million a share, the $0.27 the smallest plan puts in the last stock buys less than one unit.
    function test_market_zeroUnitsAreRefused() public {
        _setPrice(2, 1e16);
        _expectOpenRevert(_plainQuote(1e6, DOWN_BPS, 3), BasketBook.ShortUnits.selector);
    }

    /// @dev A market is the one outside contract a plan calls while its state is half written. A market that calls
    ///      back into the book in the middle of an opening is refused by every function that moves money, and the
    ///      opening fails with it.
    function test_market_cannotCallBackIntoTheBook() public {
        ReentrantMarket bad = new ReentrantMarket(address(book));
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        m[2] = address(bad);
        vm.prank(admin);
        uint32 id = book.addBasket("Reentrant", s, f, m, w, 25 hours, 2500, 100, MAX_PRINCIPAL, type(uint128).max);
        uint256 open = _open(); // a plan to pay or stop, and a fee the treasury could claim

        BasketBook.Quote memory inner = _quote();
        bytes[] memory calls = new bytes[](6);
        calls[0] = abi.encodeCall(BasketBook.pay, (open));
        calls[1] = abi.encodeCall(BasketBook.payoff, (open));
        calls[2] = abi.encodeCall(BasketBook.stop, (open));
        calls[3] = abi.encodeCall(BasketBook.claim, (address(usdc), address(bad)));
        calls[4] = abi.encodeCall(BasketBook.claimFor, (treasury, address(usdc)));
        calls[5] = abi.encodeCall(BasketBook.openPlan, (inner, _sign(book, inner), MAX));

        BasketBook.Quote memory q = _quote();
        q.basket = id;
        for (uint256 i; i < calls.length; ++i) {
            bad.set(calls[i]);
            _expectOpenRevert(q, ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        }

        // Reading is not guarded: the call back goes through, and the opening then fails only because this market
        // took no USDC and sold nothing.
        bad.set(abi.encodeCall(BasketBook.getPlan, (open)));
        _expectOpenRevert(q, BasketBook.UnspentUsdc.selector);

        assertEq(book.planCount(), 1, "nothing opened");
        assertEq(_owed(treasury), FEE, "nothing claimed");
        _assertStatus(open, BasketBook.Status.Active);
    }
}

contract BasketBookPayTest is BasketBookBase {
    // ------------------------------------------------------------------ pay

    function test_pay_firstInstalment() public {
        uint256 id = _open();
        assertEq(book.nextPayment(id), INSTALMENT);

        vm.expectEmit(address(book));
        emit BasketBook.Paid(id, buyer, 1, INSTALMENT, 17_670_000, 500e6);
        vm.prank(buyer);
        uint256 amount = book.pay(id);
        assertEq(amount, INSTALMENT);

        assertEq(MINTED - usdc.balanceOf(buyer), DOWN + FEE + INSTALMENT);
        assertEq(usdc.balanceOf(funder), MINTED - PRINCIPAL, "nothing is pushed to the funder");
        assertEq(_owed(funder), 267_670_000, "the instalment plus the first coupon");
        assertEq(_owed(treasury), FEE, "nothing more for the treasury");
        assertEq(usdc.balanceOf(address(book)), FEE + COUPONS + INSTALMENT);
        _assertOwedUnits(buyer, 166_666_666, 37_500_000, 500_000_000); // half of the position is paid for
        _assertOwedUnits(funder, 0, 0, 0);

        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(p.paid, 1);
        assertEq(p.balance, 500e6);
        _assertStatus(id, BasketBook.Status.Active);
        assertEq(book.openPrincipal(basket), 500e6);
        assertEq(book.nextDue(id), WEDNESDAY_1500 + 70 days);
        assertEq(book.defaultAt(id), WEDNESDAY_1500 + 70 days + GRACE);
    }

    function test_pay_toTheEnd() public {
        uint256 id = _open();
        uint256 toFunder;
        for (uint256 n = 1; n <= 3; ++n) {
            uint256 left = PRINCIPAL - n * INSTALMENT;
            vm.expectEmit(address(book));
            emit BasketBook.Paid(id, buyer, n, INSTALMENT, coupon[n - 1], left);
            if (n == 3) {
                vm.expectEmit(address(book));
                emit BasketBook.Repaid(id);
            }
            vm.prank(buyer);
            uint256 amount = book.pay(id);
            assertEq(amount, INSTALMENT);
            toFunder += INSTALMENT + coupon[n - 1];
            assertEq(_owed(funder), toFunder, "each payment credits the instalment plus its coupon");
            for (uint256 i; i < 3; ++i) {
                assertEq(_owedUnits(buyer, i), bought[i] * (NOTIONAL - left) / NOTIONAL, "the share paid for");
            }
        }

        BasketBook.Plan memory p = book.getPlan(id);
        _assertStatus(id, BasketBook.Status.Repaid);
        assertEq(p.balance, 0);
        assertEq(p.paid, 3);
        assertEq(book.openPrincipal(basket), 0);
        assertEq(_owed(funder), PRINCIPAL + COUPONS, "the principal and every coupon");
        assertEq(_owed(treasury), FEE, "no coupon goes back to the treasury");
        assertEq(usdc.balanceOf(address(book)), PRINCIPAL + COUPONS + FEE);
        _assertOwedUnits(buyer, 333_333_333, 75_000_000, 1_000_000_000);
        _assertOwedUnits(funder, 0, 0, 0);
        for (uint256 i; i < 3; ++i) {
            assertEq(stocks[i].balanceOf(address(book)), _owedUnits(buyer, i), "no dust left behind");
        }
        assertEq(MINTED - usdc.balanceOf(buyer), NOTIONAL + FEE, "the position and the fee: no interest");
    }

    /// @dev Each payment makes the same share of every stock the owner's; the last one takes the rounding.
    function test_pay_creditsTheOwnerItsShareOfEveryStock() public {
        uint256 id = _open();
        _assertOwedUnits(buyer, 83_333_333, 18_750_000, 250_000_000); // 25%
        _pay(id);
        _assertOwedUnits(buyer, 166_666_666, 37_500_000, 500_000_000); // 50%
        _pay(id);
        _assertOwedUnits(buyer, 249_999_999, 56_250_000, 750_000_000); // 75%
        _pay(id);
        _assertOwedUnits(buyer, 333_333_333, 75_000_000, 1_000_000_000); // all of it
    }

    /// @dev $1,000 in three parts is 333.333334: rounded up to 333.34, and the last instalment is the 333.32 left.
    function test_pay_centRoundingAndExactRemainder() public {
        uint256 id = _openQuote(_quoteOf(1000e6, DOWN_BPS, 0, _due3(), _coupons3(), GRACE));
        uint256 notional = 1000e6 + 333_333_334;
        uint256[3] memory units = _unitsBought(notional);
        assertEq(book.getPlan(id).instalment, 333_340_000);

        assertEq(_pay(id), 333_340_000);
        assertEq(_pay(id), 333_340_000);
        assertEq(book.getPlan(id).balance, 333_320_000);
        for (uint256 i; i < 3; ++i) {
            assertEq(_owedUnits(buyer, i), units[i] * (notional - 333_320_000) / notional);
        }
        assertEq(book.nextPayment(id), 333_320_000);
        vm.expectEmit(address(book));
        emit BasketBook.Paid(id, buyer, 3, 333_320_000, 4_710_000, 0);
        assertEq(_pay(id), 333_320_000);
        _assertStatus(id, BasketBook.Status.Repaid);
        assertEq(_owed(funder), 1000e6 + COUPONS);
        for (uint256 i; i < 3; ++i) {
            assertEq(_owedUnits(buyer, i), units[i]);
        }

        // $100 in seven parts: six of 14.29 and a last one of 14.26
        id = _openQuote(_plainQuote(100e6, DOWN_BPS, 7));
        for (uint256 i; i < 6; ++i) {
            assertEq(_pay(id), 14_290_000);
        }
        assertEq(_pay(id), 14_260_000);
        _assertStatus(id, BasketBook.Status.Repaid);
    }

    /// @dev $1 in 24 parts: 4.1667 cents round up to 5, so the 20th payment clears the balance and the plan ends in
    ///      its 20th period. The coupons of the four periods that never start go back to the treasury.
    function test_pay_centRoundingCanFinishASmallPlanEarly() public {
        uint128[] memory coupons = new uint128[](24);
        for (uint256 i; i < 24; ++i) {
            coupons[i] = 1_000;
        }
        uint256 id = _openQuote(_quoteOf(1e6, DOWN_BPS, 0, _dueEvery(24, 7 days), coupons, GRACE));
        assertEq(book.getPlan(id).instalment, 50_000);
        for (uint256 n = 1; n < 20; ++n) {
            assertEq(_pay(id), 50_000);
        }
        assertEq(book.getPlan(id).balance, 50_000);
        _assertStatus(id, BasketBook.Status.Active);

        vm.expectEmit(address(book));
        emit BasketBook.Paid(id, buyer, 20, 50_000, 1_000, 0);
        vm.expectEmit(address(book));
        emit BasketBook.Repaid(id);
        assertEq(_pay(id), 50_000);

        BasketBook.Plan memory p = book.getPlan(id);
        _assertStatus(id, BasketBook.Status.Repaid);
        assertEq(p.paid, 20);
        assertEq(p.periods, 24);
        assertEq(_owed(funder), 1e6 + 20 * 1_000, "the principal and the coupons of the 20 periods that ran");
        assertEq(_owed(treasury), 4 * 1_000, "the coupons of the 4 periods that never started");
        assertEq(usdc.balanceOf(address(book)), 1e6 + 24 * 1_000);
        for (uint256 i; i < 3; ++i) {
            assertEq(_owedUnits(buyer, i), p.units[i]);
        }
    }

    function test_pay_anyoneMayPay() public {
        uint256 id = _open();
        uint256 buyerUsdc = usdc.balanceOf(buyer);

        vm.expectEmit(address(book));
        emit BasketBook.Paid(id, stranger, 1, INSTALMENT, 17_670_000, 500e6);
        vm.prank(stranger);
        book.pay(id);

        assertEq(usdc.balanceOf(buyer), buyerUsdc, "the owner pays nothing");
        assertEq(MINTED - usdc.balanceOf(stranger), INSTALMENT);
        _assertOwedUnits(buyer, 166_666_666, 37_500_000, 500_000_000); // the units are the owner's all the same
        _assertOwedUnits(stranger, 0, 0, 0);
    }

    /// @dev A payment is pulled from whoever calls. Without the allowance or the money it fails, and the plan is
    ///      as it was.
    function test_pay_needsThePayersUsdc() public {
        uint256 id = _open();
        address pauper = makeAddr("pauper");
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(book), 0, INSTALMENT)
        );
        vm.prank(pauper);
        book.pay(id);

        vm.prank(pauper);
        usdc.approve(address(book), MAX);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, pauper, 0, INSTALMENT));
        vm.prank(pauper);
        book.pay(id);
        vm.expectRevert(abi.encodeWithSelector(IERC20Errors.ERC20InsufficientBalance.selector, pauper, 0, PRINCIPAL));
        vm.prank(pauper);
        book.payoff(id);

        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(p.paid, 0);
        assertEq(p.balance, PRINCIPAL);
        _assertStatus(id, BasketBook.Status.Active);
        assertEq(_owed(funder), 0);
        assertEq(book.openPrincipal(basket), PRINCIPAL);
        _assertOwedUnits(buyer, 83_333_333, 18_750_000, 250_000_000);
    }

    /// @dev All three instalments in the block the plan opened in.
    function test_pay_earlyIsAllowed() public {
        uint256 id = _open();
        for (uint256 i; i < 3; ++i) {
            _pay(id);
        }
        assertEq(vm.getBlockTimestamp(), WEDNESDAY_1500);
        _assertStatus(id, BasketBook.Status.Repaid);
        assertEq(_owed(funder), PRINCIPAL + COUPONS, "every coupon is paid, however early the instalments come");
        _assertOwedUnits(buyer, 333_333_333, 75_000_000, 1_000_000_000);
    }

    /// @dev Past the grace period a plan can still be paid as long as nobody has stopped it, and that puts it back
    ///      on schedule.
    function test_pay_lateIsAllowedUntilSomeoneStops() public {
        uint256 id = _open();
        vm.warp(WEDNESDAY_1500 + 35 days + GRACE + 10 days);
        _pay(id);

        uint256 next = WEDNESDAY_1500 + 70 days + GRACE;
        assertEq(book.defaultAt(id), next);
        vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, id, next));
        vm.prank(stranger);
        book.stop(id);
    }

    /// @dev Paying reads no price: it works at the weekend, with feeds two weeks old, a stock paused for a
    ///      corporate action, the basket switched off and the book paused.
    function test_pay_needsNoPrice() public {
        uint256 a = _open();
        uint256 b = _open();
        vm.warp(SATURDAY_1200 + 14 days);
        registry.setPaused(address(stocks[0]), true);
        vm.startPrank(admin);
        book.setBasketLimits(basket, false, 0, 0);
        book.pause();
        vm.stopPrank();
        _expectOpenRevert(_quote(), Pausable.EnforcedPause.selector);

        assertEq(_pay(a), INSTALMENT);
        vm.prank(buyer);
        uint256 amount = book.payoff(b);
        assertEq(amount, PRINCIPAL);
        _assertStatus(b, BasketBook.Status.Repaid);
    }

    function test_finishedPlan_cannotBePaidPaidOffOrStopped() public {
        uint256 repaid = _open();
        vm.prank(buyer);
        book.payoff(repaid);
        uint256 stopped = _open();
        vm.prank(buyer);
        book.stop(stopped);
        uint256 held = usdc.balanceOf(address(book));

        vm.warp(WEDNESDAY_1500 + 200 days); // long past every date
        uint256[3] memory ids = [repaid, stopped, 99]; // 99 was never opened
        address[2] memory callers = [buyer, stranger];
        for (uint256 i; i < 3; ++i) {
            bytes memory err = abi.encodeWithSelector(BasketBook.NotActive.selector, ids[i]);
            for (uint256 j; j < 2; ++j) {
                vm.expectRevert(err);
                vm.prank(callers[j]);
                book.pay(ids[i]);
                vm.expectRevert(err);
                vm.prank(callers[j]);
                book.payoff(ids[i]);
                vm.expectRevert(err);
                vm.prank(callers[j]);
                book.stop(ids[i]);
            }
        }
        assertEq(usdc.balanceOf(address(book)), held);
    }

    // ------------------------------------------------------------------ payoff

    /// @dev The funder gets the $750 and the first coupon; the second and third go back to the treasury.
    function test_payoff_inPeriod0() public {
        _payoffIn(0, 767_670_000, 49_490_000);
    }

    /// @dev The funder has the first instalment and coupon; it gets the $500 left and the second coupon.
    function test_payoff_inPeriod1() public {
        _payoffIn(1, 779_450_000, 37_710_000);
    }

    /// @dev In the last period paying off is paying the last instalment: every coupon is the funder's.
    function test_payoff_inPeriod2() public {
        _payoffIn(2, 784_160_000, 33_000_000);
    }

    function _payoffIn(uint256 k, uint256 funderUsdc, uint256 treasuryUsdc) internal {
        uint256 id = _open();
        for (uint256 i; i < k; ++i) {
            _pay(id);
        }
        uint256 balance = PRINCIPAL - k * INSTALMENT;
        uint256 later;
        for (uint256 i = k + 1; i < 3; ++i) {
            later += coupon[i];
        }

        vm.expectEmit(address(book));
        emit BasketBook.Paid(id, buyer, k + 1, balance, coupon[k], 0);
        vm.expectEmit(address(book));
        emit BasketBook.Repaid(id);
        vm.prank(buyer);
        uint256 amount = book.payoff(id);
        assertEq(amount, balance);

        assertEq(_owed(funder), PRINCIPAL + COUPONS - later, "the principal, this period's coupon and earlier ones");
        assertEq(_owed(treasury), FEE + later, "the coupons of later periods go back to the treasury");
        assertEq(_owed(funder), funderUsdc);
        assertEq(_owed(treasury), treasuryUsdc);
        assertEq(usdc.balanceOf(address(book)), funderUsdc + treasuryUsdc);
        _assertOwedUnits(buyer, 333_333_333, 75_000_000, 1_000_000_000);
        _assertOwedUnits(funder, 0, 0, 0);

        BasketBook.Plan memory p = book.getPlan(id);
        _assertStatus(id, BasketBook.Status.Repaid);
        assertEq(p.balance, 0);
        assertEq(p.paid, k + 1);
        assertEq(book.openPrincipal(basket), 0);
        assertEq(MINTED - usdc.balanceOf(buyer), NOTIONAL + FEE, "paying off early costs the same");
    }

    function test_payoff_anyoneMayPayOff() public {
        uint256 id = _open();
        vm.prank(stranger);
        uint256 amount = book.payoff(id);
        assertEq(amount, PRINCIPAL);
        assertEq(MINTED - usdc.balanceOf(stranger), PRINCIPAL);
        _assertOwedUnits(buyer, 333_333_333, 75_000_000, 1_000_000_000);
        _assertOwedUnits(stranger, 0, 0, 0);
    }
}

contract BasketBookStopTest is BasketBookBase {
    /// @dev The whole outcome of the keep rule for the default plan (the only plan on the book), stopped after `k`
    ///      instalments were paid.
    function _assertKeepRule(uint256 id, uint256 k) internal view {
        uint256 unpaid = PRINCIPAL - k * INSTALMENT;
        BasketBook.Plan memory p = book.getPlan(id);
        assertEq(uint8(p.status), uint8(BasketBook.Status.Stopped), "status");
        assertEq(p.balance, unpaid, "the balance stays at what was unpaid");
        assertEq(p.paid, k);
        assertEq(book.openPrincipal(basket), 0, "nothing is owed any more");

        uint256 funderUsdc = k * INSTALMENT;
        uint256 treasuryUsdc = FEE;
        for (uint256 i; i < 3; ++i) {
            if (i <= k) funderUsdc += coupon[i]; // paid with an instalment, or for the period the plan stopped in
            else treasuryUsdc += coupon[i]; // a period that never started
        }
        assertEq(_owed(funder), funderUsdc, "the funder's USDC");
        assertEq(_owed(treasury), treasuryUsdc, "the treasury's USDC");
        assertEq(usdc.balanceOf(address(book)), funderUsdc + treasuryUsdc, "the book holds exactly what is owed");

        for (uint256 i; i < 3; ++i) {
            uint256 kept = bought[i] * (NOTIONAL - unpaid) / NOTIONAL;
            assertEq(_owedUnits(buyer, i), kept, "the owner keeps what was paid for");
            assertEq(_owedUnits(funder, i), bought[i] - kept, "the funder gets the unpaid units");
            assertEq(stocks[i].balanceOf(address(book)), bought[i]);
        }
    }

    function _units(uint256 a, uint256 b, uint256 c) internal pure returns (uint256[] memory u) {
        u = new uint256[](3);
        (u[0], u[1], u[2]) = (a, b, c);
    }

    // ------------------------------------------------------------------ stop: by the owner

    function test_stop_byOwner_onDayZero() public {
        uint256 id = _open();
        vm.expectEmit(address(book));
        emit BasketBook.Stopped(
            id, buyer, true, 750e6, 17_670_000, 16_490_000, _units(250_000_000, 56_250_000, 750_000_000)
        );
        vm.prank(buyer);
        book.stop(id);

        _assertKeepRule(id, 0);
        assertEq(_owed(funder), 17_670_000, "the coupon of the period in progress");
        assertEq(_owed(treasury), 49_490_000, "the fee and the two later coupons");
        _assertOwedUnits(buyer, 83_333_333, 18_750_000, 250_000_000);
        _assertOwedUnits(funder, 250_000_000, 56_250_000, 750_000_000);
        assertEq(MINTED - usdc.balanceOf(buyer), DOWN + FEE, "the buyer owes nothing more");
    }

    function test_stop_byOwner_afterOnePayment() public {
        uint256 id = _open();
        _pay(id);
        vm.expectEmit(address(book));
        emit BasketBook.Stopped(
            id, buyer, true, 500e6, 11_780_000, 4_710_000, _units(166_666_667, 37_500_000, 500_000_000)
        );
        vm.prank(buyer);
        book.stop(id);

        _assertKeepRule(id, 1);
        assertEq(_owed(funder), 279_450_000, "one instalment and the first two coupons");
        assertEq(_owed(treasury), 37_710_000, "the fee and the last coupon");
        _assertOwedUnits(buyer, 166_666_666, 37_500_000, 500_000_000);
        _assertOwedUnits(funder, 166_666_667, 37_500_000, 500_000_000);
    }

    function test_stop_byOwner_afterTwoPayments() public {
        uint256 id = _open();
        _pay(id);
        _pay(id);
        vm.expectEmit(address(book));
        emit BasketBook.Stopped(id, buyer, true, 250e6, 4_710_000, 0, _units(83_333_334, 18_750_000, 250_000_000));
        vm.prank(buyer);
        book.stop(id);

        _assertKeepRule(id, 2);
        assertEq(_owed(funder), 534_160_000, "two instalments and every coupon");
        assertEq(_owed(treasury), FEE, "nothing goes back to the treasury in the last period");
        _assertOwedUnits(buyer, 249_999_999, 56_250_000, 750_000_000);
        _assertOwedUnits(funder, 83_333_334, 18_750_000, 250_000_000);
    }

    /// @dev The owner's stop is the owner's however late it comes: long past the grace period it is still recorded
    ///      as `byOwner`, with the same outcome.
    function test_stop_byOwner_afterTheGracePeriod() public {
        uint256 id = _open();
        vm.warp(WEDNESDAY_1500 + 35 days + GRACE + 30 days);
        vm.expectEmit(address(book));
        emit BasketBook.Stopped(
            id, buyer, true, 750e6, 17_670_000, 16_490_000, _units(250_000_000, 56_250_000, 750_000_000)
        );
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    // ------------------------------------------------------------------ stop: no price is read

    function test_stop_onASaturday() public {
        uint256 id = _open();
        vm.warp(SATURDAY_1200);
        assertTrue(book.marketClosed(vm.getBlockTimestamp()));
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_withStaleFeeds() public {
        uint256 id = _open();
        vm.warp(WEDNESDAY_1500 + 7 days); // every feed is a week old
        _expectOpenRevert(_quote(), abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500));
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_withDeadFeeds() public {
        uint256 id = _open();
        _setPrice(1, 0);
        _setPrice(2, -1);
        _expectOpenRevert(_quote(), BasketBook.BadPrice.selector);
        vm.etch(address(feeds[0]), ""); // and one feed contract is gone altogether
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_withTheRegistryPaused() public {
        uint256 id = _open();
        for (uint256 i; i < 3; ++i) {
            registry.setPaused(address(stocks[i]), true);
        }
        _expectOpenRevert(
            _quote(), abi.encodeWithSelector(BasketBook.CorporateActionPause.selector, address(stocks[0]))
        );
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_withTheRegistryBroken() public {
        uint256 id = _open();
        registry.setBroken(true);
        _expectOpenRevert(_quote(), abi.encodeWithSignature("Error(string)", "registry down"));
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_whileTheContractIsPaused() public {
        uint256 id = _open();
        vm.prank(admin);
        book.pause();
        _expectOpenRevert(_quote(), Pausable.EnforcedPause.selector);
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_withTheSequencerDown() public {
        TestFeed sequencer = new TestFeed("sequencer", admin);
        vm.prank(admin);
        sequencer.setAnswer(0); // up
        vm.warp(WEDNESDAY_1500 + 1 hours);
        book = _newBook(address(sequencer), address(0), funder, treasury);
        uint256 id = _open();

        vm.prank(admin);
        sequencer.setAnswer(1); // down
        _expectOpenRevert(_quote(), BasketBook.SequencerDown.selector);
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    function test_stop_afterTheBasketIsSwitchedOff() public {
        uint256 id = _open();
        vm.prank(admin);
        book.setBasketLimits(basket, false, 0, 0);
        _expectOpenRevert(_quote(), abi.encodeWithSelector(BasketBook.BasketNotEnabled.selector, basket));
        vm.prank(buyer);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    /// @dev Stopping calls no other contract and moves no token: it only writes down who can claim what. With USDC
    ///      and every stock frozen, so that any call to them fails, a plan in default still stops. Only paying and
    ///      claiming wait for the tokens.
    function test_stop_whileEveryTokenIsFrozen() public {
        uint256 id = _open();
        _pay(id);
        vm.warp(WEDNESDAY_1500 + 70 days + GRACE + 1);

        address[4] memory tokens = [address(usdc), address(stocks[0]), address(stocks[1]), address(stocks[2])];
        bytes[4] memory code;
        for (uint256 i; i < 4; ++i) {
            code[i] = tokens[i].code;
            vm.etch(tokens[i], hex"60006000fd"); // revert on any call
        }
        vm.expectRevert();
        vm.prank(buyer);
        book.pay(id);
        vm.expectRevert();
        book.claimFor(funder, address(usdc));
        vm.expectRevert();
        book.claimFor(buyer, address(stocks[0]));

        vm.prank(stranger);
        book.stop(id);

        for (uint256 i; i < 4; ++i) {
            vm.etch(tokens[i], code[i]);
        }
        _assertKeepRule(id, 1);
        assertEq(book.claimFor(funder, address(usdc)), 279_450_000);
        assertEq(book.claimFor(buyer, address(stocks[0])), 166_666_666);
        assertEq(book.claimFor(funder, address(stocks[0])), 166_666_667);
    }

    // ------------------------------------------------------------------ stop: by anyone, after the grace period

    function test_stop_byStranger_onlyAfterTheGracePeriod() public {
        uint256 id = _open();
        uint256 at = WEDNESDAY_1500 + 35 days + GRACE;
        assertEq(book.defaultAt(id), at);
        bytes memory early = abi.encodeWithSelector(BasketBook.NotInDefault.selector, id, at);

        vm.expectRevert(early); // on day 0
        vm.prank(stranger);
        book.stop(id);

        vm.warp(WEDNESDAY_1500 + 35 days + 1); // the instalment is late, but inside the grace period
        vm.expectRevert(early);
        vm.prank(stranger);
        book.stop(id);

        vm.warp(at); // the last second of the grace period
        vm.expectRevert(early);
        vm.prank(stranger);
        book.stop(id);

        vm.warp(at + 1);
        vm.expectEmit(address(book));
        emit BasketBook.Stopped(
            id, stranger, false, 750e6, 17_670_000, 16_490_000, _units(250_000_000, 56_250_000, 750_000_000)
        );
        vm.prank(stranger);
        book.stop(id);
        _assertKeepRule(id, 0);
        _assertOwedUnits(stranger, 0, 0, 0);
        assertEq(_owed(stranger), 0, "the caller gets nothing for stopping a plan");
    }

    /// @dev Once an instalment is paid, the plan is in default only after the next date's grace period.
    function test_stop_byStranger_afterAPayment_waitsForTheNextDate() public {
        uint256 id = _open();
        _pay(id);
        uint256 at = WEDNESDAY_1500 + 70 days + GRACE;

        vm.warp(WEDNESDAY_1500 + 35 days + GRACE + 1); // past the first date's grace period, which was met
        vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, id, at));
        vm.prank(stranger);
        book.stop(id);

        vm.warp(at + 1);
        vm.expectEmit(address(book));
        emit BasketBook.Stopped(
            id, stranger, false, 500e6, 11_780_000, 4_710_000, _units(166_666_667, 37_500_000, 500_000_000)
        );
        vm.prank(stranger);
        book.stop(id);
        _assertKeepRule(id, 1);
    }

    /// @dev Before the grace period runs out only the owner may stop: not the funder, the treasury, the admin, the
    ///      quote signer or another buyer.
    function test_stop_onlyTheOwnerMayStopEarly() public {
        uint256 id = _open();
        BasketBook.Quote memory q = _quote();
        q.buyer = stranger;
        _openQuote(q); // the stranger owns a plan of its own
        uint256 at = WEDNESDAY_1500 + 35 days + GRACE;

        address[5] memory others = [funder, treasury, admin, signer, stranger];
        for (uint256 i; i < 5; ++i) {
            vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, id, at));
            vm.prank(others[i]);
            book.stop(id);
        }
        vm.prank(buyer);
        book.stop(id);
        _assertStatus(id, BasketBook.Status.Stopped);
    }

    /// @dev A stranger stops a plan on the Saturday after its grace period ran out.
    function test_stop_byStranger_onASaturday() public {
        uint256 id = _open();
        vm.warp(SATURDAY_1200 + 42 days); // the grace period ended on the Monday before
        assertGt(vm.getBlockTimestamp(), WEDNESDAY_1500 + 35 days + GRACE);
        assertTrue(book.marketClosed(vm.getBlockTimestamp()));
        vm.prank(stranger);
        book.stop(id);
        _assertKeepRule(id, 0);
    }

    /// @dev Everything that stops a price being read, at once: a Saturday, feeds stale and reading zero, every
    ///      stock paused and then the registry failing, the basket switched off and the book paused.
    function test_stop_byStranger_whenNothingCanBePriced() public {
        uint256 id = _open();
        _pay(id);
        for (uint256 i; i < 3; ++i) {
            _setPrice(i, 0);
            registry.setPaused(address(stocks[i]), true);
        }
        registry.setBroken(true);
        vm.startPrank(admin);
        book.setBasketLimits(basket, false, 0, 0);
        book.pause();
        vm.stopPrank();
        vm.warp(SATURDAY_1200 + 77 days); // the Saturday after the second date's grace period
        assertGt(vm.getBlockTimestamp(), WEDNESDAY_1500 + 70 days + GRACE);

        vm.prank(stranger);
        book.stop(id);
        _assertKeepRule(id, 1);
    }

    // ------------------------------------------------------------------ stop: what is left behind

    function test_stop_endsThatPlanOnly() public {
        uint256 a = _open();
        uint256 b = _open();
        assertEq(book.openPrincipal(basket), 1500e6);

        vm.prank(buyer);
        book.stop(a);
        assertEq(book.openPrincipal(basket), 750e6, "open principal drops by what was unpaid");
        BasketBook.Plan memory p = book.getPlan(a);
        assertEq(uint8(p.status), uint8(BasketBook.Status.Stopped));
        assertEq(p.balance, 750e6, "the balance stays at the unpaid amount");
        assertEq(p.paid, 0);
        assertEq(p.units.length, 3, "the record of what was bought stays");
        assertEq(book.nextDue(a), 0);
        assertEq(book.defaultAt(a), 0);
        assertEq(book.nextPayment(a), 0);
        uint256[] memory kept = book.ownedUnits(a);
        assertEq(kept[0], 83_333_333);
        assertEq(kept[1], 18_750_000);
        assertEq(kept[2], 250_000_000);

        _assertStatus(b, BasketBook.Status.Active);
        assertEq(_pay(b), INSTALMENT);
        assertEq(book.openPrincipal(basket), 500e6);
    }

    function test_stop_everyoneClaimsWhatIsTheirs() public {
        uint256 id = _open();
        _pay(id);
        vm.prank(buyer);
        book.stop(id);

        for (uint256 i; i < 3; ++i) {
            book.claimFor(buyer, address(stocks[i]));
            book.claimFor(funder, address(stocks[i]));
        }
        book.claimFor(funder, address(usdc));
        book.claimFor(treasury, address(usdc));

        uint256[3] memory kept = [uint256(166_666_666), 37_500_000, 500_000_000];
        uint256[3] memory unpaid = [uint256(166_666_667), 37_500_000, 500_000_000];
        for (uint256 i; i < 3; ++i) {
            assertEq(stocks[i].balanceOf(buyer), kept[i]);
            assertEq(stocks[i].balanceOf(funder), unpaid[i]);
            assertEq(stocks[i].balanceOf(address(book)), 0, "the book is empty");
        }
        assertEq(usdc.balanceOf(funder), MINTED - PRINCIPAL + INSTALMENT + 17_670_000 + 11_780_000);
        assertEq(usdc.balanceOf(treasury), MINTED - COUPONS + FEE + 4_710_000);
        assertEq(usdc.balanceOf(address(book)), 0, "the book is empty");
    }

    // ------------------------------------------------------------------ the research "bad month" row

    /// @dev A $1,000 position with 25% down, a $33 fee, instalments due on days 35, 70 and 98 with coupons of
    ///      $17.67, $11.78 and $4.71, and no grace. The buyer pays only the down payment, the stocks fall 30% and
    ///      the plan is stopped after day 35.
    function test_stop_badMonthRow_exactNumbers() public {
        BasketBook.Quote memory q = _quoteOf(
            750e6, 2500, 33e6, _dueOf(35 days, 70 days, 98 days), _couponsOf(17_670_000, 11_780_000, 4_710_000), 0
        );
        uint256 id = _openQuote(q);
        assertEq(MINTED - usdc.balanceOf(buyer), 283e6, "the buyer pays $250 down and the $33 fee");
        assertEq(MINTED - usdc.balanceOf(funder), 750e6);
        assertEq(MINTED - usdc.balanceOf(treasury), 34_160_000);

        vm.warp(WEDNESDAY_1500 + 35 days);
        for (uint256 i; i < 3; ++i) {
            _setPrice(i, prices[i] * 7 / 10);
        }
        // on day 35 itself the instalment is not late yet
        vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, id, WEDNESDAY_1500 + 35 days));
        vm.prank(stranger);
        book.stop(id);

        vm.warp(WEDNESDAY_1500 + 35 days + 1);
        vm.prank(stranger);
        book.stop(id);

        assertEq(_owed(funder), 17_670_000, "the funder is paid the first period's coupon");
        assertEq(_owed(treasury), 33e6 + 11_780_000 + 4_710_000, "the fee and the two coupons that come back");
        assertEq(usdc.balanceOf(address(book)), _owed(funder) + _owed(treasury), "the book holds the two claims");
        assertEq(usdc.balanceOf(address(book)), 67_160_000);

        // The buyer keeps a quarter of every stock, rounded down, and the funder gets the rest. 3.33333333, 0.75
        // and 10 shares were bought; only the first does not divide by four, and its odd unit goes to the funder.
        uint128[] memory units = book.getPlan(id).units;
        for (uint256 i; i < 3; ++i) {
            uint256 kept = uint256(units[i]) * 25 / 100;
            assertEq(_owedUnits(buyer, i), kept);
            assertEq(_owedUnits(funder, i), units[i] - kept);
        }
        _assertOwedUnits(buyer, 83_333_333, 18_750_000, 250_000_000);
        _assertOwedUnits(funder, 250_000_000, 56_250_000, 750_000_000);

        _assertStatus(id, BasketBook.Status.Stopped);
        assertEq(book.getPlan(id).balance, 750e6);
        assertEq(book.openPrincipal(basket), 0);
        assertEq(MINTED - usdc.balanceOf(buyer), 283e6, "the buyer owes nothing more");
    }
}

contract BasketBookConservationTest is BasketBookBase {
    /// @dev One fuzz run: the plan as quoted, and what the test itself has worked out about it so far. Nothing in
    ///      here is read back from the book.
    struct Run {
        uint256 id;
        uint256 principal;
        uint256 notional;
        uint256 fee;
        uint256 n; // instalments
        uint256 instalment;
        uint256 grace;
        uint32[] due;
        uint128[] coupons;
        uint256 couponsIn; // every coupon the treasury put in
        uint256[3] units;
        uint256 balance; // USDC unpaid
        uint256 paid; // payments made
        uint256 paidUsdc; // the sum of those payments
        uint256 toFunder; // coupons paid to the funder
        uint256 toTreasury; // coupons returned to the treasury
        bool ended;
        bool stopped;
    }

    /// @dev A random plan, a random number of payments (the owner and a stranger in turn), then nothing, a stop by
    ///      the owner, a stop by a stranger after the grace period, or a payoff. Nobody claims. After every step:
    ///      (a) the USDC the book holds is what the funder and the treasury can claim plus the coupons of the
    ///          periods still to come, and exactly the two claims once the plan has ended;
    ///      (b) of every stock, the book holds the owner's and the funder's claims plus the units not yet paid for,
    ///          and once the plan has ended the two claims are all the units bought;
    ///      (c) once the plan has ended, the coupons paid to the funder and those returned to the treasury add up
    ///          to the coupons put in.
    function testFuzz_conservation(
        uint256 seed,
        uint256 principal,
        uint256 downBps,
        uint256 periods,
        uint256 pays,
        uint256 ending
    ) public {
        Run memory r = _openRandom(seed, principal, downBps, periods);
        _check(r);

        pays = bound(pays, 0, r.n);
        for (uint256 i; i < pays && !r.ended; ++i) {
            _payOne(r, i % 2 == 0 ? buyer : stranger);
            _check(r);
        }
        if (!r.ended) {
            ending = bound(ending, 0, 3);
            if (ending == 1) _stop(r, buyer);
            else if (ending == 2) _stop(r, stranger);
            else if (ending == 3) _payOff(r);
            _check(r);
        }
        _checkPlan(r);
    }

    function _rand(uint256 seed, uint256 k) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(seed, k)));
    }

    /// @dev A plan anywhere inside the wide envelope: $1 to $1,000,000 (small plans as often as large ones), 25%
    ///      to 90% down, 1 to 24 instalments 60 seconds to 366 days apart, up to 30 days of grace, a fee up to 10%
    ///      of the position and coupons up to 10% in all, some of them zero.
    function _openRandom(uint256 seed, uint256 principal, uint256 downBps, uint256 periods)
        internal
        returns (Run memory r)
    {
        r.principal = bound(principal, 1e6, 10 ** bound(_rand(seed, 0), 7, 12));
        downBps = bound(downBps, 2500, 9000);
        r.n = bound(periods, 1, 24);
        r.notional = r.principal + (r.principal * downBps + (10_000 - downBps) - 1) / (10_000 - downBps);
        r.fee = bound(_rand(seed, 1), 0, r.notional / 10);
        r.grace = bound(_rand(seed, 2), 0, 30 days);
        r.instalment = ((r.principal + r.n - 1) / r.n + 9_999) / 10_000 * 10_000; // equal parts, up to a cent
        r.balance = r.principal;
        r.units = _unitsBought(r.notional);

        r.due = new uint32[](r.n);
        r.coupons = new uint128[](r.n);
        uint256 at;
        for (uint256 i; i < r.n; ++i) {
            at += bound(_rand(seed, 100 + i), 60, 366 days);
            r.due[i] = uint32(at);
            uint256 c = _rand(seed, 200 + i);
            r.coupons[i] = c % 4 == 0 ? 0 : uint128(bound(c, 0, r.notional / 10 / r.n));
            r.couponsIn += r.coupons[i];
        }

        r.id = _openQuote(
            _quoteOf(uint128(r.principal), uint16(downBps), uint128(r.fee), r.due, r.coupons, uint32(r.grace))
        );
        BasketBook.Plan memory p = book.getPlan(r.id);
        assertEq(p.instalment, r.instalment);
        for (uint256 i; i < 3; ++i) {
            assertEq(p.units[i], r.units[i]);
        }
    }

    /// @dev One instalment; everything that is left on the last one, or when one instalment covers it.
    function _payOne(Run memory r, address payer) internal {
        uint256 amount = r.paid + 1 == r.n || r.instalment >= r.balance ? r.balance : r.instalment;
        assertEq(book.nextPayment(r.id), amount);
        vm.prank(payer);
        uint256 pulled = book.pay(r.id);
        assertEq(pulled, amount);
        r.balance -= amount;
        r.paidUsdc += amount;
        _settleCoupons(r, r.balance == 0);
        r.paid += 1;
    }

    function _payOff(Run memory r) internal {
        vm.prank(buyer);
        uint256 pulled = book.payoff(r.id);
        assertEq(pulled, r.balance);
        r.paidUsdc += r.balance;
        r.balance = 0;
        _settleCoupons(r, true);
        r.paid += 1;
    }

    /// @dev The owner stops at once. Anyone else has to wait until the next instalment is late by more than the
    ///      grace period.
    function _stop(Run memory r, address who) internal {
        if (who != buyer) {
            uint256 at = WEDNESDAY_1500 + r.due[r.paid] + r.grace;
            vm.warp(at);
            vm.expectRevert(abi.encodeWithSelector(BasketBook.NotInDefault.selector, r.id, at));
            vm.prank(who);
            book.stop(r.id);
            vm.warp(at + 1);
        }
        vm.prank(who);
        book.stop(r.id);
        _settleCoupons(r, true);
        r.stopped = true;
    }

    /// @dev The coupon of the period in progress is the funder's. When the plan ends in that period, the coupons
    ///      of the later ones go back to the treasury.
    function _settleCoupons(Run memory r, bool ends) internal pure {
        r.toFunder += r.coupons[r.paid];
        if (!ends) return;
        for (uint256 i = r.paid + 1; i < r.n; ++i) {
            r.toTreasury += r.coupons[i];
        }
        r.ended = true;
    }

    function _check(Run memory r) internal view {
        _checkUsdc(r);
        _checkUnits(r);
        assertEq(book.openPrincipal(basket), r.ended ? 0 : r.balance, "principal still owed");
    }

    function _checkUsdc(Run memory r) internal view {
        uint256 held = usdc.balanceOf(address(book));
        uint256 funderUsdc = _owed(funder);
        uint256 treasuryUsdc = _owed(treasury);
        // the coupons of periods still to come are held for the plan and are nobody's yet
        uint256 pending = r.couponsIn - r.toFunder - r.toTreasury;

        assertEq(funderUsdc, r.paidUsdc + r.toFunder, "funder: every payment and the coupons paid");
        assertEq(treasuryUsdc, r.fee + r.toTreasury, "treasury: the fee and the coupons returned");
        assertEq(held, funderUsdc + treasuryUsdc + pending, "(a) USDC held = the two claims + coupons still held");
        if (r.ended) {
            assertEq(held, funderUsdc + treasuryUsdc, "(a) ended: the book holds exactly the two claims");
            assertEq(funderUsdc - r.paidUsdc + treasuryUsdc - r.fee, r.couponsIn, "(c) every coupon paid or returned");
        }
    }

    function _checkUnits(Run memory r) internal view {
        uint256[] memory owned = book.ownedUnits(r.id);
        for (uint256 i; i < 3; ++i) {
            uint256 mine = r.units[i] * (r.notional - r.balance) / r.notional;
            uint256 ownerUnits = _owedUnits(buyer, i);
            uint256 funderUnits = _owedUnits(funder, i);
            assertEq(owned[i], mine, "owned = units x the share paid, rounded down");
            assertEq(ownerUnits, mine, "the owner has been credited what is owned");
            assertEq(funderUnits, r.stopped ? r.units[i] - mine : 0, "the funder gets units only on a stop");
            uint256 unpaid = r.ended ? 0 : r.units[i] - owned[i];
            assertEq(stocks[i].balanceOf(address(book)), ownerUnits + funderUnits + unpaid, "(b) units held");
            if (r.ended) assertEq(ownerUnits + funderUnits, r.units[i], "(b) ended: every unit is someone's");
        }
    }

    function _checkPlan(Run memory r) internal view {
        BasketBook.Plan memory p = book.getPlan(r.id);
        BasketBook.Status expected =
            !r.ended ? BasketBook.Status.Active : r.stopped ? BasketBook.Status.Stopped : BasketBook.Status.Repaid;
        assertEq(uint8(p.status), uint8(expected), "status");
        assertEq(p.balance, r.balance, "balance");
        assertEq(p.paid, r.paid, "payments made");
        if (expected == BasketBook.Status.Repaid) assertEq(r.paidUsdc, r.principal, "repaid: the principal, no more");
    }

    /// @dev Two buyers and two plans of different shapes on one book: what the book holds is the sum of what the
    ///      plans account for.
    function test_twoPlansShareTheBook() public {
        uint256 a = _open(); // the buyer's default plan
        // the stranger's: $1,000 from the funder, 40% down, two instalments
        BasketBook.Quote memory q = _plainQuote(1000e6, 4000, 2);
        q.buyer = stranger;
        q.fee = 10e6;
        (q.coupons[0], q.coupons[1]) = (5e6, 3e6);
        uint256 b = _openQuote(q);
        uint256[3] memory unitsB = _unitsBought(1000e6 + 666_666_667);

        assertEq(book.openPrincipal(basket), 1750e6);
        assertEq(usdc.balanceOf(address(book)), FEE + COUPONS + 10e6 + 8e6, "both fees and every coupon");
        for (uint256 i; i < 3; ++i) {
            assertEq(stocks[i].balanceOf(address(book)), bought[i] + unitsB[i]);
        }

        _pay(a);
        vm.prank(stranger);
        book.pay(b);
        vm.prank(buyer);
        book.stop(a); // with $500 unpaid
        vm.prank(stranger);
        book.pay(b); // repaid

        _assertStatus(a, BasketBook.Status.Stopped);
        _assertStatus(b, BasketBook.Status.Repaid);
        assertEq(book.openPrincipal(basket), 0);
        // the first plan's instalment and first two coupons; the second plan's principal and both coupons
        assertEq(_owed(funder), INSTALMENT + 17_670_000 + 11_780_000 + 1000e6 + 8e6);
        assertEq(_owed(treasury), FEE + 4_710_000 + 10e6);
        assertEq(usdc.balanceOf(address(book)), _owed(funder) + _owed(treasury));
        for (uint256 i; i < 3; ++i) {
            uint256 kept = bought[i] / 2;
            assertEq(_owedUnits(buyer, i), kept);
            assertEq(_owedUnits(stranger, i), unitsB[i]);
            assertEq(_owedUnits(funder, i), bought[i] - kept);
            assertEq(stocks[i].balanceOf(address(book)), bought[i] + unitsB[i]);
        }
    }
}

contract BasketBookClaimTest is BasketBookBase {
    // ------------------------------------------------------------------ claim

    function test_claim_paysOutToAnyAddress() public {
        uint256 id = _open();
        _pay(id);
        address safe = makeAddr("safe");

        vm.expectEmit(address(book));
        emit BasketBook.Claimed(funder, address(usdc), safe, 267_670_000);
        vm.prank(funder);
        uint256 amount = book.claim(address(usdc), safe);
        assertEq(amount, 267_670_000);
        assertEq(usdc.balanceOf(safe), 267_670_000);
        assertEq(usdc.balanceOf(funder), MINTED - PRINCIPAL, "nothing went to the caller");
        assertEq(_owed(funder), 0);
        assertEq(_owed(treasury), FEE, "other accounts' claims are untouched");

        vm.expectEmit(address(book));
        emit BasketBook.Claimed(buyer, address(stocks[0]), buyer, 166_666_666);
        vm.prank(buyer);
        amount = book.claim(address(stocks[0]), buyer);
        assertEq(amount, 166_666_666);
        assertEq(stocks[0].balanceOf(buyer), 166_666_666);
        assertEq(_owedUnits(buyer, 0), 0);
        assertEq(_owedUnits(buyer, 1), 37_500_000, "one claim per token");
    }

    function test_claimFor_paysTheAccountItself() public {
        _open();
        vm.expectEmit(address(book));
        emit BasketBook.Claimed(treasury, address(usdc), treasury, FEE);
        vm.prank(stranger);
        uint256 amount = book.claimFor(treasury, address(usdc));
        assertEq(amount, FEE);
        assertEq(usdc.balanceOf(treasury), MINTED - COUPONS + FEE);
        assertEq(usdc.balanceOf(stranger), MINTED, "the caller gets nothing");
        assertEq(_owed(treasury), 0);

        vm.prank(stranger);
        amount = book.claimFor(buyer, address(stocks[2]));
        assertEq(amount, 250_000_000);
        assertEq(stocks[2].balanceOf(buyer), 250_000_000);
    }

    function test_claim_nothingToClaim() public {
        vm.expectRevert(BasketBook.NothingToClaim.selector);
        vm.prank(stranger);
        book.claim(address(usdc), stranger);
        vm.expectRevert(BasketBook.NothingToClaim.selector);
        book.claimFor(stranger, address(usdc));

        _open();
        vm.expectRevert(BasketBook.NothingToClaim.selector); // nothing is the funder's before the first payment
        vm.prank(funder);
        book.claim(address(usdc), funder);
        vm.expectRevert(BasketBook.NothingToClaim.selector); // a token the book never credited
        vm.prank(buyer);
        book.claim(address(market), buyer);

        vm.prank(treasury);
        book.claim(address(usdc), treasury);
        vm.expectRevert(BasketBook.NothingToClaim.selector); // already claimed
        vm.prank(treasury);
        book.claim(address(usdc), treasury);
        vm.expectRevert(BasketBook.NothingToClaim.selector);
        book.claimFor(treasury, address(usdc));
    }

    function test_claim_zeroRecipient() public {
        _open();
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        vm.prank(treasury);
        book.claim(address(usdc), address(0));
        assertEq(_owed(treasury), FEE, "still there to claim");
    }

    /// @dev Claims add up across plans and across payments, and a later credit can be claimed again.
    function test_claim_addsUpAcrossPlans() public {
        uint256 a = _open();
        uint256 b = _open();
        _pay(a);
        _pay(b);
        assertEq(_owed(funder), 2 * 267_670_000);
        assertEq(_owedUnits(buyer, 0), 2 * 166_666_666);
        book.claimFor(funder, address(usdc));
        assertEq(usdc.balanceOf(funder), MINTED - 2 * uint256(PRINCIPAL) + 2 * 267_670_000);

        _pay(a);
        assertEq(_owed(funder), INSTALMENT + 11_780_000);
        book.claimFor(funder, address(usdc));
        assertEq(_owed(funder), 0);
    }

    /// @dev What a plan owes is written down, never sent. A funder whose address USDC refuses to pay (a frozen
    ///      address, say) cannot hold up the buyer's payments or a stop, and collects at another address.
    function test_claim_anUnpayableFunderHoldsUpNothing() public {
        uint256 id = _open();
        bytes memory refused = abi.encodeWithSignature("Refused()");
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(IERC20.transfer.selector, funder), refused);

        _pay(id);
        _pay(id);
        vm.prank(buyer);
        book.stop(id);
        assertEq(_owed(funder), 534_160_000);

        vm.expectRevert(refused);
        book.claimFor(funder, address(usdc));
        vm.expectRevert(refused);
        vm.prank(funder);
        book.claim(address(usdc), funder);
        assertEq(_owed(funder), 534_160_000, "still there to claim");

        address safe = makeAddr("safe");
        vm.prank(funder);
        book.claim(address(usdc), safe);
        assertEq(usdc.balanceOf(safe), 534_160_000);
        assertEq(_owed(funder), 0);
        book.claimFor(treasury, address(usdc)); // nobody else is held up either
    }
}

contract BasketBookAdminTest is BasketBookBase {
    function test_constructor_storesTheSetup() public view {
        assertEq(address(book.usdc()), address(usdc));
        assertEq(book.usdcDecimals(), 6);
        assertEq(book.cent(), 10_000);
        assertEq(address(book.sequencerFeed()), address(0));
        assertEq(address(book.calendar()), address(0));
        assertEq(address(book.oracleRegistry()), address(registry));
        assertEq(book.owner(), admin);
        assertEq(book.quoteSigner(), signer);
        assertEq(book.funder(), funder);
        assertEq(book.treasury(), treasury);
        assertEq(abi.encode(book.terms()), abi.encode(_wideTerms()));
        assertEq(book.basketCount(), 1);
        assertEq(book.planCount(), 0);
        assertFalse(book.paused());
    }

    function test_constructor_validation() public {
        BasketBook.Terms memory t = _wideTerms();
        address u = address(usdc);
        address r = address(registry);
        address noCode = makeAddr("no code");

        vm.expectRevert(BasketBook.ZeroAddress.selector);
        new BasketBook(address(0), address(0), address(0), r, admin, signer, funder, treasury, t);
        vm.expectRevert(BasketBook.BadConfig.selector); // a calendar with no code
        new BasketBook(u, address(0), noCode, r, admin, signer, funder, treasury, t);
        vm.expectRevert(); // a calendar that cannot answer
        new BasketBook(u, address(0), r, r, admin, signer, funder, treasury, t);
        vm.expectRevert(BasketBook.BadConfig.selector); // a registry with no code
        new BasketBook(u, address(0), address(0), noCode, admin, signer, funder, treasury, t);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new BasketBook(u, address(0), address(0), r, address(0), signer, funder, treasury, t);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        new BasketBook(u, address(0), address(0), r, admin, address(0), funder, treasury, t);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        new BasketBook(u, address(0), address(0), r, admin, signer, address(0), treasury, t);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        new BasketBook(u, address(0), address(0), r, admin, signer, funder, address(0), t);
        t.minPeriods = 0;
        vm.expectRevert(BasketBook.BadConfig.selector);
        new BasketBook(u, address(0), address(0), r, admin, signer, funder, treasury, t);

        // without a registry the pause check is skipped
        BasketBook bare =
            new BasketBook(u, address(0), address(0), address(0), admin, signer, funder, treasury, _wideTerms());
        assertEq(address(bare.oracleRegistry()), address(0));
    }

    /// @dev Instalments are whole cents of whatever dollar the book is built on: up to 18 decimals, and one unit
    ///      when the dollar has no more than two.
    function test_constructor_centFollowsTheDollarsDecimals() public {
        uint8[5] memory decimals = [0, 2, 3, 6, 18];
        uint256[5] memory cents = [uint256(1), 1, 10, 10_000, 1e16];
        for (uint256 i; i < 5; ++i) {
            vm.mockCall(address(usdc), abi.encodeWithSignature("decimals()"), abi.encode(decimals[i]));
            BasketBook b = _newBook(address(0), address(0), funder, treasury);
            assertEq(b.usdcDecimals(), decimals[i]);
            assertEq(b.cent(), cents[i]);
            assertEq(b.instalmentFor(1, 1), cents[i], "never less than a cent");
        }
        vm.mockCall(address(usdc), abi.encodeWithSignature("decimals()"), abi.encode(uint8(19)));
        vm.expectRevert(BasketBook.BadConfig.selector);
        new BasketBook(
            address(usdc), address(0), address(0), address(registry), admin, signer, funder, treasury, _wideTerms()
        );
    }

    // ------------------------------------------------------------------ baskets

    function test_addBasket_storesTheBasket() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        vm.expectEmit(address(book));
        emit BasketBook.BasketAdded(2, "Second");
        vm.prank(admin);
        uint32 id = book.addBasket("Second", s, f, m, w, 12 hours, 3000, 250, 5e6, 6e6);
        assertEq(id, 2);
        assertEq(book.basketCount(), 2);

        BasketBook.Basket memory bk = book.getBasket(id);
        assertTrue(bk.enabled);
        assertEq(bk.minDownBps, 3000);
        assertEq(bk.bandBps, 250);
        assertEq(bk.maxFeedAge, 12 hours);
        assertEq(bk.maxPrincipal, 5e6);
        assertEq(bk.maxOpen, 6e6);
        assertEq(bk.name, "Second");
        assertEq(bk.legs.length, 3);
        for (uint256 i; i < 3; ++i) {
            assertEq(bk.legs[i].stock, address(stocks[i]));
            assertEq(bk.legs[i].weightBps, weights[i]);
            assertEq(bk.legs[i].stockDecimals, 8);
            assertEq(bk.legs[i].feedDecimals, 8);
            assertEq(address(bk.legs[i].feed), address(feeds[i]));
            assertEq(address(bk.legs[i].market), address(market));
        }
        assertEq(book.capacityLeft(id), 6e6);
        assertEq(book.getBasket(99).legs.length, 0, "no such basket");
    }

    function test_addBasket_validation() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        vm.startPrank(admin);

        // limits
        vm.expectRevert(BasketBook.BadConfig.selector); // no feed age
        book.addBasket("x", s, f, m, w, 0, 2500, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector); // feed age over 25 hours
        book.addBasket("x", s, f, m, w, 25 hours + 1, 2500, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector); // no down payment
        book.addBasket("x", s, f, m, w, 25 hours, 0, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector); // down payment over 90%
        book.addBasket("x", s, f, m, w, 25 hours, 9001, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector); // price band over 3%
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 301, 1, 1);
        assertEq(book.addBasket("widest", s, f, m, w, 25 hours, 9000, 300, 1, 1), 2);
        assertEq(book.addBasket("tightest", s, f, m, w, 1, 1, 0, 1, 1), 3);

        // weights must add up to 10,000, and none may be zero
        w[2] = 1999;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        w[2] = 2001;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        (w[1], w[2]) = (5000, 0);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        (w[1], w[2]) = (3000, 2000);

        // the same stock twice
        s[2] = s[0];
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        s[2] = address(stocks[2]);

        // zero addresses
        s[1] = address(0);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        s[1] = address(stocks[1]);
        f[1] = address(0);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        f[1] = address(feeds[1]);
        m[1] = address(0);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        m[1] = address(market);

        // one entry per stock in every list, and at least one stock
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, new address[](2), m, w, 25 hours, 2500, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, new address[](4), w, 25 hours, 2500, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, new uint16[](2), 25 hours, 2500, 100, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", new address[](0), new address[](0), new address[](0), new uint16[](0), 1, 1, 0, 1, 1);

        assertEq(book.addBasket("fine", s, f, m, w, 25 hours, 2500, 100, 1, 1), 4, "untouched, the lists are good");
        vm.stopPrank();
        assertEq(book.basketCount(), 4, "a refused basket takes no id");
    }

    /// @dev A stock's and a feed's decimals are read once, when the basket is added: 18 at most.
    function test_addBasket_decimals() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        bytes memory decimals = abi.encodeWithSignature("decimals()");
        vm.startPrank(admin);

        vm.mockCall(s[1], decimals, abi.encode(uint8(19)));
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        vm.mockCall(s[1], decimals, abi.encode(uint8(18)));
        vm.mockCall(f[1], decimals, abi.encode(uint8(19)));
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        vm.mockCall(f[1], decimals, abi.encode(uint8(18)));
        uint32 id = book.addBasket("18", s, f, m, w, 25 hours, 2500, 100, 1, 1);
        vm.stopPrank();

        BasketBook.Leg[] memory legs = book.getBasket(id).legs;
        assertEq(legs[1].stockDecimals, 18);
        assertEq(legs[1].feedDecimals, 18);
        assertEq(legs[0].stockDecimals, 8);
        assertEq(legs[0].feedDecimals, 8);
    }

    /// @dev `n` new stocks, all priced off the first feed ($150) and listed on the test market, with weights that
    ///      add up to 10,000.
    function _manyLegs(uint256 n)
        internal
        returns (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w)
    {
        s = new address[](n);
        f = new address[](n);
        m = new address[](n);
        w = new uint16[](n);
        vm.startPrank(admin);
        for (uint256 i; i < n; ++i) {
            TestStock stock = new TestStock("Many", "MANY", admin);
            stock.setMinter(address(market));
            market.list(address(stock), address(feeds[0]));
            s[i] = address(stock);
            f[i] = address(feeds[0]);
            m[i] = address(market);
            w[i] = uint16(i == n - 1 ? 10_000 - (n - 1) * (10_000 / n) : 10_000 / n);
        }
        vm.stopPrank();
    }

    function test_addBasket_sixteenStocksAtMost() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _manyLegs(17);
        vm.expectRevert(BasketBook.BadConfig.selector);
        vm.prank(admin);
        book.addBasket("17", s, f, m, w, 25 hours, 2500, 100, MAX_PRINCIPAL, type(uint128).max);

        (s, f, m, w) = _manyLegs(16); // 6.25% each
        vm.prank(admin);
        uint32 id = book.addBasket("16", s, f, m, w, 25 hours, 2500, 100, MAX_PRINCIPAL, type(uint128).max);

        // the default plan on it: $62.50 of each stock at $150, and the keep rule on all sixteen
        BasketBook.Quote memory q = _quote();
        q.basket = id;
        uint256 planId = _openQuote(q);
        vm.prank(buyer);
        book.stop(planId);
        for (uint256 i; i < 16; ++i) {
            assertEq(book.getPlan(planId).units[i], 41_666_666);
            assertEq(book.claimable(buyer, s[i]), 10_416_666, "a quarter, rounded down");
            assertEq(book.claimable(funder, s[i]), 31_250_000, "the rest");
        }
        assertEq(usdc.balanceOf(address(book)), _owed(funder) + _owed(treasury));
    }

    /// @dev A basket's minimum down payment, feed age, largest plan and cap are its own.
    function test_addBasket_eachBasketKeepsItsOwnRules() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        vm.prank(admin);
        uint32 strict = book.addBasket("Strict", s, f, m, w, 12 hours, 4000, 0, 500e6, 600e6);

        BasketBook.Quote memory q = _plainQuote(300e6, 3999, 3);
        q.basket = strict;
        _expectOpenRevert(q, BasketBook.BadTerms.selector); // under its 40% minimum
        q = _plainQuote(500e6 + 1, 4000, 3);
        q.basket = strict;
        _expectOpenRevert(q, BasketBook.BadTerms.selector); // over its largest plan
        q = _plainQuote(300e6, 4000, 3);
        q.basket = strict;
        _openQuote(q);
        q = _plainQuote(300e6 + 1, 4000, 3);
        q.basket = strict;
        _expectOpenRevert(q, abi.encodeWithSelector(BasketBook.CapExceeded.selector, strict, 600e6 + 1, 600e6));
        assertEq(book.openPrincipal(strict), 300e6);
        assertEq(book.openPrincipal(basket), 0, "each basket counts its own open principal");

        vm.warp(WEDNESDAY_1500 + 12 hours + 1); // too old for the strict basket, fine for the first
        q = _plainQuote(300e6, 4000, 3);
        q.basket = strict;
        _expectOpenRevert(q, abi.encodeWithSelector(BasketBook.StalePrice.selector, WEDNESDAY_1500));
        _open();
    }

    function test_setBasketLimits() public {
        BasketBook.Basket memory before = book.getBasket(basket);
        vm.expectEmit(address(book));
        emit BasketBook.BasketLimitsSet(basket, false, 5e6, 6e6);
        vm.prank(admin);
        book.setBasketLimits(basket, false, 5e6, 6e6);

        BasketBook.Basket memory bk = book.getBasket(basket);
        assertFalse(bk.enabled);
        assertEq(bk.maxPrincipal, 5e6);
        assertEq(bk.maxOpen, 6e6);
        // everything else was fixed when the basket was added
        assertEq(bk.minDownBps, before.minDownBps);
        assertEq(bk.bandBps, before.bandBps);
        assertEq(bk.maxFeedAge, before.maxFeedAge);
        assertEq(bk.name, before.name);
        assertEq(abi.encode(bk.legs), abi.encode(before.legs));

        vm.startPrank(admin);
        vm.expectRevert(BasketBook.BadConfig.selector); // ids start at 1
        book.setBasketLimits(0, true, 1, 1);
        vm.expectRevert(BasketBook.BadConfig.selector); // never added
        book.setBasketLimits(99, true, 1, 1);
        vm.stopPrank();
    }

    // ------------------------------------------------------------------ terms

    function test_setTerms_validation() public {
        BasketBook.Terms memory t;
        vm.startPrank(admin);

        t = _wideTerms();
        t.minPeriods = 0;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        (t.minPeriods, t.maxPeriods) = (5, 4);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        t.maxPeriods = 25;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        t.minGap = 0;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        (t.minGap, t.maxGap) = (31 days, 30 days);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        t.maxGap = 366 days + 1;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        (t.minGrace, t.maxGrace) = (6 days, 5 days);
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        (t.maxGap, t.maxGrace) = (30 days, 30 days + 1); // grace longer than the longest gap
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        t.maxFeeBps = 2001;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        t = _wideTerms();
        t.maxCouponBps = 3001;
        vm.expectRevert(BasketBook.BadConfig.selector);
        book.setTerms(t);

        assertEq(abi.encode(book.terms()), abi.encode(_wideTerms()), "a refused envelope changes nothing");

        // the outer ceilings themselves are allowed, and so is a single point
        t = BasketBook.Terms({
            minPeriods: 24,
            maxPeriods: 24,
            minGap: 366 days,
            maxGap: 366 days,
            minGrace: 366 days,
            maxGrace: 366 days,
            maxFeeBps: 2000,
            maxCouponBps: 3000
        });
        vm.expectEmit(address(book));
        emit BasketBook.TermsSet(t);
        book.setTerms(t);
        assertEq(abi.encode(book.terms()), abi.encode(t));
        vm.stopPrank();
    }

    /// @dev The envelope is read when a plan opens: a quote signed under the old one is refused under the new one.
    function test_setTerms_appliesToQuotesNotYetOpened() public {
        BasketBook.Quote memory q = _quote();
        BasketBook.Terms memory t = _wideTerms();
        t.maxFeeBps = 329; // the default fee is 3.3% of the position
        vm.prank(admin);
        book.setTerms(t);
        _expectOpenRevert(q, BasketBook.BadTerms.selector);

        t.maxFeeBps = 330;
        vm.prank(admin);
        book.setTerms(t);
        _openQuote(q);
    }

    // ------------------------------------------------------------------ signer, funder and treasury

    function test_setQuoteSigner_invalidatesOldQuotes() public {
        BasketBook.Quote memory q = _quote();
        bytes memory oldSig = _sign(book, q);
        uint256 newKey = 0xB0B;
        address newSigner = vm.addr(newKey);

        vm.expectEmit(address(book));
        emit BasketBook.QuoteSignerSet(newSigner);
        vm.prank(admin);
        book.setQuoteSigner(newSigner);
        assertEq(book.quoteSigner(), newSigner);

        vm.expectRevert(BasketBook.BadSignature.selector);
        vm.prank(buyer);
        book.openPlan(q, oldSig, MAX);

        bytes memory newSig = _signWith(newKey, book, q);
        vm.prank(buyer);
        book.openPlan(q, newSig, MAX);
    }

    /// @dev A plan keeps the funder and the treasury it was opened with.
    function test_setFunderAndTreasury_onlyNewPlans() public {
        uint256 a = _open();
        address funder2 = makeAddr("funder2");
        address treasury2 = makeAddr("treasury2");
        vm.startPrank(admin);
        usdc.mint(funder2, MINTED);
        usdc.mint(treasury2, MINTED);
        vm.expectEmit(address(book));
        emit BasketBook.FunderSet(funder2);
        book.setFunder(funder2);
        vm.expectEmit(address(book));
        emit BasketBook.TreasurySet(treasury2);
        book.setTreasury(treasury2);
        vm.stopPrank();
        vm.prank(funder2);
        usdc.approve(address(book), MAX);
        vm.prank(treasury2);
        usdc.approve(address(book), MAX);
        assertEq(book.funder(), funder2);
        assertEq(book.treasury(), treasury2);

        // the open plan still pays its own funder
        _pay(a);
        assertEq(_owed(funder), 267_670_000);
        assertEq(_owed(funder2), 0);

        // a new plan is funded by the new funder, and its fee and coupons are the new treasury's
        uint256 b = _open();
        assertEq(book.getPlan(a).funder, funder);
        assertEq(book.getPlan(a).treasury, treasury);
        assertEq(book.getPlan(b).funder, funder2);
        assertEq(book.getPlan(b).treasury, treasury2);
        assertEq(MINTED - usdc.balanceOf(funder2), PRINCIPAL);
        assertEq(MINTED - usdc.balanceOf(treasury2), COUPONS);
        assertEq(MINTED - usdc.balanceOf(funder), PRINCIPAL, "the old funder funds nothing new");
        assertEq(MINTED - usdc.balanceOf(treasury), COUPONS);
        assertEq(_owed(treasury2), FEE);
        assertEq(_owed(treasury), FEE);

        // stopping the first plan: its unpaid units, coupon and returned coupon go to its own funder and treasury
        vm.prank(buyer);
        book.stop(a);
        assertEq(_owed(funder), 279_450_000);
        assertEq(_owed(treasury), 37_710_000);
        _assertOwedUnits(funder, 166_666_667, 37_500_000, 500_000_000);
        _assertOwedUnits(funder2, 0, 0, 0);

        // paying off the second plan pays the new funder and returns coupons to the new treasury
        vm.prank(buyer);
        book.payoff(b);
        assertEq(_owed(funder2), 767_670_000);
        assertEq(_owed(treasury2), 49_490_000);
        assertEq(_owed(funder), 279_450_000);
        assertEq(_owed(treasury), 37_710_000);
    }

    function test_setters_rejectTheZeroAddress() public {
        vm.startPrank(admin);
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        book.setQuoteSigner(address(0));
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        book.setFunder(address(0));
        vm.expectRevert(BasketBook.ZeroAddress.selector);
        book.setTreasury(address(0));
        vm.stopPrank();
        assertEq(book.quoteSigner(), signer);
        assertEq(book.funder(), funder);
        assertEq(book.treasury(), treasury);
    }

    // ------------------------------------------------------------------ ownership and pause

    function test_onlyOwner() public {
        (address[] memory s, address[] memory f, address[] memory m, uint16[] memory w) = _legs();
        BasketBook.Terms memory t = _wideTerms();
        address[4] memory others = [stranger, funder, treasury, signer];
        for (uint256 i; i < 4; ++i) {
            bytes memory err = abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, others[i]);
            vm.startPrank(others[i]);
            vm.expectRevert(err);
            book.addBasket("x", s, f, m, w, 25 hours, 2500, 100, 1, 1);
            vm.expectRevert(err);
            book.setBasketLimits(basket, false, 0, 0);
            vm.expectRevert(err);
            book.setTerms(t);
            vm.expectRevert(err);
            book.setQuoteSigner(others[i]);
            vm.expectRevert(err);
            book.setFunder(others[i]);
            vm.expectRevert(err);
            book.setTreasury(others[i]);
            vm.expectRevert(err);
            book.disableSequencerCheck();
            vm.expectRevert(err);
            book.disableRegistryCheck();
            vm.expectRevert(err);
            book.pause();
            vm.expectRevert(err);
            book.unpause();
            vm.expectRevert(err);
            book.renounceOwnership();
            vm.expectRevert(err);
            book.transferOwnership(others[i]);
            vm.stopPrank();
        }
    }

    function test_renounceOwnershipIsDisabled() public {
        vm.expectRevert(BasketBook.RenounceDisabled.selector);
        vm.prank(admin);
        book.renounceOwnership();
        assertEq(book.owner(), admin);
    }

    function test_ownershipMovesInTwoSteps() public {
        vm.prank(admin);
        book.transferOwnership(stranger);
        assertEq(book.owner(), admin, "not until the new owner accepts");
        vm.prank(stranger);
        book.acceptOwnership();
        assertEq(book.owner(), stranger);
        vm.prank(stranger);
        book.pause();
    }

    function test_pause_blocksOnlyOpening() public {
        uint256 a = _open();
        uint256 b = _open();
        uint256 c = _open();
        vm.prank(admin);
        book.pause();
        assertTrue(book.paused());
        _expectOpenRevert(_quote(), Pausable.EnforcedPause.selector);

        assertEq(_pay(a), INSTALMENT);
        vm.prank(buyer);
        book.payoff(b);
        vm.prank(buyer);
        book.stop(c);
        vm.prank(funder);
        book.claim(address(usdc), funder);
        book.claimFor(buyer, address(stocks[0]));
        _assertStatus(a, BasketBook.Status.Active);
        _assertStatus(b, BasketBook.Status.Repaid);
        _assertStatus(c, BasketBook.Status.Stopped);

        vm.prank(admin);
        book.unpause();
        _open();
    }
}

/// @dev The launch setup: one address is both the funder and the treasury.
contract BasketBookSameAddressTest is BasketBookBase {
    address internal desk = makeAddr("desk");

    function setUp() public override {
        super.setUp();
        vm.prank(admin);
        usdc.mint(desk, MINTED);
        book = _newBook(address(0), address(0), desk, desk);
    }

    function test_sameAddress_openPayStop() public {
        uint256 id = _open();
        assertEq(book.getPlan(id).funder, desk);
        assertEq(book.getPlan(id).treasury, desk);
        assertEq(MINTED - usdc.balanceOf(desk), PRINCIPAL + COUPONS, "it puts in the principal and the coupons");
        assertEq(_owed(desk), FEE);
        assertEq(usdc.balanceOf(address(book)), FEE + COUPONS);

        _pay(id);
        assertEq(_owed(desk), FEE + INSTALMENT + 17_670_000);

        vm.prank(buyer);
        book.stop(id);
        // the second coupon comes to it as the funder and the third as the treasury: with the fee and the one
        // instalment paid, the single claim is the sum of everything
        assertEq(_owed(desk), FEE + INSTALMENT + COUPONS);
        assertEq(_owed(desk), 317_160_000);
        assertEq(usdc.balanceOf(address(book)), 317_160_000, "the book holds exactly that");
        _assertOwedUnits(buyer, 166_666_666, 37_500_000, 500_000_000);
        _assertOwedUnits(desk, 166_666_667, 37_500_000, 500_000_000);
        assertEq(book.openPrincipal(basket), 0);

        vm.prank(desk);
        book.claim(address(usdc), desk);
        assertEq(MINTED - usdc.balanceOf(desk), PRINCIPAL - INSTALMENT - FEE, "out the unpaid $500 less the fee");
        assertEq(usdc.balanceOf(address(book)), 0);
    }

    function test_sameAddress_stopOnDayZero() public {
        uint256 id = _open();
        vm.prank(buyer);
        book.stop(id);
        assertEq(_owed(desk), FEE + COUPONS, "the fee, and every coupon comes back to where it came from");
        assertEq(usdc.balanceOf(address(book)), FEE + COUPONS);
        _assertOwedUnits(desk, 250_000_000, 56_250_000, 750_000_000);
    }

    function test_sameAddress_payToTheEnd() public {
        uint256 id = _open();
        for (uint256 i; i < 3; ++i) {
            _pay(id);
        }
        assertEq(_owed(desk), FEE + PRINCIPAL + COUPONS);
        assertEq(usdc.balanceOf(address(book)), FEE + PRINCIPAL + COUPONS);
        _assertOwedUnits(desk, 0, 0, 0);
        _assertOwedUnits(buyer, 333_333_333, 75_000_000, 1_000_000_000);

        book.claimFor(desk, address(usdc));
        assertEq(usdc.balanceOf(desk), MINTED + FEE, "whole again, plus the fee");
    }
}

contract BasketBookViewsTest is BasketBookBase {
    function test_views_quoteDown() public view {
        assertEq(book.quoteDown(750e6, 2500), 250e6); // 25% of a $1,000 position
        assertEq(book.quoteDown(700e6, 3000), 300e6);
        assertEq(book.quoteDown(100e6, 9000), 900e6);
        assertEq(book.quoteDown(1e6, 2500), 333_334); // 333_333.33 rounded up
        assertEq(book.quoteDown(1, 2500), 1);
        assertEq(book.quoteDown(0, 2500), 0);
        assertEq(book.quoteDown(750e6, 0), 0);
    }

    /// @dev The smallest down payment that is at least `downBps` of the position.
    function testFuzz_views_quoteDown(uint256 principal, uint256 downBps) public view {
        principal = bound(principal, 0, type(uint128).max);
        downBps = bound(downBps, 0, 9999);
        uint256 down = book.quoteDown(principal, downBps);
        assertGe(down * (10_000 - downBps), principal * downBps, "at least the share asked");
        if (down != 0) assertLt((down - 1) * (10_000 - downBps), principal * downBps, "and no more than needed");
    }

    function test_views_instalmentFor() public view {
        assertEq(book.instalmentFor(750e6, 3), 250e6);
        assertEq(book.instalmentFor(1000e6, 3), 333_340_000); // 333.333334 up to the cent
        assertEq(book.instalmentFor(100e6, 7), 14_290_000);
        assertEq(book.instalmentFor(1e6, 24), 50_000);
        assertEq(book.instalmentFor(750e6, 1), 750e6);
        assertEq(book.instalmentFor(1, 1), 10_000); // never less than a cent
        assertEq(book.instalmentFor(0, 3), 0);
    }

    /// @dev The smallest whole number of cents that pays the principal in `periods` parts.
    function testFuzz_views_instalmentFor(uint256 principal, uint256 periods) public view {
        principal = bound(principal, 1, type(uint128).max);
        periods = bound(periods, 1, 24);
        uint256 instalment = book.instalmentFor(principal, periods);
        assertEq(instalment % 10_000, 0, "whole cents");
        assertGe(instalment * periods, principal, "enough to pay it all");
        assertLt((instalment - 10_000) * periods, principal, "a cent less would not be");
    }

    function test_views_scheduleOfAnActivePlan() public {
        uint256 id = _open();
        assertEq(book.nextDue(id), WEDNESDAY_1500 + 35 days);
        assertEq(book.defaultAt(id), WEDNESDAY_1500 + 35 days + GRACE);
        assertEq(book.nextPayment(id), INSTALMENT);
        _pay(id);
        assertEq(book.nextDue(id), WEDNESDAY_1500 + 70 days);
        assertEq(book.defaultAt(id), WEDNESDAY_1500 + 70 days + GRACE);
        assertEq(book.nextPayment(id), INSTALMENT);
        _pay(id);
        assertEq(book.nextDue(id), WEDNESDAY_1500 + 98 days);
        assertEq(book.defaultAt(id), WEDNESDAY_1500 + 98 days + GRACE);
        assertEq(book.nextPayment(id), INSTALMENT);
        _pay(id);
        // repaid
        assertEq(book.nextDue(id), 0);
        assertEq(book.defaultAt(id), 0);
        assertEq(book.nextPayment(id), 0);
        // never opened
        assertEq(book.nextDue(99), 0);
        assertEq(book.defaultAt(99), 0);
        assertEq(book.nextPayment(99), 0);
        assertEq(uint8(book.getPlan(99).status), uint8(BasketBook.Status.None));
    }

    function test_views_ownedUnits() public {
        uint256 id = _open();
        uint256[3][4] memory expected = [
            [uint256(83_333_333), 18_750_000, 250_000_000],
            [uint256(166_666_666), 37_500_000, 500_000_000],
            [uint256(249_999_999), 56_250_000, 750_000_000],
            [uint256(333_333_333), 75_000_000, 1_000_000_000]
        ];
        for (uint256 k; k < 4; ++k) {
            uint256[] memory owned = book.ownedUnits(id);
            assertEq(owned.length, 3);
            for (uint256 i; i < 3; ++i) {
                assertEq(owned[i], expected[k][i]);
            }
            if (k < 3) _pay(id);
        }
        assertEq(book.ownedUnits(99).length, 0, "no such plan");
    }

    function test_views_capacityLeft() public {
        assertEq(book.capacityLeft(basket), type(uint128).max);
        assertEq(book.capacityLeft(99), 0, "no such basket");
        vm.prank(admin);
        book.setBasketLimits(basket, true, MAX_PRINCIPAL, 1000e6);
        assertEq(book.capacityLeft(basket), 1000e6);
        uint256 id = _open();
        assertEq(book.capacityLeft(basket), 250e6);
        vm.prank(admin);
        book.setBasketLimits(basket, true, MAX_PRINCIPAL, 700e6); // under what is already open
        assertEq(book.capacityLeft(basket), 0);
        _pay(id);
        assertEq(book.capacityLeft(basket), 200e6);
    }

    function test_views_registryPaused() public {
        assertFalse(book.registryPaused(basket));
        for (uint256 i; i < 3; ++i) {
            registry.setPaused(address(stocks[i]), true);
            assertTrue(book.registryPaused(basket), "any one stock is enough");
            registry.setPaused(address(stocks[i]), false);
        }
        registry.setPaused(address(usdc), true); // not a stock of the basket
        assertFalse(book.registryPaused(basket));
        registry.setPaused(address(stocks[2]), true);
        assertFalse(book.registryPaused(99), "no such basket");

        vm.prank(admin);
        book.disableRegistryCheck();
        assertFalse(book.registryPaused(basket), "the check is switched off");
    }

    function test_views_marketClosed() public view {
        uint256 saturday0000 = SATURDAY_1200 - 12 hours;
        assertFalse(book.marketClosed(WEDNESDAY_1500));
        assertFalse(book.marketClosed(saturday0000 - 1)); // Friday 23:59:59
        assertTrue(book.marketClosed(saturday0000));
        assertTrue(book.marketClosed(SATURDAY_1200));
        assertTrue(book.marketClosed(SATURDAY_1200 + 1 days)); // Sunday
        assertTrue(book.marketClosed(MONDAY_0030));
        assertTrue(book.marketClosed(MONDAY_0030 + 30 minutes - 1)); // Monday 00:59:59
        assertFalse(book.marketClosed(MONDAY_0030 + 30 minutes)); // Monday 01:00
        assertFalse(book.marketClosed(MONDAY_0030 + 1 days)); // Tuesday 00:30: only Monday reopens late
    }
}
