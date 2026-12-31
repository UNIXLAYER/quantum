// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Base, StandIn} from "./Base.sol";
import {Approval, Call, Key} from "../src/QuantumAccount.sol";
import {IQuantumAccounts, QuantumPerps} from "../src/QuantumPerps.sol";
import {StoredKey} from "../src/StoredKey.sol";

contract QuantumPerpsTest is Base {
    uint256 constant START = 2_000_000_000;
    uint256 constant END = START + 7 days;
    uint128 constant BTC = 88_000e8;

    QuantumPerps perps;
    Owner desk;
    Owner ana;
    Owner budi;
    mapping(address account => bytes) tradingKey;
    uint256 private _count;

    function setUp() public {
        _setUpAccounts();
        vm.warp(START - 1 days);
        // X Layer's list of upgraded addresses, which knows nobody here.
        vm.mockCall(0x97cfA1F04861fEC1d3093Caae908261Fbe4e61Ae, new bytes(0), abi.encode(false));
        desk = _owner("desk");
        ana = _owner("ana");
        budi = _owner("budi");
        perps = new QuantumPerps(IQuantumAccounts(address(factory)), address(desk.account), START, END);
    }

    // ------------------------------------------------------------- tools

    function _keyOf(string memory name) internal pure returns (bytes memory) {
        return _bytes(1952, bytes.concat("trading", bytes(name)));
    }

    function _join(Owner memory who, string memory name, address inviter) internal {
        tradingKey[address(who.account)] = _keyOf(name);
        _run(who, Key.Daily, address(perps), abi.encodeCall(QuantumPerps.join, (_keyOf(name), inviter)));
    }

    function _begin() internal {
        _join(ana, "ana", address(0));
        vm.warp(START + 1 hours);
    }

    function _nowMs() internal view returns (uint64) {
        return uint64(vm.getBlockTimestamp() * 1000);
    }

    function _order(Owner memory who, bool long, uint32 leverage, uint32 ceiling, uint64 collateral)
        internal
        returns (QuantumPerps.Order memory)
    {
        return QuantumPerps.Order(
            address(who.account), "BTC", long, leverage, ceiling, collateral, 0, _nowMs() - 20_000, ++_count
        );
    }

    /// A position from its order to its end, signed as its end asks for.
    function _result(QuantumPerps.Order memory order, uint128 entry, uint128 exit, QuantumPerps.End end)
        internal
        returns (QuantumPerps.Result memory result)
    {
        bytes32 position = perps.positionOf(order);
        bytes memory key = tradingKey[order.account];
        result.order = order;
        result.orderSignature = _signature(Key.Daily, key, position);
        result.openedAt = order.signedAt + 400;
        result.entry = entry;
        result.endedAt = result.openedAt + 9_000;
        result.exit = exit;
        result.end = end;
        if (end == QuantumPerps.End.Closed) {
            result.closeSignedAt = result.endedAt - 300;
            result.closeSignature = _signature(Key.Daily, key, perps.closeDigest(position, result.closeSignedAt));
        }
    }

    function _settle(QuantumPerps.Result memory result) internal {
        _run(desk, Key.Daily, address(perps), _batch(result));
    }

    function _refused(QuantumPerps.Result memory result, string memory reason) internal {
        _runFails(
            desk,
            Key.Daily,
            address(perps),
            _batch(result),
            abi.encodeWithSelector(QuantumPerps.Refused.selector, 0, reason)
        );
    }

    function _batch(QuantumPerps.Result memory result) internal pure returns (bytes memory) {
        QuantumPerps.Result[] memory results = new QuantumPerps.Result[](1);
        results[0] = result;
        return abi.encodeCall(QuantumPerps.settle, (results));
    }

    function _balance(Owner memory who) internal view returns (uint256) {
        return perps.balanceOf(address(who.account));
    }

    function _net(Owner memory who) internal view returns (int256) {
        return perps.entrantOf(address(who.account)).net;
    }

    // ------------------------------------------------------------ joining

    function test_JoinsOnceWithTheSameForEverybody() public {
        _join(ana, "ana", address(0));
        assertEq(_balance(ana), 1_000e6);
        assertEq(perps.totalSupply(), 1_000e6);
        QuantumPerps.Entrant memory entrant = perps.entrantOf(address(ana.account));
        assertEq(entrant.number, 1);
        assertEq(entrant.net, 0);
        assertEq(entrant.joinedAt, block.timestamp);
        assertEq(perps.tradingKeysOf(address(ana.account)).length, 1);
        assertEq(perps.tradingKeysOf(address(ana.account))[0].place.code, bytes.concat(hex"00", _keyOf("ana")));

        bytes memory again = abi.encodeCall(QuantumPerps.join, (_keyOf("ana"), address(0)));
        _runFails(ana, Key.Daily, address(perps), again, abi.encodeWithSelector(QuantumPerps.AlreadyJoined.selector));
    }

    function test_OnlyPostQuantumAccountsJoin() public {
        address wallet = makeAddr("wallet");
        vm.expectRevert(abi.encodeWithSelector(QuantumPerps.NotPostQuantum.selector, wallet));
        vm.prank(wallet);
        perps.join(_keyOf("wallet"), address(0));

        // The same address after X Layer switched its old key off.
        vm.mockCall(
            address(perps.UPGRADES()), abi.encodeWithSignature("isEoaSignDisabled(address)", wallet), abi.encode(true)
        );
        vm.prank(wallet);
        perps.join(_keyOf("wallet"), address(0));
        assertEq(perps.balanceOf(wallet), 1_000e6);
    }

    function test_TakesOnlyWholeKeys() public {
        bytes memory short = _bytes(1951, "short");
        _runFails(
            ana,
            Key.Daily,
            address(perps),
            abi.encodeCall(QuantumPerps.join, (short, address(0))),
            abi.encodeWithSelector(StoredKey.NotAKey.selector, 1951)
        );
    }

    function test_NobodyJoinsAfterTheEnd() public {
        vm.warp(END);
        _runFails(
            ana,
            Key.Daily,
            address(perps),
            abi.encodeCall(QuantumPerps.join, (_keyOf("ana"), address(0))),
            abi.encodeWithSelector(QuantumPerps.SeasonOver.selector)
        );
    }

    function test_AnInvitationAddsToTheBalanceAndNotToTheResult() public {
        _join(ana, "ana", address(0));
        _join(budi, "budi", address(ana.account));
        assertEq(_balance(ana), 1_050e6);
        assertEq(_net(ana), 0);
        assertEq(_balance(budi), 1_000e6);
        assertEq(perps.entrantOf(address(budi.account)).inviter, address(ana.account));
        for (uint256 i = 0; i < 21; i++) {
            string memory name = string(abi.encodePacked("guest", i));
            _join(_owner(name), name, address(ana.account));
        }
        assertEq(perps.entrantOf(address(ana.account)).invited, 22);
        assertEq(_balance(ana), 1_000e6 + 20 * 50e6);
        assertEq(perps.entrantCount(), 23);
    }

    function test_AnInviterHasToBeInTheSeason() public {
        bytes memory byStranger = abi.encodeCall(QuantumPerps.join, (_keyOf("ana"), address(budi.account)));
        bytes memory byHerself = abi.encodeCall(QuantumPerps.join, (_keyOf("ana"), address(ana.account)));
        _runFails(
            ana,
            Key.Daily,
            address(perps),
            byStranger,
            abi.encodeWithSelector(QuantumPerps.NotJoined.selector, address(budi.account))
        );
        _runFails(
            ana,
            Key.Daily,
            address(perps),
            byHerself,
            abi.encodeWithSelector(QuantumPerps.NotJoined.selector, address(ana.account))
        );
    }

    // ------------------------------------------------------------ results

    function test_ACloseWithAProfit() public {
        _begin();
        // 1,000x long, up 0.05%: half of the stake, less a tenth each for the fee and both sides of the spread.
        QuantumPerps.Order memory order = _order(ana, true, 1000, 10, 100e6);
        QuantumPerps.Result memory result = _result(order, BTC, BTC + 44e8, QuantumPerps.End.Closed);
        bytes32 position = perps.positionOf(order);
        Call[] memory calls = _one(address(perps), 0, _batch(result));
        Approval memory approval = _approve(desk, Key.Daily, calls);
        vm.expectEmit(address(perps));
        emit QuantumPerps.Settled(
            position,
            address(ana.account),
            "BTC",
            true,
            1000,
            100e6,
            BTC,
            BTC + 44e8,
            119_992_000,
            QuantumPerps.End.Closed,
            result.openedAt,
            result.endedAt
        );
        desk.account.execute(calls, approval);
        assertEq(_balance(ana), 1_000e6 + 19_992_000);
        assertEq(_net(ana), 19_992_000);
        assertEq(perps.entrantOf(address(ana.account)).trades, 1);
        assertEq(perps.totalSupply(), _balance(ana));
    }

    function test_ACloseWithALoss() public {
        _begin();
        _settle(_result(_order(ana, false, 500, 2, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed));
        // 500x short, up 0.05%: a quarter gone, and 15% for the fee and the spread.
        assertApproxEqAbs(_net(ana), -40e6, 0.01e6);
        assertEq(int256(_balance(ana)), 1_000e6 + _net(ana));
    }

    function test_LiquidatedAndAtTheCeiling() public {
        _begin();
        _settle(_result(_order(ana, true, 1000, 2, 100e6), BTC, BTC - 88e8, QuantumPerps.End.Liquidated));
        assertEq(_net(ana), -100e6);
        _settle(_result(_order(ana, true, 1000, 2, 100e6), BTC, BTC + 200e8, QuantumPerps.End.Ceiling));
        assertEq(_net(ana), 0);
        // Neither can be claimed while the price has not been there.
        _refused(
            _result(_order(ana, true, 1000, 2, 100e6), BTC, BTC - 10e8, QuantumPerps.End.Liquidated),
            "the line was not reached"
        );
        _refused(
            _result(_order(ana, true, 1000, 2, 100e6), BTC, BTC + 10e8, QuantumPerps.End.Ceiling),
            "the line was not reached"
        );
    }

    function test_ACloseBeyondALineEndsAtTheLine() public {
        _begin();
        _settle(_result(_order(ana, true, 1000, 2, 100e6), BTC, BTC + 900e8, QuantumPerps.End.Closed));
        assertEq(_net(ana), 100e6);
    }

    function test_TheDeskCannotTradeForAnybody() public {
        _begin();
        QuantumPerps.Result memory result =
            _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        result.order.collateral = 200e6; // more than she signed for
        _refused(result, "order not signed");
        result = _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        result.closeSignedAt -= 1; // another moment than the one she signed
        _refused(result, "close not signed");
        result = _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        result.closeSignature = result.orderSignature;
        _refused(result, "close not signed");
        result.orderSignature = "";
        _refused(result, "order not signed");
        result = _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        result.orderKey = 1; // a key she does not have
        _refused(result, "order not signed");
    }

    function test_OnlyTheDeskSettles() public {
        _begin();
        QuantumPerps.Result memory result =
            _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        _runFails(
            ana, Key.Daily, address(perps), _batch(result), abi.encodeWithSelector(QuantumPerps.NotTheDesk.selector)
        );
    }

    function test_EveryPositionCountsOnce() public {
        _begin();
        QuantumPerps.Result memory result =
            _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        _settle(result);
        assertTrue(perps.isSettled(perps.positionOf(result.order)));
        _refused(result, "settled before");
    }

    function test_OnlyWhatIsOnOffer() public {
        _begin();
        QuantumPerps.Order memory order = _order(ana, true, 499, 10, 100e6);
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "not on offer");
        order.leverage = 1001;
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "not on offer");
        (order.leverage, order.ceiling) = (1000, 4);
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "not on offer");
        (order.ceiling, order.market) = (5, "SOL");
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "not on offer");
        (order.market, order.collateral) = ("OKB", 4_999_999);
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "not on offer");
        order.collateral = 1_000e6 + 1;
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "more than the balance");
        order.account = address(budi.account);
        tradingKey[order.account] = _keyOf("budi");
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "not in the season");
    }

    /// Its price has fourteen decimals: 0.0000205 dollars here.
    function test_UnixHasLimitsOfItsOwn() public {
        _begin();
        uint128 price = 2_050_000_000;
        QuantumPerps.Order memory order = _order(ana, true, 10, 2, 50e6);
        order.market = "UNIX";
        order.collateral = 50e6 + 1;
        _refused(_result(order, price, price, QuantumPerps.End.Closed), "not on offer");
        order.collateral = 5e6 - 1;
        _refused(_result(order, price, price, QuantumPerps.End.Closed), "not on offer");
        (order.collateral, order.leverage) = (50e6, 11);
        _refused(_result(order, price, price, QuantumPerps.End.Closed), "not on offer");
        order.leverage = 1;
        _refused(_result(order, price, price, QuantumPerps.End.Closed), "not on offer");
        (order.leverage, order.ceiling) = (10, 3);
        _refused(_result(order, price, price, QuantumPerps.End.Closed), "not on offer");
        order.ceiling = 2;
        // 5% up at 10x: half of the stake, less 0.05 for the fee and 0.10 for both sides of the spread.
        _settle(_result(order, price, price * 105 / 100, QuantumPerps.End.Closed));
        (uint256 payout,) = perps.payoutOf(true, 10, 2, 50e6, price, price * 105 / 100);
        assertEq(payout, 74_845_010);
        assertEq(perps.balanceOf(address(ana.account)), 1_000e6 + payout - 50e6);
        // A tenth down takes all of it, and a tenth up doubles it at most.
        order.nonce++;
        _settle(_result(order, price, price * 90 / 100, QuantumPerps.End.Liquidated));
        order.nonce++;
        _settle(_result(order, price, price * 111 / 100, QuantumPerps.End.Ceiling));
        assertEq(perps.balanceOf(address(ana.account)), 1_000e6 + payout - 50e6);
    }

    function test_ALimitHolds() public {
        _begin();
        // Entry with its spread: 88,008.80 for a long and 87,991.20 for a short.
        QuantumPerps.Order memory order = _order(ana, true, 500, 10, 100e6);
        order.limit = 88_008.79e8;
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "worse than the limit");
        order.limit = 88_008.8e8;
        _settle(_result(order, BTC, BTC, QuantumPerps.End.Closed));
        order = _order(ana, false, 500, 10, 100e6);
        order.limit = 87_991.21e8;
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "worse than the limit");
        order.limit = 87_991.2e8;
        _settle(_result(order, BTC, BTC, QuantumPerps.End.Closed));
    }

    function test_TimesHaveToFit() public {
        _begin();
        QuantumPerps.Order memory order = _order(ana, true, 500, 10, 100e6);
        QuantumPerps.Result memory result = _result(order, BTC, BTC, QuantumPerps.End.Closed);
        uint64 openedAt = result.openedAt;
        result.openedAt = order.signedAt - 1; // filled before it was signed
        _refused(result, "out of time");
        result.openedAt = result.endedAt + 1; // over before it began
        _refused(result, "out of time");
        result.openedAt = openedAt;
        uint64 endedAt = result.endedAt;
        result.endedAt = result.closeSignedAt - 1; // ended before the trader said so
        _refused(result, "out of time");
        result.endedAt = _nowMs() + 61_000; // in the future
        _refused(result, "out of time");
        result.endedAt = endedAt;
        result.exit = 0;
        _refused(result, "out of time");
        result.exit = BTC;
        _settle(result);

        // Whoever trades at the market is filled within a minute, and gets out within a minute.
        order = _order(ana, true, 500, 10, 100e6);
        order.signedAt -= 200_000;
        result = _result(order, BTC, BTC, QuantumPerps.End.Closed);
        (result.openedAt, result.endedAt) = (order.signedAt + 60_001, order.signedAt + 65_000);
        _refused(result, "out of time");
        result.openedAt--;
        _settle(result);
        order.nonce++;
        result = _result(order, BTC, BTC, QuantumPerps.End.Closed);
        result.endedAt = result.closeSignedAt + 60_001;
        _refused(result, "out of time");
        result.endedAt--;
        _settle(result);
        // One with a limit has all the time in the world.
        (order.nonce, order.limit) = (order.nonce + 1, BTC * 2);
        result = _result(order, BTC, BTC - 1_000e8, QuantumPerps.End.Liquidated);
        (result.openedAt, result.endedAt) = (order.signedAt + 150_000, order.signedAt + 160_000);
        _settle(result);

        vm.warp(START + 5); // opened a moment before the season
        order = _order(ana, true, 500, 10, 100e6);
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "out of time");
    }

    function test_WhatIsOpenAtTheEndIsClosedThere() public {
        _begin();
        vm.warp(END - 1);
        QuantumPerps.Order memory order = _order(ana, true, 500, 10, 100e6);
        QuantumPerps.Result memory result = _result(order, BTC, BTC + 100e8, QuantumPerps.End.Season);
        vm.warp(END + 30);
        _refused(result, "out of time"); // eleven seconds too early
        result.endedAt = uint64(END * 1000) + 100;
        _settle(result);
        assertGt(_net(ana), 40e6);
        // Whoever closes by hand has to do it before.
        order = _order(ana, true, 500, 10, 100e6);
        order.signedAt = uint64(END * 1000) - 5_000;
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Closed), "out of time");
        order.signedAt = uint64(END * 1000);
        _refused(_result(order, BTC, BTC, QuantumPerps.End.Season), "out of time");
    }

    /// The last prices are those of the end, and two days later the ranking is final.
    function test_TheSeasonIsOverForGood() public {
        _begin();
        vm.warp(END - 1);
        QuantumPerps.Result memory result =
            _result(_order(ana, true, 500, 10, 100e6), BTC, BTC + 100e8, QuantumPerps.End.Season);
        vm.warp(END + 2 days);
        result.endedAt = uint64((END + 10 minutes) * 1000) + 1;
        _refused(result, "out of time");
        result.endedAt--;
        bytes memory late = _batch(result);
        vm.warp(END + 2 days + 1);
        _runFails(desk, Key.Daily, address(perps), late, abi.encodeWithSelector(QuantumPerps.SeasonOver.selector));
        vm.warp(END + 2 days);
        _run(desk, Key.Daily, address(perps), late);
        assertEq(perps.entrantOf(address(ana.account)).trades, 1);
    }

    function test_OneBadResultStopsTheBatchAndIsNamed() public {
        _begin();
        QuantumPerps.Result[] memory results = new QuantumPerps.Result[](3);
        for (uint256 i = 0; i < 3; i++) {
            results[i] = _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC + 44e8, QuantumPerps.End.Closed);
        }
        results[2].orderSignature = "";
        _runFails(
            desk,
            Key.Daily,
            address(perps),
            abi.encodeCall(QuantumPerps.settle, (results)),
            abi.encodeWithSelector(QuantumPerps.Refused.selector, 2, "order not signed")
        );
        results[2] = _result(_order(ana, true, 1000, 10, 100e6), BTC, BTC - 88e8, QuantumPerps.End.Liquidated);
        _run(desk, Key.Daily, address(perps), abi.encodeCall(QuantumPerps.settle, (results)));
        assertEq(perps.entrantOf(address(ana.account)).trades, 3);
        assertEq(_net(ana), 2 * 19_992_000 - 100e6);
    }

    function test_AnotherTradingKey() public {
        _begin();
        QuantumPerps.Order memory before = _order(ana, true, 500, 10, 100e6);
        QuantumPerps.Result memory old = _result(before, BTC, BTC, QuantumPerps.End.Closed);
        QuantumPerps.Order memory waits = _order(ana, true, 500, 10, 100e6);
        waits.limit = BTC * 2;
        QuantumPerps.Result memory late = _result(waits, BTC, BTC - 1_000e8, QuantumPerps.End.Liquidated);

        vm.warp(vm.getBlockTimestamp() + 10);
        _run(ana, Key.Daily, address(perps), abi.encodeCall(QuantumPerps.setTradingKey, (_keyOf("second"))));
        assertEq(perps.tradingKeysOf(address(ana.account)).length, 2);
        _settle(old); // signed while the old one was in charge

        vm.warp(vm.getBlockTimestamp() + 10 minutes);
        late.openedAt = _nowMs() - 5_000;
        late.endedAt = _nowMs();
        _refused(late, "order not signed");

        tradingKey[address(ana.account)] = _keyOf("second");
        QuantumPerps.Result memory fresh = _result(_order(ana, true, 500, 10, 100e6), BTC, BTC, QuantumPerps.End.Closed);
        _refused(fresh, "order not signed"); // it names the old key
        (fresh.orderKey, fresh.closeKey) = (1, 1);
        _settle(fresh);
        assertEq(perps.entrantOf(address(ana.account)).trades, 2);

        _runFails(
            budi,
            Key.Daily,
            address(perps),
            abi.encodeCall(QuantumPerps.setTradingKey, (_keyOf("budi"))),
            abi.encodeWithSelector(QuantumPerps.NotJoined.selector, address(budi.account))
        );
    }

    function test_PaperDollarsStayWhereTheyAre() public {
        _join(ana, "ana", address(0));
        bytes memory refused = abi.encodeWithSelector(QuantumPerps.PaperOnly.selector);
        bytes memory send = abi.encodeCall(QuantumPerps.transfer, (address(budi.account), 1));
        bytes memory allow = abi.encodeCall(QuantumPerps.approve, (address(budi.account), 1));
        _runFails(ana, Key.Daily, address(perps), send, refused);
        _runFails(ana, Key.Daily, address(perps), allow, refused);
    }

    function test_TheListComesInPages() public {
        _join(ana, "ana", address(0));
        _join(budi, "budi", address(0));
        QuantumPerps.Row[] memory rows = perps.entrantsFrom(0, 10);
        assertEq(rows.length, 2);
        assertEq(rows[1].account, address(budi.account));
        assertEq(perps.entrantsFrom(1, 10).length, 1);
        assertEq(perps.entrantsFrom(0, 1)[0].account, address(ana.account));
        assertEq(perps.entrantsFrom(2, 10).length, 0);
    }

    // ------------------------------------------------------------ the sum

    /// What the page and the desk work out in TypeScript, made with `node scripts/vectors.ts payouts`.
    function test_TheSameSumAsInTheKit() public view {
        string memory json = vm.readFile("./test/vectors/payouts.json");
        bool[] memory long = vm.parseJsonBoolArray(json, ".long");
        uint256[] memory leverage = vm.parseJsonUintArray(json, ".leverage");
        uint256[] memory ceiling = vm.parseJsonUintArray(json, ".ceiling");
        uint256[] memory collateral = vm.parseJsonUintArray(json, ".collateral");
        uint256[] memory entry = vm.parseJsonUintArray(json, ".entry");
        uint256[] memory exit = vm.parseJsonUintArray(json, ".exit");
        uint256[] memory payout = vm.parseJsonUintArray(json, ".payout");
        uint256[] memory line = vm.parseJsonUintArray(json, ".line");
        assertEq(long.length, 400);
        for (uint256 i = 0; i < long.length; i++) {
            (uint256 pays, QuantumPerps.End reached) =
                perps.payoutOf(long[i], leverage[i], ceiling[i], collateral[i], entry[i], exit[i]);
            assertEq(pays, payout[i]);
            assertEq(uint256(reached), line[i]);
        }
    }

    function testFuzz_NeverMoreThanTheCeilingNorLessThanNothing(
        bool long,
        uint16 leverage,
        uint64 collateral,
        uint64 entry,
        uint64 exit
    ) public view {
        uint256 size = bound(leverage, 2, 1000);
        uint256 stake = bound(collateral, 5e6, 1e15);
        (uint256 payout, QuantumPerps.End line) =
            perps.payoutOf(long, size, 10, stake, bound(entry, 1, type(uint64).max), bound(exit, 1, type(uint64).max));
        assertLe(payout, 10 * stake);
        if (line == QuantumPerps.End.Liquidated) assertEq(payout, 0);
        if (line == QuantumPerps.End.Ceiling) assertEq(payout, 10 * stake);
        // Going nowhere always costs the fee and the spread.
        (payout,) = perps.payoutOf(long, size, 10, stake, 88_000e8, 88_000e8);
        assertLt(payout, stake);
    }
}
