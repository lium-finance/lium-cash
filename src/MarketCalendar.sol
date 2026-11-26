// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IMarketCalendar} from "./interfaces/IMarketCalendar.sol";

/// @title MarketCalendar
/// @notice Scheduled US equity market closures (exchange holidays and early closes), for contracts that must not
///         price a stock token while its Chainlink feed is frozen but still younger than its 25-hour limit.
///         Weekends are not listed here; StrikeBook covers them with its own fixed window.
/// @dev The owner (the admin Safe) lists closures [start, end) in UTC. Rules that bound what a wrong or hostile
///      owner can do:
///      - every closure starts at least NOTICE after the transaction that lists it, so users see it coming;
///      - a closure lasts at most MAX_CLOSURE and must be at least MIN_GAP away from every other live closure, so
///        with the weekend window the market is never shut for more than about 4.5 days in a row;
///      - closures starting in one BUDGET_PERIOD (365-day buckets counted from the Unix epoch) add up to at most
///        MAX_CLOSED_PER_PERIOD, so the market can never be held shut. NYSE needs about 12 days a year.
///      Removing a closure is allowed at any time (it only reopens the market); removing one that has not started
///      returns its time to the budget. Lookup reads the closures listed under the UTC day of `t` (at most
///      MAX_PER_DAY), so gas does not grow with history.
contract MarketCalendar is IMarketCalendar, Ownable2Step {
    /// @notice A closure must start at least this long after the transaction that lists it.
    uint256 public constant NOTICE = 48 hours;
    /// @notice Longest closure.
    uint256 public constant MAX_CLOSURE = 2 days;
    /// @notice Length of a budget bucket.
    uint256 public constant BUDGET_PERIOD = 365 days;
    /// @notice Most closed time that closures starting in one bucket may add up to.
    uint256 public constant MAX_CLOSED_PER_PERIOD = 21 days;
    /// @notice Least open time between two closures (Thanksgiving to the next day's early close is 17 hours).
    uint256 public constant MIN_GAP = 12 hours;
    /// @notice Most live closures touching one UTC day: a hard bound; with MIN_GAP at most 2 can.
    uint256 public constant MAX_PER_DAY = 4;

    struct Closure {
        uint64 start;
        uint64 end;
        bool removed;
    }

    Closure[] internal _closures;
    mapping(uint256 day => uint256[] ids) internal _dayIds;
    /// @notice Closed time already listed per budget bucket.
    mapping(uint256 period => uint256) public closedIn;

    error BadClosure(uint64 start, uint64 end);
    error TooSoon(uint64 start, uint256 earliest);
    error Overlaps(uint256 otherId);
    error TooClose(uint256 otherId);
    error BudgetExceeded(uint256 period, uint256 wouldBe);
    error DayFull(uint256 day);
    error UnknownClosure(uint256 id);
    error LengthMismatch();
    error RenounceDisabled();

    event ClosureAdded(uint256 indexed id, uint64 start, uint64 end);
    event ClosureRemoved(uint256 indexed id);

    constructor(address owner_) Ownable(owner_) {}

    /// @notice List one closure [start, end).
    function addClosure(uint64 start, uint64 end) external onlyOwner returns (uint256 id) {
        return _add(start, end);
    }

    /// @notice List several closures in one transaction; the whole batch reverts if any entry is invalid.
    function addClosures(uint64[] calldata starts, uint64[] calldata ends) external onlyOwner {
        if (starts.length != ends.length) revert LengthMismatch();
        for (uint256 i; i < starts.length; ++i) {
            _add(starts[i], ends[i]);
        }
    }

    /// @notice Remove a closure. It reopens the market for that time.
    function removeClosure(uint256 id) external onlyOwner {
        if (id >= _closures.length || _closures[id].removed) revert UnknownClosure(id);
        Closure storage c = _closures[id];
        c.removed = true;
        if (c.start > block.timestamp) closedIn[c.start / BUDGET_PERIOD] -= c.end - c.start;
        uint256 lastDay = (uint256(c.end) - 1) / 1 days;
        for (uint256 day = c.start / 1 days; day <= lastDay; ++day) {
            uint256[] storage ids = _dayIds[day];
            for (uint256 k; k < ids.length; ++k) {
                if (ids[k] == id) {
                    ids[k] = ids[ids.length - 1];
                    ids.pop();
                    break;
                }
            }
        }
        emit ClosureRemoved(id);
    }

    /// @inheritdoc IMarketCalendar
    function isClosed(uint256 t) external view returns (bool) {
        uint256[] storage ids = _dayIds[t / 1 days];
        for (uint256 k; k < ids.length; ++k) {
            Closure storage c = _closures[ids[k]];
            if (c.start <= t && t < c.end) return true;
        }
        return false;
    }

    function closureCount() external view returns (uint256) {
        return _closures.length;
    }

    function getClosure(uint256 id) external view returns (Closure memory) {
        return _closures[id];
    }

    /// @notice Disabled: without an owner no future holiday could be listed.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function _add(uint64 start, uint64 end) internal returns (uint256 id) {
        if (start >= end || end - start > MAX_CLOSURE) revert BadClosure(start, end);
        uint256 earliest = block.timestamp + NOTICE;
        if (start < earliest) revert TooSoon(start, earliest);

        uint256 period = start / BUDGET_PERIOD;
        uint256 wouldBe = closedIn[period] + (end - start);
        if (wouldBe > MAX_CLOSED_PER_PERIOD) revert BudgetExceeded(period, wouldBe);

        uint256 firstDay = start / 1 days;
        uint256 lastDay = (uint256(end) - 1) / 1 days;
        // Neighbours within MIN_GAP can sit on the days just before and after: check those too.
        for (uint256 day = (start - MIN_GAP) / 1 days; day <= (uint256(end) - 1 + MIN_GAP) / 1 days; ++day) {
            uint256[] storage ids = _dayIds[day];
            if (day >= firstDay && day <= lastDay && ids.length >= MAX_PER_DAY) revert DayFull(day);
            for (uint256 k; k < ids.length; ++k) {
                Closure storage o = _closures[ids[k]];
                if (start < o.end && o.start < end) revert Overlaps(ids[k]);
                if (start < uint256(o.end) + MIN_GAP && o.start < uint256(end) + MIN_GAP) revert TooClose(ids[k]);
            }
        }

        id = _closures.length;
        _closures.push(Closure({start: start, end: end, removed: false}));
        closedIn[period] = wouldBe;
        for (uint256 day = firstDay; day <= lastDay; ++day) {
            _dayIds[day].push(id);
        }
        emit ClosureAdded(id, start, end);
    }
}
