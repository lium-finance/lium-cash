// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IStockMarket} from "./interfaces/IStockMarket.sol";
import {
    ICLFactory, ISlipstreamPool, ISlipstreamRouter, IOracleRegistry, IB20
} from "./interfaces/IAero.sol";

/// @title AeroMarket
/// @notice StrikeBook's market on Base mainnet: buys Coinbase stock tokens with USDC through Aero Slipstream pools.
///
///         Before every buy it refuses:
///         - a stock whose Coinbase corporate-action pause is on, or whose transfers are paused;
///         - a pool whose price already moved in this second (an earlier swap in the same block, or a block with the
///           same timestamp), which stops a same-second sandwich;
///         - a pool whose spot price makes the stock more than MAX_TWAP_DEVIATION_TICKS dearer than its
///           TWAP_WINDOW average. A spot cheaper than the average never fails (buy side only).
///         The swap must deliver at least `minUnits`, which StrikeBook sets from the Chainlink price and its band.
///
/// @dev No admin and no funds between calls. Routes are fixed at deployment: each must be the Aero factory's
///      canonical pool for (USDC, stock, tickSpacing) with at least MIN_CARDINALITY stored observations, so the
///      TWAP read cannot be made to fail (LIUM Own TWAP spike, 16 Nov 2026). A new stock needs a new deployment.
///      Checks and window follow LIUM Own's PriceGuard (300 s, 50 ticks), which was fork-tested on these pools.
///      Within the limits the buyer's own fill can still lose a few basis points to a sandwich across blocks; the
///      residual measured in the spike was 0.36% to 0.54% of the amount at the 50-tick edge. On 26 Nov 2026 a
///      150,000 USDC buy moved the NVDAc pool 49 ticks. The same-second rule also lets anyone make a buy revert for
///      one block by moving the pool first (a griefing cost to them, no loss to anyone).
contract AeroMarket is IStockMarket, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice TWAP window in seconds.
    uint32 public constant TWAP_WINDOW = 300;
    /// @notice Largest allowed gap, in ticks (about 0.5%), by which the spot can make the stock dearer than the TWAP.
    int24 public constant MAX_TWAP_DEVIATION_TICKS = 50;
    /// @notice Fewest stored observations a route's pool must have (one per second of the window, plus one).
    uint16 public constant MIN_CARDINALITY = 301;
    /// @dev B20 action id for transfers.
    uint8 internal constant TRANSFER_ACTION = 0;

    struct Route {
        address pool;
        int24 tickSpacing;
        bool usdcIsToken0;
    }

    /// @notice USDC.
    IERC20 public immutable usdc;
    /// @notice Aero Slipstream swap router.
    ISlipstreamRouter public immutable router;
    /// @notice Coinbase OracleRegistry (corporate-action pause).
    IOracleRegistry public immutable oracleRegistry;

    mapping(address stock => Route) internal _routes;

    error ZeroAddress();
    error LengthMismatch();
    error NoPool(address stock, int24 tickSpacing);
    error BadPool(address stock, address pool);
    error LowCardinality(address pool, uint16 cardinality);
    error DuplicateRoute(address stock);
    error UnknownStock(address stock);
    error ZeroAmount();
    error CorporateActionPause(address stock);
    error TransfersPaused(address stock);
    error PoolBusy(address pool);
    error PoolMoved(address pool, int256 spotTick, int256 twapTick);
    error UnspentUsdc(uint256 left);
    error ShortReceived(uint256 units, uint256 minUnits);

    event RouteSet(address indexed stock, address indexed pool, int24 tickSpacing, bool usdcIsToken0);
    event Bought(address indexed caller, address indexed recipient, address indexed stock, uint256 usdcIn, uint256 units);

    /// @param usdc_ USDC.
    /// @param router_ Aero Slipstream swap router; its factory is used to check every pool.
    /// @param oracleRegistry_ Coinbase OracleRegistry.
    /// @param stocks Stock tokens to route.
    /// @param tickSpacings Tick spacing of each stock's USDC pool.
    constructor(
        address usdc_,
        address router_,
        address oracleRegistry_,
        address[] memory stocks,
        int24[] memory tickSpacings
    ) {
        if (usdc_ == address(0) || router_ == address(0) || oracleRegistry_ == address(0)) revert ZeroAddress();
        if (stocks.length != tickSpacings.length) revert LengthMismatch();
        usdc = IERC20(usdc_);
        router = ISlipstreamRouter(router_);
        oracleRegistry = IOracleRegistry(oracleRegistry_);
        ICLFactory factory = ICLFactory(ISlipstreamRouter(router_).factory());

        for (uint256 i; i < stocks.length; ++i) {
            address stock = stocks[i];
            int24 ts = tickSpacings[i];
            if (stock == address(0)) revert ZeroAddress();
            if (_routes[stock].pool != address(0)) revert DuplicateRoute(stock);
            address pool = factory.getPool(usdc_, stock, ts);
            if (pool == address(0)) revert NoPool(stock, ts);
            ISlipstreamPool p = ISlipstreamPool(pool);
            address t0 = p.token0();
            address t1 = p.token1();
            bool usdcIsToken0 = t0 == usdc_;
            if (!(usdcIsToken0 ? t1 == stock : (t0 == stock && t1 == usdc_)) || p.tickSpacing() != ts) {
                revert BadPool(stock, pool);
            }
            (,,, uint16 cardinality,,) = p.slot0();
            if (cardinality < MIN_CARDINALITY) revert LowCardinality(pool, cardinality);
            _routes[stock] = Route({pool: pool, tickSpacing: ts, usdcIsToken0: usdcIsToken0});
            emit RouteSet(stock, pool, ts, usdcIsToken0);
        }
    }

    /// @notice The route for `stock`; pool is zero when the stock is not routed.
    function routeOf(address stock) external view returns (Route memory) {
        return _routes[stock];
    }

    /// @inheritdoc IStockMarket
    /// @dev Pulls exactly `usdcIn` from the caller and sends the bought units straight to `recipient`. Returns the
    ///      recipient's measured balance rise, not the router's reported amount.
    function buy(address stock, uint256 usdcIn, uint256 minUnits, address recipient)
        external
        nonReentrant
        returns (uint256 units)
    {
        Route memory r = _routes[stock];
        if (r.pool == address(0)) revert UnknownStock(stock);
        if (usdcIn == 0 || minUnits == 0) revert ZeroAmount();
        if (recipient == address(0)) revert ZeroAddress();
        checkBuy(stock);

        uint256 usdcBase = usdc.balanceOf(address(this));
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        IERC20 token = IERC20(stock);
        uint256 before = token.balanceOf(recipient);

        usdc.forceApprove(address(router), usdcIn);
        router.exactInputSingle(
            ISlipstreamRouter.ExactInputSingleParams({
                tokenIn: address(usdc),
                tokenOut: stock,
                tickSpacing: r.tickSpacing,
                recipient: recipient,
                deadline: block.timestamp,
                amountIn: usdcIn,
                amountOutMinimum: minUnits,
                sqrtPriceLimitX96: 0
            })
        );
        usdc.forceApprove(address(router), 0);

        uint256 left = usdc.balanceOf(address(this));
        if (left != usdcBase) revert UnspentUsdc(left - usdcBase);
        uint256 afterBal = token.balanceOf(recipient);
        units = afterBal > before ? afterBal - before : 0;
        if (units < minUnits) revert ShortReceived(units, minUnits);
        emit Bought(msg.sender, recipient, stock, usdcIn, units);
    }

    /// @notice Reverts with the reason a buy of `stock` would be refused right now; returns when it would proceed.
    function checkBuy(address stock) public view {
        Route memory r = _routes[stock];
        if (r.pool == address(0)) revert UnknownStock(stock);

        (, bool paused) = oracleRegistry.getOracleParams(stock);
        if (paused) revert CorporateActionPause(stock);
        if (IB20(stock).isPaused(TRANSFER_ACTION)) revert TransfersPaused(stock);

        ISlipstreamPool pool = ISlipstreamPool(r.pool);
        (, int24 spotTick, uint16 index,,,) = pool.slot0();
        (uint32 lastObservation,,,) = pool.observations(index);
        if (lastObservation == block.timestamp) revert PoolBusy(r.pool);

        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = TWAP_WINDOW;
        (int56[] memory cumulatives,) = pool.observe(secondsAgos);
        int256 delta = int256(cumulatives[1]) - int256(cumulatives[0]);
        int256 window = int256(uint256(TWAP_WINDOW));
        int256 twapTick = delta / window;
        if (delta < 0 && delta % window != 0) --twapTick; // round toward negative infinity

        // With USDC as token0 the tick measures stock per USDC: a lower tick is a dearer stock.
        int256 dearerBy = r.usdcIsToken0 ? twapTick - int256(spotTick) : int256(spotTick) - twapTick;
        if (dearerBy > MAX_TWAP_DEVIATION_TICKS) revert PoolMoved(r.pool, spotTick, twapTick);
    }
}
