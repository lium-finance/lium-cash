// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {BasketBook} from "../src/BasketBook.sol";
import {Listings} from "./Listings.sol";

/// @notice Deploys BasketBook version 2 (Lium Own basket plans under the keep rule) on Base mainnet. The live
///         PlanBook and the version-1 BasketBook (0xAA98...61DA, no plans) are not touched.
///         Reuses the live AeroMarket and MarketCalendar. Adds one basket, Big-Tech Five, and hands the book to the
///         admin Safe. Calm Four and NVDA Barbell are not added: KO, MCD and BRK.B have no Chainlink feed on Base
///         yet (12 Dec 2026). When they do, the Safe adds those baskets with `addBasket`, through an AeroMarket that
///         routes their tokens.
/// @dev Run: MAINNET_DEPLOYER_KEY=... OWNER_SAFE=... QUOTE_SIGNER=... \
///          forge script script/DeployBasketBookMainnet.s.sol --rpc-url base --broadcast
///      FUNDER_SAFE defaults to OWNER_SAFE and TREASURY_SAFE to the funder: LIUM's treasury funds plans at launch.
///      Rehearse first: FORK_TESTS=true forge test --match-path test/fork/DeployBasketBookMainnet.fork.t.sol -vv
contract DeployBasketBookMainnet is Script {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant ORACLE_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;
    /// @dev The live MarketCalendar, owned by the admin Safe.
    address internal constant CALENDAR = 0x366A857dB2537f51ecCb5bbc397964550C7EBFea;
    /// @dev The live AeroMarket: routes the twelve stocks in Listings.
    address internal constant MARKET = 0x2021ccFA97d34149dC2BC07C6F50408f6c267805;

    uint16 internal constant MIN_DOWN_BPS = 2500;
    uint16 internal constant BAND_BPS = 100;
    /// @dev A $1,000 position at 25% down.
    uint128 internal constant MAX_PRINCIPAL = 750e6;
    /// @dev Principal owed on open plans of the basket. The funder's USDC allowance is the other limit.
    uint128 internal constant MAX_OPEN = 10_000e6;

    BasketBook public book;

    function run() external {
        require(block.chainid == 8453, "Base mainnet only");
        uint256 key = vm.envUint("MAINNET_DEPLOYER_KEY");
        address safe = vm.envAddress("OWNER_SAFE");
        address funder = vm.envOr("FUNDER_SAFE", safe);
        address treasury = vm.envOr("TREASURY_SAFE", funder);
        address signer = vm.envAddress("QUOTE_SIGNER");
        require(
            safe.code.length > 0 && funder.code.length > 0 && treasury.code.length > 0,
            "owner, funder and treasury must be deployed Safes"
        );

        vm.startBroadcast(key);
        book = new BasketBook(
            USDC, SEQUENCER_UPTIME, CALENDAR, ORACLE_REGISTRY, vm.addr(key), signer, funder, treasury, _terms()
        );
        _add("Big-Tech Five", ["AAPLc", "MSFTc", "GOOGLc", "AMZNc", "METAc"]);
        book.transferOwnership(safe);
        vm.stopBroadcast();

        _record(safe);
        console2.log("BasketBook (version 2)", address(book));
        console2.log("Next, from the admin Safe, send this call to BasketBook (acceptOwnership):");
        console2.logBytes(abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        console2.log("Then the funder Safe calls USDC.approve(BasketBook, launch limit): a fixed amount, never");
        console2.log("unlimited, and never before ownership is accepted. It covers the principal of new plans and,");
        console2.log("when the treasury is the same Safe, their coupons: about 804 USDC for a 1,000 USDC position.");
        console2.log("Funder:", funder);
        console2.log("Treasury:", treasury);
    }

    /// @dev Decision of 11 Dec 2026: three instalments, on days 35, 70 and 98, so the gaps are 35, 35 and 28 days.
    ///      No grace by default; up to 7 days if the quote service is set to give some. The pricing line's fee is
    ///      3.3% to 4.9% of the position and its coupons add up to 3.4% to 5.4%: both capped at 8%.
    function _terms() internal pure returns (BasketBook.Terms memory) {
        return BasketBook.Terms({
            minPeriods: 3,
            maxPeriods: 3,
            minGap: 28 days,
            maxGap: 35 days,
            minGrace: 0,
            maxGrace: 7 days,
            maxFeeBps: 800,
            maxCouponBps: 800
        });
    }

    /// @dev Five stocks the live AeroMarket routes, by symbol in Listings, at 20% each.
    function _add(string memory name, string[5] memory symbols) internal {
        address[] memory stocks = new address[](5);
        address[] memory feeds = new address[](5);
        address[] memory markets = new address[](5);
        uint16[] memory weights = new uint16[](5);
        Listings.Listing[12] memory ls = Listings.all();
        for (uint256 i; i < 5; ++i) {
            bool found;
            for (uint256 k; k < 12; ++k) {
                if (keccak256(bytes(ls[k].symbol)) == keccak256(bytes(symbols[i]))) {
                    (stocks[i], feeds[i], markets[i], weights[i]) = (ls[k].token, ls[k].feed, MARKET, 2000);
                    found = true;
                    break;
                }
            }
            require(found, "unknown symbol");
        }
        book.addBasket(name, stocks, feeds, markets, weights, 25 hours, MIN_DOWN_BPS, BAND_BPS, MAX_PRINCIPAL, MAX_OPEN);
    }

    function _record(address safe) internal {
        string memory o = "basketbook-v2";
        vm.serializeUint(o, "version", 2);
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeUint(o, "deployBlock", block.number);
        vm.serializeAddress(o, "BasketBook", address(book));
        vm.serializeAddress(o, "AeroMarket", MARKET);
        vm.serializeAddress(o, "MarketCalendar", CALENDAR);
        vm.serializeAddress(o, "USDC", USDC);
        vm.serializeAddress(o, "deployer", book.owner());
        vm.serializeAddress(o, "pendingOwner", safe);
        vm.serializeAddress(o, "funder", book.funder());
        vm.serializeAddress(o, "treasury", book.treasury());
        vm.serializeAddress(o, "quoteSigner", book.quoteSigner());
        uint32 n = book.basketCount();
        for (uint32 id = 1; id <= n; ++id) {
            BasketBook.Basket memory b = book.getBasket(id);
            address[] memory stocks = new address[](b.legs.length);
            for (uint256 i; i < stocks.length; ++i) {
                stocks[i] = b.legs[i].stock;
            }
            vm.serializeAddress(o, string.concat("basket", vm.toString(uint256(id)), "_", b.name), stocks);
        }
        string memory out = vm.serializeUint(o, "baskets", n);
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            vm.writeJson(out, "deployed/base-mainnet-basketbook-v2.json");
        }
    }
}
