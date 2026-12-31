// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Base, StandIn} from "./Base.sol";
import {Approval, Call, Key, QuantumAccount} from "../src/QuantumAccount.sol";
import {QuantumFactory} from "../src/QuantumFactory.sol";
import {SlhDsaVerifier} from "../src/SlhDsaVerifier.sol";

contract Target {
    uint256 public number;
    address public caller;

    error Refused(uint256 why);

    function set(uint256 value) external payable {
        number = value;
        caller = msg.sender;
    }

    function refuse(uint256 why) external pure {
        revert Refused(why);
    }

    /// The same call as on a coin's hook.
    function setFeeRecipient(bytes32, address to) external {
        caller = to;
    }
}

/// Tries to run a second signed batch from inside the first.
contract Reentrant {
    function enter(QuantumAccount account, Call[] calldata calls, Approval calldata approval) external {
        account.execute(calls, approval);
    }
}

contract QuantumAccountTest is Base {
    Target target = new Target();
    Owner ana;
    Owner budi;
    address courier = makeAddr("courier");

    function setUp() public {
        _setUpAccounts();
        ana = _owner("ana");
        budi = _owner("budi");
        vm.deal(address(ana.account), 10 ether);
    }

    function _set(uint256 value) private pure returns (bytes memory) {
        return abi.encodeCall(Target.set, (value));
    }

    function _expired(Approval memory approval) private pure returns (bytes memory) {
        return abi.encodeWithSelector(QuantumAccount.Expired.selector, approval.deadline);
    }

    // ------------------------------------------------------------ creating

    function test_addressIsKnownAndCanReceiveBeforeItExists() public {
        bytes32 daily = keccak256("daily");
        bytes32 recovery = keccak256("recovery");
        address account = factory.accountOf(daily, recovery);
        assertEq(account.code.length, 0);
        vm.deal(address(this), 1 ether);
        payable(account).transfer(1 ether);

        assertEq(address(factory.create(daily, recovery)), account);
        assertEq(account.balance, 1 ether);
        assertEq(factory.numberOf(account), 3); // after ana and budi
        assertEq(QuantumAccount(payable(account)).dailyKeyHash(), daily);
        assertEq(QuantumAccount(payable(account)).recoveryKeyHash(), recovery);
    }

    function test_creatingTwiceChangesNothing() public {
        assertEq(address(factory.create(keccak256(ana.daily), keccak256(ana.recovery))), address(ana.account));
        assertEq(factory.numberOf(address(ana.account)), 1);
        assertEq(factory.accountCount(), 2);
        assertEq(factory.numberOf(address(target)), 0);
    }

    function test_nobodyElseCanSetTheFirstKeys() public {
        vm.expectRevert(QuantumAccount.NotTheFactory.selector);
        ana.account.initialize(keccak256("x"), keccak256("y"));
        QuantumAccount implementation = factory.implementation();
        vm.expectRevert(QuantumAccount.NotTheFactory.selector);
        implementation.initialize(keccak256("x"), keccak256("y"));
        vm.prank(address(factory));
        vm.expectRevert(QuantumAccount.AlreadySetUp.selector);
        ana.account.initialize(keccak256("x"), keccak256("y"));
    }

    function test_needsBothKeys() public {
        vm.expectRevert(QuantumAccount.MissingKey.selector);
        factory.create(0, keccak256("y"));
        vm.expectRevert(QuantumAccount.MissingKey.selector);
        factory.create(keccak256("x"), 0);
    }

    function test_createFundAndUseInOneTransaction() public {
        bytes memory daily = _bytes(1952, "new daily");
        bytes memory recovery = _bytes(32, "new recovery");
        address account = factory.accountOf(keccak256(daily), keccak256(recovery));
        Call[] memory calls = _one(address(target), 0.4 ether, _set(7));

        // The digest has to be known before the account exists: build it the way the kit does.
        uint256 snapshot = vm.snapshotState();
        QuantumAccount early = factory.create(keccak256(daily), keccak256(recovery));
        bytes32 digest = early.executeDigest(Key.Daily, calls, 1, vm.getBlockTimestamp() + 60, address(0));
        vm.revertToState(snapshot);
        assertEq(account.code.length, 0);

        Approval memory approval = Approval(
            1, vm.getBlockTimestamp() + 60, address(0), Key.Daily, daily, _signature(Key.Daily, daily, digest)
        );
        vm.deal(courier, 1 ether);
        vm.prank(courier);
        factory.createAndExecute{value: 1 ether}(keccak256(daily), keccak256(recovery), calls, approval);
        assertEq(target.number(), 7);
        assertEq(target.caller(), account);
        assertEq(account.balance, 0.6 ether);
        assertEq(address(target).balance, 0.4 ether);
    }

    /// Somebody creating the account a moment earlier must not stop its first action.
    function test_firstActionSurvivesAnEarlierCreation() public {
        Call[] memory calls = _one(address(target), 0, _set(8));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        factory.createAndExecute(keccak256(ana.daily), keccak256(ana.recovery), calls, approval);
        assertEq(target.number(), 8);
    }

    // ------------------------------------------------------------ signed calls

    function test_dailyKeyRunsCallsThroughAnyCourier() public {
        Call[] memory calls = new Call[](2);
        calls[0] = Call(address(target), 1 ether, _set(42));
        calls[1] = Call(courier, 2 ether, "");
        Approval memory approval = _approve(ana, Key.Daily, calls);
        vm.prank(courier);
        ana.account.execute(calls, approval);
        assertEq(target.number(), 42);
        assertEq(target.caller(), address(ana.account));
        assertEq(courier.balance, 2 ether);
        assertEq(address(ana.account).balance, 7 ether);
        assertTrue(ana.account.isNonceUsed(Key.Daily, approval.nonce));
        assertFalse(ana.account.isNonceUsed(Key.Recovery, approval.nonce));
    }

    function test_recoveryKeyCanDoTheSame() public {
        _run(ana, Key.Recovery, address(target), _set(43));
        assertEq(target.number(), 43);
    }

    function test_signatureWorksOnce() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        ana.account.execute(calls, approval);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.NonceUsed.selector, approval.nonce));
        ana.account.execute(calls, approval);
    }

    function test_signatureRunsOut() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        vm.warp(approval.deadline);
        uint256 snapshot = vm.snapshotState();
        ana.account.execute(calls, approval);
        vm.revertToState(snapshot);
        vm.warp(approval.deadline + 1);
        vm.expectRevert(_expired(approval));
        ana.account.execute(calls, approval);
    }

    /// A courier that changes anything at all holds a signature for something else.
    function testFuzz_courierCannotChangeAnything(uint256 what, uint256 by) public {
        by = bound(by, 1, type(uint64).max);
        Call[] memory calls = new Call[](2);
        calls[0] = Call(address(target), 1 ether, _set(42));
        calls[1] = Call(courier, 1 ether, "");
        Approval memory approval = _approve(ana, Key.Daily, calls);
        QuantumAccount account = ana.account;
        what = what % 10;
        if (what == 0) calls[0].value += by;
        else if (what == 1) calls[1].target = address(uint160(calls[1].target) ^ uint160(by));
        else if (what == 2) calls[0].data = _set(42 + by);
        else if (what == 3) approval.nonce ^= by;
        else if (what == 4) approval.deadline += by;
        else if (what == 5) (calls[0], calls[1]) = (calls[1], calls[0]);
        else if (what == 6) approval.signature[by % 3309] ^= 0x01;
        else if (what == 7) approval.publicKey[by % 1952] ^= 0x01;
        else if (what == 8) approval.courier = address(this); // somebody else than who it was signed for
        else account = budi.account; // the same keys and calls, on another account
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        account.execute(calls, approval);
        assertEq(target.number(), 0);
    }

    function test_leavingACallOutOrAddingOneBreaksTheSignature() public {
        Call[] memory calls = new Call[](2);
        calls[0] = Call(address(target), 0, _set(42));
        calls[1] = Call(courier, 1 ether, "");
        Approval memory approval = _approve(ana, Key.Daily, calls);
        Call[] memory fewer = _one(address(target), 0, _set(42));
        Call[] memory more = new Call[](3);
        (more[0], more[1], more[2]) = (calls[0], calls[1], calls[1]);
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(fewer, approval);
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(more, approval);
    }

    function test_oneKeyCannotPassForTheOther() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        approval.key = Key.Recovery;
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);
        approval = _approve(ana, Key.Recovery, calls);
        approval.key = Key.Daily;
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);
    }

    function test_signatureIsBoundToTheChain() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);
    }

    function test_allOrNothing() public {
        Call[] memory calls = new Call[](2);
        calls[0] = Call(address(target), 1 ether, _set(42));
        calls[1] = Call(address(target), 0, abi.encodeCall(Target.refuse, (9)));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        // The reason comes out as the target gave it.
        vm.expectRevert(abi.encodeWithSelector(Target.Refused.selector, 9));
        ana.account.execute(calls, approval);
        assertEq(target.number(), 0);
        assertEq(address(ana.account).balance, 10 ether);
        // Nothing happened, so the signature is still good for when the call would go through.
        assertFalse(ana.account.isNonceUsed(Key.Daily, approval.nonce));
    }

    // ------------------------------------------------------------ signed for one courier

    function test_onlyTheNamedCourierDelivers() public {
        Call[] memory calls = _one(address(target), 0, _set(5));
        Approval memory approval = _approveFor(courier, ana, Key.Daily, calls, 1, vm.getBlockTimestamp() + 30 days);
        bytes memory reason = abi.encodeWithSelector(QuantumAccount.NotTheCourier.selector, courier);
        vm.expectRevert(reason);
        ana.account.execute(calls, approval);
        // Not from inside something the courier was sent to either, and not through the factory.
        Reentrant around = new Reentrant();
        vm.prank(courier, courier);
        vm.expectRevert(reason);
        around.enter(ana.account, calls, approval);
        vm.prank(courier, courier);
        vm.expectRevert(reason);
        factory.createAndExecute(keccak256(ana.daily), keccak256(ana.recovery), calls, approval);
        // Saying that anybody may bring it breaks the signature.
        approval.courier = address(0);
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);

        approval.courier = courier;
        vm.prank(courier);
        ana.account.execute(calls, approval);
        assertEq(target.number(), 5);
    }

    /// Two orders of which only one shall happen are signed under the same nonce.
    function test_oneOfTwoOrders() public {
        Call[] memory profit = _one(address(target), 0, _set(10));
        Call[] memory stop = _one(address(target), 0, _set(20));
        Approval memory first = _approve(ana, Key.Daily, profit, 9, vm.getBlockTimestamp() + 7 days);
        Approval memory second = _approve(ana, Key.Daily, stop, 9, vm.getBlockTimestamp() + 7 days);
        ana.account.execute(stop, second);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.NonceUsed.selector, 9));
        ana.account.execute(profit, first);
        assertEq(target.number(), 20);
    }

    function test_callIntoNothingFails() public {
        _runFails(ana, Key.Daily, courier, _set(1), abi.encodeWithSelector(QuantumAccount.NoContract.selector, courier));
    }

    function test_noSecondBatchFromInsideTheFirst() public {
        Reentrant reentrant = new Reentrant();
        Call[] memory inner = _one(address(target), 0, _set(5));
        Approval memory innerApproval = _approve(ana, Key.Daily, inner);
        _runFails(
            ana,
            Key.Daily,
            address(reentrant),
            abi.encodeCall(Reentrant.enter, (ana.account, inner, innerApproval)),
            abi.encodeWithSelector(QuantumAccount.Busy.selector)
        );
    }

    function test_twoBatchesInOneTransaction() public {
        _run(ana, Key.Daily, address(target), _set(1));
        _run(ana, Key.Daily, address(target), _set(2));
        assertEq(target.number(), 2);
    }

    // ------------------------------------------------------------ what the network answers

    function test_onlyACleanYesCounts() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        bytes[5] memory answers = [
            abi.encode(uint256(0)),
            abi.encode(uint256(2)),
            abi.encode(uint256(1), uint256(0)),
            bytes(hex"01"),
            abi.encodePacked(bytes31(0))
        ];
        for (uint256 i = 0; i < answers.length; i++) {
            vm.mockCall(ML_DSA, bytes(""), answers[i]);
            vm.expectRevert(QuantumAccount.NotSigned.selector);
            ana.account.execute(calls, approval);
        }
        vm.mockCallRevert(ML_DSA, bytes(""), bytes(""));
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);
        // A check that fails and says "yes" in the same breath has failed.
        vm.mockCallRevert(ML_DSA, bytes(""), abi.encode(uint256(1)));
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);
        vm.clearMockedCalls();
        ana.account.execute(calls, approval);
    }

    /// Without the network's check the daily key is out. Recovery.t.sol has the other key.
    function test_withoutTheNetworksCheckTheDailyKeyIsOut() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        vm.etch(ML_DSA, "");
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, approval);
    }

    // ------------------------------------------------------------ fee rights

    function test_feeRightsNeedTheRecoveryKey() public {
        bytes memory handover = abi.encodeCall(Target.setFeeRecipient, (bytes32(uint256(1)), courier));
        _runFails(
            ana, Key.Daily, address(target), handover, abi.encodeWithSelector(QuantumAccount.NeedsRecoveryKey.selector)
        );
        _run(ana, Key.Recovery, address(target), handover);
        assertEq(target.caller(), courier);
    }

    // ------------------------------------------------------------ keys

    function test_recoveryKeyReplacesTheDailyKeyAtOnce() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory old = _approve(ana, Key.Daily, calls);
        bytes memory next = _bytes(1952, "next daily");
        _run(ana, Key.Recovery, address(ana.account), abi.encodeCall(QuantumAccount.replaceDailyKey, keccak256(next)));

        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, old);
        Approval memory again = _approve(ana, Key.Daily, calls);
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, again);

        ana.daily = next;
        _run(ana, Key.Daily, address(target), _set(2));
        assertEq(target.number(), 2);
    }

    function test_recoveryKeyCanSwitchTheDailyKeyOff() public {
        _run(ana, Key.Recovery, address(ana.account), abi.encodeCall(QuantumAccount.replaceDailyKey, bytes32(0)));
        _runFails(ana, Key.Daily, address(target), _set(1), abi.encodeWithSelector(QuantumAccount.NotSigned.selector));
        _run(ana, Key.Recovery, address(target), _set(2));
        assertEq(target.number(), 2);
    }

    function test_dailyKeyCannotChangeKeysAtOnce() public {
        bytes memory reason = abi.encodeWithSelector(QuantumAccount.NeedsRecoveryKey.selector);
        address self = address(ana.account);
        _runFails(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.replaceDailyKey, bytes32("x")), reason);
        _runFails(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.replaceRecoveryKey, bytes32("x")), reason);
    }

    function test_nobodyChangesKeysFromOutside() public {
        vm.startPrank(courier);
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.replaceDailyKey(bytes32("x"));
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.replaceRecoveryKey(bytes32("x"));
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.requestNewKeys(bytes32("x"), bytes32("y"));
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.dropNewKeys();
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.voidSignatures();
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.voidNonce(Key.Daily, 1);
    }

    function test_recoveryKeyReplacesItself() public {
        bytes memory next = _bytes(32, "next recovery");
        address self = address(ana.account);
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.replaceRecoveryKey, keccak256(next)));
        _runFails(
            ana, Key.Recovery, address(target), _set(1), abi.encodeWithSelector(QuantumAccount.NotSigned.selector)
        );
        ana.recovery = next;
        _run(ana, Key.Recovery, address(target), _set(2));
        _runFails(
            ana,
            Key.Recovery,
            self,
            abi.encodeCall(QuantumAccount.replaceRecoveryKey, bytes32(0)),
            abi.encodeWithSelector(QuantumAccount.MissingKey.selector)
        );
    }

    // ------------------------------------------------------------ new words after a lost paper

    function _request(bytes memory daily, bytes memory recovery) private pure returns (bytes memory) {
        return abi.encodeCall(QuantumAccount.requestNewKeys, (keccak256(daily), keccak256(recovery)));
    }

    function _nothingToConfirm() private {
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
        ana.account.confirmNewKeys(Key.Daily, "", "");
    }

    /// Whoever sends the last step, both keys of the new words are in place after it and the lost paper opens nothing.
    /// TakeOver.t.sol has the rest of that step.
    function test_lostPaper_newKeysAfterTheWait() public {
        bytes memory daily = _bytes(1952, "daily key of the new words");
        bytes memory recovery = _bytes(32, "recovery key of the new words");
        _nothingToConfirm();
        _run(ana, Key.Daily, address(ana.account), _request(daily, recovery));
        uint256 time = vm.getBlockTimestamp() + 7 days;
        assertEq(ana.account.nextKeysAt(), time);
        vm.warp(time - 1);
        bytes memory takeOver = _signature(Key.Daily, daily, ana.account.takeOverDigest());
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, time));
        ana.account.confirmNewKeys(Key.Daily, daily, takeOver);

        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory order = _approve(ana, Key.Daily, calls, 11, time + 30 days);
        vm.warp(time);
        vm.prank(makeAddr("stranger"));
        ana.account.confirmNewKeys(Key.Daily, daily, takeOver);
        _nothingToConfirm();

        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, order);
        bytes memory reason = abi.encodeWithSelector(QuantumAccount.NotSigned.selector);
        _runFails(ana, Key.Daily, address(target), _set(2), reason);
        _runFails(ana, Key.Recovery, address(target), _set(2), reason);
        (ana.daily, ana.recovery) = (daily, recovery);
        _run(ana, Key.Daily, address(target), _set(3));
        _run(ana, Key.Recovery, address(target), _set(4));
        assertEq(target.number(), 4);
    }

    function test_aForgottenRequestRunsOut() public {
        bytes memory daily = _bytes(1952, "daily key of the new words");
        _run(ana, Key.Daily, address(ana.account), _request(daily, "recovery"));
        bytes memory takeOver = _signature(Key.Daily, daily, ana.account.takeOverDigest());
        uint256 last = vm.getBlockTimestamp() + 37 days;
        vm.warp(last);
        uint256 snapshot = vm.snapshotState();
        ana.account.confirmNewKeys(Key.Daily, daily, takeOver);
        vm.revertToState(snapshot);
        vm.warp(last + 1);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.Expired.selector, last));
        ana.account.confirmNewKeys(Key.Daily, daily, takeOver);
        _run(ana, Key.Recovery, address(target), _set(2));
        _run(ana, Key.Daily, address(ana.account), _request("daily", "recovery")); // and can be made again
        assertEq(ana.account.nextKeysAt(), last + 1 + 7 days);
    }

    function test_requestNeedsBothKeys() public {
        bytes memory reason = abi.encodeWithSelector(QuantumAccount.MissingKey.selector);
        address self = address(ana.account);
        _runFails(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.requestNewKeys, (0, bytes32("y"))), reason);
        _runFails(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.requestNewKeys, (bytes32("x"), 0)), reason);
    }

    function test_requestCanBeDropped() public {
        address self = address(ana.account);
        _run(ana, Key.Daily, self, _request("daily", "recovery"));
        _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.dropNewKeys, ()));
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _nothingToConfirm();
    }

    /// The seven days begin anew with every request, and the one before is reported as gone.
    function test_aSecondRequestTakesThePlaceOfTheFirst() public {
        address self = address(ana.account);
        _run(ana, Key.Daily, self, _request("daily", "recovery"));
        vm.warp(vm.getBlockTimestamp() + 6 days);
        Call[] memory second = _one(self, 0, _request("daily 2", "recovery 2"));
        Approval memory approval = _approve(ana, Key.Daily, second);
        vm.expectEmit(self);
        emit QuantumAccount.NewKeysDropped(keccak256("daily"), keccak256("recovery"));
        ana.account.execute(second, approval);
        assertEq(ana.account.nextKeysAt(), vm.getBlockTimestamp() + 7 days);
        assertEq(ana.account.nextDailyKeyHash(), keccak256("daily 2"));
    }

    // ------------------------------------------------------------ a stolen daily key

    /// A thief with the device asks for keys of their own. The owner's paper ends that.
    function test_stolenDevice_ownerWins() public {
        address self = address(ana.account);
        _run(ana, Key.Daily, self, _request("thief", "thief's paper"));
        vm.warp(vm.getBlockTimestamp() + 6 days);
        bytes memory next = _bytes(1952, "next daily");
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.replaceDailyKey, keccak256(next)));
        vm.warp(vm.getBlockTimestamp() + 30 days);
        _nothingToConfirm();
        _runFails(ana, Key.Daily, address(target), _set(1), abi.encodeWithSelector(QuantumAccount.NotSigned.selector));
    }

    /// Whatever the thief does between the owner's signature and its arrival, the first try goes through.
    function testFuzz_nothingTheDailyKeyDoesStopsTheRecoveryKey(uint256 seed) public {
        address self = address(ana.account);
        _run(ana, Key.Daily, self, _request("thief", "thief's paper"));
        vm.warp(vm.getBlockTimestamp() + (seed % 7 days));
        Call[] memory rescue = _one(self, 0, abi.encodeCall(QuantumAccount.replaceDailyKey, keccak256("clean")));
        Approval memory byOwner = _approve(ana, Key.Recovery, rescue, 77, vm.getBlockTimestamp() + 600);

        // Everything the daily key can say to its own account, drawn at random.
        for (uint256 i = 0; i < 8; i++) {
            uint256 pick = uint256(keccak256(abi.encode(seed, i))) % 5;
            if (pick == 0) {
                _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.voidSignatures, ()));
            } else if (pick == 1) {
                _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.voidNonce, (Key.Daily, 1_000 + i)));
            } else if (pick == 2) {
                _run(ana, Key.Daily, self, _request(abi.encode(i), "thief's paper"));
            } else if (pick == 3) {
                _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.dropNewKeys, ()));
            } else {
                _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.supportsInterface, (bytes4(0))));
            }
            vm.roll(vm.getBlockNumber() + 1);
        }
        Call[] memory none = new Call[](0);
        ana.account.execute(none, _approve(ana, Key.Daily, none, 77, vm.getBlockTimestamp() + 600)); // the owner's own nonce
        _runFails(
            ana,
            Key.Daily,
            self,
            abi.encodeCall(QuantumAccount.voidNonce, (Key.Recovery, 77)),
            abi.encodeWithSelector(QuantumAccount.NeedsRecoveryKey.selector)
        );

        ana.account.execute(rescue, byOwner);
        assertEq(ana.account.dailyKeyHash(), keccak256("clean"));
        assertEq(ana.account.nextKeysAt(), 0);
        _runFails(ana, Key.Daily, address(target), _set(1), abi.encodeWithSelector(QuantumAccount.NotSigned.selector));
    }

    /// A batch of the recovery key that a courier kept back dies with the next one that arrives.
    function test_aRecoveryBatchThatWasKeptBackDies() public {
        address self = address(ana.account);
        Call[] memory one = _one(self, 0, abi.encodeCall(QuantumAccount.replaceDailyKey, keccak256("one")));
        Approval memory keptBack = _approve(ana, Key.Recovery, one);
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.replaceDailyKey, keccak256("two")));
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(one, keptBack);
        assertEq(ana.account.dailyKeyHash(), keccak256("two"));
    }

    // ------------------------------------------------------------ taking signatures back

    function test_oneWaitingSignatureCanBeVoided() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory first = _approve(ana, Key.Daily, calls, 11, vm.getBlockTimestamp() + 30 days);
        Approval memory second = _approve(ana, Key.Daily, calls, 12, vm.getBlockTimestamp() + 30 days);
        _run(ana, Key.Daily, address(ana.account), abi.encodeCall(QuantumAccount.voidNonce, (Key.Daily, 11)));
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.NonceUsed.selector, 11));
        ana.account.execute(calls, first);
        ana.account.execute(calls, second);
    }

    function test_allWaitingSignaturesCanBeVoided() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory order = _approve(ana, Key.Daily, calls, 11, vm.getBlockTimestamp() + 30 days);
        _run(ana, Key.Daily, address(ana.account), abi.encodeCall(QuantumAccount.voidSignatures, ()));
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, order);
        _run(ana, Key.Daily, address(target), _set(2));
        assertEq(target.number(), 2);
    }

    /// Whoever could sign once cannot have signed for a time after the signatures are voided: the next epoch follows
    /// from a block that does not exist yet.
    function test_nobodyKnowsTheNextEpoch() public {
        address self = address(ana.account);
        vm.roll(1_000);
        uint256 guess = uint256(keccak256(abi.encode(ana.account.epochOf(Key.Daily), blockhash(999))));
        vm.roll(1_001);
        _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.voidSignatures, ()));
        uint256 epoch = ana.account.epochOf(Key.Daily);
        assertNotEq(epoch, guess);
        assertEq(epoch, uint256(keccak256(abi.encode(uint256(0), blockhash(1_000)))));
        assertEq(ana.account.epochOf(Key.Recovery), 0);
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.voidSignatures, ()));
        assertNotEq(ana.account.epochOf(Key.Daily), epoch);
        assertNotEq(ana.account.epochOf(Key.Recovery), 0);
    }

    // ------------------------------------------------------------ ERC-1271

    function _message(Owner memory who, Key key, bytes32 hash) private returns (bytes memory) {
        bytes memory publicKey = key == Key.Daily ? who.daily : who.recovery;
        return abi.encode(key, publicKey, _signature(key, publicKey, who.account.messageDigest(key, hash)));
    }

    function test_signedMessages() public {
        bytes32 hash = keccak256("hello");
        bytes memory byDaily = _message(ana, Key.Daily, hash);
        bytes memory byRecovery = _message(ana, Key.Recovery, hash);
        assertEq(ana.account.isValidSignature(hash, byDaily), bytes4(0x1626ba7e));
        assertEq(ana.account.isValidSignature(hash, byRecovery), bytes4(0x1626ba7e));
        assertEq(ana.account.isValidSignature(keccak256("bye"), byDaily), bytes4(0xffffffff));
        assertEq(budi.account.isValidSignature(hash, byDaily), bytes4(0xffffffff));
        _run(ana, Key.Daily, address(ana.account), abi.encodeCall(QuantumAccount.voidSignatures, ()));
        assertEq(ana.account.isValidSignature(hash, byDaily), bytes4(0xffffffff));
        assertEq(ana.account.isValidSignature(hash, byRecovery), bytes4(0x1626ba7e));
        _run(ana, Key.Recovery, address(ana.account), abi.encodeCall(QuantumAccount.voidSignatures, ()));
        assertEq(ana.account.isValidSignature(hash, byRecovery), bytes4(0xffffffff));
    }

    /// A signature under calls is never also a signature under a message, or the other way round.
    function test_messagesAndCallsDoNotMix() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        bytes32 digest = ana.account.executeDigest(Key.Daily, calls, approval.nonce, approval.deadline, address(0));
        assertEq(
            ana.account.isValidSignature(digest, abi.encode(Key.Daily, approval.publicKey, approval.signature)),
            bytes4(0xffffffff)
        );
    }

    function testFuzz_brokenMessageSignaturesNeverPass(bytes calldata junk) public view {
        (bool ok, bytes memory answer) =
            address(ana.account).staticcall(abi.encodeCall(QuantumAccount.isValidSignature, (bytes32("x"), junk)));
        assertTrue(!ok || abi.decode(answer, (bytes4)) == bytes4(0xffffffff));
    }

    // ------------------------------------------------------------ the rest

    function test_receivesNfts() public view {
        assertEq(ana.account.onERC721Received(address(0), address(0), 0, ""), bytes4(0x150b7a02));
        assertEq(ana.account.onERC1155Received(address(0), address(0), 0, 0, ""), bytes4(0xf23a6e61));
        uint256[] memory none = new uint256[](0);
        assertEq(ana.account.onERC1155BatchReceived(address(0), address(0), none, none, ""), bytes4(0xbc197c81));
        assertTrue(ana.account.supportsInterface(0x01ffc9a7));
        assertTrue(ana.account.supportsInterface(0x150b7a02));
        assertTrue(ana.account.supportsInterface(0x4e2312e0));
        assertFalse(ana.account.supportsInterface(0xffffffff));
    }

    function test_unknownCallsFail() public {
        (bool ok,) = address(ana.account).call(abi.encodeWithSignature("owner()"));
        assertFalse(ok);
    }
}
