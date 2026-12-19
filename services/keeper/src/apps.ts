/**
 * The apps whose seats this keeper serves, and the contracts each one's seats may call. A new app is a new entry.
 */
import { decodeFunctionData, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { DEPLOYMENTS, ELOSCAPE, UNISWAP } from "@privacy-for-elysium/eloscape";
import { KNOWN_ENGINES, PANTHEON_POOL, USDC, engineOf } from "@privacy-for-elysium/pantheon";
import type { SeatApp } from "./seats.js";

/** CloakTradeRouter's one entry point: a trade, which tips `tipTo` (the keeper) `tip`. */
const ROUTER = parseAbi([
  "function swap((((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne)[] route, uint256 amountIn, uint256 minOut, uint256 deadline, bool nativeIn, bool nativeOut, address wrapper, address tipTo, uint256 tip, address to) o) payable returns (uint256)",
]);

/** The tip a trade pays and to whom, or null when it isn't a trade (refused: a router seat only trades). */
export function tradeTip(data: Hex): { tipTo: Address; tip: bigint } | null {
  try {
    const d = decodeFunctionData({ abi: ROUTER, data });
    const o = d.args?.[0] as { tipTo: Address; tip: bigint } | undefined;
    if (!o) return null;
    return { tipTo: o.tipTo, tip: o.tip };
  } catch {
    return null;
  }
}

/**
 * @param tradeRouters every CloakTradeRouter of ours (private trading seats are labelled with the one they were
 * opened for): DEPLOYMENTS' list by default. Each keeps being served, so a new router never strands old holdings.
 */
export function defaultApps(pub: PublicClient, tradeRouters: Address[] = DEPLOYMENTS.tradeRouters): SeatApp[] {
  const apps: SeatApp[] = [
    { name: "Eloscape", label: ELOSCAPE.game, targets: [ELOSCAPE.game, ELOSCAPE.elo, UNISWAP.permit2, UNISWAP.universalRouter] },
    {
      name: "Pantheon",
      label: PANTHEON_POOL,
      // the pool names its live engine, which can change: read on each call
      targets: async () => [PANTHEON_POOL, USDC, ...KNOWN_ENGINES, await engineOf(pub)],
    },
  ];
  const seen = new Set<string>();
  for (const r of tradeRouters) {
    if (seen.has(r.toLowerCase())) continue;
    seen.add(r.toLowerCase());
    // a trade pays for itself: the keeper sends it only when it tips the keeper at least what it costs to send
    apps.push({ name: "Trade", label: r, targets: [r], tipOf: (_target, data) => tradeTip(data) });
  }
  return apps;
}
