// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test, console} from "forge-std/Test.sol";
import {SlhDsaVerifier} from "../src/SlhDsaVerifier.sol";

contract SlhDsaVerifierTest is Test {
    SlhDsaVerifier verifier = new SlhDsaVerifier();
    string json = vm.readFile("./test/vectors/slh-dsa-sha2-128s.json");
    uint256 count = vm.parseJsonUint(json, ".count");

    function _vector(uint256 i) private view returns (bytes memory publicKey, bytes32 message, bytes memory signature) {
        string memory path = string.concat(".vectors[", vm.toString(i), "]");
        publicKey = vm.parseJsonBytes(json, string.concat(path, ".publicKey"));
        message = vm.parseJsonBytes32(json, string.concat(path, ".message"));
        signature = vm.parseJsonBytes(json, string.concat(path, ".signature"));
    }

    function test_acceptsEveryVector() public view {
        assertGe(count, 4);
        for (uint256 i = 0; i < count; i++) {
            (bytes memory publicKey, bytes32 message, bytes memory signature) = _vector(i);
            uint256 gas = gasleft();
            assertTrue(verifier.verify(publicKey, message, signature));
            console.log("gas", gas - gasleft());
        }
    }

    /// One bit anywhere in the signature, the message or the key, and it no longer holds.
    function testFuzz_refusesOneFlippedBit(uint256 which, uint256 bit) public view {
        (bytes memory publicKey, bytes32 message, bytes memory signature) = _vector(which % count);
        bit = bound(bit, 0, (7856 + 32 + 32) * 8 - 1);
        uint256 place = bit / 8;
        bytes1 mask = bytes1(uint8(1 << (bit % 8)));
        if (place < 7856) signature[place] ^= mask;
        else if (place < 7888) message ^= bytes32(mask) >> ((place - 7856) * 8);
        else publicKey[place - 7888] ^= mask;
        assertFalse(verifier.verify(publicKey, message, signature));
    }

    function test_refusesOtherLengths() public view {
        (bytes memory publicKey, bytes32 message, bytes memory signature) = _vector(0);
        assertFalse(verifier.verify(publicKey, message, bytes.concat(signature, hex"00")));
        assertFalse(verifier.verify(bytes.concat(publicKey, hex"00"), message, signature));
        assertFalse(verifier.verify(publicKey, message, ""));
        assertFalse(verifier.verify("", message, signature));
        assembly {
            mstore(signature, 7855)
        }
        assertFalse(verifier.verify(publicKey, message, signature));
    }

    /// A signature of one key says nothing about another, and nothing about another message.
    function test_refusesMixedParts() public view {
        (bytes memory publicKeyA, bytes32 messageA, bytes memory signatureA) = _vector(1);
        (bytes memory publicKeyB, bytes32 messageB, bytes memory signatureB) = _vector(2);
        assertFalse(verifier.verify(publicKeyB, messageA, signatureA));
        assertFalse(verifier.verify(publicKeyA, messageB, signatureA));
        assertFalse(verifier.verify(publicKeyA, messageA, signatureB));
    }

    /// Too little gas stops the call. It never turns into the wrong answer.
    function testFuzz_tooLittleGasReverts(uint256 gas) public view {
        (bytes memory publicKey, bytes32 message, bytes memory signature) = _vector(0);
        gas = bound(gas, 30_000, 1_100_000);
        (bool ok, bytes memory answer) =
            address(verifier).staticcall{gas: gas}(abi.encodeCall(verifier.verify, (publicKey, message, signature)));
        if (gas < 800_000) assertFalse(ok);
        if (ok) assertTrue(abi.decode(answer, (bool)));
    }
}
