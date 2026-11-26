// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Aero Slipstream swap router on Base (0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418).
/// @dev Interface definitions only, as in LIUM Own; Aero's protocol source is not copied.
interface ISlipstreamRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);

    function factory() external view returns (address);
}

/// @notice Aero Slipstream pool factory (0x9CB220581b91b0C83223012FE69688b92aD07a76 on Base).
interface ICLFactory {
    /// @notice The canonical pool for the pair and tick spacing, in either token order; address(0) if none.
    function getPool(address tokenA, address tokenB, int24 tickSpacing) external view returns (address);
}

/// @notice Aero Slipstream concentrated-liquidity pool.
/// @dev A pool writes at most one oracle observation per block timestamp (LIUM Own TWAP spike, 16 Nov 2026).
interface ISlipstreamPool {
    function token0() external view returns (address);

    function token1() external view returns (address);

    function tickSpacing() external view returns (int24);

    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            bool unlocked
        );

    function observations(uint256 index)
        external
        view
        returns (
            uint32 blockTimestamp,
            int56 tickCumulative,
            uint160 secondsPerLiquidityCumulativeX128,
            bool initialized
        );

    /// @notice Reverts "OLD" when a requested time is older than the oldest stored observation.
    function observe(uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

/// @notice Coinbase OracleRegistry on Base (0x3f3E8cf41cdd3b1D118c16471aB0113DfDDd5CaD).
interface IOracleRegistry {
    /// @return multiplier The token's multiplier, 18 decimals (dividends and splits).
    /// @return paused True while a corporate action is being applied.
    function getOracleParams(address token) external view returns (uint256 multiplier, bool paused);
}

/// @notice The part of a Coinbase B20 stock token read here. B20 tokens also implement ERC-20.
interface IB20 {
    /// @notice True when the given action is paused. Action 0 is transfers.
    function isPaused(uint8 action) external view returns (bool);
}
