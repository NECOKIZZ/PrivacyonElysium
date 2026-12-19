/**
 * One-transaction private launches (CloakLauncher.launchFromNote) on a fork of Elysium mainnet, with Gloam's real
 * post-quantum vault and our own keeper sending them: one private HYPE note pays the launch, the keeper's tip and the
 * launch address's gas for its claims, through a one-time escrow.
 *
 *  1. Montra, first buy sent to an address Alice chose (buyTo); the keeper is paid back; the launch address held
 *     nothing before the launch; her creator fees come back into the private balance; a retry pays nothing again.
 *  2. Ascend (WHYPE), the first buy kept at the launch address.
 *  3. The two-step launch (launchPrivate) with buyTo too, and both kinds make the same box for a k: never twice.
 *  4. What the keeper refuses: a launch that doesn't tip it, or tips too little; a copy re-signed by someone else;
 *     a copy pointing the first buy elsewhere; a replay of a launch that landed. None of them moves a note.
 *  5. Someone sends a launch's note out alone: the keeper's same call puts it back into the private balance (the
 *     refund note); another one is taken out by its one-time exit key instead.
 *  6. A new device finds every launch from the seed.
 *
 *   node scripts/build-launch.mjs && npm run test:launch:note
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  createPublicClient, createWalletClient, decodeFunctionData, encodeAbiParameters, encodeFunctionData, formatEther, http, keccak256, parseAbi, parseEther, toHex, zeroAddress,
  type Address, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, walletCoreSubmitter, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import { ABI as MONTRA, launchRows, montraAddresses, tokenInfo } from "../projects/montra/src/index.js";
import {
  LAUNCHER_ABI, LaunchRefunded, NOTE_SPEND_GAS, PAD_ARGS, ascendLaunch, boxController, claimFees, deployLauncher, devAccount, findLaunch,
  launchFromNote, launchPrivate, launchSalt, montraLaunch, noteLaunchCost, noteLaunchExit, recoverLaunches, type NoteEscrowKey, type PadLaunch, type PreparedNoteLaunch,
} from "../projects/launch/src/index.js";
import { createKeeper } from "../services/keeper/src/keeper.js";

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const VAULT = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)", "function isSpent(bytes32) view returns (bool)"]);
const ESCROW_KEY_TYPE = [{ type: "tuple", components: [
  { name: "nullifier", type: "bytes32" }, { name: "amount", type: "uint256" }, { name: "actionHash", type: "bytes32" }, { name: "refundCommitment", type: "bytes32" },
  { name: "refundAmount", type: "uint256" }, { name: "exitKey", type: "address" }, { name: "deadline", type: "uint256" },
] }] as const;
const PORT = 8614;
const RPC = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const log = (...a: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
let failures = 0, checks = 0;
const check = (ok: boolean, what: string) => (checks++, console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`), ok || failures++);
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
const ROOT = join(import.meta.dirname, "..");
const useAnvil = spawnSync("anvil", ["--version"]).status === 0;
const node = useAnvil
  ? spawn("anvil", ["--fork-url", process.env.FORK_URL ?? ELYSIUM_RPC, "--chain-id", String(ELYSIUM_MAINNET), "--port", String(PORT), "--silent", "--fork-header", "User-Agent: curl/8.5.0"], { stdio: "ignore" })
  : spawn(join(ROOT, "node_modules", ".bin", "hardhat"), ["--config", join(ROOT, "test", "hardhat.fork.config.ts"), "node", "--port", String(PORT)], { cwd: ROOT, stdio: "ignore", env: { ...process.env, FORK_URL: process.env.FORK_URL ?? ELYSIUM_RPC } });
process.on("exit", () => node.kill());
for (let i = 0; ; i++) {
  try { await rpc("eth_chainId"); break; } catch { if (i > 600) throw new Error("the fork did not start"); await sleep(100); }
}
const NS = useAnvil ? "anvil" : "hardhat";
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const T = http(RPC, { timeout: 300_000, retryCount: 3 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const W = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const [alice, bob, deployer, relayer, seater, mallory] = [W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey())];
for (const w of [alice, bob, deployer, relayer, seater, mallory]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("1000"))]);
const carol = privateKeyToAccount(generatePrivateKey()).address; // where Alice sends a first buy: an address of her choice
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const step = (s: string) => log("   ", s);
const tok = (t: Address, a: Address) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);

try {
  log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);
  const L = await deployLauncher(deployer as never, pub, deployer.account.address, [
    { name: "MontraPad", args: PAD_ARGS.MontraPad },
    { name: "AscendPad", args: PAD_ARGS.AscendPad },
  ]);
  check(((await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "vault" })) as string).toLowerCase() === PRIVACY.gloamVault.toLowerCase(), "the launcher spends notes of Gloam's vault");

  // our keeper: Cloak's relay code for the vault, our rules for the launcher (it must be tipped)
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: [], launchers: [L.address], hourlySpendWei: parseEther("50"), log: (...a) => log("    keeper:", ...a) });
  const keeperAt = seater.account.address;
  const send = (c: { to: Address; data: Hex }) => keeper.submit({ kind: "launch", ...c });
  const A = await GloamPrivate.unlock(alice, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit: (c: never) => keeper.submit(c), logChunk: 50_000n } as never);
  const core = A.cores[0] as GloamCore;
  const privateOf = async (c: GloamCore = core) => (await c.sync(), c.ownNotes(HYPE).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 40 HYPE (the one public step)");
  await A.shieldHype(alice, parseEther("40"));
  const row = (await launchRows(pub)).find((r) => r.quote.toLowerCase() === HYPE)!;
  const montra = (name: string, devBuy: bigint) => montraLaunch(pub, { name, symbol: name.slice(0, 4).toUpperCase(), choice: row.choice, devBuy, split: { creator: 10_000, holders: 0 } });

  // ── 1. Montra, first buy to Carol ──
  log("1. Alice launches on Montra in one transaction (0.5 HYPE first buy, sent to an address she chose)");
  const lm = await montra("Note Montra", parseEther("0.5"));
  const cost = await noteLaunchCost(pub, lm);
  log(`   note ${formatEther(cost.note)} HYPE: launch ${formatEther(cost.value)}, claims' gas ${formatEther(cost.gas)}, keeper's tip ${formatEther(cost.tip)}`);
  const priv0 = await privateOf();
  const keeper0 = await pub.getBalance({ address: keeperAt });
  const dev0 = devAccount(core, 0).address;
  check((await pub.getBalance({ address: dev0 })) === 0n, "launch address 0 holds nothing before the launch");
  const m = await launchFromNote(core, A as never, L, lm, 0, { tipTo: keeperAt, buyTo: carol, send }, step);
  const rc = await pub.getTransactionReceipt({ hash: m.launchTx });
  const tx = await pub.getTransaction({ hash: m.launchTx });
  log(`   the launch's forward used ${rc.gasUsed} gas (estimated launch ${lm.gas}, note spend allowance ${NOTE_SPEND_GAS})`);
  check(rc.gasUsed < 32_000_000n, "the whole launch fits one transaction's gas (under 32M)");
  check(tx.from.toLowerCase() === keeperAt.toLowerCase(), "our keeper sent it; Alice's wallet sent nothing");
  check((await tok(m.token, carol)) > 0n && (await tok(m.token, dev0)) === 0n, "the first buy's tokens went to the address Alice chose");
  check((await pub.getTransactionCount({ address: dev0 })) === 0 && (await pub.getBalance({ address: dev0 })) >= cost.gas / 2n, "the launch address never sent anything and holds the gas for its claims");
  const keeperNet = (await pub.getBalance({ address: keeperAt })) - keeper0;
  log(`   the keeper's net: ${formatEther(keeperNet)} HYPE (tip ${formatEther(cost.tip)}, staged parts and the call paid from it)`);
  check(keeperNet >= 0n, "the tip paid the keeper back in full (parts and the call)");
  const spent = priv0 - (await privateOf());
  check(spent === cost.note, `the private balance paid exactly the one note (${formatEther(spent)} HYPE)`);
  check((await findLaunch(pub, core, L, 0)).length === 1, "findLaunch finds it (its controller, sent for launch address 0)");
  const again = await launchFromNote(core, A as never, L, lm, 0, { tipTo: keeperAt, send }, step);
  check(again.box === m.box && (await privateOf()) === priv0 - spent, "a retry with the same index returns the launch and pays nothing again");
  // traders trade, Alice claims with the launch address's own gas
  const { router: mr } = await montraAddresses(pub);
  const info = await tokenInfo(pub, m.token);
  await wait(await bob.writeContract({ address: mr, abi: MONTRA.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: info.buyZeroForOne, amountIn: parseEther("30"), minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: parseEther("30") }));
  const p1 = await privateOf();
  const r = await claimFees(core, A as never, m, step);
  check(r.collected > 0n && (await privateOf()) - p1 === r.collected, `the creator fees came back into the private balance (${formatEther(r.collected)} HYPE) with no cash out for gas`);

  // ── 2. Ascend ──
  log("2. Alice launches on Ascend in one transaction (WHYPE, 0.2 HYPE first buy kept at the launch address)");
  const la = ascendLaunch({ name: "Note Ascend", symbol: "NASC", metadataURI: "ipfs://note-ascend", pairing: "HYPE", devBuy: parseEther("0.2") });
  const a = await launchFromNote(core, A as never, L, la, 1, { tipTo: keeperAt, send }, step);
  const arc = await pub.getTransactionReceipt({ hash: a.launchTx });
  log(`   the Ascend launch's forward used ${arc.gasUsed} gas`);
  check(arc.gasUsed < 32_000_000n && a.pad === "Ascend" && (await tok(a.token, devAccount(core, 1).address)) > 0n, "launched on Ascend; the first buy stayed at launch address 1");

  // ── 3. two-step with buyTo; one box per k ──
  log("3. The two-step launch takes buyTo too, and a k launches once whichever way");
  const two = await launchPrivate(core, A as never, L, await montra("Two Step", parseEther("0.1")), 2, step, { buyTo: carol });
  check((await tok(two.token, carol)) > 0n && (await tok(two.token, devAccount(core, 2).address)) === 0n, "launchPrivate sent the first buy to the address Alice chose");
  const twoAgain = await launchFromNote(core, A as never, L, await montra("Two Step", parseEther("0.1")), 2, { tipTo: keeperAt, send }, step);
  check(twoAgain.box === two.box, "a note launch for the same k finds the two-step launch: same box, nothing new");

  // ── 4. what the keeper refuses ──
  log("4. The keeper refuses what it shouldn't send, and no note moves");
  let held: { to: Address; data: Hex } | undefined;
  const hold = async (c: { to: Address; data: Hex }) => ((held = c), Promise.reject(new Error("held")));
  const lr = await montra("Refused", 0n);
  const before4 = await privateOf();
  const e1 = await refused(launchFromNote(core, A as never, L, lr, 3, { tipTo: mallory.account.address, send }, step));
  check(!!e1 && /tips this keeper/.test(e1), `a launch that tips someone else is refused (${e1?.split("\n")[0]})`);
  const e2 = await refused(launchFromNote(core, A as never, L, lr, 3, { tipTo: keeperAt, tip: 1000n, send }, step));
  check(!!e2 && /doesn't cover/.test(e2), `a tip that doesn't cover the gas is refused (${e2?.split("\n")[0]})`);
  await refused(launchFromNote(core, A as never, L, lr, 3, { tipTo: keeperAt, send: hold }, step));
  const d = decodeFunctionData({ abi: LAUNCHER_ABI, data: held!.data });
  const args = [...(d.args as unknown[])];
  const resigned = [...args];
  resigned[5] = await mallory.account.sign({ hash: toHex(1n, { size: 32 }) });
  const e3 = await refused(send({ to: L.address, data: encodeFunctionData({ abi: LAUNCHER_ABI, functionName: "launchFromNote", args: resigned as never }) }));
  check(!!e3 && /would fail/.test(e3), "a copy signed by anyone but the box's controller is refused (it fails in simulation)");
  const x = args[1] as { payout: { buyTo: Address } };
  const redirected = [...args];
  redirected[1] = { ...x, payout: { ...x.payout, buyTo: mallory.account.address } };
  const e4 = await refused(send({ to: L.address, data: encodeFunctionData({ abi: LAUNCHER_ABI, functionName: "launchFromNote", args: redirected as never }) }));
  check(!!e4 && /would fail/.test(e4), "a copy that sends the first buy elsewhere names another escrow: the vault refuses its proof");
  const nul = (args[0] as { nullifier: Hex }).nullifier;
  check(!(await pub.readContract({ address: PRIVACY.gloamVault, abi: VAULT, functionName: "isSpent", args: [nul] })), "the held launch's note never left the vault");
  check((await privateOf()) === before4, "none of the refused launches cost Alice anything");
  let replay: Hex | undefined;
  await launchFromNote(core, A as never, L, await montra("Replay", 0n), 4, { tipTo: keeperAt, send: async (c) => ((replay = c.data), send(c)) }, step);
  const e5 = await refused(send({ to: L.address, data: replay! }));
  check(!!e5 && /would fail/.test(e5), "replaying a launch that landed is refused: its escrow was used");

  // ── 4b. someone launches first with Alice's launch address and salt, under a controller of their own ──
  log("4b. Mallory launches first naming Alice's next launch address and salt (seen in the staged parts), her own controller");
  const M = await GloamPrivate.unlock(mallory, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit: (c: never) => keeper.submit(c), logChunk: 50_000n } as never);
  const mcore = M.cores[0] as GloamCore;
  await M.shieldHype(mallory, parseEther("5"));
  const kA = 7;
  const aliceDev = devAccount(core, kA).address;
  const aliceSalt = launchSalt(core, kA);
  const mController = privateKeyToAccount(generatePrivateKey());
  const lm7 = await montra("Squat", 0n);
  const mBox = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "predictBox", args: [mController.address, aliceDev, aliceSalt] })) as Address;
  const mx = { padId: 0n, params: lm7.params(mBox), box: { controller: mController.address, destination: mallory.account.address }, salt: aliceSalt, payout: { buyTo: zeroAddress, gasTo: aliceDev, tipTo: keeperAt, tip: (await noteLaunchCost(pub, lm7)).tip } };
  const mNoteAmount = parseEther("0.2");
  const mNote = await mcore.exactNote(HYPE, mNoteAmount);
  const mRefundAmount = mNoteAmount - mNoteAmount / 100n;
  const mRefund = await mcore.depositFor(HYPE, mRefundAmount);
  const mNul = toHex(mNote.nullifier, { size: 32 });
  const mKey: NoteEscrowKey = {
    nullifier: mNul, amount: mNoteAmount, actionHash: (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "launchHash", args: [mx] })) as Hex,
    refundCommitment: mRefund.deposit.commitment, refundAmount: mRefundAmount, exitKey: mallory.account.address, deadline: 2n ** 40n,
  };
  const mEscrow = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "escrowFor", args: [mKey] })) as Address;
  const mDigest = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "controllerDigest", args: [keccak256(encodeAbiParameters(ESCROW_KEY_TYPE, [mKey]))] })) as Hex;
  const ms = await mcore.spendProof(mNote, mEscrow);
  const squat = await refused(send({
    to: L.address,
    data: encodeFunctionData({ abi: LAUNCHER_ABI, functionName: "launchFromNote", args: [{ proof: ms.proof, root: ms.root, nullifier: ms.nullifier, amount: ms.amount }, mx, { proof: mRefund.deposit.proof, commitment: mRefund.deposit.commitment, amount: mRefundAmount }, mallory.account.address, 2n ** 40n, await mController.sign({ hash: mDigest })] as never }),
  }));
  log(`   Mallory's launch: ${squat ?? "landed"}`);
  check(squat === null, "(Mallory's own launch lands: it's hers, under her controller)");
  const a7 = await refused(launchFromNote(core, A as never, L, await montra("Alice Seven", 0n), kA, { tipTo: keeperAt, send }, step));
  check(a7 === null, `Alice's own launch with that index still goes through (${a7?.split("\n")[0] ?? "it did"})`);

  // ── 5. a note sent out alone: refund, or exit ──
  log("5. Mallory sends a launch's note out alone, before the keeper's call");
  const stage = walletCoreSubmitter(pub, mallory as never);
  async function frontRun(c: { to: Address; data: Hex }): Promise<{ key: NoteEscrowKey; escrow: Address }> {
    const [s, nx, rf, exitKey, deadline] = decodeFunctionData({ abi: LAUNCHER_ABI, data: c.data }).args as unknown as [{ proof: Hex; root: Hex; nullifier: Hex; amount: bigint }, unknown, { commitment: Hex; amount: bigint }, Address, bigint];
    const actionHash = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "launchHash", args: [nx] })) as Hex;
    const key: NoteEscrowKey = { nullifier: s.nullifier, amount: s.amount, actionHash, refundCommitment: rf.commitment, refundAmount: rf.amount, exitKey, deadline };
    const escrow = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "escrowFor", args: [key] })) as Address;
    await wait(await stage({ kind: "unshield", to: PRIVACY.gloamVault, data: encodeFunctionData({ abi: VAULT, functionName: "unshield", args: [s.proof, s.root, s.nullifier, HYPE, escrow, s.amount] }) } as never));
    return { key, escrow };
  }
  const p5 = await privateOf();
  const lf = await montra("Front Run", 0n);
  const c5 = await noteLaunchCost(pub, lf);
  const n5 = c5.note;
  const k5 = await pub.getBalance({ address: keeperAt });
  let fr5: { key: NoteEscrowKey; escrow: Address } | undefined;
  const e6 = await launchFromNote(core, A as never, L, lf, 5, { tipTo: keeperAt, send: async (c) => ((fr5 = await frontRun(c)), send(c)) }, step).then(() => null, (e) => e);
  check(e6 instanceof LaunchRefunded, "the keeper's call put the note back: LaunchRefunded");
  const back = (await privateOf()) - (p5 - n5);
  check(back > 0n && back === fr5!.key.refundAmount && back >= (n5 - n5 / 100n - c5.tip) * 99n / 100n, `the refund note is in Alice's private balance: the note less the exit fee and the tip (${formatEther(back)} of ${formatEther(n5)} HYPE)`);
  check((await pub.getBalance({ address: keeperAt })) > k5, "the refund paid the keeper too: it didn't send it for free");
  check((await findLaunch(pub, core, L, 5)).length === 0, "and nothing was launched");
  let fr: { key: NoteEscrowKey; escrow: Address } | undefined;
  let kept: PreparedNoteLaunch | undefined;
  const e8 = await launchFromNote(core, A as never, L, await montra("Exit Way", 0n), 6, { tipTo: keeperAt, onPrepared: (p) => (kept = p), send: async (c) => ((fr = await frontRun(c)), Promise.reject(new Error("held"))) }, step).then(() => null, (e) => e);
  check(!!kept && (e8 as { prepared?: PreparedNoteLaunch })?.prepared === kept && kept.escrow === fr!.escrow, "the app is handed the prepared launch (its escrow key), and gets it back on the error");
  const waiting = await pub.getBalance({ address: fr!.escrow });
  const exitTo = privateKeyToAccount(generatePrivateKey()).address;
  const e7 = await refused(noteLaunchExit(core, L.address, { ...fr!.key, exitKey: mallory.account.address }, exitTo, (c) => mallory.sendTransaction({ to: c.to, data: c.data }).then(wait).then((r) => r.transactionHash)));
  check(!!e7, "nobody else can take a waiting escrow out");
  await noteLaunchExit(core, L.address, kept!.key, exitTo, (c) => mallory.sendTransaction({ to: c.to, data: c.data }).then(wait).then((r) => r.transactionHash));
  check(waiting > 0n && (await pub.getBalance({ address: exitTo })) === waiting, `its one-time exit key took the waiting ${formatEther(waiting)} HYPE out to the address it signed for`);

  // ── 6. recovery ──
  log("6. A new device finds every launch from the seed alone");
  const B = await GloamPrivate.unlock(alice, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit: (c: never) => keeper.submit(c), logChunk: 50_000n } as never);
  const found = await recoverLaunches(pub, B.cores[0] as GloamCore, [L]);
  check([0, 1, 2, 4, 7].every((k) => found.some((f) => f.k === k)) && found.length === 5, `recoverLaunches finds launches 0, 1, 2, 4 and 7, not Mallory's (found ${found.map((f) => f.k).join(",")})`);
  check(found.every((f) => f.dev === devAccount(core, f.k).address && boxController(core, f.k).address !== zeroAddress), "each under its own launch address and controller");
} catch (e) {
  console.error(e);
  failures++;
}
log(`${checks - failures}/${checks} checks passed${failures ? `, ${failures} failed` : ""}`);
node.kill();
process.exit(failures ? 1 : 0);
