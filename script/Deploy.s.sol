// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Script, console } from "forge-std/Script.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";

import { SetPayVault } from "../src/SetPayVault.sol";
import { SetPayScheduler } from "../src/SetPayScheduler.sol";

/**
 * @notice Deploys SetPay to Reactive Lasna testnet (chain ID 5318007).
 *
 *         Deployment order required by the Reactive callback model:
 *         1. SetPayScheduler (reactive contract; subscribes to Cron100).
 *         2. SetPayVault, authorized for callbacks from the scheduler.
 *            On Lasna the callback proxy is the system contract itself.
 *         3. SetPayScheduler.setVault(vault).
 *
 *         Usage:
 *           PRIVATE_KEY=0x... forge script script/Deploy.s.sol \
 *             --rpc-url lasna --broadcast
 *
 *         Funding split (from the deployer's lREACT balance):
 *         - Scheduler gets SCHEDULER_FUNDING for reactive transaction fees.
 *         - Vault gets VAULT_FUNDING to cover callback fees.
 *         The demo plan itself is created separately (see README) so the
 *         deployer keeps enough balance for the deposit.
 */
contract Deploy is Script {
    address internal constant SYSTEM_ADDR = 0x8888888888888888888888888888888888888888;

    // Reduced from the original 3 + 2 split: the deployer holds 5.145 lREACT
    // total (0.049 Sepolia ETH swapped at the faucet) and also needs the
    // 1 lREACT demo deposit plus Lasna gas. Reactive fees for the demo
    // (~8 ticks + 3 callbacks) are orders of magnitude below these amounts.
    uint256 internal constant SCHEDULER_FUNDING = 2 ether; // 2 lREACT
    uint256 internal constant VAULT_FUNDING = 1 ether; // 1 lREACT

    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");

        vm.startBroadcast(deployerPrivateKey);

        SetPayScheduler scheduler = new SetPayScheduler{ value: SCHEDULER_FUNDING }();
        console.log("SetPayScheduler:", address(scheduler));

        SetPayVault vault = new SetPayVault{ value: VAULT_FUNDING }(
            IPayable(payable(SYSTEM_ADDR)), address(scheduler)
        );
        console.log("SetPayVault:", address(vault));

        scheduler.setVault(address(vault));
        console.log("Vault wired into scheduler.");

        vm.stopBroadcast();
    }
}
