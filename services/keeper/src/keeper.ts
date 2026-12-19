/**
 * Privacy on Elysium's own keeper: it sends every private transaction of our apps, so the player's wallet never
 * appears, and asks Cloak for nothing.
 *
 * It speaks the same protocol as Cloak's keeper (POST /gloam/relay with {to, data}, answering {txHash}), so an app
 * switches between them by URL alone. Two parts, each with its own wallet so their nonces never collide:
 *  - Cloak's relay code (cloak/gloam.mjs, MIT, byte for byte) for everything that isn't a seat: the vault's cash outs
 *    and private transfers, memos, receive-address shields. Set up with Cloak's mainnet contract list, so it serves
 *    exactly what Cloak's keeper serves, on our own gas.
 *  - Our seat rules (seats.ts) for calls on the escrow's seats (CloakGloamBids): Eloscape, Pantheon and trading seats,
 *    which Cloak's relay serves only for Cloak's own sales.
 */
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { deployments } from "@cloakely/sdk";
// @ts-ignore Cloak's plain JavaScript module, copied as is (cloak/README)
import { createGloamRelay } from "../cloak/gloam.mjs";
// @ts-ignore Cloak's plain JavaScript module, copied as is (cloak/README)
import { createSaleCheck, saleFactoriesOf } from "../cloak/sales.mjs";
import { createSeatRelay, type SeatApp } from "./seats.js";

export { createSeatRelay, type SeatApp } from "./seats.js";

const list = (s: string) => s.split(",") as Address[];

/** The contracts Cloak's mainnet keeper serves (its render.yaml at cee031e): vaults, memo board, escrows. */
export const CLOAK_MAINNET_RELAY = {
  vault: "0x10c4b04c78c9d4713877f36f0ded13ac61f487e1" as Address,
  launchVault: "0xea756fb05bb259c04c9ee596285221f71ac306c2" as Address,
  ecosystemVault: "0xab7669eced2876bbbdff906891f73643279e4ada" as Address,
  extraVaults: list("0x89d3042390204f57b8b4F8949D3c2203E4002164,0x849097aa6081aa9977ceaf30b6d1cd8467b01726,0x5ab0ecc7cc6654cf1bfc7247cfeee1ab2887046d"),
  memoBoard: "0xb99db19cdeaf3779013a75f2cb7a13d0eecd075a" as Address,
  escrows: list(
    "0x6d7cae8b84992ac88c60f4e4c416ffdfd4ceb7d7,0x6f648cb063401484df2ada3025358e22a81b1afa,0x9c72868153a1c1eac8c88f042887cf06325a8596,0xeba22344f608c6b645517ef867922d09dd25f0e2,0xf4c5064805df42d2df731acd7a948a3873779e36,0xe1b964433bdbee455df0edec8f129f04b9587016,0xa0aed21d694809ade5b001d413c826ca63247818,0x13de29b8801fcaba9d476c68869a4286cf3203b3,0xabc13cb154e5c708600d54622bc37fb4ec14b16a,0x03344099637832bb26922dca9178675244271758,0xe2a8af9c67e63b7be92c3d1cc308496ba5c8ef9e,0xdcd44b68626d5b9c6cff317e2f41992481997d91",
  ),
  gloamEscrows: list("0xf693e718f0a5608b435a1de9f9935b728cdf7611,0xb7e295d0337cd7c1c82c6ca6972f1c576d37a49d,0x3052c60b298bbe12bccd3814747f6a0b0a4d50c6"),
};

/** Cloak's escrows that hold seats: CloakGloamBids now, and the old CloakBids seats drain from. */
export const SEAT_ESCROWS: Address[] = [
  ((deployments as unknown as Record<number, { gloam: { bids: Address } }>)[99901]?.gloam.bids ?? "0x9c72868153a1c1eac8c88f042887cf06325a8596") as Address,
  "0x03344099637832bb26922dca9178675244271758",
];

export interface KeeperOptions {
  publicClient: PublicClient;
  /** Sends the calls Cloak's relay code serves. */
  relayWallet: WalletClient;
  /** Sends seat calls. A separate key, so each has its own nonces. */
  seatWallet: WalletClient;
  /** The seat wallet keeps at least this (default 0.2 HYPE). */
  seatReserveWei?: bigint;
  apps: SeatApp[];
  /** Our launchers (one-transaction launches, each tipping the keeper): sent from the seat wallet, under its rules. */
  launchers?: Address[];
  /** Each part's hourly budget (default 1 HYPE each). */
  hourlySpendWei?: bigint;
  log?: (...a: unknown[]) => void;
}

export type Relay = (body: { to: Address; data: Hex }, ctx?: { sender?: string; dryRun?: boolean }) => Promise<Hex | null>;

export function createKeeper(o: KeeperOptions) {
  const log = o.log ?? (() => {});
  if (o.relayWallet.account!.address.toLowerCase() === o.seatWallet.account!.address.toLowerCase()) throw new Error("the relay and seat wallets must be different keys (their nonces would collide)");
  const seats = createSeatRelay({ publicClient: o.publicClient, walletClient: o.seatWallet, bids: SEAT_ESCROWS, launchers: o.launchers, apps: o.apps, hourlySpendWei: o.hourlySpendWei, reserveWei: o.seatReserveWei, log });
  const cloak = createGloamRelay({
    publicClient: o.publicClient,
    walletClient: o.relayWallet,
    ...CLOAK_MAINNET_RELAY,
    ...(o.hourlySpendWei !== undefined ? { hourlySpendWei: o.hourlySpendWei } : {}),
    // Cloak's own sale check: bids on Cloak's other escrows are relayed only for sales Cloak's factories made, exactly
    // as Cloak's keeper does (our seats' escrows never reach this part: they go to seats.ts below)
    isCloakSale: createSaleCheck({ publicClient: o.publicClient, ...saleFactoriesOf((deployments as unknown as Record<number, unknown>)[99901]) }),
    log,
  }) as Relay & { stats?: () => unknown };
  const relay: Relay = (body, ctx = {}) => (body && typeof body.to === "string" && seats.serves(body.to) ? seats(body, ctx) : cloak(body, ctx));
  /** An SDK submitter that sends through this keeper in process (tests, tools). */
  const submit = async (call: { kind: string; to: Address; data: Hex }, sender = "local"): Promise<Hex> => {
    const h = await relay({ to: call.to, data: call.data }, { sender });
    if (!h) throw new Error("nothing was sent");
    return h;
  };
  return { relay, submit, stats: () => ({ seats: seats.stats(), cloak: cloak.stats?.() ?? null }) };
}
