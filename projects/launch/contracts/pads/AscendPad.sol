// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PadBase, IERC20Pad, IWrappedPad} from "./PadBase.sol";

interface IAscendEscrowFactory {
    struct LaunchParams {
        string name;
        string symbol;
        address quote;
        uint256 devBuyQuote;
        uint256 minDevOut;
        bytes32 salt;
        address creator;
        uint24 fee;
        uint24 builderFee;
    }
}

interface IAscendEscrow {
    function recipient() external view returns (address);
    function claim(address to) external;
}

interface IAscendLaunchpad {
    function collect(bytes32 poolId) external returns (uint256);
}

/**
 * Ascend: launch through Ascend's EscrowFactory (selector 0x01c2cec9, read from real launches and confirmed by Ascend),
 * whose CreatorEscrow pays the creator fees to its `recipient`: the box. The first buy goes to the payer.
 * Params: abi.encode(LaunchParams, uint256 w3, uint256 w4, address ruleSet, int24 startTick, bytes suffix), the
 * suffix being Ascend's metadata bytes. Pairings: WHYPE (the first buy is wrapped from msg.value) or USDC (no first
 * buy: the launch is paid in HYPE). No builder fee (that needs Ascend's approval).
 * Fees: the launchpad's collect, then the escrow's claim to the box, in the pairing (WHYPE is unwrapped by the box).
 */
contract AscendPad is PadBase {
    bytes4 private constant LAUNCH_SEL = 0x01c2cec9;

    address public immutable factory;
    address public immutable launchpad;
    address public immutable whype;
    address public immutable usdc;

    error EscrowNotBox();

    constructor(address launcher_, address factory_, address launchpad_, address whype_, address usdc_) PadBase(launcher_) {
        factory = factory_;
        launchpad = launchpad_;
        whype = whype_;
        usdc = usdc_;
    }

    function name() external pure returns (string memory) {
        return "Ascend";
    }

    function launch(bytes calldata params, address box, address payer, bytes32 salt) external payable onlyLaunch returns (Launched memory l) {
        (IAscendEscrowFactory.LaunchParams memory p, uint256 w3, uint256 w4, address ruleSet, int24 startTick, bytes memory suffix) =
            abi.decode(params, (IAscendEscrowFactory.LaunchParams, uint256, uint256, address, int24, bytes));
        if (p.quote != whype && p.quote != usdc) revert BadParams("pairing");
        if (p.builderFee != 0) revert BadParams("builder fee");
        if (p.creator != address(0)) revert BadParams("creator");
        if (p.quote == whype) {
            if (p.devBuyQuote > msg.value) revert BadParams("short value");
            if (p.devBuyQuote > 0) {
                IWrappedPad(whype).deposit{value: p.devBuyQuote}();
                IERC20Pad(whype).approve(factory, p.devBuyQuote);
            }
        } else if (p.devBuyQuote != 0) {
            revert BadParams("a USDC pairing has no first buy");
        }
        p.salt = salt;
        (bool ok, bytes memory ret) =
            factory.call(abi.encodePacked(LAUNCH_SEL, abi.encode(p, box, payer, w3, w4, ruleSet, startTick), suffix));
        _bubble(ok, ret);
        (address token, bytes32 poolId, address escrow) = abi.decode(ret, (address, bytes32, address));
        if (IAscendEscrow(escrow).recipient() != box) revert EscrowNotBox();
        if (p.quote == whype) {
            IERC20Pad(whype).approve(factory, 0);
            uint256 w = IERC20Pad(whype).balanceOf(address(this));
            if (w > 0) IWrappedPad(whype).withdraw(w);
        }
        _returnAll(token, payer);
        l = Launched({token: token, poolId: poolId, feeAsset: p.quote, wrapped: p.quote == whype ? whype : address(0), pull: abi.encode(launchpad, poolId, escrow)});
    }

    /** Run by the box (delegatecall): the launchpad's fees to the escrow, the escrow's share to the box. */
    function pull(bytes calldata data) external {
        (address lp, bytes32 poolId, address escrow) = abi.decode(data, (address, bytes32, address));
        uint256 g = gasleft();
        try IAscendLaunchpad(lp).collect(poolId) {} catch { _enoughGas(g); }
        g = gasleft();
        try IAscendEscrow(escrow).claim(address(this)) {} catch { _enoughGas(g); }
    }
}
