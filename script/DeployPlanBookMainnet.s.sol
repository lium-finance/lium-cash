// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {PlanBook} from "../src/PlanBook.sol";
import {AeroMarket} from "../src/AeroMarket.sol";
import {MarketCalendar} from "../src/MarketCalendar.sol";
import {Closures} from "./Closures.sol";
import {Listings} from "./Listings.sol";

/// @notice lium.cash on Base mainnet: a new MarketCalendar and PlanBook, buying through the AeroMarket that is
///         already deployed (it has no admin and its routes are fixed).
///
///         The deployer key deploys and configures both contracts in this run, then offers ownership to the admin
///         Safe. Nothing can be lent until the Safe has taken over: it accepts ownership of both contracts first,
///         and only then does the funder Safe give PlanBook a USDC allowance. That allowance is the launch limit.
///
///         Terms (decision R15): 1 to 6 payments, exactly 30 days apart, 3 to 7 days' grace, 0.5% to 2% a period,
///         opening fee at most 2%. A quote with any other period cannot open a plan.
///         Stocks: the 10 the pricing job prices. Each gets a 25% minimum upfront share (the pricing model's own
///         minimum; the daily menu sets the real share), a 1% price band as on Base Sepolia (outside US hours the pools
///         trade up to 0.5% above the Chainlink price, which a tighter band refuses), at most 750 USDC lent per plan (a
///         1,000 USDC position at 25% upfront) and a cap of a quarter of the USDC in its pool today. A stock whose
///         cap cannot hold one full plan is left out.
///
///         Env: MAINNET_DEPLOYER_KEY, OWNER_SAFE (admin Safe), QUOTE_SIGNER (address of the quote service's key),
///         and optionally FUNDER_SAFE (treasury Safe; defaults to OWNER_SAFE).
///         Simulate: forge script script/DeployPlanBookMainnet.s.sol --rpc-url base
///         Rehearse: FORK_TESTS=true REHEARSAL_BLOCK=0 forge test --match-path test/fork/DeployPlanBookMainnet.fork.t.sol
///         Deploy:   add --broadcast to the simulate command. Writes deployed/base-mainnet-planbook.json.
contract DeployPlanBookMainnet is Script {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant ORACLE_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;
    /// @dev deployed/base-mainnet.json, deployed 26 Nov 2026 and Sourcify-verified.
    AeroMarket internal constant MARKET = AeroMarket(0x2021ccFA97d34149dC2BC07C6F50408f6c267805);

    uint16 internal constant MIN_DOWN_BPS = 2500;
    uint16 internal constant BAND_BPS = 100;
    uint128 internal constant MAX_PRINCIPAL = 750e6;

    PlanBook public book;
    MarketCalendar public calendar;

    function run() external {
        require(block.chainid == 8453, "Base mainnet only");
        uint256 key = vm.envUint("MAINNET_DEPLOYER_KEY");
        address safe = vm.envAddress("OWNER_SAFE");
        address funder = vm.envOr("FUNDER_SAFE", safe);
        address signer = vm.envAddress("QUOTE_SIGNER");
        require(safe.code.length > 0 && funder.code.length > 0, "owner and funder must be deployed Safes");
        (uint64[] memory starts, uint64[] memory ends) = _closures();
        Listings.Listing[12] memory ls = Listings.all();
        uint128[12] memory caps = _caps(ls);

        vm.startBroadcast(key);
        calendar = new MarketCalendar(vm.addr(key));
        calendar.addClosures(starts, ends);
        book = new PlanBook(
            USDC, SEQUENCER_UPTIME, address(calendar), ORACLE_REGISTRY, vm.addr(key), signer, funder, _terms()
        );
        for (uint256 i; i < 12; ++i) {
            if (caps[i] == 0) continue;
            book.setStock(
                ls[i].token, true, ls[i].feed, address(MARKET), 25 hours, MIN_DOWN_BPS, BAND_BPS, MAX_PRINCIPAL, caps[i]
            );
        }
        calendar.transferOwnership(safe);
        book.transferOwnership(safe);
        vm.stopBroadcast();

        _record(ls, caps, safe, starts.length);
        console2.log("MarketCalendar", address(calendar), "closures", starts.length);
        console2.log("PlanBook", address(book));
        console2.log("Next, from the admin Safe, send this call to PlanBook and to MarketCalendar (acceptOwnership):");
        console2.logBytes(abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        console2.log(
            "Then the funder Safe calls USDC.approve(PlanBook, launch limit): a fixed amount, never unlimited,"
        );
        console2.log("and never before both are accepted. One Safe for both: put all three calls in one batch.");
        console2.log("Funder:", funder);
    }

    function _terms() internal pure returns (PlanBook.Terms memory) {
        return PlanBook.Terms({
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
    }

    /// @dev Cap per stock: a quarter of the USDC in its pool now, in whole dollars. Zero means not listed.
    function _caps(Listings.Listing[12] memory ls) internal view returns (uint128[12] memory caps) {
        for (uint256 i; i < 12; ++i) {
            if (!ls[i].list) continue;
            address pool = MARKET.routeOf(ls[i].token).pool;
            require(pool != address(0), "listed stock has no route");
            uint256 cap = IERC20(USDC).balanceOf(pool) / 4;
            cap -= cap % 1e6;
            if (cap < MAX_PRINCIPAL) {
                console2.log("Not listed, pool too thin:", ls[i].symbol);
                continue;
            }
            caps[i] = uint128(cap);
        }
    }

    /// @dev Every NYSE closure that still has the calendar's 48 hours' notice, with an hour to spare. One that is
    ///      nearer cannot be added by anyone, so it is logged: on that day prices come from a feed that is not moving.
    function _closures() internal view returns (uint64[] memory starts, uint64[] memory ends) {
        Closures.Closure[] memory all = Closures.all();
        uint256 earliest = block.timestamp + 49 hours;
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            if (all[i].start >= earliest) {
                ++n;
            } else if (all[i].end > block.timestamp) {
                console2.log("NOT LISTED, too close to add. Closure start:", all[i].start);
            }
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

    /// @dev Only a real broadcast writes the record; a simulation must never look like a deployment.
    function _record(Listings.Listing[12] memory ls, uint128[12] memory caps, address safe, uint256 closures) internal {
        string memory o = "planbook";
        vm.serializeUint(o, "chainId", block.chainid);
        // block.number is the block the script ran against, a little before the real one. After a broadcast, set
        // deployBlock in the record to the block of the PlanBook creation receipt (broadcast/.../run-latest.json).
        vm.serializeUint(o, "deployBlock", block.number);
        vm.serializeAddress(o, "PlanBook", address(book));
        vm.serializeAddress(o, "MarketCalendar", address(calendar));
        vm.serializeAddress(o, "AeroMarket", address(MARKET));
        vm.serializeAddress(o, "USDC", USDC);
        vm.serializeAddress(o, "deployer", book.owner());
        vm.serializeAddress(o, "pendingOwner", safe);
        vm.serializeAddress(o, "funder", book.funder());
        vm.serializeAddress(o, "quoteSigner", book.quoteSigner());
        for (uint256 i; i < 12; ++i) {
            if (caps[i] == 0) continue;
            vm.serializeAddress(o, ls[i].symbol, ls[i].token);
            vm.serializeAddress(o, string.concat(ls[i].symbol, "_feed"), ls[i].feed);
            vm.serializeUint(o, string.concat(ls[i].symbol, "_maxOpen"), caps[i]);
        }
        string memory out = vm.serializeUint(o, "closures", closures);
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            vm.writeJson(out, "deployed/base-mainnet-planbook.json");
        }
    }
}
