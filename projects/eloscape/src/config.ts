import type { Address } from "viem";
import { deployments, gloamPqProvers, gloamProvers } from "@cloakely/sdk";

/**
 * Elysium mainnet (chain 99901). Every address here was read from the chain or from the project's own published
 * configuration on Nov 18, 2026 (see docs/ELOSCAPE-RECON.md for how each one was checked).
 */
export const ELYSIUM_MAINNET = 99901;
export const ELYSIUM_RPC = "https://rpc.elysium.kinetiq.xyz";
export const ELYSIUM_EXPLORER = "https://elysium.kinetiq.xyz/explorer";

/** Eloscape's contracts, as eloscape.com's own client bundle names them. None of them is upgradeable. */
export const ELOSCAPE = {
  game: "0xFa5856b6f352C0E7863D7F5502564130215bf80F" as Address,
  elo: "0xe107e5D99910F544f88ef961E3cA6d88F06f29DD" as Address,
  treasury: "0xDB7CEA5D88492330BBd9FD3E9c7cd91A3604BB95" as Address,
  staking: "0x60448a43d96d6050824ab1c55Cb661f7887B7DB0" as Address,
  randomnessOracle: "0xa66828Cebf16B678398D1335c22C00FAfF679Ee8" as Address,
} as const;

const D = deployments[99901]!;

/**
 * The privacy layer, read from Cloak's own mainnet record in its SDK (1.0, the post-quantum baseline deployed on Dec 12,
 * 2026): Gloam's post-quantum vault (HYPE lives here privately), Cloak's escrow for one-time accounts (CloakBids, whose
 * HYPE vault is Gloam's) and Cloak's receive addresses (CloakReceive). Nothing in this repo is deployed: it only uses
 * these live contracts.
 *
 * Every note spend now carries a post-quantum proof of about 152 KB, more than one Elysium transaction takes: the relay
 * sends it in parts through Gloam's GloamProofStage (about 16M gas to write, then the action itself).
 */
export const PRIVACY = {
  gloamVault: D.gloam.gloamVault as Address,
  gloamVaultBlock: BigInt(D.gloam.block),
  memoBoard: D.gloam.memoBoard as Address,
  bids: D.gloam.bids as Address,
  whype: D.gloam.whype as Address,
  /** Cloak's receive addresses (CloakReceive): each seat's fallback is one, never the player's wallet. */
  receive: D.gloam.receive as Address,
  /** Gloam's move router: old-vault notes into the post-quantum vault (less the old vault's 0.5% cash-out fee). */
  moveRouter: D.gloam.baseline!.moveRouter as Address,
  /** Cloak's relay: it sends every private transaction, so the player's wallet never appears. */
  relay: D.relayerUrl ?? "https://cloak-mainnet-keeper.onrender.com",
} as const;

/**
 * Before the switch (Groth16): Gloam's old vault, Cloak's old escrow and receive contract. Old seats live there and keep
 * working on them (each seat carries its own escrow); old private balances move into the new vault (moveToPostQuantum).
 */
export const LEGACY_PRIVACY = {
  gloamVault: "0x89d3042390204f57b8b4F8949D3c2203E4002164" as Address,
  gloamVaultBlock: 3_248_495n,
  bids: "0x03344099637832bb26922dca9178675244271758" as Address,
  receive: "0xe2a8af9c67e63b7be92c3d1cc308496ba5c8ef9e" as Address,
} as const;

/**
 * What GloamPrivate.unlock needs for Privacy on Elysium, beside the reader, the chain, how to send and any device
 * stores: the post-quantum vault with its provers, the old vault for moves only (Groth16 provers, downloaded on first
 * use), the escrow, the receive contract, the memo board and WHYPE.
 */
export function privacyUnlockConfig() {
  return {
    gloamVault: { pool: PRIVACY.gloamVault, poolBlock: PRIVACY.gloamVaultBlock, pq: true },
    legacyVaults: [{ pool: LEGACY_PRIVACY.gloamVault, poolBlock: LEGACY_PRIVACY.gloamVaultBlock, router: PRIVACY.moveRouter, provers: gloamProvers() }],
    provers: gloamPqProvers(),
    payMemo: PRIVACY.memoBoard,
    whype: PRIVACY.whype,
    bids: PRIVACY.bids,
    receive: PRIVACY.receive,
  };
}

export const HYPE = "0x0000000000000000000000000000000000000000" as Address;
