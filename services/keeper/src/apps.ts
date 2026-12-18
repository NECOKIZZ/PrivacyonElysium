/**
 * The apps whose seats this keeper serves, and the contracts each one's seats may call. A new app is a new entry.
 */
import type { Address, PublicClient } from "viem";
import { ELOSCAPE, UNISWAP } from "@privacy-for-elysium/eloscape";
import { KNOWN_ENGINES, PANTHEON_POOL, USDC, engineOf } from "@privacy-for-elysium/pantheon";
import type { SeatApp } from "./seats.js";

/**
 * @param tradeRouter our CloakTradeRouter (private trading seats are labelled with it), when deployed
 */
export function defaultApps(pub: PublicClient, tradeRouter?: Address): SeatApp[] {
  const apps: SeatApp[] = [
    { name: "Eloscape", label: ELOSCAPE.game, targets: [ELOSCAPE.game, ELOSCAPE.elo, UNISWAP.permit2, UNISWAP.universalRouter] },
    {
      name: "Pantheon",
      label: PANTHEON_POOL,
      // the pool names its live engine, which can change: read on each call
      targets: async () => [PANTHEON_POOL, USDC, ...KNOWN_ENGINES, await engineOf(pub)],
    },
  ];
  if (tradeRouter) apps.push({ name: "Trade", label: tradeRouter, targets: [tradeRouter] });
  return apps;
}
