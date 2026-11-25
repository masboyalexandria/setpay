// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test } from "forge-std/Test.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

import { SetPayVault } from "../src/SetPayVault.sol";
import { SetPayScheduler } from "../src/SetPayScheduler.sol";
import { MockSystemContract } from "./mocks/MockSystemContract.sol";

contract SetPayTest is Test {
    /// @dev On Lasna the system contract doubles as the callback proxy.
    address internal constant SYSTEM_ADDR = 0x8888888888888888888888888888888888888888;
    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON100_TOPIC_0 =
        0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;

    SetPayScheduler internal scheduler;
    SetPayVault internal vault;

    address internal user = makeAddr("user");
    address internal payee = makeAddr("payee");
    address internal stranger = makeAddr("stranger");

    function setUp() public {
        // The system contract address has no code on a local chain, and
        // Solidity reverts high-level calls to codeless addresses: etch a mock.
        MockSystemContract mockSystem = new MockSystemContract();
        vm.etch(SYSTEM_ADDR, address(mockSystem).code);

        scheduler = new SetPayScheduler{ value: 10 ether }();
        vault = new SetPayVault{ value: 10 ether }(IPayable(payable(SYSTEM_ADDR)), address(scheduler));
        scheduler.setVault(address(vault));

        vm.deal(user, 5 ether);
        vm.prank(user);
        vault.deposit{ value: 2 ether }();
    }

    // ------------------------------------------------------------- helpers

    function _cronLog() internal view returns (IReactive.LogRecord memory) {
        return IReactive.LogRecord({
            chainId: 5318007,
            contractAddress: LEGACY_SYSTEM_ADDR,
            topic0: CRON100_TOPIC_0,
            topic1: 0,
            topic2: 0,
            topic3: 0,
            data: abi.encode(uint256(100)),
            blockNumber: block.number,
            opCode: 1,
            blockHash: 0,
            txHash: 0,
            logIndex: 0
        });
    }

    function _tick() internal {
        vm.prank(SYSTEM_ADDR);
        scheduler.react(_cronLog());
    }

    function _createDefaultPlan() internal returns (uint256 planId) {
        uint256 tick = scheduler.tickCount();
        vm.prank(user);
        planId = vault.createPlan(payee, 0.1 ether, 2, 3, tick);
    }

    // --------------------------------------------------------------- tests

    function test_DepositAndCreatePlan() public {
        uint256 planId = _createDefaultPlan();

        assertEq(planId, 0);
        assertEq(vault.planCount(), 1);
        assertEq(vault.activePlanCount(), 1);
        // 2 ether deposited, 3 x 0.1 ether escrowed.
        assertEq(vault.balances(user), 1.7 ether);

        (address payer, address payee_, uint256 amount, uint256 interval, uint256 left, uint256 due, bool active) =
            vault.plans(planId);
        assertEq(payer, user);
        assertEq(payee_, payee);
        assertEq(amount, 0.1 ether);
        assertEq(interval, 2);
        assertEq(left, 3);
        assertEq(due, 2); // created at tick 0, interval 2
        assertTrue(active);
    }

    function test_CreatePlanRequiresBalance() public {
        vm.prank(user);
        vm.expectRevert("SetPay: insufficient balance");
        vault.createPlan(payee, 1 ether, 2, 3, 0); // needs 3 ether, has 2
    }

    function test_ReactCountsTicksAndIgnoresOtherTopics() public {
        _tick();
        assertEq(scheduler.tickCount(), 1);

        IReactive.LogRecord memory other = _cronLog();
        other.topic0 = uint256(keccak256("SomethingElse()"));
        vm.prank(SYSTEM_ADDR);
        scheduler.react(other);
        assertEq(scheduler.tickCount(), 1);
    }

    function test_ReactRejectsNonSystemCaller() public {
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, stranger, SYSTEM_ADDR)
        );
        scheduler.react(_cronLog());
    }

    function test_DuePlanIds() public {
        _createDefaultPlan();

        assertEq(vault.duePlanIds(1, 10).length, 0); // due at tick 2
        uint256[] memory due = vault.duePlanIds(2, 10);
        assertEq(due.length, 1);
        assertEq(due[0], 0);
    }

    function test_CallbackExecutesPayment() public {
        uint256 planId = _createDefaultPlan();
        uint256 payeeBefore = payee.balance;

        // Callback delivered by the proxy (system contract) with the
        // scheduler's address injected as the first argument.
        vm.prank(SYSTEM_ADDR);
        vault.executePayment(address(scheduler), planId, 2);

        assertEq(payee.balance, payeeBefore + 0.1 ether);
        (,,,, uint256 left, uint256 due, bool active) = vault.plans(planId);
        assertEq(left, 2);
        assertEq(due, 4); // 2 + interval 2
        assertTrue(active);
    }

    function test_CallbackCompletesPlan() public {
        uint256 planId = _createDefaultPlan();

        vm.startPrank(SYSTEM_ADDR);
        vault.executePayment(address(scheduler), planId, 2);
        vault.executePayment(address(scheduler), planId, 4);
        vault.executePayment(address(scheduler), planId, 6);
        vm.stopPrank();

        assertEq(payee.balance, 0.3 ether);
        (,,,, uint256 left,, bool active) = vault.plans(planId);
        assertEq(left, 0);
        assertFalse(active);
        assertEq(vault.activePlanCount(), 0);
    }

    function test_CallbackSkipsWhenNotDue() public {
        uint256 planId = _createDefaultPlan();

        vm.prank(SYSTEM_ADDR);
        vault.executePayment(address(scheduler), planId, 1); // due at 2

        assertEq(payee.balance, 0);
        (,,,, uint256 left,,) = vault.plans(planId);
        assertEq(left, 3);
    }

    function test_CallbackRejectsDirectCall() public {
        uint256 planId = _createDefaultPlan();

        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, stranger, SYSTEM_ADDR)
        );
        vault.executePayment(address(scheduler), planId, 2);
    }

    function test_CallbackRejectsWrongReactiveSender() public {
        uint256 planId = _createDefaultPlan();

        vm.prank(SYSTEM_ADDR);
        vm.expectRevert(
            abi.encodeWithSelector(
                AbstractCallback.CallbackNotAuthorized.selector, stranger, address(scheduler)
            )
        );
        vault.executePayment(stranger, planId, 2);
    }

    function test_FullLoopThroughScheduler() public {
        uint256 planId = _createDefaultPlan();

        _tick(); // tick 1: nothing due
        _tick(); // tick 2: scheduler requests the callback (a no-op call to the
        // system contract on a local chain, but the request path is exercised)

        // The network delivers the callback:
        uint256 tick = scheduler.tickCount();
        vm.prank(SYSTEM_ADDR);
        vault.executePayment(address(scheduler), planId, tick);

        assertEq(payee.balance, 0.1 ether);
    }

    function test_CancelPlanRefundsEscrow() public {
        uint256 planId = _createDefaultPlan();
        assertEq(vault.balances(user), 1.7 ether);

        vm.prank(user);
        vault.cancelPlan(planId);

        assertEq(vault.balances(user), 2 ether);
        assertEq(vault.activePlanCount(), 0);
    }

    function test_CancelPlanRejectsNonPayer() public {
        uint256 planId = _createDefaultPlan();

        vm.prank(stranger);
        vm.expectRevert("SetPay: not the payer");
        vault.cancelPlan(planId);
    }

    function test_Withdraw() public {
        vm.prank(user);
        vault.withdraw(0.5 ether);

        assertEq(vault.balances(user), 1.5 ether);
        assertEq(user.balance, 3.5 ether); // started with 5, deposited 2, withdrew 0.5
    }

    function test_SchedulerAutoPausesWhenPlansFinish() public {
        uint256 planId = _createDefaultPlan();

        vm.startPrank(SYSTEM_ADDR);
        vault.executePayment(address(scheduler), planId, 2);
        vault.executePayment(address(scheduler), planId, 4);
        vault.executePayment(address(scheduler), planId, 6);
        vm.stopPrank();

        _tick(); // next tick notices no active plans and unsubscribes
        assertFalse(scheduler.subscribed());
    }
}
