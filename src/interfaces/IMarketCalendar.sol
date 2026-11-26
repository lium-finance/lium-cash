// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Scheduled market closures (exchange holidays and early closes).
interface IMarketCalendar {
    /// @notice True when `t` falls inside a listed closure.
    function isClosed(uint256 t) external view returns (bool);
}
