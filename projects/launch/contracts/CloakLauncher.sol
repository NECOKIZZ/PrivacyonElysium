// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ICloakPad} from "./ICloakPad.sol";
import {CloakLaunchBox} from "./CloakLaunchBox.sol";
import {CloakNoteEscrow, IEscrowPayee} from "./CloakNoteEscrow.sol";

/** Gloam's vault: unshield and shieldBound are proof-gated there. */
interface INoteVault {
    function unshield(bytes calldata proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount) external;
    function shieldBound(address asset, uint256 amount, bytes32 commitment, bytes calldata proof) external payable;
    function isSpent(bytes32 nullifier) external view returns (bool);
}

interface IERC20Launch {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/**
 * One launcher for private launches on any listed launchpad. The launcher makes a permanent fee box, hands the launch
 * to the launchpad's adapter (a "pad"), and the pad launches there with the box taking the creator fees and this
 * launcher as the creator. Two ways in:
 *
 *  - launch(): sent by a launch's own address (made from the creator's private account, funded by a cash out from the
 *    vault), paying with msg.value. Bound to the sender and the box's controller: the launchpad salt and the fee box's
 *    address both come from keccak(controller, keccak(sender, salt)), so a copy sent by anyone else makes a different
 *    token and box.
 *  - launchFromNote(): one transaction, sent by a relay (our keeper): one private HYPE note leaves the vault to a
 *    one-time escrow whose address CREATE2 derives from everything about the launch (the note, the pad and its params,
 *    the box, the salt, where everything goes, the keeper's tip, a refund note, a one-time exit key and a deadline),
 *    the pattern of Gloam's launcher. Only the note's owner can start one (the proof needs its secret); a copy changed
 *    in any way names another escrow, which the vault refuses. The box's controller signs the escrow too, so nobody can
 *    launch under someone else's controller. Bound like a launch() sent by `gasTo`, so the k-th launch of a creator
 *    makes the same box either way, and can only ever happen once; naming someone else's launch address as `gasTo`
 *    under a controller of one's own makes a different box and launchpad salt, so it can't block theirs.
 *    If someone sends the note's unshield alone (the proof is public once sent), the money waits at the escrow, which
 *    only this launcher opens: the same call then puts it back into the vault as the owner's refund note, made
 *    beforehand, and still pays the relay its tip. If even that can't land (the vault's deposit limit is full), exit() sends it to an address the
 *    one-time exit key signs for.
 *
 * Either way the first buy's tokens go to `buyTo` (the sender or `gasTo` when not given) and every HYPE left over to
 * the sender or `gasTo` (a launch address keeps it for its claims' gas).
 *
 * Listing launchpads (the only admin power): pads are added, never removed or changed, and a pad can't reach a box
 * made before it. Until the admin opens the launcher (open()), the admin adds pads at once and nobody can launch: the
 * deployment's own setup, which nobody can race. Once open, a pad is queued in public and can be added by anyone once
 * DELAY has passed. The admin can cancel a queued pad, hand the role on, or give it up, which also closes the list
 * for good (a pad still queued then is never added). The admin holds no money and can't touch boxes, pads, launches or
 * anyone's funds; which pads a creator's app uses is the app's own choice (it checks them by address).
 */
contract CloakLauncher is IEscrowPayee {
    struct Box {
        address controller;
        address payable destination;
    }

    /** Paid from one private note: who gets what. */
    struct Payout {
        /** The first buy's tokens (zero: gasTo). */
        address buyTo;
        /** Every HYPE left over: the launch's own address, which keeps it for its claims' gas. */
        address payable gasTo;
        /** Whoever sends the transaction (our keeper), paid `tip` from the note before the launch. */
        address payable tipTo;
        uint256 tip;
    }

    /** A note launch: the pad and its params, the box, the salt, and who gets what. */
    struct NoteLaunch {
        uint256 padId;
        bytes params;
        Box box;
        bytes32 salt;
        Payout payout;
    }

    struct Spend {
        bytes proof;
        bytes32 root;
        bytes32 nullifier;
        uint256 amount;
    }

    /** A HYPE note made in advance, put into the vault only if the unshield was sent alone. */
    struct Refund {
        bytes proof;
        bytes32 commitment;
        uint256 amount;
    }

    /** What an escrow's address is derived from. */
    struct EscrowKey {
        bytes32 nullifier;
        uint256 amount;
        /** launchHash(...) */
        bytes32 actionHash;
        bytes32 refundCommitment;
        uint256 refundAmount;
        address exitKey;
        uint256 deadline;
    }

    uint256 public constant DELAY = 48 hours;
    bytes32 private constant LAUNCH_TAG = keccak256("cloak.launcher.note-launch.v1");
    bytes32 private constant SIGN_TAG = keccak256("cloak.launcher.controller.v1");
    bytes32 private constant EXIT_TAG = keccak256("cloak.launcher.exit.v1");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    address public immutable boxImplementation;
    INoteVault public immutable vault;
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
    /** While an exit opens its escrow, where the escrow pays; this launcher otherwise. */
    address private payee;

    event Launched(address indexed token, address indexed controller, address indexed sender, uint256 padId, bytes32 poolId, address box);
    event PadQueued(address indexed pad, uint256 readyAt);
    event PadCancelled(address indexed pad);
    event PadAdded(uint256 indexed padId, address indexed pad, string name);
    event AdminOffered(address indexed to);
    event AdminChanged(address indexed from, address indexed to);
    event Opened();
    event NoteRefunded(bytes32 indexed nullifier, bytes32 indexed commitment, uint256 amount);
    event NoteExit(bytes32 indexed nullifier, address indexed to, uint256 amount);

    error NotAdmin();
    error NotReady();
    error NotOpen();
    error Closed();
    error AlreadyListed();
    error UnknownPad();
    error ZeroAddress();
    error NativeRefused();
    error Reentrancy();
    error BadRecipient();
    error BadSignature();
    error BadRefund();
    error BadExit();
    error Expired();
    error EscrowUsed();
    error ShortNote(uint256 tip, uint256 available);
    error PayFailed();

    constructor(address admin_, INoteVault vault_) {
        if (address(vault_).code.length == 0) revert ZeroAddress();
        admin = admin_;
        vault = vault_;
        boxImplementation = address(new CloakLaunchBox());
        emit AdminChanged(address(0), admin_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    /** HYPE comes in only mid-call: from an escrow as it opens, or a pad handing back a launch's change. */
    receive() external payable {
        if (locked == 0) revert NativeRefused();
    }

    // ── launching ──────────────────────────────────────────────────────────────────────────────────────────────────

    /**
     * Launch on pad `padId` with `params` (the pad's own format), a new fee box `b`, paid with msg.value. The first
     * buy's tokens go to `buyTo` (zero: the sender), any HYPE left over back to the sender.
     */
    function launch(uint256 padId, bytes calldata params, Box calldata b, bytes32 salt, address buyTo)
        external
        payable
        returns (address token, bytes32 poolId, address box)
    {
        _enter();
        (token, poolId, box) = _launch(padId, params, b, msg.sender, salt, msg.value, buyTo == address(0) ? msg.sender : buyTo, payable(msg.sender));
        locked = 0;
    }

    /**
     * Launch paid by one private HYPE note, in one transaction a relay sends (see above). When the note was already
     * taken out to this launch's escrow by someone else, puts it back into the vault as the refund note `r` instead,
     * still paying the tip (the relay's work is the same), so `r` is made for the note less the vault's highest fee and
     * the tip. `sig` isn't checked then: the money only goes back to its owner and to the tip the owner set.
     * @param sig The box controller's signature of controllerDigest(escrow salt): only the creator launches under it.
     * @return token The new token (address(0) on a refund).
     */
    function launchFromNote(Spend calldata s, NoteLaunch calldata x, Refund calldata r, address exitKey, uint256 deadline, bytes calldata sig)
        external
        returns (address token, bytes32 poolId, address box)
    {
        _enter();
        if (r.amount == 0 || r.amount > s.amount) revert BadRefund();
        bytes32 esalt = keccak256(abi.encode(EscrowKey(s.nullifier, s.amount, launchHash(x), r.commitment, r.amount, exitKey, deadline)));
        if (vault.isSpent(s.nullifier)) {
            _refund(s.nullifier, r, esalt, x);
        } else {
            if (block.timestamp > deadline) revert Expired();
            if (_recover(controllerDigest(esalt), sig) != x.box.controller) revert BadSignature();
            (token, poolId, box) = _noteLaunch(s, x, esalt);
        }
        locked = 0;
    }

    function _noteLaunch(Spend calldata s, NoteLaunch calldata x, bytes32 esalt) private returns (address token, bytes32 poolId, address box) {
        Payout calldata p = x.payout;
        if (p.gasTo == address(0)) revert ZeroAddress();
        vault.unshield(s.proof, s.root, s.nullifier, address(0), _escrowAt(esalt), s.amount);
        uint256 available = _open(esalt);
        if (p.tip > available) revert ShortNote(p.tip, available);
        if (p.tip > 0) {
            if (p.tipTo == address(0)) revert ZeroAddress();
            _pay(p.tipTo, p.tip);
        }
        return _launch(x.padId, x.params, x.box, p.gasTo, x.salt, available - p.tip, p.buyTo == address(0) ? p.gasTo : p.buyTo, p.gasTo);
    }

    /**
     * The unshield landed alone: open the escrow, pay the sender its tip (it sends this call just as it would the
     * launch), and put the money back as the refund note; what's left (rounding) to the box's destination.
     */
    function _refund(bytes32 nullifier, Refund calldata r, bytes32 esalt, NoteLaunch calldata x) private {
        Payout calldata p = x.payout;
        uint256 got = _open(esalt);
        if (got < r.amount + p.tip) revert BadRefund();
        if (p.tip > 0) {
            if (p.tipTo == address(0)) revert ZeroAddress();
            _pay(p.tipTo, p.tip);
        }
        vault.shieldBound{value: r.amount}(address(0), r.amount, r.commitment, r.proof);
        _pay(x.box.destination, got - r.amount - p.tip);
        emit NoteRefunded(nullifier, r.commitment, r.amount);
    }

    /**
     * Send a note launch's escrow money to `to`, signed by its one-time exit key: for when the unshield landed alone and
     * the refund can't (the vault's deposit limit is full). The note must be spent and the escrow not yet opened.
     */
    function exit(EscrowKey calldata k, address to, bytes calldata signature) external returns (uint256 amount) {
        _enter();
        bytes32 esalt = keccak256(abi.encode(k));
        address escrow = _escrowAt(esalt);
        if (to == address(0) || to == escrow || to == address(this) || to == address(vault)) revert BadExit();
        if (k.exitKey == address(0) || _recover(exitDigest(escrow, to), signature) != k.exitKey) revert BadExit();
        if (!vault.isSpent(k.nullifier)) revert BadExit();
        amount = escrow.balance;
        if (amount == 0) revert BadExit();
        payee = to;
        _open(esalt);
        payee = address(0);
        emit NoteExit(k.nullifier, to, amount);
        locked = 0;
    }

    /** The actionHash of a note launch: the pad and its params, the box, the salt and where everything goes. */
    function launchHash(NoteLaunch calldata x) public view returns (bytes32) {
        return keccak256(abi.encode(LAUNCH_TAG, block.chainid, address(this), x.padId, keccak256(x.params), x.box, x.salt, x.payout));
    }

    /** The address a note launch's unshield proof must name as `to`. */
    function escrowFor(EscrowKey calldata k) external view returns (address) {
        return _escrowAt(keccak256(abi.encode(k)));
    }

    /** What the box controller signs for a note launch: its escrow (which binds everything). */
    function controllerDigest(bytes32 escrowSalt) public view returns (bytes32) {
        return keccak256(abi.encode(SIGN_TAG, block.chainid, address(this), escrowSalt));
    }

    /** What an exit key signs: this escrow's money, on this chain and launcher, to `to`. */
    function exitDigest(address escrow, address to) public view returns (bytes32) {
        return keccak256(abi.encode(EXIT_TAG, block.chainid, address(this), escrow, to));
    }

    /** Where an escrow opening now pays (CloakNoteEscrow asks). */
    function escrowPayee() external view returns (address) {
        return payee == address(0) ? address(this) : payee;
    }

    /** keccak(sender, salt); a launchpad's salt is keccak(controller, this), the same as the fee box's. */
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

    function _enter() private {
        if (locked == 1) revert Reentrancy();
        locked = 1;
    }

    /**
     * Make the box, hand the launch to the pad (which gives its change and the first buy back here), and pass them on:
     * the launch's token to `buyTo`, any of its pairing and all HYPE to `rest`.
     */
    function _launch(uint256 padId, bytes calldata params, Box calldata b, address sender, bytes32 salt, uint256 value, address buyTo, address payable rest)
        private
        returns (address token, bytes32 poolId, address box)
    {
        if (!opened) revert NotOpen();
        if (padId >= pads.length) revert UnknownPad();
        if (b.controller == address(0) || b.destination == address(0)) revert ZeroAddress();
        address pad = pads[padId];
        if (buyTo == address(this) || buyTo == address(vault) || buyTo == pad) revert BadRecipient();
        // the box and the launchpad's salt both come from the controller as well as the sender: a note launch may name
        // any launch address as gasTo, so without the controller someone could take a creator's launchpad salt first
        bytes32 bound = _boxSalt(b.controller, boundSalt(sender, salt));
        box = _makeBox(bound);
        if (buyTo == box) revert BadRecipient();
        _initBox(box, b);
        ICloakPad.Launched memory l = ICloakPad(pad).launch{value: value}(params, box, address(this), bound);
        CloakLaunchBox(payable(box)).setPool(pad, l.feeAsset, l.wrapped, l.pull);
        token = l.token;
        poolId = l.poolId;
        _sendAll(token, buyTo);
        if (l.feeAsset != address(0)) _sendAll(l.feeAsset, rest);
        _pay(rest, address(this).balance);
        emit Launched(token, b.controller, sender, padId, poolId, box);
    }

    function _sendAll(address token, address to) private {
        uint256 a = IERC20Launch(token).balanceOf(address(this));
        if (a == 0) return;
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Launch.transfer, (to, a)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert PayFailed();
    }

    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    /** Deploy the escrow at `esalt`: it pays escrowPayee(). Returns what this launcher received. */
    function _open(bytes32 esalt) private returns (uint256 arrived) {
        if (_escrowAt(esalt).code.length != 0) revert EscrowUsed();
        uint256 before = address(this).balance;
        new CloakNoteEscrow{salt: esalt}();
        arrived = address(this).balance - before;
    }

    function _escrowAt(bytes32 esalt) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), esalt, keccak256(type(CloakNoteEscrow).creationCode))))));
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _add(address pad) private {
        if (listed[pad]) revert AlreadyListed();
        listed[pad] = true;
        pads.push(pad);
        emit PadAdded(pads.length - 1, pad, ICloakPad(pad).name());
    }

    /** The box at `s` (keccak(controller, keccak(sender, salt)), as predictBox has it): made once, never twice. */
    function _makeBox(bytes32 s) private returns (address box) {
        bytes memory code = _cloneCode();
        assembly ("memory-safe") {
            box := create2(0, add(code, 0x20), mload(code), s)
        }
        if (box == address(0)) revert ZeroAddress();
    }

    function _initBox(address box, Box calldata b) private {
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
