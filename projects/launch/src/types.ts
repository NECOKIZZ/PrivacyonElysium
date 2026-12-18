import type { Address, Hex } from "viem";

/** The launchpads the launcher has adapters for (each adapter's name() on chain). */
export type PadName = "Montra" | "Ascend" | "Kalos";

/**
 * One launch, ready for the launcher: what a launchpad module (pads/montra.ts, ascend.ts, kalos.ts) makes from the
 * creator's choices. Its params name the fee box, which is only known once the launch's address and salt are, so
 * they're made by a function of the box.
 */
export interface PadLaunch {
  pad: PadName;
  /** The pad's own params (abi-encoded), with `box` as the creator-fee recipient. */
  params(box: Address): Hex;
  /** HYPE sent with the launch: the launchpad's fee and the first buy. What isn't used comes back. */
  value: bigint;
  /** What the creator fees come in: HYPE (address zero) or the pairing's token (KNTQ, USDC). */
  feeAsset: Address;
  /** Gas the launch takes at most (measured on a mainnet fork, with room). */
  gas: bigint;
  symbol: string;
  name: string;
}
