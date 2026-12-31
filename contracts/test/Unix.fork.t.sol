// SPDX-License-Identifier: MIT
pragma solidity 0.8.35;

import {Base} from "./Base.sol";
import {Approval, Call, Key, QuantumAccount} from "../src/QuantumAccount.sol";
import {IPoolManagerSlots, OrderConditions} from "../src/OrderConditions.sol";

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct LaunchParams {
    string name;
    string symbol;
    string metaURI;
    address quote;
    address feeRecipient;
    uint16 buyTaxBps;
    uint16 sellTaxBps;
    uint16 holderShareBps;
    uint16 burnShareBps;
    bytes path;
    uint256 minQuote;
}

interface ILaunchpad {
    function launch(LaunchParams calldata params) external payable returns (address token, bytes32 poolId);
    function tokenCount() external view returns (uint256);
    function allTokens(uint256 index) external view returns (address);
    function poolIdOf(address token) external view returns (bytes32);
}

interface IHook {
    function claimCreatorFees(bytes32 poolId) external returns (uint256);
    function setFeeRecipient(bytes32 poolId, address to) external;
    function claimDividends(bytes32[] calldata poolIds, address to) external;
}

/// The hook of the coins launched before the evening of 27 December 2026.
interface IFirstHook is IHook {
    function pools(bytes32 poolId)
        external
        view
        returns (
            address token,
            address creator,
            address feeRecipient,
            uint64 launchTime,
            bool graduated,
            uint256 creatorAccrued,
            uint256 wallBudget,
            uint128 wallLiquidity,
            int24 wallTickLower,
            uint256 wallTokenInventory,
            uint16 taxBps
        );
}

interface ICoin {
    function balanceOf(address who) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function creator() external view returns (address);
    function dividendsOf(address who) external view returns (uint256);
}

interface IPermit2 {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IUnlock {
    function unlock(bytes calldata data) external returns (bytes memory);
}

/// Asks something while it has the PoolManager unlocked, when a price can be moved without paying for it.
contract Midway {
    function ask(address poolManager, address target, bytes calldata question) external returns (bool, bytes memory) {
        return abi.decode(IUnlock(poolManager).unlock(abi.encode(target, question)), (bool, bytes));
    }

    function unlockCallback(bytes calldata data) external view returns (bytes memory) {
        (address target, bytes memory question) = abi.decode(data, (address, bytes));
        (bool ok, bytes memory answer) = target.staticcall(question);
        return abi.encode(ok, answer);
    }
}

/// The account against the UNIX contracts and the Uniswap contracts as they are on X Layer, on a copy of the network at
/// one fixed block. Nothing in those contracts knows about quantum accounts.
contract UnixForkTest is Base {
    uint256 constant BLOCK = 79_917_000; // 31 December 2026
    ILaunchpad constant LAUNCHPAD = ILaunchpad(0x0476D54c5752cd33058Cb57Cd7fbae12E2e14Df6);
    IHook constant HOOK = IHook(0x56e09CE69ab358a09EB5eE2f68A154eC095768cC);
    IFirstHook constant FIRST_HOOK = IFirstHook(0x7184C5ea3eD6d0DEa53c6f115f3AC34ECB8568cC);
    bytes32 constant UNIX_POOL = 0x98e4bd89cf88767c9ac7e81d1f76672dd804c3bd7f3aaf1371e1a55acaabc611;
    IRouter constant ROUTER = IRouter(0x5507749F2c558Bb3E162c6e90c314c092E7372Ff);
    IPermit2 constant PERMIT2 = IPermit2(0x000000000022D473030F116dDEE9F6B43aC78BA3);
    IPoolManagerSlots constant POOL_MANAGER = IPoolManagerSlots(0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32);
    address constant OKB = address(0);

    Owner ana;
    Owner budi;
    OrderConditions conditions;

    struct SwapParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountIn;
        uint128 amountOutMinimum;
        bytes hookData;
    }

    function setUp() public {
        vm.createSelectFork("xlayer", BLOCK);
        _setUpAccounts();
        conditions = new OrderConditions(POOL_MANAGER);
        ana = _owner("ana");
        budi = _owner("budi");
        vm.deal(address(ana.account), 10 ether);
        vm.deal(address(budi.account), 10 ether);
    }

    // ------------------------------------------------------------ what the calls look like

    function _launch(uint16 holderShareBps, uint256 firstBuy) private returns (ICoin coin, bytes32 poolId) {
        LaunchParams memory params = LaunchParams({
            name: "Post Quantum Horse",
            symbol: "PQH",
            metaURI: "",
            quote: OKB,
            feeRecipient: address(0),
            buyTaxBps: 200,
            sellTaxBps: 200,
            holderShareBps: holderShareBps,
            burnShareBps: 0,
            path: "",
            minQuote: 0
        });
        uint256 index = LAUNCHPAD.tokenCount();
        _run(ana, Key.Daily, _one(address(LAUNCHPAD), firstBuy, abi.encodeCall(ILaunchpad.launch, (params))));
        coin = ICoin(LAUNCHPAD.allTokens(index));
        poolId = LAUNCHPAD.poolIdOf(address(coin));
        vm.warp(vm.getBlockTimestamp() + 60); // past the opening seconds with their higher tax
        vm.roll(vm.getBlockNumber() + 60);
    }

    function _swap(address coin, bool buy, uint256 amountIn, uint256 minOut) private view returns (Call memory) {
        PoolKey memory key = PoolKey(OKB, coin, 0, 200, address(HOOK));
        bytes[] memory steps = new bytes[](3);
        steps[0] = abi.encode(SwapParams(key, buy, uint128(amountIn), uint128(minOut), ""));
        steps[1] = abi.encode(buy ? OKB : coin, amountIn);
        steps[2] = abi.encode(buy ? coin : OKB, minOut);
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(hex"060c0f", steps);
        return Call(
            address(ROUTER),
            buy ? amountIn : 0,
            abi.encodeCall(IRouter.execute, (hex"10", inputs, vm.getBlockTimestamp() + 30 days))
        );
    }

    function _buy(ICoin coin, uint256 amountIn, uint256 minOut) private view returns (Call[] memory calls) {
        calls = new Call[](1);
        calls[0] = _swap(address(coin), true, amountIn, minOut);
    }

    /// Exactly this much and nothing more is left open afterwards, in one signature.
    function _sell(ICoin coin, uint256 amountIn, uint256 minOut) private view returns (Call[] memory calls) {
        calls = new Call[](3);
        calls[0] = Call(address(coin), 0, abi.encodeCall(ICoin.approve, (address(PERMIT2), amountIn)));
        calls[1] = Call(
            address(PERMIT2),
            0,
            abi.encodeCall(
                IPermit2.approve,
                (address(coin), address(ROUTER), uint160(amountIn), uint48(vm.getBlockTimestamp() + 30 days))
            )
        );
        calls[2] = _swap(address(coin), false, amountIn, minOut);
    }

    function _with(Call memory condition, Call[] memory calls) private pure returns (Call[] memory all) {
        all = new Call[](calls.length + 1);
        all[0] = condition;
        for (uint256 i = 0; i < calls.length; i++) {
            all[i + 1] = calls[i];
        }
    }

    // ------------------------------------------------------------ the whole life of a coin

    function test_launchTradeAndClaim() public {
        (ICoin coin, bytes32 poolId) = _launch(0, 0.5 ether);
        assertEq(coin.creator(), address(ana.account));
        assertGt(coin.balanceOf(address(ana.account)), 0);

        _run(budi, Key.Daily, _buy(coin, 1 ether, 1));
        uint256 bought = coin.balanceOf(address(budi.account));
        assertGt(bought, 0);
        assertEq(address(budi.account).balance, 9 ether);

        _run(budi, Key.Daily, _sell(coin, bought / 2, 1));
        assertEq(coin.balanceOf(address(budi.account)), bought - bought / 2);
        assertGt(address(budi.account).balance, 9.3 ether);
        assertEq(coin.allowance(address(budi.account), address(PERMIT2)), 0);

        // The creator's 80% of the tax on both trades.
        uint256 before = address(ana.account).balance;
        _run(ana, Key.Daily, address(HOOK), abi.encodeCall(IHook.claimCreatorFees, (poolId)));
        assertGt(address(ana.account).balance - before, 0.02 ether);

        // The income itself cannot be given away with the daily key.
        bytes memory handover = abi.encodeCall(IHook.setFeeRecipient, (poolId, address(budi.account)));
        _runFails(
            ana, Key.Daily, address(HOOK), handover, abi.encodeWithSelector(QuantumAccount.NeedsRecoveryKey.selector)
        );
        _run(ana, Key.Recovery, address(HOOK), handover);
        _run(budi, Key.Daily, _buy(coin, 1 ether, 1));
        _run(budi, Key.Daily, address(HOOK), abi.encodeCall(IHook.claimCreatorFees, (poolId)));
    }

    function test_dividends() public {
        (ICoin coin, bytes32 poolId) = _launch(10_000, 0.5 ether);
        _run(budi, Key.Daily, _buy(coin, 1 ether, 1));
        vm.roll(vm.getBlockNumber() + 1); // a trade's dividends count from the next block on
        uint256 owed = coin.dividendsOf(address(ana.account));
        assertGt(owed, 0);
        uint256 before = address(ana.account).balance;
        bytes32[] memory poolIds = new bytes32[](1);
        poolIds[0] = poolId;
        _run(ana, Key.Daily, address(HOOK), abi.encodeCall(IHook.claimDividends, (poolIds, address(ana.account))));
        assertEq(address(ana.account).balance - before, owed);
    }

    /// An existing coin with an ordinary wallet as its creator: one ordinary transaction, and the wallet's key has no
    /// more power over the income, what was not collected yet included.
    function test_existingCoinMovesItsFeesIn() public {
        (,, address wallet,,, uint256 owed,,,,,) = FIRST_HOOK.pools(UNIX_POOL);
        assertGt(owed, 0);
        vm.prank(wallet);
        FIRST_HOOK.setFeeRecipient(UNIX_POOL, address(ana.account));

        vm.startPrank(wallet);
        vm.expectRevert();
        FIRST_HOOK.claimCreatorFees(UNIX_POOL);
        vm.expectRevert();
        FIRST_HOOK.setFeeRecipient(UNIX_POOL, wallet);
        vm.stopPrank();

        uint256 before = address(ana.account).balance;
        _run(ana, Key.Daily, address(FIRST_HOOK), abi.encodeCall(IHook.claimCreatorFees, (UNIX_POOL)));
        assertEq(address(ana.account).balance - before, owed);
    }

    // ------------------------------------------------------------ orders that wait

    /// "Sell when I get this much for it" needs no condition: the least the swap may return is the order.
    function test_takeProfitWaitsForItsPrice() public {
        (ICoin coin,) = _launch(0, 0.5 ether);
        uint256 amount = coin.balanceOf(address(ana.account));
        Call[] memory order = _sell(coin, amount, 0.55 ether);
        Approval memory approval = _approve(ana, Key.Daily, order, 5, vm.getBlockTimestamp() + 7 days);

        vm.expectRevert(); // too little received
        ana.account.execute(order, approval);

        // Other actions go on meanwhile, and the price climbs.
        _run(ana, Key.Daily, address(this), "");
        _run(budi, Key.Daily, _buy(coin, 6 ether, 1));
        uint256 before = address(ana.account).balance;
        ana.account.execute(order, approval);
        assertGe(address(ana.account).balance - before, 0.55 ether);
        assertEq(coin.balanceOf(address(ana.account)), 0);
    }

    function test_stopLossWaitsForThePriceToFall() public {
        (ICoin coin, bytes32 poolId) = _launch(0, 0.5 ether);
        _run(budi, Key.Daily, _buy(coin, 6 ether, 1));
        uint256 amount = coin.balanceOf(address(ana.account));
        uint160 now_ = conditions.sqrtPriceOf(poolId);
        // The coin a tenth cheaper: the root of the pool's price 5.4% higher.
        uint160 limit = uint160((uint256(now_) * 10_541) / 10_000);
        Call[] memory order = _with(
            Call(address(conditions), 0, abi.encodeCall(OrderConditions.sqrtPriceAtLeast, (poolId, limit))),
            _sell(coin, amount, 0.2 ether)
        );
        Approval memory approval = _approve(ana, Key.Daily, order, 6, vm.getBlockTimestamp() + 7 days);
        vm.expectRevert(abi.encodeWithSelector(OrderConditions.PriceNotReached.selector, now_));
        ana.account.execute(order, approval);

        _run(budi, Key.Daily, _sell(coin, coin.balanceOf(address(budi.account)), 1));
        assertGe(conditions.sqrtPriceOf(poolId), limit);
        ana.account.execute(order, approval);
        assertEq(coin.balanceOf(address(ana.account)), 0);
    }

    function test_limitBuyWaitsForThePriceToFall() public {
        (ICoin coin,) = _launch(0, 0.5 ether);
        uint256 snapshot = vm.snapshotState();
        _run(ana, Key.Daily, _buy(coin, 0.1 ether, 1));
        uint256 cheap = coin.balanceOf(address(ana.account));
        vm.revertToState(snapshot);
        cheap = cheap - coin.balanceOf(address(ana.account));

        _run(budi, Key.Daily, _buy(coin, 6 ether, 1));
        Call[] memory order = _buy(coin, 0.1 ether, (cheap * 95) / 100);
        Approval memory approval = _approve(ana, Key.Daily, order, 7, vm.getBlockTimestamp() + 7 days);
        vm.expectRevert();
        ana.account.execute(order, approval);
        _run(budi, Key.Daily, _sell(coin, coin.balanceOf(address(budi.account)), 1));
        ana.account.execute(order, approval);
    }

    /// Five buys, an hour apart, all signed at once.
    function test_buysSpreadOverTime() public {
        (ICoin coin,) = _launch(0, 0.5 ether);
        uint256 start = vm.getBlockTimestamp();
        Call[][5] memory orders;
        Approval[5] memory approvals;
        for (uint256 i = 0; i < 5; i++) {
            Call memory wait =
                Call(address(conditions), 0, abi.encodeCall(OrderConditions.notBefore, (start + i * 1 hours)));
            orders[i] = _with(wait, _buy(coin, 0.1 ether, 1));
            approvals[i] = _approve(ana, Key.Daily, orders[i], 100 + i, vm.getBlockTimestamp() + 7 days);
        }
        uint256 before = coin.balanceOf(address(ana.account));
        for (uint256 i = 0; i < 5; i++) {
            if (i > 0) {
                vm.expectRevert(abi.encodeWithSelector(OrderConditions.TooEarly.selector, start + i * 1 hours));
                ana.account.execute(orders[i], approvals[i]);
                vm.warp(start + i * 1 hours);
            }
            ana.account.execute(orders[i], approvals[i]);
            uint256 held = coin.balanceOf(address(ana.account));
            assertGt(held, before);
            before = held;
        }
    }

    /// Nobody makes a condition hold from inside the PoolManager, where moving a price costs nothing.
    function test_aPriceInMotionDoesNotCount() public {
        bytes[2] memory questions = [
            abi.encodeCall(OrderConditions.sqrtPriceAtMost, (UNIX_POOL, type(uint160).max)),
            abi.encodeCall(OrderConditions.sqrtPriceAtLeast, (UNIX_POOL, 0))
        ];
        Midway midway = new Midway();
        for (uint256 i = 0; i < 2; i++) {
            (bool ok, bytes memory answer) = address(conditions).staticcall(questions[i]);
            assertTrue(ok);
            (ok, answer) = midway.ask(address(POOL_MANAGER), address(conditions), questions[i]);
            assertFalse(ok);
            assertEq(answer, abi.encodeWithSelector(OrderConditions.PriceInMotion.selector));
        }
        (bool time,) =
            midway.ask(address(POOL_MANAGER), address(conditions), abi.encodeCall(OrderConditions.notBefore, (1)));
        assertTrue(time);
    }

    function test_conditionsNeedAPool() public {
        vm.expectRevert(OrderConditions.NoPool.selector);
        conditions.sqrtPriceAtMost(bytes32("no such pool"), type(uint160).max);
    }

    receive() external payable {}
}
