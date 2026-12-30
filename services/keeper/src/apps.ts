/**
 * The apps whose seats this keeper serves, and the contracts each one's seats may call. A new app is a new entry.
 * (Launching and trading moved to their own repository, NECOKIZZ/cloak-launchpad, with their own keeper.)
 */
import type { PublicClient } from "viem";
import { ELOSCAPE, UNISWAP } from "@privacy-for-elysium/eloscape";
import { KNOWN_ENGINES, PANTHEON_POOL, USDC, engineOf } from "@privacy-for-elysium/pantheon";
import type { SeatApp } from "./seats.js";

export function defaultApps(pub: PublicClient): SeatApp[] {
  return [
    { name: "Eloscape", label: ELOSCAPE.game, targets: [ELOSCAPE.game, ELOSCAPE.elo, UNISWAP.permit2, UNISWAP.universalRouter] },
    {
      name: "Pantheon",
      label: PANTHEON_POOL,
      // the pool names its live engine, which can change: read on each call
      targets: async () => [PANTHEON_POOL, USDC, ...KNOWN_ENGINES, await engineOf(pub)],
    },
  ];
}
