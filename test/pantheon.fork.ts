/**
 * Private positions on Pantheon, end to end, on a fork of Elysium MAINNET (99901): Pantheon's real engine, oracle and
 * LP pool, Gloam's real shielded vault and Cloak's real escrow (CloakGloamBids), with real zero-knowledge proofs.
 * Nothing is deployed. Pantheon's keeper is impersonated to fill the orders at its own oracle's price.
 *
 *   npm run test:pantheon     (anvil on PATH, or the Hardhat node this repo installs; network access to the Elysium
 *                              RPC and jsDelivr)
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, gloamProvers, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, fallbackIndex, recoverSeats, type ReceiveRoute } from "../projects/eloscape/src/index.js";
import {
  ABI, PANTHEON_POOL, PANTHEON_SEAT_LABELS, USDC, acceptable, collectUsdc, closePrivately, engineOf, feedMarkets, market, openPrivately, positionView, recoverPantheon, roomOnChain, roomUsd, settlePrivately,
} from "../projects/pantheon/src/index.js";

const PORT = 8596;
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

/** Stand-in for Cloak's relay: sends the exact call it is given, from its own wallet. */
const sent: Hex[] = [];
async function submit(call: { kind: string; to: Address; data: Hex }): Promise<Hex> {
  const hash = await relayer.sendTransaction({ to: call.to, data: call.data });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`relayed ${call.kind} reverted (${hash})`);
  sent.push(hash);
  return hash;
}
const ERC20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);
const usd = (x: bigint) => `$${formatUnits(x, 6)}`;

try {
  const forkBlock = await pub.getBlockNumber();
  const engine = await engineOf(pub);
  const keeper = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "keeper" })) as Address;
  log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"}); Pantheon engine ${engine}, keeper ${keeper}`);

  // a market with room on the long side, from Pantheon's own feed
  const all = await feedMarkets();
  const feed = all.filter((m) => !m.paused && m.cls === "elysium").sort((a, b) => roomUsd(b, true) - roomUsd(a, true));
  const pick = feed[0];
  check(!!pick && roomUsd(pick, true) >= 20, `market ${pick?.symbol} has ${pick ? roomUsd(pick, true).toFixed(0) : 0} USD of room for longs`);
  const m = await market(pub, engine, pick.key);
  check(m.rules.enabled && m.rules.maxLeverage >= 2, `${pick.symbol}: enabled, up to ${m.rules.maxLeverage}×, price ${formatEther(m.price)} USD, execution fee ${formatEther(m.fee)} HYPE`);

  // ── Alice's private balance: 50 USDC and 1 HYPE ────────────────────────────
  await impersonate(PANTHEON_POOL);
  await setBalance(PANTHEON_POOL, parseEther("1"));
  await as(PANTHEON_POOL).writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [alice.account.address, 50_000_000n] }); // test money for Alice
  let saved: unknown[] = [];
  const A = await GloamPrivate.unlock(alice, {
    publicClient: pub, chainId: ELYSIUM_MAINNET,
    gloamVault: { pool: PRIVACY.gloamVault, poolBlock: PRIVACY.gloamVaultBlock },
    payMemo: PRIVACY.memoBoard, whype: PRIVACY.whype, bids: PRIVACY.bids, receive: PRIVACY.receive,
    provers: gloamProvers(), submit, logChunk: 50_000n,
    records: { load: () => saved as never, save: (x: unknown[]) => (saved = x) },
  } as never);
  const core = A.cores[0] as GloamCore;
  const privately = async (asset: Address) => (await core.sync(), core.ownNotes(asset).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 50 USDC and 1 HYPE (her only public steps)");
  await core.shield(alice, USDC, 50_000_000n);
  await A.shieldHype(alice, parseEther("1"));
  check((await privately(USDC)) === 50_000_000n && (await privately(HYPE)) === parseEther("1"), "Alice holds 50 USDC and 1 HYPE privately");
  const plan = { fallbackTo: (n: Hex) => A.receiveAddress(fallbackIndex(n)) };
  let nextIdx = 1000; // receive routes for payouts
  const viaReceive = async (): Promise<ReceiveRoute> => { const n = nextIdx++; return { address: await A.receiveAddress(n), collect: async () => { await A.collectReceived(n); await collectUsdc(A as never, n); } }; };
  const step = (s: string) => log("   ", s);

  // ── 1. Open: a fresh seat asks Pantheon for a 2× long with $10 of margin ──
  log(`1 · Alice opens a private 2× long on ${pick.symbol} with $10 of margin`);
  const pp = await openPrivately(core, { key: pick.key, isLong: true, collateral: 10_000_000n, leverage: 2, price: acceptable(m.price, true, 200) }, plan, step);
  const order = await pub.readContract({ address: engine, abi: ABI.engine, functionName: "orders", args: [pp.orderId] });
  check(order[1].toLowerCase() === pp.seat.account.toLowerCase(), `Pantheon recorded order ${pp.orderId} from the seat ${pp.seat.account.slice(0, 10)}…, not Alice`);
  check(order[4] === 10_000_000n && order[5] === 2, `the order holds ${usd(order[4])} of margin at ${order[5]}×`);
  check((await positionView(pub, pp)).state === "pending", "it waits for Pantheon's keeper");

  // Pantheon's keeper fills it at its oracle's latest price
  await impersonate(keeper);
  await setBalance(keeper, parseEther("1"));
  const oracle = await pub.readContract({ address: engine, abi: ABI.engine, functionName: "oracle" });
  const [price] = await pub.readContract({ address: oracle, abi: ABI.oracle, functionName: "read", args: [pick.token!] });
  const time = (await pub.getBlock()).timestamp;
  const fill = await as(keeper).writeContract({ address: engine, abi: ABI.engine, functionName: "executeOpen", args: [pp.orderId, price, time] });
  check((await pub.waitForTransactionReceipt({ hash: fill })).status === "success", `the keeper filled it at ${formatEther(price)} USD`);
  const v1 = await positionView(pub, pp);
  check(v1.state === "open" && v1.size! > 0n, `the seat holds position ${v1.positionId}: size ${usd(v1.size ?? 0n)}, margin ${usd(v1.collateral ?? 0n)}`);

  // ── 2. Close ──────────────────────────────────────────────────────────────
  log("2 · Alice closes it");
  await closePrivately(core, pp, acceptable(price, false, 200), step);
  const closeId = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "nextOrderId" })) - 1n;
  const [price2] = await pub.readContract({ address: oracle, abi: ABI.oracle, functionName: "read", args: [pick.token!] });
  const time2 = (await pub.getBlock()).timestamp;
  const fill2 = await as(keeper).writeContract({ address: engine, abi: ABI.engine, functionName: "executeClose", args: [closeId, price2, time2] });
  check((await pub.waitForTransactionReceipt({ hash: fill2 })).status === "success", "the keeper filled the close");
  const v2 = await positionView(pub, pp);
  check(v2.state === "closed" && v2.seatUsdc > 0n, `closed; the seat got ${usd(v2.seatUsdc)} back (deferred ${usd(v2.deferred)})`);

  // ── 3. Back into the private balance ──────────────────────────────────────
  log("3 · The seat's USDC and leftover HYPE go back to Alice's private balance");
  const before = await privately(USDC);
  const back = await settlePrivately(core, pp, viaReceive, step);
  const after = await privately(USDC);
  const atReceive = await pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [await A.receiveAddress(1000)] });
  log(`   private USDC ${usd(before)} → ${usd(after)}; left at the receive address ${usd(atReceive)}`);
  check(after - before === back.usdc && back.usdc > 9_000_000n, `+${usd(back.usdc)} private USDC`);
  check(back.hype > 0n && (await pub.getBalance({ address: pp.seat.account })) === 0n, `the seat's leftover ${formatEther(back.hype)} HYPE went back too; the seat is empty`);

  // ── 3b. A Hyperliquid-priced market: BTC ──────────────────────────────────
  const btc = all.find((x) => x.key === "BTC")!;
  const room = await roomOnChain(pub, engine, "BTC", false);
  log(`3b · Alice opens a private 2× short on BTC (${btc.price} USD) with $10 of margin; room for shorts ${room.side.toFixed(0)} USD`);
  const mb = await market(pub, engine, "BTC", btc.price);
  check(mb.rules.enabled && mb.rules.maxLeverage === 5, `BTC is enabled on Pantheon's engine, up to ${mb.rules.maxLeverage}×`);
  const pb = await openPrivately(core, { key: "BTC", feedPrice: btc.price, isLong: false, collateral: 10_000_000n, leverage: 2, price: acceptable(mb.price, false, 200) }, plan, step);
  const fb = await as(keeper).writeContract({ address: engine, abi: ABI.engine, functionName: "executeOpen", args: [pb.orderId, mb.price, (await pub.getBlock()).timestamp] });
  check((await pub.waitForTransactionReceipt({ hash: fb })).status === "success", `the keeper filled the BTC short at ${btc.price} USD`);
  const vb = await positionView(pub, pb, btc.price);
  check(vb.state === "open" && vb.size === 20_000_000n && vb.pnl !== undefined, `the seat ${pb.seat.account.slice(0, 10)}… holds a 20 USD BTC short (P/L ${vb.pnl})`);
  await closePrivately(core, pb, acceptable(mb.price, true, 200), step);
  const cb = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "nextOrderId" })) - 1n;
  const fb2 = await as(keeper).writeContract({ address: engine, abi: ABI.engine, functionName: "executeClose", args: [cb, mb.price, (await pub.getBlock()).timestamp] });
  check((await pub.waitForTransactionReceipt({ hash: fb2 })).status === "success", "the keeper filled the BTC close");
  const backB = await settlePrivately(core, pb, viaReceive, step);
  check(backB.usdc > 9_000_000n, `+${usd(backB.usdc)} private USDC from the BTC trade`);

  // ── 4. Found again on a new device ────────────────────────────────────────
  log("4 · A new device finds the position again from the chain");
  const B = await GloamPrivate.unlock(alice, {
    publicClient: pub, chainId: ELYSIUM_MAINNET,
    gloamVault: { pool: PRIVACY.gloamVault, poolBlock: PRIVACY.gloamVaultBlock },
    payMemo: PRIVACY.memoBoard, whype: PRIVACY.whype, bids: PRIVACY.bids, receive: PRIVACY.receive,
    provers: gloamProvers(), submit, logChunk: 50_000n,
    records: { load: () => [] as never, save: () => {} },
  } as never);
  const seats = await recoverSeats(B.cores[0] as GloamCore, { labels: PANTHEON_SEAT_LABELS, receiveAddress: (n) => B.receiveAddress(n), logChunk: 50_000n });
  const found = await recoverPantheon(pub, seats);
  const f1 = found.find((x) => x.seat.account.toLowerCase() === pp.seat.account.toLowerCase());
  const f2 = found.find((x) => x.seat.account.toLowerCase() === pb.seat.account.toLowerCase());
  check(found.length === 2 && !!f1 && f1.key === pick.key && f1.isLong && !!f2 && f2.key === "BTC" && !f2.isLong, "the new device found both positions with their markets: the coin long and the BTC short");

  // ── privacy ───────────────────────────────────────────────────────────────
  const txs = await Promise.all(sent.map((h) => pub.getTransaction({ hash: h })));
  check(txs.every((t) => t.from.toLowerCase() === relayer.account.address.toLowerCase()), `all ${txs.length} private transactions were sent by the relay`);
  check(txs.every((t) => !t.input.toLowerCase().includes(alice.account.address.slice(2).toLowerCase())), "Alice's wallet address is in none of their calldata");
  const opens = await pub.getContractEvents({ address: engine, abi: ABI.engine, eventName: "OrderRequested", args: { trader: alice.account.address }, fromBlock: forkBlock });
  check(opens.length === 0, "Pantheon has no order from Alice's wallet");
} catch (e) {
  failures++;
  console.error(e);
} finally {
  node.kill();
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}
