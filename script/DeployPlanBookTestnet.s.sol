// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {PlanBook} from "../src/PlanBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";

/// @notice PlanBook on Base Sepolia, on the existing test venue (deployed/base-sepolia.json: TestUSDC, OracleMarket,
///         MarketCalendar, tNVDAc / tAAPLc / tTSLAc and their test feeds, all owned by ADMIN).
///
///         Demo clock: the envelope allows 1-hour to 30-day periods and 10-minute to 7-day grace, so the quote
///         service can sign hour-long plans for demos (PLAN_PERIOD_SECONDS=3600, PLAN_GRACE_SECONDS=600).
///
///         Env: ADMIN_KEY (owner of the venue; becomes PlanBook's owner), FUNDER_KEY (test treasury: approves
///         PlanBook and receives test USDC), QUOTE_SIGNER (address of the quote service's test key), KEEPER (address
///         of the Sepolia keeper, which becomes the test feeds' owner so it can post prices).
///         Run: forge script script/DeployPlanBookTestnet.s.sol --rpc-url https://sepolia.base.org --broadcast
///         Writes deployed/base-sepolia-planbook.json.
contract DeployPlanBookTestnet is Script {
    uint256 internal constant FUNDER_USDC = 100_000e6;

    struct Venue {
        address usdc;
        address market;
        address calendar;
        address[3] stocks;
        address[3] feeds;
    }

    function run() external {
        require(block.chainid == 84532, "Base Sepolia only");
        Venue memory v = _venue();
        uint256 adminKey = vm.envUint("ADMIN_KEY");
        uint256 funderKey = vm.envUint("FUNDER_KEY");
        address keeper = vm.envAddress("KEEPER");

        vm.startBroadcast(adminKey);
        PlanBook book = new PlanBook(
            v.usdc, address(0), v.calendar, address(0), vm.addr(adminKey), vm.envAddress("QUOTE_SIGNER"), vm.addr(funderKey), _terms()
        );
        for (uint256 i; i < 3; ++i) {
            // Floor 25%: the menu's daily down payments (25-50%) all pass; band 1%; up to 1,000 tUSDC a plan.
            book.setStock(v.stocks[i], true, v.feeds[i], v.market, 25 hours, 2500, 100, 1_000e6, 50_000e6);
            TestFeed(v.feeds[i]).transferOwnership(keeper);
        }
        TestUSDC(v.usdc).mint(vm.addr(funderKey), FUNDER_USDC);
        vm.stopBroadcast();

        vm.startBroadcast(funderKey);
        TestUSDC(v.usdc).approve(address(book), type(uint256).max);
        vm.stopBroadcast();

        _write(v, book, keeper);
        console2.log("PlanBook", address(book));
    }

    function _venue() internal view returns (Venue memory v) {
        string memory j = vm.readFile("deployed/base-sepolia.json");
        v.usdc = vm.parseJsonAddress(j, ".TestUSDC");
        v.market = vm.parseJsonAddress(j, ".OracleMarket");
        v.calendar = vm.parseJsonAddress(j, ".MarketCalendar");
        string[3] memory syms = ["tNVDAc", "tAAPLc", "tTSLAc"];
        for (uint256 i; i < 3; ++i) {
            v.stocks[i] = vm.parseJsonAddress(j, string.concat(".", syms[i]));
            v.feeds[i] = vm.parseJsonAddress(j, string.concat(".", syms[i], "_feed"));
        }
    }

    function _terms() internal pure returns (PlanBook.Terms memory) {
        return PlanBook.Terms({
            minPeriods: 1,
            maxPeriods: 6,
            minPeriod: 1 hours,
            maxPeriod: 30 days,
            minGrace: 10 minutes,
            maxGrace: 7 days,
            minRatePpb: 5_000_000,
            maxRatePpb: 20_000_000,
            maxFeeBps: 200
        });
    }

    function _write(Venue memory v, PlanBook book, address keeper) internal {
        string memory o = "planbook";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeUint(o, "deployBlock", block.number);
        vm.serializeAddress(o, "PlanBook", address(book));
        vm.serializeAddress(o, "TestUSDC", v.usdc);
        vm.serializeAddress(o, "OracleMarket", v.market);
        vm.serializeAddress(o, "MarketCalendar", v.calendar);
        vm.serializeAddress(o, "owner", book.owner());
        vm.serializeAddress(o, "funder", book.funder());
        vm.serializeAddress(o, "quoteSigner", book.quoteSigner());
        vm.serializeAddress(o, "keeper", keeper);
        vm.serializeAddress(o, "tNVDAc", v.stocks[0]);
        vm.serializeAddress(o, "tAAPLc", v.stocks[1]);
        vm.serializeAddress(o, "tNVDAc_feed", v.feeds[0]);
        vm.serializeAddress(o, "tAAPLc_feed", v.feeds[1]);
        vm.serializeAddress(o, "tTSLAc_feed", v.feeds[2]);
        string memory out = vm.serializeAddress(o, "tTSLAc", v.stocks[2]);
        vm.writeJson(out, "deployed/base-sepolia-planbook.json");
    }
}
