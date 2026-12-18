// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ICloakPad} from "./ICloakPad.sol";
import {CloakLaunchBox} from "./CloakLaunchBox.sol";

/**
 * One launcher for private launches on any listed launchpad. A launch's own address (made from the creator's private
 * account and funded by a cash out from the vault) calls launch(): the launcher makes a permanent fee box, hands the
 * launch to the launchpad's adapter (a "pad"), and the pad launches there with the box taking the creator fees.
 *
 * Bound to the sender: the launchpad salt is keccak(sender, salt), and the fee box's address comes from it, so a copy
 * of someone's launch sent by anyone else makes a different token and a different box. The Launched event names the
 * sender, so a creator's app keeps only launches sent by its own launch addresses.
 *
 * Listing launchpads (the only admin power): pads are added, never removed or changed, and a pad can't reach a box
 * made before it. Until the admin opens the launcher (open()), the admin adds pads at once and nobody can launch: the
 * deployment's own setup, which nobody can race. Once open, a pad is queued in public and can be added by anyone once
 * DELAY has passed. The admin can cancel a queued pad, hand the role on, or give it up, which also closes the list
 * for good (a pad still queued then is never added). The admin holds no money and can't touch boxes, pads, launches or
 * anyone's funds; which pads a creator's app uses is the app's own choice (it checks them by address).
 */
contract CloakLauncher {
    struct Box {
        address controller;
        address payable destination;
    }

    uint256 public constant DELAY = 48 hours;

    address public immutable boxImplementation;
    address public admin;
    address public pendingAdmin;
    /** Set once by the admin (open()): launches may start, and pads then wait DELAY. */
    bool public opened;
    /** Set when the admin role is given up: no pad is ever added again, queued or not. */
    bool public closed;
    address[] public pads;
    mapping(address => bool) public listed;
    /** When a queued pad can be added (0: not queued). */
    mapping(address => uint256) public readyAt;
    uint256 private locked;

    event Launched(address indexed token, address indexed controller, address indexed sender, uint256 padId, bytes32 poolId, address box);
    event PadQueued(address indexed pad, uint256 readyAt);
    event PadCancelled(address indexed pad);
    event PadAdded(uint256 indexed padId, address indexed pad, string name);
    event AdminOffered(address indexed to);
    event AdminChanged(address indexed from, address indexed to);
    event Opened();

    error NotAdmin();
    error NotReady();
    error NotOpen();
    error Closed();
    error AlreadyListed();
    error UnknownPad();
    error ZeroAddress();
    error NativeRefused();
    error Reentrancy();

    constructor(address admin_) {
        admin = admin_;
        boxImplementation = address(new CloakLaunchBox());
        emit AdminChanged(address(0), admin_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    receive() external payable {
        revert NativeRefused();
    }

    // ── launching ──────────────────────────────────────────────────────────────────────────────────────────────────

    /**
     * Launch on pad `padId` with `params` (the pad's own format), a new fee box `b`, paid with msg.value. The first
     * buy's tokens and any leftover go back to the sender.
     */
    function launch(uint256 padId, bytes calldata params, Box calldata b, bytes32 salt)
        external
        payable
        returns (address token, bytes32 poolId, address box)
    {
        if (locked == 1) revert Reentrancy();
        locked = 1;
        if (!opened) revert NotOpen();
        if (padId >= pads.length) revert UnknownPad();
        if (b.controller == address(0) || b.destination == address(0)) revert ZeroAddress();
        bytes32 bound = boundSalt(msg.sender, salt);
        box = _makeBox(b, bound);
        address pad = pads[padId];
        ICloakPad.Launched memory l = ICloakPad(pad).launch{value: msg.value}(params, box, msg.sender, bound);
        CloakLaunchBox(payable(box)).setPool(pad, l.feeAsset, l.wrapped, l.pull);
        token = l.token;
        poolId = l.poolId;
        emit Launched(token, b.controller, msg.sender, padId, poolId, box);
        locked = 0;
    }

    /** The salt a launchpad gets for `sender`'s `salt`. */
    function boundSalt(address sender, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(sender, salt));
    }

    /** The fee box a launch gets: put it in the launch's fee recipients before sending. */
    function predictBox(address controller, address sender, bytes32 salt) external view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), _boxSalt(controller, boundSalt(sender, salt)), keccak256(_cloneCode())));
        return address(uint160(uint256(h)));
    }

    function padCount() external view returns (uint256) {
        return pads.length;
    }

    // ── listing launchpads ─────────────────────────────────────────────────────────────────────────────────────────

    /** Open the launcher for launches, once: from then on, new pads wait DELAY. */
    function open() external onlyAdmin {
        if (opened) revert NotOpen();
        opened = true;
        emit Opened();
    }

    /** Queue a pad (added at once while the launcher isn't open yet). */
    function queuePad(address pad) external onlyAdmin {
        if (pad == address(0) || pad.code.length == 0) revert ZeroAddress();
        if (listed[pad]) revert AlreadyListed();
        if (!opened) return _add(pad);
        readyAt[pad] = block.timestamp + DELAY;
        emit PadQueued(pad, block.timestamp + DELAY);
    }

    /** Add a queued pad once its delay has passed. Anyone may call. */
    function addPad(address pad) external {
        uint256 t = readyAt[pad];
        if (closed) revert Closed();
        if (t == 0 || block.timestamp < t) revert NotReady();
        delete readyAt[pad];
        _add(pad);
    }

    function cancelPad(address pad) external onlyAdmin {
        delete readyAt[pad];
        emit PadCancelled(pad);
    }

    function offerAdmin(address to) external onlyAdmin {
        pendingAdmin = to;
        emit AdminOffered(to);
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin || msg.sender == address(0)) revert NotAdmin();
        emit AdminChanged(admin, msg.sender);
        admin = msg.sender;
        pendingAdmin = address(0);
    }

    /** No more pads, ever: not even one queued before. */
    function renounceAdmin() external onlyAdmin {
        closed = true;
        emit AdminChanged(admin, address(0));
        admin = address(0);
        pendingAdmin = address(0);
    }

    // ── inside ─────────────────────────────────────────────────────────────────────────────────────────────────────

    function _add(address pad) private {
        if (listed[pad]) revert AlreadyListed();
        listed[pad] = true;
        pads.push(pad);
        emit PadAdded(pads.length - 1, pad, ICloakPad(pad).name());
    }

    function _makeBox(Box calldata b, bytes32 bound) private returns (address box) {
        bytes memory code = _cloneCode();
        bytes32 s = _boxSalt(b.controller, bound);
        assembly {
            box := create2(0, add(code, 0x20), mload(code), s)
        }
        if (box == address(0)) revert ZeroAddress();
        CloakLaunchBox(payable(box)).initialize(b.controller, b.destination);
    }

    function _boxSalt(address controller, bytes32 bound) private pure returns (bytes32) {
        return keccak256(abi.encode(controller, bound));
    }

    // EIP-1167 minimal proxy pointing at the box implementation
    function _cloneCode() private view returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", boxImplementation, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
