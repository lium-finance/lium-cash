// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {BaseTest} from "./Base.t.sol";
import {PlanBook} from "../src/PlanBook.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {IStockMarket} from "../src/interfaces/IStockMarket.sol";
import {MockOracleRegistry} from "./mocks/MockOracleRegistry.sol";

/// @dev A market that delivers fewer units than asked (ignores minUnits) or spends less USDC than asked.
contract BadMarket is IStockMarket {
    TestStock public stock;
    IERC20 public usdc;
    uint256 public unitsBps; // share of fair units delivered
    uint256 public spendBps; // share of usdcIn pulled

    constructor(TestStock s, IERC20 u, uint256 unitsBps_, uint256 spendBps_) {
        stock = s;
        usdc = u;
        unitsBps = unitsBps_;
        spendBps = spendBps_;
    }

    function buy(address, uint256 usdcIn, uint256, address recipient) external returns (uint256 units) {
        usdc.transferFrom(msg.sender, address(this), usdcIn * spendBps / 10_000);
        units = (usdcIn * 1e10 / 150e8) * unitsBps / 10_000;
        stock.mint(recipient, units);
    }
}

contract PlanBookTest is BaseTest {
    uint256 internal constant MAX = type(uint256).max;

    // ---------------------------------------------------------------- open

    function test_open_paysDownAndLocksUnits() public {
        PlanBook.Quote memory q = _quote();
        uint256 buyerBefore = usdc.balanceOf(buyer);
        uint256 funderBefore = usdc.balanceOf(funder);
        uint256 p = _openQuote(book, q);

        PlanBook.Plan memory plan = book.getPlan(p);
        assertEq(plan.down, 300e6, "down");
        assertEq(buyerBefore - usdc.balanceOf(buyer), 300e6, "buyer paid down");
        assertEq(funderBefore - usdc.balanceOf(funder), PRINCIPAL, "funder put up the principal");
        assertEq(plan.units, 666_666_666, "units = 1000 USDC / $150");
        assertEq(stock.balanceOf(address(book)), 666_666_666, "units held");
        assertEq(plan.balance, PRINCIPAL);
        assertEq(plan.funder, funder);
        assertEq(plan.owner, buyer);
        assertEq(plan.fee, 0);
        assertEq(uint8(plan.status), uint8(PlanBook.Status.Active));
        assertEq(plan.instalment, book.instalmentFor(PRINCIPAL, RATE_PPB, PERIODS));
        assertTrue(book.nonceUsed(buyer, q.nonce), "quote used");
        assertEq(usdc.balanceOf(address(market)), 1000e6, "market got the notional");
        assertEq(book.openPrincipal(address(stock)), PRINCIPAL, "open principal");
        assertEq(usdc.balanceOf(address(book)), 0, "no USDC left behind");
    }

    function test_open_twiceReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX, 0);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.NonceUsed.selector, buyer, q.nonce));
        book.openPlan(q, sig, MAX, 0);
    }

    function test_open_payAboveMaxReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PayTooHigh.selector, 300e6, 299e6));
        book.openPlan(q, sig, 299e6, 0);
    }

    function test_open_minUnitsReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(); // the market refuses before PlanBook does
        book.openPlan(q, sig, MAX, 666_666_667);
    }

    function test_open_shortMarketReverts() public {
        BadMarket bad = new BadMarket(stock, usdc, 9_800, 10_000); // 2% short, band is 1%
        vm.startPrank(admin);
        stock.setMinter(address(bad));
        book.setStock(address(stock), true, address(feed), address(bad), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN);
        vm.stopPrank();
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.ShortUnits.selector, 653_333_332, 659_999_999));
        book.openPlan(q, sig, MAX, 0);
    }

    function test_open_partialSpendReverts() public {
        BadMarket bad = new BadMarket(stock, usdc, 10_000, 9_000);
        vm.startPrank(admin);
        stock.setMinter(address(bad));
        book.setStock(address(stock), true, address(feed), address(bad), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN);
        vm.stopPrank();
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.UnspentUsdc.selector, 900e6, 1000e6));
        book.openPlan(q, sig, MAX, 0);
    }

    function test_open_stalePriceReverts() public {
        vm.warp(block.timestamp + 25 hours + 1);
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.StalePrice.selector, WEDNESDAY_1500));
        book.openPlan(q, sig, MAX, 0);
    }

    function test_open_weekendReverts() public {
        vm.warp(SATURDAY_1200);
        _setPrice(PRICE);
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.MarketClosed.selector);
        book.openPlan(q, sig, MAX, 0);
    }

    // ---------------------------------------------------------------- quotes

    function test_quote_wrongCallerReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.NotBuyer.selector, stranger, buyer));
        book.openPlan(q, sig, MAX, 0);
    }

    function test_quote_badSignerReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _signWith(0xBAD, book, q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.BadSignature.selector);
        book.openPlan(q, sig, MAX, 0);
    }

    function test_quote_tamperedReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        q.ratePpb = RATE_PPB - 1; // the buyer edits the signed rate
        vm.prank(buyer);
        vm.expectRevert(PlanBook.BadSignature.selector);
        book.openPlan(q, sig, MAX, 0);
    }

    function test_quote_otherBookReverts() public {
        PlanBook other = _newBook(address(0), address(0));
        vm.prank(admin);
        other.setStock(
            address(stock), true, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN
        );
        _approveAll(address(other));
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q); // signed for `book`
        vm.prank(buyer);
        vm.expectRevert(PlanBook.BadSignature.selector);
        other.openPlan(q, sig, MAX, 0);
    }

    function test_quote_expiredReverts() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.warp(q.expiry + 1);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.QuoteExpired.selector, q.expiry));
        book.openPlan(q, sig, MAX, 0);
        vm.warp(q.expiry); // the last second still works
        vm.prank(buyer);
        book.openPlan(q, sig, MAX, 0);
    }

    function test_quote_signerRotation() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        address next = vm.addr(0xB0B);
        vm.prank(admin);
        book.setQuoteSigner(next);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.BadSignature.selector);
        book.openPlan(q, sig, MAX, 0);
        bytes memory sig2 = _signWith(0xB0B, book, q);
        vm.prank(buyer);
        book.openPlan(q, sig2, MAX, 0);
    }

    function test_quote_noncesAreIndependentBits() public {
        PlanBook.Quote memory q = _quote();
        q.nonce = type(uint256).max; // the last bit of the last word
        _openQuote(book, q);
        assertTrue(book.nonceUsed(buyer, type(uint256).max));
        assertFalse(book.nonceUsed(buyer, type(uint256).max - 1));
        assertFalse(book.nonceUsed(stranger, type(uint256).max), "nonces are per buyer");
        PlanBook.Quote memory q2 = _quote();
        q2.nonce = type(uint256).max - 1;
        _openQuote(book, q2);
    }

    /// @dev The digest built from the literal type string and domain, as a wallet library would build it.
    function test_quote_digestMatchesEip712() public view {
        PlanBook.Quote memory q = PlanBook.Quote({
            buyer: buyer,
            stock: address(stock),
            principal: 650e6,
            downBps: 3500,
            ratePpb: 9_863_014,
            feeBps: 0,
            periods: 6,
            period: 30 days,
            grace: 3 days,
            expiry: 1795619000,
            nonce: 42
        });
        bytes32 typeHash = keccak256(
            "Quote(address buyer,address stock,uint128 principal,uint16 downBps,uint32 ratePpb,uint16 feeBps,uint16 periods,uint32 period,uint32 grace,uint64 expiry,uint256 nonce)"
        );
        assertEq(typeHash, book.QUOTE_TYPEHASH());
        bytes32 structHash = keccak256(
            abi.encodePacked(
                abi.encode(typeHash, q.buyer, q.stock, q.principal, q.downBps, q.ratePpb),
                abi.encode(q.feeBps, q.periods, q.period, q.grace, q.expiry, q.nonce)
            )
        );
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = book.eip712Domain();
        assertEq(name, "PlanBook");
        assertEq(version, "1");
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        assertEq(book.hashQuote(q), keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
    }

    function test_quote_badTermsRevert() public {
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, 999, RATE_PPB, PERIODS, PERIOD, GRACE)); // down below min
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, 9001, RATE_PPB, PERIODS, PERIOD, GRACE)); // down above max
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, DOWN_BPS, RATE_PPB, 25, PERIOD, GRACE)); // too many periods
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, DOWN_BPS, RATE_PPB, 0, PERIOD, GRACE)); // no periods
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, DOWN_BPS, 100_000_001, PERIODS, PERIOD, GRACE)); // rate
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, PERIOD + 1)); // grace
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, 59, 0)); // period below min
        _expectBadTerms(book, _quoteFor(buyer, MAX_PRINCIPAL + 1, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE)); // cap
        PlanBook.Quote memory q = _quote();
        q.feeBps = 1001; // above the envelope's fee
        _expectBadTerms(book, q);

        PlanBook.Quote memory u = _quote();
        u.stock = address(usdc);
        bytes memory sig = _sign(book, u);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.StockNotEnabled.selector, address(usdc)));
        book.openPlan(u, sig, MAX, 0);
    }

    function test_quote_underwaterReverts() public {
        vm.prank(admin);
        book.setStock(
            address(stock), true, address(feed), address(market), 25 hours, 1000, 200, MAX_PRINCIPAL, MAX_OPEN
        );
        // 10% down, 10% a period, 2% band: 1.1 * 0.9 > 0.98
        _expectBadTerms(book, _quoteFor(buyer, PRINCIPAL, 1000, 100_000_000, PERIODS, PERIOD, GRACE));
        // 1.088 * 0.9 <= 0.98
        _openQuote(book, _quoteFor(buyer, PRINCIPAL, 1000, 88_000_000, PERIODS, PERIOD, GRACE));
    }

    function test_quote_dustReverts() public {
        _expectBadTerms(book, _quoteFor(buyer, 999_999, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE));
    }

    function test_envelope_production() public {
        PlanBook prod = new PlanBook(
            address(usdc), address(0), address(0), address(registry), admin, signer, funder, _productionTerms()
        );
        vm.prank(admin);
        prod.setStock(address(stock), true, address(feed), address(market), 25 hours, 2500, 50, 1_000e6, 100_000e6);
        _approveAll(address(prod));

        // The launch quote: $1,000 of stock, 35% down, Pay in 6 at 12% a year.
        uint256 p = _openQuote(prod, _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 30 days, 3 days));
        assertEq(prod.getPlan(p).down, 350e6);
        _openQuote(prod, _quoteFor(buyer, 600e6, 4000, 9_863_014, 3, 30 days, 7 days)); // Pay in 3, longest grace

        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 9_863_014, 7, 30 days, 3 days)); // 7 periods
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 29 days, 3 days)); // short period
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 31 days, 3 days)); // long period
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 30 days, 3 days - 1)); // short grace
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 30 days, 7 days + 1)); // long grace
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 4_999_999, 6, 30 days, 3 days)); // rate below 0.5%
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 3500, 20_000_001, 6, 30 days, 3 days)); // rate above 2%
        _expectBadTerms(prod, _quoteFor(buyer, 650e6, 2499, 9_863_014, 6, 30 days, 3 days)); // down below 25%
        _expectBadTerms(prod, _quoteFor(buyer, 1_000e6 + 1, 3500, 9_863_014, 6, 30 days, 3 days)); // per-plan cap
        PlanBook.Quote memory q = _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 30 days, 3 days);
        q.feeBps = 201;
        _expectBadTerms(prod, q);
        q = _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 30 days, 3 days);
        q.feeBps = 200;
        _openQuote(prod, q);
    }

    // ---------------------------------------------------------------- fee, funder, cap

    function test_fee_paidByBuyerToFunder() public {
        PlanBook.Quote memory q = _quote();
        q.feeBps = 100; // 1% of the $1,000 position
        assertEq(book.quoteFee(PRINCIPAL, DOWN_BPS, 100), 10e6);
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PayTooHigh.selector, 310e6, 300e6));
        book.openPlan(q, sig, 300e6, 0);

        uint256 buyerBefore = usdc.balanceOf(buyer);
        vm.prank(buyer);
        uint256 p = book.openPlan(q, sig, 310e6, 0);
        assertEq(buyerBefore - usdc.balanceOf(buyer), 310e6, "down plus fee");
        assertEq(book.claimable(funder, address(usdc)), 10e6, "fee to the funder");
        assertEq(book.getPlan(p).fee, 10e6);
        assertEq(book.getPlan(p).units, 666_666_666, "the fee buys no stock");
        assertEq(usdc.balanceOf(address(book)), 10e6, "only the fee is held");
    }

    function test_funder_allowanceTooSmallReverts() public {
        vm.prank(funder);
        usdc.approve(address(book), PRINCIPAL - 1);
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientAllowance.selector, address(book), PRINCIPAL - 1, PRINCIPAL
            )
        );
        book.openPlan(q, sig, MAX, 0);
    }

    function test_funder_rotationKeepsOldPlansWithOldFunder() public {
        uint256 p1 = _open();
        address next = makeAddr("next funder");
        vm.prank(admin);
        usdc.mint(next, 10_000e6);
        vm.prank(next);
        usdc.approve(address(book), type(uint256).max);
        vm.prank(admin);
        book.setFunder(next);

        uint256 p2 = _open();
        assertEq(book.getPlan(p1).funder, funder);
        assertEq(book.getPlan(p2).funder, next);
        assertEq(10_000e6 - usdc.balanceOf(next), PRINCIPAL, "new funder put up plan 2");
        vm.startPrank(buyer);
        uint256 a1 = book.pay(p1);
        uint256 a2 = book.pay(p2);
        vm.stopPrank();
        assertEq(book.claimable(funder, address(usdc)), a1, "plan 1 still pays the old funder");
        assertEq(book.claimable(next, address(usdc)), a2);
    }

    function test_cap_countsOpenPrincipal() public {
        vm.prank(admin);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, 1_400e6);
        _open();
        assertEq(book.capacityLeft(address(stock)), 700e6);
        _open();
        assertEq(book.capacityLeft(address(stock)), 0);
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.CapExceeded.selector, address(stock), 2_100e6, 1_400e6));
        book.openPlan(q, sig, MAX, 0);
    }

    function test_cap_countsHeldStockUntilSoldOrCheaper() public {
        vm.prank(admin);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, 1_400e6);
        uint256 p = _open();
        vm.prank(buyer);
        book.settle(p); // walk away at $150: the funder takes 471,333,334 units, worth 707.000001 USDC
        assertEq(book.openPrincipal(address(stock)), 0);
        uint256 heldValue = 707_000_001;

        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(PlanBook.CapExceeded.selector, address(stock), 700e6 + heldValue, 1_400e6)
        );
        book.openPlan(q, sig, MAX, 0);

        // Claimed into the funder's wallet: still counted.
        vm.prank(stranger);
        book.claimFor(funder, address(stock));
        vm.prank(buyer);
        vm.expectRevert(
            abi.encodeWithSelector(PlanBook.CapExceeded.selector, address(stock), 700e6 + heldValue, 1_400e6)
        );
        book.openPlan(q, sig, MAX, 0);

        // A lower price lowers the held value: $100 makes it 471.333334 USDC.
        _setPrice(100e8);
        assertEq(book.capacityLeft(address(stock)), 1_400e6 - 471_333_334);
        _setPrice(PRICE);

        // Sold: capacity comes back with no admin step.
        uint256 held = stock.balanceOf(funder);
        vm.prank(funder);
        stock.transfer(stranger, held);
        assertEq(book.capacityLeft(address(stock)), 1_400e6);
        vm.prank(buyer);
        book.openPlan(q, sig, MAX, 0);
    }

    function test_openPrincipal_followsEveryPath() public {
        uint256 p1 = _open();
        uint256 p2 = _open();
        assertEq(book.openPrincipal(address(stock)), 2 * PRINCIPAL);
        vm.prank(buyer);
        book.pay(p1);
        uint256 b1 = book.getPlan(p1).balance;
        assertEq(book.openPrincipal(address(stock)), b1 + PRINCIPAL, "pay lowers it by the principal part");
        vm.prank(buyer);
        book.payoff(p1);
        assertEq(book.openPrincipal(address(stock)), PRINCIPAL, "payoff clears the plan");
        vm.prank(buyer);
        book.settle(p2);
        assertEq(book.openPrincipal(address(stock)), 0, "settle clears the plan");
    }

    function test_planIdsOf() public {
        uint256 p1 = _open();
        PlanBook.Quote memory q = _quoteFor(stranger, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE);
        uint256 p2 = _openQuote(book, q);
        uint256 p3 = _open();
        uint256[] memory mine = book.planIdsOf(buyer);
        assertEq(mine.length, 2);
        assertEq(mine[0], p1);
        assertEq(mine[1], p3);
        uint256[] memory theirs = book.planIdsOf(stranger);
        assertEq(theirs.length, 1);
        assertEq(theirs[0], p2);
        assertEq(book.planIdsOf(funder).length, 0);
    }

    // ---------------------------------------------------------------- paying

    function test_payAll_deliversUnitsAndPaysFunder() public {
        uint256 p = _open();
        uint256 total;
        for (uint256 i; i < PERIODS; ++i) {
            vm.prank(buyer);
            total += book.pay(p);
        }
        PlanBook.Plan memory plan = book.getPlan(p);
        assertEq(uint8(plan.status), uint8(PlanBook.Status.Repaid));
        assertEq(plan.balance, 0);
        assertEq(plan.units, 0);
        assertEq(book.claimable(funder, address(usdc)), total, "funder gets every payment");
        assertGt(total, PRINCIPAL, "interest paid");
        assertLe(total - PRINCIPAL, uint256(PRINCIPAL) * RATE_PPB * PERIODS / 1e9, "interest bounded");
        assertEq(book.claimable(buyer, address(stock)), 666_666_666, "units to owner");

        vm.prank(buyer);
        book.claim(address(stock), buyer);
        assertEq(stock.balanceOf(buyer), 666_666_666);
        vm.prank(funder);
        book.claim(address(usdc), funder);
        assertEq(stock.balanceOf(address(book)), 0);
        assertEq(usdc.balanceOf(address(book)), 0);
    }

    function test_pay_anyoneCanPay() public {
        uint256 p = _open();
        vm.prank(stranger);
        book.pay(p);
        assertEq(book.getPlan(p).paid, 1);
    }

    function test_pay_afterRepaidReverts() public {
        uint256 p = _open();
        vm.prank(buyer);
        book.payoff(p);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.NotActive.selector, p));
        book.pay(p);
    }

    function test_payoff_afterOne() public {
        uint256 p = _open();
        vm.prank(buyer);
        uint256 first = book.pay(p);
        uint256 bal = book.getPlan(p).balance;
        vm.prank(buyer);
        uint256 rest = book.payoff(p);
        assertEq(rest, bal + bal * RATE_PPB / 1e9);
        assertEq(book.claimable(funder, address(usdc)), first + rest);
        assertEq(book.claimable(buyer, address(stock)), 666_666_666);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Repaid));
    }

    function test_pay_worksOnWeekendAndWhenPaused() public {
        uint256 p = _open();
        vm.prank(admin);
        book.pause();
        vm.warp(SATURDAY_1200);
        vm.prank(buyer);
        book.pay(p);
        assertEq(book.getPlan(p).paid, 1);
    }

    // ---------------------------------------------------------------- default and walk-away

    function test_settle_strangerBeforeDefaultReverts() public {
        uint256 p = _open();
        uint256 at = book.defaultAt(p);
        assertEq(at, WEDNESDAY_1500 + PERIOD + GRACE);
        vm.warp(at);
        _setPrice(PRICE);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.NotInDefault.selector, p, at));
        book.settle(p);
    }

    function test_settle_belowDebt_allUnitsToFunder() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + 1);
        _setPrice(100e8); // -33%: 666.67 USDC of stock against 707 owed
        vm.prank(stranger);
        book.settle(p);
        assertEq(book.claimable(funder, address(stock)), 666_666_666);
        assertEq(book.claimable(buyer, address(stock)), 0);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));
    }

    function test_settle_aboveDebt_split() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + 1);
        vm.prank(stranger);
        book.settle(p);
        // owed = 700 + 1% = 707 USDC; at $150 that is 471,333,333.33 units, rounded up for the funder
        assertEq(book.claimable(funder, address(stock)), 471_333_334);
        assertEq(book.claimable(buyer, address(stock)), 666_666_666 - 471_333_334);
    }

    function test_settle_ownerWalksAwayAnyTime() public {
        uint256 p = _open();
        vm.prank(buyer);
        book.settle(p);
        assertEq(book.claimable(funder, address(stock)) + book.claimable(buyer, address(stock)), 666_666_666);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));
    }

    function test_settle_lateButCuredMovesDefault() public {
        uint256 p = _open();
        uint256 due = book.nextDue(p);
        vm.warp(due + 1 days); // late, within grace
        vm.prank(buyer);
        book.pay(p);
        assertEq(book.defaultAt(p), WEDNESDAY_1500 + 2 * PERIOD + GRACE);
        _warpLive(due + GRACE + 1);
        vm.prank(stranger);
        vm.expectRevert();
        book.settle(p);
    }

    function test_settle_weekendAndStaleRevert() public {
        uint256 p = _open();
        vm.warp(SATURDAY_1200);
        _setPrice(PRICE);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.MarketClosed.selector);
        book.settle(p);

        vm.warp(MONDAY_0130 + 26 hours); // Tuesday, feed last set Saturday
        vm.prank(buyer);
        vm.expectRevert();
        book.settle(p);
    }

    function test_settle_secondTimeReverts() public {
        uint256 p = _open();
        vm.prank(buyer);
        book.settle(p);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.NotActive.selector, p));
        book.settle(p);
    }

    // ---------------------------------------------------------------- corporate-action pause (R14)

    function test_corporateAction_blocksSettlementNotPaying() public {
        uint256 p1 = _open();
        uint256 p2 = _open();
        registry.setPaused(address(stock), true);
        assertTrue(book.registryPaused(address(stock)));

        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.CorporateActionPause.selector, address(stock)));
        book.settle(p1); // walk-away

        _warpLive(book.defaultAt(p2) + 1);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.CorporateActionPause.selector, address(stock)));
        book.settle(p2); // default

        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.CorporateActionPause.selector, address(stock)));
        book.openPlan(q, sig, MAX, 0);

        vm.prank(buyer);
        book.pay(p1); // paying needs no price
        vm.prank(buyer);
        book.payoff(p1);
        assertEq(uint8(book.getPlan(p1).status), uint8(PlanBook.Status.Repaid));

        registry.setPaused(address(stock), false);
        vm.prank(stranger);
        book.settle(p2);
        assertEq(uint8(book.getPlan(p2).status), uint8(PlanBook.Status.Settled));
    }

    // ---------------------------------------------------------------- pause, claims, admin

    function test_pause_blocksNewOnly() public {
        uint256 p = _open();
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(admin);
        book.pause();
        vm.prank(buyer);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        book.openPlan(q, sig, MAX, 0);
        vm.prank(buyer);
        book.settle(p);
        vm.prank(buyer);
        book.claim(address(stock), buyer);
        vm.prank(admin);
        book.unpause();
        vm.prank(buyer);
        book.openPlan(q, sig, MAX, 0);
    }

    function test_disabledStock_blocksNewPlansOnly() public {
        uint256 p = _open();
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        vm.prank(admin);
        book.setStock(
            address(stock), false, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN
        );
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.StockNotEnabled.selector, address(stock)));
        book.openPlan(q, sig, MAX, 0);
        vm.prank(buyer);
        book.pay(p); // the open plan carries on
        vm.prank(buyer);
        book.settle(p);
    }

    function test_feedChangeDoesNotAffectOpenPlan() public {
        uint256 p = _open();
        TestFeed other = new TestFeed("other", admin);
        vm.startPrank(admin);
        other.setAnswer(1e8);
        book.setStock(
            address(stock), true, address(other), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN
        );
        vm.stopPrank();
        vm.prank(buyer);
        book.settle(p); // still priced off the plan's own feed at $150
        assertEq(book.claimable(funder, address(stock)), 471_333_334);
    }

    function test_claim_toOtherAddressAndEmptyReverts() public {
        uint256 p = _open();
        vm.prank(buyer);
        book.payoff(p);
        address cold = makeAddr("cold");
        vm.prank(buyer);
        book.claim(address(stock), cold);
        assertEq(stock.balanceOf(cold), 666_666_666);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.NothingToClaim.selector);
        book.claim(address(stock), cold);
    }

    function test_claimFor_paysOnlyTheAccount() public {
        uint256 p = _open();
        vm.prank(buyer);
        uint256 paid = book.payoff(p);
        uint256 funderBefore = usdc.balanceOf(funder);
        uint256 strangerBefore = usdc.balanceOf(stranger);

        vm.prank(stranger); // the keeper, or anyone
        uint256 swept = book.claimFor(funder, address(usdc));
        assertEq(swept, paid);
        assertEq(usdc.balanceOf(funder) - funderBefore, paid, "funder's payments swept to the funder");
        assertEq(usdc.balanceOf(stranger), strangerBefore, "caller gets nothing");

        vm.prank(stranger);
        book.claimFor(buyer, address(stock));
        assertEq(stock.balanceOf(buyer), 666_666_666, "buyer's stock delivered to the buyer");

        vm.prank(stranger);
        vm.expectRevert(PlanBook.NothingToClaim.selector);
        book.claimFor(funder, address(usdc));
    }

    function test_adminOnly() public {
        PlanBook.Terms memory t = _wideTerms();
        vm.startPrank(stranger);
        vm.expectRevert();
        book.pause();
        vm.expectRevert();
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, 1, 1);
        vm.expectRevert();
        book.setTerms(t);
        vm.expectRevert();
        book.setQuoteSigner(stranger);
        vm.expectRevert();
        book.setFunder(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        book.setSequencerFeed(address(0));
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        book.setOracleRegistry(address(0));
        vm.stopPrank();
    }

    function test_setters_zeroAddressReverts() public {
        vm.startPrank(admin);
        vm.expectRevert(PlanBook.ZeroAddress.selector);
        book.setQuoteSigner(address(0));
        vm.expectRevert(PlanBook.ZeroAddress.selector);
        book.setFunder(address(0));
        vm.stopPrank();
    }

    function test_setStock_badConfigReverts() public {
        vm.startPrank(admin);
        vm.expectRevert(PlanBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 0, 100, 1, 1);
        vm.expectRevert(PlanBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 301, 1, 1);
        vm.expectRevert(PlanBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 0, 1000, 100, 1, 1);
        vm.stopPrank();
    }

    function test_setStock_feedAgeCapped() public {
        vm.prank(admin);
        vm.expectRevert(PlanBook.BadConfig.selector);
        book.setStock(address(stock), true, address(feed), address(market), 25 hours + 1, 1000, 100, 1, 1);
    }

    function test_setTerms_ceilingsAndOrder() public {
        PlanBook.Terms memory t;
        vm.startPrank(admin);
        t = _wideTerms();
        t.minPeriods = 0;
        _expectBadConfig(t);
        t = _wideTerms();
        t.minPeriods = 25;
        _expectBadConfig(t); // above maxPeriods
        t = _wideTerms();
        t.maxPeriods = 25;
        _expectBadConfig(t);
        t = _wideTerms();
        t.minPeriod = 0;
        _expectBadConfig(t);
        t = _wideTerms();
        t.minPeriod = 366 days + 1;
        _expectBadConfig(t); // above maxPeriod
        t = _wideTerms();
        t.maxPeriod = 366 days + 1;
        _expectBadConfig(t);
        t = _wideTerms();
        t.minGrace = 31 days;
        _expectBadConfig(t); // above maxGrace
        t = _wideTerms();
        t.maxPeriod = 1 days;
        t.maxGrace = 1 days + 1;
        _expectBadConfig(t); // grace longer than any period
        t = _wideTerms();
        t.minRatePpb = 100_000_001;
        _expectBadConfig(t);
        t = _wideTerms();
        t.maxRatePpb = 100_000_001;
        _expectBadConfig(t);
        t = _wideTerms();
        t.maxFeeBps = 1001;
        _expectBadConfig(t);
        book.setTerms(_productionTerms());
        vm.stopPrank();
        assertEq(book.terms().maxPeriods, 6);
        assertEq(book.terms().maxRatePpb, 20_000_000);
    }

    function test_constructor_refusesZeroAndCodeless() public {
        PlanBook.Terms memory t = _wideTerms();
        vm.expectRevert(PlanBook.ZeroAddress.selector);
        new PlanBook(address(0), address(0), address(0), address(0), admin, signer, funder, t);
        vm.expectRevert(PlanBook.ZeroAddress.selector);
        new PlanBook(address(usdc), address(0), address(0), address(0), admin, address(0), funder, t);
        vm.expectRevert(PlanBook.ZeroAddress.selector);
        new PlanBook(address(usdc), address(0), address(0), address(0), admin, signer, address(0), t);
        vm.expectRevert(PlanBook.BadConfig.selector);
        new PlanBook(address(usdc), address(0), address(0), makeAddr("no code"), admin, signer, funder, t);
        t.maxPeriods = 25;
        vm.expectRevert(PlanBook.BadConfig.selector);
        new PlanBook(address(usdc), address(0), address(0), address(0), admin, signer, funder, t);
    }

    function test_renounceDisabled() public {
        vm.prank(admin);
        vm.expectRevert(PlanBook.RenounceDisabled.selector);
        book.renounceOwnership();
        assertEq(book.owner(), admin);
    }

    // ---------------------------------------------------------------- permits

    function test_permit_openPayPayoffWithoutApprove() public {
        (address pb, uint256 key) = makeAddrAndKey("permit buyer");
        vm.prank(admin);
        usdc.mint(pb, 10_000e6);
        PlanBook.Quote memory q = _quoteFor(pb, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE);
        bytes memory sig = _sign(book, q);

        PlanBook.Permit memory pm = _permitSig(key, pb, 300e6, block.timestamp + 1 hours);
        vm.prank(pb);
        uint256 p = book.openPlanWithPermit(q, sig, MAX, 0, pm);
        assertEq(book.getPlan(p).owner, pb);
        assertEq(usdc.allowance(pb, address(book)), 0, "permit spent exactly");

        uint256 inst = book.getPlan(p).instalment;
        pm = _permitSig(key, pb, inst, block.timestamp + 1 hours);
        vm.prank(pb);
        book.payWithPermit(p, pm);
        assertEq(book.getPlan(p).paid, 1);

        uint256 owed = book.owedNow(p);
        pm = _permitSig(key, pb, owed, block.timestamp + 1 hours);
        vm.prank(pb);
        book.payoffWithPermit(p, pm);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Repaid));
    }

    function test_permit_frontRunStillOpens() public {
        (address pb, uint256 key) = makeAddrAndKey("permit buyer");
        vm.prank(admin);
        usdc.mint(pb, 10_000e6);
        PlanBook.Quote memory q = _quoteFor(pb, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE);
        bytes memory sig = _sign(book, q);
        PlanBook.Permit memory pm = _permitSig(key, pb, 300e6, block.timestamp + 1 hours);

        // Someone copies the permit from the mempool and submits it first.
        vm.prank(stranger);
        usdc.permit(pb, address(book), pm.value, pm.deadline, pm.v, pm.r, pm.s);

        vm.prank(pb);
        uint256 p = book.openPlanWithPermit(q, sig, MAX, 0, pm); // the permit call fails quietly; allowance is there
        assertEq(book.getPlan(p).owner, pb);
    }

    function test_permit_badPermitWithoutAllowanceReverts() public {
        (address pb,) = makeAddrAndKey("permit buyer");
        vm.prank(admin);
        usdc.mint(pb, 10_000e6);
        PlanBook.Quote memory q = _quoteFor(pb, PRINCIPAL, DOWN_BPS, RATE_PPB, PERIODS, PERIOD, GRACE);
        bytes memory sig = _sign(book, q);
        PlanBook.Permit memory pm = _permitSig(0xBAD, pb, 300e6, block.timestamp + 1 hours); // wrong key
        vm.prank(pb);
        vm.expectRevert(
            abi.encodeWithSelector(IERC20Errors.ERC20InsufficientAllowance.selector, address(book), 0, 300e6)
        );
        book.openPlanWithPermit(q, sig, MAX, 0, pm);
    }

    // ---------------------------------------------------------------- ERC-8021 attribution suffix

    function test_builderCodeSuffixIgnored() public {
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(book, q);
        // An ERC-8021 data suffix (code "bc_test", length, schema 0, marker) appended after the ABI data.
        bytes memory data = abi.encodePacked(
            abi.encodeCall(PlanBook.openPlan, (q, sig, MAX, 0)),
            "bc_test",
            hex"07",
            hex"00",
            hex"80218021802180218021802180218021"
        );
        vm.prank(buyer);
        (bool ok, bytes memory ret) = address(book).call(data);
        assertTrue(ok, "open with suffix");
        uint256 p = abi.decode(ret, (uint256));
        assertEq(book.getPlan(p).owner, buyer);
    }

    // ---------------------------------------------------------------- market hours and sequencer

    function test_marketClosedWindow() public view {
        assertFalse(book.marketClosed(WEDNESDAY_1500));
        assertTrue(book.marketClosed(SATURDAY_1200));
        assertTrue(book.marketClosed(SATURDAY_1200 + 1 days)); // Sunday
        assertTrue(book.marketClosed(MONDAY_0030));
        assertFalse(book.marketClosed(MONDAY_0130));
        assertFalse(book.marketClosed(SATURDAY_1200 - 12 hours - 1)); // Friday 23:59:59
        assertTrue(book.marketClosed(SATURDAY_1200 - 12 hours)); // Saturday 00:00
    }

    function test_sequencerFeed() public {
        TestFeed seq = new TestFeed("sequencer", admin);
        PlanBook b2 = _newBook(address(seq), address(0));
        vm.prank(admin);
        b2.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN);
        _approveAll(address(b2));

        vm.prank(admin);
        seq.setAnswer(1); // down
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(b2, q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.SequencerDown.selector);
        b2.openPlan(q, sig, MAX, 0);

        vm.prank(admin);
        seq.setAnswer(0); // back up just now
        vm.warp(block.timestamp + 30 minutes);
        _setPrice(PRICE);
        q = _quote();
        sig = _sign(b2, q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.SequencerDown.selector);
        b2.openPlan(q, sig, MAX, 0);

        vm.warp(block.timestamp + 31 minutes);
        _setPrice(PRICE);
        q = _quote();
        sig = _sign(b2, q);
        vm.prank(buyer);
        b2.openPlan(q, sig, MAX, 0);
    }

    function test_sequencerUninitialisedRoundIsDown() public {
        TestFeed seq = new TestFeed("sequencer", admin); // never set: startedAt == 0
        PlanBook b2 = _newBook(address(seq), address(0));
        vm.prank(admin);
        b2.setStock(address(stock), true, address(feed), address(market), 25 hours, 1000, 100, MAX_PRINCIPAL, MAX_OPEN);
        _approveAll(address(b2));
        PlanBook.Quote memory q = _quote();
        bytes memory sig = _sign(b2, q);
        vm.prank(buyer);
        vm.expectRevert(PlanBook.SequencerDown.selector);
        b2.openPlan(q, sig, MAX, 0);
    }

    // ---------------------------------------------------------------- maths

    function test_instalment_knownValue() public view {
        // 700 at 1% for 3 periods: 700 * 0.01 * 1.030301 / 0.030301 = 238.0154780..., rounded up to the cent
        assertEq(book.cent(), 10_000);
        assertEq(book.instalmentFor(700e6, 10_000_000, 3), 238_020_000);
        assertEq(book.instalmentFor(700e6, 0, 3), 233_340_000);
        assertEq(book.instalmentFor(600e6, 0, 3), 200_000_000, "already whole cents stay put");
        assertEq(book.quoteDown(700e6, 3000), 300e6);
        assertEq(book.quoteDown(1e6, 2500), 333_334);
    }

    /// @dev The worked example on lium.cash: $1,000 of NVIDIA, 35% down, Pay in 6 at 12% a year
    ///      (0.98630137% a period, 9,863,014 parts per billion). Each payment rounds up to the cent ($112.11); the
    ///      last is the exact remainder ($112.070912, shown $112.07).
    function test_workedExample_payIn6At12Apr() public {
        assertEq(book.quoteDown(650e6, 3500), 350e6, "$350 today");
        assertEq(book.instalmentFor(650e6, 9_863_014, 6), 112_110_000, "$112.11 a payment");

        uint256 p = _openQuote(book, _quoteFor(buyer, 650e6, 3500, 9_863_014, 6, 30 days, 3 days));
        assertEq(book.owedNow(p), 656_410_959, "pay off in the first period: $656.41");
        assertEq(book.owedNow(p) / 1e4, 65_641, "$656.41 to the cent");

        uint256 total;
        uint256 last;
        for (uint256 i; i < 6; ++i) {
            vm.prank(buyer);
            last = book.pay(p);
            total += last;
            if (i < 5) assertEq(last, 112_110_000, "every payment but the last is $112.11");
        }
        assertEq(last, 112_070_912, "last payment is the exact remainder");
        assertEq(last / 1e4, 11_207, "$112.07");
        assertEq(total - 650e6, 22_620_912, "interest");
        assertEq((total - 650e6) / 1e4, 2_262, "$22.62");
        assertEq(total + 350e6, 1_022_620_912, "total");
        assertEq((total + 350e6) / 1e4, 102_262, "$1,022.62");
    }

    function testFuzz_amortisation(uint128 principal, uint32 ratePpb, uint16 periods) public {
        principal = uint128(bound(principal, 1e6, 1_000_000e6));
        ratePpb = uint32(bound(ratePpb, 0, 100_000_000));
        periods = uint16(bound(periods, 1, 24));
        vm.prank(admin);
        usdc.mint(buyer, 100_000_000e6);
        uint256 p = _openQuote(book, _quoteFor(buyer, principal, DOWN_BPS, ratePpb, periods, PERIOD, GRACE));
        assertEq(book.getPlan(p).instalment % 1e4, 0, "whole cents");
        uint256 total;
        // Cent rounding pays principal down a little faster, so a tiny plan with many periods can end early.
        for (uint256 i; i < periods && book.getPlan(p).status == PlanBook.Status.Active; ++i) {
            vm.prank(buyer);
            total += book.pay(p);
        }
        PlanBook.Plan memory plan = book.getPlan(p);
        assertEq(uint8(plan.status), uint8(PlanBook.Status.Repaid));
        if (principal >= 10e6 && periods <= 6) assertEq(plan.paid, periods, "launch-sized plans run every period");
        assertEq(plan.balance, 0);
        assertGe(total, principal);
        assertLe(total - principal, uint256(principal) * ratePpb * periods / 1e9 + periods);
        assertEq(book.claimable(funder, address(usdc)), total);
        assertEq(book.openPrincipal(address(stock)), 0);
    }

    function testFuzz_settleSplit(int256 price, uint8 paid) public {
        price = bound(price, 1e6, 10_000e8);
        paid = uint8(bound(paid, 0, PERIODS - 1));
        uint256 p = _open();
        for (uint256 i; i < paid; ++i) {
            vm.prank(buyer);
            book.pay(p);
        }
        _setPrice(price);
        uint256 owed = book.owedNow(p);
        vm.prank(buyer);
        book.settle(p);
        uint256 toFunder = book.claimable(funder, address(stock));
        uint256 toOwner = book.claimable(buyer, address(stock));
        assertEq(toFunder + toOwner, 666_666_666, "units conserved");
        uint256 funderValue = toFunder * uint256(price) * 1e6 / 1e16;
        if (toOwner > 0) {
            assertGe(funderValue + 1, owed, "funder covered when the owner keeps units");
            uint256 oneUnitValue = uint256(price) * 1e6 / 1e16 + 1;
            assertLe(funderValue, owed + oneUnitValue, "funder takes no more than one unit extra");
        }
    }

    // ---------------------------------------------------------------- settling without a price (R13)

    function test_settleWithoutPrice_paths() public {
        uint256 p = _open();
        uint256 readyAt = book.defaultAt(p) + book.FALLBACK_DELAY();

        _warpLive(readyAt); // not yet: exactly at readyAt
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.FallbackNotReady.selector, p, readyAt));
        book.settleWithoutPrice(p);

        _warpLive(readyAt + 1 days); // ready, but the feed is live: use settle
        uint256 lastUpdate = block.timestamp;
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);

        vm.warp(lastUpdate + 26 hours); // feed stale for settle, but not stopped
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        vm.prank(stranger);
        vm.expectRevert(); // normal settle cannot price it
        book.settle(p);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);
        assertFalse(book.feedDead(p));

        vm.warp(lastUpdate + 8 days); // a week without an update is not enough
        assertFalse(book.marketClosed(block.timestamp));
        assertFalse(book.feedDead(p));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);

        vm.warp(lastUpdate + 30 days + 1 hours); // no update for over 30 days: the feed has stopped
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        assertTrue(book.feedDead(p));
        vm.prank(stranger);
        book.settleWithoutPrice(p);
        assertEq(book.claimable(funder, address(stock)), 666_666_666);
        assertEq(book.claimable(buyer, address(stock)), 0);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));
        assertEq(book.openPrincipal(address(stock)), 0);
    }

    function test_settleWithoutPrice_weekendReverts() public {
        uint256 p = _open();
        uint256 t = book.defaultAt(p) + book.FALLBACK_DELAY() + 1;
        while (!book.marketClosed(t)) t += 1 hours;
        vm.warp(t);
        vm.prank(stranger);
        vm.expectRevert(PlanBook.MarketClosed.selector);
        book.settleWithoutPrice(p);
    }

    function test_settleWithoutPrice_pauseNeeds30Days() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + book.FALLBACK_DELAY() + 1 days);
        uint256 lastUpdate = block.timestamp;
        registry.setPaused(address(stock), true); // a corporate action freezes the feed

        vm.warp(lastUpdate + 8 days);
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);

        vm.warp(lastUpdate + 31 days);
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        vm.prank(stranger);
        book.settleWithoutPrice(p); // a delisting cannot trap the units forever
        assertEq(book.claimable(funder, address(stock)), 666_666_666);
    }

    function test_settleWithoutPrice_brokenRegistryDoesNotShortenTheWait() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + book.FALLBACK_DELAY() + 1 days);
        uint256 lastUpdate = block.timestamp;
        registry.setBroken(true);
        vm.warp(lastUpdate + 8 days);
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);

        vm.warp(lastUpdate + 31 days);
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        vm.prank(stranger);
        book.settleWithoutPrice(p); // the feed's age alone decides; the registry is not asked
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));
    }

    /// @dev The gap the 7 Dec 2026 review found: a pause longer than the old 7-day age ends, and the feed has not
    ///      posted its next round yet. The fallback must stay shut, or the buyer would lose their whole share.
    function test_settleWithoutPrice_pauseEndedFeedNotYetUpdated() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + book.FALLBACK_DELAY() + 1 days);
        uint256 lastUpdate = block.timestamp;
        registry.setPaused(address(stock), true); // a corporate action freezes the feed

        vm.warp(lastUpdate + 8 days);
        if (book.marketClosed(block.timestamp)) vm.warp(block.timestamp + 3 days);
        registry.setPaused(address(stock), false); // the pause ends; the feed's last round is still 8 days old
        assertFalse(book.registryPaused(address(stock)));
        assertFalse(book.feedDead(p));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p);

        _setPrice(PRICE); // the feed posts again: the plan settles at the price and the buyer keeps their share
        vm.prank(stranger);
        book.settle(p);
        uint256 toFunder = book.claimable(funder, address(stock));
        assertEq(toFunder, 471_333_334, "707 USDC at $150, rounded up");
        assertEq(book.claimable(buyer, address(stock)), 666_666_666 - toFunder);
    }

    function test_settleWithoutPrice_badAnswerOrNoFeed() public {
        uint256 p1 = _open();
        uint256 p2 = _open();
        _warpLive(book.defaultAt(p1) + book.FALLBACK_DELAY() + 1 days);
        _setPrice(0); // a fresh but invalid answer
        assertTrue(book.feedDead(p1));
        vm.prank(stranger);
        book.settleWithoutPrice(p1);

        vm.etch(address(feed), ""); // the feed contract is gone
        assertTrue(book.feedDead(p2));
        vm.prank(stranger);
        book.settleWithoutPrice(p2);
        assertEq(book.claimable(funder, address(stock)), 2 * 666_666_666);
    }

    // ---------------------------------------------------------------- replacing the registry and the sequencer feed

    function test_setOracleRegistry_ownerOnlyAndEvent() public {
        MockOracleRegistry next = new MockOracleRegistry();
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        book.setOracleRegistry(address(next));
        assertEq(address(book.oracleRegistry()), address(registry));

        vm.expectEmit(address(book));
        emit PlanBook.OracleRegistrySet(address(next));
        vm.prank(admin);
        book.setOracleRegistry(address(next));
        assertEq(address(book.oracleRegistry()), address(next));

        vm.prank(admin);
        vm.expectRevert(PlanBook.BadConfig.selector);
        book.setOracleRegistry(makeAddr("no code"));

        next.setPaused(address(stock), true);
        assertTrue(book.registryPaused(address(stock)));
        vm.expectEmit(address(book));
        emit PlanBook.OracleRegistrySet(address(0));
        vm.prank(admin);
        book.setOracleRegistry(address(0)); // zero skips the check
        assertFalse(book.registryPaused(address(stock)));
    }

    function test_setOracleRegistry_revertingRegistryStopsBlockingSettle() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + 1);
        registry.setBroken(true); // Coinbase retired the registry: every call reverts

        vm.prank(stranger);
        vm.expectRevert("registry down");
        book.settle(p);
        vm.prank(buyer);
        vm.expectRevert("registry down");
        book.settle(p); // walking away is blocked too
        _warpLive(book.defaultAt(p) + book.FALLBACK_DELAY() + 1 days);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.PriceLive.selector, p));
        book.settleWithoutPrice(p); // and the price feed is alive, so there is no other way out

        MockOracleRegistry next = new MockOracleRegistry();
        vm.prank(admin);
        book.setOracleRegistry(address(next));
        vm.prank(stranger);
        book.settle(p);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));
        assertEq(book.claimable(funder, address(stock)), 471_333_334);
        assertEq(book.claimable(buyer, address(stock)), 666_666_666 - 471_333_334);
    }

    function test_setOracleRegistry_stuckPauseStopsBlockingSettle() public {
        uint256 p = _open();
        _warpLive(book.defaultAt(p) + 1);
        registry.setPaused(address(stock), true); // the old registry is left reporting a pause for good

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PlanBook.CorporateActionPause.selector, address(stock)));
        book.settle(p);

        vm.prank(admin);
        book.setOracleRegistry(address(0));
        vm.prank(stranger);
        book.settle(p);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));
        assertEq(book.claimable(buyer, address(stock)), 666_666_666 - 471_333_334);
    }

    function test_setSequencerFeed_ownerOnlyEventAndReplace() public {
        TestFeed seq = new TestFeed("sequencer", admin); // never set: reads as down
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        book.setSequencerFeed(address(seq));
        assertEq(address(book.sequencerFeed()), address(0));

        uint256 p = _open();
        _warpLive(book.defaultAt(p) + 1);

        vm.expectEmit(address(book));
        emit PlanBook.SequencerFeedSet(address(seq));
        vm.prank(admin);
        book.setSequencerFeed(address(seq));
        assertEq(address(book.sequencerFeed()), address(seq));
        vm.prank(stranger);
        vm.expectRevert(PlanBook.SequencerDown.selector);
        book.settle(p);

        vm.etch(address(seq), ""); // the feed contract is retired: the call itself fails
        vm.prank(stranger);
        vm.expectRevert();
        book.settle(p);

        TestFeed next = new TestFeed("sequencer 2", admin);
        vm.prank(admin);
        next.setAnswer(0); // up
        _warpLive(block.timestamp + 1 hours); // past SEQUENCER_GRACE
        vm.prank(admin);
        book.setSequencerFeed(address(next));
        vm.prank(stranger);
        book.settle(p);
        assertEq(uint8(book.getPlan(p).status), uint8(PlanBook.Status.Settled));

        uint256 p2 = _open();
        vm.prank(admin);
        next.setAnswer(1); // down again
        vm.prank(buyer);
        vm.expectRevert(PlanBook.SequencerDown.selector);
        book.settle(p2);
        vm.expectEmit(address(book));
        emit PlanBook.SequencerFeedSet(address(0));
        vm.prank(admin);
        book.setSequencerFeed(address(0)); // zero skips the check
        vm.prank(buyer);
        book.settle(p2);
    }

    /// @dev The two setters reach open plans only through the checks in `settle`: nothing stored changes.
    function test_replacingRegistryOrSequencerFeedLeavesPlansUntouched() public {
        uint256 p = _open();
        vm.prank(buyer);
        book.pay(p);
        MockOracleRegistry nextRegistry = new MockOracleRegistry();
        TestFeed nextSequencer = new TestFeed("sequencer", admin);
        bytes32 planBefore = keccak256(abi.encode(book.getPlan(p)));
        bytes32 stockBefore = keccak256(abi.encode(book.stockConfig(address(stock))));
        bytes32 termsBefore = keccak256(abi.encode(book.terms()));
        uint256 openBefore = book.openPrincipal(address(stock));
        uint256 funderUsdcBefore = book.claimable(funder, address(usdc));

        vm.startPrank(admin);
        book.setOracleRegistry(address(nextRegistry));
        book.setSequencerFeed(address(nextSequencer));
        book.setOracleRegistry(address(0));
        book.setSequencerFeed(address(0));
        vm.stopPrank();

        assertEq(keccak256(abi.encode(book.getPlan(p))), planBefore, "plan: feed, terms, balance and units");
        assertEq(keccak256(abi.encode(book.stockConfig(address(stock)))), stockBefore, "stock config");
        assertEq(keccak256(abi.encode(book.terms())), termsBefore, "term envelope");
        assertEq(book.openPrincipal(address(stock)), openBefore);
        assertEq(book.claimable(funder, address(usdc)), funderUsdcBefore);
        assertEq(book.funder(), funder);
        assertEq(book.quoteSigner(), signer);
    }

    // ---------------------------------------------------------------- helpers

    function _expectBadTerms(PlanBook b, PlanBook.Quote memory q) internal {
        bytes memory sig = _sign(b, q);
        vm.prank(q.buyer);
        vm.expectRevert(PlanBook.BadTerms.selector);
        b.openPlan(q, sig, MAX, 0);
    }

    function _expectBadConfig(PlanBook.Terms memory t) internal {
        vm.expectRevert(PlanBook.BadConfig.selector);
        book.setTerms(t);
    }

    function _permitSig(uint256 key, address owner, uint256 value, uint256 deadline)
        internal
        view
        returns (PlanBook.Permit memory)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                owner,
                address(book),
                value,
                usdc.nonces(owner),
                deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return PlanBook.Permit({value: value, deadline: deadline, v: v, r: r, s: s});
    }
}
