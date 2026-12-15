// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IMemeMarket} from "./interfaces/IMemeMarket.sol";

/// @title VeilBatch - sealed, verifiable memecoin trade intents
/// @notice Traders commit a hash of (side, size, limit price, salt) during a commit window, reveal it
///         during the reveal window, and anyone settles the batch afterwards. Revealed orders run
///         against the market in an order derived from every revealed salt, which no single trader
///         controls and nobody knows while commits are open. No admin, no upgrade path.
/// @dev    Commitment = keccak256(abi.encode(chainid, address(this), batchId, trader, side, amount, limitPrice, salt)).
contract VeilBatch is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Phase { Commit, Reveal }
    enum Status { Committed, Revealed, Executed, Refunded, Slashed }
    uint8 public constant BUY = 0;
    uint8 public constant SELL = 1;

    struct Order {
        bytes32 commitment;
        address trader;
        Status status;
        uint8 side;
        uint128 amount;     // quote in (buy) or tokens in (sell)
        uint128 limitPrice; // max price per 1e18 tokens (buy) / min price (sell), 18 decimals
        uint128 amountOut;  // filled output
    }

    IMemeMarket public immutable market;
    IERC20 public immutable quote;
    IERC20 public immutable meme;
    uint64 public immutable genesis;
    uint64 public immutable commitDuration;
    uint64 public immutable revealDuration;
    uint256 public immutable bond;
    uint256 public immutable maxOrdersPerBatch;

    mapping(uint256 => Order[]) internal _orders;
    mapping(uint256 => bytes32) public saltXor;
    mapping(uint256 => bool) public settled;
    mapping(uint256 => bytes32) public batchSeed;
    mapping(bytes32 => bool) public commitmentUsed;

    mapping(address => uint256) public quoteBalance; // includes locked
    mapping(address => uint256) public memeBalance;  // includes locked
    mapping(address => uint256) public quoteLocked;
    mapping(address => uint256) public memeLocked;

    event Deposited(address indexed trader, bool isQuote, uint256 amount);
    event Withdrawn(address indexed trader, bool isQuote, uint256 amount);
    event Committed(uint256 indexed batchId, uint256 indexed index, address indexed trader, bytes32 commitment);
    event Revealed(uint256 indexed batchId, uint256 indexed index, address indexed trader, uint8 side, uint256 amount, uint256 limitPrice, bytes32 salt);
    event Executed(uint256 indexed batchId, uint256 indexed index, address indexed trader, uint8 side, uint256 amountIn, uint256 amountOut, uint256 position);
    event Refunded(uint256 indexed batchId, uint256 indexed index, address indexed trader, uint256 amount, uint256 position);
    event Slashed(uint256 indexed batchId, uint256 indexed index, address indexed trader, uint256 bond);
    event BatchSettled(uint256 indexed batchId, bytes32 seed, uint256 executed, uint256 refunded, uint256 slashed, address keeper, uint256 keeperReward);

    error WrongPhase();
    error BatchFull();
    error CommitmentReused();
    error InsufficientFree();
    error NotTrader();
    error BadStatus();
    error BadReveal();
    error ZeroValue();
    error NotSettleable();
    error AlreadySettled();

    constructor(IMemeMarket market_, uint64 commitDuration_, uint64 revealDuration_, uint256 bond_, uint256 maxOrders_) {
        if (commitDuration_ == 0 || revealDuration_ == 0 || maxOrders_ == 0) revert ZeroValue();
        market = market_;
        quote = IERC20(market_.quoteToken());
        meme = IERC20(market_.memeToken());
        genesis = uint64(block.timestamp);
        commitDuration = commitDuration_;
        revealDuration = revealDuration_;
        bond = bond_;
        maxOrdersPerBatch = maxOrders_;
        quote.forceApprove(address(market_), type(uint256).max);
        meme.forceApprove(address(market_), type(uint256).max);
    }

    // ------------------------------------------------------------------ time
    function epochLength() public view returns (uint256) { return uint256(commitDuration) + revealDuration; }

    function currentBatch() public view returns (uint256) { return (block.timestamp - genesis) / epochLength(); }

    function currentPhase() public view returns (Phase) {
        return ((block.timestamp - genesis) % epochLength()) < commitDuration ? Phase.Commit : Phase.Reveal;
    }

    /// @return commitStart, revealStart, settleableAt (unix seconds)
    function batchTimes(uint256 batchId) public view returns (uint256, uint256, uint256) {
        uint256 start = genesis + batchId * epochLength();
        return (start, start + commitDuration, start + epochLength());
    }

    // ------------------------------------------------------------------ vault
    function depositQuote(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroValue();
        quote.safeTransferFrom(msg.sender, address(this), amount);
        quoteBalance[msg.sender] += amount;
        emit Deposited(msg.sender, true, amount);
    }

    function depositMeme(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroValue();
        meme.safeTransferFrom(msg.sender, address(this), amount);
        memeBalance[msg.sender] += amount;
        emit Deposited(msg.sender, false, amount);
    }

    function withdrawQuote(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroValue();
        if (quoteBalance[msg.sender] - quoteLocked[msg.sender] < amount) revert InsufficientFree();
        quoteBalance[msg.sender] -= amount;
        quote.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, true, amount);
    }

    function withdrawMeme(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroValue();
        if (memeBalance[msg.sender] - memeLocked[msg.sender] < amount) revert InsufficientFree();
        memeBalance[msg.sender] -= amount;
        meme.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, false, amount);
    }

    function freeQuote(address t) public view returns (uint256) { return quoteBalance[t] - quoteLocked[t]; }
    function freeMeme(address t) public view returns (uint256) { return memeBalance[t] - memeLocked[t]; }

    // ------------------------------------------------------------------ commit / reveal
    function computeCommitment(
        uint256 batchId, address trader, uint8 side, uint256 amount, uint256 limitPrice, bytes32 salt
    ) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), batchId, trader, side, amount, limitPrice, salt));
    }

    /// @notice Seal an order. Only the hash goes on-chain; a bond is held from your free tUSD.
    function commit(bytes32 commitment) external nonReentrant returns (uint256 batchId, uint256 index) {
        if (currentPhase() != Phase.Commit) revert WrongPhase();
        batchId = currentBatch();
        Order[] storage list = _orders[batchId];
        if (list.length >= maxOrdersPerBatch) revert BatchFull();
        if (commitmentUsed[commitment]) revert CommitmentReused();
        if (freeQuote(msg.sender) < bond) revert InsufficientFree();
        commitmentUsed[commitment] = true;
        quoteBalance[msg.sender] -= bond;
        index = list.length;
        list.push(Order({commitment: commitment, trader: msg.sender, status: Status.Committed, side: 0, amount: 0, limitPrice: 0, amountOut: 0}));
        emit Committed(batchId, index, msg.sender, commitment);
    }

    /// @notice Open your sealed order. Locks the funds it needs and returns the bond.
    function reveal(uint256 batchId, uint256 index, uint8 side, uint128 amount, uint128 limitPrice, bytes32 salt) external nonReentrant {
        (, uint256 revealStart, uint256 end) = batchTimes(batchId);
        if (block.timestamp < revealStart || block.timestamp >= end) revert WrongPhase();
        Order storage o = _orders[batchId][index];
        if (o.trader != msg.sender) revert NotTrader();
        if (o.status != Status.Committed) revert BadStatus();
        if (side > SELL || amount == 0 || limitPrice == 0) revert BadReveal();
        if (computeCommitment(batchId, msg.sender, side, amount, limitPrice, salt) != o.commitment) revert BadReveal();

        if (side == BUY) {
            if (freeQuote(msg.sender) < amount) revert InsufficientFree();
            quoteLocked[msg.sender] += amount;
        } else {
            if (freeMeme(msg.sender) < amount) revert InsufficientFree();
            memeLocked[msg.sender] += amount;
        }
        quoteBalance[msg.sender] += bond; // bond back
        o.status = Status.Revealed;
        o.side = side;
        o.amount = amount;
        o.limitPrice = limitPrice;
        saltXor[batchId] ^= salt;
        emit Revealed(batchId, index, msg.sender, side, amount, limitPrice, salt);
    }

    // ------------------------------------------------------------------ settlement
    /// @notice Anyone can settle a batch after its reveal window. The caller earns the slashed bonds.
    function settle(uint256 batchId) external nonReentrant {
        (, , uint256 end) = batchTimes(batchId);
        if (block.timestamp < end) revert NotSettleable();
        if (settled[batchId]) revert AlreadySettled();
        settled[batchId] = true;

        Order[] storage list = _orders[batchId];
        bytes32 seed = keccak256(abi.encode(batchId, saltXor[batchId]));
        batchSeed[batchId] = seed;

        // collect revealed orders and their shuffle keys
        uint256 n;
        for (uint256 i; i < list.length; ++i) if (list[i].status == Status.Revealed) ++n;
        uint256[] memory idx = new uint256[](n);
        bytes32[] memory key = new bytes32[](n);
        uint256 k;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].status == Status.Revealed) {
                idx[k] = i;
                key[k] = keccak256(abi.encode(seed, list[i].commitment));
                ++k;
            }
        }
        // insertion sort by key (n <= maxOrdersPerBatch)
        for (uint256 i = 1; i < n; ++i) {
            bytes32 kk = key[i];
            uint256 ii = idx[i];
            uint256 j = i;
            while (j > 0 && key[j - 1] > kk) { key[j] = key[j - 1]; idx[j] = idx[j - 1]; --j; }
            key[j] = kk;
            idx[j] = ii;
        }

        uint256 executed;
        uint256 refunded;
        for (uint256 p; p < n; ++p) {
            if (_execute(batchId, idx[p], p)) ++executed; else ++refunded;
        }

        uint256 slashedCount;
        for (uint256 i; i < list.length; ++i) {
            if (list[i].status == Status.Committed) {
                list[i].status = Status.Slashed;
                ++slashedCount;
                emit Slashed(batchId, i, list[i].trader, bond);
            }
        }
        uint256 reward = slashedCount * bond;
        if (reward > 0) quoteBalance[msg.sender] += reward;
        emit BatchSettled(batchId, seed, executed, refunded, slashedCount, msg.sender, reward);
    }

    function _execute(uint256 batchId, uint256 i, uint256 position) internal returns (bool ok) {
        Order storage o = _orders[batchId][i];
        address t = o.trader;
        uint256 amount = o.amount;
        if (o.side == BUY) {
            quoteLocked[t] -= amount;
            uint256 minOut = (amount * 1e18) / o.limitPrice;
            uint256 expected = market.quoteBuy(amount);
            if (expected == 0 || expected < minOut) { o.status = Status.Refunded; emit Refunded(batchId, i, t, amount, position); return false; }
            try market.buy(amount, minOut, address(this)) returns (uint256 out) {
                quoteBalance[t] -= amount;
                memeBalance[t] += out;
                o.amountOut = uint128(out);
                o.status = Status.Executed;
                emit Executed(batchId, i, t, BUY, amount, out, position);
                return true;
            } catch {
                o.status = Status.Refunded; emit Refunded(batchId, i, t, amount, position); return false;
            }
        } else {
            memeLocked[t] -= amount;
            uint256 minOut = (amount * o.limitPrice) / 1e18;
            uint256 expected = market.quoteSell(amount);
            if (expected == 0 || expected < minOut) { o.status = Status.Refunded; emit Refunded(batchId, i, t, amount, position); return false; }
            try market.sell(amount, minOut, address(this)) returns (uint256 out) {
                memeBalance[t] -= amount;
                quoteBalance[t] += out;
                o.amountOut = uint128(out);
                o.status = Status.Executed;
                emit Executed(batchId, i, t, SELL, amount, out, position);
                return true;
            } catch {
                o.status = Status.Refunded; emit Refunded(batchId, i, t, amount, position); return false;
            }
        }
    }

    // ------------------------------------------------------------------ views
    function orderCount(uint256 batchId) external view returns (uint256) { return _orders[batchId].length; }
    function getOrders(uint256 batchId) external view returns (Order[] memory) { return _orders[batchId]; }
    function getOrder(uint256 batchId, uint256 index) external view returns (Order memory) { return _orders[batchId][index]; }
}
