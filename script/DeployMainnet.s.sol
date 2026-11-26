// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {AeroMarket} from "../src/AeroMarket.sol";
import {MarketCalendar} from "../src/MarketCalendar.sol";
import {Closures} from "./Closures.sol";
import {Listings} from "./Listings.sol";
import {ISlipstreamRouter} from "../src/interfaces/IAero.sol";

/// @notice Base mainnet: deploys AeroMarket (12 Coinbase stock routes), MarketCalendar and StrikeBook, the last two
///         owned by the admin Safe. It lists no stock and no closure: it prints the Safe transactions that would,
///         for review and signing (closures first, so no stock is ever listed without its holidays).
///         A human runs it from a Ledger: `forge script script/DeployMainnet.s.sol --rpc-url base --ledger --broadcast`.
/// @dev Env: OWNER_SAFE (the admin Safe). Simulate first without --broadcast (it forks Base and runs every check).
contract DeployMainnet is Script {
    uint256 internal constant BASE = 8453;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant AERO_ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address internal constant ORACLE_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;
    /// @dev AeroMarket trusts the router's factory to vouch for every pool, so pin it.
    address internal constant AERO_CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;

    function run() external {
        require(block.chainid == BASE, "Base mainnet only");
        address owner = vm.envAddress("OWNER_SAFE");
        require(owner.code.length > 0, "OWNER_SAFE must be a deployed Safe");
        require(ISlipstreamRouter(AERO_ROUTER).factory() == AERO_CL_FACTORY, "unexpected Aero factory");

        Listings.Listing[12] memory ls = Listings.all();
        address[] memory stocks = new address[](12);
        int24[] memory spacings = new int24[](12);
        for (uint256 i; i < 12; ++i) {
            stocks[i] = ls[i].token;
            spacings[i] = 10; // every USDC stock pool checked on 26 Nov 2026 uses tick spacing 10
        }

        vm.startBroadcast();
        AeroMarket market = new AeroMarket(USDC, AERO_ROUTER, ORACLE_REGISTRY, stocks, spacings);
        MarketCalendar calendar = new MarketCalendar(owner);
        // Monthly products: periods of at least 7 days, grace of at least 3 days.
        StrikeBook book = new StrikeBook(USDC, SEQUENCER_UPTIME, address(calendar), owner, 7 days, 3 days);
        vm.stopBroadcast();

        console2.log("AeroMarket", address(market));
        console2.log("MarketCalendar", address(calendar));
        console2.log("StrikeBook", address(book));

        _printClosures(calendar);
        console2.log("Safe transactions to list stocks (to StrikeBook, value 0):");
        for (uint256 i; i < 12; ++i) {
            if (!ls[i].list) continue;
            // 25 h feed age, 0.5% price band, 1,000 USDC per note at launch.
            bytes memory data = abi.encodeCall(
                StrikeBook.setStock, (ls[i].token, true, ls[i].feed, address(market), 25 hours, ls[i].minDownBps, 50, 1_000e6)
            );
            console2.log(ls[i].symbol);
            console2.logBytes(data);
        }
    }

    /// @dev One Safe transaction listing every NYSE closure that starts at least 72 hours from now (48 hours' notice
    ///      in the contract, plus a day for signing). Entries closer than that are skipped and printed.
    function _printClosures(MarketCalendar calendar) internal view {
        Closures.Closure[] memory all = Closures.all();
        uint256 earliest = block.timestamp + 72 hours;
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start >= earliest) ++n;
            else console2.log("Skipped, too soon:", all[i].label);
        }
        uint64[] memory starts = new uint64[](n);
        uint64[] memory ends = new uint64[](n);
        uint256 k;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start < earliest) continue;
            starts[k] = all[i].start;
            ends[k] = all[i].end;
            ++k;
        }
        console2.log("Safe transaction to list closures (to MarketCalendar, value 0). Count:", n);
        console2.logBytes(abi.encodeCall(MarketCalendar.addClosures, (starts, ends)));
        console2.log("Execute it at least 48 hours before the first entry:", uint256(starts.length > 0 ? starts[0] : 0));
    }

}
