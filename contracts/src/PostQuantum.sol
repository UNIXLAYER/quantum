// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

/// @title Signature checks that X Layer does itself
/// @notice X Layer has two precompiled contracts for the NIST post-quantum signature standards. Both answer with one
///         word, 1 for a valid signature. Nothing else counts as a yes, no answer at all included.
library PostQuantum {
    /// ML-DSA-65 (FIPS 204), pure, empty context: public key, signature, message.
    address internal constant ML_DSA_65 = 0x786C617965720000000000000000000000000100;
    uint256 internal constant ML_DSA_65_PUBLIC_KEY = 1952;
    uint256 internal constant ML_DSA_65_SIGNATURE = 3309;

    /// SLH-DSA-SHA2-128s (FIPS 205), pure, empty context: public key, message, signature.
    address internal constant SLH_DSA_128S = 0x786C617965720000000000000000000000000101;
    uint256 internal constant SLH_DSA_128S_PUBLIC_KEY = 32;
    uint256 internal constant SLH_DSA_128S_SIGNATURE = 7856;

    function mlDsa65(bytes calldata publicKey, bytes calldata signature, bytes32 digest) internal view returns (bool) {
        return publicKey.length == ML_DSA_65_PUBLIC_KEY && signature.length == ML_DSA_65_SIGNATURE
            && _saysYes(ML_DSA_65, abi.encodePacked(publicKey, signature, digest));
    }

    function slhDsa128s(bytes calldata publicKey, bytes calldata signature, bytes32 digest)
        internal
        view
        returns (bool)
    {
        return publicKey.length == SLH_DSA_128S_PUBLIC_KEY && signature.length == SLH_DSA_128S_SIGNATURE
            && _saysYes(SLH_DSA_128S, abi.encodePacked(publicKey, digest, signature));
    }

    /// @dev Gets half of the gas at most: a check that fails can burn all it was given, and whoever asked may know
    ///      another way to check.
    function _saysYes(address precompile, bytes memory input) private view returns (bool) {
        (bool ok, bytes memory answer) = precompile.staticcall{gas: gasleft() / 2}(input);
        return ok && answer.length == 32 && uint256(bytes32(answer)) == 1;
    }
}
