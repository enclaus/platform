// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: the check on tx.origin passes whenever a contract sits in between.
contract Phone {
    address public owner;

    constructor() {
        owner = msg.sender;
    }

    function changeOwner(address newOwner) external {
        if (tx.origin != msg.sender) {
            owner = newOwner;
        }
    }
}

contract Scenario {
    Phone public immutable phone;

    constructor() payable {
        phone = new Phone();
    }

    function target() external view returns (address) {
        return address(phone);
    }
}
