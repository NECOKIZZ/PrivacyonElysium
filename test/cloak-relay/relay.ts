/**
 * Cloak's relay (gloam.mjs, unmodified) as an SDK submitter, set up as Cloak's mainnet keeper sets it up (Cloak's
 * render.yaml at cee031e). A call it refuses throws, with the relay's own reason.
 */
// @ts-ignore Cloak's plain JavaScript module, copied as is
import { createGloamRelay } from "./gloam.mjs";
// @ts-ignore Cloak's plain JS
import { createSaleCheck } from "./sales.mjs";
import { deployments } from "@cloakely/sdk";
import type { Address, Hex, PublicClient, WalletClient } from "viem";

const list = (s: string) => s.split(",") as Address[];

/** Cloak's mainnet relay settings (render.yaml, cee031e). */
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

/** What one test run asked of the relay: every call it sent, and every one it refused (with why). */
export interface RelayLog {
  sent: { kind: string; to: Address; hash: Hex }[];
  refused: { kind: string; to: Address; why: string }[];
}

/** Cloak's keeper's sale check on mainnet: its launch factories and its drop, escrow drop and OTC factories. */
export function cloakSaleCheck(pub: PublicClient): (a: Address) => Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const d: any = (deployments as any)[99901];
  const b = d.gloam?.baseline ?? {};
  return createSaleCheck({
    publicClient: pub,
    launchFactories: [d.factory, b.premiumLaunchFactory ?? d.factory, b.ramsesLaunchFactory],
    listFactories: [d.dropFactory, d.escrowDropFactory, d.premiumDropFactory, d.premiumEscrowDropFactory, d.otc?.saleFactory],
  });
}

/**
 * Cloak's relay, sending from `wallet` (the relay's own wallet on the fork). `sender` names the caller for its
 * per-caller budgets (the keeper passes the caller's IP). Budgets are the relay's defaults unless given.
 */
export function cloakRelay(pub: PublicClient, wallet: WalletClient, opts: { sender?: string; hourlySpendWei?: bigint; log?: (...a: unknown[]) => void } = {}) {
  const relay = createGloamRelay({
    publicClient: pub,
    walletClient: wallet,
    ...CLOAK_MAINNET_RELAY,
    // bids are relayed only on sales Cloak's factories made, read as Cloak's keeper reads them (index.mjs)
    isCloakSale: cloakSaleCheck(pub),
    ...(opts.hourlySpendWei !== undefined ? { hourlySpendWei: opts.hourlySpendWei } : {}),
    log: opts.log ?? (() => {}),
  }) as (body: { to: string; data: string }, ctx?: { sender?: string }) => Promise<Hex>;
  const record: RelayLog = { sent: [], refused: [] };
  const submit = async (call: { kind: string; to: Address; data: Hex }): Promise<Hex> => {
    try {
      const hash = await relay({ to: call.to, data: call.data }, { sender: opts.sender ?? "test" });
      record.sent.push({ kind: call.kind, to: call.to, hash });
      return hash;
    } catch (e) {
      const why = (e as Error).message;
      record.refused.push({ kind: call.kind, to: call.to, why });
      throw new Error(`Cloak's relay refused ${call.kind} to ${call.to}: ${why}`);
    }
  };
  return { submit, record };
}
