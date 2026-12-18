// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PadBase} from "./PadBase.sol";

interface IKalosFactory {
    struct Share {
        uint256 chainId;
        uint256 amount;
        address pair;
        uint256 openMarketCap;
    }
    struct LaunchTerms {
        uint8 tier;
        uint24 initialFee;
        uint24 antiSnipeFee;
        uint16 antiSnipeSeconds;
        address[] recipients;
        uint16[] shares;
    }
    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        bytes32 salt;
        Share[] shares;
        uint256 creatorBuyIn;
        uint256 creatorMinOut;
        LaunchTerms terms;
        uint8 coinVariant;
        address[] excluded;
        bool contractRecipients;
    }
    struct CoBuy {
        address payer;
        address recipient;
        uint256 amountIn;
        uint256 minOut;
        uint256 deadline;
        uint256 nonce;
        bytes signature;
    }
    function launch(LaunchParams calldata p, CoBuy[] calldata coBuys) external payable returns (address coin, bytes32 poolId);
    function hook() external view returns (address);
}

interface IKalosHook {
    function claim(bytes32[] calldata ids, uint256[] calldata slots, address to) external returns (uint256[] memory amounts);
}

/**
 * Kalos: launch() on Kalos's factory, on this chain only (no cross-chain opening), with this pad as the creator and
 * the box among the fee recipients (contract recipients allowed). Params: abi.encode(LaunchParams). A HYPE pairing
 * may have a first buy (msg.value); a token pairing has none. No co-buys.
 * Fees: the hook's claim for the box's slot, which only the recipient (the box) may send.
 */
contract KalosPad is PadBase {
    IKalosFactory public immutable factory;

    constructor(address launcher_, IKalosFactory factory_) PadBase(launcher_) {
        factory = factory_;
    }

    function name() external pure returns (string memory) {
        return "Kalos";
    }

    function launch(bytes calldata params, address box, address payer, bytes32 salt) external payable onlyLaunch returns (Launched memory l) {
        IKalosFactory.LaunchParams memory p = abi.decode(params, (IKalosFactory.LaunchParams));
        if (p.shares.length != 1 || p.shares[0].chainId != block.chainid) revert BadParams("this chain only");
        address pair = p.shares[0].pair;
        if (pair == address(0)) {
            if (p.creatorBuyIn > msg.value) revert BadParams("short value");
        } else if (p.creatorBuyIn != 0) {
            revert BadParams("a token pairing has no first buy");
        }
        uint256 slot = type(uint256).max;
        for (uint256 i; i < p.terms.recipients.length; i++) {
            address a = p.terms.recipients[i];
            if (a == address(0) || a == address(this) || a == launcher) revert BadParams("fee recipients");
            if (a == box) {
                if (slot != type(uint256).max) revert BadParams("box twice");
                slot = i;
            }
        }
        if (slot == type(uint256).max) revert BadParams("box not a fee recipient");
        p.salt = salt;
        p.contractRecipients = true;
        (address coin, bytes32 poolId) = factory.launch{value: pair == address(0) ? p.creatorBuyIn : 0}(p, new IKalosFactory.CoBuy[](0));
        _returnAll(coin, payer);
        l = Launched({token: coin, poolId: poolId, feeAsset: pair, wrapped: address(0), pull: abi.encode(factory.hook(), poolId, slot)});
    }

    /** Run by the box (delegatecall): the box claims its own slot. */
    function pull(bytes calldata data) external {
        (address hook, bytes32 poolId, uint256 slot) = abi.decode(data, (address, bytes32, uint256));
        bytes32[] memory ids = new bytes32[](1);
        uint256[] memory slots = new uint256[](1);
        ids[0] = poolId;
        slots[0] = slot;
        uint256 g = gasleft();
        try IKalosHook(hook).claim(ids, slots, address(this)) {} catch { _enoughGas(g); }
    }
}
