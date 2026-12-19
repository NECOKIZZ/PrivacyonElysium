/**
 * Phase 2 (docs/SPEC-PRIVATE-LAUNCHPADS.md): private trading on Montra and Ascend from a private balance, on a fork
 * of Elysium mainnet, with every private call sent by OUR keeper (services/keeper, in process: Cloak's relay code for
 * the vault, memos and receive addresses, our seat rules for seats). Nothing goes through Cloak's relay.
 *
 *   npm run build:trade && npm run test:trade
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  concat, createPublicClient, createWalletClient, decodeAbiParameters, decodeEventLog, encodeAbiParameters, encodeFunctionData, formatEther, formatUnits, http, keccak256,
  parseAbi, parseAbiItem, parseAbiParameters, parseEther, toHex, zeroAddress, type Address, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, privacyUnlockConfig, seatCall, signSeatCall, type ReceiveRoute } from "../projects/eloscape/src/index.js";
import { montraTokens } from "../projects/montra/src/index.js";
import { PANTHEON_POOL, collectUsdc } from "../projects/pantheon/src/index.js";
import {
  ASCEND, ROUTER_ABI, USDC, buyPrivately, poolIdOf, deployRouter, findMarket, orderFor, positionView, quote, quoteHops, recoverPositions, rescueAccount,
  rescueAfterTimeout, rollOver, sellFromRescue, sellPrivately, simulateOrder, swapCall, isHype, type Market, type TradeSetup,
} from "../projects/trade/src/index.js";
import { createKeeper } from "../services/keeper/src/keeper.js";
import { defaultApps } from "../services/keeper/src/apps.js";
import { fallbackIndex } from "../projects/eloscape/src/recover.js";

const PORT = 8600;
const RPC = `http://127.0.0.1:${PORT}`;
const K = { alice: generatePrivateKey(), relayer: generatePrivateKey(), seater: generatePrivateKey(), c: generatePrivateKey(), bob: generatePrivateKey() };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0, checks = 0;
const check = (ok: boolean, what: string) => (checks++, console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`), ok || failures++);
const note = (...a: unknown[]) => console.log("   ·", ...a);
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
const alice = W(K.alice), relayer = W(K.relayer), seater = W(K.seater), C = W(K.c), bob = W(K.bob);
for (const w of [alice, relayer, seater, C, bob]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("1000"))]);
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const WRAP = parseAbi(["function deposit() payable"]);
const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
const fails = async (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message.split("\n")[0]);

// ── Ascend launches on the fork, from a real launch's calldata (test/ascend-probe.fork.ts) ──
const LAUNCH_SEL = "0x01c2cec9";
const PARAMS = "(string name,string symbol,address quote,uint256 devBuyQuote,uint256 minDevOut,bytes32 salt,address creator,uint24 fee,uint24 builderFee)";
const LAUNCH_ARGS = parseAbiParameters(`${PARAMS} p, address a1, address a2, uint256 w3, uint256 w4, address ruleSet, int24 startTick`);
const LAUNCHED = parseAbiItem("event Launched(bytes32 indexed poolId, address indexed token, address indexed creator, address quote, uint256 supplySeeded, uint256 devBuyTokens, uint24 fee, uint24 builderFee)");
const SAMPLE = "0x456a984bdfb9fa55d76fed8917f7e6517d04679176c31f250e095dd48dc78270" as Hex;

try {
  console.log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);

  // ── 0. Setup: the router, our keeper, three markets ──
  console.log("\n0 · CloakTradeRouter, our keeper in process, a Montra token and two new Ascend tokens");
  const router = await deployRouter(C as never, pub);
  note(`router ${router}`);
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, [router]), hourlySpendWei: parseEther("50") });
  const sentBy = new Map<Hex, string>();
  const submit = async (call: { kind: string; to: Address; data: Hex }) => {
    const h = await keeper.submit(call, "alice");
    sentBy.set(h, call.kind);
    return h;
  };
  const setup: TradeSetup = { router, keeper: { address: seater.account.address, tip: parseEther("0.0005") } };

  const sample = await pub.getTransaction({ hash: SAMPLE });
  const body = `0x${sample.input.slice(10)}` as Hex;
  const dec = decodeAbiParameters(LAUNCH_ARGS, body) as unknown as [Record<string, unknown>, Address, Address, bigint, bigint, Address, number];
  const headLen = (encodeAbiParameters(LAUNCH_ARGS, dec as never).length - 2) / 2;
  const suffix = `0x${body.slice(2 + headLen * 2)}` as Hex;
  async function ascendLaunch(name: string, quoteToken: Address, devBuy: bigint, startTick: number): Promise<Address> {
    if (devBuy > 0n) {
      await wait(await C.writeContract({ address: quoteToken, abi: WRAP, functionName: "deposit", value: devBuy } as never));
      await wait(await C.writeContract({ address: quoteToken, abi: ERC20, functionName: "approve", args: [ASCEND.factory, devBuy] } as never));
    }
    const p = { ...dec[0], name, symbol: name.slice(0, 5).toUpperCase(), quote: quoteToken, devBuyQuote: devBuy, minDevOut: 0n, salt: keccak256(toHex(`${name}-${Date.now()}`)), creator: zeroAddress };
    const data = concat([LAUNCH_SEL, encodeAbiParameters(LAUNCH_ARGS, [p, C.account.address, C.account.address, dec[3], dec[4], dec[5], startTick] as never), suffix]);
    const rc = await wait(await C.sendTransaction({ to: ASCEND.factory, data, gas: 12_000_000n } as never));
    const l = rc.logs.find((x) => x.address.toLowerCase() === ASCEND.launchpad && x.topics[0] === keccak256(toHex("Launched(bytes32,address,address,address,uint256,uint256,uint24,uint24)")))!;
    return (decodeEventLog({ abi: [LAUNCHED], data: l.data, topics: l.topics }).args as { token: Address }).token;
  }
  const hypeTok = await ascendLaunch("Trade Hype", ASCEND.whype, parseEther("1"), dec[6]);
  const usdcTok = await ascendLaunch("Trade Usd", USDC, 0n, -400600);
  const listed = (await montraTokens({ sort: "volume", limit: 1 }))[0] as { address?: Address; token?: Address };
  const montraTok = (listed.address ?? listed.token)!;

  // ── 1. Markets from the token alone ──
  console.log("\n1 · Markets: found from the token address alone, quoted before any seat exists");
  const M: Market = await findMarket(pub, montraTok);
  const AH: Market = await findMarket(pub, hypeTok);
  const AU: Market = await findMarket(pub, usdcTok);
  check(M.pad === "montra" && isHype(M.pay), `${M.symbol}: Montra, bought with HYPE through ${M.buy.length} pool${M.buy.length > 1 ? "s" : ""}`);
  check(AH.pad === "ascend" && isHype(AH.pay) && AH.wrapper.toLowerCase() === ASCEND.whype, `${AH.symbol}: Ascend, WHYPE pair, bought and sold as native HYPE`);
  check(AU.pad === "ascend" && AU.pay.toLowerCase() === USDC.toLowerCase(), `${AU.symbol}: Ascend, USDC pair, bought and sold with USDC`);
  const qm = await quote(pub, router, M, "buy", parseEther("1"));
  const qa = await quote(pub, router, AH, "buy", parseEther("1"));
  const qu = await quote(pub, router, AU, "buy", 10_000_000n).catch(() => 0n);
  check(qm > 0n && qa > 0n, `quotes: 1 HYPE buys ${formatEther(qm)} ${M.symbol}, ${formatEther(qa)} ${AH.symbol}; $10 buys ${formatEther(qu)} ${AU.symbol}`);
  const hopQ = await quoteHops(pub, AH.buy, parseEther("1")).catch(() => 0n);
  note(`Montra's per-pool quote on Ascend's pool: ${formatEther(hopQ)} (the router's run: ${formatEther(qa)})`);

  // ── 2. The router's own guards ──
  console.log("\n2 · The router's guards");
  check(!!(await fails(bob.sendTransaction({ to: router, value: 1n } as never).then(wait))), "plain HYPE sent to it is refused");
  const ob = orderFor(AH, "buy", parseEther("1"));
  const sc = swapCall(ob);
  check(!!(await fails(bob.sendTransaction({ to: router, data: sc.data, value: sc.value - 1n, gas: 2_000_000n } as never).then(wait))), "a wrong msg.value is refused");
  const old = swapCall({ ...ob, deadline: 1n });
  check(!!(await fails(bob.sendTransaction({ to: router, data: old.data, value: old.value, gas: 2_000_000n } as never).then(wait))), "an expired order is refused");
  const hi = swapCall({ ...ob, minOut: qa * 2n });
  check(!!(await fails(bob.sendTransaction({ to: router, data: hi.data, value: hi.value, gas: 2_000_000n } as never).then(wait))), "an order below its minimum out is refused");
  const two = await simulateOrder(pub, router, { ...orderFor(M, "buy", parseEther("0.5")), route: [...M.buy, ...AH.sell] }).then(() => "ran", (e: Error) => e.message.split("\n")[0]);
  check(two !== "ran", "a route whose hops don't join is refused");

  // ── 3. Alice's private balance ──
  console.log("\n3 · Alice shields 10 HYPE and 100 USDC (her only public steps)");
  await rpc(`${NS}_impersonateAccount`, [PANTHEON_POOL]);
  await rpc(`${NS}_setBalance`, [PANTHEON_POOL, toHex(parseEther("1"))]);
  const pool = createWalletClient({ chain, account: PANTHEON_POOL, transport: T });
  await wait(await pool.writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [alice.account.address, 100_000_000n] } as never));
  let saved: unknown[] = [];
  const A = await GloamPrivate.unlock(alice as never, {
    publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n,
    records: { load: () => saved as never, save: (x: unknown[]) => (saved = x) },
  } as never);
  const core = A.cores[0] as GloamCore;
  const privately = async (asset: Address) => (await core.sync(), core.ownNotes(asset).reduce((a: bigint, n: { amount: bigint }) => a + n.amount, 0n));
  await A.shieldHype(alice as never, parseEther("10"));
  await core.shield(alice as never, USDC, 100_000_000n);
  const aliceTxs = await pub.getTransactionCount({ address: alice.account.address });
  check((await privately(HYPE)) === parseEther("10") && (await privately(USDC)) === 100_000_000n, `Alice holds 10 HYPE and 100 USDC privately (${aliceTxs} wallet transactions)`);
  let nextIdx = 2000;
  const viaReceive = async (): Promise<ReceiveRoute> => {
    const n = nextIdx++;
    return { address: await A.receiveAddress(n), collect: async () => { await A.collectReceived(n); await collectUsdc(A as never, n); } };
  };
  const tipsBefore = await pub.getBalance({ address: seater.account.address });
  const say = (s: string) => note(s);

  // ── 4. Montra: buy, half out, recovered on a new device, rolled over, the rest out ──
  console.log(`\n4 · Montra ${M.symbol}: Alice buys with 1 HYPE privately`);
  let h0 = await privately(HYPE);
  const b1 = await buyPrivately(A as never, setup, M, { amount: parseEther("1") }, say);
  let pos = b1.position;
  check(b1.got > 0n, `a seat holds ${formatEther(b1.got)} ${M.symbol}`);
  check(h0 - (await privately(HYPE)) === parseEther("1"), "exactly 1 HYPE left the private balance");
  const buyTx = await pub.getTransaction({ hash: b1.txs.at(-1)! });
  check(buyTx.from.toLowerCase() === seater.account.address.toLowerCase(), "the buy was sent by our keeper's seat wallet, signed by the seat's key");
  const v1 = await positionView(pub, pos);
  check(v1.tokens === b1.got && v1.worth > 0n, `the holding: ${formatEther(v1.tokens)} ${M.symbol}, worth ${formatEther(v1.worth)} HYPE now, private until ${new Date(v1.privateUntil * 1000).toISOString().slice(0, 10)}`);

  h0 = await privately(HYPE);
  const s1 = await sellPrivately(A as never, setup, pos, { shareBps: 5000 }, say);
  const h1 = await privately(HYPE);
  check(s1.sold === b1.got / 2n && h1 > h0, `sold half (${formatEther(s1.sold)}): +${formatEther(h1 - h0)} HYPE private`);
  check((await bal(M.token, pos.seat.account)) === b1.got - s1.sold, "the other half stays in the seat");

  // a new device: nothing saved, only the private account
  const B = await GloamPrivate.unlock(alice as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records: { load: () => [] as never, save: () => {} } } as never);
  const found = await recoverPositions(B as never, router, { logChunk: 5_000_000n });
  const again = found.find((f) => f.seat.account.toLowerCase() === pos.seat.account.toLowerCase());
  check(!!again && again.market.token.toLowerCase() === M.token.toLowerCase(), `a new device finds the holding from the chain alone (${found.length} trading seat${found.length === 1 ? "" : "s"} found)`);

  const rolled = await rollOver(A as never, setup, again ?? pos, {}, say);
  check((await bal(M.token, rolled.seat.account)) === b1.got - s1.sold && (await bal(M.token, pos.seat.account)) === 0n, "rolled over: the tokens moved to a new seat");
  check(rolled.seat.key.exitAfter >= pos.seat.key.exitAfter, `the new seat is private until ${new Date(Number(rolled.seat.key.exitAfter) * 1000).toISOString().slice(0, 10)}`);
  pos = rolled;
  h0 = await privately(HYPE);
  await sellPrivately(A as never, setup, pos, {}, say);
  check((await bal(M.token, pos.seat.account)) === 0n && (await privately(HYPE)) > h0, `sold the rest: +${formatEther((await privately(HYPE)) - h0)} HYPE private`);

  // ── 5. Ascend, a WHYPE pair ──
  console.log(`\n5 · Ascend ${AH.symbol} (WHYPE pair): buy with 2 HYPE, sell it all`);
  h0 = await privately(HYPE);
  const b2 = await buyPrivately(A as never, setup, AH, { amount: parseEther("2") }, say);
  check(b2.got > 0n, `bought ${formatEther(b2.got)} ${AH.symbol}`);
  await sellPrivately(A as never, setup, b2.position, {}, say);
  const h2 = await privately(HYPE);
  check((await bal(AH.token, b2.position.seat.account)) === 0n && h2 > h0 - parseEther("2"), `sold it all: ${formatEther(h2 - (h0 - parseEther("2")))} HYPE came back private`);

  // ── 6. Ascend, a USDC pair ──
  console.log(`\n6 · Ascend ${AU.symbol} (USDC pair): buy with 40 private USDC, sell it all back to USDC`);
  const u0 = await privately(USDC);
  const b3 = await buyPrivately(A as never, setup, AU, { amount: 40_000_000n }, say);
  check(b3.got > 0n && u0 - (await privately(USDC)) === 40_000_000n, `bought ${formatEther(b3.got)} ${AU.symbol}; exactly 40 USDC left the private balance`);
  const s3 = await sellPrivately(A as never, setup, b3.position, {}, say);
  const u1 = await privately(USDC);
  check((await bal(AU.token, b3.position.seat.account)) === 0n && u1 > u0 - 40_000_000n, `sold it all: ${formatUnits(s3.got, 6)} USDC, ${formatUnits(u1 - (u0 - 40_000_000n), 6)} of it back private`);
  check((await bal(USDC, b3.position.seat.account)) === 0n, "no USDC left in the seat");

  // ── 6b. Send to an address of one's choice ──
  console.log(`\n6b · Buy ${M.symbol} straight to an address Alice chose, then buy again and sell straight to another`);
  const carol = privateKeyToAccount(generatePrivateKey()).address;
  const dave = privateKeyToAccount(generatePrivateKey()).address;
  const bt = await buyPrivately(A as never, setup, M, { amount: parseEther("0.3"), to: carol }, say);
  check(bt.got > 0n && (await bal(M.token, carol)) === bt.got && (await bal(M.token, bt.position.seat.account)) === 0n, `the ${formatEther(bt.got)} ${M.symbol} went to Carol's address, none stayed in the seat`);
  check((await pub.getBalance({ address: bt.position.seat.account })) === 0n, "the seat's change went back to the private balance");
  const bs = await buyPrivately(A as never, setup, M, { amount: parseEther("0.3") }, say);
  const ss = await sellPrivately(A as never, setup, bs.position, { to: dave }, say);
  check(ss.got > 0n && (await pub.getBalance({ address: dave })) === ss.got && (await bal(M.token, bs.position.seat.account)) === 0n, `sold it all: ${formatEther(ss.got)} HYPE went straight to Dave's address`);

  // ── 7. The keeper's rules ──
  console.log("\n7 · What our keeper refuses");
  const b4 = await buyPrivately(A as never, setup, M, { amount: parseEther("0.5") }, say);
  const stray = await signSeatCall(core, b4.position.seat, { target: ASCEND.launchpad, data: encodeFunctionData({ abi: parseAbi(["function collect(bytes32)"]), functionName: "collect", args: [poolIdOf(AH.buy[0].key)] }) });
  const r1 = await fails(keeper.relay({ to: b4.position.seat.bids, data: stray.tx }));
  check(!!r1 && /go only to/.test(r1), `a trading seat calling another contract: "${r1}"`);
  const appr = await signSeatCall(core, b4.position.seat, { target: M.token, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [bob.account.address, 1n] }) });
  const r2 = await fails(keeper.relay({ to: b4.position.seat.bids, data: appr.tx }));
  check(!!r2 && /approval only/.test(r2), `an approval for anyone but the router: "${r2}"`);
  const okCall = await signSeatCall(core, b4.position.seat, { target: router, data: swapCall(orderFor(M, "sell", 1n, { tip: parseEther("0.01"), tipTo: seater.account.address })).data });
  const forged = (okCall.tx.slice(0, -130) + "11".repeat(65)) as Hex;
  const r3 = await fails(keeper.relay({ to: b4.position.seat.bids, data: forged }));
  check(!!r3 && /would fail/.test(r3), `a call with a bad signature fails the simulation, unsent: "${r3?.slice(0, 60)}"`);
  const fakeKey = { ...b4.position.seat.key, auction: bob.account.address };
  const fake = encodeFunctionData({ abi: parseAbi(["function ownerCall((bytes32 nullifier, uint256 amount, address auction, address ownerKey, address fallbackTo, uint256 exitAfter) k, address target, uint256 value, bytes data, bytes signature)"]), functionName: "ownerCall", args: [fakeKey as never, router, 0n, "0x", "0x"] });
  const r4 = await fails(keeper.relay({ to: b4.position.seat.bids, data: fake }));
  check(!!r4 && /not a seat of an app/.test(r4), `a seat of an app the keeper doesn't serve: "${r4}"`);
  // review fixes: a free "seat" made from someone's public nullifier, padded calls, oversized calls
  const stolenKey = { ...b4.position.seat.key, ownerKey: bob.account.address };
  const stolen = encodeFunctionData({ abi: parseAbi(["function ownerCall((bytes32 nullifier, uint256 amount, address auction, address ownerKey, address fallbackTo, uint256 exitAfter) k, address target, uint256 value, bytes data, bytes signature)"]), functionName: "ownerCall", args: [stolenKey as never, router, 0n, "0x", "0x"] });
  const r5 = await fails(keeper.relay({ to: b4.position.seat.bids, data: stolen }));
  check(!!r5 && /isn't funded/.test(r5), `a key of one's own on someone else's spent note (a free empty seat): "${r5}"`);
  const padded = await signSeatCall(core, b4.position.seat, { target: M.token, data: (encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [bob.account.address, 1n] }) + "00".repeat(64)) as Hex });
  const r6 = await fails(keeper.relay({ to: b4.position.seat.bids, data: padded.tx }));
  check(!!r6 && /go only to/.test(r6), `a transfer padded with extra data: "${r6}"`);
  const huge = await signSeatCall(core, b4.position.seat, { target: router, data: (swapCall(orderFor(M, "sell", 1n, { tip: parseEther("0.01"), tipTo: seater.account.address })).data + "00".repeat(120_000)) as Hex });
  const r7 = await fails(keeper.relay({ to: b4.position.seat.bids, data: huge.tx }));
  check(!!r7 && /too large/.test(r7), `an ownerCall padded past one transaction (only finish may be sent in parts): "${r7}"`);
  const st = keeper.stats().seats as { spentWei: bigint };
  check(st.spentWei > 0n, `every send is charged, landed or not (seat part spent ${formatEther(st.spentWei)} HYPE this hour)`);
  const tips = (await pub.getBalance({ address: seater.account.address })) - tipsBefore;
  note(`the seat wallet's net over sections 4 to 7 (tips in, gas out): ${formatEther(tips)} HYPE`);

  // ── 8. A holding left past its timeout ──
  console.log("\n8 · The last holding is left past its timeout: its tokens go to its rescue address, which only Alice's account can sign for");
  const left = b4.position;
  await rpc("evm_increaseTime", [Number(left.seat.key.exitAfter) - Math.floor(Date.now() / 1000) + 86_400 * 2]);
  await rpc("evm_mine", []);
  const { rescue } = await rescueAfterTimeout(A as never, left);
  const rescued = await bal(M.token, rescue.address);
  check(rescued === b4.got && rescue.address.toLowerCase() === left.seat.key.fallbackTo.toLowerCase(), `${formatEther(rescued)} ${M.symbol} at the rescue address, the seat's own fallback`);
  check(rescueAccount(B.cores[0] as GloamCore, fallbackIndex(left.seat.key.nullifier)).address === rescue.address, "a new device derives the same rescue key");
  const hR = await privately(HYPE);
  const fr = await sellFromRescue(B as never, setup, left, {}, say);
  check((await bal(M.token, rescue.address)) === 0n && (await privately(HYPE)) > hR, `sold from the rescue address by a new device: ${formatEther(fr.sold)} ${M.symbol}, +${formatEther((await privately(HYPE)) - hR)} HYPE private (after its gas cash out)`);

  // ── 9. Alice's wallet ──
  console.log("\n9 · Alice's wallet");
  check((await pub.getTransactionCount({ address: alice.account.address })) === aliceTxs, "no transaction from Alice's wallet after her shields");
  note(`calls our keeper sent for her: ${[...sentBy.values()].reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map<string, number>()).entries().toArray().map(([k, n]) => `${k} ${n}`).join(", ")}`);
  note(`keeper: ${JSON.stringify(keeper.stats(), (_, v) => (typeof v === "bigint" ? formatEther(v) : v))}`);
  void seatCall; void ROUTER_ABI;
} catch (e) {
  failures++;
  console.error(e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
