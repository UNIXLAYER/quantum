// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {PostQuantum} from "./PostQuantum.sol";
import {SlhDsaVerifier} from "./SlhDsaVerifier.sol";

/// One action of an account.
struct Call {
    address target;
    uint256 value;
    bytes data;
}

/// The two keys of an account. They rest on different mathematics: ML-DSA-65 on lattices, SLH-DSA on hashes alone.
enum Key {
    Daily,
    Recovery
}

/// What comes along with the calls: which key signed them, once, until when, and for whom to deliver.
struct Approval {
    uint256 nonce;
    uint256 deadline;
    /// The only address that may deliver this, or zero for anybody. An order that waits for a price names its courier:
    /// otherwise whoever gets hold of the signature could move the price and deliver it in the same breath.
    address courier;
    Key key;
    bytes publicKey;
    bytes signature;
}

/// @title An X Layer account that only post-quantum keys can use
/// @notice The wallet that sends the transaction is a courier: it pays the gas and has no say. Every action carries a
///         signature by one of the account's two keys, and X Layer itself checks it.
///
///         The daily key (ML-DSA-65) lives on the owner's device and signs from day to day. The recovery key
///         (SLH-DSA-SHA2-128s) stays on paper. It can do all the daily key can, it replaces a lost or stolen daily key
///         at once, and it alone can hand the fee rights of a coin to somebody else. Whoever has the daily key cannot
///         keep the recovery key from any of this: the two share no nonces and no epoch.
///
///         No owner, no admin, no guardian, and no way to change this code. No elliptic curve key has any power here.
contract QuantumAccount {
    /// How long the owner has to stop new keys that were asked for with the daily key.
    uint256 public constant NEW_KEYS_DELAY = 7 days;
    /// How long after that they can still be put in place.
    uint256 public constant NEW_KEYS_WINDOW = 30 days;

    /// What a coin's hook calls the handover of its creator fees. A thief with the daily key can spend what is in the
    /// account, but the coin's income stays with the owner.
    bytes4 private constant SET_FEE_RECIPIENT = bytes4(keccak256("setFeeRecipient(bytes32,address)"));

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("UNIX Quantum Account");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant CALL_TYPEHASH = keccak256("Call(address target,uint256 value,bytes data)");
    bytes32 private constant EXECUTE_TYPEHASH = keccak256(
        "Execute(Call[] calls,uint256 nonce,uint256 deadline,address courier,uint256 epoch)Call(address target,uint256 value,bytes data)"
    );
    bytes32 private constant MESSAGE_TYPEHASH = keccak256("Message(bytes32 hash,uint256 epoch)");
    bytes32 private constant TAKE_OVER_TYPEHASH =
        keccak256("TakeOver(bytes32 dailyKeyHash,bytes32 recoveryKeyHash,uint256 time)");

    address private immutable FACTORY;
    SlhDsaVerifier private immutable VERIFIER;

    /// keccak256 of the ML-DSA-65 public key. Zero while the daily key is switched off.
    bytes32 public dailyKeyHash;
    /// keccak256 of the SLH-DSA public key.
    bytes32 public recoveryKeyHash;
    /// Part of everything a key signs, one for each key. When it changes, all that this key signed before is void.
    mapping(Key key => uint256) public epochOf;
    mapping(Key key => mapping(uint256 word => uint256 bits)) private _usedNonces;
    /// Two new keys asked for with the daily key, and when they can take over. All zero without a request.
    bytes32 public nextDailyKeyHash;
    bytes32 public nextRecoveryKeyHash;
    uint256 public nextKeysAt;

    /// Which key signed the calls that are running: 0 outside of `execute`.
    uint256 private transient _signer;
    uint256 private constant DAILY = 1;
    uint256 private constant RECOVERY = 2;

    event Executed(bytes32 indexed digest, uint256 nonce, Key key);
    event DailyKeyReplaced(bytes32 keyHash);
    event RecoveryKeyReplaced(bytes32 keyHash);
    event NewKeysRequested(bytes32 dailyKeyHash, bytes32 recoveryKeyHash, uint256 time);
    event NewKeysDropped(bytes32 dailyKeyHash, bytes32 recoveryKeyHash);
    event SignaturesVoided(Key key, uint256 epoch);
    event NonceVoided(Key key, uint256 nonce);

    error NotTheFactory();
    error AlreadySetUp();
    error MissingKey();
    error Busy();
    error Expired(uint256 time);
    error NotTheCourier(address courier);
    error NonceUsed(uint256 nonce);
    error NotSigned();
    error NoContract(address target);
    error NotTheAccount();
    error NeedsRecoveryKey();
    error TooEarly(uint256 time);

    constructor(SlhDsaVerifier verifier) {
        FACTORY = msg.sender;
        VERIFIER = verifier;
    }

    /// @notice Gives a new account its first two keys. The factory does this in the transaction that creates it.
    function initialize(bytes32 dailyKeyHash_, bytes32 recoveryKeyHash_) external {
        if (msg.sender != FACTORY) revert NotTheFactory();
        if (recoveryKeyHash != 0) revert AlreadySetUp();
        if (dailyKeyHash_ == 0 || recoveryKeyHash_ == 0) revert MissingKey();
        dailyKeyHash = dailyKeyHash_;
        recoveryKeyHash = recoveryKeyHash_;
    }

    receive() external payable {}

    // ---------------------------------------------------------------- actions

    /// @notice Runs signed calls in order. All of them go through or none does.
    /// @dev Anybody can send this unless the signature names a courier. OKB sent along stays in the account, so one
    ///      transaction can fund it and use it.
    function execute(Call[] calldata calls, Approval calldata approval) external payable {
        if (_signer != 0) revert Busy();
        if (block.timestamp > approval.deadline) revert Expired(approval.deadline);
        if (approval.courier != address(0) && approval.courier != msg.sender) revert NotTheCourier(approval.courier);

        bytes32 digest = executeDigest(approval.key, calls, approval.nonce, approval.deadline, approval.courier);
        if (!_isSigned(approval.key, digest, approval.publicKey, approval.signature)) revert NotSigned();
        _useNonce(approval.key, approval.nonce);
        emit Executed(digest, approval.nonce, approval.key);

        bool byRecoveryKey = approval.key == Key.Recovery;
        _signer = byRecoveryKey ? RECOVERY : DAILY;
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata item = calls[i];
            if (!byRecoveryKey && bytes4(item.data) == SET_FEE_RECIPIENT) revert NeedsRecoveryKey();
            // A call into nothing would count as a success.
            if (item.data.length != 0 && item.target.code.length == 0) revert NoContract(item.target);
            (bool ok, bytes memory answer) = item.target.call{value: item.value}(item.data);
            if (!ok) {
                assembly ("memory-safe") {
                    revert(add(answer, 0x20), mload(answer))
                }
            }
        }
        _signer = 0;
    }

    /// @notice What a key has to sign for `execute`: EIP-712, bound to this account and this chain.
    function executeDigest(Key key, Call[] calldata calls, uint256 nonce, uint256 deadline, address courier)
        public
        view
        returns (bytes32)
    {
        bytes32[] memory hashes = new bytes32[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata item = calls[i];
            hashes[i] = keccak256(abi.encode(CALL_TYPEHASH, item.target, item.value, keccak256(item.data)));
        }
        bytes32 all = keccak256(abi.encodePacked(hashes));
        return _typed(keccak256(abi.encode(EXECUTE_TYPEHASH, all, nonce, deadline, courier, epochOf[key])));
    }

    /// @notice ERC-1271, for apps that ask an account whether it signed something.
    /// @param signature abi.encode(Key key, bytes publicKey, bytes signature) over `messageDigest(key, hash)`.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (Key key, bytes calldata publicKey, bytes calldata signed) = _unpack(signature);
        bool valid = _isSigned(key, messageDigest(key, hash), publicKey, signed);
        return valid ? this.isValidSignature.selector : bytes4(0xffffffff);
    }

    /// @notice What a key has to sign for `isValidSignature`.
    function messageDigest(Key key, bytes32 hash) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(MESSAGE_TYPEHASH, hash, epochOf[key])));
    }

    // ---------------------------------------------------------------- keys, only as a signed call to the account itself

    /// @notice Puts another daily key in place, or none with zero. Everything signed before is void.
    function replaceDailyKey(bytes32 keyHash) external onlyRecoveryKey {
        _dropRequest();
        _setKeys(keyHash, recoveryKeyHash);
    }

    /// @notice Puts another recovery key in place. Everything signed before is void.
    function replaceRecoveryKey(bytes32 keyHash) external onlyRecoveryKey {
        _dropRequest();
        _setKeys(dailyKeyHash, keyHash);
    }

    /// @notice For an owner who lost the paper: the daily key asks for the two keys of new words and waits. Until they
    ///         take over, the present recovery key can still replace the daily key, which drops the request.
    function requestNewKeys(bytes32 dailyKeyHash_, bytes32 recoveryKeyHash_) external onlyAccount {
        if (dailyKeyHash_ == 0 || recoveryKeyHash_ == 0) revert MissingKey();
        _dropRequest();
        nextDailyKeyHash = dailyKeyHash_;
        nextRecoveryKeyHash = recoveryKeyHash_;
        nextKeysAt = block.timestamp + NEW_KEYS_DELAY;
        emit NewKeysRequested(dailyKeyHash_, recoveryKeyHash_, nextKeysAt);
    }

    function dropNewKeys() external onlyAccount {
        _dropRequest();
    }

    /// @notice Puts the two requested keys in place once the wait is over. Everything signed before is void.
    /// @dev One of the two has to sign for it: proof that somebody really has the new words. Otherwise a stranger could
    ///      finish a request with a slip on its paper, and nobody would ever get in again. Either key will do, so it
    ///      works even if X Layer's check for the daily key should be gone by then. Anybody can deliver it.
    function confirmNewKeys(Key key, bytes calldata publicKey, bytes calldata signature) external {
        // Not from inside a batch: what is left of it would still run for the key that has just been replaced.
        if (_signer != 0) revert Busy();
        uint256 time = nextKeysAt;
        if (time == 0 || block.timestamp < time) revert TooEarly(time);
        if (block.timestamp > time + NEW_KEYS_WINDOW) revert Expired(time + NEW_KEYS_WINDOW);
        (bytes32 daily, bytes32 recovery) = (nextDailyKeyHash, nextRecoveryKeyHash);
        if (!_isSignedBy(key == Key.Daily ? daily : recovery, key, takeOverDigest(), publicKey, signature)) {
            revert NotSigned();
        }
        _clearRequest();
        _setKeys(daily, recovery);
    }

    /// @notice What one of the two requested keys has to sign for `confirmNewKeys`.
    function takeOverDigest() public view returns (bytes32) {
        return _typed(keccak256(abi.encode(TAKE_OVER_TYPEHASH, nextDailyKeyHash, nextRecoveryKeyHash, nextKeysAt)));
    }

    /// @notice Voids everything signed so far, waiting orders included. The daily key can only void its own signatures.
    function voidSignatures() external onlyAccount {
        _nextEpoch(Key.Daily);
        if (_signer == RECOVERY) _nextEpoch(Key.Recovery);
    }

    /// @notice Voids one signature that was not used yet, for example a waiting order.
    function voidNonce(Key key, uint256 nonce) external onlyAccount {
        if (key == Key.Recovery && _signer != RECOVERY) revert NeedsRecoveryKey();
        _useNonce(key, nonce);
        emit NonceVoided(key, nonce);
    }

    function isNonceUsed(Key key, uint256 nonce) external view returns (bool) {
        return _usedNonces[key][nonce >> 8] & (1 << (nonce & 0xff)) != 0;
    }

    modifier onlyAccount() {
        if (msg.sender != address(this)) revert NotTheAccount();
        _;
    }

    modifier onlyRecoveryKey() {
        if (msg.sender != address(this)) revert NotTheAccount();
        if (_signer != RECOVERY) revert NeedsRecoveryKey();
        _;
    }

    // ---------------------------------------------------------------- receiving NFTs

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return this.onERC1155BatchReceived.selector;
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 // ERC-165
            || id == 0x1626ba7e // ERC-1271
            || id == 0x150b7a02 // ERC-721 receiver
            || id == 0x4e2312e0; // ERC-1155 receiver
    }

    // ---------------------------------------------------------------- inside

    function _isSigned(Key key, bytes32 digest, bytes calldata publicKey, bytes calldata signature)
        private
        view
        returns (bool)
    {
        return _isSignedBy(key == Key.Daily ? dailyKeyHash : recoveryKeyHash, key, digest, publicKey, signature);
    }

    function _isSignedBy(bytes32 keyHash, Key key, bytes32 digest, bytes calldata publicKey, bytes calldata signature)
        private
        view
        returns (bool)
    {
        if (keccak256(publicKey) != keyHash) return false;
        if (key == Key.Daily) return PostQuantum.mlDsa65(publicKey, signature, digest);
        // X Layer can switch its checks off. The recovery key goes on working all the same, whatever the network says
        // then: anything but a yes is checked once more by a contract that only needs SHA-256.
        return PostQuantum.slhDsa128s(publicKey, signature, digest) || VERIFIER.verify(publicKey, digest, signature);
    }

    /// @dev Reads abi.encode(Key, bytes, bytes) in place instead of copying five kilobytes to memory.
    function _unpack(bytes calldata packed)
        private
        pure
        returns (Key key, bytes calldata publicKey, bytes calldata signature)
    {
        key = Key(uint256(bytes32(packed[0:32])));
        publicKey = _part(packed, uint256(bytes32(packed[32:64])));
        signature = _part(packed, uint256(bytes32(packed[64:96])));
    }

    /// @dev One `bytes` of an ABI encoded tuple. Every slice is checked against the end of the data.
    function _part(bytes calldata packed, uint256 start) private pure returns (bytes calldata) {
        uint256 length = uint256(bytes32(packed[start:start + 32]));
        return packed[start + 32:start + 32 + length];
    }

    function _typed(bytes32 structHash) private view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    /// @dev Nonces come in any order, so orders can wait for days next to what happens now.
    function _useNonce(Key key, uint256 nonce) private {
        uint256 word = nonce >> 8;
        uint256 bit = 1 << (nonce & 0xff);
        uint256 used = _usedNonces[key][word];
        if (used & bit != 0) revert NonceUsed(nonce);
        _usedNonces[key][word] = used | bit;
    }

    /// @dev Every change of a key voids what both keys signed, also a batch that somebody kept back.
    function _setKeys(bytes32 daily, bytes32 recovery) private {
        if (recovery == 0) revert MissingKey();
        if (daily != dailyKeyHash) {
            dailyKeyHash = daily;
            emit DailyKeyReplaced(daily);
        }
        if (recovery != recoveryKeyHash) {
            recoveryKeyHash = recovery;
            emit RecoveryKeyReplaced(recovery);
        }
        _nextEpoch(Key.Daily);
        _nextEpoch(Key.Recovery);
    }

    /// @dev Follows from the block before this one, so nobody can sign for an epoch that is still to come.
    function _nextEpoch(Key key) private {
        uint256 next = uint256(keccak256(abi.encode(epochOf[key], blockhash(block.number - 1))));
        epochOf[key] = next;
        emit SignaturesVoided(key, next);
    }

    function _dropRequest() private {
        if (nextKeysAt == 0) return;
        emit NewKeysDropped(nextDailyKeyHash, nextRecoveryKeyHash);
        _clearRequest();
    }

    function _clearRequest() private {
        nextDailyKeyHash = 0;
        nextRecoveryKeyHash = 0;
        nextKeysAt = 0;
    }
}
