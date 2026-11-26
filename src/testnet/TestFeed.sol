// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";

/// @title TestFeed
/// @notice Chainlink-shaped price feed for Base Sepolia. A poster copies the matching Base mainnet Chainlink
///         Coinbase equity feed into it; in the demo the owner can also set a price by hand. 8 decimals.
contract TestFeed is IAggregatorV3, Ownable {
    string public description;
    uint80 public roundId;
    int256 public answer;
    uint256 public updatedAt;

    event AnswerSet(uint80 indexed roundId, int256 answer, uint256 updatedAt);

    constructor(string memory description_, address owner_) Ownable(owner_) {
        description = description_;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function setAnswer(int256 answer_) external onlyOwner {
        roundId += 1;
        answer = answer_;
        updatedAt = block.timestamp;
        emit AnswerSet(roundId, answer_, block.timestamp);
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (roundId, answer, updatedAt, updatedAt, roundId);
    }
}
