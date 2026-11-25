// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { IPayable } from "@reactive/src/interfaces/IPayable.sol";
import { AbstractCallback } from "@reactive/src/base/AbstractCallback.sol";

/**
 * @title SetPayPayout
 * @notice Destination-side contract of SetPay V2, deployed on Ethereum
 *         Sepolia. It holds a native-token float and pays out single
 *         recurring-payment instalments when the Lasna scheduler
 *         (SetPaySchedulerV2) asks for a callback.
 *
 *         The contract is deliberately registry-free: everything it needs
 *         (payee, amount, plan ID, tick) arrives inside the authenticated
 *         callback payload, because a destination-chain contract cannot
 *         read the Lasna-side plan registry. Authentication is the standard
 *         Reactive two-layer check inherited from AbstractCallback: the
 *         caller must be this chain's callback proxy, and the injected
 *         sender must be the authorized scheduler.
 *
 *         Like the vault, it never reverts on the callback path — a failed
 *         callback is still billed in full — so unaffordable or malformed
 *         payments are skipped with an event instead.
 */
contract SetPayPayout is AbstractCallback {
    event PaymentExecuted(uint256 indexed planId, address indexed payee, uint256 amount, uint256 tick);
    event PaymentSkipped(uint256 indexed planId, uint256 tick);

    /// @param callbackProxy_ Callback proxy on this chain (Ethereum Sepolia:
    ///        0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4 per the Reactive docs).
    /// @param callbackSender_ The reactive contract (SetPaySchedulerV2 on
    ///        Lasna) allowed to trigger payments.
    constructor(IPayable callbackProxy_, address callbackSender_)
        payable
        AbstractCallback(callbackProxy_, callbackSender_)
    {}

    /// @notice Execute one payment instalment. Callable only as a Reactive
    ///         Network callback requested by the authorized scheduler.
    /// @param reactive_ Injected by the callback proxy: the requesting
    ///        reactive contract.
    /// @param payee_ Recipient of the payment.
    /// @param amount_ Amount to pay, in this chain's native token.
    /// @param planId_ Plan the instalment belongs to (for the event log).
    /// @param tick_ Scheduler tick at which the payment was requested.
    function executePayment(address reactive_, address payee_, uint256 amount_, uint256 planId_, uint256 tick_)
        external
        onlyServiceProvider
        onlyCallbackSender(reactive_)
    {
        if (payee_ == address(0) || amount_ == 0 || address(this).balance < amount_) {
            emit PaymentSkipped(planId_, tick_);
            return;
        }

        (bool success,) = payable(payee_).call{ value: amount_ }("");
        if (!success) {
            emit PaymentSkipped(planId_, tick_);
            return;
        }

        emit PaymentExecuted(planId_, payee_, amount_, tick_);
    }

    /// @notice Settles outstanding callback debt from this contract's own balance.
    function coverDebt() external {
        _coverDebt();
    }
}
