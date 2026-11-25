// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import { ISystemContract } from "@reactive/src/interfaces/ISystemContract.sol";

/**
 * @notice Test double for the Reactive system contract, etched onto the real
 *         system contract address (0x8888...8888) in tests so that high-level
 *         calls from the contracts under test find code there. Records every
 *         requested callback in an event instead of delivering it; tests then
 *         deliver callbacks manually by pranking the system address.
 */
contract MockSystemContract is ISystemContract {
    event Subscribed(uint256 chainId, address contract_, uint256 topic0);
    event Unsubscribed(uint256 chainId, address contract_, uint256 topic0);
    event CallbackRequested(uint256 chainId, address recipient, uint64 gasLimit, bytes payload);

    function subscribe(
        uint256 chainId_,
        address contract_,
        uint256 topic0_,
        uint256,
        uint256,
        uint256
    ) external override {
        emit Subscribed(chainId_, contract_, topic0_);
    }

    function unsubscribe(
        uint256 chainId_,
        address contract_,
        uint256 topic0_,
        uint256,
        uint256,
        uint256
    ) external override {
        emit Unsubscribed(chainId_, contract_, topic0_);
    }

    function requestCallback(CallbackVersion, bytes memory) external override {}

    function requestCallbackV_1_0(CallbackConfiguration_V_1_0 memory config_) external override {
        emit CallbackRequested(config_.chainId, config_.recipient, config_.gasLimit, config_.payload);
    }

    function debt(address) external pure override returns (uint256) {
        return 0;
    }

    receive() external payable override {}
}
