// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IExtsload {
    function extsload(bytes32 slot) external view returns (bytes32);
}

/// @title Conditions for signed orders
/// @notice An order is a signed batch of calls that somebody delivers later. Put one of these calls in front, and the
///         whole batch only goes through once the condition holds. Nothing here holds money or has an owner.
/// @dev In a UNIX pool the coin is currency1, so the pool's price falls while the coin's price rises.
contract OrderConditions {
    IExtsload public immutable poolManager;

    /// Where the Uniswap v4 PoolManager keeps its pools.
    uint256 private constant POOLS_SLOT = 6;

    error PriceNotReached(uint160 sqrtPriceX96);
    error TooEarly(uint256 time);
    error NoPool();

    constructor(IExtsload poolManager_) {
        poolManager = poolManager_;
    }

    /// @notice For a coin in currency1: goes through once the coin is worth this much or more.
    function sqrtPriceAtMost(bytes32 poolId, uint160 limitX96) external view {
        uint160 price = sqrtPriceOf(poolId);
        if (price > limitX96) revert PriceNotReached(price);
    }

    /// @notice For a coin in currency1: goes through once the coin is worth this much or less.
    function sqrtPriceAtLeast(bytes32 poolId, uint160 limitX96) external view {
        uint160 price = sqrtPriceOf(poolId);
        if (price < limitX96) revert PriceNotReached(price);
    }

    function notBefore(uint256 time) external view {
        if (block.timestamp < time) revert TooEarly(time);
    }

    function sqrtPriceOf(bytes32 poolId) public view returns (uint160 price) {
        price = uint160(uint256(poolManager.extsload(keccak256(abi.encode(poolId, POOLS_SLOT)))));
        if (price == 0) revert NoPool();
    }
}
