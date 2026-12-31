// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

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

    function _set(uint256 value) private view returns (bytes memory) {
        return abi.encodeCall(Target.set, (value));
    }

    function _expired(Approval memory approval) private pure returns (bytes memory) {
        return abi.encodeWithSelector(QuantumAccount.Expired.selector, approval.deadline);
    }

    // ------------------------------------------------------------ creating

    function test_addressIsKnownAndCanReceiveBeforeItExists() public {
        bytes32 daily = keccak256("daily");
        bytes32 recovery = keccak256("recovery");
        address at = factory.accountOf(daily, recovery);
        assertEq(at.code.length, 0);
        vm.deal(address(this), 1 ether);
        payable(at).transfer(1 ether);

        assertEq(address(factory.create(daily, recovery)), at);
        assertEq(at.balance, 1 ether);
        assertEq(factory.numberOf(at), 3); // after ana and budi
        assertEq(QuantumAccount(payable(at)).dailyKeyHash(), daily);
        assertEq(QuantumAccount(payable(at)).recoveryKeyHash(), recovery);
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
        address at = factory.accountOf(keccak256(daily), keccak256(recovery));
        Call[] memory calls = _one(address(target), 0.4 ether, _set(7));

        // The digest has to be known before the account exists: build it the way the kit does.
        uint256 snapshot = vm.snapshotState();
        QuantumAccount early = factory.create(keccak256(daily), keccak256(recovery));
        bytes32 digest = early.executeDigest(calls, 1, block.timestamp + 60);
        vm.revertToState(snapshot);
        assertEq(at.code.length, 0);

        Approval memory approval =
            Approval(1, block.timestamp + 60, Key.Daily, daily, _signature(Key.Daily, daily, digest));
        vm.deal(courier, 1 ether);
        vm.prank(courier);
        factory.createAndExecute{value: 1 ether}(keccak256(daily), keccak256(recovery), calls, approval);
        assertEq(target.number(), 7);
        assertEq(target.caller(), at);
        assertEq(at.balance, 0.6 ether);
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
        assertTrue(ana.account.isNonceUsed(approval.nonce));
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
        what = what % 9;
        if (what == 0) calls[0].value += by;
        else if (what == 1) calls[1].target = address(uint160(calls[1].target) ^ uint160(by));
        else if (what == 2) calls[0].data = _set(42 + by);
        else if (what == 3) approval.nonce ^= by;
        else if (what == 4) approval.deadline += by;
        else if (what == 5) (calls[0], calls[1]) = (calls[1], calls[0]);
        else if (what == 6) approval.signature[by % 3309] ^= 0x01;
        else if (what == 7) approval.publicKey[by % 1952] ^= 0x01;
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
        assertFalse(ana.account.isNonceUsed(approval.nonce));
    }

    function test_callIntoNothingFails() public {
        _runFails(
            ana, Key.Daily, courier, _set(1), abi.encodeWithSelector(QuantumAccount.NoContract.selector, courier)
        );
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
        vm.clearMockedCalls();
        ana.account.execute(calls, approval);
    }

    /// Without the network's check the daily key is out, and the recovery key asks the contract instead.
    function test_withoutTheNetworksCheckOnlyTheContractIsAsked() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory daily = _approve(ana, Key.Daily, calls);
        Approval memory recovery = _approve(ana, Key.Recovery, calls);
        vm.etch(ML_DSA, "");
        vm.etch(SLH_DSA, "");
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, daily);
        // The test's stand-in signature is no real one, so the contract refuses it. kit/test signs a real one.
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, recovery);
    }

    // ------------------------------------------------------------ fee rights

    function test_feeRightsNeedTheRecoveryKey() public {
        bytes memory handover = abi.encodeCall(Target.setFeeRecipient, (bytes32(uint256(1)), courier));
        _runFails(
            ana,
            Key.Daily,
            address(target),
            handover,
            abi.encodeWithSelector(QuantumAccount.NeedsRecoveryKey.selector)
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
        bytes memory error = abi.encodeWithSelector(QuantumAccount.NeedsRecoveryKey.selector);
        address self = address(ana.account);
        _runFails(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.replaceDailyKey, bytes32("x")), error);
        _runFails(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.replaceRecoveryKey, bytes32("x")), error);
    }

    function test_nobodyChangesKeysFromOutside() public {
        vm.startPrank(courier);
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.replaceDailyKey(bytes32("x"));
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.replaceRecoveryKey(bytes32("x"));
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.requestRecoveryKey(bytes32("x"));
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.dropRecoveryKeyRequest();
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.voidSignatures();
        vm.expectRevert(QuantumAccount.NotTheAccount.selector);
        ana.account.voidNonce(1);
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

    function test_lostPaper_newRecoveryKeyAfterTheWait() public {
        bytes memory next = _bytes(32, "next recovery");
        address self = address(ana.account);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
        ana.account.confirmRecoveryKey();

        _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.requestRecoveryKey, keccak256(next)));
        uint256 at = block.timestamp + 7 days;
        assertEq(ana.account.nextRecoveryKeyAt(), at);
        vm.warp(at - 1);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, at));
        ana.account.confirmRecoveryKey();

        vm.warp(at);
        ana.account.confirmRecoveryKey();
        assertEq(ana.account.nextRecoveryKeyHash(), 0);
        ana.recovery = next;
        _run(ana, Key.Recovery, address(target), _set(3));
        assertEq(target.number(), 3);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
        ana.account.confirmRecoveryKey();
    }

    /// A thief with the device asks for a recovery key of their own. The owner's paper ends that.
    function test_stolenDevice_ownerWins() public {
        address self = address(ana.account);
        _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.requestRecoveryKey, keccak256("thief")));
        vm.warp(block.timestamp + 6 days);
        bytes memory next = _bytes(1952, "next daily");
        _run(ana, Key.Recovery, self, abi.encodeCall(QuantumAccount.replaceDailyKey, keccak256(next)));
        assertEq(ana.account.nextRecoveryKeyHash(), 0);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
        ana.account.confirmRecoveryKey();
        _runFails(ana, Key.Daily, address(target), _set(1), abi.encodeWithSelector(QuantumAccount.NotSigned.selector));
    }

    function test_requestCanBeDropped() public {
        address self = address(ana.account);
        _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.requestRecoveryKey, bytes32("x")));
        _run(ana, Key.Daily, self, abi.encodeCall(QuantumAccount.dropRecoveryKeyRequest, ()));
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.TooEarly.selector, 0));
        ana.account.confirmRecoveryKey();
    }

    // ------------------------------------------------------------ taking signatures back

    function test_oneWaitingSignatureCanBeVoided() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory first = _approve(ana, Key.Daily, calls, 11, block.timestamp + 30 days);
        Approval memory second = _approve(ana, Key.Daily, calls, 12, block.timestamp + 30 days);
        _run(ana, Key.Daily, address(ana.account), abi.encodeCall(QuantumAccount.voidNonce, (11)));
        vm.expectRevert(abi.encodeWithSelector(QuantumAccount.NonceUsed.selector, 11));
        ana.account.execute(calls, first);
        ana.account.execute(calls, second);
    }

    function test_allWaitingSignaturesCanBeVoided() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory order = _approve(ana, Key.Daily, calls, 11, block.timestamp + 30 days);
        _run(ana, Key.Daily, address(ana.account), abi.encodeCall(QuantumAccount.voidSignatures, ()));
        vm.expectRevert(QuantumAccount.NotSigned.selector);
        ana.account.execute(calls, order);
        _run(ana, Key.Daily, address(target), _set(2));
        assertEq(target.number(), 2);
    }

    // ------------------------------------------------------------ ERC-1271

    function _message(Owner memory who, Key key, bytes32 hash) private returns (bytes memory) {
        bytes memory publicKey = key == Key.Daily ? who.daily : who.recovery;
        return abi.encode(key, publicKey, _signature(key, publicKey, who.account.messageDigest(hash)));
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
    }

    /// A signature under calls is never also a signature under a message, or the other way round.
    function test_messagesAndCallsDoNotMix() public {
        Call[] memory calls = _one(address(target), 0, _set(1));
        Approval memory approval = _approve(ana, Key.Daily, calls);
        bytes32 digest = ana.account.executeDigest(calls, approval.nonce, approval.deadline);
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
