// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title TestMemeToken (TEST ASSET - NO VALUE)
/// @notice Synthetic memecoin. The whole fixed supply is minted once to the bonding-curve market.
contract TestMemeToken is ERC20 {
    constructor(string memory name_, string memory symbol_, uint256 supply, address market)
        ERC20(name_, symbol_)
    {
        _mint(market, supply);
    }
}
