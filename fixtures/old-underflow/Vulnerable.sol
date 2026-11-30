// SPDX-License-Identifier: MIT
pragma solidity 0.7.6;

/// Bug: Solidity 0.7 does not check arithmetic, and transfer() has no balance check, so
/// sending more than you hold wraps your balance around to a huge number.
contract OldToken {
    mapping(address => uint256) public balanceOf;

    constructor() {
        balanceOf[msg.sender] = 1000 ether;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract Scenario {
    OldToken public immutable token;

    constructor() payable {
        token = new OldToken();
    }

    function target() external view returns (address) {
        return address(token);
    }
}
