// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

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

/// What comes along with the calls: which key signed them, once, and until when.
struct Approval {
    uint256 nonce;
    uint256 deadline;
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
///         at once, and it alone can hand the fee rights of a coin to somebody else.
///
///         No owner, no admin, no guardian, and no way to change this code. No elliptic curve key has any power here.
contract QuantumAccount {
    /// How long the owner has to stop a new recovery key that was asked for with the daily key.
    uint256 public constant RECOVERY_KEY_DELAY = 7 days;

    /// What a coin's hook calls the handover of its creator fees. A thief with the daily key can spend what is in the
    /// account, but the coin's income stays with the owner.
    bytes4 private constant SET_FEE_RECIPIENT = bytes4(keccak256("setFeeRecipient(bytes32,address)"));

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("UNIX Quantum Account");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant CALL_TYPEHASH = keccak256("Call(address target,uint256 value,bytes data)");
    bytes32 private constant EXECUTE_TYPEHASH = keccak256(
        "Execute(Call[] calls,uint256 nonce,uint256 deadline,uint256 epoch)Call(address target,uint256 value,bytes data)"
    );
    bytes32 private constant MESSAGE_TYPEHASH = keccak256("Message(bytes32 hash,uint256 epoch)");

    address private immutable FACTORY;
    SlhDsaVerifier private immutable VERIFIER;

    /// keccak256 of the ML-DSA-65 public key. Zero while the daily key is switched off.
    bytes32 public dailyKeyHash;
    /// keccak256 of the SLH-DSA public key.
    bytes32 public recoveryKeyHash;
    /// Part of everything that is signed. One higher, and every signature given before is void.
    uint256 public epoch;
    /// A recovery key asked for with the daily key, and when it can take over.
    bytes32 public nextRecoveryKeyHash;
    uint256 public nextRecoveryKeyAt;
    mapping(uint256 word => uint256 bits) private _usedNonces;

    /// Which key signed the calls that are running: 0 outside of `execute`.
    uint256 private transient _signer;
    uint256 private constant DAILY = 1;
    uint256 private constant RECOVERY = 2;

    event Executed(bytes32 indexed digest, uint256 nonce, Key key);
    event DailyKeyReplaced(bytes32 keyHash);
    event RecoveryKeyRequested(bytes32 keyHash, uint256 at);
    event RecoveryKeyRequestDropped(bytes32 keyHash);
    event RecoveryKeyReplaced(bytes32 keyHash);
    event SignaturesVoided(uint256 epoch);
    event NonceVoided(uint256 nonce);

    error NotTheFactory();
    error AlreadySetUp();
    error MissingKey();
    error Busy();
    error Expired(uint256 deadline);
    error NonceUsed(uint256 nonce);
    error NotSigned();
    error NoContract(address target);
    error NotTheAccount();
    error NeedsRecoveryKey();
    error TooEarly(uint256 at);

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
    /// @dev Anybody can send this. OKB sent along stays in the account, so one transaction can fund it and use it.
    function execute(Call[] calldata calls, Approval calldata approval) external payable {
        if (_signer != 0) revert Busy();
        if (block.timestamp > approval.deadline) revert Expired(approval.deadline);

        bytes32 digest = executeDigest(calls, approval.nonce, approval.deadline);
        if (!_isSigned(approval.key, digest, approval.publicKey, approval.signature)) revert NotSigned();
        _useNonce(approval.nonce);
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
    function executeDigest(Call[] calldata calls, uint256 nonce, uint256 deadline) public view returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            Call calldata item = calls[i];
            hashes[i] = keccak256(abi.encode(CALL_TYPEHASH, item.target, item.value, keccak256(item.data)));
        }
        return _typed(
            keccak256(abi.encode(EXECUTE_TYPEHASH, keccak256(abi.encodePacked(hashes)), nonce, deadline, epoch))
        );
    }

    /// @notice ERC-1271, for apps that ask an account whether it signed something.
    /// @param signature abi.encode(Key key, bytes publicKey, bytes signature) over `messageDigest(hash)`.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (Key key, bytes calldata publicKey, bytes calldata signed) = _unpack(signature);
        return _isSigned(key, messageDigest(hash), publicKey, signed) ? this.isValidSignature.selector : bytes4(0xffffffff);
    }

    /// @notice What a key has to sign for `isValidSignature`.
    function messageDigest(bytes32 hash) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(MESSAGE_TYPEHASH, hash, epoch)));
    }

    // ---------------------------------------------------------------- keys, only as a signed call to the account itself

    /// @notice Puts another daily key in place, or none with zero. Everything signed before is void.
    function replaceDailyKey(bytes32 keyHash) external onlyRecoveryKey {
        dailyKeyHash = keyHash;
        emit DailyKeyReplaced(keyHash);
        _dropRequest();
        _voidSignatures();
    }

    /// @notice Puts another recovery key in place. Everything signed before is void.
    function replaceRecoveryKey(bytes32 keyHash) external onlyRecoveryKey {
        _dropRequest();
        _setRecoveryKey(keyHash);
    }

    /// @notice For an owner who lost the paper: the daily key asks for a new recovery key and waits. Until it takes
    ///         over, the present one can still replace the daily key, which drops the request.
    function requestRecoveryKey(bytes32 keyHash) external onlyAccount {
        if (keyHash == 0) revert MissingKey();
        nextRecoveryKeyHash = keyHash;
        nextRecoveryKeyAt = block.timestamp + RECOVERY_KEY_DELAY;
        emit RecoveryKeyRequested(keyHash, nextRecoveryKeyAt);
    }

    function dropRecoveryKeyRequest() external onlyAccount {
        _dropRequest();
    }

    /// @notice Puts the requested recovery key in place once the wait is over. Anybody can send this.
    function confirmRecoveryKey() external {
        bytes32 keyHash = nextRecoveryKeyHash;
        if (keyHash == 0 || block.timestamp < nextRecoveryKeyAt) revert TooEarly(nextRecoveryKeyAt);
        delete nextRecoveryKeyHash;
        delete nextRecoveryKeyAt;
        _setRecoveryKey(keyHash);
    }

    /// @notice Voids every signature given so far, waiting orders included.
    function voidSignatures() external onlyAccount {
        _voidSignatures();
    }

    /// @notice Voids one signature that was not used yet, for example a waiting order.
    function voidNonce(uint256 nonce) external onlyAccount {
        _useNonce(nonce);
        emit NonceVoided(nonce);
    }

    function isNonceUsed(uint256 nonce) external view returns (bool) {
        return _usedNonces[nonce >> 8] & (1 << (nonce & 0xff)) != 0;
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
        if (key == Key.Daily) {
            return keccak256(publicKey) == dailyKeyHash
                && PostQuantum.mlDsa65(publicKey, signature, digest) == PostQuantum.Answer.Valid;
        }
        if (keccak256(publicKey) != recoveryKeyHash) return false;
        PostQuantum.Answer answer = PostQuantum.slhDsa128s(publicKey, signature, digest);
        // Should X Layer ever take its check away, the recovery key goes on working: the same check exists as a contract.
        if (answer == PostQuantum.Answer.Missing) return VERIFIER.verify(publicKey, digest, signature);
        return answer == PostQuantum.Answer.Valid;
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
    function _part(bytes calldata packed, uint256 at) private pure returns (bytes calldata) {
        uint256 length = uint256(bytes32(packed[at:at + 32]));
        return packed[at + 32:at + 32 + length];
    }

    function _typed(bytes32 structHash) private view returns (bytes32) {
        bytes32 domain =
            keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
        return keccak256(abi.encodePacked(hex"1901", domain, structHash));
    }

    /// @dev Nonces come in any order, so orders can wait for days next to what happens now.
    function _useNonce(uint256 nonce) private {
        uint256 word = nonce >> 8;
        uint256 bit = 1 << (nonce & 0xff);
        uint256 used = _usedNonces[word];
        if (used & bit != 0) revert NonceUsed(nonce);
        _usedNonces[word] = used | bit;
    }

    function _setRecoveryKey(bytes32 keyHash) private {
        if (keyHash == 0) revert MissingKey();
        recoveryKeyHash = keyHash;
        emit RecoveryKeyReplaced(keyHash);
        _voidSignatures();
    }

    function _dropRequest() private {
        bytes32 keyHash = nextRecoveryKeyHash;
        if (keyHash == 0) return;
        delete nextRecoveryKeyHash;
        delete nextRecoveryKeyAt;
        emit RecoveryKeyRequestDropped(keyHash);
    }

    function _voidSignatures() private {
        emit SignaturesVoided(++epoch);
    }
}
