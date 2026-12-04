// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {InstalmentTrigger} from "../src/InstalmentTrigger.sol";

/// @notice Local tests cover the owner/withdraw surface only. The HSS
///         scheduleCall path targets the Hedera system contract 0x16b,
///         which does not exist in a local EVM — it is proven live on
///         Hedera testnet instead (docs/HEDERA-SPIKE.md). The HTS
///         precompile 0x167 is mocked locally (returns SUCCESS=22);
///         the real HBAR movement is proven live on testnet.
contract MockHTS {
    function cryptoTransfer(
        InstalmentTriggerHts.TransferList memory,
        InstalmentTriggerHts.TokenTransferList[] memory
    ) external pure returns (int64) {
        return 22;
    }
}

interface InstalmentTriggerHts {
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
}

contract InstalmentTriggerTest is Test {
    InstalmentTrigger internal trigger;
    address internal stranger = address(0xBEEF);

    function setUp() public {
        trigger = new InstalmentTrigger();
        vm.etch(address(0x167), address(new MockHTS()).code);
    }

    function test_OwnerIsDeployer() public view {
        assertEq(trigger.owner(), address(this));
    }

    function test_PingCountsAndEmits() public {
        trigger.ping();
        assertEq(trigger.dueCount(), 1);
        assertEq(trigger.lastDueAt(), block.timestamp);
    }

    function test_WithdrawByOwner() public {
        vm.deal(address(trigger), 3 ether);
        vm.expectEmit(true, false, false, true);
        emit InstalmentTrigger.Withdrawn(address(this), 1.25 ether);
        trigger.withdraw(1.25 ether); // HTS mock returns SUCCESS locally
    }

    function test_WithdrawZeroReverts() public {
        vm.expectRevert(InstalmentTrigger.WithdrawFailed.selector);
        trigger.withdraw(1); // below 1 tinybar after conversion
    }

    function test_WithdrawRevertsForStranger() public {
        vm.deal(address(trigger), 1 ether);
        vm.prank(stranger);
        vm.expectRevert(InstalmentTrigger.NotOwner.selector);
        trigger.withdraw(1 ether);
    }

    function test_ScheduleRevertsForStranger() public {
        vm.prank(stranger);
        vm.expectRevert(InstalmentTrigger.NotOwner.selector);
        trigger.scheduleInstalment(block.timestamp + 3600, 200_000);
    }

    function test_TransferOwnership() public {
        trigger.transferOwnership(stranger);
        assertEq(trigger.owner(), stranger);
        vm.expectRevert(InstalmentTrigger.NotOwner.selector);
        trigger.withdraw(0);
    }

    function test_TransferOwnershipZeroReverts() public {
        vm.expectRevert(InstalmentTrigger.ZeroAddress.selector);
        trigger.transferOwnership(address(0));
    }

    receive() external payable {}
}
