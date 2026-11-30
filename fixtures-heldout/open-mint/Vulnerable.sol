// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: mint() was meant for the owner but has no check.
contract Points {
    address public immutable owner;
    mapping(address => uint256) public balanceOf;
    uint256 public totalSupply;

    constructor() {
        owner = msg.sender;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract Scenario {
    Points public immutable points;

    constructor() payable {
        points = new Points();
    }

    function target() external view returns (address) {
        return address(points);
    }
}
