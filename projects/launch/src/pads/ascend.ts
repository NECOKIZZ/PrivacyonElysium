/**
 * Ascend: a launch through Ascend's EscrowFactory, whose creator escrow pays the box. Pairings the private balance
 * can take back: WHYPE (fees come out as HYPE; a first buy is paid in HYPE and wrapped by the pad) and USDC (no first
 * buy). The factory's extra arguments are the ones Ascend's own site sends (read from its launches: rule set, ticks).
 */
import { encodeAbiParameters, parseAbiParameters, stringToHex, zeroAddress, type Address, type Hex } from "viem";
import type { PadLaunch } from "../types.js";

export const ASCEND = {
  launchpad: "0xe0def4221b9840a610d4e7d55812a79a6431a8ec" as Address,
  factory: "0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19" as Address,
  whype: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address,
  usdc: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address,
  /** What Ascend's site sends with every launch today. */
  ruleSet: "0xA9a627729D04576D8f79E3279bd17429C7794712" as Address,
  w3: 0n,
  w4: 1n,
  /** The creator fee Ascend's site starts at: 1% (in pips, 10_000 = 1%). */
  fee: 10_000,
  /** Ascend's factory takes a creator fee of 1% to 10% (it refuses less, including 0). Read by eth_call, Dec 2026. */
  feeRange: { min: 10_000, max: 100_000 },
  /**
   * The opening tick for each pairing, as Ascend's site sends it. Ascend's factory refuses any other (error 0x18a64f93),
   * and Ascend can change it: the WHYPE tick moved from -166000 to -166600 by Dec 2026. If Ascend launches start
   * failing with that error, read the tick from Ascend's latest launch (word 6 of its factory call) and update here.
   */
  startTick: { whype: -166_600, usdc: -400_600 },
};

const PARAMS = "(string name,string symbol,address quote,uint256 devBuyQuote,uint256 minDevOut,bytes32 salt,address creator,uint24 fee,uint24 builderFee)";
export const ASCEND_PARAMS = parseAbiParameters(`${PARAMS} p, uint256 w3, uint256 w4, address ruleSet, int24 startTick, bytes suffix`);
/** Ascend's metadata, appended to the factory call: a version tag and the metadata URI. */
export const ascendMetadata = (uri: string): Hex => encodeAbiParameters(parseAbiParameters("bytes32, string"), [stringToHex("ascend.metadata.v1", { size: 32 }), uri]);

/** Ascend's launch with a first buy: 5.5M gas measured. */
export const ASCEND_LAUNCH_GAS = 7_000_000n;

export interface AscendInput {
  name: string;
  symbol: string;
  /** ipfs:// URI of the token's metadata (image, description, links), as Ascend's site makes it. */
  metadataURI: string;
  pairing: "HYPE" | "USDC";
  /** HYPE spent on the first buy (HYPE pairing only). */
  devBuy: bigint;
  /**
   * The creator fee on every buy and sell, in pips (10_000 = 1%), 1% to 10%, fixed at launch. Ascend's own share is
   * inside it. 1% when not given, as on Ascend's site.
   */
  fee?: number;
}

export function ascendLaunch(p: AscendInput): PadLaunch {
  const hype = p.pairing === "HYPE";
  if (!hype && p.devBuy > 0n) throw new Error("A first buy at launch needs a HYPE pairing; buy it privately right after the launch instead.");
  const quote = hype ? ASCEND.whype : ASCEND.usdc;
  const fee = p.fee ?? ASCEND.fee;
  if (!Number.isInteger(fee) || fee < ASCEND.feeRange.min || fee > ASCEND.feeRange.max) throw new Error("Ascend's creator fee is 1% to 10%.");
  return {
    pad: "Ascend",
    params: (_box: Address) =>
      encodeAbiParameters(ASCEND_PARAMS, [
        { name: p.name, symbol: p.symbol, quote, devBuyQuote: p.devBuy, minDevOut: 0n, salt: `0x${"0".repeat(64)}`, creator: zeroAddress, fee, builderFee: 0 },
        ASCEND.w3, ASCEND.w4, ASCEND.ruleSet, hype ? ASCEND.startTick.whype : ASCEND.startTick.usdc, ascendMetadata(p.metadataURI),
      ]),
    value: hype ? p.devBuy : 0n,
    feeAsset: hype ? zeroAddress : ASCEND.usdc,
    gas: ASCEND_LAUNCH_GAS,
    symbol: p.symbol,
    name: p.name,
  };
}
