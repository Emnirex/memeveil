// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IMemeMarket} from "../interfaces/IMemeMarket.sol";
import {TestMemeToken} from "./TestMemeToken.sol";

/// @title TestBondingMarket (SIMULATED MARKET - TEST ASSETS ONLY)
/// @notice A simplified Four.meme-style bonding curve: constant product over a virtual quote reserve
///         plus the real quote raised, against the unsold token inventory. No fees, no migration.
///         It exists so the privacy layer can be demonstrated end to end on testnet.
contract TestBondingMarket is IMemeMarket {
    using SafeERC20 for IERC20;

    address public immutable override quoteToken;
    address public immutable override memeToken;
    uint256 public immutable virtualQuote;

    uint256 public quoteReserve; // real quote held
    uint256 public tokenReserve; // unsold tokens held

    event Trade(address indexed trader, address indexed to, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 newSpotPrice);

    error Slippage();
    error ZeroAmount();

    constructor(address quote, string memory name_, string memory symbol_, uint256 supply, uint256 virtualQuote_) {
        quoteToken = quote;
        virtualQuote = virtualQuote_;
        TestMemeToken t = new TestMemeToken(name_, symbol_, supply, address(this));
        memeToken = address(t);
        tokenReserve = supply;
    }

    function _q() internal view returns (uint256) { return virtualQuote + quoteReserve; }

    function quoteBuy(uint256 quoteIn) public view override returns (uint256) {
        uint256 q = _q();
        return (tokenReserve * quoteIn) / (q + quoteIn);
    }

    function quoteSell(uint256 tokensIn) public view override returns (uint256) {
        uint256 q = _q();
        uint256 out = (q * tokensIn) / (tokenReserve + tokensIn);
        return out > quoteReserve ? quoteReserve : out;
    }

    function spotPrice() external view override returns (uint256) {
        return (_q() * 1e18) / tokenReserve;
    }

    function buy(uint256 quoteIn, uint256 minTokensOut, address to) external override returns (uint256 out) {
        if (quoteIn == 0) revert ZeroAmount();
        out = quoteBuy(quoteIn);
        if (out < minTokensOut || out == 0) revert Slippage();
        IERC20(quoteToken).safeTransferFrom(msg.sender, address(this), quoteIn);
        quoteReserve += quoteIn;
        tokenReserve -= out;
        IERC20(memeToken).safeTransfer(to, out);
        emit Trade(msg.sender, to, true, quoteIn, out, (_q() * 1e18) / tokenReserve);
    }

    function sell(uint256 tokensIn, uint256 minQuoteOut, address to) external override returns (uint256 out) {
        if (tokensIn == 0) revert ZeroAmount();
        out = quoteSell(tokensIn);
        if (out < minQuoteOut || out == 0) revert Slippage();
        IERC20(memeToken).safeTransferFrom(msg.sender, address(this), tokensIn);
        tokenReserve += tokensIn;
        quoteReserve -= out;
        IERC20(quoteToken).safeTransfer(to, out);
        emit Trade(msg.sender, to, false, tokensIn, out, (_q() * 1e18) / tokenReserve);
    }
}
