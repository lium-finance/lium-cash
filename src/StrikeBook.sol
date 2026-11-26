// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAggregatorV3} from "./interfaces/IAggregatorV3.sol";
import {IStockMarket} from "./interfaces/IStockMarket.sol";
import {IMarketCalendar} from "./interfaces/IMarketCalendar.sol";

/// @title StrikeBook
/// @notice Buy now, pay later for stock tokens, funded by autocallable-style notes.
///
///         A noteholder posts an offer: USDC principal, the down payment it requires, a rate per period and a number
///         of periods. The principal is held here until a buyer takes the offer.
///         A buyer takes it by paying the down payment. Principal plus down payment buys the stock at once, and the
///         units stay locked here.
///
///         - Each instalment (interest plus principal, amortising) is credited to the noteholder: the note's coupon.
///         - When the balance reaches zero, by instalments or an early payoff, the units are the buyer's.
///         - If an instalment is still unpaid after its grace period, anyone may settle the plan. The buyer may also
///           settle (walk away) at any time. Settlement splits the units at the oracle price: the noteholder takes
///           units worth what it is owed (all of them if they are worth less), and the buyer keeps the rest.
///           Nothing is ever sold on price.
///         - If the price feed cannot price a defaulted plan for FALLBACK_DELAY after it became settleable, anyone may
///           settle it without a price: every unit goes to the noteholder. The owner can avoid this at any time by
///           paying the missed instalment or paying off, neither of which needs a price.
///
///         The buyer's payoff is a call struck at the debt; the noteholder's is the debt minus a put at the same
///         strike: an autocallable whose strike steps down as the loan amortises and whose early redemption is the
///         buyer's payoff.
/// @dev All amounts owed to people are credited to `claimable` and pulled with `claim`, so a blocklisted address
///      cannot stop a plan. The owner (a Safe on mainnet) can list stocks, set bounds and pause new offers and
///      plans; pausing never stops paying, settling, cancelling or claiming.
///      Each offer copies its stock's market, feed, decimals, price band and feed age when it is created, and each
///      plan copies them from its offer, so later admin changes cannot redirect escrowed principal or reprice a
///      plan. The admin can still stop an offer from being taken by delisting its stock.
///      Offers must leave the position worth at least one period's debt at the worst fill the band allows, so no
///      plan starts underwater. Within the band the buyer's fill decides how many units the noteholder's principal
///      buys; on mainnet the market adapter must also guard against a manipulated pool (TWAP check).
///      Prices are read only while the market is open: outside the weekend window and outside every closure in the
///      market calendar. An unscheduled closure announced less than 48 hours ahead cannot be listed and falls back
///      to the 25-hour feed-age limit.
contract StrikeBook is Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ constants

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    /// @notice Most periods a plan can have.
    uint256 public constant MAX_PERIODS = 24;
    /// @notice Highest rate per period, in basis points (10% a period).
    uint256 public constant MAX_RATE_BPS = 1_000;
    /// @notice Widest price band allowed for buying at open, in basis points.
    uint256 public constant MAX_BAND_BPS = 300;
    /// @notice Highest down payment, in basis points of the position.
    uint256 public constant MAX_DOWN_BPS = 9_000;
    /// @notice Longest period.
    uint256 public constant MAX_PERIOD = 366 days;
    /// @notice After the sequencer comes back, prices are not trusted for this long.
    uint256 public constant SEQUENCER_GRACE = 1 hours;
    /// @notice The weekend closure ends this long after Monday 00:00 UTC.
    uint256 public constant MONDAY_REOPEN = 1 hours;
    /// @notice Longest feed age a stock may allow (the Coinbase equity feeds' heartbeat is 24 hours).
    uint256 public constant MAX_FEED_AGE = 25 hours;
    /// @notice How long a defaulted plan waits for a working price before it can be settled without one.
    uint256 public constant FALLBACK_DELAY = 7 days;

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
        uint128 maxPrincipal;
    }

    struct Offer {
        address maker;
        bool open;
        uint8 stockDecimals;
        uint8 feedDecimals;
        uint16 downBps;
        uint16 rateBps;
        uint16 periods;
        uint16 bandBps;
        uint32 period;
        uint32 grace;
        uint32 maxFeedAge;
        address stock;
        IAggregatorV3 feed;
        IStockMarket market;
        uint128 principal;
    }

    struct Plan {
        address owner;
        Status status;
        uint16 rateBps;
        uint16 periods;
        uint16 paid;
        uint32 period;
        uint32 grace;
        address noteholder;
        uint64 start;
        uint32 maxFeedAge;
        uint8 stockDecimals;
        uint8 feedDecimals;
        address stock;
        IAggregatorV3 feed;
        uint128 units;
        uint128 balance;
        uint128 instalment;
        uint128 principal;
        uint128 down;
        uint128 startPrice;
        uint256 offerId;
    }

    // ------------------------------------------------------------------ errors

    error ZeroAddress();
    error StockNotEnabled(address stock);
    error BadConfig();
    error BadTerms();
    error OfferNotOpen(uint256 offerId);
    error NotMaker(uint256 offerId);
    error DownTooHigh(uint256 down, uint256 maxDown);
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

    event StockSet(
        address indexed stock,
        bool enabled,
        address feed,
        address market,
        uint32 maxFeedAge,
        uint16 minDownBps,
        uint16 bandBps,
        uint128 maxPrincipal
    );
    event BoundsSet(uint32 minPeriod, uint32 minGrace);
    event OfferCreated(uint256 indexed offerId, address indexed maker, address indexed stock, Offer offer);
    event OfferCancelled(uint256 indexed offerId);
    event PlanOpened(uint256 indexed planId, uint256 indexed offerId, address indexed owner, Plan plan);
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
        uint256 unitsToNoteholder,
        uint256 unitsToOwner
    );
    event Claimed(address indexed account, address indexed token, address to, uint256 amount);

    // ------------------------------------------------------------------ state

    /// @notice USDC (or the test dollar on a testnet).
    IERC20 public immutable usdc;
    /// @notice Decimals of `usdc`.
    uint8 public immutable usdcDecimals;
    /// @notice Chainlink L2 sequencer uptime feed; zero skips the check (testnets).
    IAggregatorV3 public immutable sequencerFeed;
    /// @notice Listed exchange holidays and early closes, treated like the weekend; zero skips the check.
    IMarketCalendar public immutable calendar;

    /// @notice Shortest period an offer may use.
    uint32 public minPeriod;
    /// @notice Shortest grace an offer may use.
    uint32 public minGrace;

    mapping(address stock => StockConfig) internal _stocks;
    mapping(uint256 offerId => Offer) internal _offers;
    mapping(uint256 planId => Plan) internal _plans;
    /// @notice Amounts each account can pull, per token.
    mapping(address account => mapping(address token => uint256)) public claimable;

    /// @notice Number of offers created; ids start at 1.
    uint256 public offerCount;
    /// @notice Number of plans opened; ids start at 1.
    uint256 public planCount;

    /// @param usdc_ The dollar token plans are paid in.
    /// @param sequencerFeed_ The L2 sequencer uptime feed, or zero to skip the check.
    /// @param calendar_ The market calendar, or zero to rely on the weekend window and feed age only.
    /// @param owner_ Admin (a Safe on mainnet).
    /// @param minPeriod_ Shortest period an offer may use.
    /// @param minGrace_ Shortest grace an offer may use.
    constructor(
        address usdc_,
        address sequencerFeed_,
        address calendar_,
        address owner_,
        uint32 minPeriod_,
        uint32 minGrace_
    ) Ownable(owner_) {
        if (usdc_ == address(0)) revert ZeroAddress();
        usdc = IERC20(usdc_);
        usdcDecimals = IERC20Metadata(usdc_).decimals();
        sequencerFeed = IAggregatorV3(sequencerFeed_);
        if (calendar_ != address(0)) {
            // The address is immutable: refuse anything that cannot answer, or every priced call would revert forever.
            if (calendar_.code.length == 0) revert BadConfig();
            IMarketCalendar(calendar_).isClosed(block.timestamp);
        }
        calendar = IMarketCalendar(calendar_);
        _setBounds(minPeriod_, minGrace_);
    }

    // ------------------------------------------------------------------ admin

    /// @notice List or update a stock. Affects new offers and new plans only.
    function setStock(
        address stock,
        bool enabled,
        address feed,
        address market,
        uint32 maxFeedAge,
        uint16 minDownBps,
        uint16 bandBps,
        uint128 maxPrincipal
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
        if (sd > 18 || fd > 18 || usdcDecimals > 18) revert BadConfig();
        _stocks[stock] = StockConfig({
            enabled: enabled,
            stockDecimals: sd,
            feedDecimals: fd,
            minDownBps: minDownBps,
            bandBps: bandBps,
            maxFeedAge: maxFeedAge,
            feed: IAggregatorV3(feed),
            market: IStockMarket(market),
            maxPrincipal: maxPrincipal
        });
        emit StockSet(stock, enabled, feed, market, maxFeedAge, minDownBps, bandBps, maxPrincipal);
    }

    /// @notice Set the shortest period and grace new offers may use.
    function setBounds(uint32 minPeriod_, uint32 minGrace_) external onlyOwner {
        _setBounds(minPeriod_, minGrace_);
    }

    /// @notice Stop new offers and new plans. Paying, settling, cancelling and claiming keep working.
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

    function _setBounds(uint32 minPeriod_, uint32 minGrace_) internal {
        if (minPeriod_ == 0 || minPeriod_ > MAX_PERIOD || minGrace_ > minPeriod_) revert BadConfig();
        minPeriod = minPeriod_;
        minGrace = minGrace_;
        emit BoundsSet(minPeriod_, minGrace_);
    }

    // ------------------------------------------------------------------ noteholder side

    /// @notice Post a funding offer and lock its principal here until a buyer takes it or you cancel it.
    /// @param stock Stock token the plan will buy.
    /// @param principal USDC the note lends.
    /// @param downBps Down payment the buyer must pay, as basis points of the whole position.
    /// @param rateBps Interest per period, basis points of the outstanding balance.
    /// @param periods Number of instalments.
    /// @param period Seconds between due dates.
    /// @param grace Seconds after a due date before the plan can be settled.
    function createOffer(
        address stock,
        uint128 principal,
        uint16 downBps,
        uint16 rateBps,
        uint16 periods,
        uint32 period,
        uint32 grace
    ) external nonReentrant whenNotPaused returns (uint256 offerId) {
        StockConfig storage c = _stocks[stock];
        if (!c.enabled) revert StockNotEnabled(stock);
        if (
            principal < 10 ** uint256(usdcDecimals) || principal > c.maxPrincipal || downBps < c.minDownBps
                || downBps > MAX_DOWN_BPS || rateBps > MAX_RATE_BPS || periods == 0 || periods > MAX_PERIODS
                || period < minPeriod || period > MAX_PERIOD || grace < minGrace || grace > period
        ) revert BadTerms();
        // One period's debt must stay covered at the worst fill the band allows:
        // principal * (1 + rate) <= notional * (1 - band), with notional = principal / (1 - down).
        if ((BPS + rateBps) * (BPS - downBps) > BPS * (BPS - c.bandBps)) revert BadTerms();

        offerId = ++offerCount;
        Offer storage o = _offers[offerId];
        o.maker = msg.sender;
        o.open = true;
        o.stockDecimals = c.stockDecimals;
        o.feedDecimals = c.feedDecimals;
        o.downBps = downBps;
        o.rateBps = rateBps;
        o.periods = periods;
        o.bandBps = c.bandBps;
        o.period = period;
        o.grace = grace;
        o.maxFeedAge = c.maxFeedAge;
        o.stock = stock;
        o.feed = c.feed;
        o.market = c.market;
        o.principal = principal;
        usdc.safeTransferFrom(msg.sender, address(this), principal);
        emit OfferCreated(offerId, msg.sender, stock, o);
    }

    /// @notice Take back the principal of an offer nobody has taken.
    function cancelOffer(uint256 offerId) external nonReentrant {
        Offer storage o = _offers[offerId];
        if (!o.open) revert OfferNotOpen(offerId);
        if (o.maker != msg.sender) revert NotMaker(offerId);
        o.open = false;
        usdc.safeTransfer(msg.sender, o.principal);
        emit OfferCancelled(offerId);
    }

    // ------------------------------------------------------------------ buyer side

    /// @notice Take an offer: pay the down payment, and the whole position is bought and locked for you.
    /// @param offerId The offer to take.
    /// @param maxDown Most USDC you agree to pay as the down payment.
    /// @param minUnits Fewest stock units you accept (your own slippage limit; the price band also applies).
    function openPlan(uint256 offerId, uint256 maxDown, uint256 minUnits)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 planId)
    {
        Offer storage o = _offers[offerId];
        if (!o.open) revert OfferNotOpen(offerId);
        if (!_stocks[o.stock].enabled) revert StockNotEnabled(o.stock);
        o.open = false;

        uint256 principal = o.principal;
        uint256 down = quoteDown(principal, o.downBps);
        if (down > maxDown) revert DownTooHigh(down, maxDown);
        uint256 notional = principal + down;

        // Everything below comes from the offer's own copy of the stock's settings.
        uint256 price = _price(o.feed, o.maxFeedAge);
        uint256 fair = _unitsFor(notional, price, o.stockDecimals, o.feedDecimals, Math.Rounding.Floor);
        uint256 minOut = fair * (BPS - o.bandBps) / BPS;
        if (minUnits > minOut) minOut = minUnits;

        usdc.safeTransferFrom(msg.sender, address(this), down);
        uint256 units = _buy(o.stock, o.market, notional, minOut);

        planId = ++planCount;
        Plan storage p = _plans[planId];
        p.owner = msg.sender;
        p.status = Status.Active;
        p.rateBps = o.rateBps;
        p.periods = o.periods;
        p.period = o.period;
        p.grace = o.grace;
        p.noteholder = o.maker;
        p.start = uint64(block.timestamp);
        p.maxFeedAge = o.maxFeedAge;
        p.stockDecimals = o.stockDecimals;
        p.feedDecimals = o.feedDecimals;
        p.stock = o.stock;
        p.feed = o.feed;
        p.units = _u128(units);
        p.balance = _u128(principal);
        p.instalment = _u128(instalmentFor(principal, o.rateBps, o.periods));
        p.principal = _u128(principal);
        p.down = _u128(down);
        p.startPrice = _u128(price);
        p.offerId = offerId;

        emit PlanOpened(planId, offerId, msg.sender, p);
    }

    /// @notice Pay the next instalment. Anyone may pay for any plan; paying early is allowed.
    /// @return amount USDC pulled from the caller.
    function pay(uint256 planId) external nonReentrant returns (uint256 amount) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);

        uint256 b = p.balance;
        uint256 interest = Math.mulDiv(b, p.rateBps, BPS);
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
        claimable[p.noteholder][address(usdc)] += amount;
        if (newBalance == 0) _repay(planId, p);

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, number, amount, interest, newBalance);
    }

    /// @notice Pay off the whole balance plus one period's interest now; the units become the owner's.
    /// @return amount USDC pulled from the caller.
    function payoff(uint256 planId) external nonReentrant returns (uint256 amount) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        uint256 b = p.balance;
        uint256 interest = Math.mulDiv(b, p.rateBps, BPS);
        amount = b + interest;
        p.balance = 0;
        claimable[p.noteholder][address(usdc)] += amount;
        _repay(planId, p);
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Paid(planId, msg.sender, uint256(p.paid), amount, interest, 0);
    }

    /// @notice Settle a plan in kind at the oracle price. Anyone may call once an instalment is unpaid past its
    ///         grace period; the owner may call at any time (walk away, or close early in kind).
    function settle(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        bool walkAway = msg.sender == p.owner;
        if (!walkAway) {
            uint256 at = defaultAt(planId);
            if (block.timestamp <= at) revert NotInDefault(planId, at);
        }

        uint256 b = p.balance;
        uint256 owed = b + Math.mulDiv(b, p.rateBps, BPS);
        uint256 price = _price(p.feed, p.maxFeedAge);
        uint256 units = p.units;
        uint256 toNote = _unitsFor(owed, price, p.stockDecimals, p.feedDecimals, Math.Rounding.Ceil);
        if (toNote > units) toNote = units;
        uint256 toOwner = units - toNote;

        p.status = Status.Settled;
        p.units = 0;
        p.balance = 0;
        if (toNote != 0) claimable[p.noteholder][p.stock] += toNote;
        if (toOwner != 0) claimable[p.owner][p.stock] += toOwner;
        emit Settled(planId, msg.sender, walkAway, price, owed, toNote, toOwner);
    }

    /// @notice Settle a defaulted plan without a price, when the feed has failed for FALLBACK_DELAY after the plan
    ///         became settleable: every unit goes to the noteholder. Reverts while the normal `settle` could price
    ///         it, and during the weekend closure (when a missing price is expected).
    function settleWithoutPrice(uint256 planId) external nonReentrant {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) revert NotActive(planId);
        uint256 readyAt = defaultAt(planId) + FALLBACK_DELAY;
        if (block.timestamp <= readyAt) revert FallbackNotReady(planId, readyAt);
        if (marketClosed(block.timestamp)) revert MarketClosed();
        try this.valueNow(planId) returns (uint256) {
            revert PriceLive(planId);
        } catch {}

        uint256 b = p.balance;
        uint256 owed = b + Math.mulDiv(b, p.rateBps, BPS);
        uint256 units = p.units;
        p.status = Status.Settled;
        p.units = 0;
        p.balance = 0;
        claimable[p.noteholder][p.stock] += units;
        emit Settled(planId, msg.sender, false, 0, owed, units, 0);
    }

    /// @notice Pull what you are owed in `token` (USDC or a stock) to `to`.
    function claim(address token, address to) external nonReentrant returns (uint256 amount) {
        if (to == address(0)) revert ZeroAddress();
        amount = claimable[msg.sender][token];
        if (amount == 0) revert NothingToClaim();
        claimable[msg.sender][token] = 0;
        IERC20(token).safeTransfer(to, amount);
        emit Claimed(msg.sender, token, to, amount);
    }

    // ------------------------------------------------------------------ views

    function stockConfig(address stock) external view returns (StockConfig memory) {
        return _stocks[stock];
    }

    function getOffer(uint256 offerId) external view returns (Offer memory) {
        return _offers[offerId];
    }

    function getPlan(uint256 planId) external view returns (Plan memory) {
        return _plans[planId];
    }

    /// @notice Down payment for `principal` at `downBps` of the whole position, rounded up.
    function quoteDown(uint256 principal, uint256 downBps) public pure returns (uint256) {
        return Math.mulDiv(principal, downBps, BPS - downBps, Math.Rounding.Ceil);
    }

    /// @notice Level instalment that repays `principal` over `periods` at `rateBps` per period, rounded up.
    ///         The last instalment is the exact remainder, so rounding never leaves a balance behind.
    function instalmentFor(uint256 principal, uint256 rateBps, uint256 periods) public pure returns (uint256) {
        if (rateBps == 0) return Math.ceilDiv(principal, periods);
        uint256 r = rateBps * 1e14; // basis points to WAD
        uint256 growth = WAD;
        for (uint256 i; i < periods; ++i) {
            growth = Math.mulDiv(growth, WAD + r, WAD);
        }
        return Math.mulDiv(principal, Math.mulDiv(r, growth, WAD), growth - WAD, Math.Rounding.Ceil);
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

    /// @notice What the noteholder is owed if the plan settles now: balance plus one period's interest.
    function owedNow(uint256 planId) external view returns (uint256) {
        Plan storage p = _plans[planId];
        if (p.status != Status.Active) return 0;
        return uint256(p.balance) + Math.mulDiv(p.balance, p.rateBps, BPS);
    }

    /// @notice Value in USDC of a plan's locked units at the current feed answer. Reverts while prices are not live.
    function valueNow(uint256 planId) external view returns (uint256) {
        Plan storage p = _plans[planId];
        uint256 price = _price(p.feed, p.maxFeedAge);
        return _valueOf(p.units, price, p.stockDecimals, p.feedDecimals);
    }

    /// @notice True when US equity feeds are frozen: from Saturday 00:00 UTC to Monday 01:00 UTC, and during any
    ///         closure listed in the market calendar (exchange holidays and early closes).
    function marketClosed(uint256 t) public view returns (bool) {
        uint256 weekday = (t / 1 days + 3) % 7; // Monday = 0; 1 Jan 1970 was a Thursday
        if (weekday == 5 || weekday == 6) return true;
        if (weekday == 0 && t % 1 days < MONDAY_REOPEN) return true;
        return address(calendar) != address(0) && calendar.isClosed(t);
    }

    // ------------------------------------------------------------------ internal

    function _repay(uint256 planId, Plan storage p) internal {
        uint256 units = p.units;
        p.status = Status.Repaid;
        p.units = 0;
        claimable[p.owner][p.stock] += units;
        emit Repaid(planId, units);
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
