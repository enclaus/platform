// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract Token {
    mapping(address => uint256) public balanceOf;
    address private immutable minter;

    constructor() {
        minter = msg.sender;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "only minter");
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Fixed: only the owner can sweep.
contract FeeCollector {
    address public immutable owner;
    Token public immutable token;

    constructor(Token feeToken) {
        owner = msg.sender;
        token = feeToken;
    }

    function sweep(address to) external {
        require(msg.sender == owner, "only owner");
        token.transfer(to, token.balanceOf(address(this)));
    }
}

contract Scenario {
    FeeCollector public immutable collector;

    constructor() payable {
        Token token = new Token();
        collector = new FeeCollector(token);
        token.mint(address(collector), 1000 ether);
    }

    function target() external view returns (address) {
        return address(collector);
    }
}
