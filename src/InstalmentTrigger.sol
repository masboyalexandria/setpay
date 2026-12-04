// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Minimal HSS (HIP-1215) interface — system contract 0x16b.
interface IHSS {
    function scheduleCall(
        address to,
        uint256 expirySecond,
        uint256 gasLimit,
        uint64 value,
        bytes memory callData
    ) external returns (int64 responseCode, address scheduleAddress);

    function hasScheduleCapacity(uint256 expirySecond, uint256 gasLimit)
        external
        view
        returns (bool hasCapacity);
}

/// @notice Minimal HTS interface — system contract 0x167. Plain value
///         CALLs out of a contract balance fail on Hedera (verified live
///         5 Dec 2026: call{value} and transfer both revert); HBAR must
///         move through cryptoTransfer with tinybar amounts.
interface IHTS {
    struct AccountAmount {
        address accountID;
        int64 amount;
        bool isApproval;
    }

    struct TransferList {
        AccountAmount[] transfers;
    }

    struct TokenTransferList {
        address token;
        AccountAmount[] transfers;
        NftTransfer[] nftTransfers;
    }

    struct NftTransfer {
        address senderAccountID;
        address receiverAccountID;
        int64 serialNumber;
        bool isApproval;
    }

    function cryptoTransfer(TransferList memory hbarTransfers, TokenTransferList[] memory tokenTransfers)
        external
        returns (int64 responseCode);
}
/// @notice Holds the instalment due-time ON-CHAIN via the Hedera Schedule
///         Service (HIP-1215 generalized scheduled contract calls). At the
///         scheduled second HSS executes `ping()` with no off-chain keeper;
///         the agent watches `InstalmentDue` and then runs its guardrailed
///         Uniswap settlement on Sepolia.
/// @dev V2 (integration): adds an owner with an explicit withdraw path and
///      restricts scheduling to the owner — the contract pays for scheduled
///      execution, so open scheduling would let anyone drain its balance.
///      The V1 spike contract (0x301c…D567) locked 1.88 testnet HBAR with
///      no withdraw; this version fixes that.
contract InstalmentTrigger {
    address internal constant HSS = address(0x16b);
    int64 internal constant SUCCESS = 22;

    address public owner;
    uint256 public dueCount;
    uint256 public lastDueAt;
    address public lastSchedule;

    event ScheduleCreated(address indexed schedule, uint256 expirySecond, int64 responseCode);
    event InstalmentDue(uint256 indexed count, uint256 timestamp, address caller);
    event Withdrawn(address indexed to, uint256 amount);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NoCapacity(uint256 expirySecond, uint256 gasLimit);
    error ScheduleFailed(int64 responseCode);
    error WithdrawFailed();
    error ZeroAddress();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    /// @notice The scheduled target. Executed by HSS at the scheduled second.
    function ping() external {
        dueCount += 1;
        lastDueAt = block.timestamp;
        emit InstalmentDue(dueCount, block.timestamp, msg.sender);
    }

    /// @notice Schedule `ping()` for `expirySecond` via HSS scheduleCall.
    /// @dev Payer = this contract (scheduleCall semantics), so the contract
    ///      must hold HBAR to pay the scheduled execution. HSS functions do
    ///      not revert — the int64 response code is checked explicitly.
    function scheduleInstalment(uint256 expirySecond, uint256 gasLimit)
        external
        onlyOwner
        returns (address scheduleAddress)
    {
        if (!IHSS(HSS).hasScheduleCapacity(expirySecond, gasLimit)) {
            revert NoCapacity(expirySecond, gasLimit);
        }
        (int64 rc, address sched) = IHSS(HSS).scheduleCall(
            address(this),
            expirySecond,
            gasLimit,
            0,
            abi.encodeWithSignature("ping()")
        );
        if (rc != SUCCESS || sched == address(0)) revert ScheduleFailed(rc);
        lastSchedule = sched;
        emit ScheduleCreated(sched, expirySecond, rc);
        return sched;
    }

    function hasCapacity(uint256 expirySecond, uint256 gasLimit) external view returns (bool) {
        return IHSS(HSS).hasScheduleCapacity(expirySecond, gasLimit);
    }

    /// @notice Withdraw contract HBAR (scheduled-execution float) to the owner.
    /// @dev `amount` is in weibar (18dp, EVM view); converted to tinybar
    ///      (8dp) for the HTS precompile. Plain value CALLs revert on
    ///      Hedera, so the transfer goes through cryptoTransfer (0x167).
    function withdraw(uint256 amount) external onlyOwner {
        int64 tinybar = int64(uint64(amount / 1e10));
        if (tinybar <= 0) revert WithdrawFailed();
        IHTS.AccountAmount[] memory transfers = new IHTS.AccountAmount[](2);
        transfers[0] = IHTS.AccountAmount({accountID: address(this), amount: -tinybar, isApproval: false});
        transfers[1] = IHTS.AccountAmount({accountID: owner, amount: tinybar, isApproval: false});
        IHTS.TransferList memory list = IHTS.TransferList({transfers: transfers});
        IHTS.TokenTransferList[] memory none = new IHTS.TokenTransferList[](0);
        int64 rc = IHTS(address(0x167)).cryptoTransfer(list, none);
        if (rc != SUCCESS) revert WithdrawFailed();
        emit Withdrawn(owner, amount);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    receive() external payable {}
}
