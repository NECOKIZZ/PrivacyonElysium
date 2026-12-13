// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {CloakFeeBox} from "./CloakFeeBox.sol";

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

interface IERC20Pull {
    function transferFrom(address, address, uint256) external returns (bool);
    function approve(address, uint256) external returns (bool);
}

/**
 * Cloak's launcher for private Montra launches. It is the creator of every token launched through it, so a launch
 * names no one's wallet; the creator side of the fees goes to a permanent CloakFeeBox made for that launch, which can
 * only forward them to the creator's receive address. The launcher keeps nothing: the first buy's tokens and any
 * HYPE left over go back to the caller in the same transaction. No owner, no settings.
 *
 * Guards (as Gloam's GloamMontraLauncher has them): a launch runs only while Montra's registry still names the
 * factory this launcher was deployed with; the launch's permit must be empty (the launcher pays, nobody's tokens are
 * pulled by signature); the route may not name the launcher or the zero address; HYPE is taken only during a launch.
 */
contract CloakMontraLauncher {
    IMontraRegistry public immutable registry;
    IMontraFactory public immutable factory;
    address public immutable boxImplementation;
    uint256 private entered;

    bytes32 private constant FACTORY_KEY = bytes32("factory");

    event Launched(address indexed token, bytes32 indexed poolId, address indexed controller, address box, address splitter);

    error ZeroAddress();
    error BoxNotInRoute();
    error BoxNotRecipient();
    error PullFailed();
    error MontraMoved();
    error PermitNotAllowed();
    error BadFeeRoute();
    error NativeRefused();
    error Reentrancy();

    constructor(IMontraRegistry registry_) {
        if (address(registry_) == address(0)) revert ZeroAddress();
        address f = registry_.get(FACTORY_KEY);
        if (f == address(0) || f.code.length == 0) revert ZeroAddress();
        registry = registry_;
        factory = IMontraFactory(f);
        boxImplementation = address(new CloakFeeBox());
    }

    /** The fee box a launch will get: put it in `p.feeRecipients` before launching. */
    function predictBox(address controller, bytes32 salt) public view returns (address) {
        bytes32 h = keccak256(abi.encodePacked(bytes1(0xff), address(this), _boxSalt(controller, salt), keccak256(_cloneCode())));
        return address(uint160(uint256(h)));
    }

    /**
     * Launch on Montra (launchWith, terms `c` from its terms book) with a fresh fee box as the creator's fee recipient
     * (alone, or one slot of a split). `msg.value` is Montra's launch fee plus a HYPE first buy. A first buy paired
     * with a token is paid in it: the launcher takes `p.firstBuyAmount` of `c.quote` from the caller. `suffix` is
     * appended to the factory call (our ERC-8021 builder code).
     */
    function launch(
        IMontraFactory.LaunchParams calldata p,
        IMontraFactory.Choice calldata c,
        address controller,
        address payable destination,
        bytes calldata suffix
    )
        external
        payable
        returns (address token, bytes32 poolId, address box)
    {
        if (entered != 0) revert Reentrancy();
        entered = 1;
        if (registry.get(FACTORY_KEY) != address(factory)) revert MontraMoved();
        if (p.configId != 0) revert BadFeeRoute();
        if (p.permit.deadline != 0 || p.permit.v != 0 || p.permit.r != 0 || p.permit.s != 0) revert PermitNotAllowed();
        if (destination == address(0)) revert ZeroAddress();
        bytes memory code = _cloneCode();
        bytes32 salt = _boxSalt(controller, p.salt);
        assembly {
            box := create2(0, add(code, 0x20), mload(code), salt)
        }
        if (box == address(0)) revert ZeroAddress();
        CloakFeeBox(payable(box)).initialize(controller, destination);

        uint256 slots;
        for (uint256 i; i < p.feeRecipients.length; i++) {
            address a = p.feeRecipients[i];
            if (a == address(0) || a == address(this)) revert BadFeeRoute();
            if (a == box) slots++;
        }
        if (slots != 1) revert BoxNotInRoute();

        address quoteIn = c.quote;
        if (quoteIn != address(0) && p.firstBuyAmount > 0) {
            if (!IERC20Pull(quoteIn).transferFrom(msg.sender, address(this), p.firstBuyAmount)) revert PullFailed();
            IERC20Pull(quoteIn).approve(address(factory), p.firstBuyAmount);
        }

        (bool ok, bytes memory ret) = address(factory).call{value: msg.value}(abi.encodePacked(abi.encodeCall(IMontraFactory.launchWith, (p, c)), suffix));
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

        uint256 bought = IMontraToken(token).balanceOf(address(this));
        if (bought > 0) IMontraToken(token).transfer(msg.sender, bought);
        if (quoteIn != address(0)) {
            uint256 left = IMontraToken(quoteIn).balanceOf(address(this));
            if (left > 0) IMontraToken(quoteIn).transfer(msg.sender, left);
            IERC20Pull(quoteIn).approve(address(factory), 0);
        }
        if (address(this).balance > 0) {
            (bool sent,) = msg.sender.call{value: address(this).balance}("");
            if (!sent) revert PullFailed();
        }
        emit Launched(token, poolId, controller, box, splitter);
        entered = 0;
    }

    /** HYPE comes in only from Montra during a launch. */
    receive() external payable {
        if (entered == 0) revert NativeRefused();
    }

    function _boxSalt(address controller, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(controller, salt));
    }

    // EIP-1167 minimal proxy pointing at the box implementation
    function _cloneCode() private view returns (bytes memory) {
        return abi.encodePacked(hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", boxImplementation, hex"5af43d82803e903d91602b57fd5bf3");
    }
}
