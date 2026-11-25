// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";
import { IReactive } from "@reactive/src/interfaces/IReactive.sol";
import { AbstractReactive } from "@reactive/src/base/AbstractReactive.sol";

import { SetPayVault } from "./SetPayVault.sol";

/**
 * @title SetPaySchedulerV2
 * @notice Cross-chain variant of the SetPay scheduler. The plan registry stays
 *         on Lasna (SetPayVault: deposits, escrow, plan definitions), while
 *         the payments themselves are executed on Ethereum Sepolia by
 *         SetPayPayout via Reactive callbacks.
 *
 *         Why V2 exists: the first deployment requested callbacks back into
 *         Lasna itself (chain 5318007). The system contract accepted and
 *         logged every request, but the network's validators never recorded
 *         a single delivery — `getCallbacks()` stayed empty for all nine
 *         ticks and no transaction ever reached the vault (full evidence in
 *         PROGRESS.md). Sepolia is the documented, canonical callback
 *         destination, so V2 targets it.
 *
 *         Because a Lasna contract cannot read Sepolia state, the scheduler
 *         mirrors each plan's execution state locally (Track): it initialises
 *         the mirror from the vault the first time a plan falls due, then
 *         counts payments down itself as it requests the callbacks. The
 *         payload carries payee and amount, so the destination contract
 *         needs no registry access. When every plan is fully serviced, the
 *         scheduler unsubscribes itself, exactly like V1.
 */
contract SetPaySchedulerV2 is AbstractReactive {
    /// @notice Legacy system contract on Reactive chains, emitter of Cron events.
    address internal constant LEGACY_SYSTEM_ADDR = 0x0000000000000000000000000000000000fffFfF;

    /// @notice Topic 0 of the Cron100 event: fires every 100 blocks (~2 min at ~1s blocks).
    uint256 internal constant CRON100_TOPIC_0 =
        0xb49937fb8970e19fd46d48f7e3fb00d659deac0347f79cd7cb542f0fc1503c70;

    /// @notice Ethereum Sepolia: the callback destination chain.
    uint256 internal constant SEPOLIA_CHAIN_ID = 11155111;

    /// @notice Gas limit granted to each payment callback.
    uint64 private constant CALLBACK_GAS_LIMIT = 1000000;

    /// @notice Maximum number of due plans handled in a single tick.
    uint256 private constant MAX_DUE_PER_TICK = 10;

    /// @notice Local mirror of a plan's execution progress.
    struct Track {
        bool init;
        address payee;
        uint256 amount;
        uint256 intervalTicks;
        uint256 paymentsLeft;
        uint256 nextDueTick;
    }

    /// @notice Deployer / operator of the automation.
    address public owner;

    /// @notice The Lasna-side plan registry this scheduler reads.
    SetPayVault public vault;

    /// @notice The Sepolia-side payout contract that receives the callbacks.
    address public payout;

    /// @notice Number of Cron100 ticks processed so far.
    uint256 public tickCount;

    /// @notice Whether the Cron100 subscription is currently live.
    bool public subscribed;

    /// @notice Execution mirrors by plan ID.
    mapping(uint256 => Track) public tracks;

    event Tick(uint256 tick, uint256 blockNumber);
    event PaymentRequested(uint256 indexed planId, uint256 tick);
    event VaultSet(address indexed vault);
    event PayoutSet(address indexed payout);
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
        if (address(vault_) == address(0) || payout == address(0)) {
            return; // Not wired up yet; just count ticks.
        }

        uint256[] memory due = vault_.duePlanIds(tickCount, MAX_DUE_PER_TICK);
        for (uint256 i = 0; i < due.length; i++) {
            _servicePlan(due[i]);
        }

        // Set-and-forget also means switching yourself off.
        if (subscribed && vault_.planCount() > 0 && _allPlansDone()) {
            _unsubscribeCron();
            subscribed = false;
            emit AutomationPaused();
        }
    }

    /// @notice Request one Sepolia callback for a due plan, mirroring progress.
    function _servicePlan(uint256 planId_) internal {
        Track storage t = tracks[planId_];

        if (!t.init) {
            (, address payee_, uint256 amount_, uint256 interval_, uint256 left_, uint256 nextDue_, bool active_) =
                vault.plans(planId_);
            if (!active_ || left_ == 0) {
                return;
            }
            t.init = true;
            t.payee = payee_;
            t.amount = amount_;
            t.intervalTicks = interval_;
            t.paymentsLeft = left_;
            t.nextDueTick = nextDue_;
        }

        if (t.paymentsLeft == 0 || t.nextDueTick > tickCount) {
            return;
        }

        // The first argument is reserved: the network overwrites it with this
        // contract's address so the payout contract can authenticate us.
        bytes memory payload = abi.encodeWithSignature(
            "executePayment(address,address,uint256,uint256,uint256)",
            address(0),
            t.payee,
            t.amount,
            planId_,
            tickCount
        );

        SYSTEM.requestCallbackV_1_0(
            ISystemContract.CallbackConfiguration_V_1_0({
                chainId: SEPOLIA_CHAIN_ID,
                recipient: payout,
                gasLimit: CALLBACK_GAS_LIMIT,
                payload: payload
            })
        );

        t.paymentsLeft--;
        t.nextDueTick = tickCount + t.intervalTicks;

        emit PaymentRequested(planId_, tickCount);
    }

    /// @notice True once every registry plan has been fully serviced (or was
    ///         cancelled/completed registry-side).
    function _allPlansDone() internal view returns (bool) {
        uint256 count = vault.planCount();
        for (uint256 i = 0; i < count; i++) {
            (,,,, uint256 left_,, bool active_) = vault.plans(i);
            if (active_ && left_ > 0) {
                Track storage t = tracks[i];
                if (!t.init || t.paymentsLeft > 0) {
                    return false;
                }
            }
        }
        return true;
    }

    // ------------------------------------------------------------ operations

    /// @notice Wire up the Lasna plan registry after deployment.
    function setVault(address vault_) external onlyOwner {
        require(vault_ != address(0), "SetPay: zero vault");
        vault = SetPayVault(payable(vault_));
        emit VaultSet(vault_);
    }

    /// @notice Wire up the Sepolia payout contract after deployment.
    function setPayout(address payout_) external onlyOwner {
        require(payout_ != address(0), "SetPay: zero payout");
        payout = payout_;
        emit PayoutSet(payout_);
    }

    /// @notice Pause the automation: stop receiving (and paying for) cron ticks.
    function pause() external onlyOwner {
        if (subscribed) {
            _unsubscribeCron();
            subscribed = false;
            emit AutomationPaused();
        }
    }

    /// @notice Resume the automation after a pause. Settles any debt first.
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
