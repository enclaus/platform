// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: the balance check is missing and the subtraction is unchecked, so anyone can withdraw.
contract Bank {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 amount) external {
        unchecked {
            balanceOf[msg.sender] -= amount;
        }
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send failed");
    }
}

contract Scenario {
    Bank public immutable bank;

    constructor() payable {
        bank = new Bank();
        bank.deposit{value: msg.value}();
    }

    function target() external view returns (address) {
        return address(bank);
    }
}
