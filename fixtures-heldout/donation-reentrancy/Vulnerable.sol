// SPDX-License-Identifier: MIT
pragma solidity 0.7.6;

/// Bug: pays out before reducing the balance, and 0.7 arithmetic does not revert on underflow.
contract Donations {
    mapping(address => uint256) public balances;

    function donate(address to) external payable {
        balances[to] += msg.value;
    }

    function withdraw(uint256 amount) external {
        if (balances[msg.sender] >= amount) {
            (bool ok,) = msg.sender.call{value: amount}("");
            ok;
            balances[msg.sender] -= amount;
        }
    }
}

contract Scenario {
    Donations public immutable donations;

    constructor() payable {
        Donations created = new Donations();
        created.donate{value: msg.value}(address(this)); // other people's donations
        donations = created;
    }

    function target() external view returns (address) {
        return address(donations);
    }
}
