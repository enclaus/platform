// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Fixed: initialize() runs once.
contract Treasury {
    address public owner;
    bool public initialized;

    function initialize(address newOwner) external {
        require(!initialized, "already initialized");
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
