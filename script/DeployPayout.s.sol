// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { Script, console } from "forge-std/Script.sol";
import { IPayable } from "@reactive/src/interfaces/IPayable.sol";

import { SetPayPayout } from "../src/SetPayPayout.sol";

/**
 * @notice Deploys SetPayPayout to Ethereum Sepolia (chain ID 11155111).
 *
 *         Usage:
 *           SCHEDULER_V2=0x... PRIVATE_KEY=0x... \
 *             forge script script/DeployPayout.s.sol \
 *             --rpc-url https://ethereum-sepolia-rpc.publicnode.com --broadcast
 *
 *         The Sepolia callback proxy address is taken from the official
 *         Reactive docs (Origins & Destinations). The contract is funded
 *         with 0.0005 ETH: 3 demo instalments of 0.0001 ETH plus buffer for
 *         callback debt settlement.
 */
contract DeployPayout is Script {
    address internal constant SEPOLIA_CALLBACK_PROXY = 0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4;

    function run() external {
        uint256 deployerPrivateKey = vm.envUint("PRIVATE_KEY");
        address schedulerV2 = vm.envAddress("SCHEDULER_V2");

        vm.startBroadcast(deployerPrivateKey);

        SetPayPayout payout = new SetPayPayout{ value: 0.0005 ether }(
            IPayable(payable(SEPOLIA_CALLBACK_PROXY)), schedulerV2
        );
        console.log("SetPayPayout:", address(payout));

        vm.stopBroadcast();
    }
}
