/**
 * Private launches on any launchpad Cloak's launcher lists (Montra and Ascend from the start; Kalos added through
 * the launcher's public 48-hour queue; more later), paid from the private balance in Gloam's vault.
 *
 *  - Each launch has its own address (devAccount(core, k)), made from the private account's seed: a cash out from
 *    the vault funds it, it sends the launch, keeps the first buy's tokens, and sends the claims. Nothing names the
 *    creator's wallet.
 *  - The creator fees go to a permanent fee box (CloakLaunchBox) that can only pay a receive address of the private
 *    account, which shields what arrives. Its controller key comes from the seed too.
 *  - Everything is found again from the seed alone (recoverLaunches): the launcher's Launched events are filtered by
 *    each k's controller *and* its launch address, so a launch someone faked under a creator's controller is skipped.
 *    The fee notes are derived like every note of the account (eloscape's notes.ts): recoverNotes finds them.
 *  - Receive-address indexes are hashed from the seed and k, so the indexes seen on chain don't count launches.
 *  - Safe to retry: the k-th launch's box salt comes from the seed too, so a retry after an unclear failure finds the
 *    launch that landed (or can only make that same box, which fails) and never launches or pays twice.
 *  - Only our own pads: the launcher and each launchpad's pad come from the committed list (DEPLOYMENTS), checked by
 *    address on the launcher; a pad someone else got listed is never used, whatever its name.
 *
 * The launchpad modules (pads/montra.ts, ascend.ts, kalos.ts) turn the creator's choices into a PadLaunch; everything
 * here works the same for each. Checked on a fork of Elysium mainnet (test/launch-client.fork.ts).
 */
import {
  createWalletClient, custom, decodeEventLog, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex, zeroAddress,
  type Abi, type Address, type Hex, type PublicClient, type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { GloamCore } from "@cloakely/sdk";
import {
  DEPLOYMENTS, HYPE, collectAsset, deriveNotes, exitFeeBps, grossFor, vaultTakes, type LauncherDeployment, type LaunchpadName, type NoteAccount, type Status,
} from "@privacy-for-elysium/eloscape";
import build from "./contracts.json";
import type { PadLaunch, PadName } from "./types.js";

export * from "./types.js";
export * from "./pads/montra.js";
export * from "./pads/ascend.js";
export * from "./pads/kalos.js";

const C = build as unknown as Record<string, { abi: Abi; bytecode: Hex }>;
export const LAUNCHER_ABI = C.CloakLauncher.abi;
export const BOX_ABI = C.CloakLaunchBox.abi;
const PAD_ABI = parseAbi(["function name() view returns (string)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

/** Our launchers on Elysium mainnet, newest first, with their pads (DEPLOYMENTS). Recovery scans them all. */
export const LAUNCHERS: LauncherDeployment[] = DEPLOYMENTS.launchers;

/** Launch indexes k with no launch for this many in a row end a recovery scan. */
const RECOVER_GAP = 5;
/** The most gas a claim is given (only what's used is paid); a launch address keeps enough for CLAIMS_KEPT of them. */
export const CLAIM_GAS_LIMIT = 3_000_000n;
/** The least gas a box claim is tried with (the launchpad's claim, unwrapping, the forward and the refund). */
export const BOX_CLAIM_GAS = 400_000n;
/** Claims a launch address keeps gas for, on top of its launch, each at the gas a claim may be given (CLAIM_GAS_LIMIT). */
export const CLAIMS_KEPT = 2n;
/** Gas price headroom: what a launch address is funded with is priced at twice today's gas price. */
const GAS_HEADROOM = 2n;
/** A HYPE claim runs only when it brings at least 1.5 times its gas. */
const WORTH_BPS = 15_000n;
const SIG_LIFE = 3_600n;
/** How many repoints recovery tries per launch. */
const REPOINTS_TRIED = 8;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// ── keys and addresses, all from the private account's seed ────────────────────────────────────────────────────

const seedHash = (core: GloamCore, tag: string, ...xs: bigint[]) =>
  BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, ...xs.map(() => ({ type: "uint256" }))], [tag, core.keys.noteSeed, ...xs])));
const seedKey = (core: GloamCore, tag: string, k: number) => privateKeyToAccount(toHex((seedHash(core, tag, BigInt(k)) % (SECP_N - 1n)) + 1n, { size: 32 }));

/** The controller key of the k-th launch's fee box (signs claims and repoints; never sends anything). */
export const boxController = (core: GloamCore, k: number): PrivateKeyAccount => seedKey(core, "cloak-launch-controller-v2", k);
/** The k-th launch's own address: sends the launch and the claims, keeps the first buy's tokens. */
export const devAccount = (core: GloamCore, k: number): PrivateKeyAccount => seedKey(core, "cloak-launch-dev-v2", k);
/** The k-th launch's salt: fixed by the seed, so a retry can only ever make the same box (and token). */
export const launchSalt = (core: GloamCore, k: number): Hex => toHex(seedHash(core, "cloak-launch-salt-v2", BigInt(k)), { size: 32 });

/** Receive-address indexes for fee boxes live above this (well clear of every other app's indexes). */
export const ROUTE_BASE = 2 ** 41;
/**
 * The receive-address index the k-th launch's box pays (j = 0), or its j-th repoint. Hashed from the seed, so the
 * index (public when the receive address shields) says nothing about how many launches came before.
 */
export const routeIndex = (core: GloamCore, k: number, j = 0): number => ROUTE_BASE + Number(seedHash(core, "cloak-launch-route-v2", BigInt(k), BigInt(j)) % 2n ** 40n);

// ── the private account ────────────────────────────────────────────────────────────────────────────────────────

/** What launching needs from the private account (the SDK's GloamPrivate). */
export interface LaunchAccount extends NoteAccount {
  cores: GloamCore[];
  receiveAddress(n: number): Promise<Address>;
  collectReceived(n: number, onStatus?: Status): Promise<unknown[]>;
}

/** A wallet for a seed-derived key, signing here and sending through `pub`'s RPC. */
export function seedWallet(pub: PublicClient, account: PrivateKeyAccount): WalletClient {
  return createWalletClient({ account, chain: pub.chain, transport: custom({ request: pub.request as never }) });
}

/** Make sure `to` holds `want` HYPE, cashing out what's missing from the private balance. Returns what was cashed out. */
export async function fundFromPrivate(core: GloamCore, to: Address, want: bigint, onStatus: Status = () => {}): Promise<bigint> {
  const pub = core.config.publicClient as PublicClient;
  const have = await pub.getBalance({ address: to });
  if (have >= want) return 0n;
  const gross = grossFor(want - have, await exitFeeBps(pub));
  onStatus("Cashing out to the launch address");
  const hs = (await core.withdraw(HYPE, to, gross, onStatus)) as Hex[];
  for (const h of hs) {
    const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 300_000 });
    if (r.status !== "success") throw new Error("The cash out to the launch address failed; your HYPE is still private.");
  }
  for (let i = 0; (await pub.getBalance({ address: to })) < want; i++) {
    if (i > 120) throw new Error("The cash out landed but the launch address is still short.");
    await new Promise((r) => setTimeout(r, 1000));
  }
  return gross;
}

async function gasFor(core: GloamCore, op: Address, gas: bigint, onStatus: Status): Promise<void> {
  const pub = core.config.publicClient as PublicClient;
  const gp = (await pub.getGasPrice()) * GAS_HEADROOM;
  if ((await pub.getBalance({ address: op })) >= gp * gas) return;
  onStatus("Topping up the launch address's gas");
  // enough for this and the next claims, so each claim doesn't need a cash out of its own
  await fundFromPrivate(core, op, gp * (gas > CLAIM_GAS_LIMIT * CLAIMS_KEPT ? gas : CLAIM_GAS_LIMIT * CLAIMS_KEPT), onStatus);
}

// ── the launcher ───────────────────────────────────────────────────────────────────────────────────────────────

/** The launcher's pads, by name, with their ids. */
export async function launcherPads(pub: PublicClient, launcher: Address): Promise<{ id: number; pad: Address; name: string }[]> {
  const n = Number(await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "padCount" }));
  return Promise.all(
    Array.from({ length: n }, async (_, id) => {
      const pad = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "pads", args: [BigInt(id)] })) as Address;
      return { id, pad, name: (await pub.readContract({ address: pad, abi: PAD_ABI, functionName: "name" }).catch(() => "?")) as string };
    }),
  );
}

/**
 * The id of our pad for a launchpad on this launcher: the pad at the address in our list, never one picked by the name
 * it reports (anyone can get a pad named "Kalos" queued and, 48 hours later, listed).
 */
export async function padIdOf(pub: PublicClient, launcher: LauncherDeployment, name: PadName): Promise<number> {
  const want = launcher.pads[name];
  if (!want) throw new Error(`${name} isn't available for private launches yet.`);
  const p = (await launcherPads(pub, launcher.address)).find((x) => x.pad.toLowerCase() === want.toLowerCase());
  if (!p) throw new Error(`${name} isn't listed on the launcher yet.`);
  return p.id;
}

/** The launchpad a pad of ours is for, or undefined for a pad that isn't ours. */
const padNameOf = (launcher: LauncherDeployment, pad: Address): LaunchpadName | undefined =>
  (Object.entries(launcher.pads) as [LaunchpadName, Address][]).find(([, a]) => a.toLowerCase() === pad.toLowerCase())?.[0];

/**
 * Deploy the launcher and the pads named (once per chain): every pad is listed while the launcher is still closed
 * (nobody can launch, so nobody can force a pad into the 48-hour queue), checked, and then the launcher is opened.
 * The admin is then offered to `admin` (a multisig), which accepts it. Returns the entry for DEPLOYMENTS.
 */
export async function deployLauncher(
  wallet: WalletClient,
  pub: PublicClient,
  admin: Address,
  pads: { name: "MontraPad" | "AscendPad" | "KalosPad"; args: (launcher: Address) => unknown[] }[],
): Promise<LauncherDeployment> {
  const send = async (hash: Hex) => {
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`Deployment step failed (${hash}).`);
    return rc;
  };
  const dep = async (name: string, args: unknown[]) => {
    const rc = await send(await wallet.deployContract({ abi: C[name].abi, bytecode: C[name].bytecode, args, account: wallet.account!, chain: pub.chain } as never));
    if (!rc.contractAddress) throw new Error(`${name} didn't deploy.`);
    return rc.contractAddress;
  };
  const call = (functionName: string, args: unknown[] = []) =>
    wallet.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName, args, account: wallet.account!, chain: pub.chain } as never).then(send);
  const launcher = await dep("CloakLauncher", [wallet.account!.address]);
  const out: LauncherDeployment = { address: launcher, pads: {} };
  for (const p of pads) {
    const pad = await dep(p.name, p.args(launcher));
    await call("queuePad", [pad]);
    out.pads[p.name.replace(/Pad$/, "") as LaunchpadName] = pad;
  }
  const listed = await launcherPads(pub, launcher);
  if (listed.length !== pads.length || Object.values(out.pads).some((a) => !listed.some((x) => x.pad.toLowerCase() === a!.toLowerCase())))
    throw new Error("The pads aren't all listed; the launcher was left closed.");
  await call("open");
  if (admin.toLowerCase() !== wallet.account!.address.toLowerCase()) await call("offerAdmin", [admin]);
  return out;
}

/** Constructor arguments of each pad on Elysium mainnet. */
export const PAD_ARGS = {
  MontraPad: (launcher: Address) => [launcher, "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7"],
  AscendPad: (launcher: Address) => [launcher, "0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19", "0xe0def4221b9840a610d4e7d55812a79a6431a8ec", "0xba876237b0f021a6c6d852d6c26e107997cc5e81", "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65"],
  KalosPad: (launcher: Address) => [launcher, "0x1331Ede3432dD5E71a0E84921541951624Bad62E"],
};

// ── launching ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface PrivateLaunch {
  /** The creator's k-th launch: its keys and addresses all come from k. */
  k: number;
  launcher: Address;
  pad: string;
  padId: number;
  token: Address;
  poolId: Hex;
  box: Address;
  /** What the creator fees come in (HYPE is address zero). */
  feeAsset: Address;
  /** Where the box pays (a receive address of the private account, unless repointed outside). */
  destination: Address;
  /** The launch's own address. */
  dev: Address;
  launchTx: Hex;
}

/** What a launch costs: the HYPE it sends, the gas its address keeps (launch and claims), and the note that pays it. */
export async function launchCost(pub: PublicClient, l: PadLaunch): Promise<{ value: bigint; gas: bigint; cashOut: bigint; note: bigint }> {
  const [gp, feeBps] = await Promise.all([pub.getGasPrice(), exitFeeBps(pub)]);
  const gas = gp * GAS_HEADROOM * (l.gas + CLAIM_GAS_LIMIT * CLAIMS_KEPT);
  const cashOut = l.value + gas;
  return { value: l.value, gas, cashOut, note: grossFor(cashOut, feeBps) };
}

/**
 * The k-th launch on this launcher, if it landed: its Launched event with k's controller, sent by k's launch address.
 * A launch someone else sent under this controller is skipped.
 */
export async function findLaunch(pub: PublicClient, core: GloamCore, launcher: LauncherDeployment, k: number, fromBlock = 0n): Promise<PrivateLaunch[]> {
  const controller = boxController(core, k).address;
  const dev = devAccount(core, k).address;
  const logs = await pub.getContractEvents({ address: launcher.address, abi: LAUNCHER_ABI, eventName: "Launched", args: { controller, sender: dev } as never, fromBlock });
  const out: PrivateLaunch[] = [];
  for (const log of logs) {
    const e = log.args as unknown as Record<string, unknown>;
    // the filter is on indexed topics; check again in case a node ignores it
    if ((e.controller as string).toLowerCase() !== controller.toLowerCase() || (e.sender as string).toLowerCase() !== dev.toLowerCase()) continue;
    const box = e.box as Address;
    const [destination, asset, wrapped, pad] = (await Promise.all(
      (["destination", "feeAsset", "wrapped", "pad"] as const).map((f) => pub.readContract({ address: box, abi: BOX_ABI, functionName: f })),
    )) as [Address, Address, Address, Address];
    // fees in wrapped HYPE (Ascend's WHYPE) are unwrapped by the box: they arrive as HYPE
    const feeAsset = wrapped !== zeroAddress && wrapped.toLowerCase() === asset.toLowerCase() ? zeroAddress : asset;
    out.push({ k, launcher: launcher.address, pad: padNameOf(launcher, pad) ?? "unknown", padId: Number(e.padId), token: e.token as Address, poolId: e.poolId as Hex, box, feeAsset, destination, dev, launchTx: log.transactionHash! });
  }
  return out;
}

/**
 * Launch privately: cash out the cost to the k-th launch address (skipped when an earlier try already funded it),
 * which calls the launcher. Safe to retry with the same k after any failure: a launch that already landed is
 * returned as it is (nothing is paid again), a send still pending is waited for, and if the launch failed its HYPE
 * waits at the launch address for the retry (or reclaimLaunchAddress).
 */
export async function launchPrivate(core: GloamCore, acct: LaunchAccount, launcher: LauncherDeployment, l: PadLaunch, k: number, onStatus: Status = () => {}): Promise<PrivateLaunch> {
  deriveNotes(acct);
  const pub = core.config.publicClient as PublicClient;
  const op = devAccount(core, k);
  const [latest, pending] = await Promise.all([pub.getTransactionCount({ address: op.address }), pub.getTransactionCount({ address: op.address, blockTag: "pending" })]);
  if (pending > latest) throw new Error("This launch's last send is still pending; try again in a minute.");
  const done = await findLaunch(pub, core, launcher, k);
  if (done.length) return done[0];
  if (!(await vaultTakes(pub, l.feeAsset))) throw new Error("This pairing can't be launched privately: its creator fees couldn't come back into the private balance.");
  const padId = await padIdOf(pub, launcher, l.pad);
  const controller = boxController(core, k).address;
  const destination = await acct.receiveAddress(routeIndex(core, k));
  const salt = launchSalt(core, k);
  const box = (await pub.readContract({ address: launcher.address, abi: LAUNCHER_ABI, functionName: "predictBox", args: [controller, op.address, salt] })) as Address;
  if ((await pub.getCode({ address: box }))?.length) throw new Error("This launch index was already used; use the next one (nextLaunchIndex).");
  const args = [BigInt(padId), l.params(box), { controller, destination }, salt] as const;
  const cost = await launchCost(pub, l);

  await fundFromPrivate(core, op.address, cost.cashOut, onStatus);
  onStatus(`Launching on ${l.pad}`);
  const { request } = await pub.simulateContract({ account: op, address: launcher.address, abi: LAUNCHER_ABI, functionName: "launch", args: args as never, value: l.value, gas: l.gas });
  const launchTx = await seedWallet(pub, op).writeContract(request as never);
  const rc = await pub.waitForTransactionReceipt({ hash: launchTx, timeout: 300_000 });
  if (rc.status !== "success") throw new Error("The launch failed; its HYPE is waiting at the launch address. Launch again to use it.");
  const found = await findLaunch(pub, core, launcher, k, rc.blockNumber);
  if (!found.length) throw new Error("The launch didn't go through.");
  return found[0];
}

// ── fees ───────────────────────────────────────────────────────────────────────────────────────────────────────

const isHype = (a: Address) => a.toLowerCase() === HYPE;
const held = (pub: PublicClient, asset: Address, who: Address) =>
  isHype(asset) ? pub.getBalance({ address: who }) : (pub.readContract({ address: asset, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>);

/**
 * A fee box's money: what a claim would bring now (run as a call, so it's right for every launchpad) and what's
 * already waiting at the destination.
 */
export async function feeView(pub: PublicClient, l: Pick<PrivateLaunch, "box" | "feeAsset" | "destination">): Promise<{ claimable: bigint; waiting: bigint }> {
  const [sim, waiting] = await Promise.all([
    pub.simulateContract({ address: l.box, abi: BOX_ABI, functionName: "claim", account: l.destination }).then((r) => r.result as readonly [bigint, bigint]).catch(() => [0n, 0n] as const),
    held(pub, l.feeAsset, l.destination),
  ]);
  return { claimable: isHype(l.feeAsset) ? sim[0] : sim[1], waiting };
}

/**
 * The gas a claim really needs. A plain estimate isn't enough: some launchpads (Ascend) swallow a call that ran out of
 * gas deep inside, so the lowest gas that doesn't revert can be one that brings nothing. The estimate is raised until
 * a claim with it brings what a claim with plenty of gas brings.
 */
export async function claimGasOf(pub: PublicClient, box: Address, from: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: BOX_ABI, functionName: "claim" });
  const brings = (gas: bigint) =>
    pub.call({ account: from, to: box, data, gas }).then((r) => (r.data && r.data.length >= 130 ? BigInt(r.data.slice(0, 66)) + BigInt(`0x${r.data.slice(66, 130)}`) : -1n)).catch(() => -1n);
  const full = await brings(CLAIM_GAS_LIMIT);
  let gas = await pub.estimateGas({ account: from, to: box, data }).catch(() => BOX_CLAIM_GAS);
  if (gas < BOX_CLAIM_GAS) gas = BOX_CLAIM_GAS;
  while (gas < CLAIM_GAS_LIMIT && (await brings(gas)) < full) gas = (gas * 3n) / 2n;
  return gas < CLAIM_GAS_LIMIT ? gas : CLAIM_GAS_LIMIT;
}

/** The receive-address index a box pays, or undefined when it was repointed outside the private account. */
export async function destinationIndex(core: GloamCore, acct: LaunchAccount, l: Pick<PrivateLaunch, "k" | "destination">): Promise<number | undefined> {
  for (let j = 0; j <= REPOINTS_TRIED; j++) {
    const n = routeIndex(core, l.k, j);
    if ((await acct.receiveAddress(n)).toLowerCase() === l.destination.toLowerCase()) return n;
  }
  return undefined;
}

/**
 * Claim a launch's creator fees into the private balance. HYPE fees: the controller signs a claim that refunds the
 * launch address's gas (refused when the fees don't cover it 1.5 times). Token fees (USDC, KNTQ): the launch address
 * sends the open claim and pays its gas. Then the receive address is shielded. What's already waiting there is
 * collected either way. A destination outside the private account is never collected here.
 */
export async function claimFees(core: GloamCore, acct: LaunchAccount, launch: PrivateLaunch, onStatus: Status = () => {}): Promise<{ claimed: bigint; refund: bigint; collected: bigint }> {
  deriveNotes(acct);
  const pub = core.config.publicClient as PublicClient;
  // where the box pays now (a repoint since this record was made moves it)
  const l = { ...launch, destination: (await pub.readContract({ address: launch.box, abi: BOX_ABI, functionName: "destination" })) as Address };
  const n = await destinationIndex(core, acct, l);
  if (n === undefined) throw new Error("This fee box pays an address outside your private balance; claim it from there.");
  const op = devAccount(core, l.k);
  const v = await feeView(pub, l);
  let claimed = 0n;
  let refund = 0n;
  if (isHype(l.feeAsset)) {
    const gp = await pub.getGasPrice();
    const claimGas = (await claimGasOf(pub, l.box, op.address)) + 40_000n;
    if (v.claimable * 10_000n >= gp * claimGas * WORTH_BPS) {
      refund = gp * claimGas;
      onStatus("Claiming your creator fees");
      await gasFor(core, op.address, (claimGas * 13n) / 10n + 60_000n, onStatus);
      const nonce = (await pub.readContract({ address: l.box, abi: BOX_ABI, functionName: "nonce" })) as bigint;
      const deadline = (await pub.getBlock()).timestamp + SIG_LIFE;
      const signature = await boxController(core, l.k).signTypedData({
        domain: { name: "CloakLaunchBox", version: "1", chainId: await pub.getChainId(), verifyingContract: l.box },
        types: { Claim: [{ name: "refund", type: "uint256" }, { name: "refundTo", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
        primaryType: "Claim",
        message: { refund, refundTo: op.address, nonce, deadline },
      });
      const before = v.waiting;
      const hash = await seedWallet(pub, op).sendTransaction({
        account: op, chain: pub.chain, to: l.box, gas: (claimGas * 13n) / 10n + 60_000n,
        data: encodeFunctionData({ abi: BOX_ABI, functionName: "claimWithRefund", args: [refund, op.address, deadline, signature] }),
      } as never);
      if ((await pub.waitForTransactionReceipt({ hash, timeout: 300_000 })).status !== "success") throw new Error("The fee claim failed.");
      claimed = (await held(pub, l.feeAsset, l.destination)) - before;
    } else if (v.waiting === 0n) throw new Error("Not worth claiming yet: the fees don't cover their own gas.");
  } else if (v.claimable > 0n) {
    onStatus("Claiming your creator fees");
    await gasFor(core, op.address, CLAIM_GAS_LIMIT, onStatus);
    const hash = await seedWallet(pub, op).sendTransaction({ account: op, chain: pub.chain, to: l.box, gas: CLAIM_GAS_LIMIT, data: encodeFunctionData({ abi: BOX_ABI, functionName: "claim" }) } as never);
    if ((await pub.waitForTransactionReceipt({ hash, timeout: 300_000 })).status !== "success") throw new Error("The fee claim failed.");
    claimed = (await held(pub, l.feeAsset, l.destination)) - v.waiting;
  } else if (v.waiting === 0n) throw new Error("Nothing to claim yet.");

  onStatus("Moving your fees into your private balance");
  let collected: bigint;
  if (isHype(l.feeAsset)) {
    const waiting = await held(pub, l.feeAsset, l.destination);
    await acct.collectReceived(n, onStatus);
    collected = waiting - (await held(pub, l.feeAsset, l.destination));
  } else collected = await collectAsset(acct, n, l.feeAsset, onStatus);
  return { claimed, refund, collected };
}

/**
 * Point a fee box at the j-th other receive address (j ≥ 1), or at `to` outside the private account. Signed by its
 * controller, sent by the launch address.
 */
export async function repointBox(core: GloamCore, acct: LaunchAccount, l: PrivateLaunch, j = 1, to?: Address): Promise<{ tx: Hex; destination: Address }> {
  deriveNotes(acct);
  const pub = core.config.publicClient as PublicClient;
  if (!to && (j < 1 || j > REPOINTS_TRIED)) throw new Error(`Repoint to receive addresses 1 to ${REPOINTS_TRIED}.`);
  const destination = to ?? (await acct.receiveAddress(routeIndex(core, l.k, j)));
  const op = devAccount(core, l.k);
  await gasFor(core, op.address, 150_000n, () => {});
  const nonce = (await pub.readContract({ address: l.box, abi: BOX_ABI, functionName: "nonce" })) as bigint;
  const deadline = (await pub.getBlock()).timestamp + SIG_LIFE;
  const signature = await boxController(core, l.k).signTypedData({
    domain: { name: "CloakLaunchBox", version: "1", chainId: await pub.getChainId(), verifyingContract: l.box },
    types: { Repoint: [{ name: "destination", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Repoint",
    message: { destination, nonce, deadline },
  });
  const tx = await seedWallet(pub, op).sendTransaction({ account: op, chain: pub.chain, to: l.box, data: encodeFunctionData({ abi: BOX_ABI, functionName: "repoint", args: [destination, deadline, signature] }) } as never);
  if ((await pub.waitForTransactionReceipt({ hash: tx, timeout: 300_000 })).status !== "success") throw new Error("The repoint failed.");
  return { tx, destination };
}

// ── recovery ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Has the k-th launch address ever been used: a send, or money waiting there? */
const devUsed = async (pub: PublicClient, core: GloamCore, k: number) => {
  const dev = devAccount(core, k).address;
  return (await pub.getTransactionCount({ address: dev })) > 0 || (await pub.getBalance({ address: dev })) > 0n;
};

/**
 * Every launch this private account made, on every launcher given, from the chain alone: for k = 0, 1, 2, … the
 * Launched events with k's controller and sent by k's launch address, until RECOVER_GAP indexes in a row were never
 * used (no launch, no send, no money at the launch address). A launch someone else sent under this controller is
 * skipped. The fee notes come back with recoverNotes (eloscape), like every other note.
 */
export async function recoverLaunches(pub: PublicClient, core: GloamCore, launchers: LauncherDeployment[] = LAUNCHERS, fromBlock = 0n): Promise<PrivateLaunch[]> {
  const out: PrivateLaunch[] = [];
  for (let k = 0, miss = 0; miss < RECOVER_GAP; k++) {
    let found = 0;
    for (const launcher of launchers) {
      const ls = await findLaunch(pub, core, launcher, k, fromBlock);
      out.push(...ls);
      found += ls.length;
    }
    // a used launch address with no launch (one that failed, or was reclaimed) still counts: later k may follow it
    if (found || (await devUsed(pub, core, k))) miss = 0;
    else miss++;
  }
  return out;
}

/** The next unused k: after every launch and every launch address ever used. */
export async function nextLaunchIndex(pub: PublicClient, core: GloamCore, launchers: LauncherDeployment[] = LAUNCHERS, fromBlock = 0n): Promise<number> {
  const found = await recoverLaunches(pub, core, launchers, fromBlock);
  let k = found.length ? Math.max(...found.map((l) => l.k)) + 1 : 0;
  while (await devUsed(pub, core, k)) k++;
  return k;
}

/** The first buy's tokens still at a launch address. */
export const devBalance = (pub: PublicClient, l: Pick<PrivateLaunch, "token" | "dev">) => held(pub, l.token, l.dev);

/**
 * Bring a launch address's HYPE back into the private balance (a failed launch's money, or gas it no longer needs),
 * keeping `keep` there: sent to the launch's receive address, which is then shielded.
 */
export async function reclaimLaunchAddress(core: GloamCore, acct: LaunchAccount, k: number, keep = 0n, onStatus: Status = () => {}): Promise<bigint> {
  deriveNotes(acct);
  const pub = core.config.publicClient as PublicClient;
  const op = devAccount(core, k);
  const [bal, gp] = await Promise.all([pub.getBalance({ address: op.address }), pub.getGasPrice()]);
  const maxFee = gp * GAS_HEADROOM;
  const n = routeIndex(core, k);
  const to = await acct.receiveAddress(n);
  const gas = ((await pub.estimateGas({ account: op.address, to, value: 1n }).catch(() => 60_000n)) * 12n) / 10n;
  const amount = bal - keep - maxFee * gas;
  if (amount <= 0n) throw new Error("Not enough at the launch address to be worth bringing back.");
  onStatus("Bringing the launch address's HYPE back into your private balance");
  const hash = await seedWallet(pub, op).sendTransaction({ account: op, chain: pub.chain, to, value: amount, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: gp } as never);
  if ((await pub.waitForTransactionReceipt({ hash, timeout: 300_000 })).status !== "success") throw new Error("The transfer from the launch address failed; its HYPE is still there.");
  await acct.collectReceived(n, onStatus);
  return amount;
}

