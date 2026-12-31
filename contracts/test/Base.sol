// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Test} from "forge-std/Test.sol";
import {Approval, Call, Key, QuantumAccount} from "../src/QuantumAccount.sol";
import {QuantumFactory} from "../src/QuantumFactory.sol";

/// Stands in for X Layer's signature checks, which only exist on X Layer: it says yes to what a test registered as
/// signed and no to everything else. The real checks are asked in kit/test, against the live network.
contract StandIn {
    mapping(bytes32 input => bool) public valid;

    function register(bytes32 input) external {
        valid[input] = true;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        return abi.encode(valid[keccak256(input)] ? uint256(1) : uint256(0));
    }
}

abstract contract Base is Test {
    address constant ML_DSA = 0x786C617965720000000000000000000000000100;
    address constant SLH_DSA = 0x786C617965720000000000000000000000000101;

    struct Owner {
        bytes daily;
        bytes recovery;
        QuantumAccount account;
    }

    QuantumFactory factory;
    uint256 private _nonce = 1000;

    function _setUpAccounts() internal {
        bytes memory code = type(StandIn).runtimeCode;
        vm.etch(ML_DSA, code);
        vm.etch(SLH_DSA, code);
        factory = new QuantumFactory();
    }

    function _bytes(uint256 length, bytes memory seed) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i = 0; i < length; i += 32) {
            bytes32 word = keccak256(abi.encode(seed, i));
            for (uint256 j = 0; j < 32 && i + j < length; j++) {
                out[i + j] = word[j];
            }
        }
    }

    function _owner(string memory name) internal returns (Owner memory who) {
        who.daily = _bytes(1952, bytes.concat("daily", bytes(name)));
        who.recovery = _bytes(32, bytes.concat("recovery", bytes(name)));
        who.account = factory.create(keccak256(who.daily), keccak256(who.recovery));
    }

    function _freshNonce() internal returns (uint256) {
        return uint256(keccak256(abi.encode(_nonce++)));
    }

    /// A signature by one of the keys over a digest.
    function _signature(Key key, bytes memory publicKey, bytes32 digest) internal returns (bytes memory signature) {
        if (key == Key.Daily) {
            signature = _bytes(3309, abi.encode(publicKey, digest));
            StandIn(ML_DSA).register(keccak256(abi.encodePacked(publicKey, signature, digest)));
        } else {
            signature = _bytes(7856, abi.encode(publicKey, digest));
            StandIn(SLH_DSA).register(keccak256(abi.encodePacked(publicKey, digest, signature)));
        }
    }

    function _approve(Owner memory who, Key key, Call[] memory calls, uint256 nonce, uint256 deadline)
        internal
        returns (Approval memory)
    {
        return _approveFor(address(0), who, key, calls, nonce, deadline);
    }

    /// Signed for one courier alone, or for anybody with zero.
    function _approveFor(
        address courier,
        Owner memory who,
        Key key,
        Call[] memory calls,
        uint256 nonce,
        uint256 deadline
    ) internal returns (Approval memory) {
        bytes32 digest = who.account.executeDigest(key, calls, nonce, deadline, courier);
        bytes memory publicKey = key == Key.Daily ? who.daily : who.recovery;
        return Approval(nonce, deadline, courier, key, publicKey, _signature(key, publicKey, digest));
    }

    function _approve(Owner memory who, Key key, Call[] memory calls) internal returns (Approval memory) {
        return _approve(who, key, calls, _freshNonce(), vm.getBlockTimestamp() + 600);
    }

    /// Signs and delivers in one go.
    function _run(Owner memory who, Key key, Call[] memory calls) internal {
        who.account.execute(calls, _approve(who, key, calls));
    }

    function _run(Owner memory who, Key key, address target, bytes memory data) internal {
        _run(who, key, _one(target, 0, data));
    }

    /// The same, for a delivery that has to fail for exactly this reason.
    function _runFails(Owner memory who, Key key, address target, bytes memory data, bytes memory reason) internal {
        Call[] memory calls = _one(target, 0, data);
        Approval memory approval = _approve(who, key, calls);
        vm.expectRevert(reason);
        who.account.execute(calls, approval);
    }

    function _one(address target, uint256 value, bytes memory data) internal pure returns (Call[] memory calls) {
        calls = new Call[](1);
        calls[0] = Call(target, value, data);
    }
}
