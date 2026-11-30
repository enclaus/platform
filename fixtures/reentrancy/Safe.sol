// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Fixed: clears the balance before sending (checks, effects, interactions).
contract Vault {
    mapping(address => uint256) public balanceOf;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw() external {
        uint256 amount = balanceOf[msg.sender];
        require(amount > 0, "nothing to withdraw");
        balanceOf[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send failed");
    }
}

contract Scenario {
    Vault public immutable vault;

    constructor() payable {
        vault = new Vault();
        vault.deposit{value: msg.value}();
    }

    function target() external view returns (address) {
        return address(vault);
    }
}
