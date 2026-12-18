/**
 * Montra (montramarkets.xyz): the launch's terms come from Montra's own terms book, read by the Montra package
 * (launchRows, freshChoice); the box takes the creator's slot of the fee route; our builder code rides on the call.
 */
import { encodeAbiParameters, type Address, type Hex, type PublicClient } from "viem";
import { HYPE } from "@privacy-for-elysium/eloscape";
import { ABI, boxRoute, builderSuffix, freshChoice, launchParams, montraAddresses, type LaunchInput } from "@privacy-for-elysium/montra";
import type { PadLaunch } from "../types.js";

const STR = (name: string) => ({ name, type: "string" }) as const;
export const MONTRA_PARAMS = [
  {
    type: "tuple",
    components: [
      STR("name"), STR("symbol"), STR("metadataURI"),
      { name: "profile", type: "tuple", components: [STR("logo"), STR("description"), { name: "socials", type: "tuple", components: [STR("telegram"), STR("twitter"), STR("discord"), STR("website"), STR("extra")] }] },
      { name: "configId", type: "uint256" }, { name: "supply", type: "uint256" }, { name: "salt", type: "bytes32" },
      { name: "feeRecipients", type: "address[]" }, { name: "feeShares", type: "uint16[]" },
      { name: "firstBuyAmount", type: "uint256" }, { name: "firstBuyMinOut", type: "uint256" },
      { name: "permit", type: "tuple", components: [{ name: "deadline", type: "uint256" }, { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" }] },
    ],
  },
  {
    type: "tuple",
    components: [
      { name: "quote", type: "address" }, { name: "epoch", type: "uint8" }, { name: "shape", type: "uint8" }, { name: "tier", type: "uint8" }, { name: "window", type: "uint8" },
      { name: "openTick", type: "int24" }, { name: "slackTicks", type: "uint24" }, { name: "ext", type: "bytes32" },
    ],
  },
  { type: "bytes" },
] as const;

/** Montra's launch fee, the first buy and Montra's own work: 1.2M gas measured. */
export const MONTRA_LAUNCH_GAS = 2_000_000n;

/** A private launch on Montra with the terms `p.choice` (a row of launchRows), its opening read fresh. */
export async function montraLaunch(pub: PublicClient, p: LaunchInput): Promise<PadLaunch> {
  if (p.supply !== undefined && (p.supply < 1_000_000_000n || p.supply > 1_000_000_000_000_000n)) throw new Error("Supply is one billion to one quadrillion coins.");
  const hype = p.choice.quote.toLowerCase() === HYPE;
  if (!hype && p.devBuy > 0n) throw new Error("A first buy at launch needs a HYPE pairing; buy it privately right after the launch instead.");
  const { factory } = await montraAddresses(pub);
  const [fee, choice] = await Promise.all([pub.readContract({ address: factory, abi: ABI.factory, functionName: "launchFee" }) as Promise<bigint>, freshChoice(pub, p.choice)]);
  const zero = `0x${"0".repeat(64)}` as Hex;
  return {
    pad: "Montra",
    params: (box: Address) => encodeAbiParameters(MONTRA_PARAMS, [launchParams(boxRoute(box, p.split), p, zero) as never, choice as never, builderSuffix()]),
    value: fee + (hype ? p.devBuy : 0n),
    feeAsset: choice.quote,
    gas: MONTRA_LAUNCH_GAS,
    symbol: p.symbol,
    name: p.name,
  };
}
