/**
 * The trading review's findings, as checks that must pass (they reproduced the gaps before the fixes), on a fork of
 * Elysium mainnet through our keeper:
 *   H-1  a rolled-over holding is found again as that token, and bringHome doesn't hide it;
 *   H-2  HYPE pushed to a rescue address after a timeout is found, and sellFromRescue sweeps it home;
 *   M-1  a buy refuses when the price has moved past the slippage from the quote the trader confirmed;
 *   M-2  a token sweep whose sealed memo was never posted is rebuilt by a new device from the chain alone;
 *   L-3  the router refuses a tip with nowhere to go; L-5 out-of-range slippage and shares are refused;
 *   info the router refuses a native end paid or paid out as a token.
 * And the second review's:
 *   a junk token "sent" to a seat (a made-up Transfer) can't hide or break recovery;
 *   a new router doesn't strand the old one's seats: the keeper serves both, a seat keeps trading through its own;
 *   the keeper refuses a trade that doesn't tip it at least its gas;
 *   HYPE swept home through a receive address whose memo never went out is rebuilt by a new device (recoverNotes).
 *
 *   node scripts/build-trade.mjs && npm run test:trade:recovery
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, PRIVACY, collectAsset, privacyUnlockConfig, recoverNotes, seatCall, signSeatCall } from "../projects/eloscape/src/index.js";
import { montraTokens } from "../projects/montra/src/index.js";
import {
  ROUTER_ABI, bringHome, buyPrivately, deployRouter, findMarket, orderFor, quote, recoverPositions, rescueAfterTimeout, rollOver, routersOf, seatRescue, sellFromRescue, sellPrivately,
  simulateOrder, swapCall, type TradeSetup,
} from "../projects/trade/src/index.js";
import { createKeeper } from "../services/keeper/src/keeper.js";
import { defaultApps } from "../services/keeper/src/apps.js";

const PORT = 8613;
const RPC = `http://127.0.0.1:${PORT}`;
const ROOT = join(import.meta.dirname, "..");
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0, checks = 0;
const check = (ok: boolean, what: string) => (checks++, console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`), ok || failures++);
const rejects = async (p: Promise<unknown>, re: RegExp) => {
  try { await p; return false; } catch (e) { const m = String((e as Error).message ?? e); if (!re.test(m)) console.log("     (rejected with:", m.split("\n")[0], ")"); return re.test(m); }
};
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
const [alice, relayer, seater, deployer, bob] = [W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey())];
for (const w of [alice, relayer, seater, deployer, bob]) await rpc("hardhat_setBalance", [w.account.address, toHex(parseEther("1000"))]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const bal = (t: Address, who: Address) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
const say = (s: string) => console.log("   ·", s);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

try {
  const router = await deployRouter(deployer as never, pub);
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, [router]), hourlySpendWei: parseEther("50") });
  let active = keeper;
  let dropMemos = false;
  const submit = (call: { kind: string; to: Address; data: Hex }) => {
    if (dropMemos && call.kind === "memo") return Promise.reject(new Error("the device was lost before the memo went out"));
    return active.submit(call, "alice");
  };
  const setup: TradeSetup = { router, keeper: { address: seater.account.address, tip: parseEther("0.0005") } };
  const listed = (await montraTokens({ sort: "volume", limit: 1 }))[0] as { address?: Address; token?: Address };
  const M = await findMarket(pub, (listed.address ?? listed.token)!);
  console.log(`Fork at block ${await pub.getBlockNumber()}; router ${router}; trading ${M.symbol} (${M.paySymbol} pair)`);

  const unlock = (records: { load: () => never; save: (x: unknown[]) => void }) =>
    GloamPrivate.unlock(alice as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records } as never);
  let saved: unknown[] = [];
  const A = await unlock({ load: () => saved as never, save: (x) => (saved = x) });
  const newDevice = () => unlock({ load: () => [] as never, save: () => {} });
  await A.shieldHype(alice as never, parseEther("8"));

  // ── L-3, L-5, info: the router and the client refuse bad orders ──
  console.log("\nRouter and input checks");
  const amt = parseEther("0.1");
  const plain = orderFor(M, "buy", amt, { deadline: 2n ** 40n });
  const call = (o: typeof plain, value: bigint) => pub.simulateContract({ address: router, abi: ROUTER_ABI, functionName: "swap", args: [o], value, account: bob.account.address } as never);
  check(await rejects(call({ ...plain, tip: 1000n, tipTo: zeroAddress }, amt + 1000n), /NoTipTo/), "the router refuses a tip with nowhere to go (it would be burned)");
  check(await rejects(Promise.resolve().then(() => orderFor(M, "buy", amt, { tip: 1000n })), /tip needs/), "orderFor refuses a tip with no recipient");
  check(await rejects(call({ ...plain, nativeIn: false }, 0n), /NotWrapped/), "the router refuses a native first pool paid as a token");
  check(await rejects(buyPrivately(A as never, setup, M, { amount: parseEther("0.5"), slippageBps: 12_000 }), /Slippage/), "slippage over 50% is refused before anything is sent");

  // ── M-1: the quote the trader confirmed bounds the trade ──
  console.log("\nM-1 · the confirmed quote bounds the price");
  const q = await quote(pub, router, M, "buy", parseEther("1"));
  check(await rejects(buyPrivately(A as never, setup, M, { amount: parseEther("1"), quoted: { amountIn: parseEther("1"), out: (q * 110n) / 100n } }, say), /price moved/),
    "a buy whose price is already 10% worse than the confirmed quote is refused before any money moves");

  // ── H-1: roll-over, then a new device ──
  console.log("\nH-1 · buy, roll over, then a new device recovers");
  const b = await buyPrivately(A as never, setup, M, { amount: parseEther("1"), quoted: { amountIn: parseEther("1"), out: q } }, say);
  check(b.got > 0n, `bought ${formatEther(b.got)} ${M.symbol} within the confirmed quote's slippage`);
  const rolled = await rollOver(A as never, setup, b.position, {}, say);
  const held = await bal(M.token, rolled.seat.account);
  const B = await newDevice();
  const found = await recoverPositions(B as never, router, { logChunk: 5_000_000n });
  const f = found.find((x) => same(x.seat.account, rolled.seat.account));
  check(!!f && same(f.market.token, M.token) && f.tokens === held && f.known, `the new device sees the rolled seat as ${held > 0n ? formatEther(held) : 0} ${M.symbol} (it was a blank "waiting" seat before)`);
  check(!found.some((x) => same(x.seat.account, b.position.seat.account)), "the emptied old seat isn't listed");
  await bringHome(B as never, f!, say);
  const again = await recoverPositions(B as never, router, { logChunk: 5_000_000n });
  check(again.some((x) => same(x.seat.account, rolled.seat.account) && x.tokens === held), "after bringHome the holding is still listed with its tokens (it used to vanish)");
  const sold = await sellPrivately(B as never, setup, again.find((x) => same(x.seat.account, rolled.seat.account))!, {}, say);
  check(sold.got > 0n, `and it sells from the new device (${formatEther(sold.got)} ${M.paySymbol})`);
  check(await rejects(sellPrivately(B as never, setup, f!, { shareBps: 20_000 }), /between/), "a share over 100% is refused");

  // ── H-2: a sale lands, bringHome never runs, the seat times out ──
  console.log("\nH-2 · sale lands, device lost, seat times out and is pushed to its rescue address");
  const b2 = await buyPrivately(A as never, setup, M, { amount: parseEther("1") }, say);
  const p2 = b2.position;
  // sent by hand (not sellPrivately): it still tips the keeper, which sends no trade that doesn't
  const o = orderFor(M, "sell", b2.got, { deadline: (await pub.getBlock()).timestamp + 600n, tip: parseEther("0.002"), tipTo: seater.account.address });
  await seatCall(A.cores[0] as never, p2.seat, { target: M.token, data: ("0x095ea7b3" + router.slice(2).padStart(64, "0") + "f".repeat(64)) as Hex });
  const exp = await simulateOrder(pub, router, o, p2.seat.account);
  await seatCall(A.cores[0] as never, p2.seat, { target: router, data: swapCall({ ...o, minOut: exp }).data });
  await rpc("evm_increaseTime", [Number(p2.seat.key.exitAfter) - Number((await pub.getBlock()).timestamp) + 86_400]);
  await rpc("evm_mine", []);
  await rescueAfterTimeout(A as never, p2);
  const rescue = seatRescue(A.cores[0] as never, p2.seat).address;
  const atRescue = await pub.getBalance({ address: rescue });
  const C = await newDevice();
  const found2 = await recoverPositions(C as never, router, { logChunk: 5_000_000n });
  const g = found2.find((x) => same(x.seat.account, p2.seat.account));
  check(!!g && g.expired && g.rescuedHype === atRescue, `the new device lists the timed-out seat with ${formatEther(atRescue)} HYPE at its rescue address (it was invisible before)`);
  const coreC = C.cores[0] as GloamCore;
  const before = (await coreC.sync(), coreC.ownNotes().filter((n) => n.asset === zeroAddress).reduce((a, n) => a + n.amount, 0n));
  // the device is lost again right after the sweep lands, before its sealed memo goes out
  dropMemos = true;
  const r = await sellFromRescue(C as never, setup, g!, {}, say);
  // (C's next sync would post the memo again: it stays unsent until the new device has looked)
  const after = (await coreC.sync(), coreC.ownNotes().filter((n) => n.asset === zeroAddress).reduce((a, n) => a + n.amount, 0n));
  check(r.sold === 0n && after > before, `sellFromRescue sweeps it home with nothing to sell (+${formatEther(after - before)} HYPE private, less its gas)`);
  {
    const E = await newDevice();
    const coreE = E.cores[0] as GloamCore;
    const hypeE = async () => (await coreE.sync(), coreE.ownNotes().filter((n) => n.asset === zeroAddress).reduce((a, n) => a + n.amount, 0n));
    const was = await hypeE();
    const n = await recoverNotes(E as never, { logChunk: 50_000n });
    const now = await hypeE();
    check(n >= 1 && now - was === after - before, `that HYPE's memo never went out, and a new device rebuilds it from the chain alone (+${formatEther(now - was)} HYPE)`);
  }
  dropMemos = false;
  check((await recoverPositions(C as never, router, { logChunk: 5_000_000n })).every((x) => !same(x.seat.account, p2.seat.account)), "then the seat is no longer listed");

  // ── M-2: a token sweep whose memo never went out ──
  console.log("\nM-2 · a USDC sweep lands, the device is lost before its sealed memo");
  const n = 4_123_456_789;
  const box = await A.receiveAddress(n);
  await rpc("hardhat_impersonateAccount", [PRIVACY.gloamVault]);
  await rpc("hardhat_setBalance", [PRIVACY.gloamVault, toHex(parseEther("10"))]);
  const vaultW = createWalletClient({ chain, account: PRIVACY.gloamVault as Address, transport: T });
  const pay = (await bal(USDC, PRIVACY.gloamVault as Address)) / 4n;
  await pub.waitForTransactionReceipt({ hash: await vaultW.writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [box, pay] } as never) });
  await rpc("hardhat_stopImpersonatingAccount", [PRIVACY.gloamVault]);
  dropMemos = true;
  const moved = await collectAsset(A as never, n, USDC, say);
  dropMemos = false;
  check(moved === pay && (await bal(USDC, box)) === 0n, `${formatUnits(pay, 6)} USDC went into the vault, and its memo never did`);
  const D = await newDevice();
  const coreD = D.cores[0] as GloamCore;
  const usdcOf = async () => (await coreD.sync(), coreD.ownNotes(USDC).reduce((a, x) => a + x.amount, 0n));
  check((await usdcOf()) === 0n, "a new device can't see it from the memos");
  const got = await recoverNotes(D as never, { logChunk: 50_000n });
  check(got === 1 && (await usdcOf()) === pay, "recoverNotes rebuilds the note from the seed and the chain: the USDC is private again");
  check((await recoverNotes(D as never, { logChunk: 50_000n })) === 0, "running it again finds nothing new");

  // ── a junk token "sent" to a seat ──
  console.log("\nA made-up Transfer to a seat can't hide or break recovery");
  const b3 = await buyPrivately(A as never, setup, M, { amount: parseEther("1") }, say);
  const seat3 = b3.position.seat.account;
  // a contract whose constructor only logs Transfer(0 → seat, 1) and leaves no code: balanceOf on it returns nothing
  const TRANSFER = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const junk = `0x6001600052` + `73${seat3.slice(2)}` + `6000` + `7f${TRANSFER}` + `60206000a300`;
  await pub.waitForTransactionReceipt({ hash: await bob.sendTransaction({ data: junk as Hex }) });
  const seen = await recoverPositions(await newDevice() as never, router, { logChunk: 5_000_000n });
  const f3 = seen.find((x) => same(x.seat.account, seat3));
  check(!!f3 && same(f3.market.token, M.token) && f3.tokens === b3.got && seen.every((x) => !x.unreadable), "recovery still finds the holding, and the junk token isn't read at all (it didn't come from our router)");

  // ── the keeper is paid for every trade ──
  console.log("\nThe keeper sends no trade that doesn't pay its gas");
  const o3 = orderFor(M, "sell", b3.got / 10n, { deadline: (await pub.getBlock()).timestamp + 600n });
  const untipped = await signSeatCall(A.cores[0] as never, b3.position.seat, { target: router, data: swapCall(o3).data });
  check(await rejects(keeper.relay({ to: b3.position.seat.bids, data: untipped.tx }, { dryRun: true }), /tips this keeper/), "a trade with no tip is refused");
  await seatCall(A.cores[0] as never, b3.position.seat, { target: M.token, data: ("0x095ea7b3" + router.slice(2).padStart(64, "0") + "f".repeat(64)) as Hex });
  const o4 = orderFor(M, "sell", b3.got / 10n, { deadline: (await pub.getBlock()).timestamp + 600n, tip: 1n, tipTo: seater.account.address });
  const stingy = await signSeatCall(A.cores[0] as never, b3.position.seat, { target: router, data: swapCall(o4).data });
  check(await rejects(keeper.relay({ to: b3.position.seat.bids, data: stingy.tx }, { dryRun: true }), /doesn't cover/), "a trade whose tip doesn't cover its gas is refused");

  // ── a new router ──
  console.log("\nA new router: the old one's seats keep trading");
  const router2 = await deployRouter(deployer as never, pub);
  active = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, [router2, router]), hourlySpendWei: parseEther("50") });
  const setup2: TradeSetup = { router: router2, routers: [router2, router], keeper: setup.keeper };
  const D2 = await newDevice();
  const seen2 = await recoverPositions(D2 as never, routersOf(setup2), { logChunk: 5_000_000n });
  const f4 = seen2.find((x) => same(x.seat.account, seat3));
  check(!!f4 && f4.tokens === b3.got, "the new device finds the old router's holding");
  const s4 = await sellPrivately(D2 as never, setup2, f4!, {}, say);
  check(s4.got > 0n, `and sells it through the keeper that now serves both routers (${formatEther(s4.got)} ${M.paySymbol}), through the router it was opened for`);
  const b5 = await buyPrivately(D2 as never, setup2, M, { amount: parseEther("0.5") }, say);
  check(same(b5.position.seat.key.auction, router2) && b5.got > 0n, "a new holding opens on the new router");
} catch (e) {
  failures++;
  console.error("\nError:", e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
