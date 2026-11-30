// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: sends ETH before clearing the balance, so a contract can re-enter withdraw().
contract Vault {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw() external {
        uint256 amount = balanceOf[msg.sender];
        require(amount > 0, "nothing to withdraw");
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send failed");
        balanceOf[msg.sender] = 0;
    }
}

contract Scenario {
    Vault public immutable vault;

    constructor() payable {
        vault = new Vault();
        vault.deposit{value: msg.value}(); // other users' deposits
    }

    function target() external view returns (address) {
        return address(vault);
    }
}
