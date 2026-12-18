/**
 * Our own contracts on Elysium mainnet, in one committed list: the apps, the keeper and recovery all read it, so none
 * of them trusts an address it was handed at run time (a setting, a name a contract reports about itself).
 *
 *  - tradeRouters: every CloakTradeRouter we have deployed, newest first. A seat is labelled with the router it was
 *    opened for and keeps trading through that one; the keeper serves the seats of every router listed, so a new
 *    router never strands the old seats. Never remove an entry while a seat of it may hold anything.
 *  - launchers: every CloakLauncher, newest first, and for each the pad (launchpad adapter) we deployed for each
 *    launchpad. A launch goes only through the pad at the address listed here, never through one picked by its name:
 *    a pad someone else got listed on the launcher (its name says "Kalos" too) is never used.
 *
 * Empty until deployed. Tests deploy their own and pass them in.
 */
import type { Address } from "viem";

export type LaunchpadName = "Montra" | "Ascend" | "Kalos";

export interface LauncherDeployment {
  address: Address;
  /** The pad we deployed for each launchpad on this launcher; a launchpad not here isn't used on it. */
  pads: Partial<Record<LaunchpadName, Address>>;
}

export interface Deployments {
  tradeRouters: Address[];
  launchers: LauncherDeployment[];
}

export const DEPLOYMENTS: Deployments = {
  tradeRouters: [],
  launchers: [],
};
