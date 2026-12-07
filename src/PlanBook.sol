// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {BitMaps} from "@openzeppelin/contracts/utils/structs/BitMaps.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {IStockMarket} from "./interfaces/IStockMarket.sol";
import {IMarketCalendar} from "./interfaces/IMarketCalendar.sol";
import {IOracleRegistry} from "./interfaces/IAero.sol";

/// @title PlanBook
/// @notice Buy now, pay later for stock tokens, funded by one funder (LIUM's treasury Safe).
///
///         A buyer opens a plan with a quote signed by `quoteSigner`: a stock, the amount the funder puts in
///         (principal), the down payment, a rate per period, an optional opening fee and a number of periods.
///         The funder's principal plus the buyer's down payment buys the stock at once, and the units stay locked
///         here.
///
///         - Each instalment (interest plus principal, amortising) is credited to the plan's funder.
///         - When the balance reaches zero, by instalments or an early payoff, the units are the buyer's.
///         - If an instalment is still unpaid after its grace period, anyone may settle the plan. The buyer may also
///           settle (walk away) at any time. Settlement splits the units at the oracle price: the funder takes
///           units worth what it is owed (all of them if they are worth less), and the buyer keeps the rest.
///           Nothing is ever sold on price.
///         - If the price feed has stopped publishing (no update for FEED_DEAD_AGE) and the plan has been settleable
///           for FALLBACK_DELAY, anyone may settle it without a price: every unit goes to the funder. The owner can
///           avoid this at any time by paying the missed instalment or paying off, neither of which needs a price.
/// @dev All amounts owed to people are credited to `claimable` and pulled with `claim` (or pushed to the account
///      itself with `claimFor`), so a blocklisted address cannot stop a plan.
///      The owner (a Safe on mainnet) sets the quote signer, the funder, the term envelope and the stocks, and can
///      pause new plans; pausing never stops paying, settling or claiming. A leaked signer key is bounded by the
///      envelope, the per-plan and per-stock caps, and the funder's USDC allowance to this contract.
///      Each plan copies its stock's feed, decimals and feed age at open, and stores its funder, so later admin
///      changes cannot give a plan another price source or redirect its payments.
///      The owner can replace the sequencer uptime feed and the oracle registry (zero switches that check off), so a
///      retired one cannot lock settlement. This reaches open plans: it changes when `settle` accepts a plan's own
///      feed price, never the feed, the terms, the balance or the units.
///      Quotes must leave the position worth at least one period's debt at the worst fill the price band allows,
///      so no plan starts underwater.
///      Prices are read only while the market is open (outside the weekend window and every closure in the market
///      calendar) and never while Coinbase's oracle registry reports the stock paused for a corporate action.
contract PlanBook is Ownable2Step, Pausable, ReentrancyGuardTransient, EIP712 {
    using SafeERC20 for IERC20;
    using BitMaps for BitMaps.BitMap;

    // ------------------------------------------------------------------ constants

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    /// @notice Rates are parts per billion of the outstanding balance, per period (12% a year over 30 days is
    ///         9,863,014).
    uint256 public constant RATE_SCALE = 1e9;
    /// @notice Outer ceiling on the number of periods the envelope may allow.
    uint256 public constant MAX_PERIODS = 24;
    /// @notice Outer ceiling on the rate per period the envelope may allow (10% a period).
    uint256 public constant MAX_RATE_PPB = 100_000_000;
    /// @notice Outer ceiling on the opening fee the envelope may allow, in basis points of the position.
    uint256 public constant MAX_FEE_BPS = 1_000;
    /// @notice Widest price band allowed for buying at open, in basis points.
    uint256 public constant MAX_BAND_BPS = 300;
    /// @notice Highest down payment, in basis points of the position.
    uint256 public constant MAX_DOWN_BPS = 9_000;
    /// @notice Outer ceiling on the period the envelope may allow.
    uint256 public constant MAX_PERIOD = 366 days;
    /// @notice After the sequencer comes back, prices are not trusted for this long.
    uint256 public constant SEQUENCER_GRACE = 1 hours;
    /// @notice The weekend closure ends this long after Monday 00:00 UTC.
    uint256 public constant MONDAY_REOPEN = 1 hours;
    /// @notice Longest feed age a stock may allow (the Coinbase equity feeds' heartbeat is 24 hours).
    uint256 public constant MAX_FEED_AGE = 25 hours;
    /// @notice How long a plan must have been settleable before it can be settled without a price.
    uint256 public constant FALLBACK_DELAY = 7 days;
    /// @notice A feed with no update for this long has stopped. Long because a corporate-action pause freezes the
    ///         feed on purpose, and the same with or without a pause, so the end of a pause opens nothing.
    uint256 public constant FEED_DEAD_AGE = 30 days;

    /// @notice EIP-712 type of a signed quote.
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address buyer,address stock,uint128 principal,uint16 downBps,uint32 ratePpb,uint16 feeBps,uint16 periods,uint32 period,uint32 grace,uint64 expiry,uint256 nonce)"
    );

    // ------------------------------------------------------------------ types

    enum Status {
        None,
        Active,
        Repaid,
        Settled
    }

    struct StockConfig {
        bool enabled;
        uint8 stockDecimals;
        uint8 feedDecimals;
        uint16 minDownBps;
        uint16 bandBps;
        uint32 maxFeedAge;
        IAggregatorV3 feed;
        IStockMarket market;
        /// @dev Largest principal in one plan.
        uint128 maxPrincipal;
        /// @dev Largest exposure to the stock: open principal plus the funder's holdings of it at the open price.
        uint128 maxOpen;
    }

    /// @notice What the owner lets a quote ask for. Checked at open, on top of the outer ceilings.
    struct Terms {
        uint16 minPeriods;
        uint16 maxPeriods;
        uint32 minPeriod;
        uint32 maxPeriod;
        uint32 minGrace;
        uint32 maxGrace;
        uint32 minRatePpb;
        uint32 maxRatePpb;
        uint16 maxFeeBps;
    }

    /// @notice A plan offer for one buyer, signed by `quoteSigner` (EIP-712, bound to this contract and chain).
    struct Quote {
        address buyer;
        address stock;
        uint128 principal;
        uint16 downBps;
        uint32 ratePpb;
        uint16 feeBps;
        uint16 periods;
        uint32 period;
        uint32 grace;
        uint64 expiry;
        uint256 nonce;
    }

    /// @notice An EIP-2612 permit for USDC, signed by the caller.
    struct Permit {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    struct Plan {
        address owner;
        Status status;
        uint16 periods;
        uint16 paid;
        uint32 ratePpb;
        address funder;
        uint32 period;
        uint32 grace;
        uint32 maxFeedAge;
        address stock;
        uint64 start;
        uint8 stockDecimals;
        uint8 feedDecimals;
        IAggregatorV3 feed;
        uint128 units;
        uint128 balance;
        uint128 instalment;
        uint128 principal;
        uint128 down;
        uint128 startPrice;
        uint128 fee;
    }

    // ------------------------------------------------------------------ errors

    error ZeroAddress();
    error StockNotEnabled(address stock);
    error BadConfig();
    error BadTerms();
    error NotBuyer(address caller, address buyer);
    error QuoteExpired(uint256 expiry);
    error NonceUsed(address buyer, uint256 nonce);
    error BadSignature();
    error PayTooHigh(uint256 pay, uint256 maxPay);
    error CapExceeded(address stock, uint256 exposure, uint256 maxOpen);
    error CorporateActionPause(address stock);
    error NotActive(uint256 planId);
    error NotInDefault(uint256 planId, uint256 defaultAt);
    error MarketClosed();
    error BadPrice(int256 answer);
    error StalePrice(uint256 updatedAt);
    error SequencerDown();
    error UnspentUsdc(uint256 spent, uint256 expected);
    error ShortUnits(uint256 units, uint256 minUnits);
    error NothingToClaim();
    error FallbackNotReady(uint256 planId, uint256 readyAt);
    error PriceLive(uint256 planId);
    error RenounceDisabled();

    // ------------------------------------------------------------------ events

    event StockSet(address indexed stock, StockConfig config);
    event TermsSet(Terms terms);
    event QuoteSignerSet(address indexed signer);
    event FunderSet(address indexed funder);
    event SequencerFeedSet(address indexed feed);
    event OracleRegistrySet(address indexed registry);
    event PlanOpened(uint256 indexed planId, address indexed owner, address indexed stock, uint256 nonce, Plan plan);
    event Paid(
        uint256 indexed planId, address indexed payer, uint256 number, uint256 amount, uint256 interest, uint256 balance
    );
    event Repaid(uint256 indexed planId, uint256 units);
    event Settled(
        uint256 indexed planId,
        address indexed caller,
        bool walkAway,
        uint256 price,
        uint256 owed,
        uint256 unitsToFunder,
        uint256 unitsToOwner
    );
    event Claimed(address indexed account, address indexed token, address to, uint256 amount);

    // ------------------------------------------------------------------ state

    /// @notice USDC (or the test dollar on a testnet).
    IERC20 public immutable usdc;
    /// @notice Decimals of `usdc`.
    uint8 public immutable usdcDecimals;
    /// @notice One cent of `usdc` in token units (10,000 for 6 decimals); instalments are whole cents.
    uint256 public immutable cent;
    /// @notice Chainlink L2 sequencer uptime feed; zero skips the check (testnets). The owner can only switch it off.
    IAggregatorV3 public sequencerFeed;
    /// @notice Listed exchange holidays and early closes, treated like the weekend; zero skips the check.
    IMarketCalendar public immutable calendar;
    /// @notice Coinbase oracle registry (corporate-action pause flag); zero skips the check (testnets). The owner can
    ///         only switch it off.
    IOracleRegistry public oracleRegistry;

    /// @notice Signs quotes. Rotated by the owner.
    address public quoteSigner;
    /// @notice Puts up the principal of every new plan (pulled with `transferFrom`) and receives its payments.
    address public funder;

    Terms internal _terms;
    mapping(address stock => StockConfig) internal _stocks;
    mapping(uint256 planId => Plan) internal _plans;
    mapping(address owner => uint256[]) internal _planIds;
    mapping(address buyer => BitMaps.BitMap) internal _usedNonces;
    /// @notice Amounts each account can pull, per token.
    mapping(address account => mapping(address token => uint256)) public claimable;
    /// @notice Principal still owed on active plans, per stock.
    mapping(address stock => uint256) public openPrincipal;

    /// @notice Number of plans opened; ids start at 1.
    uint256 public planCount;

    /// @param usdc_ The dollar token plans are paid in.
    /// @param sequencerFeed_ The L2 sequencer uptime feed, or zero to skip the check.
    /// @param calendar_ The market calendar, or zero to rely on the weekend window and feed age only.
    /// @param oracleRegistry_ Coinbase's oracle registry, or zero to skip the corporate-action check.
    /// @param owner_ Admin (a Safe on mainnet).
    /// @param quoteSigner_ Signer of quotes.
    /// @param funder_ Funder of new plans.
    /// @param terms_ The term envelope.
    constructor(
        address usdc_,
        address sequencerFeed_,
        address calendar_,
        address oracleRegistry_,
        address owner_,
        address quoteSigner_,
        address funder_,
        Terms memory terms_
    ) Ownable(owner_) EIP712("PlanBook", "1") {
        if (usdc_ == address(0)) revert ZeroAddress();
        usdc = IERC20(usdc_);
        usdcDecimals = IERC20Metadata(usdc_).decimals();
        if (usdcDecimals > 18) revert BadConfig();
        cent = usdcDecimals > 2 ? 10 ** (uint256(usdcDecimals) - 2) : 1;
        _setSequencerFeed(sequencerFeed_);
        if (calendar_ != address(0)) {
            // The address is immutable: refuse anything that cannot answer, or every priced call would revert forever.
            if (calendar_.code.length == 0) revert BadConfig();
            IMarketCalendar(calendar_).isClosed(block.timestamp);
        }
        calendar = IMarketCalendar(calendar_);
        _setOracleRegistry(oracleRegistry_);
        _setQuoteSigner(quoteSigner_);
        _setFunder(funder_);
        _setTerms(terms_);
    }

    // ------------------------------------------------------------------ admin

    /// @notice List or update a stock. Affects new plans only.
    function setStock(
        address stock,
        bool enabled,
        address feed,
        address market,
        uint32 maxFeedAge,
        uint16 minDownBps,
        uint16 bandBps,
        uint128 maxPrincipal,
        uint128 maxOpen
    ) external onlyOwner {
        if (stock == address(0) || feed == address(0) || market == address(0)) revert ZeroAddress();
        if (
            minDownBps == 0 || minDownBps > MAX_DOWN_BPS || bandBps > MAX_BAND_BPS || maxFeedAge == 0
                || maxFeedAge > MAX_FEED_AGE
        ) {
            revert BadConfig();
        }
        uint8 sd = IERC20Metadata(stock).decimals();
        uint8 fd = IAggregatorV3(feed).decimals();
        if (sd > 18 || fd > 18) revert BadConfig();
        StockConfig storage c = _stocks[stock];
        c.enabled = enabled;
        c.stockDecimals = sd;
        c.feedDecimals = fd;
        c.minDownBps = minDownBps;
        c.bandBps = bandBps;
        c.maxFeedAge = maxFeedAge;
        c.feed = IAggregatorV3(feed);
        c.market = IStockMarket(market);
        c.maxPrincipal = maxPrincipal;
        c.maxOpen = maxOpen;
        emit StockSet(stock, c);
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

    /// @notice Stop checking the sequencer uptime feed, for open plans too. One way: no address can be set again, so
    ///         the owner can never point this check at a contract that blocks settling.
    function disableSequencerCheck() external onlyOwner {
        _setSequencerFeed(address(0));
    }

    /// @notice Stop checking the oracle registry (the corporate-action pause), for open plans too. One way, for the
    ///         same reason.
    function disableRegistryCheck() external onlyOwner {
        _setOracleRegistry(address(0));
    }

    /// @notice Stop new plans. Paying, settling and claiming keep working.
    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Disabled: a book without an admin could never be paused or have a stock delisted.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function _setTerms(Terms memory t) internal {
        if (
            t.minPeriods == 0 || t.minPeriods > t.maxPeriods || t.maxPeriods > MAX_PERIODS || t.minPeriod == 0
                || t.minPeriod > t.maxPeriod || t.maxPeriod > MAX_PERIOD || t.minGrace > t.maxGrace
                || t.maxGrace > t.maxPeriod || t.minRatePpb > t.maxRatePpb || t.maxRatePpb > MAX_RATE_PPB
                || t.maxFeeBps > MAX_FEE_BPS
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

    /// @notice Open a plan from a signed quote: pay the down payment (plus any opening fee), and the whole position
    ///         is bought with the funder's principal and locked for you.
    /// @param q The quote; `q.buyer` must be the caller.
    /// @param sig `quoteSigner`'s EIP-712 signature over `q`.
    /// @param maxPay Most USDC you agree to pay today: the down payment plus the opening fee.
    /// @param minUnits Fewest stock units you accept (your own slippage limit; the price band also applies).
    function openPlan(Quote calldata q, bytes calldata sig, uint256 maxPay, uint256 minUnits)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 planId)
    {
        return _openPlan(q, sig, maxPay, minUnits);
    }

    /// @notice `openPlan`, after applying a USDC permit signed by the caller. A permit that fails (for example
    ///         because someone already submitted it) is ignored; the transfer then needs the allowance to be in place.
    function openPlanWithPermit(
        Quote calldata q,
        bytes calldata sig,
        uint256 maxPay,
        uint256 minUnits,
        Permit calldata permit
    ) external nonReentrant whenNotPaused returns (uint256 planId) {
        _permit(permit);
        return _openPlan(q, sig, maxPay, minUnits);
    }

    /// @notice Pay the next instalment. Anyone may pay for any plan; paying early is allowed.
    /// @return amount USDC pulled from the caller.
    function pay(uint256 planId) external nonReentrant returns (uint256 amount) {
        return _pay(planId);
    }

    /// @notice `pay`, after applying a USDC permit signed by the caller (a failing permit is ignored).
    function payWithPermit(uint256 planId, Permit calldata permit) external nonReentrant returns (uint256 amount) {
        _permit(permit);
        return _pay(planId);
    }

    /// @notice Pay off the whole balance plus one period's interest now; the units become the owner's.
    /// @return amount USDC pulled from the caller.
    function payoff(uint256 planId) external nonReentrant returns (uint256 amount) {
        return _payoff(planId);
    }

    /// @notice `payoff`, after applying a USDC permit signed by the caller (a failing permit is ignored).
    function payoffWithPermit(uint256 planId, Permit calldata permit) external nonReentrant returns (uint256 amount) {
        _permit(permit);
        return _payoff(planId);
    }

    /// @notice Settle a plan in kind at the oracle price. Anyone may call once an instalment is unpaid past its
    ///         grace period; the owner may call at any time (walk away, or close early in kind). Reverts while the
    ///         stock's corporate-action pause is on, because the price is frozen.
    function settle(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        bool walkAway = msg.sender == p.owner;
        if (!walkAway) {
            uint256 at = defaultAt(planId);
            if (block.timestamp <= at) revert NotInDefault(planId, at);
        }
        if (_registryPaused(p.stock)) revert CorporateActionPause(p.stock);

        uint256 b = p.balance;
        uint256 owed = b + Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        uint256 price = _price(p.feed, p.maxFeedAge);
        uint256 units = p.units;
        uint256 toFunder = _unitsFor(owed, price, p.stockDecimals, p.feedDecimals, Math.Rounding.Ceil);
        if (toFunder > units) toFunder = units;
        uint256 toOwner = units - toFunder;

        p.status = Status.Settled;
        p.units = 0;
        p.balance = 0;
        openPrincipal[p.stock] -= b;
        if (toFunder != 0) claimable[p.funder][p.stock] += toFunder;
        if (toOwner != 0) claimable[p.owner][p.stock] += toOwner;
        emit Settled(planId, msg.sender, walkAway, price, owed, toFunder, toOwner);
    }

    /// @notice Settle a defaulted plan without a price, when its feed has stopped: every unit goes to the funder.
    ///         Needs the plan settleable for FALLBACK_DELAY, the market open, and the feed dead (see `feedDead`).
    function settleWithoutPrice(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        uint256 readyAt = defaultAt(planId) + FALLBACK_DELAY;
        if (block.timestamp <= readyAt) revert FallbackNotReady(planId, readyAt);
        if (marketClosed(block.timestamp)) revert MarketClosed();
        if (!feedDead(planId)) revert PriceLive(planId);

        uint256 b = p.balance;
        uint256 owed = b + Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        uint256 units = p.units;
        p.status = Status.Settled;
        p.units = 0;
        p.balance = 0;
        openPrincipal[p.stock] -= b;
        claimable[p.funder][p.stock] += units;
        emit Settled(planId, msg.sender, false, 0, owed, units, 0);
    }

    /// @notice Pull what you are owed in `token` (USDC or a stock) to `to`.
    function claim(address token, address to) external nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        amount = _takeClaim(msg.sender, token);
        IERC20(token).safeTransfer(to, amount);
        emit Claimed(msg.sender, token, to, amount);
    }

    /// @notice Send `account` what it is owed in `token`, to `account` itself. Anyone may call (the keeper sweeps
    ///         the funder's payments into its Safe and delivers buyers' stock); funds can go nowhere else.
    function claimFor(address account, address token) external nonReentrant returns (uint256 amount) {
        amount = _takeClaim(account, token);
        IERC20(token).safeTransfer(account, amount);
        emit Claimed(account, token, account, amount);
    }

    // ------------------------------------------------------------------ views

    function stockConfig(address stock) external view returns (StockConfig memory) {
        return _stocks[stock];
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

    /// @notice True once a quote with `nonce` has opened a plan for `buyer`.
    function nonceUsed(address buyer, uint256 nonce) external view returns (bool) {
        return _usedNonces[buyer].get(nonce);
    }

    /// @notice The EIP-712 digest `quoteSigner` signs for `q`.
    function hashQuote(Quote calldata q) public view returns (bytes32) {
        // Every Quote field is a static type, so abi.encode lays them out exactly as EIP-712 encodeData does.
        return _hashTypedDataV4(keccak256(abi.encode(QUOTE_TYPEHASH, q)));
    }

    /// @notice Down payment for `principal` at `downBps` of the whole position, rounded up.
    function quoteDown(uint256 principal, uint256 downBps) public pure returns (uint256) {
        return Math.mulDiv(principal, downBps, BPS - downBps, Math.Rounding.Ceil);
    }

    /// @notice Opening fee at `feeBps` of the whole position (principal plus down payment), rounded up.
    function quoteFee(uint256 principal, uint256 downBps, uint256 feeBps) public pure returns (uint256) {
        if (feeBps == 0) return 0;
        return Math.mulDiv(principal + quoteDown(principal, downBps), feeBps, BPS, Math.Rounding.Ceil);
    }

    /// @notice Level instalment that repays `principal` over `periods` at `ratePpb` per period, rounded up to a
    ///         whole cent. The last instalment is the exact remainder, so rounding never leaves a balance behind.
    ///         Rounding up only pays principal down faster: a tiny plan with many periods can finish a payment early.
    function instalmentFor(uint256 principal, uint256 ratePpb, uint256 periods) public view returns (uint256) {
        uint256 exact;
        if (ratePpb == 0) {
            exact = Math.ceilDiv(principal, periods);
        } else {
            uint256 r = ratePpb * (WAD / RATE_SCALE); // parts per billion to WAD
            uint256 growth = WAD;
            for (uint256 i; i < periods; ++i) {
                growth = Math.mulDiv(growth, WAD + r, WAD);
            }
            exact = Math.mulDiv(principal, Math.mulDiv(r, growth, WAD), growth - WAD, Math.Rounding.Ceil);
        }
        return Math.ceilDiv(exact, cent) * cent;
    }

    /// @notice Due date of the next unpaid instalment.
    function nextDue(uint256 planId) public view returns (uint256) {
        Plan storage p = _plans[planId];
        return uint256(p.start) + (uint256(p.paid) + 1) * p.period;
    }

    /// @notice After this time, anyone may settle the plan if the next instalment is still unpaid.
    function defaultAt(uint256 planId) public view returns (uint256) {
        return nextDue(planId) + _plans[planId].grace;
    }

    /// @notice What the funder is owed if the plan settles now: balance plus one period's interest.
    function owedNow(uint256 planId) external view returns (uint256) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) return 0;
        return uint256(p.balance) + Math.mulDiv(p.balance, p.ratePpb, RATE_SCALE);
    }

    /// @notice Value in USDC of a plan's locked units at the current feed answer. Reverts while prices are not live.
    function valueNow(uint256 planId) external view returns (uint256) {
        Plan storage p = _plans[planId];
        uint256 price = _price(p.feed, p.maxFeedAge);
        return _valueOf(p.units, price, p.stockDecimals, p.feedDecimals);
    }

    /// @notice Principal a new plan in `stock` can still take before `maxOpen`, at the current price.
    ///         Reverts while prices are not live.
    function capacityLeft(address stock) external view returns (uint256) {
        StockConfig storage c = _stocks[stock];
        uint256 price = _price(c.feed, c.maxFeedAge);
        uint256 used = openPrincipal[stock] + _heldValue(stock, c, funder, price);
        return used >= c.maxOpen ? 0 : c.maxOpen - used;
    }

    /// @notice True while Coinbase's oracle registry reports `stock` paused for a corporate action.
    function registryPaused(address stock) external view returns (bool) {
        return _registryPaused(stock);
    }

    /// @notice The plan's feed answer and its update time, unchecked.
    function lastPriceUpdate(uint256 planId) external view returns (int256 answer, uint256 updatedAt) {
        (, answer,, updatedAt,) = _plans[planId].feed.latestRoundData();
    }

    /// @notice True when the plan's feed has stopped: it reverts, answers zero or less, reports a future update, or
    ///         has not updated for FEED_DEAD_AGE. The registry is not asked: the age is the same during a
    ///         corporate-action pause and after it, and it is finite, so a delisting cannot trap units forever.
    function feedDead(uint256 planId) public view returns (bool) {
        try this.lastPriceUpdate(planId) returns (int256 answer, uint256 updatedAt) {
            if (answer <= 0 || updatedAt > block.timestamp) return true;
            return block.timestamp - updatedAt > FEED_DEAD_AGE;
        } catch {
            return true;
        }
    }

    /// @notice True when US equity feeds are frozen: from Saturday 00:00 UTC to Monday 01:00 UTC, and during any
    ///         closure listed in the market calendar (exchange holidays and early closes).
    function marketClosed(uint256 t) public view returns (bool) {
        uint256 weekday = (t / 1 days + 3) % 7; // Monday = 0; 1 Jan 1970 was a Thursday
        if (weekday == 5 || weekday == 6) return true;
        if (weekday == 0 && t % 1 days < MONDAY_REOPEN) return true;
        return address(calendar) != address(0) && calendar.isClosed(t);
    }

    // ------------------------------------------------------------------ internal: open

    function _openPlan(Quote calldata q, bytes calldata sig, uint256 maxPay, uint256 minUnits)
        internal
        returns (uint256 planId)
    {
        _checkQuote(q, sig);
        StockConfig storage c = _stocks[q.stock];
        _checkTerms(q, c);
        if (_registryPaused(q.stock)) revert CorporateActionPause(q.stock);

        uint256 down = quoteDown(q.principal, q.downBps);
        uint256 fee = quoteFee(q.principal, q.downBps, q.feeBps);
        if (down + fee > maxPay) revert PayTooHigh(down + fee, maxPay);

        uint256 price = _price(c.feed, c.maxFeedAge);
        address f = funder;
        uint256 exposure = openPrincipal[q.stock] + q.principal + _heldValue(q.stock, c, f, price);
        if (exposure > c.maxOpen) revert CapExceeded(q.stock, exposure, c.maxOpen);
        openPrincipal[q.stock] += q.principal;

        uint256 units = _fundAndBuy(q, c, f, down, fee, price, minUnits);
        planId = _storePlan(q, c, f, units, down, fee, price);
    }

    /// @dev Signer, caller, expiry and nonce. The nonce is spent here, before any external call.
    function _checkQuote(Quote calldata q, bytes calldata sig) internal {
        if (msg.sender != q.buyer) revert NotBuyer(msg.sender, q.buyer);
        if (block.timestamp > q.expiry) revert QuoteExpired(q.expiry);
        BitMaps.BitMap storage used = _usedNonces[q.buyer];
        if (used.get(q.nonce)) revert NonceUsed(q.buyer, q.nonce);
        used.set(q.nonce);
        if (!SignatureChecker.isValidSignatureNowCalldata(quoteSigner, hashQuote(q), sig)) revert BadSignature();
    }

    /// @dev The stock's own limits, the owner's envelope, and the underwater check:
    ///      principal * (1 + rate) <= notional * (1 - band), with notional = principal / (1 - down).
    function _checkTerms(Quote calldata q, StockConfig storage c) internal view {
        if (!c.enabled) revert StockNotEnabled(q.stock);
        Terms memory t = _terms;
        if (
            q.principal < 10 ** uint256(usdcDecimals) || q.principal > c.maxPrincipal || q.downBps < c.minDownBps
                || q.downBps > MAX_DOWN_BPS || q.periods < t.minPeriods || q.periods > t.maxPeriods
                || q.period < t.minPeriod || q.period > t.maxPeriod || q.grace < t.minGrace || q.grace > t.maxGrace
                || q.grace > q.period || q.ratePpb < t.minRatePpb || q.ratePpb > t.maxRatePpb || q.feeBps > t.maxFeeBps
        ) revert BadTerms();
        if ((RATE_SCALE + q.ratePpb) * (BPS - q.downBps) > RATE_SCALE * (BPS - c.bandBps)) revert BadTerms();
    }

    function _fundAndBuy(
        Quote calldata q,
        StockConfig storage c,
        address f,
        uint256 down,
        uint256 fee,
        uint256 price,
        uint256 minUnits
    ) internal returns (uint256 units) {
        uint256 notional = q.principal + down;
        uint256 fair = _unitsFor(notional, price, c.stockDecimals, c.feedDecimals, Math.Rounding.Floor);
        uint256 minOut = fair * (BPS - c.bandBps) / BPS;
        if (minUnits > minOut) minOut = minUnits;

        usdc.safeTransferFrom(f, address(this), q.principal);
        usdc.safeTransferFrom(msg.sender, address(this), down + fee);
        if (fee != 0) claimable[f][address(usdc)] += fee;
        units = _buy(q.stock, c.market, notional, minOut);
    }

    function _storePlan(
        Quote calldata q,
        StockConfig storage c,
        address f,
        uint256 units,
        uint256 down,
        uint256 fee,
        uint256 price
    ) internal returns (uint256 planId) {
        planId = ++planCount;
        Plan storage p = _plans[planId];
        p.owner = msg.sender;
        p.status = Status.Active;
        p.periods = q.periods;
        p.ratePpb = q.ratePpb;
        p.funder = f;
        p.period = q.period;
        p.grace = q.grace;
        p.maxFeedAge = c.maxFeedAge;
        p.stock = q.stock;
        p.start = uint64(block.timestamp);
        p.stockDecimals = c.stockDecimals;
        p.feedDecimals = c.feedDecimals;
        p.feed = c.feed;
        p.units = _u128(units);
        p.balance = q.principal;
        p.instalment = _u128(instalmentFor(q.principal, q.ratePpb, q.periods));
        p.principal = q.principal;
        p.down = _u128(down);
        p.startPrice = _u128(price);
        p.fee = _u128(fee);

        _planIds[msg.sender].push(planId);
        emit PlanOpened(planId, msg.sender, q.stock, q.nonce, p);
    }

    // ------------------------------------------------------------------ internal: pay

    function _pay(uint256 planId) internal returns (uint256 amount) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);

        uint256 b = p.balance;
        uint256 interest = Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        uint256 number = uint256(p.paid) + 1;
        uint256 principalPart;
        if (number >= p.periods) {
            principalPart = b;
            amount = b + interest;
        } else {
            amount = p.instalment;
            principalPart = amount - interest;
            if (principalPart >= b) {
                principalPart = b;
                amount = b + interest;
            }
        }

        uint256 newBalance = b - principalPart;
        p.balance = _u128(newBalance);
        p.paid = uint16(number);
        openPrincipal[p.stock] -= principalPart;
        claimable[p.funder][address(usdc)] += amount;
        if (newBalance == 0) _repay(planId, p);

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, number, amount, interest, newBalance);
    }

    function _payoff(uint256 planId) internal returns (uint256 amount) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        uint256 b = p.balance;
        uint256 interest = Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        amount = b + interest;
        p.balance = 0;
        openPrincipal[p.stock] -= b;
        claimable[p.funder][address(usdc)] += amount;
        _repay(planId, p);
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, uint256(p.paid), amount, interest, 0);
    }

    function _repay(uint256 planId, Plan storage p) internal {
        uint256 units = p.units;
        p.status = Status.Repaid;
        p.units = 0;
        claimable[p.owner][p.stock] += units;
        emit Repaid(planId, units);
    }

    // ------------------------------------------------------------------ internal: helpers

    function _permit(Permit calldata pm) internal {
        try IERC20Permit(address(usdc)).permit(msg.sender, address(this), pm.value, pm.deadline, pm.v, pm.r, pm.s) {}
            catch {}
    }

    function _takeClaim(address account, address token) internal returns (uint256 amount) {
        amount = claimable[account][token];
        if (amount == 0) revert NothingToClaim();
        claimable[account][token] = 0;
    }

    function _registryPaused(address stock) internal view returns (bool paused) {
        if (address(oracleRegistry) == address(0)) return false;
        (, paused) = oracleRegistry.getOracleParams(stock);
    }

    /// @dev USDC value at `price` of the funder's holdings of `stock`: its wallet balance plus its claim here.
    function _heldValue(address stock, StockConfig storage c, address f, uint256 price)
        internal
        view
        returns (uint256)
    {
        uint256 held = IERC20(stock).balanceOf(f) + claimable[f][stock];
        return _valueOf(held, price, c.stockDecimals, c.feedDecimals);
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
        if (spent != notional) revert UnspentUsdc(spent, notional);
        units = token.balanceOf(address(this)) - unitsBefore;
        if (units < minOut || units == 0) revert ShortUnits(units, minOut);
    }

    function _price(IAggregatorV3 feed, uint256 maxAge) internal view returns (uint256) {
        if (marketClosed(block.timestamp)) revert MarketClosed();
        if (address(sequencerFeed) != address(0)) {
            (, int256 down, uint256 since,,) = sequencerFeed.latestRoundData();
            if (down != 0 || since == 0 || since > block.timestamp || block.timestamp - since < SEQUENCER_GRACE) {
                revert SequencerDown();
            }
        }
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert BadPrice(answer);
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

    /// @dev Stock units -> USDC amount at `price`, rounded down.
    function _valueOf(uint256 units, uint256 price, uint8 sd, uint8 fd) internal view returns (uint256) {
        return Math.mulDiv(units, price * 10 ** uint256(usdcDecimals), 10 ** (uint256(sd) + fd));
    }

    function _u128(uint256 x) internal pure returns (uint128) {
        if (x > type(uint128).max) revert BadTerms();
        return uint128(x);
    }
}
