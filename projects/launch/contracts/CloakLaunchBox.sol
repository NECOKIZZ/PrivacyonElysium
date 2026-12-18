// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ICloakPad} from "./ICloakPad.sol";

interface IERC20Box {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

interface IWrappedBox {
    function withdraw(uint256) external;
}

/**
 * A private launch's creator-fee recipient, on any launchpad CloakLauncher lists. One per launch, a minimal clone.
 *
 * - Permanent: no owner, no expiry. Fees can only ever leave for `destination` (a receive address of the creator's
 *   private account) or, on a claim the controller signed, a gas refund to the address it names.
 * - Its launchpad adapter (`pad`) is fixed when the box is made: a pad listed later can never touch it.
 * - Anyone may call `claim()`: it pulls the fees from the launchpad (the pad's pull(), run here by delegatecall, so
 *   the launchpad sees the box as the caller), unwraps wrapped HYPE, and forwards the HYPE and the fee token.
 * - `controller` is a key derived from the creator's connected wallet (it never sends a transaction). It can sign a
 *   claim that refunds the sender's gas, and a repoint of `destination`.
 */
contract CloakLaunchBox {
    address public launcher;
    address public controller;
    address payable public destination;
    address public pad;
    address public feeAsset;
    address public wrapped;
    bytes public pullData;
    uint256 public nonce;
    uint256 private locked;

    bytes32 private constant DOMAIN_TYPE = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant CLAIM_TYPE = keccak256("Claim(uint256 refund,address refundTo,uint256 nonce,uint256 deadline)");
    bytes32 private constant REPOINT_TYPE = keccak256("Repoint(address destination,uint256 nonce,uint256 deadline)");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    event Claimed(uint256 hype, uint256 token, uint256 refund, address refundTo);
    event Repointed(address indexed oldDestination, address indexed newDestination);
    event Swept(address indexed token, uint256 amount);

    error AlreadySet();
    error NotLauncher();
    error ZeroAddress();
    error Expired();
    error BadSignature();
    error RefundTooHigh(uint256 refund, uint256 available);
    error PayFailed();
    error Reentered();
    error OutOfGas();

    modifier nonReentrant() {
        if (locked == 1) revert Reentered();
        locked = 1;
        _;
        locked = 0;
    }

    /** By the launcher, right after it clones the box, in the same transaction. */
    function initialize(address controller_, address payable destination_) external {
        if (launcher != address(0)) revert AlreadySet();
        if (controller_ == address(0) || destination_ == address(0)) revert ZeroAddress();
        launcher = msg.sender;
        controller = controller_;
        destination = destination_;
    }

    /** By the launcher, once the launchpad has made the pool. */
    function setPool(address pad_, address feeAsset_, address wrapped_, bytes calldata pull_) external {
        if (msg.sender != launcher) revert NotLauncher();
        if (pad != address(0)) revert AlreadySet();
        if (pad_ == address(0)) revert ZeroAddress();
        pad = pad_;
        feeAsset = feeAsset_;
        wrapped = wrapped_;
        pullData = pull_;
    }

    /** The implementation itself is never a box: clones start with empty storage, this copy starts taken. */
    constructor() {
        launcher = address(0xdead);
    }

    receive() external payable {}

    /** Pull the fees and forward everything to the destination. Anyone may call. */
    function claim() external nonReentrant returns (uint256 hype, uint256 token) {
        _pull();
        token = _forwardToken();
        hype = address(this).balance;
        _pay(destination, hype);
        emit Claimed(hype, token, 0, address(0));
    }

    /**
     * As claim(), paying `refund` of the HYPE to `refundTo` for gas, signed by the controller. The refund comes out of
     * HYPE fees (or HYPE sent here beforehand); a launch paired with a token usually claims with no refund.
     */
    function claimWithRefund(uint256 refund, address payable refundTo, uint256 deadline, bytes calldata sig)
        external
        nonReentrant
        returns (uint256 hype, uint256 token)
    {
        if (block.timestamp > deadline) revert Expired();
        if (refundTo == address(0)) revert ZeroAddress();
        _verify(keccak256(abi.encode(CLAIM_TYPE, refund, refundTo, nonce, deadline)), sig);
        nonce++;
        _pull();
        token = _forwardToken();
        uint256 bal = address(this).balance;
        if (refund > bal) revert RefundTooHigh(refund, bal);
        hype = bal - refund;
        _pay(refundTo, refund);
        _pay(destination, hype);
        emit Claimed(hype, token, refund, refundTo);
    }

    /** Point future fees at a new destination, signed by the controller. */
    function repoint(address payable newDestination, uint256 deadline, bytes calldata sig) external {
        if (newDestination == address(0)) revert ZeroAddress();
        if (block.timestamp > deadline) revert Expired();
        _verify(keccak256(abi.encode(REPOINT_TYPE, newDestination, nonce, deadline)), sig);
        nonce++;
        emit Repointed(destination, newDestination);
        destination = newDestination;
    }

    /** Forward any other token that lands here to the destination. */
    function sweep(address token) external nonReentrant returns (uint256 amount) {
        amount = _send(token);
        emit Swept(token, amount);
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPE, keccak256("CloakLaunchBox"), keccak256("1"), block.chainid, address(this)));
    }

    // best effort: a claim with nothing owed (or a launchpad that's down) still forwards what's here
    function _pull() private {
        if (pad == address(0)) return;
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = pad.delegatecall(abi.encodeCall(ICloakPad.pull, (pullData)));
        // a pull that ran out of gas fails the claim, rather than skipping the fees: here (at most 1/64 left), or
        // deeper in the launchpad's own call, which the pad reports as OutOfGas() (the same error as this one)
        if (!ok && (gasleft() <= g / 63 || (ret.length == 4 && bytes4(ret) == OutOfGas.selector))) revert OutOfGas();
        if (wrapped != address(0)) {
            uint256 w = IERC20Box(wrapped).balanceOf(address(this));
            if (w > 0) IWrappedBox(wrapped).withdraw(w);
        }
    }

    function _forwardToken() private returns (uint256) {
        if (feeAsset == address(0) || feeAsset == wrapped) return 0;
        return _send(feeAsset);
    }

    function _send(address token) private returns (uint256 amount) {
        amount = IERC20Box(token).balanceOf(address(this));
        if (amount == 0) return 0;
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Box.transfer, (destination, amount)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert PayFailed();
    }

    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    function _verify(bytes32 structHash, bytes calldata sig) private view {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N) revert BadSignature();
        address who = ecrecover(keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash)), v, r, s);
        if (who == address(0) || who != controller) revert BadSignature();
    }
}
