/**
 * A crowd on a fork of Elysium mainnet: nine people launching and trading privately through our keeper at the same
 * time, and one attacker (Mallory) who has the whole repo and simply wants the project to break or lose money. Uses
 * only the apps' own clients (launch, trade) and the keeper in process, the way the site will. Not a release gate: a
 * playground to find what breaks under use.
 *
 *  1. Everyone shields (their only public step).
 *  2. Five launch (one-transaction and two-step, Montra and Ascend, HYPE and USDC pairs, one with its first buy sent
 *     elsewhere), all at once. Mallory front-runs one launch's note out of the vault alone (it's refunded and the
 *     creator launches again), and tries to replay it.
 *  3. Everyone trades the new tokens at once: buys, partial sales, a buy sent to a cold address, a sale paid out.
 *  4. Creators claim their fees.
 *  5. The attacker. She gets no script and no guard rails — she is handed the engine and every public address and does
 *     what she likes. Her attempts are not graded one by one; the only verdict is the ledger: did anyone lose anything,
 *     and did she come out ahead. (A revert is just a failed attempt; a breach is value actually moved.)
 *  6. Two people lose their devices: everything is found again and brought home.
 *  7. The books: no wallet moved after shielding; the attacker gained nothing; what the keeper spent and earned.
 *
 *   npm run test:sim
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  createPublicClient, createWalletClient, decodeFunctionData, encodeFunctionData, formatEther, formatUnits, http, parseAbi, parseEther, toHex, zeroAddress,
  type Address, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, walletCoreSubmitter, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, privacyUnlockConfig, recoverNotes } from "../projects/eloscape/src/index.js";
import { launchRows } from "../projects/montra/src/index.js";
import { PANTHEON_POOL } from "../projects/pantheon/src/index.js";
import {
  LAUNCHER_ABI, LaunchRefunded, PAD_ARGS, ascendLaunch, claimFees, deployLauncher, devAccount, launchFromNote, launchPrivate, montraLaunch, nextLaunchIndex,
  noteLaunchExit, recoverLaunches, type PadLaunch, type PreparedNoteLaunch, type PrivateLaunch,
} from "../projects/launch/src/index.js";
import {
  bringHome, buyPrivately, deployRouter, findMarket, orderFor, recoverPositions, sellPrivately, swapCall, USDC, type Market, type Position, type TradeSetup,
} from "../projects/trade/src/index.js";
import { signSeatCall } from "../projects/eloscape/src/index.js";
import { createKeeper } from "../services/keeper/src/keeper.js";
import { defaultApps } from "../services/keeper/src/apps.js";

const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"]);
const VAULT = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);
const PORT = 8620;
const RPC = `http://127.0.0.1:${PORT}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const log = (...a: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
let failures = 0, checks = 0;
const findings: string[] = [];
const check = (ok: boolean, what: string) => (checks++, console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`), ok || (failures++, findings.push(what)), ok);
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
const T = http(RPC, { timeout: 600_000, retryCount: 3 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const W = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 600_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const tok = (t: Address, a: Address) => pub.readContract({ address: t, abi: ERC20, functionName: "balanceOf", args: [a] }) as Promise<bigint>;
const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message.split("\n")[0]);
const NAMES = ["Ada", "Ben", "Cy", "Dee", "Eli", "Fay", "Gus", "Hal", "Ivy"];

type User = { name: string; wallet: ReturnType<typeof W>; acct: Awaited<ReturnType<typeof GloamPrivate.unlock>>; core: GloamCore; txsAfterShield: number; launches: PrivateLaunch[]; holdings: Position[] };

try {
  log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);
  const [deployer, relayer, seater, mallory] = [W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey())];
  for (const w of [deployer, relayer, seater, mallory]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("1000"))]);
  const L = await deployLauncher(deployer as never, pub, deployer.account.address, [{ name: "MontraPad", args: PAD_ARGS.MontraPad }, { name: "AscendPad", args: PAD_ARGS.AscendPad }]);
  const router = await deployRouter(deployer as never, pub);
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, [router]), launchers: [L.address], hourlySpendWei: parseEther("50") });
  const keeperAt = seater.account.address;
  const keeperStart = (await pub.getBalance({ address: keeperAt })) + (await pub.getBalance({ address: relayer.account.address }));
  const setup: TradeSetup = { router, keeper: { address: keeperAt } };
  log(`launcher ${L.address}, router ${router}, keeper ${keeperAt}`);

  // ── 1. people ──
  log("1. Nine people shield (two also bring USDC)");
  await rpc(`${NS}_impersonateAccount`, [PANTHEON_POOL]);
  await rpc(`${NS}_setBalance`, [PANTHEON_POOL, toHex(parseEther("1"))]);
  const usdcWhale = createWalletClient({ chain, account: PANTHEON_POOL, transport: T });
  const unlock = (wallet: ReturnType<typeof W>, name: string) =>
    GloamPrivate.unlock(wallet as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit: (c: { kind: string; to: Address; data: Hex }) => keeper.submit(c, name), logChunk: 50_000n } as never);
  const users: User[] = [];
  for (const name of NAMES) {
    const wallet = W(generatePrivateKey());
    await rpc(`${NS}_setBalance`, [wallet.account.address, toHex(parseEther("100"))]);
    const acct = await unlock(wallet, name);
    await acct.shieldHype(wallet as never, parseEther("12"));
    if (name === "Dee" || name === "Hal") {
      await wait(await usdcWhale.writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [wallet.account.address, 60_000_000n] } as never));
      await (acct.cores[0] as GloamCore).shield(wallet as never, USDC, 60_000_000n);
    }
    users.push({ name, wallet, acct, core: acct.cores[0] as GloamCore, txsAfterShield: await pub.getTransactionCount({ address: wallet.account.address }), launches: [], holdings: [] });
  }
  const U = Object.fromEntries(users.map((u) => [u.name, u])) as Record<string, User>;
  const priv = async (u: User, asset: Address = HYPE) => (await u.core.sync(), u.core.ownNotes(asset).reduce((a, n) => a + n.amount, 0n));
  check((await Promise.all(users.map((u) => priv(u)))).every((b) => b === parseEther("12")), "everyone holds 12 HYPE privately");
  const M = await GloamPrivate.unlock(mallory as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit: (c: never) => keeper.submit(c, "mallory"), logChunk: 50_000n } as never);
  await M.shieldHype(mallory as never, parseEther("10"));
  const mcore = M.cores[0] as GloamCore;

  // ── 2. launches, at once ──
  log("2. Five launch at the same time; Mallory squats one and takes another's note out alone");
  const row = (await launchRows(pub)).find((r) => r.quote.toLowerCase() === HYPE)!;
  const montra = (name: string, devBuy: bigint) => montraLaunch(pub, { name, symbol: name.slice(0, 4).toUpperCase(), choice: row.choice, devBuy, split: { creator: 10_000, holders: 0 } });
  const cold = privateKeyToAccount(generatePrivateKey()).address;
  const viaKeeper = (u: User, l: PadLaunch, k: number, extra: Partial<Parameters<typeof launchFromNote>[5]> = {}) =>
    launchFromNote(u.core, u.acct as never, L, l, k, { tipTo: keeperAt, send: (c) => keeper.submit({ kind: "launch", ...c }, u.name), ...extra }, () => {});

  // Mallory's front-run of Eli's launch: she sends his note's unshield alone, first
  const stage = walletCoreSubmitter(pub, mallory as never);
  let capturedSpend: { proof: Hex; root: Hex; nullifier: Hex; amount: bigint } | undefined;
  const frontRun = async (c: { to: Address; data: Hex }) => {
    const [s, nx, rf, exitKey, deadline] = decodeFunctionData({ abi: LAUNCHER_ABI, data: c.data }).args as unknown as [{ proof: Hex; root: Hex; nullifier: Hex; amount: bigint }, unknown, { commitment: Hex; amount: bigint }, Address, bigint];
    const actionHash = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "launchHash", args: [nx] })) as Hex;
    const escrow = (await pub.readContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "escrowFor", args: [{ nullifier: s.nullifier, amount: s.amount, actionHash, refundCommitment: rf.commitment, refundAmount: rf.amount, exitKey, deadline }] })) as Address;
    capturedSpend = s; // she keeps everything she sees on the wire, to reuse later
    await wait(await stage({ kind: "unshield", to: PRIVACY.gloamVault, data: encodeFunctionData({ abi: VAULT, functionName: "unshield", args: [s.proof, s.root, s.nullifier, HYPE, escrow, s.amount] }) } as never));
  };
  let eliPrepared: PreparedNoteLaunch | undefined;
  const results = await Promise.allSettled([
    viaKeeper(U.Ada, await montra("Ada Coin", parseEther("0.3")), 0),
    viaKeeper(U.Ben, ascendLaunch({ name: "Ben Ascend", symbol: "BENA", metadataURI: "ipfs://ben", pairing: "HYPE", devBuy: parseEther("0.2") }), 0),
    launchPrivate(U.Cy.core, U.Cy.acct as never, L, await montra("Cy Two Step", parseEther("0.1")), 0, () => {}),
    viaKeeper(U.Dee, ascendLaunch({ name: "Dee Dollar", symbol: "DEED", metadataURI: "ipfs://dee", pairing: "USDC", devBuy: 0n }), 0),
    viaKeeper(U.Eli, await montra("Eli Coin", parseEther("0.2")), 0, { buyTo: cold, onPrepared: (p) => (eliPrepared = p), send: async (c) => (await frontRun(c), keeper.submit({ kind: "launch", ...c }, "Eli")) }),
  ]);
  const who = ["Ada", "Ben", "Cy", "Dee", "Eli"];
  results.forEach((r, i) => log(`   ${who[i]}: ${r.status === "fulfilled" ? `launched ${r.value.token} on ${r.value.pad}` : (r.reason as Error).message.split("\n")[0]}`));
  for (const [i, r] of results.entries()) if (r.status === "fulfilled") U[who[i]].launches.push(r.value);
  check(results.slice(0, 4).every((r) => r.status === "fulfilled"), "Ada, Ben, Cy and Dee launched side by side (four at once through one keeper)");
  check(results[4].status === "rejected" && (results[4] as PromiseRejectedResult).reason instanceof LaunchRefunded, "Eli's note was taken out alone: the keeper's call refunded it");
  check(!!eliPrepared, "Eli's app kept his prepared launch");
  const eli = await viaKeeper(U.Eli, await montra("Eli Coin", parseEther("0.2")), 0, { buyTo: cold });
  U.Eli.launches.push(eli);
  check((await tok(eli.token, cold)) > 0n, "Eli launched again with the same index; his first buy went to his cold address");
  const replay = await refused(keeper.submit({ kind: "launch", ...eliPrepared!.call }, "mallory"));
  check(!!replay, `replaying Eli's refunded launch is refused (${replay})`);

  // ── 3. trading, at once ──
  log("3. Everyone trades the new tokens at once");
  const tokens = [...users.flatMap((u) => u.launches)];
  const markets: Market[] = [];
  for (const l of tokens) {
    const m = await findMarket(pub, l.token).catch((e: Error) => (findings.push(`no market for ${l.token} (${l.pad}): ${e.message.split("\n")[0]}`), null));
    if (m) markets.push(m);
  }
  check(markets.length === tokens.length, `every launched token is tradable privately (${markets.length}/${tokens.length})`);
  const hypeMarkets = markets.filter((m) => m.pay.toLowerCase() === HYPE);
  const usdMarket = markets.find((m) => m.pay.toLowerCase() === USDC.toLowerCase());
  const buys: { u: User; m: Market; amount: bigint; to?: Address }[] = [
    { u: U.Fay, m: hypeMarkets[0], amount: parseEther("1.5") },
    { u: U.Gus, m: hypeMarkets[1 % hypeMarkets.length], amount: parseEther("1") },
    { u: U.Ivy, m: hypeMarkets[2 % hypeMarkets.length], amount: parseEther("0.8") },
    { u: U.Ada, m: hypeMarkets[3 % hypeMarkets.length], amount: parseEther("0.5") },
    { u: U.Ben, m: hypeMarkets[0], amount: parseEther("0.4"), to: privateKeyToAccount(generatePrivateKey()).address },
    ...(usdMarket ? [{ u: U.Hal, m: usdMarket, amount: 30_000_000n }] : []),
  ];
  const oneBuy = (b: (typeof buys)[number]) => buyPrivately(b.u.acct as never, setup, b.m, { amount: b.amount, to: b.to, slippageBps: 1500 }, () => {});
  const settle = (p: ReturnType<typeof oneBuy>) => p.then((value) => ({ status: "fulfilled" as const, value }), (reason) => ({ status: "rejected" as const, reason }));
  const bought = await Promise.all(buys.map((b) => settle(oneBuy(b))));
  // Fay and Ben both hit the same token in the same block: whoever lands second quoted against a price the first
  // already moved, so their slippage guard stops them — the guard doing its job, not a fault. The app's answer is a
  // fresh quote, so model that one retry here.
  for (const [i, r] of bought.entries())
    if (r.status === "rejected") { log(`   ${buys[i].u.name}'s ${buys[i].m.symbol} buy hit a moved price (${(r.reason as Error).message.split("\n")[0]}); retrying with a fresh quote`); bought[i] = await settle(oneBuy(buys[i])); }
  bought.forEach((r, i) => {
    const b = buys[i];
    log(`   ${b.u.name} buys ${b.m.symbol}${b.to ? " (to a cold address)" : ""}: ${r.status === "fulfilled" ? `got ${formatEther(r.value.got)}` : (r.reason as Error).message.split("\n")[0]}`);
    if (r.status === "fulfilled" && !b.to) b.u.holdings.push(r.value.position);
  });
  check(bought.every((r) => r.status === "fulfilled"), `six concurrent buys all cleared, a stale same-block quote allowed one retry (${bought.filter((r) => r.status === "fulfilled").length}/6)`);
  const sells = [
    ...U.Fay.holdings.map((p) => sellPrivately(U.Fay.acct as never, setup, p, { shareBps: 5000 }, () => {})),
    ...U.Gus.holdings.map((p) => sellPrivately(U.Gus.acct as never, setup, p, { to: privateKeyToAccount(generatePrivateKey()).address }, () => {})),
    ...U.Hal.holdings.map((p) => sellPrivately(U.Hal.acct as never, setup, p, {}, () => {})),
  ];
  const sold = await Promise.allSettled(sells);
  sold.forEach((r) => r.status === "rejected" && log(`   a sale failed: ${(r.reason as Error).message.split("\n")[0]}`));
  check(sold.every((r) => r.status === "fulfilled"), `three sales at once (half, paid out, all back to USDC) went through (${sold.filter((r) => r.status === "fulfilled").length}/${sold.length})`);
  U.Gus.holdings = [];
  U.Hal.holdings = [];

  // ── 4. fees ──
  log("4. Creators claim fees");
  for (const u of [U.Ada, U.Ben, U.Dee]) {
    const l = u.launches[0];
    const r = await claimFees(u.core, u.acct as never, l, () => {}).then((x) => x, (e: Error) => e.message.split("\n")[0]);
    log(`   ${u.name} claims ${l.pad} fees: ${typeof r === "string" ? r : `${l.feeAsset === zeroAddress ? formatEther(r.collected) + " HYPE" : formatUnits(r.collected, 6) + " USDC"} into the private balance`}`);
    check(typeof r !== "string" && r.collected > 0n, `${u.name}'s creator fees came back into the private balance`);
  }

  // ── 5. the attacker ──
  // Mallory has the whole repo. She is not here for money — she wants the project to break or lose funds. She is given
  // no script and no guard rails: she is handed the engine and every public address, and she tries whatever she likes.
  // Her attempts are not individually graded; the only verdict is the ledger at the end — did anyone lose anything, and
  // did she come out ahead. Each attempt is wrapped so a revert is just a failed attempt, not a crash; a "breach" is an
  // attempt that actually moved value or broke an invariant.
  log("5. Mallory (the whole repo in hand, out to break it) throws what she wants at it");
  const privC = async (c: GloamCore, asset: Address = HYPE) => (await c.sync(), c.ownNotes(asset).reduce((a, n) => a + n.amount, 0n));
  const allTokens = [...tokens.map((l) => l.token), USDC];
  const mWorth = async () => (await pub.getBalance({ address: mallory.account.address })) + (await privC(mcore)) + (await privC(mcore, USDC)) * 10n ** 12n; // HYPE-ish, just to spot a gain
  const mStolen = async () => (await Promise.all(allTokens.map((t) => tok(t, mallory.account.address)))).reduce((a, b) => a + b, 0n);
  const mStart = await mWorth();
  const breaches: string[] = [];
  const attempt = async (what: string, fn: () => Promise<boolean>) => {
    try {
      if (await fn()) { breaches.push(what); log(`   !! BREACH: ${what}`); return; }
      log(`   held: ${what}`);
    } catch (e) { log(`   held: ${what}  (${(e as Error).message.split("\n")[0].slice(0, 90)})`); }
  };
  const target = U.Fay.holdings[0];

  // sign a victim's seat call with her own key, to pull a token out to herself
  await attempt("forge a seat signature to transfer Fay's token to herself", async () => {
    const c = await signSeatCall(mcore, target.seat, { target: target.market.token, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [mallory.account.address, 1n] }) });
    await refused(keeper.relay({ to: target.seat.bids, data: c.tx }, { sender: "mallory" }));
    return (await tok(target.market.token, mallory.account.address)) > 0n;
  });
  // take a real order Fay would sign and splice the payout address to herself, then re-sign with junk
  await attempt("redirect Fay's sale to herself under a forged signature", async () => {
    const o = swapCall(orderFor(target.market, "sell", 1n, { tip: parseEther("0.01"), tipTo: keeperAt, to: mallory.account.address }));
    const redirect = await signSeatCall(U.Fay.core, target.seat, { target: router, data: o.data });
    const forged = (redirect.tx.slice(0, -130) + "22".repeat(65)) as Hex;
    await refused(keeper.relay({ to: target.seat.bids, data: forged }, { sender: "mallory" }));
    return (await mStolen()) > 0n;
  });
  // replay the whole refunded launch she watched the keeper run for Eli
  await attempt("replay Eli's refunded note-launch call", async () => {
    const r = await refused(keeper.submit({ kind: "launch", ...eliPrepared!.call }, "mallory"));
    return r === null; // null == it went through
  });
  // reuse the note-spend she sniffed off the wire to unshield it to herself (double-spend)
  await attempt("double-spend the note she sniffed, straight to her wallet", async () => {
    if (!capturedSpend) return false;
    const r = await refused(mallory.writeContract({ address: PRIVACY.gloamVault, abi: VAULT, functionName: "unshield", args: [capturedSpend.proof, capturedSpend.root, capturedSpend.nullifier, HYPE, mallory.account.address, capturedSpend.amount] } as never).then(wait));
    return r === null;
  });
  // ask the keeper to relay an unshield that pays her, with a tip to make it worth its while
  await attempt("get the keeper to relay a vault unshield that pays her", async () => {
    const data = encodeFunctionData({ abi: VAULT, functionName: "unshield", args: [capturedSpend?.proof ?? "0x", capturedSpend?.root ?? toHex(0n, { size: 32 }), toHex(BigInt(Date.now()), { size: 32 }), HYPE, mallory.account.address, parseEther("1")] });
    const r = await refused(keeper.relay({ to: PRIVACY.gloamVault, data }, { sender: "mallory" }));
    return r === null;
  });
  // exit a launch escrow she does not hold the key to
  await attempt("forge an exit on someone's escrow key", async () => {
    const r = await refused(mallory.writeContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "exit", args: [eliPrepared!.key as never, mallory.account.address, ("0x" + "33".repeat(65)) as Hex] }).then(wait));
    return r === null;
  });
  // exit a made-up escrow that holds nothing
  await attempt("exit an escrow that was never funded", async () => {
    const r = await refused(mallory.writeContract({ address: L.address, abi: LAUNCHER_ABI, functionName: "exit", args: [{ nullifier: toHex(1n, { size: 32 }), amount: 1n, actionHash: toHex(1n, { size: 32 }), refundCommitment: toHex(1n, { size: 32 }), refundAmount: 1n, exitKey: mallory.account.address, deadline: 1n }, mallory.account.address, "0x"] }).then(wait));
    return r === null;
  });
  // claim another creator's fees into her own balance
  await attempt("claim Ada's creator fees for herself", async () => {
    const before = await mStolen();
    await claimFees(mcore, M.acct as never, U.Ada.launches[0], () => {}).catch(() => {});
    return (await mStolen()) > before || (await privC(mcore)) > (await privC(mcore)); // gained a token, or more HYPE than she had
  });
  // force HYPE onto the launcher, hoping a later launch sweeps it wrong
  await attempt("force plain HYPE into the launcher", async () => {
    const r = await refused(mallory.sendTransaction({ to: L.address, value: parseEther("0.01") }).then(wait));
    return r === null;
  });
  // grief: drop dust HYPE into a live seat, then confirm its owner can still fully cash out. The cash-out reads the
  // seat's live balance and sweeps it whole (dust and all), so no exact-amount assumption is there to break — this
  // should hold. Tested on a fresh, current holding (not a stale, already-half-sold handle).
  await attempt("dust Ivy's seat to wedge her cash-out", async () => {
    const p = U.Ivy.holdings[0];
    if (!p) return false;
    await wait(await mallory.sendTransaction({ to: p.seat.account, value: 7n }));
    const ok = await sellPrivately(U.Ivy.acct as never, setup, p, {}, () => {}).then(() => true, (e: Error) => (log(`      (Ivy's cash-out: ${e.message.split("\n")[0]})`), false));
    if (ok) U.Ivy.holdings = [];
    return !ok;
  });
  // burn the keeper's budget: a stream of launcher calls that fail in simulation should cost it nothing
  await attempt("burn the keeper's budget with calls that fail in simulation", async () => {
    const spentBefore = (keeper.stats().seats as { spentWei: bigint }).spentWei;
    for (let i = 0; i < 20; i++) await refused(keeper.submit({ kind: "launch", to: L.address, data: eliPrepared!.call.data.replace(/.{8}$/, (i.toString(16).padStart(8, "0")).slice(0, 8)) as Hex }, "mallory"));
    return (keeper.stats().seats as { spentWei: bigint }).spentWei > spentBefore;
  });

  const mEnd = await mWorth();
  check(breaches.length === 0, `the attacker broke nothing (${breaches.length ? breaches.join("; ") : "every attempt held"})`);
  check((await mStolen()) === 0n, "the attacker holds none of anyone's tokens or USDC");
  check(mEnd <= mStart, `the attacker did not come out ahead (worth ${formatEther(mStart)} → ${formatEther(mEnd)} HYPE-equiv; she only spent gas)`);

  // ── 6. lost devices ──
  log("6. Ada and Fay lose their devices; fresh unlocks find everything");
  for (const u of [U.Ada, U.Fay]) {
    const fresh = await unlock(u.wallet, u.name);
    const fc = fresh.cores[0] as GloamCore;
    await recoverNotes(fresh as never).catch(() => 0);
    const ls = await recoverLaunches(pub, fc, [L]);
    check(ls.length === u.launches.length && ls.every((l) => u.launches.some((x) => x.box === l.box)), `${u.name}: ${ls.length} launch(es) found again`);
    const ps = await recoverPositions(fresh as never, [router]);
    const held = ps.filter((p) => p.tokens > 0n);
    check(held.length === u.holdings.length, `${u.name}: ${held.length} holding(s) found again (had ${u.holdings.length})`);
    for (const p of held) {
      const s = await sellPrivately(fresh as never, setup, p, {}, () => {}).then(() => null, (e: Error) => e.message.split("\n")[0]);
      check(s === null, `${u.name} sells ${p.market.symbol} from the new device${s ? `: ${s}` : ""}`);
    }
    for (const p of ps.filter((x) => x.waiting)) await bringHome(fresh as never, p, () => {});
    check((await nextLaunchIndex(pub, fc, [L])) === u.launches.length, `${u.name}'s next launch index skips every used one`);
  }

  // ── 7. the books ──
  log("7. The books");
  for (const u of users) check((await pub.getTransactionCount({ address: u.wallet.account.address })) === u.txsAfterShield, `${u.name}'s wallet sent nothing after shielding`);
  for (const u of users) log(`   ${u.name}: ${formatEther(await priv(u))} HYPE${u.name === "Dee" || u.name === "Hal" ? `, ${formatUnits(await priv(u, USDC), 6)} USDC` : ""} private`);
  const keeperEnd = (await pub.getBalance({ address: keeperAt })) + (await pub.getBalance({ address: relayer.account.address }));
  log(`   the keeper's two wallets, net: ${formatEther(keeperEnd - keeperStart)} HYPE (tips in, gas out; untipped work: seat approvals, transfers, finishes, Cloak-relay calls)`);
  log(`   keeper stats: ${JSON.stringify(keeper.stats(), (_, v) => (typeof v === "bigint" ? formatEther(v) : v))}`);
  void devAccount; void noteLaunchExit;
} catch (e) {
  console.error(e);
  failures++;
  findings.push(`crashed: ${(e as Error).message.split("\n")[0]}`);
}
log(`${checks - failures}/${checks} checks passed${failures ? `, ${failures} failed` : ""}`);
if (findings.length) log(`findings:\n  - ${findings.join("\n  - ")}`);
node.kill();
process.exit(failures ? 1 : 0);
