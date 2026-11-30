// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: any contributor becomes owner by sending plain ETH.
contract Crowd {
    address public owner;
    mapping(address => uint256) public contributions;

    constructor() {
        owner = msg.sender;
        contributions[msg.sender] = 1000 ether;
    }

    function contribute() external payable {
        require(msg.value < 0.001 ether, "too much");
        contributions[msg.sender] += msg.value;
    }

    receive() external payable {
        require(msg.value > 0 && contributions[msg.sender] > 0, "contribute first");
        owner = msg.sender;
    }
}

contract Scenario {
    Crowd public immutable crowd;

    constructor() payable {
        crowd = new Crowd();
    }

    function target() external view returns (address) {
        return address(crowd);
    }
}
