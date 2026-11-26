// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";
import {IStockMarket} from "../interfaces/IStockMarket.sol";
import {TestStock} from "./TestStock.sol";

/// @title OracleMarket
/// @notice Test venue for Base Sepolia: sells and buys back test stock at its test feed's price, minting and
///         burning the stock. Stands in for the Aero pools a mainnet deployment would use. tUSDC (6 decimals),
///         stock and feed 8 decimals.
contract OracleMarket is IStockMarket, Ownable {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    mapping(address stock => IAggregatorV3) public feedOf;

    error UnknownStock(address stock);
    error BadPrice();
    error ShortOut(uint256 out, uint256 minOut);

    event StockListed(address indexed stock, address feed);
    event Bought(address indexed buyer, address indexed stock, uint256 usdcIn, uint256 units, address recipient);
    event Sold(address indexed seller, address indexed stock, uint256 units, uint256 usdcOut, address recipient);

    constructor(address usdc_, address owner_) Ownable(owner_) {
        usdc = IERC20(usdc_);
    }

    function list(address stock, address feed) external onlyOwner {
        feedOf[stock] = IAggregatorV3(feed);
        emit StockListed(stock, feed);
    }

    /// @inheritdoc IStockMarket
    function buy(address stock, uint256 usdcIn, uint256 minUnits, address recipient)
        external
        returns (uint256 units)
    {
        units = Math.mulDiv(usdcIn, 1e10, _price(stock)); // 6 + 8 + 8 decimals
        if (units < minUnits) revert ShortOut(units, minUnits);
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        TestStock(stock).mint(recipient, units);
        emit Bought(msg.sender, stock, usdcIn, units, recipient);
    }

    /// @notice Sell test stock back at the feed price, paid from the market's own tUSDC.
    function sell(address stock, uint256 units, uint256 minUsdc, address recipient) external returns (uint256 out) {
        out = Math.mulDiv(units, _price(stock), 1e10);
        if (out < minUsdc) revert ShortOut(out, minUsdc);
        TestStock(stock).burn(msg.sender, units);
        usdc.safeTransfer(recipient, out);
        emit Sold(msg.sender, stock, units, out, recipient);
    }

    function _price(address stock) internal view returns (uint256) {
        IAggregatorV3 feed = feedOf[stock];
        if (address(feed) == address(0)) revert UnknownStock(stock);
        (, int256 answer,,,) = feed.latestRoundData();
        if (answer <= 0) revert BadPrice();
        return uint256(answer);
    }
}
