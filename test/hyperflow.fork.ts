/**
 * Pay for AI privately, end to end, on a fork of Elysium MAINNET (99901): HyperFlow's real payment contract, Gloam's
 * real shielded vault, Cloak's real receive contract, real zero-knowledge proofs. Nothing is deployed, and no real
 * money moves: the fork is thrown away.
 *
 *   npm run test:hyperflow     (anvil on PATH, or the Hardhat node this repo installs; network access to the Elysium
 *                               RPC, HyperFlow's public config and jsDelivr)
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, gloamProvers, type GloamCore, walletCoreSubmitter } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, type ReceiveRoute, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import { PANTHEON_POOL, collectUsdc } from "../projects/pantheon/src/index.js";
import {
  ABI, DISCLOSURE, GAS_HYPE, MAX_TOP_UP, USDC, accountIdFrom, accountIdOf, accountLabel, aiIdentity, fundIdentity, hyperflowConfig, identityView, piecesOf, sweepBack, topUp,
} from "../projects/hyperflow/src/index.js";

const PORT = 8597;
const RPC = `http://127.0.0.1:${PORT}`;
const KEYS = { alice: generatePrivateKey(), relayer: generatePrivateKey() };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const log = (...a: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
}
async function rejects(p: Promise<unknown>, re: RegExp): Promise<string> {
  try { await p; return ""; } catch (e) { const m = (e as Error).message; return re.test(m) ? m : `unexpected: ${m}`; }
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
const setBalance = (a: Address, wei: bigint) => rpc(`${NS}_setBalance`, [a, toHex(wei)]);
const impersonate = (a: Address) => rpc(`${NS}_impersonateAccount`, [a]);

const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const T = http(RPC, { timeout: 300_000, retryCount: 3 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const wallet = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const as = (a: Address) => createWalletClient({ chain, account: a, transport: T });
const alice = wallet(KEYS.alice), relayer = wallet(KEYS.relayer);
for (const a of [alice, relayer]) await setBalance(a.account.address, parseEther("500"));

/** Sends a call too big for one transaction (a post-quantum spend) in parts through GloamProofStage, as Cloak's relay does. */
const staged = walletCoreSubmitter(pub, relayer as never);
/** Stand-in for Cloak's relay: sends the exact call it is given, from its own wallet. */
async function submit(call: { kind: string; to: Address; data: Hex }): Promise<Hex> {
  const hash = await staged(call as never);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`relayed ${call.kind} reverted (${hash})`);
  return hash;
}
const ERC20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const usd = (x: bigint) => `$${formatUnits(x, 6)}`;

try {
  const forkBlock = await pub.getBlockNumber();
  const cfg = await hyperflowConfig();
  log(`Fork of Elysium mainnet at block ${forkBlock} (${useAnvil ? "anvil" : "Hardhat"}); HyperFlow's payment contract ${cfg.payment} (from its live config)`);
  check(!(await pub.readContract({ address: cfg.payment, abi: ABI.payment, functionName: "paused" })), "HyperFlow's payments are open");

  // ── Alice's private balance: 60 USDC and 1 HYPE ────────────────────────────
  await impersonate(PANTHEON_POOL);
  await setBalance(PANTHEON_POOL, parseEther("1"));
  await as(PANTHEON_POOL).writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [alice.account.address, 60_000_000n] }); // test money
  let saved: unknown[] = [];
  const A = await GloamPrivate.unlock(alice, {
    publicClient: pub, chainId: ELYSIUM_MAINNET,
    ...privacyUnlockConfig(), submit, logChunk: 50_000n,
    records: { load: () => saved as never, save: (x: unknown[]) => (saved = x) },
  } as never);
  const core = A.cores[0] as GloamCore;
  const privately = async (asset: Address) => (await core.sync(), core.ownNotes(asset).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 60 USDC and 1 HYPE (her only public steps)");
  await core.shield(alice, USDC, 60_000_000n);
  await A.shieldHype(alice, parseEther("1"));
  check((await privately(USDC)) === 60_000_000n, "Alice holds 60 USDC privately");
  let nextIdx = 2000;
  const viaReceive = async (): Promise<ReceiveRoute> => { const n = nextIdx++; return { address: await A.receiveAddress(n), collect: async () => { await A.collectReceived(n); await collectUsdc(A as never, n); } }; };
  const step = (s: string) => log("   ", s);

  // ── 1. The AI identity ─────────────────────────────────────────────────────
  log("1 · Alice's AI identity, made on her device from her private account");
  const id = aiIdentity(core, 0);
  check(aiIdentity(core, 0).address === id.address, `identity 0 is ${id.address}, the same every time (any device rebuilds it)`);
  check(aiIdentity(core, 1).address !== id.address && id.address.toLowerCase() !== alice.account.address.toLowerCase(), "identity 1 is a different address, and neither is Alice's wallet");
  check(piecesOf(35_000_000n).join() === "25000000,10000000", "a $35 top-up goes as $25 + $10");
  check(/steps of \$5/.test(await rejects(Promise.resolve().then(() => piecesOf(33_000_000n)), /steps of/)), "a $33 top-up is refused (not standard pieces)");
  check(/at most|between/.test(await rejects(Promise.resolve().then(() => piecesOf(MAX_TOP_UP + 5_000_000n)), /between/)), `more than ${usd(MAX_TOP_UP)} in one top-up is refused`);
  check(DISCLOSURE === "Cloak hides who paid. HyperFlow and the AI model still see your prompts.", "the disclosure is word for word");

  // ── 2. Fund it from the private balance ────────────────────────────────────
  log("2 · $35 of USDC (as $25 + $10) and a little HYPE go from her private balance to the identity");
  const aliceNonce = await pub.getTransactionCount({ address: alice.account.address });
  const funded = await fundIdentity(core, id, 35_000_000n, {}, step);
  const v0 = await identityView(pub, cfg.payment, id.address);
  check(v0.usdc === 35_000_000n, `the identity holds exactly ${usd(v0.usdc)} of USDC: round pieces, no fingerprint`);
  check(v0.hype === GAS_HYPE && funded.gas === GAS_HYPE, `and ${formatEther(v0.hype)} HYPE for gas`);
  check((await pub.getTransactionCount({ address: alice.account.address })) === aliceNonce, "Alice's wallet sent nothing (the relay did)");

  // ── 3. First purchase (as on HyperFlow's own page), then accountId from chain ──
  const account = "ce9da516528c497b8d30d53a63c4f97b"; // a made-up HyperFlow account id (a UUID without dashes)
  log(`3 · The identity buys $5 of credits for account ${account}, as HyperFlow's own page would`);
  const first = await topUp(pub, chain, RPC, id, cfg, accountIdFrom(account), 5_000_000n, step);
  const rc = await pub.getTransactionReceipt({ hash: first.tx });
  const tx = await pub.getTransaction({ hash: first.tx });
  check(rc.status === "success" && tx.from.toLowerCase() === id.address.toLowerCase(), `HyperFlow took it from the identity, not Alice (gas used ${rc.gasUsed}, ${formatEther(rc.gasUsed * rc.effectiveGasPrice)} HYPE)`);
  check(first.credit === 5_000_000n, `HyperFlow credited ${formatUnits(first.credit, 6)} credits for $5`);
  const found = await accountIdOf(pub, cfg.payment, id.address);
  check(!!found && accountLabel(found) === account, `the page reads the account back from chain: ${found ? accountLabel(found) : "none"}`);
  check(accountIdFrom("ce9da516-528c-497b-8d30-d53a63c4f97b") === accountIdFrom(account), "the UUID with dashes gives the same accountId");

  // ── 4. Later top-ups from this page ────────────────────────────────────────
  log("4 · A later $25 top-up from the page, to the account read from chain");
  const second = await topUp(pub, chain, RPC, id, cfg, found!, 25_000_000n, step);
  check(second.credit === 25_000_000n, `credited ${formatUnits(second.credit, 6)} more`);
  check(/at most/.test(await rejects(topUp(pub, chain, RPC, id, cfg, found!, MAX_TOP_UP + 1n, step), /at most/)), "a top-up over the cap is refused before anything is sent");
  check(/fund it first/.test(await rejects(topUp(pub, chain, RPC, id, cfg, found!, 10_000_000n, step), /fund it first/)), "a top-up the identity can't pay for is refused with a plain message");
  const v1 = await identityView(pub, cfg.payment, id.address);
  check(v1.purchases.length === 2 && v1.credited === 30_000_000n && v1.purchases.every((p) => p.account === account), `2 purchases, ${formatUnits(v1.credited, 6)} credits, all to one account`);
  check(v1.usdc === 5_000_000n, `the identity has ${usd(v1.usdc)} left`);

  // ── 5. Leftovers back to the private balance ───────────────────────────────
  log("5 · The leftover USDC and HYPE go back to Alice's private balance");
  const beforeUsdc = await privately(USDC);
  const back = await sweepBack(pub, chain, RPC, id, viaReceive, step);
  const afterUsdc = await privately(USDC);
  check(back.usdc === 5_000_000n && afterUsdc - beforeUsdc === 5_000_000n, `${usd(back.usdc)} back in her private balance (${usd(beforeUsdc)} → ${usd(afterUsdc)})`);
  const v2 = await identityView(pub, cfg.payment, id.address);
  check(v2.usdc === 0n && v2.hype < parseEther("0.0001"), `the identity is empty: ${usd(v2.usdc)}, ${formatEther(v2.hype)} HYPE`);
  check(back.hype > 0n, `${formatEther(back.hype)} HYPE swept back too`);
  check((await pub.getTransactionCount({ address: alice.account.address })) === aliceNonce, "Alice's wallet still sent nothing after shielding");
} catch (e) {
  console.error(e);
  failures++;
} finally {
  log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
  node.kill();
  process.exit(failures === 0 ? 0 : 1);
}
