// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {OracleMarket} from "../src/testnet/OracleMarket.sol";
import {MarketCalendar} from "../src/MarketCalendar.sol";
import {Closures} from "./Closures.sol";

/// @notice Arc testnet demo, paid in Circle's native USDC on Arc (the 6-decimal ERC-20 interface at 0x3600...).
///         Arc has no tokenized US stocks or equity price feeds, so stocks and feeds are the same test venue as on
///         Base Sepolia (test stocks, feeds mirrored from Base mainnet Chainlink, an oracle-priced market), plus
///         MarketCalendar (the same NYSE closures as mainnet) and StrikeBook. Refuses any other chain.
/// @dev Env: ADMIN_KEY, NVDA_PRICE, AAPL_PRICE, TSLA_PRICE (8 decimals, from the Base mainnet feeds).
///      No USDC moves in this script (standard Foundry cannot simulate Arc's USDC precompile); gas is paid in USDC.
contract DeployArc is Script {
    uint256 internal constant ARC_TESTNET = 5042002;
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;

    struct Listing {
        string name;
        string symbol;
        string feedName;
        string priceEnv;
        uint16 minDownBps;
    }

    function run() external {
        require(block.chainid == ARC_TESTNET, "Arc testnet only");
        uint256 adminKey = vm.envUint("ADMIN_KEY");
        address admin = vm.addr(adminKey);

        Listing[3] memory ls = [
            Listing("LIUM Test NVIDIA", "tNVDAc", "tNVDAc / USD (mirrors Base mainnet Coinbase NVDA)", "NVDA_PRICE", 3500),
            Listing("LIUM Test Apple", "tAAPLc", "tAAPLc / USD (mirrors Base mainnet Coinbase AAPL)", "AAPL_PRICE", 2500),
            Listing("LIUM Test Tesla", "tTSLAc", "tTSLAc / USD (mirrors Base mainnet Coinbase TSLA)", "TSLA_PRICE", 3000)
        ];

        vm.startBroadcast(adminKey);
        OracleMarket market = new OracleMarket(ARC_USDC, admin);
        MarketCalendar calendar = _calendar(admin);
        // 2-minute minimum period and 1-minute minimum grace so the demo can show a default within minutes.
        StrikeBook book = new StrikeBook(ARC_USDC, address(0), address(calendar), admin, 120, 60);

        string memory json = "deploy";
        address[3] memory stocks;
        address[3] memory feeds;
        for (uint256 i; i < 3; ++i) {
            (stocks[i], feeds[i]) = _list(ls[i], admin, market, book);
        }

        vm.stopBroadcast();

        vm.serializeAddress(json, "StrikeBook", address(book));
        vm.serializeAddress(json, "MarketCalendar", address(calendar));
        vm.serializeAddress(json, "USDC", ARC_USDC);
        vm.serializeAddress(json, "OracleMarket", address(market));
        vm.serializeAddress(json, "tNVDAc", stocks[0]);
        vm.serializeAddress(json, "tAAPLc", stocks[1]);
        vm.serializeAddress(json, "tTSLAc", stocks[2]);
        vm.serializeAddress(json, "tNVDAc_feed", feeds[0]);
        vm.serializeAddress(json, "tAAPLc_feed", feeds[1]);
        vm.serializeAddress(json, "tTSLAc_feed", feeds[2]);
        vm.serializeAddress(json, "admin", admin);
        vm.serializeUint(json, "chainId", block.chainid);
        string memory out = vm.serializeUint(json, "deployBlock", block.number);
        // Only a real broadcast writes the record; a simulation must never look like a deployment.
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) vm.writeJson(out, "./deployed/arc-testnet.json");

        console2.log("StrikeBook", address(book));
        console2.log("MarketCalendar", address(calendar), "closures", calendar.closureCount());
        
        console2.log("OracleMarket", address(market));
    }

    /// @dev Lists every NYSE closure that starts at least 48 hours from now, as mainnet will.
    function _calendar(address admin) internal returns (MarketCalendar calendar) {
        calendar = new MarketCalendar(admin);
        Closures.Closure[] memory all = Closures.all();
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start >= block.timestamp + 48 hours) ++n;
        }
        uint64[] memory starts = new uint64[](n);
        uint64[] memory ends = new uint64[](n);
        uint256 k;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start < block.timestamp + 48 hours) continue;
            starts[k] = all[i].start;
            ends[k] = all[i].end;
            ++k;
        }
        calendar.addClosures(starts, ends);
    }

    function _list(Listing memory l, address admin, OracleMarket market, StrikeBook book)
        internal
        returns (address, address)
    {
        TestStock s = new TestStock(l.name, l.symbol, admin);
        TestFeed f = new TestFeed(l.feedName, admin);
        s.setMinter(address(market));
        f.setAnswer(int256(vm.envUint(l.priceEnv)));
        market.list(address(s), address(f));
        book.setStock(address(s), true, address(f), address(market), 25 hours, l.minDownBps, 100, 1_000e6);
        return (address(s), address(f));
    }
}
