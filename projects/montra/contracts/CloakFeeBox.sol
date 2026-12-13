// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IMontraHook {
    function claim(bytes32 poolId, address to) external;
}

interface IMontraSplitter {
    function distribute() external;
    function owed(address who) external view returns (uint256);
    function collect(address to, uint256 amount) external;
}

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

/**
 * A private Montra launch's creator-fee recipient. One per launch, made by CloakMontraLauncher as a minimal clone.
 *
 * - Permanent: no owner, no expiry. Fees can only ever leave for `destination` (a receive address of the creator's
 *   private account) or, on a claim the controller signed, a gas refund to whoever sent it.
 * - Anyone may call `claim()`: it pulls the creator fees from Montra (the hook, or the launch's fee splitter) and
 *   forwards every bit of HYPE to `destination`.
 * - `controller` is a key derived from the creator's connected wallet (never used to send a transaction). It can only
 *   sign two things, both sent by any relay: a claim that refunds the relay's gas, and a repoint of `destination`.
 */
contract CloakFeeBox {
    // set once by the launcher
    address public launcher;
    address public controller;
    address payable public destination;
    address public hook;
    bytes32 public poolId;
    address public splitter; // zero when the box is the hook's recipient itself
    uint256 public nonce;
    uint256 private locked;

    bytes32 private constant DOMAIN_TYPE = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant CLAIM_TYPE = keccak256("Claim(uint256 refund,address refundTo,uint256 nonce,uint256 deadline)");
    bytes32 private constant REPOINT_TYPE = keccak256("Repoint(address destination,uint256 nonce,uint256 deadline)");
    uint256 private constant HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    event Claimed(uint256 amount, uint256 refund, address refundTo);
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

    modifier nonReentrant() {
        if (locked == 1) revert Reentered();
        locked = 1;
        _;
        locked = 0;
    }

    /** Called by the launcher right after it clones the box, in the same transaction. */
    function initialize(address controller_, address payable destination_) external {
        if (launcher != address(0)) revert AlreadySet();
        if (controller_ == address(0) || destination_ == address(0)) revert ZeroAddress();
        launcher = msg.sender;
        controller = controller_;
        destination = destination_;
    }

    /** Called by the launcher once Montra has made the pool. */
    function setPool(address hook_, bytes32 poolId_, address splitter_) external {
        if (msg.sender != launcher) revert NotLauncher();
        if (hook != address(0)) revert AlreadySet();
        if (hook_ == address(0)) revert ZeroAddress();
        hook = hook_;
        poolId = poolId_;
        splitter = splitter_;
    }

    receive() external payable {}

    /** Pull the creator fees and forward all HYPE here to the destination. Anyone may call; no refund. */
    function claim() external nonReentrant returns (uint256 sent) {
        _pull();
        sent = address(this).balance;
        _pay(destination, sent);
        emit Claimed(sent, 0, address(0));
    }

    /**
     * As claim(), paying `refund` of the claimed HYPE to `refundTo` for the gas, signed by the controller. A zero
     * `refundTo` pays whoever sent the transaction (the relay), so the creator needn't know the relay's address.
     */
    function claimWithRefund(uint256 refund, address payable refundTo, uint256 deadline, bytes calldata sig) external nonReentrant returns (uint256 sent) {
        if (block.timestamp > deadline) revert Expired();
        _verify(keccak256(abi.encode(CLAIM_TYPE, refund, refundTo, nonce, deadline)), sig);
        nonce++;
        _pull();
        uint256 bal = address(this).balance;
        if (refund > bal) revert RefundTooHigh(refund, bal);
        sent = bal - refund;
        if (refund > 0) _pay(refundTo == address(0) ? tx.origin : refundTo, refund);
        _pay(destination, sent);
        emit Claimed(sent, refund, refundTo);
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

    /** Forward any token sent here (fees of a pool paired with a token rather than HYPE) to the destination. */
    function sweep(address token) external nonReentrant returns (uint256 amount) {
        amount = IERC20Min(token).balanceOf(address(this));
        if (amount > 0) {
            (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Min.transfer, (destination, amount)));
            if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert PayFailed();
        }
        emit Swept(token, amount);
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPE, keccak256("CloakFeeBox"), keccak256("1"), block.chainid, address(this)));
    }

    // what Montra owes is pulled best-effort: a claim with nothing owed still forwards what's here
    function _pull() private {
        if (hook == address(0)) return;
        if (splitter == address(0)) {
            try IMontraHook(hook).claim(poolId, address(this)) {} catch {}
        } else {
            try IMontraSplitter(splitter).distribute() {} catch {}
            uint256 due;
            try IMontraSplitter(splitter).owed(address(this)) returns (uint256 o) { due = o; } catch {}
            if (due > 0) {
                try IMontraSplitter(splitter).collect(address(this), due) {} catch {}
            }
        }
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
