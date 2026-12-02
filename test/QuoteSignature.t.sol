// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {PlanBook} from "../src/PlanBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";

/// @dev The quote service (web/api) and PlanBook must agree on the EIP-712 encoding. web/api-tests/contract.test.ts
///      signs a quote with the service's own code and writes test/fixtures/quote.json; this test deploys PlanBook at
///      the fixture's address on the fixture's chain and checks hashQuote and the signature against it.
contract QuoteSignatureTest is Test {
    function test_serviceSignatureRecoversInPlanBook() public {
        string memory json = vm.readFile("test/fixtures/quote.json");
        address signer = vm.parseJsonAddress(json, ".signer");
        address where = vm.parseJsonAddress(json, ".planBook");
        vm.chainId(vm.parseJsonUint(json, ".chainId"));

        TestUSDC usdc = new TestUSDC(address(this));
        PlanBook.Terms memory terms = PlanBook.Terms({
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
        deployCodeTo(
            "PlanBook.sol:PlanBook",
            abi.encode(
                address(usdc), address(0), address(0), address(0), address(this), signer, makeAddr("funder"), terms
            ),
            where
        );
        PlanBook book = PlanBook(where);

        PlanBook.Quote memory q = PlanBook.Quote({
            buyer: vm.parseJsonAddress(json, ".quote.buyer"),
            stock: vm.parseJsonAddress(json, ".quote.stock"),
            principal: uint128(vm.parseJsonUint(json, ".quote.principal")),
            downBps: uint16(vm.parseJsonUint(json, ".quote.downBps")),
            ratePpb: uint32(vm.parseJsonUint(json, ".quote.ratePpb")),
            feeBps: uint16(vm.parseJsonUint(json, ".quote.feeBps")),
            periods: uint16(vm.parseJsonUint(json, ".quote.periods")),
            period: uint32(vm.parseJsonUint(json, ".quote.period")),
            grace: uint32(vm.parseJsonUint(json, ".quote.grace")),
            expiry: uint64(vm.parseJsonUint(json, ".quote.expiry")),
            nonce: vm.parseJsonUint(json, ".quote.nonce")
        });
        assertEq(q.nonce, 2 ** 255 + 12345, "nonce parsed as a full uint256");

        bytes32 digest = book.hashQuote(q);
        assertEq(digest, vm.parseJsonBytes32(json, ".digest"), "service digest == PlanBook.hashQuote");
        assertEq(
            ECDSA.recover(digest, vm.parseJsonBytes(json, ".signature")), signer, "signature recovers to the signer"
        );
        assertEq(book.quoteSigner(), signer);
    }
}
