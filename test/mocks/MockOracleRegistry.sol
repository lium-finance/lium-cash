// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IOracleRegistry} from "../../src/interfaces/IAero.sol";

/// @dev Coinbase oracle registry stand-in: multiplier 1.0, and a corporate-action pause flag per token.
contract MockOracleRegistry is IOracleRegistry {
    mapping(address token => bool) public paused;
    bool public broken;

    function setPaused(address token, bool value) external {
        paused[token] = value;
    }

    function setBroken(bool value) external {
        broken = value;
    }

    function getOracleParams(address token) external view returns (uint256 multiplier, bool isPaused) {
        require(!broken, "registry down");
        return (1e18, paused[token]);
    }
}
