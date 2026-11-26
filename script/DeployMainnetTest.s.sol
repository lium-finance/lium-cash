// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {AeroMarket} from "../src/AeroMarket.sol";
import {MarketCalendar} from "../src/MarketCalendar.sol";
import {ISlipstreamRouter} from "../src/interfaces/IAero.sol";
import {Closures} from "./Closures.sol";
import {Listings} from "./Listings.sol";

/// @notice Base mainnet TEST deployment, owned by the deployer key until ownership moves to a Safe. Deploys
///         AeroMarket (12 routes), MarketCalendar and StrikeBook, then configures them in the same run: lists the NYSE
///         closures, lists 11 stocks (0.5% band, 1,000 USDC per note) and lowers the period bounds for testing.
/// @dev Env: MAINNET_DEPLOYER_KEY. Before public use the owner must raise the bounds (setBounds(7 days, 3 days))
///      and move ownership to the admin Safe (transferOwnership, then acceptOwnership from the Safe).
contract DeployMainnetTest is Script {
    uint256 internal constant BASE = 8453;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant AERO_ROUTER = 0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418;
    address internal constant AERO_CL_FACTORY = 0x9CB220581b91b0C83223012FE69688b92aD07a76;
    address internal constant ORACLE_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;

    /// @dev Testing bounds: plans with periods of 1 hour and grace of 10 minutes can be opened.
    uint32 internal constant TEST_MIN_PERIOD = 1 hours;
    uint32 internal constant TEST_MIN_GRACE = 10 minutes;

    function run() external {
        require(block.chainid == BASE, "Base mainnet only");
        require(ISlipstreamRouter(AERO_ROUTER).factory() == AERO_CL_FACTORY, "unexpected Aero factory");
        uint256 key = vm.envUint("MAINNET_DEPLOYER_KEY");
        address deployer = vm.addr(key);

        Listings.Listing[12] memory ls = Listings.all();
        address[] memory stocks = new address[](12);
        int24[] memory spacings = new int24[](12);
        for (uint256 i; i < 12; ++i) {
            stocks[i] = ls[i].token;
            spacings[i] = 10;
        }
        (uint64[] memory starts, uint64[] memory ends) = _closures();

        vm.startBroadcast(key);
        AeroMarket market = new AeroMarket(USDC, AERO_ROUTER, ORACLE_REGISTRY, stocks, spacings);
        MarketCalendar calendar = new MarketCalendar(deployer);
        StrikeBook book =
            new StrikeBook(USDC, SEQUENCER_UPTIME, address(calendar), deployer, TEST_MIN_PERIOD, TEST_MIN_GRACE);
        calendar.addClosures(starts, ends);
        for (uint256 i; i < 12; ++i) {
            if (!ls[i].list) continue;
            book.setStock(ls[i].token, true, ls[i].feed, address(market), 25 hours, ls[i].minDownBps, 50, 1_000e6);
        }
        vm.stopBroadcast();

        string memory json = "mainnet";
        vm.serializeAddress(json, "AeroMarket", address(market));
        vm.serializeAddress(json, "MarketCalendar", address(calendar));
        vm.serializeAddress(json, "StrikeBook", address(book));
        vm.serializeAddress(json, "USDC", USDC);
        vm.serializeAddress(json, "owner", deployer);
        vm.serializeUint(json, "closures", starts.length);
        vm.serializeUint(json, "chainId", block.chainid);
        string memory out = vm.serializeUint(json, "deployBlock", block.number);
        // Only a real broadcast writes the record; a simulation must never look like a deployment.
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) vm.writeJson(out, "./deployed/base-mainnet.json");

        console2.log("AeroMarket", address(market));
        console2.log("MarketCalendar", address(calendar), "closures", calendar.closureCount());
        console2.log("StrikeBook", address(book), "owner", book.owner());
    }

    function _closures() internal view returns (uint64[] memory starts, uint64[] memory ends) {
        Closures.Closure[] memory all = Closures.all();
        uint256 earliest = block.timestamp + 48 hours + 1 hours;
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start >= earliest) ++n;
        }
        starts = new uint64[](n);
        ends = new uint64[](n);
        uint256 k;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start < earliest) continue;
            starts[k] = all[i].start;
            ends[k] = all[i].end;
            ++k;
        }
    }
}
