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
/// @notice Buy now, pay later for a basket of stock tokens, funded by one funder (LIUM's treasury Safe). PlanBook
///         with one change: a plan holds several stocks, bought by fixed weights, and all of them secure one loan.
///
///         A buyer opens a plan with a quote signed by `quoteSigner`: a basket, the amount the funder puts in
///         (principal), the down payment, a rate per period, an optional opening fee and a number of periods.
///         The funder's principal plus the buyer's down payment buys every stock of the basket at once, and the
///         units stay locked here.
///
///         - Each instalment (interest plus principal, amortising) is credited to the plan's funder.
///         - When the balance reaches zero, by instalments or an early payoff, every unit is the buyer's.
///         - If an instalment is still unpaid after its grace period, anyone may settle the plan. The buyer may also
///           settle (walk away) at any time. Settlement values the whole basket at the oracle prices and splits
///           every stock in the same proportion: the funder takes the share worth what it is owed (everything if
///           the basket is worth less), and the buyer keeps the rest. Nothing is ever sold on price.
///         - If any stock's price feed has stopped publishing (no update for FEED_DEAD_AGE) and the plan has been
///           settleable for FALLBACK_DELAY, anyone may settle it without a price: every unit goes to the funder.
///           The owner can avoid this at any time by paying the missed instalment or paying off.
/// @dev All amounts owed to people are credited to `claimable` and pulled with `claim` (or pushed to the account
///      itself with `claimFor`), so a blocklisted address cannot stop a plan.
///      A basket's stocks, weights, feeds, markets, price band, feed age and minimum down payment are fixed when
///      it is added. The owner can only switch it off for new plans and change its size limits, so no admin
///      change reaches the price sources or the make-up of an open plan. Each plan stores its funder.
///      There are no permit variants: the app sends the USDC approval and the call in one batch.
///      Quotes are signed under this contract's own EIP-712 domain, so a PlanBook quote cannot open a plan here.
///      Quotes must leave the position worth at least one period's debt at the worst fill the price band allows.
///      Prices are read only while the market is open and never while Coinbase's oracle registry reports any stock
///      of the basket paused for a corporate action.
contract BasketBook is Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;
    using BitMaps for BitMaps.BitMap;

    // ------------------------------------------------------------------ constants

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    /// @notice Rates are parts per billion of the outstanding balance, per period.
    uint256 public constant RATE_SCALE = 1e9;
    uint256 internal constant MAX_PERIODS = 24;
    uint256 internal constant MAX_RATE_PPB = 100_000_000;
    uint256 internal constant MAX_FEE_BPS = 1_000;
    uint256 internal constant MAX_BAND_BPS = 300;
    uint256 public constant MAX_DOWN_BPS = 9_000;
    uint256 internal constant MAX_PERIOD = 366 days;
    uint256 internal constant SEQUENCER_GRACE = 1 hours;
    uint256 internal constant MONDAY_REOPEN = 1 hours;
    uint256 internal constant MAX_FEED_AGE = 25 hours;
    uint256 public constant FALLBACK_DELAY = 7 days;
    uint256 public constant FEED_DEAD_AGE = 30 days;
    /// @notice Most stocks in one basket.
    uint256 internal constant MAX_LEGS = 16;

    /// @dev EIP-712 domain: name "BasketBook", version "1", this chain and this contract.
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    /// @notice EIP-712 type of a signed quote.
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(address buyer,uint32 basket,uint128 principal,uint16 downBps,uint32 ratePpb,uint16 feeBps,uint16 periods,uint32 period,uint32 grace,uint64 expiry,uint256 nonce)"
    );

    // ------------------------------------------------------------------ types

    enum Status {
        None,
        Active,
        Repaid,
        Settled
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
        uint32 basket;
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

    struct Plan {
        address owner;
        Status status;
        uint16 periods;
        uint16 paid;
        uint32 ratePpb;
        address funder;
        uint32 period;
        uint32 grace;
        uint32 basket;
        uint64 start;
        uint128 balance;
        uint128 instalment;
        uint128 principal;
        uint128 down;
        uint128 fee;
        /// @dev Locked units of each stock, in the order of the basket's legs. Empty once the plan is closed.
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
    error MarketClosed();
    error BadPrice();
    error StalePrice(uint256 updatedAt);
    error SequencerDown();
    error UnspentUsdc();
    error ShortUnits();
    error NothingToClaim();
    error FallbackNotReady(uint256 planId, uint256 readyAt);
    error PriceLive(uint256 planId);
    error RenounceDisabled();

    // ------------------------------------------------------------------ events

    event BasketAdded(uint32 indexed basket, string name);
    event BasketLimitsSet(uint32 indexed basket, bool enabled, uint128 maxPrincipal, uint128 maxOpen);
    event TermsSet(Terms terms);
    event QuoteSignerSet(address indexed signer);
    event FunderSet(address indexed funder);
    event SequencerFeedSet(address indexed feed);
    event OracleRegistrySet(address indexed registry);
    event PlanOpened(uint256 indexed planId, address indexed owner, uint32 indexed basket, uint256 nonce, Plan plan);
    event Paid(
        uint256 indexed planId, address indexed payer, uint256 number, uint256 amount, uint256 interest, uint256 balance
    );
    event Repaid(uint256 indexed planId, uint128[] units);
    event Settled(
        uint256 indexed planId,
        address indexed caller,
        bool walkAway,
        uint256 value,
        uint256 owed,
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
    /// @notice Puts up the principal of every new plan (pulled with `transferFrom`) and receives its payments.
    address public funder;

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
        Terms memory terms_
    ) Ownable(owner_) {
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

    /// @notice Stop checking the sequencer uptime feed, for open plans too. One way.
    function disableSequencerCheck() external onlyOwner {
        _setSequencerFeed(address(0));
    }

    /// @notice Stop checking the oracle registry (the corporate-action pause), for open plans too. One way.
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

    /// @notice Disabled: a book without an admin could never be paused or have a basket switched off.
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

    /// @notice Open a plan from a signed quote: pay the down payment (plus any opening fee), and the whole basket
    ///         is bought with the funder's principal and locked for you. Each stock must fill within the basket's
    ///         price band of its oracle price, or the whole call reverts.
    /// @param q The quote; `q.buyer` must be the caller.
    /// @param sig `quoteSigner`'s EIP-712 signature over `q`.
    /// @param maxPay Most USDC you agree to pay today: the down payment plus the opening fee.
    function openPlan(Quote calldata q, bytes calldata sig, uint256 maxPay)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 planId)
    {
        return _openPlan(q, sig, maxPay);
    }

    /// @notice Pay the next instalment. Anyone may pay for any plan; paying early is allowed.
    /// @return amount USDC pulled from the caller.
    function pay(uint256 planId) external nonReentrant returns (uint256 amount) {
        return _pay(planId);
    }

    /// @notice Pay off the whole balance plus one period's interest now; the units become the owner's.
    /// @return amount USDC pulled from the caller.
    function payoff(uint256 planId) external nonReentrant returns (uint256 amount) {
        return _payoff(planId);
    }

    /// @notice Settle a plan in kind at the oracle prices. Anyone may call once an instalment is unpaid past its
    ///         grace period; the owner may call at any time. The funder takes the same share of every stock, worth
    ///         what it is owed in total. Reverts while any stock's corporate-action pause is on or its price is
    ///         not live.
    function settle(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        bool walkAway = msg.sender == p.owner;
        if (!walkAway) {
            uint256 at = defaultAt(planId);
            if (block.timestamp <= at) revert NotInDefault(planId, at);
        }
        uint256 value = _basketValue(p, true);
        uint256 b = p.balance;
        uint256 owed = b + Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        emit Settled(planId, msg.sender, walkAway, value, owed, _close(p, Status.Settled, owed, value));
    }

    /// @notice Settle a defaulted plan without a price, when a feed of its basket has stopped: every unit goes to
    ///         the funder. Needs the plan settleable for FALLBACK_DELAY, the market open, and a dead feed.
    function settleWithoutPrice(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        uint256 readyAt = defaultAt(planId) + FALLBACK_DELAY;
        if (block.timestamp <= readyAt) revert FallbackNotReady(planId, readyAt);
        if (marketClosed(block.timestamp)) revert MarketClosed();
        if (!feedDead(planId)) revert PriceLive(planId);

        uint256 b = p.balance;
        uint256 owed = b + Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        emit Settled(planId, msg.sender, false, 0, owed, _close(p, Status.Settled, owed, 0));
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
        // Every Quote field is a static type, so abi.encode lays them out exactly as EIP-712 encodeData does.
        return MessageHashUtils.toTypedDataHash(domainSeparator(), keccak256(abi.encode(QUOTE_TYPEHASH, q)));
    }

    /// @notice The EIP-712 domain separator, computed on each call so it follows the chain id.
    function domainSeparator() public view returns (bytes32) {
        return
            keccak256(
                abi.encode(DOMAIN_TYPEHASH, keccak256("BasketBook"), keccak256("1"), block.chainid, address(this))
            );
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
    ///         whole cent. The last instalment is the exact remainder.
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

    /// @notice Value in USDC of a plan's locked units at the current feed answers. Reverts while prices are not live.
    function valueNow(uint256 planId) external view returns (uint256) {
        return _basketValue(_plans[planId], false);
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

    /// @notice A feed's answer and update time, unchecked.
    function lastPriceUpdate(IAggregatorV3 feed) external view returns (int256 answer, uint256 updatedAt) {
        (, answer,, updatedAt,) = feed.latestRoundData();
    }

    /// @notice True when any feed of the plan's basket has stopped: it reverts, answers zero or less, reports a
    ///         future update, or has not updated for FEED_DEAD_AGE.
    function feedDead(uint256 planId) public view returns (bool) {
        Leg[] storage legs = _baskets[_plans[planId].basket].legs;
        for (uint256 i; i < legs.length; ++i) {
            try this.lastPriceUpdate(legs[i].feed) returns (int256 answer, uint256 updatedAt) {
                if (answer <= 0 || updatedAt > block.timestamp) return true;
                if (block.timestamp - updatedAt > FEED_DEAD_AGE) return true;
            } catch {
                return true;
            }
        }
        return false;
    }

    /// @notice True when US equity feeds are frozen: from Saturday 00:00 UTC to Monday 01:00 UTC, and during any
    ///         closure listed in the market calendar.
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
        _checkTerms(q, bk);

        uint256 down = quoteDown(q.principal, q.downBps);
        uint256 fee = quoteFee(q.principal, q.downBps, q.feeBps);
        if (down + fee > maxPay) revert PayTooHigh();

        uint256 open = openPrincipal[q.basket] + q.principal;
        if (open > bk.maxOpen) revert CapExceeded(q.basket, open, bk.maxOpen);
        openPrincipal[q.basket] = open;

        address f = funder;
        usdc.safeTransferFrom(f, address(this), q.principal);
        usdc.safeTransferFrom(msg.sender, address(this), down + fee);
        if (fee != 0) claimable[f][address(usdc)] += fee;

        planId = ++planCount;
        Plan storage p = _plans[planId];
        p.owner = msg.sender;
        p.status = Status.Active;
        p.periods = q.periods;
        p.ratePpb = q.ratePpb;
        p.funder = f;
        p.period = q.period;
        p.grace = q.grace;
        p.basket = q.basket;
        p.start = uint64(block.timestamp);
        p.balance = q.principal;
        p.instalment = _u128(instalmentFor(q.principal, q.ratePpb, q.periods));
        p.principal = q.principal;
        p.down = _u128(down);
        p.fee = _u128(fee);
        _buyLegs(p, bk, q.principal + down);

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

    /// @dev The basket's own limits, the owner's envelope, and the underwater check:
    ///      principal * (1 + rate) <= notional * (1 - band), with notional = principal / (1 - down).
    function _checkTerms(Quote calldata q, Basket storage bk) internal view {
        if (!bk.enabled) revert BasketNotEnabled(q.basket);
        Terms memory t = _terms;
        if (
            q.principal < 10 ** uint256(usdcDecimals) || q.principal > bk.maxPrincipal || q.downBps < bk.minDownBps
                || q.downBps > MAX_DOWN_BPS || q.periods < t.minPeriods || q.periods > t.maxPeriods
                || q.period < t.minPeriod || q.period > t.maxPeriod || q.grace < t.minGrace || q.grace > t.maxGrace
                || q.grace > q.period || q.ratePpb < t.minRatePpb || q.ratePpb > t.maxRatePpb || q.feeBps > t.maxFeeBps
        ) revert BadTerms();
        if ((RATE_SCALE + q.ratePpb) * (BPS - q.downBps) > RATE_SCALE * (BPS - bk.bandBps)) revert BadTerms();
    }

    /// @dev Split `notional` by the basket's weights (the last stock takes the remainder, so every cent is spent)
    ///      and buy each stock within the price band of its oracle price.
    function _buyLegs(Plan storage p, Basket storage bk, uint256 notional) internal {
        _checkLive();
        uint256 n = bk.legs.length;
        uint256 left = notional;
        uint256 band = bk.bandBps;
        uint256 maxAge = bk.maxFeedAge;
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
        p.paid = uint16(number);
        claimable[p.funder][address(usdc)] += amount;
        if (newBalance == 0) {
            _repay(planId, p);
        } else {
            p.balance = _u128(newBalance);
            openPrincipal[p.basket] -= principalPart;
        }

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, number, amount, interest, newBalance);
    }

    function _payoff(uint256 planId) internal returns (uint256 amount) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        uint256 b = p.balance;
        uint256 interest = Math.mulDiv(b, p.ratePpb, RATE_SCALE);
        amount = b + interest;
        claimable[p.funder][address(usdc)] += amount;
        _repay(planId, p);
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, uint256(p.paid), amount, interest, 0);
    }

    /// @dev The balance is paid: every unit is the owner's.
    function _repay(uint256 planId, Plan storage p) internal {
        uint128[] memory units = p.units;
        _close(p, Status.Repaid, 0, 1);
        emit Repaid(planId, units);
    }

    /// @dev Close a plan and credit its units: the funder gets the share `owed / value` of every stock, rounded up
    ///      (everything when `owed >= value`), and the owner the rest.
    function _close(Plan storage p, Status status, uint256 owed, uint256 value)
        internal
        returns (uint256[] memory toFunder)
    {
        Leg[] storage legs = _baskets[p.basket].legs;
        uint256 n = legs.length;
        toFunder = new uint256[](n);
        address f = p.funder;
        address o = p.owner;
        for (uint256 i; i < n; ++i) {
            uint256 units = p.units[i];
            uint256 share = owed >= value ? units : Math.mulDiv(units, owed, value, Math.Rounding.Ceil);
            address stock = legs[i].stock;
            if (share != 0) claimable[f][stock] += share;
            if (units != share) claimable[o][stock] += units - share;
            toFunder[i] = share;
        }
        openPrincipal[p.basket] -= p.balance;
        p.status = status;
        p.balance = 0;
        delete p.units;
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

    /// @dev USDC value of a plan's units at live prices. With `strict`, also reverts on a corporate-action pause.
    function _basketValue(Plan storage p, bool strict) internal view returns (uint256 value) {
        _checkLive();
        Basket storage bk = _baskets[p.basket];
        uint256 n = p.units.length;
        uint256 maxAge = bk.maxFeedAge;
        for (uint256 i; i < n; ++i) {
            Leg memory l = bk.legs[i];
            if (strict && _registryPaused(l.stock)) revert CorporateActionPause(l.stock);
            value += _valueOf(p.units[i], _answer(l.feed, maxAge), l.stockDecimals, l.feedDecimals);
        }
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

    /// @dev Market open and sequencer up: the conditions every price read needs.
    function _checkLive() internal view {
        if (marketClosed(block.timestamp)) revert MarketClosed();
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

    /// @dev Stock units -> USDC amount at `price`, rounded down.
    function _valueOf(uint256 units, uint256 price, uint8 sd, uint8 fd) internal view returns (uint256) {
        return Math.mulDiv(units, price * 10 ** uint256(usdcDecimals), 10 ** (uint256(sd) + fd));
    }

    function _u128(uint256 x) internal pure returns (uint128) {
        if (x > type(uint128).max) revert BadTerms();
        return uint128(x);
    }
}
