/**
 * Private Montra launches through Cloak's launcher, end to end, on a fork of Elysium MAINNET (99901): Montra's real
 * factory, hook, router, lens and splitters, Gloam's real post-quantum vault and proof stage, Cloak's real receive
 * contract, real zero-knowledge proofs. The launcher (and its fee-box implementation) is the only thing deployed.
 *
 *   node scripts/build-feebox.mjs && npm run test:montra:launcher
 *   (anvil on PATH, or the Hardhat node this repo installs; network access to the Elysium RPC and jsDelivr)
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, decodeFunctionData, encodeFunctionData, formatEther, http, parseAbi, parseEther, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore, walletCoreSubmitter } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import {
  ABI, BUILDER_CODE, FEE_BOX_ABI, LAUNCHER_ABI, LaunchRefunded, builderSuffix, claimFeeBox, deployLauncher, devAccount, devBalance, feeBoxView, feeController, feeRouteIndex,
  launchCost, launchExit, launchPrivate, launchRows, montraAddresses, nextLaunchIndex, prepareLaunch, recoverLaunches, repointFeeBox, sendLaunch, tokenInfo, type PreparedLaunch, type PrivateLaunch,
} from "../projects/montra/src/index.js";

const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)", "function isSpent(bytes32) view returns (bool)"]);

const PORT = 8598;
const RPC = `http://127.0.0.1:${PORT}`;
const KEYS = { alice: generatePrivateKey(), bob: generatePrivateKey(), deployer: generatePrivateKey(), relayer: generatePrivateKey(), stranger: generatePrivateKey() };
const BUILDER_FEE_TO = privateKeyToAccount(generatePrivateKey()).address;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const log = (...a: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
}
async function rejects(p: Promise<unknown>, re: RegExp): Promise<boolean> {
  try { await p; return false; } catch (e) { const m = (e as Error).message; if (!re.test(m)) console.log("     (rejected with:", m.split("\n")[0], ")"); return re.test(m); }
}
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

// ── fork: anvil if it's installed, else Hardhat's node ──────────────────────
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
const wallet = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const alice = wallet(KEYS.alice), bob = wallet(KEYS.bob), deployer = wallet(KEYS.deployer), relayer = wallet(KEYS.relayer), stranger = wallet(KEYS.stranger);
for (const a of [alice, bob, deployer, relayer, stranger]) await rpc(`${NS}_setBalance`, [a.account.address, toHex(parseEther("500"))]);

/** Sends a call too big for one transaction (a post-quantum spend) in parts through GloamProofStage, as Cloak's relay does. */
const staged = walletCoreSubmitter(pub, relayer as never);
/** Stand-in for Cloak's relay: sends the exact call it is given, from its own wallet. */
const sent: Hex[] = [];
async function submit(call: { kind: string; to: Address; data: Hex }): Promise<Hex> {
  const hash = await staged(call as never);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`relayed ${call.kind} reverted (${hash})`);
  sent.push(hash);
  return hash;
}
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};

try {
  const addrs = await montraAddresses(pub);
  log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"}); Montra factory ${addrs.factory}`);
  const rows = await launchRows(pub);
  const row = rows.find((r) => r.earlyBuyFeeWindow === 0) ?? rows[0];
  check(!!row, `using Montra's HYPE row ${row?.id} (${(row?.totalFeePips ?? 0) / 10_000}% fee)`);

  const launcher = await deployLauncher(deployer as never, pub);
  const impl = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "boxImplementation" })) as Address;
  log(`Launcher deployed on the fork at ${launcher} (fee-box implementation ${impl})`);

  const unlock = (records: { load: () => never; save: (x: unknown[]) => void }) => GloamPrivate.unlock(alice, {
    publicClient: pub, chainId: ELYSIUM_MAINNET,
    ...privacyUnlockConfig(), submit, logChunk: 50_000n, records,
  } as never);
  let saved: unknown[] = [];
  const A = await unlock({ load: () => saved as never, save: (x) => (saved = x) });
  const core = A.cores[0] as GloamCore;
  const privateHype = async () => (await core.sync(), core.ownNotes(HYPE).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 10 HYPE (the one public step)");
  await A.shieldHype(alice, parseEther("10"));
  check((await privateHype()) === parseEther("10"), "Alice holds 10 HYPE privately");
  const step = (s: string) => log("   ", s);
  const launchFee = (await pub.readContract({ address: addrs.factory, abi: ABI.factory, functionName: "launchFee" })) as bigint;

  const bobTrade = async (token: Address, buyHype: bigint, sellShare: bigint) => {
    const info = await tokenInfo(pub, token);
    await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: true, amountIn: buyHype, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: buyHype }));
    const bal = (await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [bob.account.address] })) as bigint;
    const sell = (bal * sellShare) / 100n;
    await wait(await bob.writeContract({ address: token, abi: ABI.token, functionName: "approve", args: [addrs.router, sell] }));
    await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: false, amountIn: sell, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }] }));
  };

  // ── 1. A private launch: the launcher is the creator, a fee box takes all the creator fees ──
  const k0 = await nextLaunchIndex(pub, launcher, core);
  check(k0 === 0, "a new private account starts at launch index 0");
  const cost1 = await launchCost(pub, parseEther("0.5"));
  log(`1 · Alice launches CLKD through the launcher with one private note of ${formatEther(cost1.note)} HYPE (dev buy 0.5, Montra's fee ${formatEther(launchFee)})`);
  const hype0 = await privateHype();
  const l1: PrivateLaunch = await launchPrivate(core, A, launcher, { name: "Cloaked Test", symbol: "CLKD", choice: row.choice, devBuy: parseEther("0.5"), split: { creator: 10_000, holders: 0 } }, k0, step);
  check(hype0 - (await privateHype()) === cost1.note, "exactly the one note left Alice's private balance");
  const creator = (await pub.readContract({ address: l1.token, abi: ABI.token, functionName: "creator" })) as Address;
  check(creator.toLowerCase() === launcher.toLowerCase(), "CLKD's creator on chain is the shared launcher, not anyone's wallet or seat");
  const recipient = (await pub.readContract({ address: l1.hook, abi: ABI.hook, functionName: "recipientOf", args: [l1.poolId] })) as Address;
  check(recipient.toLowerCase() === l1.box.toLowerCase() && !l1.splitter, `the fee box ${l1.box.slice(0, 10)}… is Montra's fee recipient for CLKD`);
  const [ctl, dest, owner] = await Promise.all(["controller", "destination", "launcher"].map((f) => pub.readContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: f }) as Promise<Address>));
  check(ctl.toLowerCase() === feeController(core, 0).address.toLowerCase(), "the box's controller is the key derived from Alice's private account (launch 0)");
  check(dest.toLowerCase() === (await A.receiveAddress(feeRouteIndex(0))).toLowerCase(), `the box pays receive address ${feeRouteIndex(0)} of Alice's private account`);
  check(owner.toLowerCase() === launcher.toLowerCase(), "the box was made and set up by the launcher");
  const devTokens = await devBalance(pub, l1);
  check(devTokens > 0n && l1.dev.toLowerCase() === devAccount(core, 0).address.toLowerCase(), `Alice's dev address for launch 0 holds the dev buy: ${formatEther(devTokens)} CLKD`);
  const left = await Promise.all([pub.getBalance({ address: launcher }), pub.readContract({ address: l1.token, abi: ABI.token, functionName: "balanceOf", args: [launcher] }) as Promise<bigint>]);
  check(left[0] === 0n && left[1] === 0n, "the launcher kept nothing (no HYPE, no tokens)");
  const tx = await pub.getTransaction({ hash: l1.launchTx });
  check(tx.from.toLowerCase() === relayer.account.address.toLowerCase(), "the launch was sent by the relay (its proofs staged in parts first)");
  const launchTrace = await pub.request({ method: "debug_traceTransaction" as never, params: [l1.launchTx, { tracer: "callTracer" }] as never }).catch(() => null) as { calls?: unknown[] } | null;
  const callsTo = (t: unknown, to: string): { input: string }[] => { const x = t as { to?: string; input?: string; calls?: unknown[] }; return [...(x.to?.toLowerCase() === to ? [{ input: x.input ?? "" }] : []), ...(x.calls ?? []).flatMap((c) => callsTo(c, to))]; };
  check(!launchTrace || callsTo(launchTrace, addrs.factory.toLowerCase()).some((c) => c.input.toLowerCase().endsWith(builderSuffix().slice(2))), `the factory call carries our builder code "${BUILDER_CODE}" (ERC-8021)`);
  const aliceHex = alice.account.address.slice(2).toLowerCase();
  const launchRc = await pub.getTransactionReceipt({ hash: l1.launchTx });
  check(!tx.input.toLowerCase().includes(aliceHex) && !launchRc.logs.some((l) => l.topics.some((t) => t?.toLowerCase().includes(aliceHex)) || l.data.toLowerCase().includes(aliceHex)), "Alice's wallet appears nowhere in the launch transaction or its logs");

  // ── 2. The box's rules ──
  log("2 · The launcher's and the box's rules");
  check(await rejects(stranger.sendTransaction({ to: launcher, value: 1n }).then(wait), /revert|NativeRefused/i), "the launcher refuses HYPE outside a launch");
  const someParams = { name: "X", symbol: "X", metadataURI: "", profile: { logo: "", description: "", socials: { telegram: "", twitter: "", discord: "", website: "", extra: "" } }, configId: 0n, supply: 0n, salt: toHex(9n, { size: 32 }), feeRecipients: [launcher], feeShares: [10_000], firstBuyAmount: 0n, firstBuyMinOut: 0n, permit: { deadline: 0n, v: 0, r: toHex(0n, { size: 32 }), s: toHex(0n, { size: 32 }) } };
  const S = stranger.account.address;
  const fakeSpend = { proof: "0x" as Hex, root: toHex(1n, { size: 32 }), nullifier: toHex(777n, { size: 32 }), amount: parseEther("1") };
  const fakeRefund = { proof: "0x" as Hex, commitment: toHex(2n, { size: 32 }), amount: parseEther("0.99") };
  const tryLaunch = (params: typeof someParams, refund = fakeRefund, to: Address = S) =>
    stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "launch", args: [fakeSpend, params, row.choice, { controller: S, destination: S }, to, refund, S, 2n ** 40n, "0x"] }).then(wait);
  check(await rejects(tryLaunch(someParams), /revert|BadFeeRoute/i), "a route that names the launcher itself is refused");
  check(await rejects(tryLaunch({ ...someParams, feeRecipients: [S], permit: { ...someParams.permit, deadline: 1n } }), /revert|PermitNotAllowed/i), "a launch carrying a permit is refused");
  check(await rejects(tryLaunch({ ...someParams, feeRecipients: [S] }, { ...fakeRefund, amount: 0n }), /revert|BadRefund/i), "a launch with no refund note is refused");
  check(await rejects(tryLaunch({ ...someParams, feeRecipients: [S] }, fakeRefund, launcher), /revert|BadRecipient/i), "a first buy to the launcher itself is refused");
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "initialize", args: [stranger.account.address, stranger.account.address] }).then(wait), /AlreadySet|revert/i), "nobody can initialize the box again");
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "setPool", args: [stranger.account.address, l1.poolId, zeroAddress] }).then(wait), /NotLauncher|revert/i), "nobody but the launcher can set its pool");
  const strangerSig = async (box: Address, types: never, primaryType: string, message: never) => privateKeyToAccount(KEYS.stranger).signTypedData({ domain: { name: "CloakFeeBox", version: "1", chainId: ELYSIUM_MAINNET, verifyingContract: box }, types, primaryType, message } as never);
  const dl = (await pub.getBlock()).timestamp + 3600n;
  const badRepoint = await strangerSig(l1.box, { Repoint: [{ name: "destination", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] } as never, "Repoint", { destination: stranger.account.address, nonce: 0n, deadline: dl } as never);
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "repoint", args: [stranger.account.address, dl, badRepoint] }).then(wait), /BadSignature|revert/i), "a repoint signed by anyone but the controller is refused");
  const badClaim = await strangerSig(l1.box, { Claim: [{ name: "refund", type: "uint256" }, { name: "refundTo", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] } as never, "Claim", { refund: parseEther("1"), refundTo: stranger.account.address, nonce: 0n, deadline: dl } as never);
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "claimWithRefund", args: [parseEther("1"), stranger.account.address, dl, badClaim] }).then(wait), /BadSignature|revert/i), "a refund signed by anyone but the controller is refused");

  // ── 3. Fees flow: anyone can push them to the receive address; Alice collects later ──
  log("3 · Bob trades CLKD (buys with 20 HYPE, sells half back)");
  await bobTrade(l1.token, parseEther("20"), 50n);
  const v1 = await feeBoxView(pub, l1);
  check(v1.owed > 0n, `creator fees owed to the box: ${formatEther(v1.owed)} HYPE`);
  log("   A stranger calls claim() on the box (paying their own gas)");
  await wait(await stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "claim" }));
  const v2 = await feeBoxView(pub, l1);
  check(v2.owed === 0n && v2.inBox === 0n && v2.waiting === v1.owed, `all of it went to Alice's receive address, and only there: ${formatEther(v2.waiting)} HYPE waiting`);
  check((await pub.getBalance({ address: stranger.account.address })) < parseEther("500"), "the stranger got nothing but a gas bill");

  log("   Bob trades again; Alice claims: the box refunds the relay, then the fees go into her private balance");
  await bobTrade(l1.token, parseEther("20"), 50n);
  const v3 = await feeBoxView(pub, l1);
  const relayBefore = await pub.getBalance({ address: relayer.account.address });
  const before = await privateHype();
  const c1 = await claimFeeBox(core, A, l1, step);
  const after = await privateHype();
  check(c1.claimed === v3.owed - c1.refund && c1.refund > 0n, `the box claimed ${formatEther(v3.owed)} HYPE and paid the relay ${formatEther(c1.refund)} for gas`);
  check(after - before === c1.collected && c1.collected === v3.waiting + c1.claimed, `everything waiting reached Alice's private balance: +${formatEther(after - before)} HYPE`);
  check((await feeBoxView(pub, l1)).waiting === 0n, "the receive address is empty again");
  const relayAfter = await pub.getBalance({ address: relayer.account.address });
  log(`    (relay's net for the claim and the deposits: ${formatEther(relayAfter - relayBefore)} HYPE)`);

  // ── 4. A split: box 60%, holders 30%, our builder slot 10% ──
  log("4 · Alice launches SPLX through the launcher: creator 60% to a new box, holders 30%, our builder slot 10%");
  const k1 = await nextLaunchIndex(pub, launcher, core);
  check(k1 === 1, "the second launch gets index 1 (found from the chain)");
  const l2 = await launchPrivate(core, A, launcher, { name: "Split Cloaked", symbol: "SPLX", choice: row.choice, devBuy: parseEther("0.3"), split: { creator: 6_000, holders: 3_000, builder: { to: BUILDER_FEE_TO, bps: 1_000 } } }, k1, step);
  check(!!l2.splitter && l2.box.toLowerCase() !== l1.box.toLowerCase(), `a FeeSplitter ${l2.splitter?.slice(0, 10)}… holds the route; a new box for this launch`);
  check(l2.destination.toLowerCase() !== l1.destination.toLowerCase() && l2.dev.toLowerCase() !== l1.dev.toLowerCase(), "a different receive address and dev address from the first launch (launches don't link)");
  await bobTrade(l2.token, parseEther("30"), 100n);
  const v4 = await feeBoxView(pub, l2);
  check(v4.owed > 0n, `the box's 60%: ${formatEther(v4.owed)} HYPE`);
  const before2 = await privateHype();
  const c2 = await claimFeeBox(core, A, l2, step);
  check((await privateHype()) - before2 === c2.collected && c2.collected > 0n, `split fees reached Alice's private balance: +${formatEther(c2.collected)} HYPE`);
  const builderOwed = (await pub.readContract({ address: l2.splitter!, abi: ABI.splitter, functionName: "owed", args: [BUILDER_FEE_TO] })) as bigint;
  check(builderOwed > 0n, `our builder slot still has its own ${formatEther(builderOwed)} HYPE to collect (untouched)`);

  // ── 5. Repoint, in case receive addresses ever have a problem ──
  log("5 · Alice repoints the first box to another receive address");
  const newDest = await A.receiveAddress(feeRouteIndex(0) + 500_000_000);
  await wait(await repointFeeBox(core, l1, newDest));
  check(((await pub.readContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "destination" })) as Address).toLowerCase() === newDest.toLowerCase(), "the box now pays the new address");
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "repoint", args: [stranger.account.address, dl, badRepoint] }).then(wait), /revert|BadSignature/i), "an old or foreign signature can't be replayed");
  await bobTrade(l1.token, parseEther("10"), 50n);
  await wait(await stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "claim" }));
  check((await pub.getBalance({ address: newDest })) > 0n, "new fees arrive at the new address");

  // ── 6. A new device: the same wallet finds every launch again ──
  log("6 · Alice on a new device: no records, the same wallet");
  const B = await unlock({ load: () => [] as never, save: () => {} });
  const bCore = B.cores[0] as GloamCore;
  const found = await recoverLaunches(pub, launcher, bCore);
  check(found.length === 2 && found.some((x) => x.token === l1.token && x.k === 0) && found.some((x) => x.token === l2.token && x.k === 1 && x.splitter?.toLowerCase() === l2.splitter?.toLowerCase()), `both launches found again from the chain (${found.map((x) => `${x.symbol} #${x.k}`).join(", ")})`);
  check(found.find((x) => x.k === 0)!.destination.toLowerCase() === newDest.toLowerCase(), "the recovered box knows it was repointed");
  check(found.every((x) => x.dev.toLowerCase() === (x.k === 0 ? l1.dev : l2.dev).toLowerCase()) && (await devBalance(pub, found.find((x) => x.k === 0)!)) === devTokens, "the dev addresses (and the dev buys in them) found again too");
  await bobTrade(l2.token, parseEther("20"), 100n);
  const bHype = async () => (await bCore.sync(), bCore.ownNotes(HYPE).reduce((a, n) => a + n.amount, 0n));
  const beforeB = await bHype();
  const c3 = await claimFeeBox(bCore, B, found.find((x) => x.k === 1)!, step);
  check((await bHype()) - beforeB === c3.collected && c3.collected > 0n, `the new device claimed SPLX's fees: +${formatEther(c3.collected)} HYPE`);

  // ── 7. A proof sent on its own: the note goes back in as the refund note ──
  log("7 · Someone sends a launch's unshield alone; the launch is called anyway and refunds the note");
  const alone = async (x: PreparedLaunch) => {
    const a = decodeFunctionData({ abi: LAUNCHER_ABI, data: x.data }).args as unknown as [{ proof: Hex; root: Hex; nullifier: Hex; amount: bigint }];
    await submit({ kind: "unshield", to: PRIVACY.gloamVault, data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [a[0].proof, a[0].root, a[0].nullifier, zeroAddress, x.escrow, a[0].amount] }) });
    check(await pub.readContract({ address: PRIVACY.gloamVault, abi: VAULT_UNSHIELD, functionName: "isSpent", args: [a[0].nullifier] }) as boolean, "the note is spent and its HYPE sits at the escrow address");
  };
  const k2 = await nextLaunchIndex(pub, launcher, core);
  const input3 = { name: "Never", symbol: "NVR", choice: row.choice, devBuy: parseEther("0.2"), split: { creator: 10_000, holders: 0 } };
  const x3 = await prepareLaunch(core, A, launcher, input3, k2, step);
  const before7 = await privateHype();
  await alone(x3);
  const after7a = await privateHype();
  check(before7 - after7a === x3.key.amount, "Alice's private balance is down the note");
  const r7 = await sendLaunch(core, x3, step).then(() => null, (e) => e);
  check(r7 instanceof LaunchRefunded, "the launch call refunds instead of launching");
  check((await privateHype()) - after7a === x3.key.refundAmount, `the refund note is back in Alice's private balance: +${formatEther(x3.key.refundAmount)} HYPE (the rest to her receive address)`);
  check(await rejects(sendLaunch(core, x3, step), /revert|EscrowUsed/i), "the escrow can't be opened twice");

  // ── 8. The last way out: the exit key ──
  log("8 · An unshield sent alone, then the exit key takes the escrow's money out");
  const x4 = await prepareLaunch(core, A, launcher, { ...input3, symbol: "NVR2" }, k2, step);
  await alone(x4);
  const out = privateKeyToAccount(generatePrivateKey()).address;
  check(await rejects((async () => {
    const digest = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "exitDigest", args: [x4.escrow, S] })) as Hex;
    const sig = await privateKeyToAccount(KEYS.stranger).sign({ hash: digest });
    return wait(await stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "exit", args: [x4.key, S, sig] }));
  })(), /revert|BadExit/i), "an exit signed by anyone but the one-time exit key is refused");
  await wait(await launchExit(core, launcher, x4.key, out));
  check((await pub.getBalance({ address: out })) > 0n && (await pub.getBalance({ address: out })) <= x4.key.amount, `the exit key sent the escrow's ${formatEther(await pub.getBalance({ address: out }))} HYPE to an address of Alice's choosing`);
  check(await rejects(sendLaunch(core, x4, step), /revert|EscrowUsed/i), "after an exit, the launch can't run");

  // ── privacy: Alice's wallet never touched any of it ──
  const aliceTxs = Number(await pub.getTransactionCount({ address: alice.account.address }));
  check(aliceTxs === 1, `Alice's wallet sent exactly one transaction: the shield (${aliceTxs})`);
  const touched = await Promise.all(sent.map((h) => pub.getTransactionReceipt({ hash: h })));
  check(!touched.some((r) => r.logs.some((l) => l.topics.some((t) => t?.toLowerCase().includes(aliceHex)) || l.data.toLowerCase().includes(aliceHex))), `none of the ${sent.length} relayed transactions mentions Alice's wallet`);
} catch (e) {
  console.error(e);
  failures++;
}
log(failures ? `${failures} check(s) FAILED` : "all checks passed");
process.exit(failures ? 1 : 0);
