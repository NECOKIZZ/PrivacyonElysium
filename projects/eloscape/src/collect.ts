/**
 * Move any token waiting at a receive address of the private account into Gloam's vault as new private notes, for
 * the tokens the SDK's collectReceived() doesn't list (USDC, KNTQ): a note of exactly the amount, proved here, signed
 * by the address's owner key, sent by the relay, and announced so any device finds it. Deposits are capped per deposit
 * and in total by the vault; what doesn't fit now waits at the address for the next sweep. Shared by launching (token
 * creator fees) and trading (token sale proceeds).
 *
 * A sweep's note is derived, not random: its nonce comes from the seed, the receive address, the asset and how many
 * sweeps that address has made into the vault before. Its amount is public (the receive contract logs each shield). So if the device is lost after a sweep lands but before its sealed memo is posted, a new device rebuilds the
 * note from the chain (recoverCollected), and nothing is lost.
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, pad, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { GloamCore } from "@cloakely/sdk";
import { noteCommitmentPoseidon } from "@gloamtrade/sdk";
import { PRIVACY } from "./config.js";
import type { Status } from "./seat.js";

const RECEIVE = parseAbi([
  "function shieldDigest(address box, address vault, address asset, uint256 amount, bytes32 commitment) view returns (bytes32)",
  "function shield(address ownerKey, uint256 n, address vault, address asset, uint256 amount, bytes32 commitment, bytes proof, bytes signature)",
]);
const LIMIT = parseAbi(["function depositLimit(address) view returns (uint128 perDeposit, uint128 total)", "function deposited(address) view returns (uint256)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const SEEN = parseAbi(["function commitmentSeen(bytes32) view returns (bool)"]);
/** Log ranges read at once when counting an address's earlier sweeps. */
const LOG_CHUNK = 5_000_000n;
const FIELD_31 = 2n ** 248n;

type NoteMaker = {
  keys: { noteSeed: bigint };
  ownSecret(nonce: bigint): bigint;
  freshOwn(asset: Address, amount: bigint): Promise<{ nonce: bigint; secret: bigint; commitment: bigint; asset: Address; amount: bigint }>;
};

/** The nonce of the i-th sweep of `asset` from receive address n into the vault. */
function sweepNonce(core: GloamCore, n: number, asset: Address, i: number): bigint {
  const seed = (core as unknown as NoteMaker).keys.noteSeed;
  return BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }], ["privacy-on-elysium/collect-v1", seed, BigInt(n), asset, BigInt(i)]))) % FIELD_31;
}

/**
 * The amounts receive address `box` has moved into the vault in `asset`, oldest first (its earlier sweeps). The token
 * goes box → Cloak's receive contract → vault, and the receive contract logs each shield with the box, the vault and
 * the asset indexed and the amount as data: those logs are read (whatever the event's name).
 */
async function sweepsOf(pub: PublicClient, asset: Address, box: Address, vault: Address, fromBlock = 0n): Promise<bigint[]> {
  const head = await pub.getBlockNumber();
  const out: bigint[] = [];
  for (let from = fromBlock; from <= head; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n > head ? head : from + LOG_CHUNK - 1n;
    const logs = (await pub.request({
      method: "eth_getLogs",
      params: [{ address: PRIVACY.receive, topics: [null, pad(box), pad(vault), pad(asset)], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    } as never)) as { data: Hex }[];
    for (const l of logs) if (l.data.length >= 66) out.push(BigInt(l.data.slice(0, 66)));
  }
  return out;
}

/** depositFor with the i-th sweep's derived nonce in place of a random one (the SDK's own note making, otherwise). */
async function derivedDeposit(core: GloamCore, asset: Address, amount: bigint, nonce: bigint) {
  const c = core as unknown as NoteMaker;
  if (typeof c.freshOwn !== "function" || typeof c.ownSecret !== "function") return core.depositFor(asset, amount);
  const own = c.freshOwn;
  c.freshOwn = async (a: Address, x: bigint) => {
    const secret = c.ownSecret(nonce);
    return { nonce, secret, commitment: await noteCommitmentPoseidon(secret, x, a), asset: a, amount: x };
  };
  try {
    return await core.depositFor(asset, amount);
  } finally {
    c.freshOwn = own;
  }
}

/**
 * Rebuild the notes of every sweep receive address n made into the vault in each asset, from the chain alone: for the
 * i-th transfer into the vault, the derived note of that amount is checked against the vault and tracked if it's
 * there. For a new device whose memos for some sweep never got posted. Returns how many notes it found.
 */
export async function recoverCollected(priv: ReceiveAccount, n: number, assets: Address[], fromBlock = 0n): Promise<number> {
  const core = priv.cores.find((c) => c.config.pool.toLowerCase() === PRIVACY.gloamVault.toLowerCase()) ?? priv.cores[0];
  const pub = core.config.publicClient as PublicClient;
  const box = await priv.receiveAddress(n);
  let found = 0;
  await core.sync();
  for (const asset of assets) {
    const known = new Set([...core.ownNotes(asset), ...core.spentNoteList(asset)].map((x) => BigInt(x.commitment)));
    const amounts = await sweepsOf(pub, asset, box, core.config.pool, fromBlock);
    for (let i = 0; i < amounts.length; i++) {
      const secret = (core as unknown as NoteMaker).ownSecret(sweepNonce(core, n, asset, i));
      const commitment = await noteCommitmentPoseidon(secret, amounts[i], asset);
      if (known.has(commitment)) continue;
      const h = pad(`0x${commitment.toString(16)}` as Hex, { size: 32 });
      if (!(await pub.readContract({ address: core.config.pool, abi: SEEN, functionName: "commitmentSeen", args: [h] }).catch(() => false))) continue;
      core.track({ commitment, asset, amount: amounts[i], secret });
      found++;
    }
  }
  if (found) await core.sync();
  return found;
}

/** The parts of the SDK's private account a token sweep needs (GloamPrivate). */
export interface ReceiveAccount {
  cores: GloamCore[];
  receiveAddress(n: number): Promise<Address>;
}

export async function collectAsset(priv: ReceiveAccount, n: number, asset: Address, onStatus: Status = () => {}): Promise<bigint> {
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
    const i = (await sweepsOf(pub, asset, box, core.config.pool)).length;
    const m = await derivedDeposit(core, asset, amount, sweepNonce(core, n, asset, i));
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
