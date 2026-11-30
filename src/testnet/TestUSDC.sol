// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title TestUSDC
/// @notice Valueless 6-decimal test dollar for the LIUM Strike demo on Base Sepolia.
///         Anyone can take 10,000 from the faucet once a day. Supports EIP-2612 permits, like USDC on Base.
contract TestUSDC is ERC20, ERC20Permit, Ownable {
    uint256 public constant FAUCET_AMOUNT = 10_000e6;
    uint256 public constant FAUCET_COOLDOWN = 1 days;

    mapping(address => uint256) public lastFaucet;

    error FaucetCooldown(uint256 nextAt);

    constructor(address owner_)
        ERC20("LIUM Strike Test USDC", "tUSDC")
        ERC20Permit("LIUM Strike Test USDC")
        Ownable(owner_)
    {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function faucet() external {
        uint256 last = lastFaucet[msg.sender];
        if (last != 0 && block.timestamp < last + FAUCET_COOLDOWN) revert FaucetCooldown(last + FAUCET_COOLDOWN);
        lastFaucet[msg.sender] = block.timestamp;
        _mint(msg.sender, FAUCET_AMOUNT);
    }

    /// @notice Owner mint, to seed the test market and demo wallets.
    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
