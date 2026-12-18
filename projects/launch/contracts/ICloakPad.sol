// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * A launchpad adapter for CloakLauncher: one small contract per launchpad (Montra, Ascend, Kalos, ...) that knows how
 * to launch there with a fee box as the creator-fee recipient, and how that box pulls its fees.
 *
 * Rules every pad keeps (the launcher relies on them):
 *  - launch() runs only for its launcher, with the launch's HYPE as value;
 *  - it launches with exactly `salt` (bound by the launcher to the sender), so nobody can replay someone else's launch;
 *  - `box` is a creator-fee recipient, exactly once, and nothing in the launch can point fees anywhere the launch's
 *    own params didn't name;
 *  - the first buy's tokens and every leftover (HYPE, wrapped HYPE, the pairing) go to `payer`; the pad keeps nothing;
 *  - pull() is run by the fee box through delegatecall, so it must not write storage: it only calls out, with the box
 *    as msg.sender, to bring the box's fees into the box.
 */
interface ICloakPad {
    struct Launched {
        address token;
        bytes32 poolId;
        /** What the creator fees come in: address(0) for HYPE, else the pairing's token. */
        address feeAsset;
        /** A wrapped-HYPE token the fees come in, which the box unwraps before paying (address(0) if none). */
        address wrapped;
        /** What the box hands back to pull() on each claim. */
        bytes pull;
    }

    /** Short name, for logs and the app ("Montra", "Ascend", "Kalos"). */
    function name() external view returns (string memory);

    function launch(bytes calldata params, address box, address payer, bytes32 salt) external payable returns (Launched memory);

    /** Run by a fee box with delegatecall: bring this launch's creator fees into the box. */
    function pull(bytes calldata data) external;
}
