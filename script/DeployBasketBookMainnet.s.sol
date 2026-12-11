// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {BasketBook} from "../src/BasketBook.sol";
import {AeroMarket} from "../src/AeroMarket.sol";
import {Listings} from "./Listings.sol";

/// @notice Deploys BasketBook (pooled basket plans) on Base mainnet, beside the live PlanBook, which is not touched.
///         Also deploys a second AeroMarket for the four stocks the first one does not route (AMD, ORCL, PLTR, NFLX).
///         Reuses the live MarketCalendar. Adds four equal-weight baskets and hands the book to the admin Safe.
/// @dev Run: MAINNET_DEPLOYER_KEY=... OWNER_SAFE=... FUNDER_SAFE=... QUOTE_SIGNER=... \
///          forge script script/DeployBasketBookMainnet.s.sol --rpc-url base --broadcast
///      Rehearse first: FORK_TESTS=true forge test --match-path test/fork/DeployBasketBookMainnet.fork.t.sol -vv
contract DeployBasketBookMainnet is Script {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant SEQUENCER_UPTIME = 0xBCF85224fc0756B9Fa45aA7892530B47e10b6433;
    address internal constant ORACLE_REGISTRY = 0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD;
    /// @dev The live MarketCalendar, owned by the admin Safe.
    address internal constant CALENDAR = 0x366A857dB2537f51ecCb5bbc397964550C7EBFea;
    /// @dev The live AeroMarket: routes the twelve stocks in Listings.
    AeroMarket internal constant MARKET = AeroMarket(0x2021ccFA97d34149dC2BC07C6F50408f6c267805);

    // The four stocks MARKET does not route. Tokens from Coinbase's token list, feeds from Chainlink's Base
    // directory; each feed's description() was read back on 10 Dec 2026 ("Coinbase <TICKER> / USD").
    address internal constant AMD = 0xB2000000000000000000000d8Ce462E99ee7A47B;
    address internal constant AMD_FEED = 0xCF5fc199F6Fd382c06268Eb68205C134E533baF1;
    address internal constant ORCL = 0xb200000000000000000000347AFbA223D7B6b63C;
    address internal constant ORCL_FEED = 0xA38eE6B67F266FdAcAcf7555226C792c75104687;
    address internal constant PLTR = 0xb2000000000000000000007d16372840dF4dAbbe;
    address internal constant PLTR_FEED = 0xe4A7ae370fbaed5B05F9bA1af56D2B5E10c8A0a5;
    address internal constant NFLX = 0xb20000000000000000000058B8c947e44011dFE6;
    address internal constant NFLX_FEED = 0x47B87f45bD4b579c39384BfDEc9B22aF43946E23;

    uint16 internal constant MIN_DOWN_BPS = 2500;
    uint16 internal constant BAND_BPS = 100;
    /// @dev A $1,000 position at 25% down, as on PlanBook.
    uint128 internal constant MAX_PRINCIPAL = 750e6;
    /// @dev Per basket. The funder's USDC allowance is the limit across all four.
    uint128 internal constant MAX_OPEN = 10_000e6;

    BasketBook public book;
    AeroMarket public market2;

    function run() external {
        require(block.chainid == 8453, "Base mainnet only");
        uint256 key = vm.envUint("MAINNET_DEPLOYER_KEY");
        address safe = vm.envAddress("OWNER_SAFE");
        address funder = vm.envOr("FUNDER_SAFE", safe);
        address signer = vm.envAddress("QUOTE_SIGNER");
        require(safe.code.length > 0 && funder.code.length > 0, "owner and funder must be deployed Safes");

        address[] memory extra = new address[](4);
        (extra[0], extra[1], extra[2], extra[3]) = (AMD, ORCL, PLTR, NFLX);
        int24[] memory spacings = new int24[](4);
        (spacings[0], spacings[1], spacings[2], spacings[3]) = (int24(10), int24(10), int24(10), int24(10));

        vm.startBroadcast(key);
        market2 = new AeroMarket(USDC, address(MARKET.router()), ORACLE_REGISTRY, extra, spacings);
        book = new BasketBook(USDC, SEQUENCER_UPTIME, CALENDAR, ORACLE_REGISTRY, vm.addr(key), signer, funder, _terms());
        _add("Big Tech 5", _list("AAPLc", "MSFTc", "AMZNc", "GOOGLc", "METAc"));
        _add("Mag 7", _list7());
        _add("AI Stack 6", _aiStack());
        _add("Streaming and Shopping", _streaming());
        book.transferOwnership(safe);
        vm.stopBroadcast();

        _record(safe);
        console2.log("BasketBook", address(book));
        console2.log("AeroMarket (AMD, ORCL, PLTR, NFLX)", address(market2));
        console2.log("Next, from the admin Safe, send this call to BasketBook (acceptOwnership):");
        console2.logBytes(abi.encodeCall(Ownable2Step.acceptOwnership, ()));
        console2.log("Then the funder Safe calls USDC.approve(BasketBook, launch limit): a fixed amount, never");
        console2.log("unlimited, and never before ownership is accepted. One Safe for both: one batch.");
        console2.log("Funder:", funder);
    }

    /// @dev 1 to 6 periods of exactly 30 days, grace 3 to 7 days, 0.4% to 2% a period (about 4.9% to 24.3% a
    ///      year; PlanBook's floor is 0.5%, baskets price lower), opening fee up to 2%.
    function _terms() internal pure returns (BasketBook.Terms memory) {
        return BasketBook.Terms({
            minPeriods: 1,
            maxPeriods: 6,
            minPeriod: 30 days,
            maxPeriod: 30 days,
            minGrace: 3 days,
            maxGrace: 7 days,
            minRatePpb: 4_000_000,
            maxRatePpb: 20_000_000,
            maxFeeBps: 200
        });
    }

    struct Legs {
        address[] stocks;
        address[] feeds;
        address[] markets;
    }

    /// @dev Equal weights; the last stock takes the rounding remainder so the weights add up to 10,000.
    function _add(string memory name, Legs memory l) internal {
        uint256 n = l.stocks.length;
        uint16[] memory w = new uint16[](n);
        uint16 each = uint16(10_000 / n);
        for (uint256 i; i < n; ++i) {
            w[i] = each;
        }
        w[n - 1] = uint16(10_000 - each * (n - 1));
        book.addBasket(name, l.stocks, l.feeds, l.markets, w, 25 hours, MIN_DOWN_BPS, BAND_BPS, MAX_PRINCIPAL, MAX_OPEN);
    }

    function _new(uint256 n) internal pure returns (Legs memory l) {
        l.stocks = new address[](n);
        l.feeds = new address[](n);
        l.markets = new address[](n);
    }

    /// @dev A stock the live AeroMarket routes, looked up by symbol in Listings.
    function _listed(Legs memory l, uint256 i, string memory symbol) internal pure {
        Listings.Listing[12] memory ls = Listings.all();
        for (uint256 k; k < 12; ++k) {
            if (keccak256(bytes(ls[k].symbol)) == keccak256(bytes(symbol))) {
                (l.stocks[i], l.feeds[i], l.markets[i]) = (ls[k].token, ls[k].feed, address(MARKET));
                return;
            }
        }
        revert("unknown symbol");
    }

    function _extra(Legs memory l, uint256 i, address stock, address feed) internal view {
        (l.stocks[i], l.feeds[i], l.markets[i]) = (stock, feed, address(market2));
    }

    function _list(string memory a, string memory b, string memory c, string memory d, string memory e)
        internal
        pure
        returns (Legs memory l)
    {
        l = _new(5);
        _listed(l, 0, a);
        _listed(l, 1, b);
        _listed(l, 2, c);
        _listed(l, 3, d);
        _listed(l, 4, e);
    }

    function _list7() internal pure returns (Legs memory l) {
        l = _new(7);
        string[7] memory s = ["AAPLc", "MSFTc", "AMZNc", "GOOGLc", "METAc", "NVDAc", "TSLAc"];
        for (uint256 i; i < 7; ++i) {
            _listed(l, i, s[i]);
        }
    }

    function _aiStack() internal view returns (Legs memory l) {
        l = _new(6);
        _listed(l, 0, "NVDAc");
        _extra(l, 1, AMD, AMD_FEED);
        _listed(l, 2, "MSFTc");
        _listed(l, 3, "GOOGLc");
        _extra(l, 4, ORCL, ORCL_FEED);
        _extra(l, 5, PLTR, PLTR_FEED);
    }

    function _streaming() internal view returns (Legs memory l) {
        l = _new(4);
        _extra(l, 0, NFLX, NFLX_FEED);
        _listed(l, 1, "AMZNc");
        _listed(l, 2, "METAc");
        _listed(l, 3, "AAPLc");
    }

    function _record(address safe) internal {
        string memory o = "basketbook";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeUint(o, "deployBlock", block.number);
        vm.serializeAddress(o, "BasketBook", address(book));
        vm.serializeAddress(o, "AeroMarket2", address(market2));
        vm.serializeAddress(o, "AeroMarket", address(MARKET));
        vm.serializeAddress(o, "MarketCalendar", CALENDAR);
        vm.serializeAddress(o, "USDC", USDC);
        vm.serializeAddress(o, "deployer", book.owner());
        vm.serializeAddress(o, "pendingOwner", safe);
        vm.serializeAddress(o, "funder", book.funder());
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
            vm.writeJson(out, "deployed/base-mainnet-basketbook.json");
        }
    }
}
