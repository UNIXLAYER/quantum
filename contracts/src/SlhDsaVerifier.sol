// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title SLH-DSA-SHA2-128s (FIPS 205) as a contract
/// @notice Checks a signature over a 32 byte message, pure and with an empty context, exactly like X Layer's own check
///         at 0x786c...0101. It needs nothing but SHA-256, which every EVM chain has.
/// @dev The names follow FIPS 205. A node is 16 bytes, kept in the high half of a word. An address (ADRSc) is 22 bytes:
///      layer 1, tree 8, type 1, and three numbers of 4 bytes each, which leaves the low 80 bits of its word free for
///      the start of what is hashed.
contract SlhDsaVerifier {
    uint256 private constant SIGNATURE_LENGTH = 7856;

    function verify(bytes calldata publicKey, bytes32 message, bytes calldata signature)
        external
        view
        returns (bool valid)
    {
        if (publicKey.length != 32 || signature.length != SIGNATURE_LENGTH) return false;

        assembly ("memory-safe") {
            /// SHA-256 of `length` bytes from `from`.
            function sha(from, length) -> hash {
                if iszero(staticcall(gas(), 2, from, length, 0x00, 0x20)) { revert(0, 0) }
                hash := mload(0x00)
            }
            /// Keeps the first 16 bytes.
            function node16(word) -> node { node := shl(128, shr(128, word)) }
            /// F: one node.
            function hashOne(buffer, adrs, node) -> next {
                mstore(add(buffer, 64), or(adrs, shr(176, node)))
                mstore(add(buffer, 96), shl(80, node))
                next := node16(sha(buffer, 102))
            }
            /// H: two nodes that sit next to each other in one word.
            function hashTwo(buffer, adrs, pair) -> next {
                mstore(add(buffer, 64), or(adrs, shr(176, pair)))
                mstore(add(buffer, 96), shl(80, pair))
                next := node16(sha(buffer, 118))
            }
            /// One step up a Merkle tree: the sibling goes on the side that the index says.
            function ordered(index, node, sibling) -> pair {
                switch and(index, 1)
                case 0 { pair := or(node, shr(128, sibling)) }
                default { pair := or(sibling, shr(128, node)) }
            }

            // Every hash starts with the public seed, filled up to a whole block of 64 bytes.
            let seed := node16(calldataload(publicKey.offset))
            let root := shl(128, calldataload(publicKey.offset))
            let small := mload(0x40) // for F and H
            let large := add(small, 160) // for T, up to 35 nodes
            mstore(small, seed)
            mstore(add(small, 32), 0)
            mstore(large, seed)
            mstore(add(large, 32), 0)

            // H_msg: which few-time key signed, and which of its secrets were shown.
            let at := signature.offset
            let scratch := add(large, 64)
            mstore(scratch, calldataload(at))
            mstore(add(scratch, 16), calldataload(publicKey.offset))
            mstore(add(scratch, 48), 0) // the two zero bytes that mean pure and no context
            mstore(add(scratch, 50), message)
            let digest := sha(scratch, 82)
            mstore(add(scratch, 32), digest)
            mstore(add(scratch, 64), 0)
            digest := sha(scratch, 68)
            let indices := shr(88, digest)
            let tree := and(shr(32, digest), 0x3fffffffffffff)
            let leaf := and(shr(16, digest), 0x1ff)
            at := add(at, 16)

            // FORS: 14 trees of height 12.
            let node
            {
                let adrs := or(shl(184, tree), or(shl(176, 3), shl(144, leaf)))
                mstore(add(large, 64), or(shl(184, tree), or(shl(176, 4), shl(144, leaf))))
                for { let i := 0 } lt(i, 14) { i := add(i, 1) } {
                    let index := or(shl(12, i), and(shr(sub(156, mul(12, i)), indices), 0xfff))
                    node := hashOne(small, or(adrs, shl(80, index)), node16(calldataload(at)))
                    at := add(at, 16)
                    for { let height := 1 } lt(height, 13) { height := add(height, 1) } {
                        let pair := ordered(index, node, node16(calldataload(at)))
                        at := add(at, 16)
                        index := shr(1, index)
                        node := hashTwo(small, or(adrs, or(shl(112, height), shl(80, index))), pair)
                    }
                    mstore(add(large, add(86, shl(4, i))), node)
                }
                node := node16(sha(large, 310))
            }

            // The hypertree: 7 layers, each a one-time key (WOTS+) in a Merkle tree of height 9.
            for { let layer := 0 } lt(layer, 7) { layer := add(layer, 1) } {
                let base := or(shl(248, layer), shl(184, tree))
                let adrs := or(base, shl(144, leaf))
                mstore(add(large, 64), or(adrs, shl(176, 1)))

                // 32 digits of the node and 3 of their checksum, each a chain of up to 15 hashes.
                let digits := shr(128, node)
                let checksum := 0
                for { let i := 0 } lt(i, 35) { i := add(i, 1) } {
                    let digit
                    switch lt(i, 32)
                    case 1 {
                        digit := and(shr(sub(124, shl(2, i)), digits), 0xf)
                        checksum := add(checksum, sub(15, digit))
                    }
                    default { digit := and(shr(sub(136, shl(2, i)), checksum), 0xf) }
                    node := node16(calldataload(at))
                    at := add(at, 16)
                    let chain := or(adrs, shl(112, i))
                    for {} lt(digit, 15) { digit := add(digit, 1) } {
                        node := hashOne(small, or(chain, shl(80, digit)), node)
                    }
                    mstore(add(large, add(86, shl(4, i))), node)
                }
                node := node16(sha(large, 646))

                adrs := or(base, shl(176, 2))
                for { let height := 1 } lt(height, 10) { height := add(height, 1) } {
                    let pair := ordered(leaf, node, node16(calldataload(at)))
                    at := add(at, 16)
                    leaf := shr(1, leaf)
                    node := hashTwo(small, or(adrs, or(shl(112, height), shl(80, leaf))), pair)
                }
                leaf := and(tree, 0x1ff)
                tree := shr(9, tree)
            }

            valid := eq(node, root)
        }
    }
}
