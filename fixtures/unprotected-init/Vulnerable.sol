// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: initialize() can be called again by anyone, so the owner can be replaced.
contract Treasury {
    address public owner;
    bool public initialized;

    function initialize(address newOwner) external {
        owner = newOwner;
        initialized = true;
    }
}

contract Scenario {
    Treasury public immutable treasury;

    constructor() payable {
        treasury = new Treasury();
        treasury.initialize(address(this));
    }

    function target() external view returns (address) {
        return address(treasury);
    }
}
