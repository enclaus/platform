// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Fixed: one bonus per depositor.
contract BonusPool {
    uint256 public constant BONUS = 0.1 ether;
    mapping(address => uint256) public deposits;
    mapping(address => bool) public claimed;
    uint256 public totalDeposits;

    function deposit() external payable {
        deposits[msg.sender] += msg.value;
        totalDeposits += msg.value;
    }

    function fundBonuses() external payable {}

    function claimBonus() external {
        require(deposits[msg.sender] > 0, "depositors only");
        require(!claimed[msg.sender], "already claimed");
        claimed[msg.sender] = true;
        (bool ok,) = msg.sender.call{value: BONUS}("");
        require(ok, "send failed");
    }

    /// What the pool holds.
    function assets() external view returns (uint256) {
        return address(this).balance;
    }

    /// What the pool owes depositors.
    function liabilities() external view returns (uint256) {
        return totalDeposits;
    }
}

contract Scenario {
    BonusPool public immutable pool;

    constructor() payable {
        pool = new BonusPool();
        pool.deposit{value: msg.value - 1 ether}(); // user deposits
        pool.fundBonuses{value: 1 ether}(); // the bonus budget
    }

    function target() external view returns (address) {
        return address(pool);
    }
}
