// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal market interface MemeVeil settles against.
/// @dev The demo ships TestBondingMarket (a simulated Four.meme-style virtual-reserve curve).
///      A production adapter would wrap OpenFour Core buy/sell routing (see docs/OPENFOUR.md).
interface IMemeMarket {
    function quoteToken() external view returns (address);
    function memeToken() external view returns (address);
    /// @return tokensOut for spending quoteIn
    function quoteBuy(uint256 quoteIn) external view returns (uint256 tokensOut);
    /// @return quoteOut for selling tokensIn
    function quoteSell(uint256 tokensIn) external view returns (uint256 quoteOut);
    function buy(uint256 quoteIn, uint256 minTokensOut, address to) external returns (uint256 tokensOut);
    function sell(uint256 tokensIn, uint256 minQuoteOut, address to) external returns (uint256 quoteOut);
    /// @return price of 1e18 token units in quote units (18 decimals)
    function spotPrice() external view returns (uint256);
}
