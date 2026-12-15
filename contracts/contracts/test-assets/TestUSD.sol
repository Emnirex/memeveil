// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title TestUSD (TEST ASSET - NO VALUE)
/// @notice Synthetic quote token for the MemeVeil demo on BNB Smart Chain testnet.
///         Anyone can mint from the faucet once per cooldown. It has no value and is not a stablecoin.
contract TestUSD is ERC20 {
    uint256 public constant FAUCET_AMOUNT = 1_000 ether;
    uint256 public constant FAUCET_COOLDOWN = 10 minutes;
    mapping(address => uint256) public lastClaim;

    error FaucetCooldown(uint256 availableAt);

    constructor() ERC20("Test USD (TEST ONLY)", "tUSD") {}

    function faucet() external {
        uint256 next = lastClaim[msg.sender] + FAUCET_COOLDOWN;
        if (lastClaim[msg.sender] != 0 && block.timestamp < next) revert FaucetCooldown(next);
        lastClaim[msg.sender] = block.timestamp;
        _mint(msg.sender, FAUCET_AMOUNT);
    }
}
