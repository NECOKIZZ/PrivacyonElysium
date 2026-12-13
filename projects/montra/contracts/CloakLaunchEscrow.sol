// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/** What an escrow asks the launcher that deploys it: where its money goes. */
interface IEscrowPayee {
    function escrowPayee() external view returns (address);
}

/**
 * One private launch's drop-off point (the pattern of Gloam's SwapEscrow2). The vault's unshield pays the launch's note
 * here, to an address CREATE2 derives from everything about the launch; the launcher deploys it in the same transaction
 * (or later, for a refund or an exit). The constructor hands the whole HYPE balance to whoever the launcher names, and
 * leaves one byte of code that refuses every call, so the launcher can tell it was opened and HYPE sent later is refused.
 * Its own file, so its creation code (and every escrow address worked out from it) doesn't change with the launcher's.
 */
contract CloakLaunchEscrow {
    constructor() {
        address payee = IEscrowPayee(msg.sender).escrowPayee();
        uint256 amount = address(this).balance;
        if (amount != 0) {
            (bool ok,) = payee.call{value: amount}("");
            require(ok, "escrow transfer");
        }
        assembly {
            mstore8(0, 0xfe)
            return(0, 1)
        }
    }
}
