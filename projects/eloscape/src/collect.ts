/**
 * Move any token waiting at a receive address of the private account into Gloam's vault as new private notes, for
 * the tokens the SDK's collectReceived() doesn't list (USDC, KNTQ): a note of exactly the amount, proved here, signed
 * by the address's owner key, sent by the relay, and announced so any device finds it. Deposits are capped per deposit
 * and in total by the vault; what doesn't fit now waits at the address for the next sweep. Shared by launching (token
 * creator fees) and trading (token sale proceeds).
 *
 * Its notes are derived (notes.ts), like every note of the account: a device lost after a sweep lands but before its
 * memo goes out loses nothing, recoverNotes() finds the note from the chain.
 */
import { encodeFunctionData, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { GloamCore } from "@cloakely/sdk";
import { PRIVACY } from "./config.js";
import { deriveNotes } from "./notes.js";
import type { Status } from "./seat.js";

const RECEIVE = parseAbi([
  "function shieldDigest(address box, address vault, address asset, uint256 amount, bytes32 commitment) view returns (bytes32)",
  "function shield(address ownerKey, uint256 n, address vault, address asset, uint256 amount, bytes32 commitment, bytes proof, bytes signature)",
]);
const LIMIT = parseAbi(["function depositLimit(address) view returns (uint128 perDeposit, uint128 total)", "function deposited(address) view returns (uint256)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/** The parts of the SDK's private account a token sweep needs (GloamPrivate). */
export interface ReceiveAccount {
  cores: GloamCore[];
  legacy?: { core: GloamCore }[];
  receiveAddress(n: number): Promise<Address>;
}

export async function collectAsset(priv: ReceiveAccount, n: number, asset: Address, onStatus: Status = () => {}): Promise<bigint> {
  deriveNotes(priv);
  const core = priv.cores.find((c) => c.config.pool.toLowerCase() === PRIVACY.gloamVault.toLowerCase()) ?? priv.cores[0];
  const pub = core.config.publicClient as PublicClient;
  const box = await priv.receiveAddress(n);
  // the SDK keeps the owner key's maker private in its types; it's the same key collectReceived() signs with
  const key = (priv as unknown as { receiveKey(n: number): { address: Address; sign(p: { hash: Hex }): Promise<Hex> } }).receiveKey(n);
  let left = await pub.readContract({ address: asset, abi: ERC20, functionName: "balanceOf", args: [box] });
  let moved = 0n;
  while (left > 0n) {
    const [per, total] = await pub.readContract({ address: core.config.pool, abi: LIMIT, functionName: "depositLimit", args: [asset] });
    const dep = await pub.readContract({ address: core.config.pool, abi: LIMIT, functionName: "deposited", args: [asset] });
    let amount = left < per ? left : per;
    if (amount > (total > dep ? total - dep : 0n)) amount = total > dep ? total - dep : 0n;
    if (amount === 0n) break;
    onStatus("Moving it into your private balance");
    const m = await core.depositFor(asset, amount);
    const digest = await pub.readContract({ address: PRIVACY.receive, abi: RECEIVE, functionName: "shieldDigest", args: [box, core.config.pool, asset, amount, m.deposit.commitment] });
    const signature = await key.sign({ hash: digest });
    await core.config.submit({
      kind: "escrow",
      to: PRIVACY.receive,
      data: encodeFunctionData({ abi: RECEIVE, functionName: "shield", args: [key.address, BigInt(n), core.config.pool, asset, amount, m.deposit.commitment, m.deposit.proof, signature] }),
    });
    core.track({ commitment: m.note.commitment, asset, amount, secret: m.note.secret });
    await core.postSafe(BigInt(m.deposit.commitment), [m.ticket], onStatus);
    moved += amount;
    left -= amount;
  }
  return moved;
}

/** Can Gloam's vault take this asset (a per-deposit limit above zero)? Only those can be launched against or traded. */
export async function vaultTakes(pub: PublicClient, asset: Address, vault: Address = PRIVACY.gloamVault): Promise<boolean> {
  const [per] = await pub.readContract({ address: vault, abi: LIMIT, functionName: "depositLimit", args: [asset] }).catch(() => [0n, 0n] as const);
  return per > 0n;
}
