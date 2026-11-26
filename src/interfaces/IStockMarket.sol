// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Where StrikeBook buys stock tokens when a plan opens.
/// @dev The market pulls exactly `usdcIn` USDC from the caller (after the caller's approval) and sends at least
///      `minUnits` stock units to `recipient`, or reverts. StrikeBook measures both balances itself and does not
///      trust the returned value.
interface IStockMarket {
    function buy(address stock, uint256 usdcIn, uint256 minUnits, address recipient) external returns (uint256 units);
}
