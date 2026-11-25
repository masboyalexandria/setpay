// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";

import { SetPayVault } from "./SetPayVault.sol";

/**
 * @title SetPayScheduler
 * @notice Reactive side of SetPay. This contract subscribes to the Reactive
 *         Network's own Cron events (emitted by the legacy system contract on
 *         the Reactive chain itself), which give it scheduled execution with
 *         no polling, no keepers and no off-chain bots.
 *
 *         On every Cron100 tick (~2 minutes on Lasna) it asks the SetPayVault
 *         which payment plans have fallen due and requests one callback per
 *         due plan. The vault (on Lasna itself) authenticates the callback
 *         and executes the payment. When every plan has run to completion,
 *         the scheduler unsubscribes itself so it stops being billed for ticks
 *         it no longer needs — the automation switches itself off.
 *
 *         Deployment order (per the Reactive docs, because the vault's
 *         authorized callback sender is immutable):
 *         1. Deploy this scheduler.
 *         2. Deploy SetPayVault with this contract's address.
 *         3. Call {setVault} with the vault's address.
 *         4. Fund both contracts.
 */
contract SetPayScheduler is AbstractReactive {
    /// @notice Legacy system contract on Reactive chains, emitter of Cron events.
    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;

    /// @notice Topic 0 of the Cron100 event: fires every 100 blocks (~2 min at ~1s blocks).
    uint256 internal constant CRON100_TOPIC_0 =
        0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;

    /// @notice Lasna testnet chain ID. The vault lives on Lasna itself, so
    ///         callbacks target this same chain.
    uint256 internal constant LASNA_CHAIN_ID = 5318007;

    /// @notice Gas limit granted to each payment callback.
    uint64 private constant CALLBACK_GAS_LIMIT = 1000000;

    /// @notice Maximum number of due plans handled in a single tick.
    uint256 private constant MAX_DUE_PER_TICK = 10;

    /// @notice Deployer / operator of the automation.
    address public owner;

    /// @notice The vault this scheduler drives. Set once after deployment.
    SetPayVault public vault;

    /// @notice Number of Cron100 ticks processed so far. Plans are scheduled
    ///         against this counter (read it before calling SetPayVault.createPlan).
    uint256 public tickCount;

    /// @notice Whether the Cron100 subscription is currently live.
    bool public subscribed;

    event Tick(uint256 tick, uint256 blockNumber);
    event PaymentRequested(uint256 indexed planId, uint256 tick);
    event VaultSet(address indexed vault);
    event AutomationPaused();
    event AutomationResumed();

    modifier onlyOwner() {
        require(msg.sender == owner, "SetPay: not the owner");
        _;
    }

    constructor() payable {
        owner = msg.sender;
        _subscribeCron();
        subscribed = true;
    }

    // ------------------------------------------------------------- react loop

    /// @inheritdoc IReactive
    function react(LogRecord memory log_) external onlySystem {
        if (log_.topic0 != CRON100_TOPIC_0) {
            return; // Not a cron tick: fall through and cost nothing extra.
        }

        tickCount++;
        emit Tick(tickCount, block.number);

        SetPayVault vault_ = vault;
        if (address(vault_) == address(0)) {
            return; // Vault not wired up yet; just count ticks.
        }

        uint256[] memory due = vault_.duePlanIds(tickCount, MAX_DUE_PER_TICK);
        for (uint256 i = 0; i < due.length; i++) {
            _requestPayment(due[i]);
        }

        // Set-and-forget also means switching yourself off: once every plan
        // has finished, drop the subscription so ticks stop being billed.
        if (subscribed && vault_.planCount() > 0 && vault_.activePlanCount() == 0) {
            _unsubscribeCron();
            subscribed = false;
            emit AutomationPaused();
        }
    }

    /// @notice Ask the network to call SetPayVault.executePayment on Lasna.
    function _requestPayment(uint256 planId_) internal {
        // The first argument is reserved: the network overwrites it with this
        // contract's address so the vault can authenticate the callback.
        bytes memory payload = abi.encodeWithSignature(
            "executePayment(address,uint256,uint256)", address(0), planId_, tickCount
        );

        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: LASNA_CHAIN_ID,
                recipient: address(vault),
                gasLimit: CALLBACK_GAS_LIMIT,
                payload: payload
            })
        );

        emit PaymentRequested(planId_, tickCount);
    }

    // ------------------------------------------------------------ operations

    /// @notice Wire up the vault after deployment (step 3 of the deploy order).
    function setVault(address vault_) external onlyOwner {
        require(vault_ != address(0), "SetPay: zero vault");
        vault = SetPayVault(payable(vault_));
        emit VaultSet(vault_);
    }

    /// @notice Pause the automation: stop receiving (and paying for) cron ticks.
    function pause() external onlyOwner {
        if (subscribed) {
            _unsubscribeCron();
            subscribed = false;
            emit AutomationPaused();
        }
    }

    /// @notice Resume the automation after a pause. Settles any debt first,
    ///         since a contract in debt receives nothing.
    function resume() external onlyOwner {
        if (!subscribed) {
            _coverDebt();
            _subscribeCron();
            subscribed = true;
            emit AutomationResumed();
        }
    }

    /// @notice Settles outstanding debt from this contract's own balance.
    function coverDebt() external {
        _coverDebt();
    }

    // ------------------------------------------------------------- internals

    function _subscribeCron() internal {
        SYSTEM.subscribe(
            block.chainid,
            LEGACY_SYSTEM_ADDR,
            CRON100_TOPIC_0,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
    }

    function _unsubscribeCron() internal {
        SYSTEM.unsubscribe(
            block.chainid,
            LEGACY_SYSTEM_ADDR,
            CRON100_TOPIC_0,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE,
            REACTIVE_IGNORE
        );
    }
}
