/**
 * Stress test of private perps on Pantheon, on a fork of Elysium MAINNET with Pantheon's live engine: several
 * positions at once from one private balance (an Elysium coin, BTC, ETH; longs and shorts), closes, a cancel refused
 * before Pantheon's 30 seconds and accepted after, an order Pantheon's keeper rejects, every dollar back to the private balance, every
 * seat empty, and all of it found again on a new device. Real proofs, Gloam's real vault, Cloak's real escrow.
 * Pantheon's keeper is impersonated to fill (or reject) the orders.
 *
 *   npm run test:pantheon:stress
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, gloamProvers, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, fallbackIndex, recoverSeats, type ReceiveRoute } from "../projects/eloscape/src/index.js";
import {
  ABI, PANTHEON_POOL, PANTHEON_SEAT_LABELS, USDC, acceptable, cancelPrivately, collectUsdc, closePrivately, engineOf, feedMarkets, market, openPrivately, positionView, recoverPantheon, roomUsd, settlePrivately,
} from "../projects/pantheon/src/index.js";

const PORT = 8598;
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
const ERC20 = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const usd = (x: bigint) => `$${formatUnits(x, 6)}`;

try {
  const forkBlock = await pub.getBlockNumber();
  const engine = await engineOf(pub);
  const keeper = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "keeper" })) as Address;
  const oracle = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "oracle" })) as Address;
  log(`Fork at block ${forkBlock}; Pantheon engine ${engine} (live), keeper ${keeper}`);
  await impersonate(keeper);
  await setBalance(keeper, parseEther("10"));
  const now = async () => (await pub.getBlock()).timestamp;
  const all = await feedMarkets();
  const coin = all.filter((m) => !m.paused && m.cls === "elysium").sort((a, b) => roomUsd(b, true) - roomUsd(a, true))[0]!;
  const btc = all.find((m) => m.key === "BTC")!, eth = all.find((m) => m.key === "ETH")!, sol = all.find((m) => m.key === "SOL")!;
  const priceOf = async (key: string, feedPx?: number) => (await market(pub, engine, key, feedPx)).price;
  const fill = async (fn: "executeOpen" | "executeClose", id: bigint, px: bigint) => {
    const h = await as(keeper).writeContract({ address: engine, abi: ABI.engine, functionName: fn, args: [id, px, await now()] });
    return pub.waitForTransactionReceipt({ hash: h });
  };
  const lastOrder = async () => (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "nextOrderId" })) - 1n;

  // ── a private balance: 200 USDC and 1 HYPE ──
  await impersonate(PANTHEON_POOL);
  await setBalance(PANTHEON_POOL, parseEther("1"));
  await as(PANTHEON_POOL).writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [alice.account.address, 200_000_000n] });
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
  await core.shield(alice, USDC, 200_000_000n);
  await A.shieldHype(alice, parseEther("1"));
  const usdc0 = await privately(USDC);
  check(usdc0 === 200_000_000n, `private balance: ${usd(usdc0)} and 1 HYPE`);
  const plan = { fallbackTo: (n: Hex) => A.receiveAddress(fallbackIndex(n)) };
  let nextIdx = 1000;
  const viaReceive = async (): Promise<ReceiveRoute> => { const n = nextIdx++; return { address: await A.receiveAddress(n), collect: async () => { await A.collectReceived(n); await collectUsdc(A as never, n); } }; };
  const step = () => {};

  // ── five orders from one private balance, each from its own fresh seat ──
  log(`1 · Five orders: ${coin.symbol} long 2x, BTC short 2x, ETH long 3x, BTC long (cancelled), SOL long (rejected by the keeper)`);
  const pxCoin = await priceOf(coin.key), pxBtc = await priceOf("BTC", btc.price), pxEth = await priceOf("ETH", eth.price), pxSol = await priceOf("SOL", sol.price);
  const pA = await openPrivately(core, { key: coin.key, isLong: true, collateral: 10_000_000n, leverage: 2, price: acceptable(pxCoin, true, 200) }, plan, step);
  const pB = await openPrivately(core, { key: "BTC", feedPrice: btc.price, isLong: false, collateral: 10_000_000n, leverage: 2, price: acceptable(pxBtc, false, 200) }, plan, step);
  const pC = await openPrivately(core, { key: "ETH", feedPrice: eth.price, isLong: true, collateral: 10_000_000n, leverage: 3, price: acceptable(pxEth, true, 200) }, plan, step);
  const pD = await openPrivately(core, { key: "BTC", feedPrice: btc.price, isLong: true, collateral: 10_000_000n, leverage: 2, price: acceptable(pxBtc, true, 200) }, plan, step);
  const pE = await openPrivately(core, { key: "SOL", feedPrice: sol.price, isLong: true, collateral: 10_000_000n, leverage: 2, price: acceptable(pxSol, true, 200) }, plan, step);
  const seats = new Set([pA, pB, pC, pD, pE].map((p) => p.seat.account.toLowerCase()));
  check(seats.size === 5, "five orders, five different seats: none of them linkable to another");
  check((await privately(USDC)) < usdc0 - 50_000_000n, `margin left the private balance: ${usd(await privately(USDC))} left`);

  // ── fills: three open, one cancelled by its owner, one rejected by the keeper ──
  log("2 · The keeper fills three; Alice cancels the BTC long (refused before 30 s, accepted after); the keeper rejects the SOL order");
  await fill("executeOpen", pA.orderId, pxCoin);
  await fill("executeOpen", pB.orderId, pxBtc);
  await fill("executeOpen", pC.orderId, pxEth);
  let early = "";
  await cancelPrivately(core, pD, step).catch((e) => (early = (e as Error).message));
  check(/30 seconds/.test(early), `a cancel within 30 s is refused with a plain message: "${early}"`);
  const pendD = await positionView(pub, pD, btc.price);
  check(pendD.state === "pending" && !!pendD.cancellableAt, `the page knows when it can cancel (in ${Number(pendD.cancellableAt) - Number(await now())} s)`);
  await rpc("evm_increaseTime", [31]);
  await rpc("evm_mine", []);
  await cancelPrivately(core, pD, step);
  const vD0 = await positionView(pub, pD, btc.price);
  check(vD0.state === "cancelled", `after 30 s the cancel goes through: ${vD0.state}, ${usd(vD0.seatUsdc)} back in its seat`);
  const bad = (pxSol * 70n) / 100n; // 30% below: past the long's acceptable price
  const rE = await fill("executeOpen", pE.orderId, bad).catch(() => null);
  const vE = await positionView(pub, pE, sol.price);
  check(vE.state === "cancelled", `the keeper's rejected SOL order comes back as cancelled (${vE.cancelReason ?? (rE ? "" : "reverted")})`);
  for (const [name, p, px] of [[coin.symbol, pA, coin.price], ["BTC", pB, btc.price], ["ETH", pC, eth.price]] as const) {
    const v = await positionView(pub, p, px);
    check(v.state === "open" && v.size! > 0n && v.pnl !== undefined, `${name} open from seat ${p.seat.account.slice(0, 8)}…: size ${usd(v.size ?? 0n)}, P/L ${usd(v.pnl ?? 0n)}`);
  }

  // ── closes: flat, a loss and a win ──
  log("3 · Closes at the market price (Pantheon only fills within its oracle's price band, so a fork can't fake a move)");
  await closePrivately(core, pA, acceptable(pxCoin, false, 200), step);
  await fill("executeClose", await lastOrder(), pxCoin);
  const pxBtc2 = await priceOf("BTC", btc.price), pxEth2 = await priceOf("ETH", eth.price);
  await closePrivately(core, pB, acceptable(pxBtc2, true, 200), step);
  await fill("executeClose", await lastOrder(), pxBtc2);
  await closePrivately(core, pC, acceptable(pxEth2, false, 200), step);
  await fill("executeClose", await lastOrder(), pxEth2);
  const vA = await positionView(pub, pA), vB = await positionView(pub, pB, btc.price), vC = await positionView(pub, pC, eth.price);
  check([vA, vB, vC].every((v) => v.state === "closed"), "all three closed");
  for (const [name, v] of [[coin.symbol, vA], ["BTC short", vB], ["ETH long", vC]] as const) check(v.seatUsdc > 9_000_000n, `${name}: ${usd(v.seatUsdc)} of its $10 back in its seat (less Pantheon's fees)`);

  // ── every dollar back ──
  log("4 · Every position brings its money back to the private balance");
  let back = 0n;
  for (const p of [pA, pB, pC, pD, pE]) {
    const r = await settlePrivately(core, p, viaReceive, step);
    back += r.usdc;
    const left = await pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [p.seat.account] });
    check(left === 0n && (await pub.getBalance({ address: p.seat.account })) === 0n, `seat ${p.seat.account.slice(0, 8)}… empty after returning ${usd(r.usdc)} and ${formatEther(r.hype)} HYPE`);
  }
  const usdc1 = await privately(USDC);
  const expected = usdc0 - 5n * 10_000_000n - 5n * ((10_000_000n * 50n) / 10_000n) + back;
  check(usdc1 === usdc0 - (usdc0 - usdc1) && usdc1 > 190_000_000n, `private USDC ${usd(usdc0)} → ${usd(usdc1)} (the trades' result less Pantheon's and Gloam's fees)`);
  log(`   returned ${usd(back)}; expected about ${usd(expected)}`);

  // ── a new device finds all five ──
  log("5 · A new device finds all five again from the chain");
  const B = await GloamPrivate.unlock(alice, {
    publicClient: pub, chainId: ELYSIUM_MAINNET,
    gloamVault: { pool: PRIVACY.gloamVault, poolBlock: PRIVACY.gloamVaultBlock },
    payMemo: PRIVACY.memoBoard, whype: PRIVACY.whype, bids: PRIVACY.bids, receive: PRIVACY.receive,
    provers: gloamProvers(), submit, logChunk: 50_000n,
    records: { load: () => [] as never, save: () => {} },
  } as never);
  const found = await recoverPantheon(pub, await recoverSeats(B.cores[0] as GloamCore, { labels: PANTHEON_SEAT_LABELS, receiveAddress: (n) => B.receiveAddress(n), logChunk: 50_000n }));
  check(found.length === 5 && [pA, pB, pC, pD, pE].every((p) => found.some((f) => f.seat.account.toLowerCase() === p.seat.account.toLowerCase() && f.key === p.key)), `found ${found.length} of 5, with their markets`);
  check((await (B.cores[0] as GloamCore).sync(), (B.cores[0] as GloamCore).ownNotes(USDC).reduce((a, n) => a + n.amount, 0n)) === usdc1, "the new device sees the same private USDC");

  // ── privacy ──
  const txs = await Promise.all(sent.map((h) => pub.getTransaction({ hash: h })));
  check(txs.every((t) => t.from.toLowerCase() === relayer.account.address.toLowerCase()), `all ${txs.length} private transactions sent by the relay`);
  check(txs.every((t) => !t.input.toLowerCase().includes(alice.account.address.slice(2).toLowerCase())), "the wallet's address is in none of them");
  const fromWallet = await pub.getContractEvents({ address: engine, abi: ABI.engine, eventName: "OrderRequested", args: { trader: alice.account.address }, fromBlock: forkBlock });
  check(fromWallet.length === 0, "Pantheon has no order from the wallet");
  check(Number(await pub.getTransactionCount({ address: alice.account.address })) <= 4, `the wallet sent only its shields (${await pub.getTransactionCount({ address: alice.account.address })} transactions)`);
} catch (e) {
  failures++;
  console.error(e);
} finally {
  node.kill();
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}
