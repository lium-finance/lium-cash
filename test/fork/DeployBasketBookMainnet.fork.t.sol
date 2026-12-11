// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployBasketBookMainnet} from "../../script/DeployBasketBookMainnet.s.sol";
import {BasketBook} from "../../src/BasketBook.sol";
import {AeroMarket} from "../../src/AeroMarket.sol";

/// @dev Rehearsal of script/DeployBasketBookMainnet.s.sol: runs the script itself on a Base mainnet fork, plays the
///      Safe's part, then opens a real $1,000 plan on every basket through the Aerodrome pools.
///      Run with: FORK_TESTS=true forge test --match-path test/fork/DeployBasketBookMainnet.fork.t.sol -vv
///      REHEARSAL_BLOCK=0 forks the latest block instead of the pinned one: do that on deploy day.
contract DeployBasketBookMainnetForkTest is Test {
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    /// @dev Thursday 10 Dec 2026, about 19:40 UTC.
    uint256 internal constant PINNED_BLOCK = 68696613;
    uint256 internal constant DEPLOYER_KEY = 0xD3910;
    uint256 internal constant SIGNER_KEY = 0xA11CE;

    BasketBook internal book;
    address internal safe = makeAddr("admin safe");
    address internal funder = makeAddr("treasury safe");
    address internal buyer = makeAddr("buyer");
    bool internal offline;
    uint256 internal nonce;

    function setUp() public {
        if (!vm.envOr("FORK_TESTS", false)) {
            offline = true;
            return;
        }
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        uint256 blockNumber = vm.envOr("REHEARSAL_BLOCK", PINNED_BLOCK);
        if (blockNumber == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blockNumber);

        vm.etch(safe, hex"00"); // stand in for the Safes: the script only needs code at the addresses
        vm.etch(funder, hex"00");
        vm.setEnv("MAINNET_DEPLOYER_KEY", vm.toString(DEPLOYER_KEY));
        vm.setEnv("OWNER_SAFE", vm.toString(safe));
        vm.setEnv("FUNDER_SAFE", vm.toString(funder));
        vm.setEnv("QUOTE_SIGNER", vm.toString(vm.addr(SIGNER_KEY)));
        DeployBasketBookMainnet script = new DeployBasketBookMainnet();
        script.run();
        book = script.book();

        vm.prank(safe);
        book.acceptOwnership();
        deal(USDC, funder, 10_000e6);
        deal(USDC, buyer, 10_000e6);
        vm.prank(funder);
        IERC20(USDC).approve(address(book), 10_000e6);
        vm.prank(buyer);
        IERC20(USDC).approve(address(book), type(uint256).max);
    }

    modifier forked() {
        vm.skip(offline);
        _;
    }

    function test_handoverAndBaskets() public forked {
        assertEq(book.owner(), safe);
        assertEq(book.funder(), funder);
        assertEq(book.basketCount(), 4);
        uint8[4] memory sizes = [5, 7, 6, 4];
        for (uint32 id = 1; id <= 4; ++id) {
            BasketBook.Basket memory b = book.getBasket(id);
            assertTrue(b.enabled);
            assertEq(b.legs.length, sizes[id - 1]);
            assertEq(b.minDownBps, 2500);
            uint256 total;
            for (uint256 i; i < b.legs.length; ++i) {
                total += b.legs[i].weightBps;
                // every feed is the Coinbase feed for the token's own ticker
                string memory symbol = IERC20Symbol(b.legs[i].stock).symbol();
                bytes memory ticker = bytes(symbol);
                assembly {
                    mstore(ticker, sub(mload(ticker), 1)) // drop the trailing "c"
                }
                // older feeds are described "Coinbase AAPL", newer ones "Coinbase AMD / USD"
                string memory d = IFeedDescription(address(b.legs[i].feed)).description();
                string memory plain = string.concat("Coinbase ", string(ticker));
                bool ok = keccak256(bytes(d)) == keccak256(bytes(plain))
                    || keccak256(bytes(d)) == keccak256(bytes(string.concat(plain, " / USD")));
                assertTrue(ok, d);
            }
            assertEq(total, 10_000);
        }
    }

    /// @dev Run after the real deploy and before the funder Safe approves any USDC, against the latest block:
    ///      LIVE_BASKET_BOOK=0x... LIVE_OWNER_SAFE=0x... LIVE_FUNDER_SAFE=0x... LIVE_QUOTE_SIGNER=0x... REHEARSAL_BLOCK=0 FORK_TESTS=true
    ///      forge test --match-test test_liveDeploymentMatchesTheScript -vv
    ///      Checks that nothing was changed between the deploy and the handover: owner, signer, funder, terms, and
    ///      every basket's stocks, feeds, weights and limits equal a fresh run of the script.
    function test_liveDeploymentMatchesTheScript() public forked {
        address liveAddr = vm.envOr("LIVE_BASKET_BOOK", address(0));
        if (liveAddr == address(0)) return;
        BasketBook live = BasketBook(liveAddr);
        address ownerSafe = vm.envAddress("LIVE_OWNER_SAFE");
        assertTrue(live.owner() == ownerSafe || live.pendingOwner() == ownerSafe, "owner");
        assertEq(live.funder(), vm.envAddress("LIVE_FUNDER_SAFE"), "funder");
        assertEq(live.quoteSigner(), vm.envAddress("LIVE_QUOTE_SIGNER"), "signer");
        assertFalse(live.paused());
        assertEq(address(live.usdc()), USDC);
        assertEq(address(live.calendar()), address(book.calendar()));
        assertEq(address(live.sequencerFeed()), address(book.sequencerFeed()));
        assertEq(address(live.oracleRegistry()), address(book.oracleRegistry()));
        assertEq(keccak256(abi.encode(live.terms())), keccak256(abi.encode(book.terms())), "terms");
        assertEq(live.basketCount(), book.basketCount(), "basket count");
        assertEq(live.planCount(), 0);
        address router = address(AeroMarket(address(book.getBasket(1).legs[0].market)).router());
        for (uint32 id = 1; id <= book.basketCount(); ++id) {
            BasketBook.Basket memory want = book.getBasket(id);
            BasketBook.Basket memory got = live.getBasket(id);
            assertEq(got.name, want.name);
            assertEq(got.enabled, want.enabled);
            assertEq(got.minDownBps, want.minDownBps);
            assertEq(got.bandBps, want.bandBps);
            assertEq(got.maxFeedAge, want.maxFeedAge);
            assertEq(got.maxPrincipal, want.maxPrincipal);
            assertEq(got.maxOpen, want.maxOpen);
            assertEq(got.legs.length, want.legs.length);
            for (uint256 i; i < want.legs.length; ++i) {
                assertEq(got.legs[i].stock, want.legs[i].stock);
                assertEq(address(got.legs[i].feed), address(want.legs[i].feed));
                assertEq(got.legs[i].weightBps, want.legs[i].weightBps);
                // the market is the live AeroMarket or the second one: same code, same router, a route for the stock
                AeroMarket m = AeroMarket(address(got.legs[i].market));
                assertEq(address(m).codehash, address(want.legs[i].market).codehash, "market code");
                assertEq(address(m.router()), router);
                assertTrue(m.routeOf(got.legs[i].stock).pool != address(0));
            }
        }
    }

    /// @dev A $1,000 position (the launch maximum) on each basket: every stock fills within 1% of its oracle price.
    function test_openEveryBasket() public forked {
        if (book.marketClosed(block.timestamp)) {
            console2.log("market closed at this block: nothing to rehearse");
            return;
        }
        for (uint32 id = 1; id <= 4; ++id) {
            uint256 planId = _open(id, 750e6);
            BasketBook.Plan memory p = book.getPlan(planId);
            BasketBook.Basket memory b = book.getBasket(id);
            uint256 value = book.valueNow(planId);
            console2.log(b.name, "value of a 1,000 USDC position:", value);
            assertGe(value, 990e6);
            assertLe(value, 1010e6);
            for (uint256 i; i < p.units.length; ++i) {
                assertGt(p.units[i], 0);
                assertEq(IERC20(b.legs[i].stock).balanceOf(address(book)) >= p.units[i], true);
            }
        }
        assertEq(IERC20(USDC).balanceOf(address(book)), 0);
        assertEq(IERC20(USDC).allowance(funder, address(book)), 10_000e6 - 4 * 750e6);
    }

    /// @dev Pay off one plan and walk away from another: the stock leaves the book to the right accounts.
    function test_payoffAndWalkAway() public forked {
        if (book.marketClosed(block.timestamp)) return;
        uint256 a = _open(2, 750e6);
        uint256 b = _open(3, 750e6);
        BasketBook.Basket memory mag7 = book.getBasket(2);
        uint128[] memory units = book.getPlan(a).units;

        vm.prank(buyer);
        book.payoff(a);
        for (uint256 i; i < units.length; ++i) {
            book.claimFor(buyer, mag7.legs[i].stock);
            assertEq(IERC20(mag7.legs[i].stock).balanceOf(buyer), units[i]);
        }
        book.claimFor(funder, USDC);
        assertGt(IERC20(USDC).balanceOf(funder), 10_000e6 - 1500e6 + 750e6);

        BasketBook.Basket memory ai = book.getBasket(3);
        uint256 owed = book.owedNow(b);
        vm.prank(buyer);
        book.settle(b);
        uint256 funderValue;
        for (uint256 i; i < ai.legs.length; ++i) {
            uint256 f = book.claimable(funder, ai.legs[i].stock);
            assertGt(f, 0);
            assertGt(book.claimable(buyer, ai.legs[i].stock), 0);
            (, int256 answer,,,) = ai.legs[i].feed.latestRoundData();
            funderValue += f * uint256(answer) / 1e10;
            book.claimFor(funder, ai.legs[i].stock);
        }
        assertApproxEqAbs(funderValue, owed, 100);
    }

    /// @dev AeroMarket refuses a pool whose price already moved in the same second (PoolBusy), so each open here
    ///      gets its own second. On mainnet a buyer who hits this retries.
    function _open(uint32 basket, uint128 principal) internal returns (uint256) {
        vm.warp(vm.getBlockTimestamp() + 1);
        BasketBook.Quote memory q = BasketBook.Quote({
            buyer: buyer,
            basket: basket,
            principal: principal,
            downBps: 2500,
            ratePpb: 5_506_849, // 6.7% a year
            feeBps: 0,
            periods: 6,
            period: 30 days,
            grace: 5 days,
            expiry: uint64(vm.getBlockTimestamp() + 120),
            nonce: nonce++
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, book.hashQuote(q));
        vm.prank(buyer);
        return book.openPlan(q, abi.encodePacked(r, s, v), type(uint256).max);
    }
}

interface IERC20Symbol {
    function symbol() external view returns (string memory);
}

interface IFeedDescription {
    function description() external view returns (string memory);
}
