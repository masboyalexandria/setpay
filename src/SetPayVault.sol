// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

/**
 * @title SetPayVault
 * @notice Destination-side contract of SetPay, a "set it and forget it" recurring
 *         payments system built on Reactive Network.
 *
 *         Users deposit funds and create payment plans (payee, amount, interval,
 *         number of payments). The full plan total is escrowed from the user's
 *         internal balance at creation time. A reactive contract (SetPayScheduler)
 *         watches the network's Cron events and, when a payment falls due, requests
 *         a callback to {executePayment}. The vault authenticates every callback
 *         through {AbstractCallback}: the caller must be the callback proxy and the
 *         injected sender address must be the authorized scheduler.
 *
 *         On Lasna testnet the callback proxy is the Reactive system contract
 *         itself (0x8888888888888888888888888888888888888888), and callbacks are
 *         billed to this contract in lREACT, so the vault keeps a small balance
 *         beyond user funds to cover callback fees (see {coverDebt}).
 */
contract SetPayVault is AbstractCallback {
    /// @notice One recurring payment plan.
    struct Plan {
        address payer;
        address payee;
        uint256 amount; // amount paid per payment
        uint256 intervalTicks; // cron ticks between consecutive payments
        uint256 paymentsLeft; // payments still to be executed
        uint256 nextDueTick; // scheduler tick at which the next payment falls due
        bool active;
    }

    /// @notice Total number of plans ever created. Plan IDs are sequential from 0.
    uint256 public planCount;

    /// @notice All plans by ID.
    mapping(uint256 => Plan) public plans;

    /// @notice Spendable internal balances (deposits minus escrowed plan totals).
    mapping(address => uint256) public balances;

    event Deposited(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event PlanCreated(
        uint256 indexed planId,
        address indexed payer,
        address indexed payee,
        uint256 amount,
        uint256 intervalTicks,
        uint256 payments
    );
    event PlanCancelled(uint256 indexed planId, uint256 refunded);
    event PaymentExecuted(uint256 indexed planId, address indexed payee, uint256 amount, uint256 tick);
    event PaymentSkipped(uint256 indexed planId, uint256 tick);

    /// @param callbackProxy_ Callback proxy on this chain (on Lasna: the system contract).
    /// @param callbackSender_ The reactive contract (SetPayScheduler) allowed to trigger payments.
    constructor(IPayable callbackProxy_, address callbackSender_)
        payable
        AbstractCallback(callbackProxy_, callbackSender_)
    {}

    // ------------------------------------------------------------------ users

    /// @notice Deposit native tokens into your internal balance.
    function deposit() external payable {
        require(msg.value > 0, "SetPay: zero deposit");
        balances[msg.sender] += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice Withdraw from your internal (non-escrowed) balance.
    function withdraw(uint256 amount_) external {
        require(amount_ > 0, "SetPay: zero amount");
        require(balances[msg.sender] >= amount_, "SetPay: insufficient balance");
        balances[msg.sender] -= amount_;
        (bool success,) = payable(msg.sender).call{ value: amount_ }("");
        require(success, "SetPay: transfer failed");
        emit Withdrawn(msg.sender, amount_);
    }

    /// @notice Create a recurring payment plan. The full total
    ///         (`amount_ * payments_`) is escrowed from your internal balance.
    /// @param payee_ Recipient of every payment.
    /// @param amount_ Amount paid per payment.
    /// @param intervalTicks_ Scheduler ticks between payments (Cron100 tick ~ 2 min on Lasna).
    /// @param payments_ Number of payments to execute in total.
    /// @param currentTick_ The scheduler's current tick, read from SetPayScheduler.tickCount().
    /// @return planId The ID of the new plan.
    function createPlan(
        address payee_,
        uint256 amount_,
        uint256 intervalTicks_,
        uint256 payments_,
        uint256 currentTick_
    ) external returns (uint256 planId) {
        require(payee_ != address(0), "SetPay: zero payee");
        require(amount_ > 0, "SetPay: zero amount");
        require(intervalTicks_ > 0, "SetPay: zero interval");
        require(payments_ > 0, "SetPay: zero payments");

        uint256 total = amount_ * payments_;
        require(balances[msg.sender] >= total, "SetPay: insufficient balance");
        balances[msg.sender] -= total;

        planId = planCount++;
        plans[planId] = Plan({
            payer: msg.sender,
            payee: payee_,
            amount: amount_,
            intervalTicks: intervalTicks_,
            paymentsLeft: payments_,
            nextDueTick: currentTick_ + intervalTicks_,
            active: true
        });

        emit PlanCreated(planId, msg.sender, payee_, amount_, intervalTicks_, payments_);
    }

    /// @notice Cancel one of your active plans and refund the unspent escrow
    ///         to your internal balance.
    function cancelPlan(uint256 planId_) external {
        Plan storage plan = plans[planId_];
        require(plan.active, "SetPay: plan not active");
        require(plan.payer == msg.sender, "SetPay: not the payer");

        uint256 refund = plan.amount * plan.paymentsLeft;
        plan.active = false;
        plan.paymentsLeft = 0;
        balances[msg.sender] += refund;

        emit PlanCancelled(planId_, refund);
    }

    // ------------------------------------------------------------------ views

    /// @notice Number of currently active plans.
    function activePlanCount() external view returns (uint256 count) {
        for (uint256 i = 0; i < planCount; i++) {
            if (plans[i].active) count++;
        }
    }

    /// @notice IDs of plans whose next payment is due at or before `tick_`,
    ///         capped at `maxCount_` entries. Called by the scheduler inside react().
    function duePlanIds(uint256 tick_, uint256 maxCount_) external view returns (uint256[] memory due) {
        uint256 found = 0;
        for (uint256 i = 0; i < planCount && found < maxCount_; i++) {
            Plan storage plan = plans[i];
            if (plan.active && plan.paymentsLeft > 0 && plan.nextDueTick <= tick_) {
                found++;
            }
        }

        due = new uint256[](found);
        uint256 idx = 0;
        for (uint256 i = 0; i < planCount && idx < found; i++) {
            Plan storage plan = plans[i];
            if (plan.active && plan.paymentsLeft > 0 && plan.nextDueTick <= tick_) {
                due[idx++] = i;
            }
        }
    }

    // -------------------------------------------------------------- callbacks

    /// @notice Execute one due payment. Callable only as a Reactive Network
    ///         callback requested by the authorized scheduler.
    /// @param reactive_ Injected by the callback proxy: the requesting reactive contract.
    /// @param planId_ Plan to pay.
    /// @param tick_ Scheduler tick at which the payment was requested.
    function executePayment(address reactive_, uint256 planId_, uint256 tick_)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive_)
    {
        Plan storage plan = plans[planId_];

        // Never revert a callback: a failed callback is still billed in full.
        // Skip gracefully instead when the plan is not actually due.
        if (!plan.active || plan.paymentsLeft == 0 || tick_ < plan.nextDueTick) {
            emit PaymentSkipped(planId_, tick_);
            return;
        }

        plan.paymentsLeft--;
        plan.nextDueTick = tick_ + plan.intervalTicks;
        if (plan.paymentsLeft == 0) {
            plan.active = false;
        }

        (bool success,) = payable(plan.payee).call{ value: plan.amount }("");
        if (!success) {
            // Restore the payment and retry on the next tick.
            plan.paymentsLeft++;
            plan.active = true;
            plan.nextDueTick = tick_ + 1;
            emit PaymentSkipped(planId_, tick_);
            return;
        }

        emit PaymentExecuted(planId_, plan.payee, plan.amount, tick_);
    }

    /// @notice Settles outstanding callback debt from this contract's own balance.
    function coverDebt() external {
        _coverDebt();
    }
}
