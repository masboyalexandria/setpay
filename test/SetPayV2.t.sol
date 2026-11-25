// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Test } from "forge-std/Test.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractPayer } from "@reactive/src/base/AbstractPayer.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

import { SetPayVault } from "../src/SetPayVault.sol";
import { SetPaySchedulerV2 } from "../src/SetPaySchedulerV2.sol";
import { SetPayPayout } from "../src/SetPayPayout.sol";
import { MockSystemContract } from "./mocks/MockSystemContract.sol";

contract SetPayV2Test is Test {
    /// @dev Locally the etched mock system contract plays both the Lasna
    /// system contract and the destination callback proxy, mirroring how
    /// tests deliver callbacks by pranking the system address.
    address internal constant SYSTEM_ADDR = 0x8888888888888888888888888888888888888888;
    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;
    uint256 internal constant CRON100_TOPIC_0 =
        0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;

    SetPaySchedulerV2 internal scheduler;
    SetPayVault internal vault;
    SetPayPayout internal payout;

    address internal user = makeAddr("user");
    address internal payee = makeAddr("payee");
    address internal stranger = makeAddr("stranger");

    function setUp() public {
        MockSystemContract mockSystem = new MockSystemContract();
        vm.etch(SYSTEM_ADDR, address(mockSystem).code);

        scheduler = new SetPaySchedulerV2{ value: 10 ether }();
        vault = new SetPayVault{ value: 10 ether }(IPayable(payable(SYSTEM_ADDR)), address(scheduler));
        payout = new SetPayPayout{ value: 10 ether }(IPayable(payable(SYSTEM_ADDR)), address(scheduler));
        scheduler.setVault(address(vault));
        scheduler.setPayout(address(payout));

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

    // ------------------------------------------------------ payout contract

    function test_PayoutExecutesPayment() public {
        uint256 payeeBefore = payee.balance;

        vm.prank(SYSTEM_ADDR);
        payout.executePayment(address(scheduler), payee, 0.1 ether, 0, 2);

        assertEq(payee.balance, payeeBefore + 0.1 ether);
    }

    function test_PayoutRejectsDirectCall() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(AbstractPayer.NotAuthorized.selector, stranger, SYSTEM_ADDR));
        payout.executePayment(address(scheduler), payee, 0.1 ether, 0, 2);
    }

    function test_PayoutRejectsWrongReactiveSender() public {
        vm.prank(SYSTEM_ADDR);
        vm.expectRevert(
            abi.encodeWithSelector(AbstractCallback.CallbackNotAuthorized.selector, stranger, address(scheduler))
        );
        payout.executePayment(stranger, payee, 0.1 ether, 0, 2);
    }

    function test_PayoutSkipsWhenUnderfunded() public {
        SetPayPayout poor = new SetPayPayout{ value: 0.05 ether }(
            IPayable(payable(SYSTEM_ADDR)), address(scheduler)
        );

        vm.prank(SYSTEM_ADDR);
        poor.executePayment(address(scheduler), payee, 0.1 ether, 0, 2); // must not revert

        assertEq(payee.balance, 0);
    }

    // --------------------------------------------------- scheduler (Lasna)

    function test_SchedulerRequestsCallbackWhenDue() public {
        uint256 planId = _createDefaultPlan();

        _tick(); // tick 1: nothing due
        (bool init,,,,,) = scheduler.tracks(planId);
        assertFalse(init);

        _tick(); // tick 2: first instalment requested
        (bool init2,,,, uint256 left, uint256 nextDue) = scheduler.tracks(planId);
        assertTrue(init2);
        assertEq(left, 2);
        assertEq(nextDue, 4);
    }

    function test_SchedulerServicesWholePlanAndAutoPauses() public {
        uint256 planId = _createDefaultPlan();

        for (uint256 i = 0; i < 6; i++) {
            _tick(); // ticks 1..6; requests at 2, 4, 6
        }
        (bool init,,,, uint256 left,) = scheduler.tracks(planId);
        assertTrue(init);
        assertEq(left, 0);
        // The same tick that services the last instalment also notices
        // there is nothing left to do and unsubscribes.
        assertFalse(scheduler.subscribed());
    }

    function test_SchedulerIgnoresCancelledPlan() public {
        uint256 planId = _createDefaultPlan();

        vm.prank(user);
        vault.cancelPlan(planId);

        _tick();
        _tick();
        (bool init,,,,,) = scheduler.tracks(planId);
        assertFalse(init); // never serviced: the registry no longer lists it due
    }
}
