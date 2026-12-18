// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PadBase} from "./PadBase.sol";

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
    /** Montra's terms book choice (ILaunchTerms.Choice). */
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
}

interface IMontraHook {
    function recipientOf(bytes32 poolId) external view returns (address);
    function claim(bytes32 poolId, address to) external;
}

interface IMontraSplitter {
    function recipients() external view returns (address[] memory);
    function distribute() external;
    function owed(address who) external view returns (uint256);
    function collect(address to, uint256 amount) external;
}

/**
 * Montra: launchWith on Montra's factory (read from its registry when deployed; launches stop if the registry moves
 * it), with this pad as the creator. Params: abi.encode(LaunchParams, Choice, bytes suffix), the suffix appended to
 * the call (the builder code). The box must be in the fee route exactly once; a token pairing has no first buy.
 * Fees: the hook's claim, or the launch's fee splitter when the route has several recipients.
 */
contract MontraPad is PadBase {
    bytes32 private constant FACTORY_KEY = bytes32("factory");

    IMontraRegistry public immutable registry;
    IMontraFactory public immutable factory;

    error MontraMoved();
    error BoxNotRecipient();

    constructor(address launcher_, IMontraRegistry registry_) PadBase(launcher_) {
        registry = registry_;
        factory = IMontraFactory(registry_.get(FACTORY_KEY));
        if (address(factory) == address(0)) revert BadParams("no factory");
    }

    function name() external pure returns (string memory) {
        return "Montra";
    }

    function launch(bytes calldata params, address box, address payer, bytes32 salt) external payable onlyLaunch returns (Launched memory l) {
        (IMontraFactory.LaunchParams memory p, IMontraFactory.Choice memory c, bytes memory suffix) =
            abi.decode(params, (IMontraFactory.LaunchParams, IMontraFactory.Choice, bytes));
        if (registry.get(FACTORY_KEY) != address(factory)) revert MontraMoved();
        if (p.configId != 0) revert BadParams("configId");
        if (p.permit.deadline != 0 || p.permit.v != 0 || p.permit.r != 0 || p.permit.s != 0) revert BadParams("permit");
        if (c.quote != address(0) && p.firstBuyAmount != 0) revert BadParams("a token pairing has no first buy");
        uint256 slots;
        for (uint256 i; i < p.feeRecipients.length; i++) {
            address a = p.feeRecipients[i];
            if (a == address(0) || a == address(this) || a == launcher) revert BadParams("fee route");
            if (a == box) slots++;
        }
        if (slots != 1) revert BadParams("box not in the fee route once");
        p.salt = salt;
        uint256 value = factory.launchFee() + (c.quote == address(0) ? p.firstBuyAmount : 0);
        if (value > msg.value) revert BadParams("short value");
        (bool ok, bytes memory ret) = address(factory).call{value: value}(abi.encodePacked(abi.encodeCall(IMontraFactory.launchWith, (p, c)), suffix));
        _bubble(ok, ret);
        (address token, bytes32 poolId) = abi.decode(ret, (address, bytes32));
        address hook = IMontraToken(token).hook();
        address recipient = IMontraHook(hook).recipientOf(poolId);
        address splitter;
        if (recipient != box) {
            address[] memory rs = IMontraSplitter(recipient).recipients();
            bool found;
            for (uint256 i; i < rs.length; i++) if (rs[i] == box) found = true;
            if (!found) revert BoxNotRecipient();
            splitter = recipient;
        }
        _returnAll(token, payer);
        l = Launched({token: token, poolId: poolId, feeAsset: c.quote, wrapped: address(0), pull: abi.encode(hook, poolId, splitter)});
    }

    /** Run by the box (delegatecall): Montra's hook or the splitter pays the box. */
    function pull(bytes calldata data) external {
        (address hook, bytes32 poolId, address splitter) = abi.decode(data, (address, bytes32, address));
        uint256 g = gasleft();
        if (splitter == address(0)) {
            try IMontraHook(hook).claim(poolId, address(this)) {} catch { _enoughGas(g); }
        } else {
            try IMontraSplitter(splitter).distribute() {} catch { _enoughGas(g); }
            uint256 due;
            g = gasleft();
            try IMontraSplitter(splitter).owed(address(this)) returns (uint256 o) {
                due = o;
            } catch { _enoughGas(g); }
            if (due > 0) {
                g = gasleft();
                try IMontraSplitter(splitter).collect(address(this), due) {} catch { _enoughGas(g); }
            }
        }
    }
}
