// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {StrikeBook} from "../src/StrikeBook.sol";

/// @notice Base mainnet: deploys StrikeBook only, owned by the admin Safe. Stocks are listed afterwards by the Safe
///         (setStock), once a mainnet IStockMarket adapter exists; this script prints those calls for review.
///         A human runs it from a Ledger: `forge script script/DeployMainnet.s.sol --rpc-url base --ledger --broadcast`.
/// @dev Env: OWNER_SAFE (the admin Safe), optional MARKET (an audited IStockMarket adapter for Aero pools).
contract DeployMainnet is Script {
    uint256 internal constant BASE = 8453;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;

    // Coinbase stock tokens and their Chainlink feeds on Base (feed directory, 26 Nov 2026).
    address internal constant NVDAC = 0xb20000000000000000000078ee7ce2fE4908108C;
    address internal constant NVDA_FEED = 0x04689a41629776563E6822F76f2e57D148d28513;
    address internal constant AAPLC = 0xb200000000000000000000C2e324d24d7eEcd1fb;
    address internal constant AAPL_FEED = 0x787f13dEa48Db0897CbCDD985de77809D837F988;
    address internal constant TSLAC = 0xb2000000000000000000001e800a7f5189430cD0;
    address internal constant TSLA_FEED = 0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4;

    function run() external {
        require(block.chainid == BASE, "Base mainnet only");
        address owner = vm.envAddress("OWNER_SAFE");
        require(owner.code.length > 0, "OWNER_SAFE must be a deployed Safe");

        vm.startBroadcast();
        // Monthly products: periods of at least 7 days, grace of at least 3 days.
        StrikeBook book = new StrikeBook(USDC, SEQUENCER_UPTIME, owner, 7 days, 3 days);
        vm.stopBroadcast();
        console2.log("StrikeBook", address(book));

        address market = vm.envOr("MARKET", address(0));
        if (market == address(0)) {
            console2.log("No MARKET set: no stock can be listed until an audited Aero adapter is deployed.");
            return;
        }
        // Launch floors from the 26 Nov 2026 pricing (month one at 29-day implied volatility). Caps are small.
        _print(book, AAPLC, AAPL_FEED, market, 2500);
        _print(book, NVDAC, NVDA_FEED, market, 3500);
        _print(book, TSLAC, TSLA_FEED, market, 3000);
    }

    function _print(StrikeBook book, address stock, address feed, address market, uint16 minDownBps) internal pure {
        bytes memory data = abi.encodeCall(
            StrikeBook.setStock, (stock, true, feed, market, 25 hours, minDownBps, 50, 1_000e6)
        );
        console2.log("Safe tx to", address(book));
        console2.logBytes(data);
    }
}
