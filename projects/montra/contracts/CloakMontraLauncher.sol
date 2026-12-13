// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CloakFeeBox} from "./CloakFeeBox.sol";
import {CloakLaunchEscrow, IEscrowPayee} from "./CloakLaunchEscrow.sol";

interface IMontraFactory {
    struct Socials { string telegram; string twitter; string discord; string website; string extra; }
    struct Profile { string logo; string description; Socials socials; }
    struct Permit { uint256 deadline; uint8 v; bytes32 r; bytes32 s; }
    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        Profile profile;
        uint256 configId;
        uint256 supply;
        bytes32 salt;
        address[] feeRecipients;
        uint16[] feeShares;
        uint256 firstBuyAmount;
        uint256 firstBuyMinOut;
        Permit permit;
    }
    /** Montra's terms book choice (ILaunchTerms.Choice): launching by a row's id stopped on 12 Dec 2026. */
    struct Choice {
        address quote;
        uint8 epoch;
        uint8 shape;
        uint8 tier;
        uint8 window;
        int24 openTick;
        uint24 slackTicks;
        bytes32 ext;
    }
    function launchWith(LaunchParams calldata p, Choice calldata c) external payable returns (address token, bytes32 poolId);
    function launchFee() external view returns (uint256);
}

interface IMontraRegistry {
    function get(bytes32 key) external view returns (address);
}

interface IMontraToken {
    function hook() external view returns (address);
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

interface IMontraHookView {
    function recipientOf(bytes32 poolId) external view returns (address);
}

interface IMontraSplitterView {
    function recipients() external view returns (address[] memory);
}

/** Gloam's vault (post-quantum): unshield and shieldBound are proof-gated in the vault. */
interface ILauncherVault {
    function unshield(bytes calldata proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount) external;
    function shieldBound(address asset, uint256 amount, bytes32 commitment, bytes calldata proof) external payable;
    function isSpent(bytes32 nullifier) external view returns (bool);
}

/**
 * Cloak's launcher for private Montra launches, paid straight from one private note: no seat, one action.
 *
 * The note's unshield proof names a one-time escrow as `to`, an address CREATE2 derives from the note (nullifier,
 * amount), every field of the launch (Montra's params and terms, the fee box's controller and destination, where the
 * first buy goes), a refund note, a one-time exit key and a deadline (the pattern of Gloam's GloamMontraLauncher). So:
 *  - only the note's owner can start one (the proof needs its secret);
 *  - a caller who copies the call and changes anything gets a different escrow, and the vault rejects the proof;
 *  - no two notes share an escrow.
 *
 * The launch: the vault pays the escrow, the escrow pays this contract, Montra's launchWith runs with this contract as
 * the creator (the same for every Cloak launch, so it names no one), and the creator's share of the fees goes to a new
 * permanent CloakFeeBox that can only forward to the creator's receive address. The first buy's tokens go to `to`; the
 * HYPE the note held beyond the launch goes to the fee box's destination (a receive address), so it comes back into the
 * private balance.
 *
 * If someone sends the unshield alone (the proof is public once broadcast), the money waits at the escrow, which only
 * this contract opens: the same call then sees the note spent and puts the money back into the vault as the owner's
 * refund note, made beforehand. If that can't land (the vault's deposit limit is full), exit() sends the escrow's money
 * to an address the one-time exit key signs for.
 *
 * launchDirect() is the same launch paid by its caller: a launch's own address, funded by an ordinary cash out from
 * the vault, sends it and pays its own gas, so no relay has to know this contract. The first buy and the change go back
 * to the caller. launch() is for a relay that runs the whole thing from the proof in one call (our own keeper, later).
 *
 * Guards: a launch runs only while Montra's registry still names the factory this launcher was deployed with; no
 * permit; configId 0; the route may not name this contract or zero; a note pays in HYPE, so a launch paired with a
 * token has no first buy. No owner, no admin, no upgrade. Holds nothing between calls.
 */
contract CloakMontraLauncher is IEscrowPayee {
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

    /** The launch's fee box: who controls it and where it pays. */
    struct Box {
        address controller;
        address payable destination;
    }

    /** What an escrow address is derived from. */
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

    address internal constant NATIVE = address(0);
    bytes32 private constant FACTORY_KEY = bytes32("factory");
    bytes32 private constant LAUNCH_TAG = keccak256("cloak.montra.launch.v1");
    bytes32 private constant EXIT_TAG = keccak256("cloak.montra.exit.v1");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint256 private constant IDLE = 0;
    uint256 private constant RUNNING = 1;
    uint256 private constant OPENING = 2;

    ILauncherVault public immutable vault;
    IMontraRegistry public immutable registry;
    IMontraFactory public immutable factory;
    address public immutable boxImplementation;

    uint256 private state;
    /** While an exit opens its escrow, where the escrow pays; this contract otherwise. */
    address private payee;

    event Launched(address indexed token, bytes32 indexed poolId, address indexed controller, address box, address splitter);
    event LaunchRefund(bytes32 indexed nullifier, bytes32 indexed commitment, uint256 amount);
    event LaunchExit(bytes32 indexed nullifier, address indexed to, uint256 amount);

    error ZeroAddress();
    error BoxNotInRoute();
    error BoxNotRecipient();
    error MontraMoved();
    error PermitNotAllowed();
    error BadFeeRoute();
    error BadRecipient();
    error QuotePaysFirstBuy();
    error NativeRefused();
    error Reentrancy();
    error Expired();
    error BadRefund();
    error BadExit();
    error EscrowUsed();
    error ShortInput(uint256 needed, uint256 available);
    error PayFailed();

    constructor(ILauncherVault vault_, IMontraRegistry registry_) {
        if (address(vault_) == address(0) || address(registry_) == address(0)) revert ZeroAddress();
        address f = registry_.get(FACTORY_KEY);
        if (f == address(0) || f.code.length == 0 || address(vault_).code.length == 0) revert ZeroAddress();
        vault = vault_;
        registry = registry_;
        factory = IMontraFactory(f);
        boxImplementation = address(new CloakFeeBox());
    }

    modifier nonReentrant() {
        if (state != IDLE) revert Reentrancy();
        state = RUNNING;
        _;
        state = IDLE;
    }

    /** HYPE comes in only from an escrow as it opens, or from Montra during a launch. */
    receive() external payable {
        if (state == IDLE) revert NativeRefused();
    }

    // ── views ──────────────────────────────────────────────────────────────────────────────────────────────────────

    /** The actionHash of a launch: every field Montra gets, the fee box, and where the first buy goes. */
    function launchHash(IMontraFactory.LaunchParams calldata p, IMontraFactory.Choice calldata c, Box calldata b, address to)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(LAUNCH_TAG, p, c, b, to));
    }

    /** The address a launch's unshield proof must name as `to`. */
    function escrowFor(EscrowKey calldata k) external view returns (address) {
        return _escrowAt(keccak256(abi.encode(k)));
    }

    /** The fee box a launch gets: put it in `p.feeRecipients` before proving. */
    function predictBox(address controller, bytes32 salt) public view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), _boxSalt(controller, salt), keccak256(_cloneCode())));
        return address(uint160(uint256(h)));
    }

    /** What an exit key signs: this escrow's money, on this chain and launcher, to `to`. */
    function exitDigest(address escrow, address to) public view returns (bytes32) {
        return keccak256(abi.encode(EXIT_TAG, block.chainid, address(this), escrow, to));
    }

    /** Where an escrow opening now pays (CloakLaunchEscrow asks). */
    function escrowPayee() external view returns (address) {
        return payee == address(0) ? address(this) : payee;
    }

    // ── actions ────────────────────────────────────────────────────────────────────────────────────────────────────

    /**
     * Launch `p` on Montra (terms `c`) with one private HYPE note, a fresh fee box `b` taking the creator's fees, the
     * first buy to `to`. When the note was already taken out to this launch's escrow by someone else, puts it back
     * into the vault as the refund note `r` instead. `suffix` is appended to the factory call (our builder code).
     * @return token The new token (address(0) on a refund).
     */
    function launch(
        Spend calldata s,
        IMontraFactory.LaunchParams calldata p,
        IMontraFactory.Choice calldata c,
        Box calldata b,
        address to,
        Refund calldata r,
        address exitKey,
        uint256 deadline,
        bytes calldata suffix
    ) external nonReentrant returns (address token, bytes32 poolId, address box) {
        if (r.amount == 0 || r.amount > s.amount) revert BadRefund();
        bytes32 salt = keccak256(abi.encode(EscrowKey(s.nullifier, s.amount, launchHash(p, c, b, to), r.commitment, r.amount, exitKey, deadline)));
        if (vault.isSpent(s.nullifier)) {
            _refund(s.nullifier, r, salt, b.destination);
            return (address(0), bytes32(0), address(0));
        }
        if (block.timestamp > deadline) revert Expired();
        _check(p, c, b, to);
        vault.unshield(s.proof, s.root, s.nullifier, NATIVE, _escrowAt(salt), s.amount);
        uint256 available = _open(salt);
        (token, poolId, box) = _launch(p, c, b, available, suffix);
        uint256 bought = IMontraToken(token).balanceOf(address(this));
        if (bought > 0 && !IMontraToken(token).transfer(to, bought)) revert PayFailed();
        _pay(b.destination, address(this).balance);
    }

    /**
     * Launch `p` on Montra (terms `c`) paid by the caller: the same launch, fee box and checks as `launch`, for a sender
     * that holds the HYPE itself (a launch's own address, funded by a cash out from the vault). The first buy's tokens
     * and any HYPE left over go back to the caller.
     */
    function launchDirect(IMontraFactory.LaunchParams calldata p, IMontraFactory.Choice calldata c, Box calldata b, bytes calldata suffix)
        external
        payable
        nonReentrant
        returns (address token, bytes32 poolId, address box)
    {
        _check(p, c, b, msg.sender);
        (token, poolId, box) = _launch(p, c, b, address(this).balance, suffix);
        uint256 bought = IMontraToken(token).balanceOf(address(this));
        if (bought > 0 && !IMontraToken(token).transfer(msg.sender, bought)) revert PayFailed();
        _pay(msg.sender, address(this).balance);
    }

    /**
     * Send a launch's escrow money to `to`, signed by its one-time exit key: for when the unshield landed alone and the
     * refund can't (the vault's deposit limit is full). The note must be spent and the escrow not yet opened.
     */
    function exit(EscrowKey calldata k, address to, bytes calldata signature) external nonReentrant returns (uint256 amount) {
        bytes32 salt = keccak256(abi.encode(k));
        address escrow = _escrowAt(salt);
        if (to == address(0) || to == escrow || to == address(this) || to == address(vault)) revert BadExit();
        if (_recover(exitDigest(escrow, to), signature) != k.exitKey || k.exitKey == address(0)) revert BadExit();
        if (!vault.isSpent(k.nullifier)) revert BadExit();
        amount = escrow.balance;
        if (amount == 0) revert BadExit();
        payee = to;
        _open(salt);
        payee = address(0);
        emit LaunchExit(k.nullifier, to, amount);
    }

    // ── inside ─────────────────────────────────────────────────────────────────────────────────────────────────────

    function _check(IMontraFactory.LaunchParams calldata p, IMontraFactory.Choice calldata c, Box calldata b, address to) private view {
        if (registry.get(FACTORY_KEY) != address(factory)) revert MontraMoved();
        if (p.configId != 0) revert BadFeeRoute();
        if (p.permit.deadline != 0 || p.permit.v != 0 || p.permit.r != 0 || p.permit.s != 0) revert PermitNotAllowed();
        if (c.quote != NATIVE && p.firstBuyAmount != 0) revert QuotePaysFirstBuy();
        if (b.controller == address(0) || b.destination == address(0)) revert ZeroAddress();
        if (to == address(0) || to == address(this) || to == address(vault) || to == address(factory)) revert BadRecipient();
    }

    function _launch(IMontraFactory.LaunchParams calldata p, IMontraFactory.Choice calldata c, Box calldata b, uint256 available, bytes calldata suffix)
        private
        returns (address token, bytes32 poolId, address box)
    {
        box = _makeBox(p, b);
        uint256 value = factory.launchFee() + (c.quote == NATIVE ? p.firstBuyAmount : 0);
        if (value > available) revert ShortInput(value, available);
        (bool ok, bytes memory ret) = address(factory).call{value: value}(abi.encodePacked(abi.encodeCall(IMontraFactory.launchWith, (p, c)), suffix));
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        (token, poolId) = abi.decode(ret, (address, bytes32));
        address hook = IMontraToken(token).hook();
        address recipient = IMontraHookView(hook).recipientOf(poolId);
        address splitter;
        if (recipient != box) {
            address[] memory rs = IMontraSplitterView(recipient).recipients();
            bool found;
            for (uint256 i; i < rs.length; i++) if (rs[i] == box) found = true;
            if (!found) revert BoxNotRecipient();
            splitter = recipient;
        }
        CloakFeeBox(payable(box)).setPool(hook, poolId, splitter);
        emit Launched(token, poolId, b.controller, box, splitter);
    }

    function _makeBox(IMontraFactory.LaunchParams calldata p, Box calldata b) private returns (address box) {
        bytes memory code = _cloneCode();
        bytes32 salt = _boxSalt(b.controller, p.salt);
        assembly {
            box := create2(0, add(code, 0x20), mload(code), salt)
        }
        if (box == address(0)) revert ZeroAddress();
        CloakFeeBox(payable(box)).initialize(b.controller, b.destination);
        uint256 slots;
        for (uint256 i; i < p.feeRecipients.length; i++) {
            address a = p.feeRecipients[i];
            if (a == address(0) || a == address(this)) revert BadFeeRoute();
            if (a == box) slots++;
        }
        if (slots != 1) revert BoxNotInRoute();
    }

    /** The unshield landed alone: open the escrow and put its money back as the refund note; the rest to `rest`. */
    function _refund(bytes32 nullifier, Refund calldata r, bytes32 salt, address rest) private {
        uint256 available = _open(salt);
        if (available < r.amount) revert BadRefund();
        vault.shieldBound{value: r.amount}(NATIVE, r.amount, r.commitment, r.proof);
        _pay(rest, available - r.amount);
        emit LaunchRefund(nullifier, r.commitment, r.amount);
    }

    /** Deploy the escrow at `salt`: it pays escrowPayee(). Returns what this contract received. */
    function _open(bytes32 salt) private returns (uint256 arrived) {
        if (_escrowAt(salt).code.length != 0) revert EscrowUsed();
        uint256 before = address(this).balance;
        uint256 prev = state;
        state = OPENING;
        new CloakLaunchEscrow{salt: salt}();
        state = prev;
        arrived = address(this).balance - before;
    }

    function _escrowAt(bytes32 salt) private view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(type(CloakLaunchEscrow).creationCode)));
        return address(uint160(uint256(h)));
    }

    function _pay(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert PayFailed();
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > HALF_N) return address(0);
        return ecrecover(digest, v, r, s);
    }

    function _boxSalt(address controller, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(controller, salt));
    }

    // EIP-1167 minimal proxy pointing at the box implementation
    function _cloneCode() private view returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", boxImplementation, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
