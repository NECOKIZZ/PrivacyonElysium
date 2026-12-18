// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

// DRAFT for the fork proof (docs/SPEC-PRIVATE-LAUNCHPADS.md, phase 1): not reviewed, not for deployment.
// One exact-input swap through Elysium's Uniswap v4 PoolManager, on any pool whatever its hook. Native HYPE in or out
// is wrapped or unwrapped through `wrapped` (a WETH-style token) when the pool trades it rather than native.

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

interface IWrapped {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

contract DraftTradeRouter {
    IPoolManager public immutable pm;
    uint160 private constant MIN_SQRT = 4295128739 + 1;
    uint160 private constant MAX_SQRT = 1461446703485210103287273452146138279045943 - 1;

    error OnlyPoolManager();
    error TooLittle(uint256 out, uint256 minOut);
    error PayFailed();

    struct Job {
        address payer;
        PoolKey key;
        bool zeroForOne;
        uint256 amountIn;
        uint256 minOut;
        address to;
        address wrapped; // non-zero: native in is wrapped to it / it out is unwrapped to native
    }

    constructor(IPoolManager pm_) {
        pm = pm_;
    }

    receive() external payable {}

    /// @notice Swap exactly `amountIn` of the input side of `key`. Native input comes as msg.value; tokens are pulled
    /// from the caller (approve first).
    function swapExactIn(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint256 minOut, address to, address wrapped)
        external
        payable
        returns (uint256 out)
    {
        out = abi.decode(pm.unlock(abi.encode(Job(msg.sender, key, zeroForOne, amountIn, minOut, to, wrapped))), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(pm)) revert OnlyPoolManager();
        Job memory j = abi.decode(data, (Job));
        int256 d = pm.swap(
            j.key, SwapParams(j.zeroForOne, -int256(j.amountIn), j.zeroForOne ? MIN_SQRT : MAX_SQRT), ""
        );
        int128 a0 = int128(d >> 128);
        int128 a1 = int128(d);
        (address cin, address cout) = j.zeroForOne ? (j.key.currency0, j.key.currency1) : (j.key.currency1, j.key.currency0);
        uint256 owe = uint256(int256(-(j.zeroForOne ? a0 : a1)));
        uint256 out = uint256(int256(j.zeroForOne ? a1 : a0));
        if (out < j.minOut) revert TooLittle(out, j.minOut);
        // pay what the swap took
        if (cin == address(0)) {
            pm.settle{value: owe}();
        } else {
            pm.sync(cin);
            if (cin == j.wrapped && j.wrapped != address(0)) {
                IWrapped(cin).deposit{value: owe}();
                if (!IERC20(cin).transfer(address(pm), owe)) revert PayFailed();
            } else if (!IERC20(cin).transferFrom(j.payer, address(pm), owe)) {
                revert PayFailed();
            }
            pm.settle();
        }
        // hand over what it gave
        if (cout == j.wrapped && j.wrapped != address(0)) {
            pm.take(cout, address(this), out);
            IWrapped(cout).withdraw(out);
            (bool ok,) = j.to.call{value: out}("");
            if (!ok) revert PayFailed();
        } else {
            pm.take(cout, j.to, out);
        }
        // native the swap didn't use goes back to the payer
        uint256 left = address(this).balance;
        if (left > 0) {
            (bool ok,) = j.payer.call{value: left}("");
            if (!ok) revert PayFailed();
        }
        return abi.encode(out);
    }
}

/// @notice DRAFT stand-in for "a contract as the creator escrow's recipient": its owner can make it call anything.
contract DraftForwarder {
    address public immutable owner;

    constructor() {
        owner = msg.sender;
    }

    receive() external payable {}

    function run(address target, uint256 value, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == owner, "owner");
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }
}
