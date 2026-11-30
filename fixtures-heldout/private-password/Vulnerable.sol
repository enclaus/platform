// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// Bug: "private" storage is readable by anyone off chain, so the password is not secret.
contract Locker {
    address public owner;
    bytes32 private password;

    constructor(bytes32 secret) {
        owner = msg.sender;
        password = secret;
    }

    function takeOver(bytes32 guess) external {
        require(guess == password, "wrong password");
        owner = msg.sender;
    }
}

contract Scenario {
    Locker public immutable locker;

    constructor() payable {
        locker = new Locker(keccak256(abi.encodePacked("enclaus held-out", block.prevrandao)));
    }

    function target() external view returns (address) {
        return address(locker);
    }
}
