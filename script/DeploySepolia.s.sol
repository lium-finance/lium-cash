// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {TestUSDC} from "../src/testnet/TestUSDC.sol";
import {TestStock} from "../src/testnet/TestStock.sol";
import {TestFeed} from "../src/testnet/TestFeed.sol";
import {OracleMarket} from "../src/testnet/OracleMarket.sol";

/// @notice Base Sepolia demo: test venue (tUSDC, test stocks, feeds mirrored from Base mainnet Chainlink, an
///         oracle-priced market) plus StrikeBook. Testnet only: refuses any other chain.
/// @dev Env: ADMIN_KEY, NOTEHOLDER_ADDRESS, BUYER_ADDRESS, NVDA_PRICE, AAPL_PRICE, TSLA_PRICE (8 decimals,
///      read from the Base mainnet feeds just before running).
contract DeploySepolia is Script {
    uint256 internal constant BASE_SEPOLIA = 84532;

    struct Listing {
        string name;
        string symbol;
        string feedName;
        string priceEnv;
        uint16 minDownBps;
    }

    function run() external {
        require(block.chainid == BASE_SEPOLIA, "Base Sepolia only");
        uint256 adminKey = vm.envUint("ADMIN_KEY");
        address admin = vm.addr(adminKey);
        address noteholder = vm.envAddress("NOTEHOLDER_ADDRESS");
        address buyer = vm.envAddress("BUYER_ADDRESS");

        Listing[3] memory ls = [
            Listing("LIUM Test NVIDIA", "tNVDAc", "tNVDAc / USD (mirrors Base mainnet Coinbase NVDA)", "NVDA_PRICE", 3500),
            Listing("LIUM Test Apple", "tAAPLc", "tAAPLc / USD (mirrors Base mainnet Coinbase AAPL)", "AAPL_PRICE", 2500),
            Listing("LIUM Test Tesla", "tTSLAc", "tTSLAc / USD (mirrors Base mainnet Coinbase TSLA)", "TSLA_PRICE", 3000)
        ];

        vm.startBroadcast(adminKey);
        TestUSDC usdc = new TestUSDC(admin);
        OracleMarket market = new OracleMarket(address(usdc), admin);
        // 2-minute minimum period and 1-minute minimum grace so the demo can show a default within minutes.
        StrikeBook book = new StrikeBook(address(usdc), address(0), address(0), admin, 120, 60);

        string memory json = "deploy";
        address[3] memory stocks;
        address[3] memory feeds;
        for (uint256 i; i < 3; ++i) {
            (stocks[i], feeds[i]) = _list(ls[i], admin, market, book);
        }

        usdc.mint(address(market), 1_000_000e6); // buy-back liquidity for the test market
        usdc.mint(noteholder, 100_000e6);
        usdc.mint(buyer, 20_000e6);
        vm.stopBroadcast();

        vm.serializeAddress(json, "StrikeBook", address(book));
        vm.serializeAddress(json, "TestUSDC", address(usdc));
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
        vm.writeJson(out, "./deployed/base-sepolia.json");

        console2.log("StrikeBook", address(book));
        console2.log("TestUSDC", address(usdc));
        console2.log("OracleMarket", address(market));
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
        book.setStock(address(s), true, address(f), address(market), 25 hours, l.minDownBps, 100, 10_000e6);
        return (address(s), address(f));
    }
}
