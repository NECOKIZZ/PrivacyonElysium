/**
 * Private Montra launches through Cloak's launcher, end to end, on a fork of Elysium MAINNET (99901): Montra's real
 * factory, hook, router, lens and splitters, Gloam's real post-quantum vault and proof stage, Cloak's real receive
 * contract and memo board, real zero-knowledge proofs, and **Cloak's own relay code, unmodified** (test/cloak-relay,
 * with Cloak's mainnet settings) sending every relayed call. The launcher (and its fee-box implementation) is the only
 * thing deployed. So every check here also proves Privacy on Elysium needs nothing from Cloak but what it already serves.
 *
 *   node scripts/build-feebox.mjs && npm run test:montra:launcher
 *   (anvil on PATH, or the Hardhat node this repo installs; network access to the Elysium RPC and jsDelivr)
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  createPublicClient, createWalletClient, decodeFunctionData, encodeFunctionData, formatEther, http, parseAbi, parseEther, toHex, zeroAddress,
  type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore, walletCoreSubmitter } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import {
  ABI, BOX_CLAIM_GAS, BUILDER_CODE, FEE_BOX_ABI, LAUNCH_GAS, LAUNCHER_ABI, LaunchRefunded, REPOINT_STRIDE, builderSuffix, claimFeeBox, deployLauncher, destinationIndex, devAccount, devBalance,
  feeBoxView, feeController, feeRouteIndex, launchCost, launchExit, launchPrivate, launchRows, montraAddresses, nextLaunchIndex, prepareEscrowLaunch, reclaimLaunchAddress,
  recoverLaunches, repointFeeBox, sendEscrowLaunch, tokenInfo, type PreparedLaunch, type PrivateLaunch,
} from "../projects/montra/src/index.js";
import { cloakRelay } from "./cloak-relay/relay.js";

const VAULT = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)", "function isSpent(bytes32) view returns (bool)"]);
const PORT = 8598;
const RPC = `http://127.0.0.1:${PORT}`;
const KEYS = { alice: generatePrivateKey(), bob: generatePrivateKey(), deployer: generatePrivateKey(), relayer: generatePrivateKey(), keeper: generatePrivateKey(), stranger: generatePrivateKey() };
const BUILDER_FEE_TO = privateKeyToAccount(generatePrivateKey()).address;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const log = (...a: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
let failures = 0;
let checks = 0;
function check(ok: boolean, what: string) {
  checks++;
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
const alice = wallet(KEYS.alice), bob = wallet(KEYS.bob), deployer = wallet(KEYS.deployer), relayer = wallet(KEYS.relayer), keeper = wallet(KEYS.keeper), stranger = wallet(KEYS.stranger);
for (const a of [alice, bob, deployer, relayer, keeper, stranger]) await rpc(`${NS}_setBalance`, [a.account.address, toHex(parseEther("500"))]);

/** Cloak's relay, as is: every relayed call of the app goes through it, and must be one it serves. */
const cloak = cloakRelay(pub, relayer as never);
/** A relay that sends anything (staged), standing in for our own keeper one day: only for the escrow launch. */
const ownKeeper = walletCoreSubmitter(pub, keeper as never);
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};

try {
  const addrs = await montraAddresses(pub);
  log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"}); Montra factory ${addrs.factory}`);
  const rows = await launchRows(pub);
  const row = rows.find((r) => r.quote.toLowerCase() === HYPE && r.earlyBuyFeeWindow === 0) ?? rows.find((r) => r.quote.toLowerCase() === HYPE)!;
  check(!!row, `using Montra's HYPE row ${row?.id} (${(row?.totalFeePips ?? 0) / 10_000}% fee)`);

  const launcher = await deployLauncher(deployer as never, pub);
  log(`Launcher deployed on the fork at ${launcher}`);

  const unlock = (submit: (c: never) => Promise<Hex>, records: { load: () => never; save: (x: unknown[]) => void }) =>
    GloamPrivate.unlock(alice, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records } as never);
  let saved: unknown[] = [];
  const A = await unlock(cloak.submit as never, { load: () => saved as never, save: (x) => (saved = x) });
  const core = A.cores[0] as GloamCore;
  const privateHype = async (c: GloamCore = core) => (await c.sync(), c.ownNotes(HYPE).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 10 HYPE (the one public step)");
  await A.shieldHype(alice, parseEther("10"));
  check((await privateHype()) === parseEther("10"), "Alice holds 10 HYPE privately");
  const step = (s: string) => log("   ", s);
  const bal = (a: Address) => pub.getBalance({ address: a });
  const tokens = (t: Address, a: Address) => pub.readContract({ address: t, abi: ABI.token, functionName: "balanceOf", args: [a] }) as Promise<bigint>;

  const bobTrade = async (token: Address, buyHype: bigint, sellShare: bigint) => {
    const info = await tokenInfo(pub, token);
    await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: true, amountIn: buyHype, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: buyHype }));
    const b = await tokens(token, bob.account.address);
    const sell = (b * sellShare) / 100n;
    await wait(await bob.writeContract({ address: token, abi: ABI.token, functionName: "approve", args: [addrs.router, sell] }));
    await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: false, amountIn: sell, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }] }));
  };
  const aliceHex = alice.account.address.slice(2).toLowerCase();
  const mentionsAlice = async (hash: Hex) => {
    const [tx, rc] = await Promise.all([pub.getTransaction({ hash }), pub.getTransactionReceipt({ hash })]);
    return tx.from.toLowerCase().includes(aliceHex) || tx.input.toLowerCase().includes(aliceHex) || rc.logs.some((l) => l.topics.some((t) => t?.toLowerCase().includes(aliceHex)) || l.data.toLowerCase().includes(aliceHex));
  };
  const launchTxs: Hex[] = [];

  // ── 1. A private launch: a cash out to the launch address, which launches ──
  const k0 = await nextLaunchIndex(pub, launcher, core);
  check(k0 === 0, "a new private account starts at launch index 0");
  const cost1 = await launchCost(pub, parseEther("0.5"));
  log(`1 · Alice launches CLKD (dev buy 0.5 HYPE): ${formatEther(cost1.cashOut)} HYPE cashed out to its launch address (gas kept ${formatEther(cost1.gas)}), a ${formatEther(cost1.note)} HYPE note`);
  const L0 = devAccount(core, 0).address;
  const hype0 = await privateHype();
  const sentBefore = cloak.record.sent.length;
  const l1: PrivateLaunch = await launchPrivate(core, A, launcher, { name: "Cloaked Test", symbol: "CLKD", choice: row.choice, devBuy: parseEther("0.5"), split: { creator: 10_000, holders: 0 } }, k0, step);
  launchTxs.push(l1.launchTx);
  const spent1 = hype0 - (await privateHype());
  check(spent1 > 0n && spent1 <= cost1.note + cost1.note / 1_000n, `Alice's private balance paid ${formatEther(spent1)} HYPE, the note launchCost named (${formatEther(cost1.note)})`);
  const creator = (await pub.readContract({ address: l1.token, abi: ABI.token, functionName: "creator" })) as Address;
  check(creator.toLowerCase() === launcher.toLowerCase(), "CLKD's creator on chain is the shared launcher, not anyone's wallet");
  const recipient = (await pub.readContract({ address: l1.hook, abi: ABI.hook, functionName: "recipientOf", args: [l1.poolId] })) as Address;
  check(recipient.toLowerCase() === l1.box.toLowerCase() && !l1.splitter, `the fee box ${l1.box.slice(0, 10)}… is Montra's fee recipient for CLKD`);
  const [ctl, dest, owner] = await Promise.all(["controller", "destination", "launcher"].map((f) => pub.readContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: f }) as Promise<Address>));
  check(ctl.toLowerCase() === feeController(core, 0).address.toLowerCase(), "the box's controller is the key derived from Alice's private account (launch 0)");
  check(dest.toLowerCase() === (await A.receiveAddress(feeRouteIndex(0))).toLowerCase(), `the box pays receive address ${feeRouteIndex(0)} of Alice's private account`);
  check(owner.toLowerCase() === launcher.toLowerCase(), "the box was made and set up by the launcher");
  const tx1 = await pub.getTransaction({ hash: l1.launchTx });
  const rc1 = await pub.getTransactionReceipt({ hash: l1.launchTx });
  check(tx1.from.toLowerCase() === L0.toLowerCase() && l1.dev.toLowerCase() === L0.toLowerCase(), `the launch was sent by its own launch address ${L0.slice(0, 10)}… (derived from Alice's private account), not a relay`);
  log(`    (launchDirect used ${rc1.gasUsed} gas; LAUNCH_GAS budgets ${LAUNCH_GAS})`);
  check(rc1.gasUsed < LAUNCH_GAS, "the launch fits the gas the launch address was funded for");
  const devTokens = await devBalance(pub, l1);
  check(devTokens > 0n, `the launch address holds the dev buy: ${formatEther(devTokens)} CLKD`);
  const gasLeft = await bal(L0);
  check(gasLeft > 0n && gasLeft <= cost1.gas, `it kept ${formatEther(gasLeft)} HYPE for later gas, no more than the gas it was given`);
  check((await bal(launcher)) === 0n && (await tokens(l1.token, launcher)) === 0n, "the launcher kept nothing (no HYPE, no tokens)");
  const trace = (await pub.request({ method: "debug_traceTransaction" as never, params: [l1.launchTx, { tracer: "callTracer" }] as never }).catch(() => null)) as unknown;
  const callsTo = (t: unknown, to: string): { input: string }[] => { const x = t as { to?: string; input?: string; calls?: unknown[] }; return [...(x?.to?.toLowerCase() === to ? [{ input: x.input ?? "" }] : []), ...(x?.calls ?? []).flatMap((c) => callsTo(c, to))]; };
  check(!trace || callsTo(trace, addrs.factory.toLowerCase()).some((c) => c.input.toLowerCase().endsWith(builderSuffix().slice(2))), `the factory call carries our builder code "${BUILDER_CODE}" (ERC-8021)`);
  check(!(await mentionsAlice(l1.launchTx)), "Alice's wallet appears nowhere in the launch transaction or its logs");
  const relayed1 = cloak.record.sent.slice(sentBefore);
  check(relayed1.length > 0 && relayed1.every((c) => [PRIVACY.gloamVault, PRIVACY.memoBoard].some((a) => a.toLowerCase() === c.to.toLowerCase())), `Cloak's relay sent only its own kind of calls for it: ${relayed1.map((c) => c.kind).join(", ")} (to Gloam's vault and memo board)`);

  // ── 2. The premise: Cloak's relay doesn't serve the launcher or the boxes, and we don't need it to ──
  log("2 · What Cloak's relay refuses, and the launcher's and box's rules");
  const someParams = { name: "X", symbol: "X", metadataURI: "", profile: { logo: "", description: "", socials: { telegram: "", twitter: "", discord: "", website: "", extra: "" } }, configId: 0n, supply: 0n, salt: toHex(9n, { size: 32 }), feeRecipients: [launcher] as Address[], feeShares: [10_000], firstBuyAmount: 0n, firstBuyMinOut: 0n, permit: { deadline: 0n, v: 0, r: toHex(0n, { size: 32 }), s: toHex(0n, { size: 32 }) } };
  const S = stranger.account.address;
  const box0 = { controller: S, destination: S };
  check(await rejects(cloak.submit({ kind: "montraLaunch", to: launcher, data: encodeFunctionData({ abi: LAUNCHER_ABI, functionName: "launchDirect", args: [someParams, row.choice, box0, "0x"] }) }), /not a contract this relay serves/), "Cloak's relay refuses calls to our launcher (so the app never asks it to)");
  check(await rejects(cloak.submit({ kind: "feebox", to: l1.box, data: encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "claim" }) }), /not a contract this relay serves/), "and calls to a fee box");
  check(await rejects(stranger.sendTransaction({ to: launcher, value: 1n }).then(wait), /revert|NativeRefused/i), "the launcher refuses HYPE outside a launch");
  const fee = cost1.launchFee;
  const direct = (params: typeof someParams, value = fee + params.firstBuyAmount, b = box0, choice = row.choice) =>
    stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "launchDirect", args: [params, choice, b, "0x"], value }).then(wait);
  check(await rejects(direct(someParams), /revert|BadFeeRoute/i), "launchDirect: a route that names the launcher itself is refused");
  check(await rejects(direct({ ...someParams, feeRecipients: [zeroAddress] }), /revert|BadFeeRoute/i), "launchDirect: a route that names the zero address is refused");
  check(await rejects(direct({ ...someParams, feeRecipients: [S], permit: { ...someParams.permit, deadline: 1n } }), /revert|PermitNotAllowed/i), "launchDirect: a launch carrying a permit is refused");
  check(await rejects(direct({ ...someParams, feeRecipients: [S], configId: 5n }), /revert|BadFeeRoute/i), "launchDirect: a config row (configId not 0) is refused");
  check(await rejects(direct({ ...someParams, feeRecipients: [S] }, fee, { controller: zeroAddress, destination: S }), /revert|ZeroAddress/i), "launchDirect: a box with no controller is refused");
  check(await rejects(direct({ ...someParams, feeRecipients: [S] }), /revert|BoxNotInRoute/i), "launchDirect: a route without the launch's own box is refused");
  check(await rejects(direct({ ...someParams, feeRecipients: [S], firstBuyAmount: parseEther("1") }, fee + parseEther("0.5")), /revert|ShortInput|BoxNotInRoute/i), "launchDirect: paying less than the fee and the first buy is refused");
  const otherQuote = rows.find((r) => r.quote.toLowerCase() !== HYPE);
  if (otherQuote) check(await rejects(direct({ ...someParams, feeRecipients: [S], firstBuyAmount: 1n }, fee + 1n, box0, otherQuote.choice), /revert|QuotePaysFirstBuy/i), "launchDirect: a first buy in a token pairing is refused (it's paid in HYPE)");
  const fakeSpend = { proof: "0x" as Hex, root: toHex(1n, { size: 32 }), nullifier: toHex(777n, { size: 32 }), amount: parseEther("1") };
  const fakeRefund = { proof: "0x" as Hex, commitment: toHex(2n, { size: 32 }), amount: parseEther("0.99") };
  const escrowLaunch = (params: typeof someParams, refund = fakeRefund, to: Address = S) =>
    stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "launch", args: [fakeSpend, params, row.choice, box0, to, refund, S, 2n ** 40n, "0x"] }).then(wait);
  check(await rejects(escrowLaunch({ ...someParams, feeRecipients: [S] }, { ...fakeRefund, amount: 0n }), /revert|BadRefund/i), "launch (escrow): no refund note is refused");
  check(await rejects(escrowLaunch({ ...someParams, feeRecipients: [S] }, fakeRefund, launcher), /revert|BadRecipient/i), "launch (escrow): a first buy to the launcher itself is refused");
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "initialize", args: [S, S] }).then(wait), /AlreadySet|revert/i), "nobody can initialize the box again");
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "setPool", args: [S, l1.poolId, zeroAddress] }).then(wait), /NotLauncher|revert/i), "nobody but the launcher can set its pool");
  const strangerSig = async (box: Address, types: never, primaryType: string, message: never) => privateKeyToAccount(KEYS.stranger).signTypedData({ domain: { name: "CloakFeeBox", version: "1", chainId: ELYSIUM_MAINNET, verifyingContract: box }, types, primaryType, message } as never);
  const dl = (await pub.getBlock()).timestamp + 3600n;
  const REPOINT_T = { Repoint: [{ name: "destination", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] } as never;
  const CLAIM_T = { Claim: [{ name: "refund", type: "uint256" }, { name: "refundTo", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] } as never;
  const badRepoint = await strangerSig(l1.box, REPOINT_T, "Repoint", { destination: S, nonce: 0n, deadline: dl } as never);
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "repoint", args: [S, dl, badRepoint] }).then(wait), /BadSignature|revert/i), "a repoint signed by anyone but the controller is refused");
  const badClaim = await strangerSig(l1.box, CLAIM_T, "Claim", { refund: parseEther("1"), refundTo: S, nonce: 0n, deadline: dl } as never);
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "claimWithRefund", args: [parseEther("1"), S, dl, badClaim] }).then(wait), /BadSignature|revert/i), "a refund signed by anyone but the controller is refused");
  const past = (await pub.getBlock()).timestamp - 1n;
  const oldSig = await feeController(core, 0).signTypedData({ domain: { name: "CloakFeeBox", version: "1", chainId: ELYSIUM_MAINNET, verifyingContract: l1.box }, types: REPOINT_T, primaryType: "Repoint", message: { destination: S, nonce: 0n, deadline: past } } as never);
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "repoint", args: [S, past, oldSig] }).then(wait), /Expired|revert/i), "a controller's signature past its deadline is refused");

  // ── 3. Fees: anyone can push them to the receive address; Alice collects later ──
  log("3 · Bob trades CLKD (buys with 20 HYPE, sells half back)");
  await bobTrade(l1.token, parseEther("20"), 50n);
  const v1 = await feeBoxView(pub, l1);
  check(v1.owed > 0n, `creator fees owed to the box: ${formatEther(v1.owed)} HYPE`);
  log("   A stranger calls claim() on the box (paying their own gas)");
  await wait(await stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "claim" }));
  const v2 = await feeBoxView(pub, l1);
  check(v2.owed === 0n && v2.inBox === 0n && v2.waiting === v1.owed, `all of it went to Alice's receive address, and only there: ${formatEther(v2.waiting)} HYPE waiting`);
  check((await bal(S)) < parseEther("500"), "the stranger got nothing but a gas bill");

  log("   Bob trades again; Alice claims: the launch address sends it, the box refunds its gas, the fees go private");
  await bobTrade(l1.token, parseEther("20"), 50n);
  const v3 = await feeBoxView(pub, l1);
  const opBefore = await bal(L0);
  const before = await privateHype();
  const sentBefore3 = cloak.record.sent.length;
  const c1 = await claimFeeBox(core, A, l1, step);
  const after = await privateHype();
  check(c1.claimed === v3.owed - c1.refund && c1.refund > 0n, `the box claimed ${formatEther(v3.owed)} HYPE and paid ${formatEther(c1.refund)} of it back for gas`);
  const opDelta = (await bal(L0)) - opBefore;
  check(opDelta > -(c1.refund / 2n), `the launch address's gas came back from the box (net ${formatEther(opDelta)} HYPE)`);
  check(after - before === c1.collected && c1.collected === v3.waiting + c1.claimed, `everything waiting reached Alice's private balance: +${formatEther(after - before)} HYPE`);
  check((await feeBoxView(pub, l1)).waiting === 0n, "the receive address is empty again");
  const relayed3 = cloak.record.sent.slice(sentBefore3);
  check(relayed3.length > 0 && relayed3.every((c) => [PRIVACY.receive, PRIVACY.gloamVault, PRIVACY.memoBoard].some((a) => a.toLowerCase() === c.to.toLowerCase())), `Cloak's relay only shielded the receive address (${relayed3.map((c) => c.kind).join(", ")})`);
  check(await rejects(claimFeeBox(core, A, l1, step), /Not worth claiming/), "a claim with nothing worth claiming is refused before anything is sent");

  // ── 4. A split: box 60%, holders 30%, our builder slot 10% ──
  log("4 · Alice launches SPLX: creator 60% to a new box, holders 30%, our builder slot 10%, no dev buy");
  const k1 = await nextLaunchIndex(pub, launcher, core);
  check(k1 === 1, "the second launch gets index 1 (found from the chain)");
  const l2 = await launchPrivate(core, A, launcher, { name: "Split Cloaked", symbol: "SPLX", choice: row.choice, devBuy: 0n, split: { creator: 6_000, holders: 3_000, builder: { to: BUILDER_FEE_TO, bps: 1_000 } } }, k1, step);
  launchTxs.push(l2.launchTx);
  check(!!l2.splitter && l2.box.toLowerCase() !== l1.box.toLowerCase(), `a FeeSplitter ${l2.splitter?.slice(0, 10)}… holds the route; a new box for this launch`);
  check(l2.destination.toLowerCase() !== l1.destination.toLowerCase() && l2.dev.toLowerCase() !== l1.dev.toLowerCase(), "a different receive address and launch address from the first launch (launches don't link)");
  check((await devBalance(pub, l2)) === 0n, "no dev buy, no tokens at its launch address");
  log(`    (launchDirect with a splitter used ${(await pub.getTransactionReceipt({ hash: l2.launchTx })).gasUsed} gas)`);
  await bobTrade(l2.token, parseEther("30"), 100n);
  const v4 = await feeBoxView(pub, l2);
  check(v4.owed > 0n, `the box's 60%: ${formatEther(v4.owed)} HYPE`);
  const before2 = await privateHype();
  const c2 = await claimFeeBox(core, A, l2, step);
  check((await privateHype()) - before2 === c2.collected && c2.collected > 0n, `split fees reached Alice's private balance: +${formatEther(c2.collected)} HYPE`);
  const builderOwed = (await pub.readContract({ address: l2.splitter!, abi: ABI.splitter, functionName: "owed", args: [BUILDER_FEE_TO] })) as bigint;
  check(builderOwed > 0n, `our builder slot still has its own ${formatEther(builderOwed)} HYPE to collect (untouched)`);

  // ── 5. Repoint, in case a receive address ever has a problem ──
  log("5 · Alice repoints the first box to another of her receive addresses");
  const rp = await repointFeeBox(core, A, l1, 1);
  check(rp.destination.toLowerCase() === (await A.receiveAddress(feeRouteIndex(0) + REPOINT_STRIDE)).toLowerCase(), "the new destination is her repoint receive address for launch 0");
  check(((await pub.readContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "destination" })) as Address).toLowerCase() === rp.destination.toLowerCase(), "the box now pays it");
  check((await pub.getTransaction({ hash: rp.tx })).from.toLowerCase() === L0.toLowerCase(), "the launch address sent the repoint");
  check(await rejects(stranger.writeContract({ address: l1.box, abi: FEE_BOX_ABI, functionName: "repoint", args: [S, dl, badRepoint] }).then(wait), /revert|BadSignature/i), "an old or foreign signature can't be replayed");
  const l1r = { ...l1, destination: rp.destination };
  check((await destinationIndex(A, l1r)) === feeRouteIndex(0) + REPOINT_STRIDE, "the app finds which receive address it is");
  await bobTrade(l1.token, parseEther("10"), 50n);
  const before5 = await privateHype();
  const c5 = await claimFeeBox(core, A, l1r, step);
  check(c5.collected > 0n && (await privateHype()) - before5 === c5.collected, `fees claimed to the new address and shielded from it: +${formatEther(c5.collected)} HYPE`);

  // ── 6. A new device: the same wallet finds every launch again ──
  log("6 · Alice on a new device: no records, the same wallet");
  const B = await unlock(cloak.submit as never, { load: () => [] as never, save: () => {} });
  const bCore = B.cores[0] as GloamCore;
  const found = await recoverLaunches(pub, launcher, bCore);
  check(found.length === 2 && found.some((x) => x.token === l1.token && x.k === 0) && found.some((x) => x.token === l2.token && x.k === 1 && x.splitter?.toLowerCase() === l2.splitter?.toLowerCase()), `both launches found again from the chain (${found.map((x) => `${x.symbol} #${x.k}`).join(", ")})`);
  check(found.find((x) => x.k === 0)!.destination.toLowerCase() === rp.destination.toLowerCase(), "the recovered box knows it was repointed");
  check(found.every((x) => x.dev.toLowerCase() === (x.k === 0 ? L0 : l2.dev).toLowerCase()) && (await devBalance(pub, found.find((x) => x.k === 0)!)) === devTokens, "the launch addresses (and the dev buy in one) found again too");
  await bobTrade(l2.token, parseEther("20"), 100n);
  const beforeB = await privateHype(bCore);
  const c6 = await claimFeeBox(bCore, B, found.find((x) => x.k === 1)!, step);
  check((await privateHype(bCore)) - beforeB === c6.collected && c6.collected > 0n, `the new device claimed SPLX's fees: +${formatEther(c6.collected)} HYPE`);

  // ── 7. A launch that fails after the cash out: its HYPE waits, the retry uses it ──
  log("7 · A launch that fails after its cash out (terms Montra won't take), then the retry");
  const k2 = await nextLaunchIndex(pub, launcher, core);
  check(k2 === 2, "the next launch is index 2");
  const L2 = devAccount(core, k2).address;
  const input3 = { name: "Retry Coin", symbol: "RTRY", choice: row.choice, devBuy: parseEther("0.2"), split: { creator: 10_000, holders: 0 } };
  const badChoice = { ...row.choice, tier: 250 };
  const hype7 = await privateHype();
  check(await rejects(launchPrivate(core, A, launcher, { ...input3, choice: badChoice }, k2, step), /./), "a launch Montra won't take fails");
  const waiting7 = await bal(L2);
  const cost3 = await launchCost(pub, input3.devBuy);
  check(waiting7 >= cost3.cashOut - cost3.cashOut / 100n && hype7 - (await privateHype()) > 0n, `its ${formatEther(waiting7)} HYPE waits at launch address #2 (it never reached the launcher)`);
  check((await nextLaunchIndex(pub, launcher, core)) === k2, "the failed launch doesn't use up its index");
  const hype7b = await privateHype();
  const l3 = await launchPrivate(core, A, launcher, input3, k2, step);
  launchTxs.push(l3.launchTx);
  check((await privateHype()) === hype7b, "the retry launched with the HYPE already there: nothing more left the private balance");
  check((await devBalance(pub, l3)) > 0n && l3.dev.toLowerCase() === L2.toLowerCase(), "RTRY launched from the same launch address, dev buy and all");

  // ── 8. Abandoned: bring a launch address's HYPE back ──
  log("8 · A launch abandoned after its cash out: the HYPE comes back into the private balance");
  const k3 = await nextLaunchIndex(pub, launcher, core);
  const L3 = devAccount(core, k3).address;
  await rejects(launchPrivate(core, A, launcher, { ...input3, symbol: "GONE", choice: badChoice }, k3, step), /./);
  const stuck = await bal(L3);
  check(stuck > 0n, `${formatEther(stuck)} HYPE waits at launch address #${k3}`);
  const hype8 = await privateHype();
  const back = await reclaimLaunchAddress(core, A, k3, 0n, step);
  check((await privateHype()) - hype8 === back && back > 0n, `+${formatEther(back)} HYPE back in Alice's private balance, shielded by the launch address itself`);
  check((await bal(L3)) <= stuck - back, `what's left there is the deposit's gas change (${formatEther(await bal(L3))} HYPE)`);
  check(await rejects(reclaimLaunchAddress(core, A, k3, 0n, step), /Not enough/), "nothing more to bring back");

  // ── 9. A launch address out of gas: a claim tops it up first ──
  log("9 · The first launch address runs out of gas; a claim tops it up from the private balance");
  const l0w = createWalletClient({ chain, account: devAccount(core, 0), transport: T });
  const gp = await pub.getGasPrice();
  const drain = (await bal(L0)) - gp * 2n * 21_000n;
  if (drain > 0n) await wait(await l0w.sendTransaction({ to: S, value: drain, gas: 21_000n, maxFeePerGas: gp * 2n, maxPriorityFeePerGas: 0n }));
  check((await bal(L0)) < gp * BOX_CLAIM_GAS, `launch address #0 is nearly empty (${formatEther(await bal(L0))} HYPE)`);
  await bobTrade(l1.token, parseEther("20"), 50n);
  const hype9 = await privateHype();
  const c9 = await claimFeeBox(core, A, l1r, step);
  check(c9.claimed > 0n && (await bal(L0)) > 0n, `the claim went through after a small top-up (launch address now ${formatEther(await bal(L0))} HYPE)`);
  const net9 = (await privateHype()) - hype9;
  check(net9 < c9.collected && net9 > 0n, `the top-up came from the private balance, the fees went back into it (net +${formatEther(net9)} HYPE)`);

  // ── 10. The escrow launch, for a relay that serves the launcher (our own keeper one day) ──
  log("10 · The one-call escrow launch through a relay that serves it (Cloak's doesn't)");
  const K = await unlock(ownKeeper as never, { load: () => saved as never, save: (x) => (saved = x) });
  const kCore = K.cores[0] as GloamCore;
  const k4 = await nextLaunchIndex(pub, launcher, kCore);
  const x4 = await prepareEscrowLaunch(kCore, K, launcher, { ...input3, symbol: "ESCR" }, k4, step);
  check(await rejects(cloak.submit({ kind: "montraLaunch", to: launcher, data: x4.data }), /not a contract this relay serves/), "Cloak's relay refuses the escrow launch");
  const l4 = await sendEscrowLaunch(kCore, x4, step);
  launchTxs.push(l4.launchTx);
  check(((await pub.readContract({ address: l4.token, abi: ABI.token, functionName: "creator" })) as Address).toLowerCase() === launcher.toLowerCase() && (await devBalance(pub, l4)) > 0n, "our own keeper launched ESCR in one call from one note");
  const alone = async (x: PreparedLaunch) => {
    const a = decodeFunctionData({ abi: LAUNCHER_ABI, data: x.data }).args as unknown as [{ proof: Hex; root: Hex; nullifier: Hex; amount: bigint }];
    await cloak.submit({ kind: "unshield", to: PRIVACY.gloamVault, data: encodeFunctionData({ abi: VAULT, functionName: "unshield", args: [a[0].proof, a[0].root, a[0].nullifier, zeroAddress, x.escrow, a[0].amount] }) });
    check((await pub.readContract({ address: PRIVACY.gloamVault, abi: VAULT, functionName: "isSpent", args: [a[0].nullifier] })) as boolean, "someone sent the escrow launch's unshield alone (Cloak's relay serves that): its HYPE sits at the escrow");
  };
  const k5 = await nextLaunchIndex(pub, launcher, kCore);
  const x5 = await prepareEscrowLaunch(kCore, K, launcher, { ...input3, symbol: "NVR" }, k5, step);
  await alone(x5);
  const hype10 = await privateHype(kCore);
  check((await sendEscrowLaunch(kCore, x5, step).then(() => null, (e) => e)) instanceof LaunchRefunded, "the launch call then refunds instead of launching");
  check((await privateHype(kCore)) - hype10 === x5.key.refundAmount, `the refund note is back in Alice's private balance: +${formatEther(x5.key.refundAmount)} HYPE`);
  check(await rejects(sendEscrowLaunch(kCore, x5, step), /revert|EscrowUsed/i), "the escrow can't be opened twice");
  const x6 = await prepareEscrowLaunch(kCore, K, launcher, { ...input3, symbol: "NVR2" }, k5, step);
  await alone(x6);
  const out = privateKeyToAccount(generatePrivateKey()).address;
  check(await rejects((async () => {
    const digest = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "exitDigest", args: [x6.escrow, S] })) as Hex;
    return wait(await stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "exit", args: [x6.key, S, await privateKeyToAccount(KEYS.stranger).sign({ hash: digest })] }));
  })(), /revert|BadExit/i), "an exit signed by anyone but the one-time exit key is refused");
  await wait(await launchExit(kCore, launcher, x6.key, out));
  check((await bal(out)) > 0n && (await bal(out)) <= x6.key.amount, `the exit key sent the escrow's ${formatEther(await bal(out))} HYPE to an address of Alice's choosing`);
  check(await rejects(sendEscrowLaunch(kCore, x6, step), /revert|EscrowUsed/i), "after an exit, the launch can't run");

  // ── privacy and the relay, over everything ──
  log("Privacy and Cloak's relay, over the whole run");
  const aliceTxs = Number(await pub.getTransactionCount({ address: alice.account.address }));
  check(aliceTxs === 1, `Alice's wallet sent exactly one transaction: the shield (${aliceTxs})`);
  const relayedAll = cloak.record.sent.map((c) => c.hash);
  const leaks = await Promise.all([...relayedAll, ...launchTxs].map(mentionsAlice));
  check(!leaks.some(Boolean), `none of the ${relayedAll.length} relayed transactions or the ${launchTxs.length} launches mentions Alice's wallet`);
  const ours = new Set([PRIVACY.gloamVault, PRIVACY.memoBoard, PRIVACY.receive].map((a) => a.toLowerCase()));
  check(cloak.record.sent.every((c) => ours.has(c.to.toLowerCase())), `every call Cloak's relay sent went to Gloam's vault, the memo board or Cloak's receive contract (${[...new Set(cloak.record.sent.map((c) => c.kind))].join(", ")})`);
  const deliberate = new Set([launcher.toLowerCase(), l1.box.toLowerCase()]);
  const unexpected = cloak.record.refused.filter((r) => !deliberate.has(r.to.toLowerCase()));
  check(unexpected.length === 0, `Cloak's relay refused nothing the app sent (only the ${cloak.record.refused.length - unexpected.length} deliberate tests)`);
  for (const r of unexpected) console.log("     refused:", r.kind, r.to, r.why);
  check(new Set([L0, l2.dev, L2, L3].map((a) => a.toLowerCase())).size === 4, "four launch indexes, four unrelated launch addresses");
} catch (e) {
  console.error(e);
  failures++;
}
log(failures ? `${failures} of ${checks} check(s) FAILED` : `all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
