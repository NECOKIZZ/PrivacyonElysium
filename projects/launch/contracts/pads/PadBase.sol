// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ICloakPad} from "../ICloakPad.sol";

interface IERC20Pad {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

interface IWrappedPad {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/** What every pad shares: only its launcher launches, HYPE comes in only mid-launch, everything left goes back. */
abstract contract PadBase is ICloakPad {
    address public immutable launcher;
    uint256 private launching;

    error NotLauncher();
    error NativeRefused();
    error PayFailed();
    error BadParams(string why);
    error OutOfGas();

    constructor(address launcher_) {
        launcher = launcher_;
    }

    modifier onlyLaunch() {
        if (msg.sender != launcher) revert NotLauncher();
        launching = 1;
        _;
        launching = 0;
    }

    receive() external payable {
        if (launching == 0) revert NativeRefused();
    }

    /** Send `payer` all of `token` and all HYPE this pad holds (a launch's first buy and change). */
    function _returnAll(address token, address payer) internal {
        if (token != address(0)) _sendToken(token, payer);
        uint256 v = address(this).balance;
        if (v > 0) {
            (bool ok,) = payable(payer).call{value: v}("");
            if (!ok) revert PayFailed();
        }
    }

    function _sendToken(address token, address to) internal {
        uint256 a = IERC20Pad(token).balanceOf(address(this));
        if (a == 0) return;
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Pad.transfer, (to, a)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert PayFailed();
    }

    /**
     * After a call in pull() failed: if it failed for want of gas (it then leaves at most 1/64 of what it had), revert,
     * so a claim sent with too little gas fails instead of skipping the launchpad's fees (and gas estimates are right).
     */
    function _enoughGas(uint256 before) internal view {
        if (gasleft() <= before / 63) revert OutOfGas();
    }

    function _bubble(bool ok, bytes memory ret) internal pure {
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
    }
}
