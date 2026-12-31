// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Base} from "./Base.sol";
import {Approval, Call, Key, QuantumAccount} from "../src/QuantumAccount.sol";

contract Bell {
    uint256 public rung;

    function ring() external {
        rung++;
    }
}

/// A real SLH-DSA key signed a real batch for the account of this test (scripts/vectors.ts). X Layer's own check for it
/// goes away here in every way a check can go away, and the owner still gets in.
contract RecoveryTest is Base {
    address constant BELL = address(0xBE11);
    uint256 constant DEADLINE = 4_102_444_800; // the year 2100

    string json = vm.readFile("./test/vectors/recovery.json");
    bytes recovery = vm.parseJsonBytes(json, ".publicKey");
    bytes signature = vm.parseJsonBytes(json, ".signature");
    QuantumAccount account;
    Call[] calls;

    function setUp() public {
        _setUpAccounts();
        vm.etch(BELL, address(new Bell()).code);
        account = factory.create(keccak256("daily"), keccak256(recovery));
        calls.push(Call(BELL, 0, abi.encodeCall(Bell.ring, ())));
        bytes32 digest = account.executeDigest(Key.Recovery, calls, 77, DEADLINE, address(0));
        string memory again = string.concat("sign again: node scripts/vectors.ts ", vm.toString(digest));
        assertEq(digest, vm.parseJsonBytes32(json, ".digest"), again);
    }

    function _deliver(uint256 gas) private returns (bool ok) {
        Approval memory approval = Approval(77, DEADLINE, address(0), Key.Recovery, recovery, signature);
        (ok,) = address(account).call{gas: gas}(abi.encodeCall(QuantumAccount.execute, (calls, approval)));
    }

    function _getsIn() private {
        assertTrue(_deliver(5_000_000));
        assertEq(Bell(BELL).rung(), 1);
    }

    function test_nothingAnswers() public {
        vm.etch(SLH_DSA, "");
        _getsIn();
    }

    function test_theCheckRefusesEverybody() public {
        vm.etch(SLH_DSA, hex"60205ff3"); // a word of zeros
        _getsIn();
    }

    function test_theCheckReverts() public {
        vm.etch(SLH_DSA, hex"5f5ffd");
        _getsIn();
    }

    /// The way a precompile fails: with all the gas it was given.
    function test_theCheckBurnsItsGas() public {
        vm.etch(SLH_DSA, hex"fe");
        _getsIn();
    }

    function test_theCheckAnswersInAnotherFormat() public {
        vm.etch(SLH_DSA, hex"60015f5360015ff3"); // one byte with a 1 in it
        _getsIn();
    }

    /// No amount of gas makes a wrong signature pass, whichever of the two checks runs out of it.
    function testFuzz_gasNeverMakesAWrongSignatureRight(uint256 gas, uint256 place, bool checkIsThere) public {
        if (!checkIsThere) vm.etch(SLH_DSA, "");
        signature[place % signature.length] ^= 0x01;
        assertFalse(_deliver(bound(gas, 50_000, 6_000_000)));
        assertEq(Bell(BELL).rung(), 0);
    }

    /// Too little gas stops a right signature without using it up.
    function test_tooLittleGasCostsNothing() public {
        vm.etch(SLH_DSA, "");
        assertFalse(_deliver(700_000));
        assertFalse(account.isNonceUsed(Key.Recovery, 77));
        _getsIn();
    }
}
