// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {StrikeBook} from "../src/StrikeBook.sol";
import {AeroMarket} from "../src/AeroMarket.sol";
import {MarketCalendar} from "../src/MarketCalendar.sol";
import {Closures} from "./Closures.sol";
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

    struct Listing {
        string symbol;
        address token;
        address feed;
        uint16 minDownBps;
        bool list;
    }

    function run() external {
        require(block.chainid == BASE, "Base mainnet only");
        address owner = vm.envAddress("OWNER_SAFE");
        require(owner.code.length > 0, "OWNER_SAFE must be a deployed Safe");
        require(ISlipstreamRouter(AERO_ROUTER).factory() == AERO_CL_FACTORY, "unexpected Aero factory");

        Listing[12] memory ls = _listings();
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

    /// @dev Minimum down payments from the 26 Nov 2026 pricing (month one at 29-day implied volatility, 8% APR
    ///      covered). SPCX has six months of history and is routed but not listed.
    function _listings() internal pure returns (Listing[12] memory ls) {
        ls[0] = Listing("AAPLc", 0xb200000000000000000000C2e324d24d7eEcd1fb, 0x787f13dEa48Db0897CbCDD985de77809D837F988, 2500, true);
        ls[1] = Listing("MSFTc", 0xB200000000000000000000Ab99cFa739E253872B, 0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c, 2500, true);
        ls[2] = Listing("AMZNc", 0xb200000000000000000000d9192b6B456483C2E8, 0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295, 2500, true);
        ls[3] = Listing("GOOGLc", 0xb2000000000000000000002D0BA3164cc74f58B7, 0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2, 2500, true);
        ls[4] = Listing("METAc", 0xb2000000000000000000008bC8786B856E61707C, 0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D, 2500, true);
        ls[5] = Listing("TSLAc", 0xb2000000000000000000001e800a7f5189430cD0, 0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4, 3000, true);
        ls[6] = Listing("NVDAc", 0xb20000000000000000000078ee7ce2fE4908108C, 0x04689a41629776563E6822F76f2e57D148d28513, 3500, true);
        ls[7] = Listing("INTCc", 0xB2000000000000000000004AFF16039bA04bdFBc, 0xAB657C39bac0D5886250D70849e2E3E008F2EECB, 3500, true);
        ls[8] = Listing("CRCLc", 0xB20000000000000000000019f6E7C675b73C2e4D, 0x0231cF2635D1E17bB5c2462cc7504Ba1fBd61f33, 4000, true);
        ls[9] = Listing("MSTRc", 0xb2000000000000000000004884b426556b92883d, 0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a, 5000, true);
        ls[10] = Listing("SNDKc", 0xb200000000000000000000397293Cb8cda9a10c5, 0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA, 5000, true);
        ls[11] = Listing("SPCXc", 0xb2000000000000000000007b9fcbd005511aCBd5, 0x6A634B235903C4ad6376892180d6fF8612e3Fa68, 3500, false);
    }
}
