/**
 * The launch client (projects/launch) end to end on a fork of Elysium mainnet, with Gloam's real post-quantum vault
 * and Cloak's relay: Alice launches privately on Montra (HYPE) and Ascend (WHYPE, then USDC) from her private balance,
 * traders trade, she claims the creator fees back into her private balance; Kalos is listed through the 48-hour queue
 * and she launches there too. Then she loses her device: a fresh unlock finds every launch from the seed alone
 * (ignoring one faked under her controller), claims, repoints, and brings a launch address's HYPE home.
 * Also: a retry of a launch that landed pays nothing again; a pad someone else got listed as "Kalos" is never used;
 * a HYPE fee sweep whose memo never went out is rebuilt by the new device from the chain (recoverNotes).
 *
 *   node scripts/build-launch.mjs && npm run test:launch:client
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, privacyUnlockConfig, recoverNotes } from "../projects/eloscape/src/index.js";
import { ABI as MONTRA, launchRows, montraAddresses, tokenInfo } from "../projects/montra/src/index.js";
import { ascendMarket, deployRouter, orderFor, swapCall, type Market } from "../projects/trade/src/index.js";
import {
  BOX_ABI, LAUNCHER_ABI, PAD_ARGS, ROUTE_BASE, ascendLaunch, boxController, claimFees, deployLauncher, destinationIndex, devAccount, devBalance, feeView, kalosLaunch,
  launchPrivate, launcherPads, montraLaunch, nextLaunchIndex, reclaimLaunchAddress, recoverLaunches, repointBox, routeIndex, KALOS, type PrivateLaunch,
} from "../projects/launch/src/index.js";
import build from "../projects/launch/src/contracts.json";
import { cloakRelay } from "./cloak-relay/relay.js";

const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const PORT = 8612;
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
const [alice, bob, deployer, relayer, stranger] = [W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey())];
for (const w of [alice, bob, deployer, relayer, stranger]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("1000"))]);
const cloak = cloakRelay(pub, relayer as never);
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const step = (s: string) => log("   ", s);
const tok = (t: Address, a: Address) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;

try {
  log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);

  // ── deployment ──
  const L = await deployLauncher(deployer as never, pub, deployer.account.address, [
    { name: "MontraPad", args: PAD_ARGS.MontraPad },
    { name: "AscendPad", args: PAD_ARGS.AscendPad },
  ]);
  const launcher = L.address;
  const pads = await launcherPads(pub, launcher);
  check(pads.map((p) => p.name).join(",") === "Montra,Ascend" && pads[0].pad.toLowerCase() === L.pads.Montra!.toLowerCase() && pads[1].pad.toLowerCase() === L.pads.Ascend!.toLowerCase(), `deployLauncher lists Montra and Ascend (${launcher}) and records their pads`);
  check((await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "opened" })) === true, "and opens the launcher only after both are listed");

  let dropMemos = false;
  const submit = (call: { kind: string; to: Address; data: Hex }) => {
    if (dropMemos && call.kind === "memo") return Promise.reject(new Error("the device was lost before the memo went out"));
    return cloak.submit(call as never);
  };
  let saved: unknown[] = [];
  const unlock = (records: { load: () => never; save: (x: unknown[]) => void }) =>
    GloamPrivate.unlock(alice, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records } as never);
  const A = await unlock({ load: () => saved as never, save: (x) => (saved = x) });
  const core = A.cores[0] as GloamCore;
  const privateOf = async (asset: Address, c: GloamCore = core) => (await c.sync(), c.ownNotes(asset).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 40 HYPE (the one public step)");
  await A.shieldHype(alice, parseEther("40"));
  check((await privateOf(HYPE)) === parseEther("40"), "Alice holds 40 HYPE privately");

  // traders
  const router = await deployRouter(deployer as never, pub);
  async function trade(m: Market, buyIn: bigint, payToken?: Address) {
    if (payToken) await wait(await bob.writeContract({ address: payToken, abi: ERC20, functionName: "approve", args: [router, buyIn] }));
    let c = swapCall(orderFor(m, "buy", buyIn, { deadline: 2n ** 40n }));
    await wait(await bob.sendTransaction({ to: router, data: c.data, value: c.value, gas: 3_000_000n }));
    const got = await tok(m.token, bob.account.address);
    await wait(await bob.writeContract({ address: m.token, abi: ERC20, functionName: "approve", args: [router, got] }));
    c = swapCall(orderFor(m, "sell", got, { deadline: 2n ** 40n }));
    await wait(await bob.sendTransaction({ to: router, data: c.data, value: c.value, gas: 3_000_000n }));
  }
  async function tradeMontra(token: Address, buyIn: bigint) {
    const { router: r } = await montraAddresses(pub);
    const info = await tokenInfo(pub, token);
    await wait(await bob.writeContract({ address: r, abi: MONTRA.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: info.buyZeroForOne, amountIn: buyIn, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: buyIn }));
    const got = await tok(token, bob.account.address);
    await wait(await bob.writeContract({ address: token, abi: ERC20, functionName: "approve", args: [r, got] }));
    await wait(await bob.writeContract({ address: r, abi: MONTRA.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: !info.buyZeroForOne, amountIn: got, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }] }));
  }
  async function claimInto(l: PrivateLaunch, what: string, a = A, c = core) {
    const before = await privateOf(l.feeAsset, c);
    const r = await claimFees(c, a as never, l, step);
    const after = await privateOf(l.feeAsset, c);
    const unit = l.feeAsset === zeroAddress ? (x: bigint) => `${formatEther(x)} HYPE` : (x: bigint) => `${formatUnits(x, 6)} USDC`;
    log(`   ${what}: claimed ${unit(r.claimed)}, gas refund ${unit(r.refund)}, into the private balance ${unit(after - before)}`);
    check(after > before && r.collected > 0n, `${what}: the creator fees came back into the private balance`);
  }

  // ── 1. Montra ──
  log("1. Alice launches privately on Montra (HYPE, 0.5 HYPE first buy)");
  const k0 = await nextLaunchIndex(pub, core, [L]);
  check(k0 === 0, "a new account starts at launch 0");
  const row = (await launchRows(pub)).find((r) => r.quote.toLowerCase() === HYPE)!;
  const m = await launchPrivate(core, A as never, L, await montraLaunch(pub, { name: "Alice Montra", symbol: "AMON", choice: row.choice, devBuy: parseEther("0.5"), split: { creator: 10_000, holders: 0 } }), k0, step);
  check(m.dev === devAccount(core, 0).address && (await devBalance(pub, m)) > 0n, "launched from launch address 0, which holds the first buy's tokens");
  check(routeIndex(core, 0) >= ROUTE_BASE && m.destination === (await A.receiveAddress(routeIndex(core, 0))), "the box pays a receive address at a hashed index (it doesn't count launches)");
  const mTx = await pub.getTransaction({ hash: m.launchTx });
  check(mTx.from.toLowerCase() !== alice.account.address.toLowerCase(), "Alice's wallet sent nothing in the launch");
  const priv0 = await privateOf(HYPE);
  const sent0 = await pub.getTransactionCount({ address: m.dev });
  const again = await launchPrivate(core, A as never, L, await montraLaunch(pub, { name: "Alice Montra", symbol: "AMON", choice: row.choice, devBuy: parseEther("0.5"), split: { creator: 10_000, holders: 0 } }), k0, step);
  check(again.box === m.box && again.token === m.token, "a retry with the same index returns the launch that landed");
  check((await privateOf(HYPE)) === priv0 && (await pub.getTransactionCount({ address: m.dev })) === sent0, "and pays nothing again: no cash out, no second launch");
  await tradeMontra(m.token, parseEther("30"));
  await claimInto(m, "Montra");

  // ── 2. Ascend, WHYPE then USDC ──
  log("2. Alice launches privately on Ascend (WHYPE with a first buy, then USDC)");
  const a1 = await launchPrivate(core, A as never, L, ascendLaunch({ name: "Alice Ascend", symbol: "AASC", metadataURI: "ipfs://alice-ascend", pairing: "HYPE", devBuy: parseEther("0.5") }), 1, step);
  check(a1.pad === "Ascend" && (await devBalance(pub, a1)) > 0n, "Ascend WHYPE: launched, first buy's tokens at launch address 1");
  await trade(await ascendMarket(pub, a1.token), parseEther("30"));
  // the device is lost right after this claim's HYPE is shielded, before its sealed memo goes out
  dropMemos = true;
  const lostClaim = await claimFees(core, A as never, a1, step);
  dropMemos = false;
  check(lostClaim.collected > 0n, `Ascend WHYPE: ${formatEther(lostClaim.collected)} HYPE of fees went into the vault, and its memo never did`);
  {
    const D = await unlock({ load: () => [] as never, save: () => {} });
    const coreD = D.cores[0] as GloamCore;
    const was = await privateOf(HYPE, coreD);
    const n = await recoverNotes(D as never, { logChunk: 50_000n });
    const now = await privateOf(HYPE, coreD);
    check(n >= 1 && now - was === lostClaim.collected, `a new device rebuilds that HYPE from the seed and the chain alone (+${formatEther(now - was)} HYPE)`);
    check((await recoverNotes(D as never, { logChunk: 50_000n })) === 0, "running it again finds nothing new");
  }

  await rpc(`${NS}_impersonateAccount`, [PRIVACY.gloamVault]);
  await rpc(`${NS}_setBalance`, [PRIVACY.gloamVault, toHex(parseEther("10"))]);
  const vaultW = createWalletClient({ chain, account: PRIVACY.gloamVault as Address, transport: T });
  const usdcFloat = await tok(USDC, PRIVACY.gloamVault as Address);
  await wait(await vaultW.writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [bob.account.address, usdcFloat / 2n] } as never));
  await rpc(`${NS}_stopImpersonatingAccount`, [PRIVACY.gloamVault]);
  const a2 = await launchPrivate(core, A as never, L, ascendLaunch({ name: "Alice USD", symbol: "AUSD", metadataURI: "ipfs://alice-usd", pairing: "USDC", devBuy: 0n, fee: 50_000 }), 2, step);
  check(a2.feeAsset === USDC, "Ascend USDC: launched with a 5% creator fee, fees in USDC");
  const feeRefused = (fee: number) => { try { ascendLaunch({ name: "X", symbol: "XX", metadataURI: "", pairing: "HYPE", devBuy: 0n, fee }); return false; } catch { return true; } };
  check(feeRefused(0) && feeRefused(5_000) && feeRefused(100_001) && !feeRefused(10_000) && !feeRefused(100_000), "Ascend's creator fee is refused below 1% or above 10%, before anything is sent");
  await trade(await ascendMarket(pub, a2.token), usdcFloat / 2n, USDC);
  await claimInto(a2, "Ascend USDC");

  // ── 3. Kalos, listed through the public queue ──
  log("3. Kalos is queued, waits 48 hours, is added, and Alice launches on it");
  // a pad someone else had queued first under the same name (a compromised admin, say): listed before ours
  const impostor = (await wait(await stranger.deployContract({ abi: build.KalosPad.abi as never, bytecode: build.KalosPad.bytecode as Hex, args: PAD_ARGS.KalosPad(launcher) } as never))).contractAddress!;
  await wait(await deployer.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "queuePad", args: [impostor] }));
  const kalosPad = (await wait(await deployer.deployContract({ abi: build.KalosPad.abi as never, bytecode: build.KalosPad.bytecode as Hex, args: PAD_ARGS.KalosPad(launcher) } as never))).contractAddress!;
  await wait(await deployer.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "queuePad", args: [kalosPad] }));
  await rpc("evm_increaseTime", [48 * 3600 + 1]);
  await rpc("evm_mine");
  await wait(await stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "addPad", args: [impostor] }));
  await wait(await stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "addPad", args: [kalosPad] }));
  check((await launcherPads(pub, launcher)).filter((p) => p.name === "Kalos").length === 2, "two pads named Kalos are listed: someone else's (2), then ours (3)");
  const kParams = { name: "Alice Kalos", symbol: "AKAL", metadataURI: "ipfs://alice-kalos", pairing: "HYPE" as const, openMarketCap: parseEther("55"), tier: 0, devBuy: parseEther("0.5") };
  let refused = false;
  try {
    await launchPrivate(core, A as never, L, await kalosLaunch(pub, kParams), 3, step);
  } catch (e) {
    refused = /isn't available/.test((e as Error).message);
  }
  check(refused, "until our list names our Kalos pad, no launch goes to a pad called Kalos");
  L.pads.Kalos = kalosPad;
  const k3 = await nextLaunchIndex(pub, core, [L]);
  check(k3 === 3, "the next launch index follows the three launches");
  const kl = await launchPrivate(core, A as never, L, await kalosLaunch(pub, kParams), k3, step);
  check(kl.pad === "Kalos" && kl.padId === 3 && (await devBalance(pub, kl)) > 0n, "Kalos: launched through our pad (3), not the impostor (2); first buy's tokens at launch address 3");
  const [c0, c1] = [zeroAddress, kl.token];
  const kKey = { currency0: c0, currency1: c1, fee: 8_388_608, tickSpacing: 200, hooks: KALOS.hook };
  await trade({ pad: "montra", token: kl.token, symbol: "AKAL", decimals: 18, pay: zeroAddress, paySymbol: "HYPE", payDecimals: 18, wrapper: zeroAddress, buy: [{ key: kKey, zeroForOne: true }], sell: [{ key: kKey, zeroForOne: false }] } as unknown as Market, parseEther("30"));

  // a stranger fakes a launch under Alice's controller 0
  const fakeSalt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const fakeBox = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "predictBox", args: [boxController(core, 0).address, stranger.account.address, fakeSalt] })) as Address;
  const fake = await montraLaunch(pub, { name: "Fake", symbol: "FAKE", choice: row.choice, devBuy: 0n, split: { creator: 10_000, holders: 0 } });
  await wait(await stranger.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "launch", args: [0n, fake.params(fakeBox), { controller: boxController(core, 0).address, destination: stranger.account.address }, fakeSalt, zeroAddress], value: fake.value, gas: 3_000_000n }));

  // ── 4. Lost device ──
  log("4. Alice loses her device: a fresh unlock, nothing saved");
  const B = await unlock({ load: () => [] as never, save: () => {} });
  const coreB = B.cores[0] as GloamCore;
  const found = await recoverLaunches(pub, coreB, [L]);
  const sig = (l: PrivateLaunch) => `${l.k}:${l.pad}:${l.token}:${l.box}:${l.feeAsset}:${l.destination}`.toLowerCase();
  const want = [m, a1, a2, kl].map(sig).sort().join("|");
  check(found.map(sig).sort().join("|") === want, `the seed alone finds all 4 launches with their pads, boxes, fee assets and destinations (${found.map((l) => `${l.pad}#${l.k}`).join(", ")})`);
  check(!found.some((l) => l.box === fakeBox), "the launch faked under her controller is skipped");
  check((await nextLaunchIndex(pub, coreB, [L])) === 4, "the new device's next launch index is 4");
  const kalosFound = found.find((l) => l.pad === "Kalos")!;
  check((await feeView(pub, kalosFound)).claimable > 0n, "the Kalos box has fees to claim");
  await claimInto(kalosFound, "Kalos, from the new device", B, coreB);

  const mFound = found.find((l) => l.k === 0)!;
  const re = await repointBox(coreB, B as never, mFound, 1);
  const moved = { ...mFound, destination: re.destination };
  check((await destinationIndex(coreB, B as never, moved)) === routeIndex(coreB, 0, 1), "a repoint goes to the launch's next hashed receive address, which recovery recognises");
  check(((await pub.readContract({ address: m.box, abi: BOX_ABI, functionName: "destination" })) as Address) === re.destination, "the box now pays the new address");
  await tradeMontra(m.token, parseEther("30"));
  await claimInto(moved, "Montra after the repoint", B, coreB);

  const before = await privateOf(HYPE, coreB);
  const back = await reclaimLaunchAddress(coreB, B as never, 2, 0n, step);
  check((await privateOf(HYPE, coreB)) > before && back > 0n, `launch address 2's leftover gas came home (${formatEther(back)} HYPE)`);
  log(`   Alice's private HYPE now ${formatEther(await privateOf(HYPE, coreB))}`);
} catch (e) {
  failures++;
  console.error("\nError:", e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
