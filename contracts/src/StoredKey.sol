// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {PostQuantum} from "./PostQuantum.sol";

/// @title An ML-DSA-65 public key kept on chain
/// @notice Keys that sign often are stored once, as the code of an address nobody can call. Every signature after that
///         travels without its 1,952-byte key.
library StoredKey {
    uint256 private constant KEY = PostQuantum.ML_DSA_65_PUBLIC_KEY;
    uint256 private constant SIGNATURE = PostQuantum.ML_DSA_65_SIGNATURE;

    error NotAKey(uint256 length);
    error NotStored();

    function store(bytes calldata publicKey) internal returns (address place) {
        if (publicKey.length != KEY) revert NotAKey(publicKey.length);
        // Eleven bytes that return what follows them. That starts with STOP, so the code does nothing when called.
        bytes memory code = abi.encodePacked(hex"600b5981380380925939f3", hex"00", publicKey);
        assembly ("memory-safe") {
            place := create(0, add(code, 32), mload(code))
        }
        if (place == address(0)) revert NotStored();
    }

    /// @notice Whether X Layer finds this signature valid for the stored key.
    function signed(address place, bytes calldata signature, bytes32 digest) internal view returns (bool yes) {
        if (place.code.length != KEY + 1 || signature.length != SIGNATURE) return false;
        (address check, uint256 key, uint256 length) = (PostQuantum.ML_DSA_65, KEY, SIGNATURE);
        uint256 answer;
        assembly ("memory-safe") {
            // Key, signature, message, one after the other.
            let input := mload(0x40)
            extcodecopy(place, input, 1, key)
            calldatacopy(add(input, key), signature.offset, length)
            mstore(add(add(input, key), length), digest)
            let ok := staticcall(div(gas(), 2), check, input, add(add(key, length), 32), 0, 32)
            if and(ok, eq(returndatasize(), 32)) { answer := mload(0) }
        }
        return answer == 1;
    }
}
