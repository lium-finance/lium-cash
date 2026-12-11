// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {BasketBook} from "../src/BasketBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";

/// @dev The quote service (web/api) and BasketBook version 2 must agree on the EIP-712 encoding, lists included.
///      web/api-tests/basket.test.ts takes the answer of the service's own makeBasketQuote (the function behind
///      POST /api/quote) and writes it to test/fixtures/basket-quote.json; this test deploys BasketBook at the
///      fixture's address on the fixture's chain and checks the type hash, hashQuote, the signature and maxPay
///      against it. Amounts in the fixture are decimal strings, as the service sends them.
contract OwnQuoteSignatureTest is Test {
    function test_serviceSignatureRecoversInBasketBook() public {
        string memory json = vm.readFile("test/fixtures/basket-quote.json");
        address signer = vm.parseJsonAddress(json, ".signer");
        vm.chainId(vm.parseJsonUint(json, ".chainId"));
        BasketBook book = _deploy(vm.parseJsonAddress(json, ".basketBook"), signer);

        BasketBook.Quote memory q = _quote(json);
        assertGe(q.due.length, 3, "at least three instalments");
        assertEq(q.coupons.length, q.due.length, "one coupon per instalment");
        assertEq(q.nonce, 2 ** 255 + 12345, "nonce parsed as a full uint256");

        assertEq(
            book.QUOTE_TYPEHASH(), vm.parseJsonBytes32(json, ".quoteTypehash"), "service type hash == QUOTE_TYPEHASH"
        );
        bytes32 digest = book.hashQuote(q);
        assertEq(digest, vm.parseJsonBytes32(json, ".digest"), "service digest == BasketBook.hashQuote");
        assertEq(
            ECDSA.recover(digest, vm.parseJsonBytes(json, ".signature")), signer, "signature recovers to the signer"
        );
        assertEq(book.quoteSigner(), signer);
        assertEq(
            vm.parseJsonUint(json, ".maxPay"),
            book.quoteDown(q.principal, q.downBps) + q.fee,
            "service maxPay == the down payment openPlan takes + fee"
        );
    }

    /// @dev BasketBook at `where`, with `signer` as its quote signer and the envelope of
    ///      script/DeployBasketBookMainnet.s.sol. hashQuote reads no basket, so none is added.
    function _deploy(address where, address signer) internal returns (BasketBook) {
        TestUSDC usdc = new TestUSDC(address(this));
        BasketBook.Terms memory terms = BasketBook.Terms({
            minPeriods: 3,
            maxPeriods: 3,
            minGap: 28 days,
            maxGap: 35 days,
            minGrace: 0,
            maxGrace: 7 days,
            maxFeeBps: 800,
            maxCouponBps: 800
        });
        deployCodeTo(
            "BasketBook.sol:BasketBook",
            abi.encode(
                address(usdc),
                address(0),
                address(0),
                address(0),
                address(this),
                signer,
                makeAddr("funder"),
                makeAddr("treasury"),
                terms
            ),
            where
        );
        return BasketBook(where);
    }

    /// @dev The fixture's quote. A list in JSON parses as uint256[]; each member must fit the quote's own type.
    function _quote(string memory json) internal pure returns (BasketBook.Quote memory q) {
        uint256[] memory dueIn = vm.parseJsonUintArray(json, ".quote.due");
        uint256[] memory couponsIn = vm.parseJsonUintArray(json, ".quote.coupons");
        q.due = new uint32[](dueIn.length);
        q.coupons = new uint128[](couponsIn.length);
        for (uint256 i; i < dueIn.length; ++i) {
            q.due[i] = uint32(dueIn[i]);
            assertEq(q.due[i], dueIn[i], "due date fits uint32");
        }
        for (uint256 i; i < couponsIn.length; ++i) {
            q.coupons[i] = uint128(couponsIn[i]);
            assertEq(q.coupons[i], couponsIn[i], "coupon fits uint128");
        }
        q.buyer = vm.parseJsonAddress(json, ".quote.buyer");
        q.basket = uint32(vm.parseJsonUint(json, ".quote.basket"));
        q.principal = uint128(vm.parseJsonUint(json, ".quote.principal"));
        q.downBps = uint16(vm.parseJsonUint(json, ".quote.downBps"));
        q.fee = uint128(vm.parseJsonUint(json, ".quote.fee"));
        q.grace = uint32(vm.parseJsonUint(json, ".quote.grace"));
        q.expiry = uint64(vm.parseJsonUint(json, ".quote.expiry"));
        q.nonce = vm.parseJsonUint(json, ".quote.nonce");
    }
}
