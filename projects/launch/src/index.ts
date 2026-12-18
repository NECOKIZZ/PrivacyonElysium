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
 *  - Receive-address indexes are hashed from the seed and k, so the indexes seen on chain don't count launches.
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
import { HYPE, collectAsset, exitFeeBps, grossFor, recoverCollected, vaultTakes, type Status } from "@privacy-for-elysium/eloscape";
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

/** Cloak's launchers on Elysium mainnet, newest first: none deployed yet (deployLauncher). Recovery scans them all. */
export const LAUNCHERS: Address[] = [];

/** Launch indexes k with no launch for this many in a row end a recovery scan. */
const RECOVER_GAP = 5;
/** Gas a box claim costs at most (the launchpad's claim, unwrapping, the forward and the refund). */
export const BOX_CLAIM_GAS = 400_000n;
/** Claims a launch address keeps gas for, on top of its launch. */
export const CLAIMS_KEPT = 4n;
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

/** Receive-address indexes for fee boxes live above this (well clear of every other app's indexes). */
export const ROUTE_BASE = 2 ** 41;
/**
 * The receive-address index the k-th launch's box pays (j = 0), or its j-th repoint. Hashed from the seed, so the
 * index (public when the receive address shields) says nothing about how many launches came before.
 */
export const routeIndex = (core: GloamCore, k: number, j = 0): number => ROUTE_BASE + Number(seedHash(core, "cloak-launch-route-v2", BigInt(k), BigInt(j)) % 2n ** 40n);

// ── the private account ────────────────────────────────────────────────────────────────────────────────────────

/** What launching needs from the private account (the SDK's GloamPrivate). */
export interface LaunchAccount {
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
  const need = (await pub.getGasPrice()) * GAS_HEADROOM * gas;
  if ((await pub.getBalance({ address: op })) >= need) return;
  onStatus("Topping up the launch address's gas");
  await fundFromPrivate(core, op, need * CLAIMS_KEPT, onStatus);
}

// ── the launcher ───────────────────────────────────────────────────────────────────────────────────────────────

/** The launcher's pads, by name, with their ids. */
export async function launcherPads(pub: PublicClient, launcher: Address): Promise<{ id: number; pad: Address; name: string }[]> {
  const n = Number(await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "padCount" }));
  return Promise.all(
    Array.from({ length: n }, async (_, id) => {
      const pad = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "pads", args: [BigInt(id)] })) as Address;
      return { id, pad, name: (await pub.readContract({ address: pad, abi: PAD_ABI, functionName: "name" })) as string };
    }),
  );
}

export async function padIdOf(pub: PublicClient, launcher: Address, name: PadName): Promise<number> {
  const p = (await launcherPads(pub, launcher)).find((x) => x.name === name);
  if (!p) throw new Error(`${name} isn't listed on this launcher yet.`);
  return p.id;
}

/**
 * Deploy the launcher and the pads named (once per chain), listing them at once (before any launch). Pads added later
 * go through queuePad and the 48-hour wait. `admin` should be a multisig.
 */
export async function deployLauncher(
  wallet: WalletClient,
  pub: PublicClient,
  admin: Address,
  pads: { name: "MontraPad" | "AscendPad" | "KalosPad"; args: (launcher: Address) => unknown[] }[],
): Promise<{ launcher: Address; pads: Address[] }> {
  const dep = async (name: string, args: unknown[]) => {
    const hash = await wallet.deployContract({ abi: C[name].abi, bytecode: C[name].bytecode, args, account: wallet.account!, chain: pub.chain } as never);
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (!rc.contractAddress) throw new Error(`${name} didn't deploy.`);
    return rc.contractAddress;
  };
  const launcher = await dep("CloakLauncher", [wallet.account!.address]);
  const out: Address[] = [];
  for (const p of pads) {
    const pad = await dep(p.name, p.args(launcher));
    const h = await wallet.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "queuePad", args: [pad], account: wallet.account!, chain: pub.chain } as never);
    await pub.waitForTransactionReceipt({ hash: h });
    out.push(pad);
  }
  if (admin.toLowerCase() !== wallet.account!.address.toLowerCase()) {
    const h = await wallet.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "offerAdmin", args: [admin], account: wallet.account!, chain: pub.chain } as never);
    await pub.waitForTransactionReceipt({ hash: h });
  }
  return { launcher, pads: out };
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
  const gas = gp * GAS_HEADROOM * (l.gas + BOX_CLAIM_GAS * CLAIMS_KEPT);
  const cashOut = l.value + gas;
  return { value: l.value, gas, cashOut, note: grossFor(cashOut, feeBps) };
}

/**
 * Launch privately: cash out the cost to the k-th launch address (skipped when an earlier try already funded it),
 * which calls the launcher. If the launch fails the HYPE waits at the launch address: try again with the same k, or
 * bring it back with reclaimLaunchAddress.
 */
export async function launchPrivate(core: GloamCore, acct: LaunchAccount, launcher: Address, l: PadLaunch, k: number, onStatus: Status = () => {}): Promise<PrivateLaunch> {
  const pub = core.config.publicClient as PublicClient;
  if (!(await vaultTakes(pub, l.feeAsset))) throw new Error("This pairing can't be launched privately: its creator fees couldn't come back into the private balance.");
  const padId = await padIdOf(pub, launcher, l.pad);
  const op = devAccount(core, k);
  const controller = boxController(core, k).address;
  const destination = await acct.receiveAddress(routeIndex(core, k));
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const box = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "predictBox", args: [controller, op.address, salt] })) as Address;
  const args = [BigInt(padId), l.params(box), { controller, destination }, salt] as const;
  const cost = await launchCost(pub, l);

  await fundFromPrivate(core, op.address, cost.cashOut, onStatus);
  onStatus(`Launching on ${l.pad}`);
  const { request } = await pub.simulateContract({ account: op, address: launcher, abi: LAUNCHER_ABI, functionName: "launch", args: args as never, value: l.value, gas: l.gas });
  const launchTx = await seedWallet(pub, op).writeContract(request as never);
  const rc = await pub.waitForTransactionReceipt({ hash: launchTx, timeout: 300_000 });
  if (rc.status !== "success") throw new Error("The launch failed; its HYPE is waiting at the launch address. Launch again to use it.");
  for (const log of rc.logs) {
    if (log.address.toLowerCase() !== launcher.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: LAUNCHER_ABI, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      if (e.eventName !== "Launched") continue;
      return { k, launcher, pad: l.pad, padId, token: e.args.token as Address, poolId: e.args.poolId as Hex, box: e.args.box as Address, feeAsset: l.feeAsset, destination, dev: op.address, launchTx };
    } catch {}
  }
  throw new Error("The launch didn't go through.");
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

/** Gas a claim is given when it's sent by the launch address itself (only what's used is paid). */
const CLAIM_GAS_LIMIT = 3_000_000n;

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
export async function claimFees(core: GloamCore, acct: LaunchAccount, l: PrivateLaunch, onStatus: Status = () => {}): Promise<{ claimed: bigint; refund: bigint; collected: bigint }> {
  const pub = core.config.publicClient as PublicClient;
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

/**
 * Every launch this private account made, on every launcher given, from the chain alone: for k = 0, 1, 2, … the
 * Launched events with k's controller and sent by k's launch address, until RECOVER_GAP indexes in a row have none
 * (and no money waits at their launch address). A launch someone else sent under this controller is skipped.
 */
export async function recoverLaunches(pub: PublicClient, core: GloamCore, launchers: Address[] = LAUNCHERS, fromBlock = 0n): Promise<PrivateLaunch[]> {
  const out: PrivateLaunch[] = [];
  const names = new Map<string, string>();
  for (let k = 0, miss = 0; miss < RECOVER_GAP; k++) {
    const controller = boxController(core, k).address;
    const dev = devAccount(core, k).address;
    let found = 0;
    for (const launcher of launchers) {
      const logs = await pub.getContractEvents({ address: launcher, abi: LAUNCHER_ABI, eventName: "Launched", args: { controller, sender: dev } as never, fromBlock });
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
        if (!names.has(pad)) names.set(pad, (await pub.readContract({ address: pad, abi: PAD_ABI, functionName: "name" }).catch(() => "?")) as string);
        out.push({ k, launcher, pad: names.get(pad)!, padId: Number(e.padId), token: e.token as Address, poolId: e.poolId as Hex, box, feeAsset, destination, dev, launchTx: log.transactionHash! });
        found++;
      }
    }
    // a funded launch address with no launch (a launch that failed) still counts: its HYPE must be found
    if (found || (await pub.getBalance({ address: dev })) > 0n) miss = 0;
    else miss++;
  }
  return out;
}

/**
 * Rebuild the notes of token fee sweeps whose sealed memo never went out (a device lost mid-sweep), for each launch
 * paid in a token: from its receive addresses (its own and its repoints) and the chain alone. Returns how many.
 */
export async function recoverFeeSweeps(core: GloamCore, acct: LaunchAccount, launches: PrivateLaunch[]): Promise<number> {
  let found = 0;
  for (const l of launches) {
    if (isHype(l.feeAsset)) continue;
    for (let j = 0; j <= REPOINTS_TRIED; j++) found += await recoverCollected(acct, routeIndex(core, l.k, j), [l.feeAsset]);
  }
  return found;
}

/** The next unused k: after every launch and every launch address holding money. */
export async function nextLaunchIndex(pub: PublicClient, core: GloamCore, launchers: Address[] = LAUNCHERS, fromBlock = 0n): Promise<number> {
  const found = await recoverLaunches(pub, core, launchers, fromBlock);
  let k = found.length ? Math.max(...found.map((l) => l.k)) + 1 : 0;
  while ((await pub.getBalance({ address: devAccount(core, k).address })) > 0n || (await pub.getTransactionCount({ address: devAccount(core, k).address })) > 0) k++;
  return k;
}

/** The first buy's tokens still at a launch address. */
export const devBalance = (pub: PublicClient, l: Pick<PrivateLaunch, "token" | "dev">) => held(pub, l.token, l.dev);

/**
 * Bring a launch address's HYPE back into the private balance (a failed launch's money, or gas it no longer needs),
 * keeping `keep` there: sent to the launch's receive address, which is then shielded.
 */
export async function reclaimLaunchAddress(core: GloamCore, acct: LaunchAccount, k: number, keep = 0n, onStatus: Status = () => {}): Promise<bigint> {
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

