// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {BitMaps} from "@openzeppelin/contracts/utils/structs/BitMaps.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {IStockMarket} from "./interfaces/IStockMarket.sol";
import {IMarketCalendar} from "./interfaces/IMarketCalendar.sol";
import {IOracleRegistry} from "./interfaces/IAero.sol";

/// @title BasketBook
/// @notice LIUM Own: buy now, pay later for a basket of stock tokens, under the keep rule. Version 3.
///
///         A buyer opens a plan with a quote signed by `quoteSigner`: a basket, the amount the funder puts in
///         (principal), the down payment, a fee, the dates of the instalments and a coupon for each of them.
///         The funder's principal plus the buyer's whole down payment buys every stock of the basket at once, at
///         the day's price. The fee is paid on top, to LIUM's treasury.
///
///         - The price is locked on the day the plan opens. Each dollar paid makes the same share of every stock
///           the buyer's: the down payment at once, and each instalment when it is paid. There is no interest.
///         - Keep rule: the buyer may stop at any time, and anyone may stop a plan whose instalment is still unpaid
///           after its grace period. The buyer keeps every unit already paid for and owes nothing more. The unpaid
///           units go to the funder. No price is read, so nothing is ever sold or valued when a plan stops.
///         - Coupons: the buyer does not pay for the right to stop. The treasury does: it puts the plan's coupons
///           in when the plan opens. Each coupon pays the funder for holding the unpaid units until the next
///           instalment date. It is paid when that instalment is paid, or when the plan stops or is paid off in
///           that period. Coupons of periods that never start go back to the treasury.
/// @dev All amounts owed to people are credited to `claimable` and pulled with `claim` (or pushed to the account
///      itself with `claimFor`), so a blocked or paused token transfer cannot stop a plan from being paid or stopped.
///      A basket's stocks, weights, feeds, markets, price band, feed age and minimum down payment are fixed when
///      it is added. The owner can only switch it off for new plans and change its size limits. Each plan stores
///      its funder and its treasury.
///      Version 1 (commit cdc756f) split the locked units at the oracle price and charged interest; it is replaced.
///      Version 2 (commit 746eb70) refused new plans while the market was closed; this version does not.
///      Quotes are signed under this contract's own EIP-712 domain. Its version stays "2": a quote has the fields
///      it had in version 2, and the domain holds this contract's address, so a quote signed for another
///      BasketBook is refused here.
///      Prices are read only when a plan opens, and never while Coinbase's oracle registry reports any stock of
///      the basket paused for a corporate action. While the market is closed (`marketClosed`) the feeds publish
///      nothing. A plan still opens then, against the last price each feed published, under the same price band:
///      the purchase is refused when a stock costs more than the band above that price, or when that price is
///      older than `CLOSED_FEED_AGE`.
contract BasketBook is Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using BitMaps for BitMaps.BitMap;

    // ------------------------------------------------------------------ constants

    uint256 internal constant BPS = 10_000;
    uint256 internal constant MAX_PERIODS = 24;
    /// @dev Outer ceilings of the fee and of a plan's coupons in total, as shares of the position.
    uint256 internal constant MAX_FEE_BPS = 2_000;
    uint256 internal constant MAX_COUPON_BPS = 3_000;
    uint256 internal constant MAX_BAND_BPS = 300;
    uint256 public constant MAX_DOWN_BPS = 9_000;
    /// @dev Longest time between two instalment dates.
    uint256 internal constant MAX_GAP = 366 days;
    uint256 internal constant SEQUENCER_GRACE = 1 hours;
    uint256 internal constant MONDAY_REOPEN = 1 hours;
    uint256 internal constant MAX_FEED_AGE = 25 hours;
    /// @notice Oldest feed price a purchase accepts while `marketClosed` is true. The longest regular closure,
    ///         a Friday holiday and the weekend, leaves a price about 90 hours old.
    uint256 public constant CLOSED_FEED_AGE = 5 days;
    /// @notice Most stocks in one basket.
    uint256 internal constant MAX_LEGS = 16;

    /// @dev EIP-712 domain: name "BasketBook", version "2", this chain and this contract.
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    /// @notice EIP-712 type of a signed quote.
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address buyer,uint32 basket,uint128 principal,uint16 downBps,uint128 fee,uint32[] due,uint128[] coupons,uint32 grace,uint64 expiry,uint256 nonce)"
    );

    // ------------------------------------------------------------------ types

    enum Status {
        None,
        Active,
        Repaid,
        Stopped
    }

    /// @notice One stock of a basket.
    struct Leg {
        address stock;
        /// @dev Share of every position bought in this stock, in basis points. A basket's weights add up to 10,000.
        uint16 weightBps;
        uint8 stockDecimals;
        uint8 feedDecimals;
        IAggregatorV3 feed;
        IStockMarket market;
    }

    struct Basket {
        bool enabled;
        uint16 minDownBps;
        uint16 bandBps;
        uint32 maxFeedAge;
        /// @dev Largest principal in one plan.
        uint128 maxPrincipal;
        /// @dev Largest principal owed on open plans of this basket.
        uint128 maxOpen;
        string name;
        Leg[] legs;
    }

    /// @notice What the owner lets a quote ask for. Checked at open, on top of the outer ceilings.
    struct Terms {
        /// @dev Fewest and most instalments.
        uint16 minPeriods;
        uint16 maxPeriods;
        /// @dev Shortest and longest time from one instalment date to the next (and from the start to the first).
        uint32 minGap;
        uint32 maxGap;
        uint32 minGrace;
        uint32 maxGrace;
        /// @dev Largest fee, and largest sum of a plan's coupons, as shares of the position in basis points.
        uint16 maxFeeBps;
        uint16 maxCouponBps;
    }

    /// @notice A plan offer for one buyer, signed by `quoteSigner` (EIP-712, bound to this contract and chain).
    struct Quote {
        address buyer;
        uint32 basket;
        /// @dev USDC the funder puts in. The position is the principal plus the down payment.
        uint128 principal;
        /// @dev Down payment as a share of the position.
        uint16 downBps;
        /// @dev USDC the buyer pays the treasury on top of the down payment.
        uint128 fee;
        /// @dev When each instalment is due, in seconds after the plan opens. Increasing.
        uint32[] due;
        /// @dev USDC the treasury pays the funder for each period; one per instalment.
        uint128[] coupons;
        uint32 grace;
        uint64 expiry;
        uint256 nonce;
    }

    struct Plan {
        address owner;
        Status status;
        /// @dev Number of instalments, and how many payments have been made.
        uint16 periods;
        uint16 paid;
        uint32 grace;
        uint32 basket;
        address funder;
        uint64 start;
        address treasury;
        /// @dev USDC not yet paid. After a stop it stays at the amount that was unpaid.
        uint128 balance;
        uint128 instalment;
        uint128 principal;
        uint128 down;
        uint128 fee;
        uint32[] due;
        uint128[] coupons;
        /// @dev Units of each stock bought when the plan opened, in the order of the basket's legs.
        uint128[] units;
    }

    // ------------------------------------------------------------------ errors

    error ZeroAddress();
    error BasketNotEnabled(uint32 basket);
    error BadConfig();
    error BadTerms();
    error NotBuyer();
    error QuoteExpired();
    error NonceUsed();
    error BadSignature();
    error PayTooHigh();
    error CapExceeded(uint32 basket, uint256 open, uint256 maxOpen);
    error CorporateActionPause(address stock);
    error NotActive(uint256 planId);
    error NotInDefault(uint256 planId, uint256 defaultAt);
    error BadPrice();
    error StalePrice(uint256 updatedAt);
    error SequencerDown();
    error UnspentUsdc();
    error ShortUnits();
    error NothingToClaim();
    error RenounceDisabled();

    // ------------------------------------------------------------------ events

    event BasketAdded(uint32 indexed basket, string name);
    event BasketLimitsSet(uint32 indexed basket, bool enabled, uint128 maxPrincipal, uint128 maxOpen);
    event TermsSet(Terms terms);
    event QuoteSignerSet(address indexed signer);
    event FunderSet(address indexed funder);
    event TreasurySet(address indexed treasury);
    event SequencerFeedSet(address indexed feed);
    event OracleRegistrySet(address indexed registry);
    event PlanOpened(uint256 indexed planId, address indexed owner, uint32 indexed basket, uint256 nonce, Plan plan);
    /// @param number Payments made on the plan, this one included.
    /// @param coupon USDC paid to the funder from the treasury's coupons with this payment.
    event Paid(
        uint256 indexed planId, address indexed payer, uint256 number, uint256 amount, uint256 coupon, uint256 balance
    );
    event Repaid(uint256 indexed planId);
    /// @param unpaid USDC the buyer did not pay.
    /// @param coupon USDC paid to the funder for the period the plan stopped in.
    /// @param couponsReturned USDC of later coupons returned to the treasury.
    /// @param unitsToFunder The unpaid units of each stock, now the funder's.
    event Stopped(
        uint256 indexed planId,
        address indexed caller,
        bool byOwner,
        uint256 unpaid,
        uint256 coupon,
        uint256 couponsReturned,
        uint256[] unitsToFunder
    );
    event Claimed(address indexed account, address indexed token, address to, uint256 amount);

    // ------------------------------------------------------------------ state

    /// @notice USDC (or the test dollar on a testnet).
    IERC20 public immutable usdc;
    uint8 public immutable usdcDecimals;
    /// @notice One cent of `usdc` in token units; instalments are whole cents.
    uint256 public immutable cent;
    /// @notice Chainlink L2 sequencer uptime feed; zero skips the check. The owner can only switch it off.
    IAggregatorV3 public sequencerFeed;
    /// @notice Listed exchange holidays and early closes, treated like the weekend; zero skips the check.
    IMarketCalendar public immutable calendar;
    /// @notice Coinbase oracle registry (corporate-action pause flag); zero skips the check. The owner can only
    ///         switch it off.
    IOracleRegistry public oracleRegistry;

    /// @notice Signs quotes. Rotated by the owner.
    address public quoteSigner;
    /// @notice Puts up the principal of every new plan (pulled with `transferFrom`). Receives its instalments, its
    ///         coupons and, if the buyer stops, the unpaid units.
    address public funder;
    /// @notice Receives the fee of every new plan and puts up its coupons (pulled with `transferFrom`).
    address public treasury;

    Terms internal _terms;
    mapping(uint32 basket => Basket) internal _baskets;
    mapping(uint256 planId => Plan) internal _plans;
    mapping(address owner => uint256[]) internal _planIds;
    mapping(address buyer => BitMaps.BitMap) internal _usedNonces;
    /// @notice Amounts each account can pull, per token.
    mapping(address account => mapping(address token => uint256)) public claimable;
    /// @notice Principal still owed on active plans, per basket.
    mapping(uint32 basket => uint256) public openPrincipal;

    /// @notice Number of baskets added; ids start at 1.
    uint32 public basketCount;
    /// @notice Number of plans opened; ids start at 1.
    uint256 public planCount;

    constructor(
        address usdc_,
        address sequencerFeed_,
        address calendar_,
        address oracleRegistry_,
        address owner_,
        address quoteSigner_,
        address funder_,
        address treasury_,
        Terms memory terms_
    ) Ownable(owner_) {
        if (usdc_ == address(0)) revert ZeroAddress();
        usdc = IERC20(usdc_);
        usdcDecimals = IERC20Metadata(usdc_).decimals();
        if (usdcDecimals > 18) revert BadConfig();
        cent = usdcDecimals > 2 ? 10 ** (uint256(usdcDecimals) - 2) : 1;
        _setSequencerFeed(sequencerFeed_);
        if (calendar_ != address(0)) {
            // The address is immutable: refuse anything that cannot answer, or every open would revert forever.
            if (calendar_.code.length == 0) revert BadConfig();
            IMarketCalendar(calendar_).isClosed(block.timestamp);
        }
        calendar = IMarketCalendar(calendar_);
        _setOracleRegistry(oracleRegistry_);
        _setQuoteSigner(quoteSigner_);
        _setFunder(funder_);
        _setTreasury(treasury_);
        _setTerms(terms_);
    }

    // ------------------------------------------------------------------ admin

    /// @notice Add a basket. Its stocks, weights, feeds, markets, feed age, minimum down payment and price band can
    ///         never be changed afterwards.
    /// @param weightsBps Share of each stock in basis points; must add up to 10,000.
    function addBasket(
        string memory name,
        address[] memory stocks,
        address[] memory feeds,
        address[] memory markets,
        uint16[] memory weightsBps,
        uint32 maxFeedAge,
        uint16 minDownBps,
        uint16 bandBps,
        uint128 maxPrincipal,
        uint128 maxOpen
    ) external onlyOwner returns (uint32 id) {
        uint256 n = stocks.length;
        if (
            n == 0 || n > MAX_LEGS || feeds.length != n || markets.length != n || weightsBps.length != n
                || minDownBps == 0 || minDownBps > MAX_DOWN_BPS || bandBps > MAX_BAND_BPS || maxFeedAge == 0
                || maxFeedAge > MAX_FEED_AGE
        ) revert BadConfig();
        id = ++basketCount;
        Basket storage b = _baskets[id];
        b.enabled = true;
        b.minDownBps = minDownBps;
        b.bandBps = bandBps;
        b.maxFeedAge = maxFeedAge;
        b.maxPrincipal = maxPrincipal;
        b.maxOpen = maxOpen;
        b.name = name;
        _addLegs(b, stocks, feeds, markets, weightsBps);
        emit BasketAdded(id, name);
    }

    function _addLegs(
        Basket storage b,
        address[] memory stocks,
        address[] memory feeds,
        address[] memory markets,
        uint16[] memory weightsBps
    ) internal {
        uint256 total;
        for (uint256 i; i < stocks.length; ++i) {
            address stock = stocks[i];
            if (stock == address(0) || feeds[i] == address(0) || markets[i] == address(0)) revert ZeroAddress();
            if (weightsBps[i] == 0) revert BadConfig();
            for (uint256 j; j < i; ++j) {
                if (stocks[j] == stock) revert BadConfig();
            }
            uint8 sd = IERC20Metadata(stock).decimals();
            uint8 fd = IAggregatorV3(feeds[i]).decimals();
            if (sd > 18 || fd > 18) revert BadConfig();
            total += weightsBps[i];
            b.legs
                .push(
                    Leg({
                        stock: stock,
                        weightBps: weightsBps[i],
                        stockDecimals: sd,
                        feedDecimals: fd,
                        feed: IAggregatorV3(feeds[i]),
                        market: IStockMarket(markets[i])
                    })
                );
        }
        if (total != BPS) revert BadConfig();
    }

    /// @notice Switch a basket on or off for new plans and set its size limits. Open plans are not affected.
    function setBasketLimits(uint32 id, bool enabled, uint128 maxPrincipal, uint128 maxOpen) external onlyOwner {
        Basket storage b = _baskets[id];
        if (b.legs.length == 0) revert BadConfig();
        b.enabled = enabled;
        b.maxPrincipal = maxPrincipal;
        b.maxOpen = maxOpen;
        emit BasketLimitsSet(id, enabled, maxPrincipal, maxOpen);
    }

    /// @notice Set the term envelope new quotes must fall within.
    function setTerms(Terms calldata terms_) external onlyOwner {
        _setTerms(terms_);
    }

    /// @notice Rotate the quote signer. Quotes signed by the old key stop working at once.
    function setQuoteSigner(address signer) external onlyOwner {
        _setQuoteSigner(signer);
    }

    /// @notice Change who funds new plans. Open plans keep paying the funder they were opened with.
    function setFunder(address funder_) external onlyOwner {
        _setFunder(funder_);
    }

    /// @notice Change who takes the fee and pays the coupons of new plans. Open plans keep their treasury.
    function setTreasury(address treasury_) external onlyOwner {
        _setTreasury(treasury_);
    }

    /// @notice Stop checking the sequencer uptime feed. One way.
    function disableSequencerCheck() external onlyOwner {
        _setSequencerFeed(address(0));
    }

    /// @notice Stop checking the oracle registry (the corporate-action pause). One way.
    function disableRegistryCheck() external onlyOwner {
        _setOracleRegistry(address(0));
    }

    /// @notice Stop new plans. Paying, stopping and claiming keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Disabled: a book without an admin could never be paused or have a basket switched off.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function _setTerms(Terms memory t) internal {
        if (
            t.minPeriods == 0 || t.minPeriods > t.maxPeriods || t.maxPeriods > MAX_PERIODS || t.minGap == 0
                || t.minGap > t.maxGap || t.maxGap > MAX_GAP || t.minGrace > t.maxGrace || t.maxGrace > t.maxGap
                || t.maxFeeBps > MAX_FEE_BPS || t.maxCouponBps > MAX_COUPON_BPS
        ) revert BadConfig();
        _terms = t;
        emit TermsSet(t);
    }

    function _setQuoteSigner(address signer) internal {
        if (signer == address(0)) revert ZeroAddress();
        quoteSigner = signer;
        emit QuoteSignerSet(signer);
    }

    function _setFunder(address funder_) internal {
        if (funder_ == address(0)) revert ZeroAddress();
        funder = funder_;
        emit FunderSet(funder_);
    }

    function _setTreasury(address treasury_) internal {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    function _setSequencerFeed(address feed) internal {
        sequencerFeed = IAggregatorV3(feed);
        emit SequencerFeedSet(feed);
    }

    function _setOracleRegistry(address registry) internal {
        if (registry != address(0) && registry.code.length == 0) revert BadConfig();
        oracleRegistry = IOracleRegistry(registry);
        emit OracleRegistrySet(registry);
    }

    // ------------------------------------------------------------------ buyer side

    /// @notice Open a plan from a signed quote: pay the down payment plus the fee, and the whole basket is bought
    ///         with the funder's principal and your down payment. The share your down payment paid for is yours
    ///         at once. Each stock must fill within the basket's price band of its oracle price, or the whole call
    ///         reverts.
    /// @param q The quote; `q.buyer` must be the caller.
    /// @param sig `quoteSigner`'s EIP-712 signature over `q`.
    /// @param maxPay Most USDC you agree to pay today: the down payment plus the fee.
    function openPlan(Quote calldata q, bytes calldata sig, uint256 maxPay)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 planId)
    {
        return _openPlan(q, sig, maxPay);
    }

    /// @notice Pay the next instalment. Anyone may pay for any plan; paying early is allowed. The units it pays for
    ///         become the owner's.
    /// @return amount USDC pulled from the caller.
    function pay(uint256 planId) external nonReentrant returns (uint256 amount) {
        return _pay(planId, false);
    }

    /// @notice Pay everything still unpaid now; every remaining unit becomes the owner's.
    /// @return amount USDC pulled from the caller.
    function payoff(uint256 planId) external nonReentrant returns (uint256 amount) {
        return _pay(planId, true);
    }

    /// @notice Stop a plan under the keep rule. The owner may call at any time; anyone may call once an instalment
    ///         is unpaid past its grace period. The owner keeps the units already paid for and owes nothing more;
    ///         the unpaid units become the funder's. Reads no price, so it works while the market is closed.
    function stop(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        bool byOwner = msg.sender == p.owner;
        if (!byOwner) {
            uint256 at = defaultAt(planId);
            if (block.timestamp <= at) revert NotInDefault(planId, at);
        }
        uint256 unpaid = p.balance;
        (uint256 coupon, uint256 returned) = _endCoupons(p, p.paid);
        uint256[] memory toFunder = _unpaidUnitsToFunder(p);
        openPrincipal[p.basket] -= unpaid;
        p.status = Status.Stopped;
        emit Stopped(planId, msg.sender, byOwner, unpaid, coupon, returned, toFunder);
    }

    /// @notice Pull what you are owed in `token` (USDC or a stock) to `to`.
    function claim(address token, address to) external nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        amount = _takeClaim(msg.sender, token);
        IERC20(token).safeTransfer(to, amount);
        emit Claimed(msg.sender, token, to, amount);
    }

    /// @notice Send `account` what it is owed in `token`, to `account` itself. Anyone may call.
    function claimFor(address account, address token) external nonReentrant returns (uint256 amount) {
        amount = _takeClaim(account, token);
        IERC20(token).safeTransfer(account, amount);
        emit Claimed(account, token, account, amount);
    }

    // ------------------------------------------------------------------ views

    function getBasket(uint32 id) external view returns (Basket memory) {
        return _baskets[id];
    }

    function terms() external view returns (Terms memory) {
        return _terms;
    }

    function getPlan(uint256 planId) external view returns (Plan memory) {
        return _plans[planId];
    }

    /// @notice Every plan id `owner` has opened, oldest first.
    function planIdsOf(address owner_) external view returns (uint256[] memory) {
        return _planIds[owner_];
    }

    /// @notice The EIP-712 digest `quoteSigner` signs for `q`.
    function hashQuote(Quote calldata q) public view returns (bytes32) {
        // EIP-712 encodes an array as the hash of its members, each padded to 32 bytes, which is what
        // abi.encodePacked does for an array. The static fields are encoded in two halves to keep the stack small.
        bytes memory head = abi.encode(QUOTE_TYPEHASH, q.buyer, q.basket, q.principal, q.downBps, q.fee);
        bytes memory tail = abi.encode(
            keccak256(abi.encodePacked(q.due)), keccak256(abi.encodePacked(q.coupons)), q.grace, q.expiry, q.nonce
        );
        return MessageHashUtils.toTypedDataHash(domainSeparator(), keccak256(bytes.concat(head, tail)));
    }

    /// @notice The EIP-712 domain separator, computed on each call so it follows the chain id.
    function domainSeparator() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(DOMAIN_TYPEHASH, keccak256("BasketBook"), keccak256("2"), block.chainid, address(this))
            );
    }

    /// @notice Down payment for `principal` at `downBps` of the whole position, rounded up.
    function quoteDown(uint256 principal, uint256 downBps) public pure returns (uint256) {
        return Math.mulDiv(principal, downBps, BPS - downBps, Math.Rounding.Ceil);
    }

    /// @notice Instalment that pays `principal` in `periods` equal parts, rounded up to a whole cent. The last
    ///         instalment is the exact remainder.
    function instalmentFor(uint256 principal, uint256 periods) public view returns (uint256) {
        return Math.ceilDiv(Math.ceilDiv(principal, periods), cent) * cent;
    }

    /// @notice Due date of the next unpaid instalment; zero when the plan is not active.
    function nextDue(uint256 planId) public view returns (uint256) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) return 0;
        return uint256(p.start) + p.due[p.paid];
    }

    /// @notice After this time, anyone may stop the plan if the next instalment is still unpaid; zero when the plan
    ///         is not active.
    function defaultAt(uint256 planId) public view returns (uint256) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) return 0;
        return uint256(p.start) + p.due[p.paid] + p.grace;
    }

    /// @notice USDC the next `pay` takes; zero when the plan is not active.
    function nextPayment(uint256 planId) external view returns (uint256) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) return 0;
        return _nextAmount(p, false);
    }

    /// @notice Units of each stock the plan's payments have made the owner's so far, in the order of the basket's
    ///         legs. They were credited to `claimable` as each payment was made. For a stopped plan: what the owner
    ///         kept.
    function ownedUnits(uint256 planId) external view returns (uint256[] memory owned) {
        Plan storage p = _plans[planId];
        uint256 n = p.units.length;
        owned = new uint256[](n);
        uint256 notional = uint256(p.principal) + p.down;
        for (uint256 i; i < n; ++i) {
            owned[i] = _ownedOf(p.units[i], notional, p.balance);
        }
    }

    /// @notice Principal a new plan in `basket` can still take before `maxOpen`.
    function capacityLeft(uint32 basket) external view returns (uint256) {
        uint256 used = openPrincipal[basket];
        uint256 cap = _baskets[basket].maxOpen;
        return used >= cap ? 0 : cap - used;
    }

    /// @notice True while Coinbase's oracle registry reports any stock of `basket` paused for a corporate action.
    function registryPaused(uint32 basket) external view returns (bool) {
        Leg[] storage legs = _baskets[basket].legs;
        for (uint256 i; i < legs.length; ++i) {
            if (_registryPaused(legs[i].stock)) return true;
        }
        return false;
    }

    /// @notice True when US equity feeds are frozen: from Saturday 00:00 UTC to Monday 01:00 UTC, and during any
    ///         closure listed in the market calendar. Plans open then too, against the last price published.
    function marketClosed(uint256 t) public view returns (bool) {
        uint256 weekday = (t / 1 days + 3) % 7; // Monday = 0; 1 Jan 1970 was a Thursday
        if (weekday == 5 || weekday == 6) return true;
        if (weekday == 0 && t % 1 days < MONDAY_REOPEN) return true;
        return address(calendar) != address(0) && calendar.isClosed(t);
    }

    // ------------------------------------------------------------------ internal: open

    function _openPlan(Quote calldata q, bytes calldata sig, uint256 maxPay) internal returns (uint256 planId) {
        _checkQuote(q, sig);
        Basket storage bk = _baskets[q.basket];
        uint256 down = quoteDown(q.principal, q.downBps);
        uint256 coupons = _checkTerms(q, bk, down);
        if (down + q.fee > maxPay) revert PayTooHigh();

        uint256 open = openPrincipal[q.basket] + q.principal;
        if (open > bk.maxOpen) revert CapExceeded(q.basket, open, bk.maxOpen);
        openPrincipal[q.basket] = open;

        planId = ++planCount;
        Plan storage p = _plans[planId];
        p.owner = msg.sender;
        p.status = Status.Active;
        p.periods = uint16(q.due.length);
        p.grace = q.grace;
        p.basket = q.basket;
        p.funder = funder;
        p.start = uint64(block.timestamp);
        p.treasury = treasury;
        p.balance = q.principal;
        p.instalment = _u128(instalmentFor(q.principal, q.due.length));
        p.principal = q.principal;
        p.down = _u128(down);
        p.fee = q.fee;
        p.due = q.due;
        p.coupons = q.coupons;

        usdc.safeTransferFrom(p.funder, address(this), q.principal);
        if (coupons != 0) usdc.safeTransferFrom(p.treasury, address(this), coupons);
        usdc.safeTransferFrom(msg.sender, address(this), down + q.fee);
        if (q.fee != 0) claimable[p.treasury][address(usdc)] += q.fee;

        _buyLegs(p, bk, q.principal + down);
        // The down payment's share of every stock is the buyer's from the start.
        _release(p, q.principal + down, q.principal);

        _planIds[msg.sender].push(planId);
        emit PlanOpened(planId, msg.sender, q.basket, q.nonce, p);
    }

    /// @dev Signer, caller, expiry and nonce. The nonce is spent here, before any external call.
    function _checkQuote(Quote calldata q, bytes calldata sig) internal {
        if (msg.sender != q.buyer) revert NotBuyer();
        if (block.timestamp > q.expiry) revert QuoteExpired();
        BitMaps.BitMap storage used = _usedNonces[q.buyer];
        if (used.get(q.nonce)) revert NonceUsed();
        used.set(q.nonce);
        if (!SignatureChecker.isValidSignatureNowCalldata(quoteSigner, hashQuote(q), sig)) revert BadSignature();
    }

    /// @dev The basket's own limits and the owner's envelope.
    /// @return coupons The sum of the quote's coupons.
    function _checkTerms(Quote calldata q, Basket storage bk, uint256 down) internal view returns (uint256 coupons) {
        if (!bk.enabled) revert BasketNotEnabled(q.basket);
        Terms memory t = _terms;
        uint256 n = q.due.length;
        if (
            q.principal < 10 ** uint256(usdcDecimals) || q.principal > bk.maxPrincipal || q.downBps < bk.minDownBps
                || q.downBps > MAX_DOWN_BPS || n < t.minPeriods || n > t.maxPeriods || q.coupons.length != n
                || q.grace < t.minGrace || q.grace > t.maxGrace
        ) revert BadTerms();
        uint256 last;
        for (uint256 i; i < n; ++i) {
            uint256 at = q.due[i];
            if (at <= last || at - last < t.minGap || at - last > t.maxGap) revert BadTerms();
            last = at;
            coupons += q.coupons[i];
        }
        uint256 notional = q.principal + down;
        if (q.fee > notional * t.maxFeeBps / BPS || coupons > notional * t.maxCouponBps / BPS) revert BadTerms();
    }

    /// @dev Split `notional` by the basket's weights (the last stock takes the remainder, so every cent is spent)
    ///      and buy each stock within the price band of its oracle price. While the market is closed that price
    ///      may be as old as `CLOSED_FEED_AGE`; while it is open, as old as the basket's own feed age.
    function _buyLegs(Plan storage p, Basket storage bk, uint256 notional) internal {
        _checkLive();
        uint256 n = bk.legs.length;
        uint256 left = notional;
        uint256 band = bk.bandBps;
        uint256 maxAge = marketClosed(block.timestamp) ? CLOSED_FEED_AGE : bk.maxFeedAge;
        for (uint256 i; i < n; ++i) {
            Leg memory l = bk.legs[i];
            if (_registryPaused(l.stock)) revert CorporateActionPause(l.stock);
            uint256 part = i == n - 1 ? left : notional * l.weightBps / BPS;
            left -= part;
            uint256 fair =
                _unitsFor(part, _answer(l.feed, maxAge), l.stockDecimals, l.feedDecimals, Math.Rounding.Floor);
            p.units.push(_u128(_buy(l.stock, l.market, part, fair * (BPS - band) / BPS)));
        }
    }

    // ------------------------------------------------------------------ internal: pay and stop

    function _pay(uint256 planId, bool all) internal returns (uint256 amount) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);

        uint256 balance = p.balance;
        uint256 number = uint256(p.paid) + 1;
        amount = _nextAmount(p, all);
        uint256 left = balance - amount;
        address u = address(usdc);

        uint256 coupon;
        if (left == 0) {
            // The plan ends with this payment: the coupon of this period is paid, later ones go back.
            (coupon,) = _endCoupons(p, number - 1);
            p.status = Status.Repaid;
        } else {
            coupon = p.coupons[number - 1];
            if (coupon != 0) claimable[p.funder][u] += coupon;
        }
        claimable[p.funder][u] += amount;
        _release(p, balance, left);
        openPrincipal[p.basket] -= amount;
        p.balance = uint128(left);
        p.paid = uint16(number);

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, number, amount, coupon, left);
        if (left == 0) emit Repaid(planId);
    }

    /// @dev The next payment: one instalment, or everything when `all`, on the last instalment, or when one
    ///      instalment covers what is left.
    function _nextAmount(Plan storage p, bool all) internal view returns (uint256) {
        uint256 balance = p.balance;
        if (all || uint256(p.paid) + 1 >= p.periods || p.instalment >= balance) return balance;
        return p.instalment;
    }

    /// @dev A plan ends in period `k` (counted from zero): that period's coupon goes to the funder and the coupons
    ///      of later periods go back to the treasury.
    function _endCoupons(Plan storage p, uint256 k) internal returns (uint256 coupon, uint256 returned) {
        address u = address(usdc);
        coupon = p.coupons[k];
        uint256 n = p.coupons.length;
        for (uint256 i = k + 1; i < n; ++i) {
            returned += p.coupons[i];
        }
        if (coupon != 0) claimable[p.funder][u] += coupon;
        if (returned != 0) claimable[p.treasury][u] += returned;
    }

    /// @dev Credit the owner the units that paying the balance down from `fromBalance` to `toBalance` pays for.
    function _release(Plan storage p, uint256 fromBalance, uint256 toBalance) internal {
        Leg[] storage legs = _baskets[p.basket].legs;
        uint256 n = legs.length;
        uint256 notional = uint256(p.principal) + p.down;
        address o = p.owner;
        for (uint256 i; i < n; ++i) {
            uint256 units = p.units[i];
            uint256 more = _ownedOf(units, notional, toBalance) - _ownedOf(units, notional, fromBalance);
            if (more != 0) claimable[o][legs[i].stock] += more;
        }
    }

    /// @dev Keep rule: every unit not yet paid for becomes the funder's.
    function _unpaidUnitsToFunder(Plan storage p) internal returns (uint256[] memory toFunder) {
        Leg[] storage legs = _baskets[p.basket].legs;
        uint256 n = legs.length;
        toFunder = new uint256[](n);
        uint256 notional = uint256(p.principal) + p.down;
        address f = p.funder;
        for (uint256 i; i < n; ++i) {
            uint256 units = p.units[i];
            uint256 unpaid = units - _ownedOf(units, notional, p.balance);
            if (unpaid != 0) claimable[f][legs[i].stock] += unpaid;
            toFunder[i] = unpaid;
        }
    }

    /// @dev Units paid for, of `units` bought, when `balance` of a `notional` position is still unpaid. Rounded
    ///      down; everything once the balance is zero.
    function _ownedOf(uint256 units, uint256 notional, uint256 balance) internal pure returns (uint256) {
        return Math.mulDiv(units, notional - balance, notional);
    }

    // ------------------------------------------------------------------ internal: helpers

    function _takeClaim(address account, address token) internal returns (uint256 amount) {
        amount = claimable[account][token];
        if (amount == 0) revert NothingToClaim();
        claimable[account][token] = 0;
    }

    function _registryPaused(address stock) internal view returns (bool paused) {
        if (address(oracleRegistry) == address(0)) return false;
        (, paused) = oracleRegistry.getOracleParams(stock);
    }

    function _buy(address stock, IStockMarket market, uint256 notional, uint256 minOut)
        internal
        returns (uint256 units)
    {
        IERC20 token = IERC20(stock);
        uint256 usdcBefore = usdc.balanceOf(address(this));
        uint256 unitsBefore = token.balanceOf(address(this));
        usdc.forceApprove(address(market), notional);
        market.buy(stock, notional, minOut, address(this));
        usdc.forceApprove(address(market), 0);
        uint256 spent = usdcBefore - usdc.balanceOf(address(this));
        if (spent != notional) revert UnspentUsdc();
        units = token.balanceOf(address(this)) - unitsBefore;
        if (units < minOut || units == 0) revert ShortUnits();
    }

    /// @dev Sequencer up: the condition every price read needs.
    function _checkLive() internal view {
        if (address(sequencerFeed) != address(0)) {
            (, int256 down, uint256 since,,) = sequencerFeed.latestRoundData();
            if (down != 0 || since == 0 || since > block.timestamp || block.timestamp - since < SEQUENCER_GRACE) {
                revert SequencerDown();
            }
        }
    }

    /// @dev A feed's answer, positive and no older than `maxAge`. Call `_checkLive` first.
    function _answer(IAggregatorV3 feed, uint256 maxAge) internal view returns (uint256) {
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert BadPrice();
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge) revert StalePrice(updatedAt);
        return uint256(answer);
    }

    /// @dev USDC amount -> stock units at `price`.
    function _unitsFor(uint256 usdcAmount, uint256 price, uint8 sd, uint8 fd, Math.Rounding rounding)
        internal
        view
        returns (uint256)
    {
        return Math.mulDiv(usdcAmount, 10 ** (uint256(sd) + fd), price * 10 ** uint256(usdcDecimals), rounding);
    }

    function _u128(uint256 x) internal pure returns (uint128) {
        if (x > type(uint128).max) revert BadTerms();
        return uint128(x);
    }
}
