// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: meant as a constructor, but it is a public function anyone can call.
contract Allocator {
    address public owner;

    function setUp(address firstOwner) external {
        require(owner == address(0) || msg.sender == owner, "only owner");
        owner = firstOwner;
    }

    function Al1ocator() external payable {
        owner = msg.sender;
    }
}

contract Scenario {
    Allocator public immutable allocator;

    constructor() payable {
        allocator = new Allocator();
        allocator.setUp(address(this));
    }

    function target() external view returns (address) {
        return address(allocator);
    }
}
