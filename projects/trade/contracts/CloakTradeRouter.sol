// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * Exact-input swaps through Elysium's Uniswap v4 PoolManager, on any pool whatever its hook (Montra's, Ascend's, and
 * any other launchpad's v4 pools), one or more hops, for a private trading seat or anyone else.
 *
 * - What a trade brings goes to the order's `to` (zero: the caller), and any native change back to the caller. The
 *   order is the seat's signed call, so whoever sends it can't point it elsewhere.
 * - Native HYPE in or out, wrapped or unwrapped through `wrapper` (a WETH-style token) when a pool trades the wrapped
 *   form (Ascend's WHYPE pools); tokens in are pulled from the caller (approve first).
 * - An optional tip in native HYPE to `tipTo` pays back whoever sent the transaction (our keeper): out of the native
 *   output on a sale, otherwise out of msg.value.
 * - No owner, no upgrade, no storage. It holds nothing between calls; any native left over goes back to the caller.
 */

struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey calldata key, SwapParams calldata params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IWrapper {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

contract CloakTradeRouter {
    struct Hop {
        PoolKey key;
        bool zeroForOne;
    }

    struct Order {
        Hop[] route;
        uint256 amountIn;
        uint256 minOut;
        uint256 deadline;
        bool nativeIn; // the caller pays native HYPE (msg.value); the first pool takes native or `wrapper`
        bool nativeOut; // the caller gets native HYPE; the last pool gives native or `wrapper`
        address wrapper;
        address tipTo;
        uint256 tip;
        address to; // who gets the output (zero: the caller)
    }

    IPoolManager public immutable poolManager;

    uint160 private constant MIN_SQRT_PRICE = 4295128739;
    uint160 private constant MAX_SQRT_PRICE = 1461446703485210103287273452146138279045943;

    address private transient _caller;

    /** amountIn is what the first pool took (less than the order's when it stopped at its price limit; the rest was refunded). */
    event Swapped(address indexed caller, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 tip, address to);

    error Expired();
    error EmptyRoute();
    error BrokenRoute(uint256 hop);
    error NotWrapped();
    error BadValue(uint256 sent, uint256 needed);
    error TooLittle(uint256 out, uint256 minOut);
    error OnlyPoolManager();
    error Busy();
    error PayFailed();
    error Refused();
    error NoTipTo();
    error BadAmount(uint256 hop);
    error BadRecipient();

    constructor(IPoolManager pm) {
        poolManager = pm;
    }

    /// @notice Native HYPE comes in only from the PoolManager (a native take) or the wrapper (an unwrap).
    receive() external payable {
        if (_caller == address(0)) revert Refused();
    }

    function swap(Order calldata o) external payable returns (uint256 out) {
        if (block.timestamp > o.deadline) revert Expired();
        if (o.route.length == 0) revert EmptyRoute();
        if (_caller != address(0)) revert Busy();
        _caller = msg.sender;
        (address cin,) = _ends(o.route[0]);
        (, address cout) = _ends(o.route[o.route.length - 1]);
        for (uint256 i = 1; i < o.route.length; i++) {
            (address next,) = _ends(o.route[i]);
            (, address prev) = _ends(o.route[i - 1]);
            if (next != prev) revert BrokenRoute(i);
        }
        if (o.nativeIn && cin != address(0) && cin != o.wrapper) revert NotWrapped();
        if (o.nativeOut && cout != address(0) && cout != o.wrapper) revert NotWrapped();
        // a native end is paid and paid out natively, never by accident
        if (cin == address(0) && !o.nativeIn) revert NotWrapped();
        if (cout == address(0) && !o.nativeOut) revert NotWrapped();
        // a tip goes somewhere: never burned at address zero
        if (o.tip > 0 && o.tipTo == address(0)) revert NoTipTo();
        address to = o.to == address(0) ? msg.sender : o.to;
        if (to == address(this) || to == address(poolManager)) revert BadRecipient();
        // what msg.value must be: the input when it's native, plus the tip unless a native output pays it
        uint256 needed = (o.nativeIn ? o.amountIn : 0) + (o.nativeOut ? 0 : o.tip);
        if (msg.value != needed) revert BadValue(msg.value, needed);

        uint256 paid;
        (out, paid) = abi.decode(poolManager.unlock(abi.encode(o)), (uint256, uint256));

        uint256 tip = o.tip;
        if (o.nativeOut) {
            if (out < tip) revert TooLittle(out, tip);
            out -= tip;
        }
        if (out < o.minOut) revert TooLittle(out, o.minOut);
        if (tip > 0) _payNative(o.tipTo, tip);
        if (o.nativeOut) _payNative(to, out);
        else IERC20Pay.pay(cout, to, out);
        uint256 left = address(this).balance;
        if (left > 0) _payNative(msg.sender, left);
        _caller = address(0);
        emit Swapped(msg.sender, o.nativeIn ? address(0) : cin, o.nativeOut ? address(0) : cout, paid, out, tip, to);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager) || _caller == address(0)) revert OnlyPoolManager();
        Order memory o = abi.decode(data, (Order));
        uint256 amount = o.amountIn;
        if (amount == 0 || amount > uint256(type(int256).max)) revert BadAmount(0);
        uint256 paid;
        for (uint256 i = 0; i < o.route.length; i++) {
            Hop memory h = o.route[i];
            int256 d = poolManager.swap(
                h.key,
                SwapParams(h.zeroForOne, -int256(amount), h.zeroForOne ? MIN_SQRT_PRICE + 1 : MAX_SQRT_PRICE - 1),
                ""
            );
            int128 a0 = int128(d >> 128);
            int128 a1 = int128(d);
            int128 spent = h.zeroForOne ? a0 : a1;
            int128 got = h.zeroForOne ? a1 : a0;
            // exact input: the pool takes (negative) and gives (positive); anything else is a hostile or broken hook
            if (spent > 0 || got <= 0) revert BadAmount(i);
            if (i == 0) paid = uint256(int256(-spent));
            else if (uint256(int256(-spent)) != amount) revert BrokenRoute(i); // a hop took less than the last gave
            amount = uint256(int256(got));
        }
        (address cin,) = _ends(o.route[0]);
        (, address cout) = _ends(o.route[o.route.length - 1]);
        // pay the first pool
        if (cin == address(0)) {
            poolManager.settle{value: paid}();
        } else {
            poolManager.sync(cin);
            if (o.nativeIn) {
                IWrapper(cin).deposit{value: paid}();
                IERC20Pay.pay(cin, address(poolManager), paid);
            } else {
                IERC20Pay.pull(cin, _caller, address(poolManager), paid);
            }
            poolManager.settle();
        }
        // take from the last, to this contract (handed on in swap())
        poolManager.take(cout, address(this), amount);
        if (o.nativeOut && cout != address(0)) IWrapper(cout).withdraw(amount);
        // unspent native input stays here and goes back to the caller in swap()
        return abi.encode(amount, paid);
    }

    function _ends(Hop memory h) private pure returns (address cin, address cout) {
        (cin, cout) = h.zeroForOne ? (h.key.currency0, h.key.currency1) : (h.key.currency1, h.key.currency0);
    }

    function _payNative(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PayFailed();
    }
}

library IERC20Pay {
    error TransferFailed();

    function pay(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function pull(address token, address from, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20.transferFrom, (from, to, amount)));
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
