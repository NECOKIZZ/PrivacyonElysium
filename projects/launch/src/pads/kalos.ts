/**
 * Kalos (kalos.fun): a single-chain launch on Kalos's factory, the box in the creator's fee slot. Pairings the private
 * balance can take back: HYPE (native, with an optional first buy) and USDC (no first buy). The opening market cap
 * must sit in Kalos's bounds for the pairing (openBounds for HYPE, pairBounds for a token), read from the chain.
 */
import { encodeAbiParameters, parseAbi, parseAbiParameters, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import type { PadLaunch } from "../types.js";

export const KALOS = {
  factory: "0x1331Ede3432dD5E71a0E84921541951624Bad62E" as Address,
  hook: "0x9Ab821DF794d93F985bbA88691684EC4234B65CF" as Address,
  usdc: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address,
};
export const KALOS_ABI = parseAbi([
  "function openBounds(uint256 chainId) view returns (uint128 minMarketCap, uint128 maxMarketCap)",
  "function pairBounds(uint256 chainId, address pair) view returns (uint128 minMarketCap, uint128 maxMarketCap)",
  "function paused() view returns (bool)",
]);
export const KALOS_HOOK_ABI = parseAbi(["function owed(bytes32 id, uint256 slot) view returns (uint256)", "function recipientOf(bytes32 id, uint256 slot) view returns (address)"]);
const P =
  "(string name,string symbol,string metadataURI,bytes32 salt,(uint256 chainId,uint256 amount,address pair,uint256 openMarketCap)[] shares,uint256 creatorBuyIn,uint256 creatorMinOut,(uint8 tier,uint24 initialFee,uint24 antiSnipeFee,uint16 antiSnipeSeconds,address[] recipients,uint16[] shares) terms,uint8 coinVariant,address[] excluded,bool contractRecipients)";
export const KALOS_PARAMS = parseAbiParameters(`${P} p`);

/** Kalos's fee tiers: the swap fee each starts at (pips), as its site offers them. */
export const KALOS_TIER_FEE = [10_000, 20_000, 30_000, 50_000, 100_000] as const;
/** Every Kalos coin: one billion, 18 decimals. */
export const KALOS_SUPPLY = 10n ** 27n;
/** Kalos's launch: 2.0M gas measured. */
export const KALOS_LAUNCH_GAS = 3_000_000n;

export interface KalosInput {
  name: string;
  symbol: string;
  metadataURI: string;
  pairing: "HYPE" | "USDC";
  /** The opening market cap, in the pairing's units (HYPE wei, or USDC with 6 decimals). */
  openMarketCap: bigint;
  /** Fee tier 0–4 (KALOS_TIER_FEE). */
  tier: number;
  /** HYPE spent on the first buy (HYPE pairing only). */
  devBuy: bigint;
  /** An anti-snipe fee for the first seconds (pips and seconds), or none. */
  antiSnipe?: { fee: number; seconds: number };
}

export async function kalosLaunch(pub: PublicClient, p: KalosInput): Promise<PadLaunch> {
  const hype = p.pairing === "HYPE";
  if (!hype && p.devBuy > 0n) throw new Error("A first buy at launch needs a HYPE pairing; buy it privately right after the launch instead.");
  if (!Number.isInteger(p.tier) || p.tier < 0 || p.tier >= KALOS_TIER_FEE.length) throw new Error("Kalos offers fee tiers 0 to 4.");
  const chainId = BigInt(await pub.getChainId());
  const pair = hype ? zeroAddress : KALOS.usdc;
  const [paused, [min, max]] = await Promise.all([
    pub.readContract({ address: KALOS.factory, abi: KALOS_ABI, functionName: "paused" }),
    hype
      ? pub.readContract({ address: KALOS.factory, abi: KALOS_ABI, functionName: "openBounds", args: [chainId] })
      : pub.readContract({ address: KALOS.factory, abi: KALOS_ABI, functionName: "pairBounds", args: [chainId, pair] }),
  ]);
  if (paused) throw new Error("Kalos has paused launches.");
  if (p.openMarketCap < min || (max > 0n && p.openMarketCap > max)) throw new Error("Kalos doesn't allow that opening market cap for this pairing.");
  return {
    pad: "Kalos",
    params: (box: Address): Hex =>
      encodeAbiParameters(KALOS_PARAMS, [{
        name: p.name, symbol: p.symbol, metadataURI: p.metadataURI, salt: `0x${"0".repeat(64)}`,
        shares: [{ chainId, amount: KALOS_SUPPLY, pair, openMarketCap: p.openMarketCap }],
        creatorBuyIn: hype ? p.devBuy : 0n, creatorMinOut: 0n,
        terms: { tier: p.tier, initialFee: KALOS_TIER_FEE[p.tier], antiSnipeFee: p.antiSnipe?.fee ?? 0, antiSnipeSeconds: p.antiSnipe?.seconds ?? 0, recipients: [box], shares: [10_000] },
        coinVariant: 0, excluded: [], contractRecipients: true,
      }]),
    value: hype ? p.devBuy : 0n,
    feeAsset: pair,
    gas: KALOS_LAUNCH_GAS,
    symbol: p.symbol,
    name: p.name,
  };
}
