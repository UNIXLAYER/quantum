// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {StoredKey} from "./StoredKey.sol";

interface IQuantumAccounts {
    /// 0 for an address that is not a quantum account.
    function numberOf(address account) external view returns (uint256);
}

interface IUpgradedAddresses {
    /// Whether X Layer refuses transactions signed by this address's old key.
    function isEoaSignDisabled(address account) external view returns (bool);
}

/// @title Quantum Perps, a season of paper trading that nobody has to take on trust
/// @notice Everybody who joins gets the same amount of paper dollars and trades with leverage at live prices. Orders are
///         filled off chain, in an instant. This contract is where the results are worked out: for every finished
///         position it has X Layer check the trader's post-quantum signature under the order, and under the close if the
///         trader closed it, and then does the arithmetic itself. The prices come from the desk, which is a quantum
///         account too, so its post-quantum signature is under every one of them.
///
///         The desk cannot trade for anybody, change an order, or write a result that its prices do not give. A market
///         order only counts if it was filled within a minute after its signature, and a close if it was carried out within
///         a minute. What the desk still could do is name a wrong price, pass over a liquidation, or leave out a position,
///         a close or a cancellation. And together with a trader it could write down a position afterwards, once it knew
///         how it would end. Every price is written down here with its second, so it can be held against the markets. Of
///         something that was left out only the trader knows, who has what was signed.
///
///         No owner and no way to change the rules. The paper dollars are worth nothing and cannot be sent.
contract QuantumPerps {
    enum End {
        /// The trader closed it.
        Closed,
        /// The price took all but a last bit of the margin.
        Liquidated,
        /// It reached the most it can pay.
        Ceiling,
        /// The season was over.
        Season
    }

    /// What a trader signs to open a position. The digest of it is the name of the position.
    struct Order {
        address account;
        bytes32 market;
        bool long;
        uint32 leverage;
        /// The most the position can pay, as a multiple of the collateral.
        uint32 ceiling;
        uint64 collateral;
        /// The worst entry price the trader takes, spread included, or 0 for any.
        uint128 limit;
        uint64 signedAt;
        uint256 nonce;
    }

    /// A finished position. Times are in milliseconds, prices are index prices with eight decimals, and with fourteen for
    /// $UNIX. The payout only depends on how the two compare.
    struct Result {
        Order order;
        uint256 orderKey;
        bytes orderSignature;
        uint64 openedAt;
        uint128 entry;
        uint64 endedAt;
        uint128 exit;
        End end;
        /// For a position its trader closed, and empty for the others.
        uint64 closeSignedAt;
        uint256 closeKey;
        bytes closeSignature;
    }

    struct Entrant {
        uint128 balance;
        /// Profit and loss of all finished positions. Invitations do not count.
        int128 net;
        uint64 joinedAt;
        uint32 number;
        uint32 trades;
        uint32 invited;
        address inviter;
    }

    /// A key that signs orders and can do nothing else. Times in seconds, `until` is 0 for the one in use.
    struct TradingKey {
        address place;
        uint48 from;
        uint48 until;
    }

    struct Row {
        address account;
        Entrant entrant;
    }

    string public constant name = "UNIX paper dollar";
    string public constant symbol = "UNSDT";
    uint8 public constant decimals = 6;

    uint256 public constant START_BALANCE = 1_000e6;
    uint256 public constant INVITE_BONUS = 50e6;
    /// How many invitations of one account add to its balance.
    uint256 public constant INVITES_PAID = 20;

    uint256 public constant MIN_LEVERAGE = 500;
    uint256 public constant MAX_LEVERAGE = 1000;
    uint256 public constant MIN_COLLATERAL = 5e6;
    /// $UNIX has a price from one pool, which little money moves. A position in it is small and pays double at most.
    uint256 public constant UNIX_MIN_LEVERAGE = 2;
    uint256 public constant UNIX_MAX_LEVERAGE = 10;
    uint256 public constant UNIX_CEILING = 2;
    uint256 public constant UNIX_MAX_COLLATERAL = 50e6;
    /// Of the position's size, in ten-thousandths: the fee at the open, and the spread on each side of the index price.
    uint256 private constant FEE = 1;
    uint256 private constant SPREAD = 1;
    uint256 private constant ONE = 10_000;
    /// A position is liquidated when a fiftieth of its margin is left.
    uint256 private constant LAST_BIT = 50;
    /// Clocks differ, and a new key takes a moment to get around. Also the most between a signature and what it asks for.
    uint256 private constant SLACK = 60;
    /// What is open at the end of the season gets a price from right after it.
    uint256 public constant LAST_PRICES = 10 minutes;
    /// For so long after the season results still come in. From then on the ranking is final.
    uint256 public constant LAST_RESULTS = 2 days;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("UNIX Quantum Perps");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant OPEN_TYPEHASH = keccak256(
        "Open(address account,bytes32 market,bool long,uint32 leverage,uint32 ceiling,uint64 collateral,uint128 limit,uint64 signedAt,uint256 nonce)"
    );
    bytes32 private constant CLOSE_TYPEHASH = keccak256("Close(bytes32 position,uint64 signedAt)");

    /// X Layer's own list of addresses that gave up their old key.
    IUpgradedAddresses public constant UPGRADES = IUpgradedAddresses(0x97cfA1F04861fEC1d3093Caae908261Fbe4e61Ae);
    IQuantumAccounts public immutable ACCOUNTS;
    /// The quantum account that names the prices.
    address public immutable DESK;
    /// When the season starts and ends, in seconds.
    uint256 public immutable START;
    uint256 public immutable END;

    uint256 public totalSupply;
    mapping(bytes32 position => bool) public isSettled;
    mapping(address account => Entrant) private _entrants;
    mapping(address account => TradingKey[]) private _keys;
    address[] private _accounts;

    event Joined(address indexed account, uint256 number, address indexed inviter);
    event TradingKeySet(address indexed account, uint256 index, bytes32 keyHash);
    event Settled(
        bytes32 indexed position,
        address indexed account,
        bytes32 indexed market,
        bool long,
        uint256 leverage,
        uint256 collateral,
        uint256 entry,
        uint256 exit,
        uint256 payout,
        End end,
        uint64 openedAt,
        uint64 endedAt
    );
    event Transfer(address indexed from, address indexed to, uint256 value);

    error SeasonOver();
    error NotPostQuantum(address account);
    error AlreadyJoined();
    error NotJoined(address account);
    error NotTheDesk();
    error PaperOnly();
    /// What is wrong with one result of a batch. None of the batch counts then.
    error Refused(uint256 index, string reason);

    constructor(IQuantumAccounts accounts, address desk, uint256 start, uint256 end) {
        ACCOUNTS = accounts;
        DESK = desk;
        START = start;
        END = end;
    }

    // --------------------------------------------------------------- entrants

    /// @notice Joins the season with 1,000 paper dollars. Only for accounts that nothing but a post-quantum key can use:
    ///         quantum accounts, and addresses that X Layer upgraded.
    /// @param tradingKey An ML-DSA-65 public key that signs the orders from now on. It cannot touch the account itself.
    /// @param inviter Whoever sent the invitation, or zero.
    function join(bytes calldata tradingKey, address inviter) external {
        if (block.timestamp >= END) revert SeasonOver();
        Entrant storage entrant = _entrants[msg.sender];
        if (entrant.number != 0) revert AlreadyJoined();
        if (ACCOUNTS.numberOf(msg.sender) == 0 && !UPGRADES.isEoaSignDisabled(msg.sender)) {
            revert NotPostQuantum(msg.sender);
        }
        _accounts.push(msg.sender);
        entrant.number = uint32(_accounts.length);
        entrant.joinedAt = uint64(block.timestamp);
        _add(msg.sender, entrant, START_BALANCE);
        _addKey(msg.sender, tradingKey);

        if (inviter != address(0)) {
            Entrant storage host = _entrants[inviter];
            if (host.number == 0 || inviter == msg.sender) revert NotJoined(inviter);
            entrant.inviter = inviter;
            if (++host.invited <= INVITES_PAID) _add(inviter, host, INVITE_BONUS);
        }
        emit Joined(msg.sender, entrant.number, inviter);
    }

    /// @notice Puts another key in charge of the orders. Open positions stay as they are. An order that still waits for its
    ///         price goes with the key that signed it.
    function setTradingKey(bytes calldata tradingKey) external {
        if (_entrants[msg.sender].number == 0) revert NotJoined(msg.sender);
        TradingKey[] storage keys = _keys[msg.sender];
        keys[keys.length - 1].until = uint48(block.timestamp);
        _addKey(msg.sender, tradingKey);
    }

    // ---------------------------------------------------------------- results

    /// @notice Works out finished positions, in the order in which they ended.
    function settle(Result[] calldata results) external {
        if (msg.sender != DESK) revert NotTheDesk();
        if (block.timestamp > END + LAST_RESULTS) revert SeasonOver();
        for (uint256 i = 0; i < results.length; i++) {
            _settle(i, results[i]);
        }
    }

    function _settle(uint256 i, Result calldata result) private {
        Order calldata order = result.order;
        Entrant storage entrant = _entrants[order.account];
        bytes32 position = positionOf(order);
        if (entrant.number == 0) revert Refused(i, "not in the season");
        if (isSettled[position]) revert Refused(i, "settled before");
        if (!_offered(order)) revert Refused(i, "not on offer");
        if (order.collateral > entrant.balance) revert Refused(i, "more than the balance");
        if (order.limit != 0 && !_within(order, result.entry)) revert Refused(i, "worse than the limit");
        if (!_inTime(result)) revert Refused(i, "out of time");
        if (!_signed(order.account, result.orderKey, result.openedAt, position, result.orderSignature)) {
            revert Refused(i, "order not signed");
        }

        (uint256 payout, End line) =
            payoutOf(order.long, order.leverage, order.ceiling, order.collateral, result.entry, result.exit);
        if (result.end == End.Closed) {
            bytes32 digest = closeDigest(position, result.closeSignedAt);
            if (!_signed(order.account, result.closeKey, result.endedAt, digest, result.closeSignature)) {
                revert Refused(i, "close not signed");
            }
        } else if (result.end != End.Season && result.end != line) {
            revert Refused(i, "the line was not reached");
        }

        isSettled[position] = true;
        entrant.trades++;
        entrant.net += int128(int256(payout)) - int128(int256(uint256(order.collateral)));
        if (payout >= order.collateral) _add(order.account, entrant, payout - order.collateral);
        else _take(order.account, entrant, order.collateral - payout);
        emit Settled(
            position,
            order.account,
            order.market,
            order.long,
            order.leverage,
            order.collateral,
            result.entry,
            result.exit,
            payout,
            // A close that comes in beyond a line ends there all the same.
            result.end == End.Closed && line != End.Closed ? line : result.end,
            result.openedAt,
            result.endedAt
        );
    }

    /// @notice What a position pays, and which line it has reached. `Closed` stands for none.
    /// @dev Everything over one denominator, rounded down once. Both sides of the spread and the opening fee are in it.
    function payoutOf(bool long, uint256 leverage, uint256 ceiling, uint256 collateral, uint256 entry, uint256 exit)
        public
        pure
        returns (uint256 payout, End line)
    {
        uint256 bought = long ? entry * (ONE + SPREAD) : exit * (ONE + SPREAD);
        uint256 sold = long ? exit * (ONE - SPREAD) : entry * (ONE - SPREAD);
        // The price the position was opened at, which its gain is measured by.
        uint256 opened = long ? bought : sold;
        uint256 margin = collateral * (ONE - leverage * FEE) * opened;
        int256 worth = int256(margin) + (int256(sold) - int256(bought)) * int256(collateral * leverage * ONE);
        if (worth * int256(LAST_BIT) <= int256(margin)) return (0, End.Liquidated);
        uint256 most = ceiling * collateral;
        if (uint256(worth) >= most * ONE * opened) return (most, End.Ceiling);
        return (uint256(worth) / (ONE * opened), End.Closed);
    }

    /// @notice What a trader signs to open a position, and its name from then on.
    function positionOf(Order calldata order) public view returns (bytes32) {
        return _typed(
            keccak256(
                abi.encode(
                    OPEN_TYPEHASH,
                    order.account,
                    order.market,
                    order.long,
                    order.leverage,
                    order.ceiling,
                    order.collateral,
                    order.limit,
                    order.signedAt,
                    order.nonce
                )
            )
        );
    }

    /// @notice What a trader signs to close one.
    function closeDigest(bytes32 position, uint64 signedAt) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(CLOSE_TYPEHASH, position, signedAt)));
    }

    // ---------------------------------------------------------------- reading

    function entrantOf(address account) external view returns (Entrant memory) {
        return _entrants[account];
    }

    function entrantCount() external view returns (uint256) {
        return _accounts.length;
    }

    /// @notice The entrants in the order in which they joined, a page at a time.
    function entrantsFrom(uint256 first, uint256 most) external view returns (Row[] memory rows) {
        uint256 count = _accounts.length;
        uint256 length = first >= count ? 0 : count - first < most ? count - first : most;
        rows = new Row[](length);
        for (uint256 i = 0; i < length; i++) {
            address account = _accounts[first + i];
            rows[i] = Row(account, _entrants[account]);
        }
    }

    function tradingKeysOf(address account) external view returns (TradingKey[] memory) {
        return _keys[account];
    }

    // ------------------------------------------------- a token to look at only

    function balanceOf(address account) external view returns (uint256) {
        return _entrants[account].balance;
    }

    function allowance(address, address) external pure returns (uint256) {
        return 0;
    }

    function transfer(address, uint256) external pure returns (bool) {
        revert PaperOnly();
    }

    function transferFrom(address, address, uint256) external pure returns (bool) {
        revert PaperOnly();
    }

    function approve(address, uint256) external pure returns (bool) {
        revert PaperOnly();
    }

    // --------------------------------------------------------------- internals

    function _offered(Order calldata order) private pure returns (bool) {
        bytes32 market = order.market;
        uint256 leverage = order.leverage;
        uint256 ceiling = order.ceiling;
        if (order.collateral < MIN_COLLATERAL) return false;
        if (market == "UNIX") {
            return leverage >= UNIX_MIN_LEVERAGE && leverage <= UNIX_MAX_LEVERAGE && ceiling == UNIX_CEILING
                && order.collateral <= UNIX_MAX_COLLATERAL;
        }
        return (market == "BTC" || market == "ETH" || market == "OKB") && leverage >= MIN_LEVERAGE
            && leverage <= MAX_LEVERAGE && (ceiling == 2 || ceiling == 3 || ceiling == 5 || ceiling == 10);
    }

    function _within(Order calldata order, uint256 entry) private pure returns (bool) {
        uint256 limit = uint256(order.limit) * ONE;
        return order.long ? entry * (ONE + SPREAD) <= limit : entry * (ONE - SPREAD) >= limit;
    }

    function _inTime(Result calldata result) private view returns (bool) {
        uint256 opened = result.openedAt;
        uint256 ended = result.endedAt;
        if (result.entry == 0 || result.exit == 0) return false;
        if (opened < START * 1000 || opened >= END * 1000 || opened < result.order.signedAt || ended < opened) {
            return false;
        }
        if (ended > (block.timestamp + SLACK) * 1000) return false;
        // An order without a limit is for right now. One with a limit waits for its price.
        if (result.order.limit == 0 && opened > uint256(result.order.signedAt) + SLACK * 1000) return false;
        if (result.end == End.Season) return ended >= END * 1000 && ended <= (END + LAST_PRICES) * 1000;
        if (ended > END * 1000) return false;
        uint256 closing = result.closeSignedAt;
        return result.end != End.Closed || (ended >= closing && ended <= closing + SLACK * 1000);
    }

    /// @dev The key has to be the one that was in charge at that moment, in milliseconds.
    function _signed(address account, uint256 index, uint256 moment, bytes32 digest, bytes calldata signature)
        private
        view
        returns (bool)
    {
        if (index >= _keys[account].length) return false;
        TradingKey memory key = _keys[account][index];
        uint256 second = moment / 1000;
        if (second + SLACK < key.from || (key.until != 0 && second > key.until + SLACK)) return false;
        return StoredKey.signed(key.place, signature, digest);
    }

    function _addKey(address account, bytes calldata tradingKey) private {
        _keys[account].push(TradingKey(StoredKey.store(tradingKey), uint48(block.timestamp), 0));
        emit TradingKeySet(account, _keys[account].length - 1, keccak256(tradingKey));
    }

    function _add(address account, Entrant storage entrant, uint256 amount) private {
        entrant.balance += uint128(amount);
        totalSupply += amount;
        emit Transfer(address(0), account, amount);
    }

    function _take(address account, Entrant storage entrant, uint256 amount) private {
        entrant.balance -= uint128(amount);
        totalSupply -= amount;
        emit Transfer(account, address(0), amount);
    }

    function _typed(bytes32 structHash) private view returns (bytes32) {
        bytes32 separator =
            keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
        return keccak256(abi.encodePacked(hex"1901", separator, structHash));
    }
}
