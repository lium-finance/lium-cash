// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {BasketBook} from "../src/BasketBook.sol";
import {Listings} from "./Listings.sol";

/// @notice Deploys BasketBook version 3 (Lium Own basket plans under the keep rule; new plans open at all hours)
///         on Base mainnet. The live PlanBook and the two earlier BasketBooks (version 1, 0xAA98...61DA, and
///         version 2, 0xA5dF...F235) are not touched.
///         Reuses the live AeroMarket and MarketCalendar. Adds two baskets, Big-Tech Five and Mag 7, and hands the
///         book to the admin Safe. Calm Four and NVDA Barbell are not added: KO, MCD and BRK.B have no Chainlink
///         feed on Base yet (12 Dec 2026). When they do, the Safe adds those baskets with `addBasket`, through an
///         AeroMarket that routes their tokens.
///         Writes three files into deployed/: the addresses, and the two batches the Safe signs (`safeBatches`).
/// @dev Run: MAINNET_DEPLOYER_KEY=... OWNER_SAFE=... QUOTE_SIGNER=... \
///          forge script script/DeployBasketBookMainnet.s.sol --rpc-url base --broadcast --skip test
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
    /// @notice BasketBook version 2. The Safe's first batch takes its USDC allowance away.
    address public constant VERSION_2 = 0xA5dF5bF566685FD06a4b36F46e50cD0adf60F235;
    /// @notice USDC the Safe's second batch lets this book draw: the launch limit version 2 had.
    uint256 public constant LAUNCH_ALLOWANCE = 250e6;

    uint16 internal constant MIN_DOWN_BPS = 2500;
    uint16 internal constant BAND_BPS = 100;
    /// @dev A $1,000 position at 25% down.
    uint128 internal constant MAX_PRINCIPAL = 750e6;
    /// @dev Principal owed on open plans of one basket: two full-size plans, while the contract is new and not
    ///      audited. The Safe raises it with `setBasketLimits`. The funder's USDC allowance is the other limit.
    uint128 internal constant MAX_OPEN = 1_500e6;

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
        _add("Big-Tech Five", _bigTechFive());
        _add("Mag 7", _magSeven());
        book.transferOwnership(safe);
        vm.stopBroadcast();

        _record(safe);
        console2.log("BasketBook (version 3)", address(book));
        console2.log("Next, from the admin Safe, send this call to BasketBook (acceptOwnership):");
        console2.logBytes(abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        console2.log("With it the funder Safe calls USDC.approve(BasketBook version 2, 0), so it funds one book only.");
        console2.log("Then the funder Safe calls USDC.approve(BasketBook, launch limit): a fixed amount, never");
        console2.log("unlimited, and never before ownership is accepted. It covers the principal of new plans and,");
        console2.log("when the treasury is the same Safe, their coupons: about 804 USDC for a 1,000 USDC position.");
        console2.log("Funder:", funder);
        console2.log("Treasury:", treasury);
    }

    /// @notice The two batches for the Transaction Builder of a Safe that is owner, funder and treasury at once.
    ///         `ownership`: BasketBook.acceptOwnership(), and USDC.approve(version 2, 0) so the Safe stops funding
    ///         the old book. No USDC is approved to the new book in it.
    ///         `allowance`: USDC.approve(BasketBook, LAUNCH_ALLOWANCE). Signed only after the live contract was
    ///         checked again with the Safe as its owner.
    function safeBatches(address safe) public view returns (string memory ownership, string memory allowance) {
        string memory accept = string.concat(
            '{"to":"',
            vm.toString(address(book)),
            '","value":"0","data":null,"contractMethod":{"inputs":[],"name":"acceptOwnership","payable":false},',
            '"contractInputsValues":{}}'
        );
        ownership = _batch(
            safe,
            "BasketBook version 3, step 1 of 2: take ownership, remove the allowance of version 2",
            "1. BasketBook.acceptOwnership(). 2. USDC.approve(BasketBook version 2, 0). No USDC is approved to the new contract here.",
            string.concat(accept, ",", _approve(VERSION_2, 0))
        );
        allowance = _batch(
            safe,
            "BasketBook version 3, step 2 of 2: approve 250 USDC",
            "USDC.approve(BasketBook version 3, 250 USDC). Sign only after the live contract was checked again with the Safe as owner.",
            _approve(address(book), LAUNCH_ALLOWANCE)
        );
    }

    function _approve(address spender, uint256 amount) internal pure returns (string memory) {
        return string.concat(
            '{"to":"',
            vm.toString(USDC),
            '","value":"0","data":null,"contractMethod":{"inputs":[{"internalType":"address","name":"spender",',
            '"type":"address"},{"internalType":"uint256","name":"amount","type":"uint256"}],"name":"approve",',
            '"payable":false},"contractInputsValues":{"spender":"',
            vm.toString(spender),
            '","amount":"',
            vm.toString(amount),
            '"}}'
        );
    }

    function _batch(address safe, string memory name, string memory description, string memory calls)
        internal
        view
        returns (string memory)
    {
        return string.concat(
            '{"version":"1.0","chainId":"8453","createdAt":',
            vm.toString(block.timestamp * 1000),
            ',"meta":{"name":"',
            name,
            '","description":"',
            description,
            " Safe ",
            vm.toString(safe),
            '.","createdFromSafeAddress":"',
            vm.toString(safe),
            '"},"transactions":[',
            calls,
            "]}"
        );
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

    function _bigTechFive() internal pure returns (string[] memory s) {
        s = new string[](5);
        (s[0], s[1], s[2], s[3], s[4]) = ("AAPLc", "MSFTc", "GOOGLc", "AMZNc", "METAc");
    }

    /// @dev Big-Tech Five plus NVDA and TSLA.
    function _magSeven() internal pure returns (string[] memory s) {
        s = new string[](7);
        (s[0], s[1], s[2], s[3], s[4], s[5], s[6]) = ("AAPLc", "MSFTc", "GOOGLc", "AMZNc", "METAc", "NVDAc", "TSLAc");
    }

    /// @dev Stocks the live AeroMarket routes, by symbol in Listings, at equal weights. The last stock takes the
    ///      rounding remainder, so the weights add up to 10,000.
    function _add(string memory name, string[] memory symbols) internal {
        uint256 n = symbols.length;
        address[] memory stocks = new address[](n);
        address[] memory feeds = new address[](n);
        address[] memory markets = new address[](n);
        uint16[] memory weights = new uint16[](n);
        for (uint256 i; i < n; ++i) {
            (stocks[i], feeds[i]) = _listed(symbols[i]);
            markets[i] = MARKET;
            weights[i] = uint16(10_000 / n);
        }
        weights[n - 1] += uint16(10_000 % n);
        book.addBasket(name, stocks, feeds, markets, weights, 25 hours, MIN_DOWN_BPS, BAND_BPS, MAX_PRINCIPAL, MAX_OPEN);
    }

    function _listed(string memory symbol) internal pure returns (address token, address feed) {
        Listings.Listing[12] memory ls = Listings.all();
        for (uint256 k; k < 12; ++k) {
            if (keccak256(bytes(ls[k].symbol)) == keccak256(bytes(symbol))) return (ls[k].token, ls[k].feed);
        }
        revert("unknown symbol");
    }

    function _record(address safe) internal {
        string memory o = "basketbook-v3";
        vm.serializeUint(o, "version", 3);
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
        if (!vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) return;
        vm.writeJson(out, "deployed/base-mainnet-basketbook-v3.json");
        if (safe != book.funder() || safe != book.treasury()) {
            console2.log("Owner, funder and treasury are not one Safe: no batch files written. Make the calls below.");
            return;
        }
        (string memory ownership, string memory allowance) = safeBatches(safe);
        vm.writeJson(ownership, "deployed/base-mainnet-basketbook-v3-safe-1-ownership.json");
        vm.writeJson(allowance, "deployed/base-mainnet-basketbook-v3-safe-2-allowance.json");
    }
}
