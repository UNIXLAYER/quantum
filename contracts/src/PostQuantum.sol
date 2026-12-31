// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Signature checks that X Layer does itself
/// @notice X Layer has two precompiled contracts for the NIST post-quantum signature standards. Both answer with one
///         word, 1 for a valid signature. Anything else, a shorter answer and no answer included, counts as invalid.
library PostQuantum {
    /// ML-DSA-65 (FIPS 204), pure, empty context: public key, signature, message.
    address internal constant ML_DSA_65 = 0x786C617965720000000000000000000000000100;
    uint256 internal constant ML_DSA_65_PUBLIC_KEY = 1952;
    uint256 internal constant ML_DSA_65_SIGNATURE = 3309;

    /// SLH-DSA-SHA2-128s (FIPS 205), pure, empty context: public key, message, signature.
    address internal constant SLH_DSA_128S = 0x786C617965720000000000000000000000000101;
    uint256 internal constant SLH_DSA_128S_PUBLIC_KEY = 32;
    uint256 internal constant SLH_DSA_128S_SIGNATURE = 7856;

    enum Answer {
        Invalid,
        Valid,
        /// The call went through and came back empty: nothing lives at the address.
        Missing
    }

    function mlDsa65(bytes calldata publicKey, bytes calldata signature, bytes32 digest)
        internal
        view
        returns (Answer)
    {
        if (publicKey.length != ML_DSA_65_PUBLIC_KEY || signature.length != ML_DSA_65_SIGNATURE) return Answer.Invalid;
        return _ask(ML_DSA_65, abi.encodePacked(publicKey, signature, digest));
    }

    function slhDsa128s(bytes calldata publicKey, bytes calldata signature, bytes32 digest)
        internal
        view
        returns (Answer)
    {
        if (publicKey.length != SLH_DSA_128S_PUBLIC_KEY || signature.length != SLH_DSA_128S_SIGNATURE) {
            return Answer.Invalid;
        }
        return _ask(SLH_DSA_128S, abi.encodePacked(publicKey, digest, signature));
    }

    function _ask(address precompile, bytes memory input) private view returns (Answer) {
        (bool ok, bytes memory answer) = precompile.staticcall(input);
        // Out of gas ends up here as well, so a courier that sends too little cannot make a check disappear.
        if (!ok) return Answer.Invalid;
        if (answer.length == 0) return Answer.Missing;
        return answer.length == 32 && uint256(bytes32(answer)) == 1 ? Answer.Valid : Answer.Invalid;
    }
}
