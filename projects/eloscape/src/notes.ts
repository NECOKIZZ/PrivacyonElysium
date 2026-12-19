/**
 * Every note this app makes can be rebuilt from the seed and the chain alone.
 *
 * The SDK makes each new note of the private account from a random number, and the note is known only to the device
 * until its sealed memo is posted, which Cloak's relay takes only after the note is in the vault. A device lost in
 * between (after a sweep, a seat's return, a fee claim, a cash out's change… lands, before its memo goes out) loses
 * that note for good. Patching each place that makes notes would leave the next one open, so the rule is changed
 * once, where every note is made (the core's freshOwn):
 *
 *   nonce = keccak("privacy-on-elysium/note-v2", seed, vault, asset, amount, j)   (j = 0, 1, 2, …)
 *
 * j is the first that isn't already in the vault or handed out on this device, so two notes never share a
 * commitment. Every note that comes into the vault from outside (a shield: sweeps, seat returns, swaps' outputs) is
 * logged by the vault with its asset and amount (Shielded). So recoverNotes() reads those public logs, and for each
 * asset and amount seen, tries j = 0, 1, 2, … : a commitment of this seed that is in the vault is this account's
 * note, found with no memo. The logs are read whole (no filter that could name the account to the node).
 *
 * Notes whose amount the vault doesn't log (the change of a private payment) still rely on their memo, as before.
 */
import { encodeAbiParameters, getAddress, keccak256, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import type { GloamCore } from "@cloakely/sdk";
import { noteCommitmentPoseidon } from "@gloamtrade/sdk";

const TAG = "privacy-on-elysium/note-v2";
const FIELD_31 = 2n ** 248n;
/** Gloam's vault: Shielded(bytes32 indexed commitment, address indexed asset, uint256 amount, uint256 leafIndex, address indexed from). */
export const SHIELDED_TOPIC = "0xa62fccfa0df3541b7c26481cbd724886972b92ab03ae368245d0205e15a3bf5c" as Hex;
/** Extra j tried past the number of shields of an asset and amount (a note made but never landed leaves a gap). */
const SLACK = 4;
const SEEN = parseAbi(["function commitmentSeen(bytes32) view returns (bool)"]);
const PATCHED = Symbol.for("privacy-on-elysium/derived-notes");

const h32 = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const lc = (a: string) => a.toLowerCase();

type Made = { nonce: bigint; secret: bigint; commitment: bigint; asset: Address; amount: bigint };
type CoreInside = {
  keys: { noteSeed: bigint };
  ownSecret(nonce: bigint): bigint;
  freshOwn(asset: Address, amount: bigint): Promise<Made>;
  pendingOwn?: Map<string, unknown>;
  /** The vault's tree as the SDK keeps it: brought up to date from the logs, all of it, like the SDK's own sync. */
  tree?: { update(pub: PublicClient): Promise<unknown>; indexByCommitment: Map<string, number> };
  [PATCHED]?: true;
};

/** The private account (the SDK's GloamPrivate): its vault cores, and the old vaults' cores. */
export interface NoteAccount {
  cores: GloamCore[];
  legacy?: { core: GloamCore }[];
}

/** The j-th derived nonce for a note of `amount` of `asset` in `vault`. */
export function noteNonce(core: GloamCore, vault: Address, asset: Address, amount: bigint, j: number): bigint {
  const seed = (core as unknown as CoreInside).keys.noteSeed;
  return (
    BigInt(
      keccak256(
        encodeAbiParameters(
          [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
          [TAG, seed, lc(vault) as Address, lc(asset) as Address, amount, BigInt(j)],
        ),
      ),
    ) % FIELD_31
  );
}

async function derived(core: GloamCore, asset: Address, amount: bigint, j: number): Promise<Made> {
  const nonce = noteNonce(core, core.config.pool, asset, amount, j);
  const secret = (core as unknown as CoreInside).ownSecret(nonce);
  return { nonce, secret, commitment: await noteCommitmentPoseidon(secret, amount, asset), asset, amount };
}

function patch(core: GloamCore): void {
  const c = core as unknown as CoreInside;
  if (c[PATCHED]) return;
  if (typeof c.freshOwn !== "function" || typeof c.ownSecret !== "function" || typeof c.keys?.noteSeed !== "bigint")
    throw new Error("This version of the private account can't make notes a new device can rebuild; update the app.");
  const random = c.freshOwn.bind(c);
  const taken = new Set<string>();
  c.freshOwn = async (asset: Address, amount: bigint) => {
    // an empty note is never a balance (the SDK doesn't even keep it): nothing to rebuild
    if (amount === 0n) return random(asset, amount);
    const pub = core.config.publicClient as PublicClient;
    // which commitments are in the vault: from the SDK's own copy of the tree (read whole from the logs), so the node
    // is never asked about this account's commitments one by one; by asking only if this SDK has no such tree
    const tree = c.tree && typeof c.tree.update === "function" && c.tree.indexByCommitment instanceof Map ? c.tree : null;
    if (tree) await tree.update(pub);
    const seen = async (k: Hex) =>
      tree ? tree.indexByCommitment.has(k.toLowerCase()) : ((await pub.readContract({ address: core.config.pool, abi: SEEN, functionName: "commitmentSeen", args: [k] })) as boolean);
    for (let j = 0; ; j++) {
      const n = await derived(core, asset, amount, j);
      const k = h32(n.commitment);
      if (taken.has(k) || c.pendingOwn?.has(k)) continue;
      taken.add(k); // held before the read, so two notes made at once never get the same j
      if (await seen(k)) continue;
      return n;
    }
  };
  c[PATCHED] = true;
}

/**
 * Make every note of this account derived (see above). Call it once, right after unlocking; the library's own entry
 * points call it too, so it's never missed. Safe to call again.
 */
export function deriveNotes<A extends NoteAccount>(priv: A): A {
  for (const core of [...priv.cores, ...(priv.legacy ?? []).map((l) => l.core)]) patch(core);
  return priv;
}

/** Is this account's note making derived? */
export const notesDerived = (priv: NoteAccount) => priv.cores.every((c) => (c as unknown as CoreInside)[PATCHED] === true);

/** Every shield into `vault`: commitment, asset and amount, in chunks of `chunk` blocks. */
async function shields(pub: PublicClient, vault: Address, fromBlock: bigint, chunk: bigint): Promise<{ commitment: string; asset: Address; amount: bigint }[]> {
  const head = await pub.getBlockNumber();
  const out: { commitment: string; asset: Address; amount: bigint }[] = [];
  for (let from = fromBlock; from <= head; from += chunk) {
    const to = from + chunk - 1n > head ? head : from + chunk - 1n;
    const logs = (await pub.request({
      method: "eth_getLogs",
      params: [{ address: vault, topics: [SHIELDED_TOPIC], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    } as never)) as { topics: Hex[]; data: Hex }[];
    for (const l of logs) {
      if (l.topics.length < 3 || l.data.length < 66) continue;
      out.push({ commitment: lc(l.topics[1]), asset: getAddress(`0x${l.topics[2].slice(26)}`), amount: BigInt(l.data.slice(0, 66)) });
    }
  }
  return out;
}

/**
 * Find this account's derived notes in every vault from the chain alone, and track the ones the device doesn't know
 * (their memo never went out). Returns how many it found. Run it on every open, or after a lost device.
 */
export async function recoverNotes(priv: NoteAccount, o: { logChunk?: bigint } = {}): Promise<number> {
  let found = 0;
  for (const core of [...priv.cores, ...(priv.legacy ?? []).map((l) => l.core)]) {
    const pub = core.config.publicClient as PublicClient;
    const cfg = core.config as unknown as { pool: Address; poolBlock?: bigint };
    await core.sync();
    const all = await shields(pub, cfg.pool, cfg.poolBlock ?? 0n, o.logChunk ?? 5_000_000n);
    const inVault = new Set(all.map((s) => s.commitment));
    const count = new Map<string, { asset: Address; amount: bigint; n: number }>();
    for (const s of all) {
      const k = `${lc(s.asset)}:${s.amount}`;
      const e = count.get(k);
      if (e) e.n++;
      else count.set(k, { asset: s.asset, amount: s.amount, n: 1 });
    }
    let here = 0;
    for (const { asset, amount, n } of count.values()) {
      if (amount === 0n) continue;
      const known = new Set([...core.ownNotes(asset), ...core.spentNoteList(asset)].map((x) => h32(BigInt(x.commitment))));
      // past each note found, SLACK more are tried (notes made but never landed leave gaps between them)
      for (let j = 0, end = n + SLACK; j < end; j++) {
        const m = await derived(core, asset, amount, j);
        const k = h32(m.commitment);
        if (!inVault.has(k)) continue;
        if (j + 1 + SLACK > end) end = j + 1 + SLACK;
        if (known.has(k)) continue;
        core.track({ commitment: m.commitment, asset, amount, secret: m.secret });
        here++;
      }
    }
    if (here) await core.sync();
    found += here;
  }
  return found;
}
