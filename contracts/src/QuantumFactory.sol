// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Approval, Call, QuantumAccount} from "./QuantumAccount.sol";
import {SlhDsaVerifier} from "./SlhDsaVerifier.sol";

/// @title Creates quantum accounts
/// @notice The address of an account follows from its first two keys, so it is known, and can receive, before the account
///         exists. Anybody can create any account: it only ever obeys its own keys.
contract QuantumFactory {
    QuantumAccount public immutable implementation;

    /// Accounts are numbered in the order they were created, from 1. Zero for every other address.
    mapping(address account => uint256) public numberOf;
    uint256 public accountCount;

    event AccountCreated(address indexed account, uint256 number, bytes32 dailyKeyHash, bytes32 recoveryKeyHash);

    constructor() {
        implementation = new QuantumAccount(new SlhDsaVerifier());
    }

    /// @notice Where the account of these two keys is, or will be.
    function accountOf(bytes32 dailyKeyHash, bytes32 recoveryKeyHash) public view returns (address) {
        return Clones.predictDeterministicAddress(address(implementation), _salt(dailyKeyHash, recoveryKeyHash));
    }

    /// @notice Creates the account of these two keys, or returns it if it is already there.
    function create(bytes32 dailyKeyHash, bytes32 recoveryKeyHash) public returns (QuantumAccount account) {
        account = QuantumAccount(payable(accountOf(dailyKeyHash, recoveryKeyHash)));
        if (numberOf[address(account)] != 0) return account;

        Clones.cloneDeterministic(address(implementation), _salt(dailyKeyHash, recoveryKeyHash));
        account.initialize(dailyKeyHash, recoveryKeyHash);
        uint256 number = ++accountCount;
        numberOf[address(account)] = number;
        emit AccountCreated(address(account), number, dailyKeyHash, recoveryKeyHash);
    }

    /// @notice Creates the account and runs its first signed calls in one transaction. OKB sent along goes to the account.
    function createAndExecute(
        bytes32 dailyKeyHash,
        bytes32 recoveryKeyHash,
        Call[] calldata calls,
        Approval calldata approval
    ) external payable {
        create(dailyKeyHash, recoveryKeyHash).execute{value: msg.value}(calls, approval);
    }

    function _salt(bytes32 dailyKeyHash, bytes32 recoveryKeyHash) private pure returns (bytes32) {
        return keccak256(abi.encode(dailyKeyHash, recoveryKeyHash));
    }
}
