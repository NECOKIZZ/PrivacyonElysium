/**
 * Review PoC (not part of the suite). Two recovery gaps in projects/trade/src/index.ts, on a fork, through our keeper:
 *   A. after rollOver, a new device's recoverPositions no longer sees the holding as a token holding (the new seat
 *      has no Swapped event of its own), and following its advice (bringHome) makes it vanish while the tokens stay.
 *   B. HYPE pushed to a rescue address after a timeout (a sale cut off before bringHome) is not reported at all.
 *
 *   NODE_USE_ENV_PROXY=1 npx tsx test/.review-trade/recovery-gaps.fork.ts
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, privacyUnlockConfig, seatCall } from "../../projects/eloscape/src/index.js";
import { montraTokens } from "../../projects/montra/src/index.js";
import {
  bringHome, buyPrivately, deployRouter, findMarket, orderFor, recoverPositions, rescueAfterTimeout, rollOver, seatRescue, simulateOrder, swapCall, type TradeSetup,
} from "../../projects/trade/src/index.js";
import { createKeeper } from "../../services/keeper/src/keeper.js";
import { defaultApps } from "../../services/keeper/src/apps.js";

const PORT = 8610;
const RPC = `http://127.0.0.1:${PORT}`;
const ROOT = join(import.meta.dirname, "..", "..");
const K = { alice: generatePrivateKey(), relayer: generatePrivateKey(), seater: generatePrivateKey(), c: generatePrivateKey() };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
const node = spawn(join(ROOT, "node_modules", ".bin", "hardhat"), ["--config", join(ROOT, "test", "hardhat.fork.config.ts"), "node", "--port", String(PORT)], {
  cwd: ROOT, stdio: "ignore", env: { ...process.env, FORK_URL: process.env.FORK_URL ?? ELYSIUM_RPC },
});
process.on("exit", () => node.kill());
for (let i = 0; ; i++) {
  try { await rpc("eth_chainId"); break; } catch { if (i > 600) throw new Error("the fork did not start"); await sleep(100); }
}
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const T = http(RPC, { timeout: 300_000, retryCount: 3 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const W = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const alice = W(K.alice), relayer = W(K.relayer), seater = W(K.seater), C = W(K.c);
for (const w of [alice, relayer, seater, C]) await rpc("hardhat_setBalance", [w.account.address, toHex(parseEther("1000"))]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const bal = (t: Address, who: Address) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
const say = (s: string) => console.log("   ·", s);

try {
  const router = await deployRouter(C as never, pub);
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, router), hourlySpendWei: parseEther("50") });
  const submit = (call: { kind: string; to: Address; data: Hex }) => keeper.submit(call, "alice");
  const setup: TradeSetup = { router, keeper: { address: seater.account.address, tip: parseEther("0.0005") } };
  const listed = (await montraTokens({ sort: "volume", limit: 1 }))[0] as { address?: Address; token?: Address };
  const M = await findMarket(pub, (listed.address ?? listed.token)!);
  console.log(`router ${router}, market ${M.symbol}`);

  let saved: unknown[] = [];
  const A = await GloamPrivate.unlock(alice as never, {
    publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n,
    records: { load: () => saved as never, save: (x: unknown[]) => (saved = x) },
  } as never);
  await A.shieldHype(alice as never, parseEther("6"));
  const newDevice = () => GloamPrivate.unlock(alice as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records: { load: () => [] as never, save: () => {} } } as never);

  // ── A. roll-over ──
  console.log("\nA · buy, roll over, then a new device recovers");
  const b = await buyPrivately(A as never, setup, M, { amount: parseEther("1") }, say);
  const rolled = await rollOver(A as never, setup, b.position, {}, say);
  const held = await bal(M.token, rolled.seat.account);
  console.log(`   rolled seat ${rolled.seat.account} holds ${formatEther(held)} ${M.symbol}`);
  const B = await newDevice();
  const found = await recoverPositions(B as never, router, { logChunk: 5_000_000n });
  const f = found.find((x) => x.seat.account.toLowerCase() === rolled.seat.account.toLowerCase());
  console.log(`   new device sees the rolled seat as: ${f ? `token=${f.market.token} symbol="${f.market.symbol}" tokens=${formatEther(f.tokens)} waiting=${f.waiting}` : "NOT FOUND"}`);
  console.log(`   RESULT A1: ${f && f.market.token.toLowerCase() !== M.token.toLowerCase() ? "GAP CONFIRMED (holding not recognised as " + M.symbol + ")" : "not reproduced"}`);
  if (f) {
    await bringHome(B as never, f, say); // what a recovery UI does for a 'waiting' entry
    const again = await recoverPositions(B as never, router, { logChunk: 5_000_000n });
    const still = again.some((x) => x.seat.account.toLowerCase() === rolled.seat.account.toLowerCase());
    console.log(`   after bringHome: listed=${still}, seat still holds ${formatEther(await bal(M.token, rolled.seat.account))} ${M.symbol}`);
    console.log(`   RESULT A2: ${!still && (await bal(M.token, rolled.seat.account)) > 0n ? "GAP CONFIRMED (tokens remain, holding no longer listed)" : "not reproduced"}`);
  }

  // ── B. a sale cut off before bringHome, then the seat times out ──
  console.log("\nB · buy, sale lands but bringHome never runs, seat times out and is pushed to its rescue address");
  const b2 = await buyPrivately(A as never, setup, M, { amount: parseEther("1") }, say);
  const p2 = b2.position;
  const o = orderFor(M, "sell", b2.got, { deadline: (await pub.getBlock()).timestamp + 600n });
  await seatCall(A.cores[0] as never, p2.seat, { target: M.token, data: ("0x095ea7b3" + router.slice(2).padStart(64, "0") + "f".repeat(64)) as Hex });
  const exp = await simulateOrder(pub, router, o, p2.seat.account);
  await seatCall(A.cores[0] as never, p2.seat, { target: router, data: swapCall({ ...o, minOut: exp }).data });
  console.log(`   seat now idle with ${formatEther(await pub.getBalance({ address: p2.seat.account }))} HYPE, 0 tokens (device lost here)`);
  await rpc("evm_increaseTime", [Number(p2.seat.key.exitAfter) - Number((await pub.getBlock()).timestamp) + 86_400]);
  await rpc("evm_mine", []);
  await rescueAfterTimeout(A as never, p2); // the keeper pushes expired seats
  const rescue = seatRescue(A.cores[0] as never, p2.seat).address;
  const atRescue = await pub.getBalance({ address: rescue });
  const C2 = await newDevice();
  const found2 = await recoverPositions(C2 as never, router, { logChunk: 5_000_000n });
  const g = found2.find((x) => x.seat.account.toLowerCase() === p2.seat.account.toLowerCase());
  console.log(`   rescue address ${rescue} holds ${formatEther(atRescue)} HYPE; new device lists the seat: ${g ? JSON.stringify({ tokens: g.tokens.toString(), waiting: g.waiting, expired: g.expired, rescued: g.rescued.toString() }) : "NO"}`);
  console.log(`   RESULT B: ${!g && atRescue > 0n ? "GAP CONFIRMED (HYPE at the rescue address is invisible to recovery)" : "not reproduced"}`);
} catch (e) {
  console.error(e);
}
node.kill();
process.exit(0);
