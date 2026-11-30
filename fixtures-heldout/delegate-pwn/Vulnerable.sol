// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

contract Logic {
    address public owner;

    function claim() external {
        owner = msg.sender;
    }
}

/// Bug: forwards any unknown call to Logic with delegatecall, so Logic's claim() writes this
/// contract's owner slot.
contract Proxy {
    address public owner;
    Logic private immutable logic;

    constructor(Logic implementation) {
        owner = msg.sender;
        logic = implementation;
    }

    fallback() external {
        (bool ok,) = address(logic).delegatecall(msg.data);
        require(ok, "call failed");
    }
}

contract Scenario {
    Proxy public immutable proxy;

    constructor() payable {
        proxy = new Proxy(new Logic());
    }

    function target() external view returns (address) {
        return address(proxy);
    }
}
