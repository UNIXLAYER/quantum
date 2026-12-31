// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Base} from "./Base.sol";
import {Approval, Call, Key, QuantumAccount} from "../src/QuantumAccount.sol";

/// The last step of new words: one of the two new keys shows that somebody has them.
contract TakeOverTest is Base {
    Owner ana;
    address self;
    bytes daily = _bytes(1952, "daily key of the new words");
    bytes recovery = _bytes(32, "recovery key of the new words");
    bytes constant NOT_SIGNED = abi.encodeWithSelector(QuantumAccount.NotSigned.selector);

    function setUp() public {
        _setUpAccounts();
        ana = _owner("ana");
        self = address(ana.account);
        _ask(daily, recovery);
    }

    function _ask(bytes memory newDaily, bytes memory newRecovery) private {
        bytes memory request =
            abi.encodeCall(QuantumAccount.requestNewKeys, (keccak256(newDaily), keccak256(newRecovery)));
        _run(ana, Key.Daily, self, request);
    }

    function _stillTheOldKeys() private {
        assertEq(ana.account.dailyKeyHash(), keccak256(ana.daily));
        assertEq(ana.account.recoveryKeyHash(), keccak256(ana.recovery));
        _run(ana, Key.Daily, address(0xCAFE), "");
        _run(ana, Key.Recovery, address(0xCAFE), "");
    }

    /// Somebody asked with a slip on the paper: the owner has neither key. Nobody can finish it for them, and the old
    /// keys go on as if nothing had been asked.
    function test_nobodyFinishesAPaperWithASlip() public {
        vm.warp(ana.account.nextKeysAt());
        bytes32 digest = ana.account.takeOverDigest();
        vm.startPrank(makeAddr("stranger"));
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Daily, daily, _bytes(3309, "made up"));
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Recovery, recovery, _bytes(7856, "made up"));
        vm.stopPrank();
        // Not with the keys that are in place now either, and not with a key of the stranger's own.
        bytes memory old = _signature(Key.Daily, ana.daily, digest);
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Daily, ana.daily, old);
        old = _signature(Key.Recovery, ana.recovery, digest);
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Recovery, ana.recovery, old);
        bytes memory own = _bytes(1952, "stranger");
        bytes memory signature = _signature(Key.Daily, own, digest);
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Daily, own, signature);
        _stillTheOldKeys();
    }

    /// Either of the two will do, so it also works without X Layer's check for the daily key. Anybody delivers it.
    function test_eitherNewKeyFinishes() public {
        vm.warp(ana.account.nextKeysAt());
        for (uint256 k = 0; k < 2; k++) {
            uint256 start = vm.snapshotState();
            bytes memory publicKey = k == 0 ? daily : recovery;
            bytes memory signature = _signature(Key(k), publicKey, ana.account.takeOverDigest());
            vm.prank(makeAddr("stranger"));
            ana.account.confirmNewKeys(Key(k), publicKey, signature);
            assertEq(ana.account.dailyKeyHash(), keccak256(daily));
            assertEq(ana.account.recoveryKeyHash(), keccak256(recovery));
            // Once and never again.
            vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
            ana.account.confirmNewKeys(Key(k), publicKey, signature);
            vm.revertToState(start);
        }
    }

    /// One key does not pass for the other.
    function test_keysDoNotSwapPlaces() public {
        vm.warp(ana.account.nextKeysAt());
        bytes32 digest = ana.account.takeOverDigest();
        bytes memory byDaily = _signature(Key.Daily, daily, digest);
        bytes memory byRecovery = _signature(Key.Recovery, recovery, digest);
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Recovery, daily, byDaily);
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Daily, recovery, byRecovery);
    }

    /// Inside a batch the rest of it would go on for the key that was just replaced.
    function test_notInTheMiddleOfABatch() public {
        vm.warp(ana.account.nextKeysAt());
        bytes memory signature = _signature(Key.Daily, daily, ana.account.takeOverDigest());
        bytes memory confirm = abi.encodeCall(QuantumAccount.confirmNewKeys, (Key.Daily, daily, signature));
        bytes memory busy = abi.encodeWithSelector(QuantumAccount.Busy.selector);
        _runFails(ana, Key.Daily, self, confirm, busy);
        _runFails(ana, Key.Recovery, self, confirm, busy);
        _stillTheOldKeys();
    }

    /// Signed for one request. A later one with the same keys needs another signature.
    function test_oneSignatureOneRequest() public {
        bytes memory signature = _signature(Key.Daily, daily, ana.account.takeOverDigest());
        vm.warp(vm.getBlockTimestamp() + 1);
        _ask(daily, recovery);
        vm.warp(ana.account.nextKeysAt());
        vm.expectRevert(NOT_SIGNED);
        ana.account.confirmNewKeys(Key.Daily, daily, signature);
        _stillTheOldKeys();
    }

    /// The recovery key ends a request whichever of the two keys it replaces.
    function test_theRecoveryKeyDropsTheRequest() public {
        bytes[2] memory changes = [
            abi.encodeCall(QuantumAccount.replaceDailyKey, (keccak256("another"))),
            abi.encodeCall(QuantumAccount.replaceRecoveryKey, (keccak256("another")))
        ];
        uint256 time = ana.account.nextKeysAt();
        bytes memory signature = _signature(Key.Daily, daily, ana.account.takeOverDigest());
        for (uint256 i = 0; i < changes.length; i++) {
            uint256 start = vm.snapshotState();
            _run(ana, Key.Recovery, self, changes[i]);
            assertEq(ana.account.nextKeysAt(), 0);
            assertEq(ana.account.nextDailyKeyHash(), 0);
            assertEq(ana.account.nextRecoveryKeyHash(), 0);
            vm.warp(time);
            vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
            ana.account.confirmNewKeys(Key.Daily, daily, signature);
            vm.revertToState(start);
        }
    }

    /// What was signed with a key counts no more after a change, not even when the very same key comes back.
    function test_aKeyThatComesBackDoesNotBringItsSignaturesBack() public {
        Call[] memory calls = _one(address(0xCAFE), 0, "");
        Approval memory before = _approve(ana, Key.Daily, calls, 101, type(uint256).max);
        Approval memory beforeByPaper = _approve(ana, Key.Recovery, calls, 101, type(uint256).max);
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.replaceDailyKey, (keccak256("another"))));
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.replaceDailyKey, (keccak256(ana.daily))));
        assertEq(ana.account.dailyKeyHash(), keccak256(ana.daily));
        vm.expectRevert(NOT_SIGNED);
        ana.account.execute(calls, before);
        vm.expectRevert(NOT_SIGNED);
        ana.account.execute(calls, beforeByPaper);
        _run(ana, Key.Daily, calls);
    }

    function testFuzz_theWindowHasExactlyTheseEdges(uint256 moment, bool byPaper) public {
        uint256 asked = vm.getBlockTimestamp();
        assertEq(ana.account.nextKeysAt(), asked + 7 days);
        bytes32 digest = ana.account.takeOverDigest();
        (Key key, bytes memory publicKey) = byPaper ? (Key.Recovery, recovery) : (Key.Daily, daily);
        bytes memory signature = _signature(key, publicKey, digest);
        // Half of the runs at the four edges themselves.
        uint256[4] memory edges = [asked + 7 days - 1, asked + 7 days, asked + 37 days, asked + 37 days + 1];
        moment = moment % 2 == 0 ? edges[(moment >> 1) % 4] : bound(moment, asked, asked + 60 days);
        vm.warp(moment);
        bool open = moment >= asked + 7 days && moment <= asked + 37 days;
        (bool ok,) = self.call(abi.encodeCall(QuantumAccount.confirmNewKeys, (key, publicKey, signature)));
        assertEq(ok, open);
        assertEq(ana.account.recoveryKeyHash() == keccak256(recovery), open);
        assertEq(ana.account.dailyKeyHash() == keccak256(daily), open);
    }
}
