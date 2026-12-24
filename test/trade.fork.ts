/**
 * Private trading from the trading account (docs/SPEC-TRADE.md), on a fork of Elysium mainnet: Montra, an Ascend WHYPE
 * pair and an Ascend USDC pair. The private balance funds the account and takes back what it cashes out; those calls
 * go through our keeper in process (Cloak's relay code for the vault and receive addresses). Trading itself is the
 * account's own transactions: no proof, no relay, no keeper. Checks the spec's "done when" list (E.2).
 *
 *   npm run build:trade && npm run test:trade
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  concat, createPublicClient, createWalletClient, decodeAbiParameters, decodeEventLog, encodeAbiParameters, encodeFunctionData, formatEther, formatUnits, http, keccak256,
  parseAbi, parseEventLogs, parseAbiItem, parseAbiParameters, parseEther, toHex, zeroAddress, type Address, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import { montraTokens } from "../projects/montra/src/index.js";
import { PANTHEON_POOL } from "../projects/pantheon/src/index.js";
import {
  ASCEND, GAS_RESERVE, NeedsFunds, USDC, balancesOf, buyPrivately, cashOut, deployRouter, findMarket, finishCashOut, fundTradingAccount, isHype, orderFor, planFunding,
  quote, quoteHops, recoverTrading, recoverTradingAll, findAccounts, suggestNewAccount, tradeCount, sellPrivately, sendFrom, simulateOrder, swapCall, tokensBought, tradingAccount, type Market, type TradeSetup,
} from "../projects/trade/src/index.js";
import { LAUNCHER_ABI, PAD_ARGS, ascendLaunch, deployLauncher } from "../projects/launch/src/index.js";
import { createKeeper } from "../services/keeper/src/keeper.js";
import { defaultApps } from "../services/keeper/src/apps.js";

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

try {
  console.log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);

  // ── 0. Setup: the router, our keeper, three markets ──
  console.log("\n0 · CloakTradeRouter, our keeper in process (for funding and cash-outs), a Montra token and two new Ascend tokens");
  const router = await deployRouter(C as never, pub);
  note(`router ${router}`);
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, [router]), hourlySpendWei: parseEther("50") });
  // every relayed call is counted; with relayDown, the relay refuses everything (as if every relay were down)
  let relayed = 0;
  let relayDown = false;
  const submit = async (call: { kind: string; to: Address; data: Hex }) => {
    if (relayDown) throw new Error("relay unreachable");
    relayed++;
    return keeper.submit(call, "alice");
  };

  // Ascend tokens made on the fork through our own launcher (projects/launch), from a plain funded wallet
  const LD = await deployLauncher(C as never, pub, C.account.address, [{ name: "AscendPad", args: PAD_ARGS.AscendPad }]);
  async function ascendToken(name: string, pairing: "HYPE" | "USDC", devBuy: bigint): Promise<Address> {
    const l = ascendLaunch({ name, symbol: name.slice(0, 5).toUpperCase(), metadataURI: `ipfs://${name}`, pairing, devBuy });
    const controller = privateKeyToAccount(generatePrivateKey()).address;
    const salt = keccak256(toHex(`${name}-${Date.now()}`));
    const box = (await pub.readContract({ address: LD.address, abi: LAUNCHER_ABI, functionName: "predictBox", args: [controller, C.account.address, salt] })) as Address;
    const rc = await wait(await C.writeContract({ address: LD.address, abi: LAUNCHER_ABI, functionName: "launch", args: [0n, l.params(box), { controller, destination: C.account.address }, salt, C.account.address], value: l.value, gas: 12_000_000n } as never));
    const ev = (parseEventLogs({ abi: LAUNCHER_ABI, logs: rc.logs }) as { eventName?: string; args: { token?: Address } }[]).find((e) => e.eventName === "Launched");
    return ev!.args.token!;
  }
  const hypeTok = await ascendToken("Trade Hype", "HYPE", parseEther("1"));
  const usdcTok = await ascendToken("Trade Usd", "USDC", 0n);
  const listed = (await montraTokens({ sort: "volume", limit: 1 }))[0] as { address?: Address; token?: Address };
  const montraTok = (listed.address ?? listed.token)!;

  // ── 1. Markets from the token alone ──
  console.log("\n1 · Markets: found from the token address alone, quoted from the pools");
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
  const unlock = () => GloamPrivate.unlock(alice as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records: { load: () => [] as never, save: () => {} } } as never);
  const A = await unlock();
  const core = A.cores[0] as GloamCore;
  const privately = async (asset: Address) => (await core.sync(), core.ownNotes(asset).reduce((a: bigint, n: { amount: bigint }) => a + n.amount, 0n));
  await A.shieldHype(alice as never, parseEther("10"));
  await core.shield(alice as never, USDC, 100_000_000n);
  const aliceTxs = await pub.getTransactionCount({ address: alice.account.address });
  const afterShields = await pub.getBlockNumber();
  check((await privately(HYPE)) === parseEther("10") && (await privately(USDC)) === 100_000_000n, `Alice holds 10 HYPE and 100 USDC privately (${aliceTxs} wallet transactions)`);
  const say = (s: string) => note(s);
  const setup: TradeSetup = { router, owner: alice.account.address };

  // ── 4. The trading account ──
  console.log("\n4 · Her trading account: made from her private account, the same on any device");
  const ta = tradingAccount(A as never);
  const A2 = await unlock();
  check(tradingAccount(A2 as never).address === ta.address, `a second device derives the same account (${ta.address})`);
  check(ta.address.toLowerCase() !== alice.account.address.toLowerCase(), "it isn't her wallet");
  check(tradingAccount(A as never, 1).address !== ta.address, "account 1 would be a different address (kept for a later version)");

  // ── 5. Funding ──
  console.log("\n5 · Add funds: standard pieces from the private balance, a little HYPE for gas first");
  const p1 = await planFunding(A as never, HYPE, parseEther("2.9"));
  note(`2.9 HYPE plans as ${p1.pieces.map((x) => `${formatEther(x.amount)}${x.gas ? " (gas)" : ""}`).join(" + ")}; leaves the private balance: ${p1.cost.map((c) => formatEther(c.amount)).join(", ")} HYPE`);
  check(p1.total === parseEther("2.9") && p1.gas === GAS_RESERVE && p1.pieces.length === 5, "2.9 HYPE in four standard pieces, plus a 0.02 HYPE gas piece first");
  const p1b = await planFunding(A as never, HYPE, parseEther("2.95"));
  check(p1b.total === parseEther("3"), `2.95 HYPE would round up to 3 (${p1b.pieces.filter((x) => !x.gas).map((x) => formatEther(x.amount)).join(" + ")}): never an odd-sized piece`);
  await fundTradingAccount(A as never, p1, {}, say);
  const b1 = await balancesOf(pub, ta.address);
  check(b1.hype === parseEther("2.92"), `the account holds exactly what was added: ${formatEther(b1.hype)} HYPE`);
  const again = await fundTradingAccount(A as never, p1, {}, say);
  check(again.sent === 0, "running the same funding again sends nothing (every piece already arrived)");
  const p2 = await planFunding(A as never, USDC, 40_000_000n);
  check(p2.gas === 0n && p2.total === 40_000_000n, `40 USDC plans as ${p2.pieces.map((x) => formatUnits(x.amount, 6)).join(" + ")}, no gas piece (the account has HYPE)`);
  await fundTradingAccount(A as never, p2, {}, say);
  check((await balancesOf(pub, ta.address)).usdc === 40_000_000n, "the account holds 40 USDC");

  // ── 6. Trading: one transaction, nothing relayed ──
  console.log("\n6 · Trading from the account: no proof, no relay, no keeper");
  const relayedBefore = relayed;
  const nonce0 = await pub.getTransactionCount({ address: ta.address });
  const tooMuch = await buyPrivately(A as never, setup, M, { amount: parseEther("50") }).then(() => null, (e) => e);
  check(tooMuch instanceof NeedsFunds && (await pub.getTransactionCount({ address: ta.address })) === nonce0, `buying more than it holds says how much to add (${tooMuch instanceof NeedsFunds ? formatEther(tooMuch.short) : "?"} HYPE) and sends nothing`);
  const qM = await quote(pub, router, M, "buy", parseEther("0.5"));
  const moved = await buyPrivately(A as never, setup, M, { amount: parseEther("0.5"), quoted: { amountIn: parseEther("0.5"), out: qM * 2n } }).then(() => null, (e: Error) => e.message);
  check(!!moved && /price moved/.test(moved) && (await pub.getTransactionCount({ address: ta.address })) === nonce0, "a price past the confirmed slippage is refused before anything is sent");
  const own = await buyPrivately(A as never, setup, M, { amount: parseEther("0.1"), to: alice.account.address }).then(() => null, (e: Error) => e.message);
  check(!!own && /link/.test(own), "sending a buy to her own wallet is refused");
  const bm = await buyPrivately(A as never, setup, M, { amount: parseEther("0.5"), quoted: { amountIn: parseEther("0.5"), out: qM } }, say);
  check(bm.got > 0n && (await bal(M.token, ta.address)) === bm.got && bm.txs.length === 1, `Montra: 0.5 HYPE bought ${formatEther(bm.got)} ${M.symbol} in one transaction`);
  const ba1 = await buyPrivately(A as never, setup, AH, { amount: parseEther("0.5") }, say);
  const ba2 = await buyPrivately(A as never, setup, AH, { amount: parseEther("0.3") }, say);
  check((await bal(AH.token, ta.address)) === ba1.got + ba2.got, `Ascend WHYPE pair: two buys add up in one holding (${formatEther(ba1.got + ba2.got)} ${AH.symbol})`);
  const bu = await buyPrivately(A as never, setup, AU, { amount: 15_000_000n }, say);
  check(bu.got > 0n && (await balancesOf(pub, ta.address)).usdc === 25_000_000n, `Ascend USDC pair: 15 USDC bought ${formatEther(bu.got)} ${AU.symbol}`);
  const allowance = (t: Address) => pub.readContract({ address: t, abi: parseAbi(["function allowance(address,address) view returns (uint256)"]), functionName: "allowance", args: [ta.address, router] });
  check((await allowance(USDC)) === 0n, "the USDC approval was for that buy exactly: nothing left approved");
  const cold = privateKeyToAccount(generatePrivateKey()).address;
  const bc = await buyPrivately(A as never, setup, AH, { amount: parseEther("0.1"), to: cold }, say);
  check((await bal(AH.token, cold)) === bc.got && bc.got > 0n, "a buy sent to another address lands there");
  const hBefore = (await balancesOf(pub, ta.address)).hype;
  const sm = await sellPrivately(A as never, setup, M, { shareBps: 5_000 }, say);
  check(sm.sold === bm.got / 2n && (await bal(M.token, ta.address)) === bm.got - sm.sold, `sold half the ${M.symbol}: the other half stays`);
  const sa = await sellPrivately(A as never, setup, AH, {}, say);
  const hAfter = (await balancesOf(pub, ta.address)).hype;
  check(sa.got > 0n && hAfter > hBefore && (await bal(AH.token, ta.address)) === 0n, `sold all the ${AH.symbol}: the proceeds stay in the account (+${formatEther(hAfter - hBefore)} HYPE)`);
  check((await allowance(M.token)) === 0n && (await allowance(AH.token)) === 0n, "every sale approved exactly what it sold: no standing approvals");
  check(relayed === relayedBefore, `no relayed call between funding and here (${relayed - relayedBefore})`);

  // ── 7. Every relay down ──
  console.log("\n7 · Every relay down: a funded account still trades");
  relayDown = true;
  const bd = await buyPrivately(A as never, setup, M, { amount: parseEther("0.2") }, say).then((r) => r.got, () => 0n);
  const sd = await sellPrivately(A as never, setup, M, {}, say).then((r) => r.got, () => 0n);
  check(bd > 0n && sd > 0n && (await bal(M.token, ta.address)) === 0n, "bought and sold with the relay refusing everything");
  relayDown = false;

  // ── 8. Sending safely ──
  console.log("\n8 · Two trades at once, and a response that never comes back");
  const n8 = await pub.getTransactionCount({ address: ta.address });
  const [c1, c2] = await Promise.all([
    buyPrivately(A as never, setup, AH, { amount: parseEther("0.1") }),
    buyPrivately(A as never, setup, AH, { amount: parseEther("0.1") }),
  ]);
  check((await pub.getTransactionCount({ address: ta.address })) === n8 + 2 && (await bal(AH.token, ta.address)) === c1.got + c2.got, "two buys at once: one after the other, each sent once");
  const lossy = { ...pub, sendRawTransaction: async (a: { serializedTransaction: Hex }) => (await pub.sendRawTransaction(a), Promise.reject(new Error("fetch failed: connection reset"))) } as PublicClient;
  const n8b = await pub.getTransactionCount({ address: ta.address });
  const r8 = await sendFrom(lossy, ta, { to: ta.address, value: 1n }).then((r) => r.status, (e: Error) => e.message);
  check(r8 === "success" && (await pub.getTransactionCount({ address: ta.address })) === n8b + 1, "a send whose answer was lost is found on chain, not sent again");

  // ── 9. A token someone else sends ──
  console.log("\n9 · A junk token sent to the account is never listed");
  const junk = await ascendToken("Junk Gift", "HYPE", parseEther("0.5"));
  await wait(await C.writeContract({ address: junk, abi: ERC20, functionName: "transfer", args: [ta.address, await bal(junk, C.account.address)] } as never));
  const bought = await tokensBought(pub, ta.address, [router], { fromBlock: afterShields });
  check(!bought.map((x) => x.toLowerCase()).includes(junk.toLowerCase()) && (await bal(junk, ta.address)) > 0n, "it sits in the account, but only tokens our router sent are holdings");

  // ── 10. Cashing out ──
  console.log("\n10 · Cash out: through the account's own receive address, into private notes");
  const ph0 = await privately(HYPE), pu0 = await privately(USDC);
  await cashOut(A as never, HYPE, { amount: parseEther("1") }, say);
  await cashOut(A as never, USDC, {}, say);
  const ph1 = await privately(HYPE), pu1 = await privately(USDC);
  check(ph1 - ph0 === parseEther("1") && pu1 - pu0 === 25_000_000n, `1 HYPE and 25 USDC are back in the private balance (+${formatEther(ph1 - ph0)} HYPE, +${formatUnits(pu1 - pu0, 6)} USDC)`);
  check((await balancesOf(pub, ta.address)).hype >= GAS_RESERVE, "the gas reserve stayed behind");
  const tooFar = await cashOut(A as never, HYPE, { amount: (await balancesOf(pub, ta.address)).hype }).then(() => null, (e: Error) => e.message);
  check(!!tooFar, "cashing out the gas reserve too needs 'everything'");
  // a cash-out cut off half way: the USDC from a sale reaches the receive address, the device closes
  const su = await sellPrivately(A as never, setup, AU, {}, say);
  const home = await A.receiveAddress(ta.home);
  await sendFrom(pub, ta, { to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [home, su.got] }) });
  check((await bal(USDC, home)) === su.got, `a sale's ${formatUnits(su.got, 6)} USDC waits at the receive address (the device closed)`);

  // ── 11. A new device ──
  console.log("\n11 · A wiped device finds everything from the chain");
  const B = await unlock();
  const found = await recoverTrading(B as never, setup, { fromBlock: afterShields });
  check(found.account === ta.address, "the same trading account");
  check(found.balances.hype === (await balancesOf(pub, ta.address)).hype, `its balance: ${formatEther(found.balances.hype)} HYPE`);
  const names = found.holdings.map((x) => `${x.market.symbol} ${formatEther(x.tokens)}`);
  check(found.holdings.length === 1 && found.holdings[0].market.token.toLowerCase() === AH.token.toLowerCase(), `its one holding (${names.join(", ")}); sold-out tokens and the junk token aren't listed`);
  check(found.waiting.some((w) => w.asset.toLowerCase() === USDC.toLowerCase() && w.amount === su.got), "the unfinished cash-out is found");
  const pu2 = await privately(USDC);
  const left = await finishCashOut(B as never, 0, say);
  check(left.length === 0 && (await privately(USDC)) - pu2 === su.got, "finishing it moves the USDC into the private balance");
  const fresh = (B.cores[0] as GloamCore);
  const fs = await sellPrivately(B as never, setup, found.holdings[0].market, {}, say);
  check(fs.got > 0n && (await bal(AH.token, ta.address)) === 0n, `the new device sells the holding (+${formatEther(fs.got)} HYPE in the account)`);
  void fresh;
  const ph3 = await privately(HYPE);
  await cashOut(B as never, HYPE, { all: true }, say);
  check((await privately(HYPE)) > ph3 && (await balancesOf(pub, ta.address)).hype < parseEther("0.0005"), "'everything' empties the account, gas reserve included");

  // ── 12. A new trading account ──
  console.log("\n12 · Changing accounts: numbered, found from the chain, never touching each other");
  const trades0 = await tradeCount(pub, ta.address, [router], { fromBlock: afterShields });
  check(trades0 === 13 && suggestNewAccount(trades0), `account 0 made ${trades0} trades (approvals and cash-outs don't count): a new account is suggested`);
  const f0 = await findAccounts(B as never);
  check(f0.current === 0 && f0.next === 1 && f0.used.join() === "0", "account 0 is current; the next one would be account 1, unused until funded");
  const ta1 = tradingAccount(B as never, 1), ta2 = tradingAccount(B as never, 2);
  check(ta1.home !== ta.home && Math.abs(ta1.home - ta.home) > 1 && ta1.home >= 2 ** 42, "each account's home receive number is hashed: it doesn't say which account it is");
  await fundTradingAccount(B as never, await planFunding(B as never, HYPE, parseEther("1"), 1), {}, say);
  const C2 = await unlock();
  const f1 = await findAccounts(C2 as never);
  check(f1.current === 1 && f1.used.join() === "0,1", "once funded, account 1 is current on any device (found from the chain)");
  const s1: TradeSetup = { ...setup, index: 1 };
  const k1 = await buyPrivately(C2 as never, s1, AH, { amount: parseEther("0.3") }, say);
  check(k1.got > 0n && (await bal(AH.token, ta1.address)) === k1.got && (await bal(AH.token, ta.address)) === 0n, `account 1 trades on its own (${formatEther(k1.got)} ${AH.symbol}); account 0 is untouched`);
  const toOld = await buyPrivately(C2 as never, s1, AH, { amount: parseEther("0.1"), to: ta.address }).then(() => null, (e: Error) => e.message);
  const toNext = await sellPrivately(C2 as never, s1, AH, { to: ta2.address }).then(() => null, (e: Error) => e.message);
  check(!!toOld && /trading accounts/.test(toOld) && !!toNext && /trading accounts/.test(toNext), "a buy or sale sent to another of her trading accounts (older or next) is refused");
  // she starts account 2 and leaves account 1 holding its token
  await fundTradingAccount(C2 as never, await planFunding(C2 as never, HYPE, parseEther("0.5"), 2), {}, say);
  const D = await unlock();
  const all = await recoverTradingAll(D as never, setup, { fromBlock: afterShields });
  const a1 = all.accounts.find((a) => a.index === 1);
  check(all.current === 2 && all.accounts.map((a) => a.index).join() === "0,1,2", `a wiped device finds accounts 0, 1 and 2, and 2 is current`);
  check(all.accounts[0].empty && all.accounts[0].trades === 13, "account 0: empty, 13 trades");
  check(!!a1 && !a1.empty && a1.holdings.length === 1 && a1.holdings[0].tokens === k1.got && a1.trades === 1, `account 1: still holds its ${AH.symbol}, 1 trade`);
  const oldSale = await sellPrivately(D as never, { ...setup, index: 1 }, a1!.holdings[0].market, {}, say);
  const ph4 = await privately(HYPE);
  await cashOut(D as never, HYPE, { all: true, index: 1 }, say);
  check(oldSale.got > 0n && (await privately(HYPE)) > ph4 && (await bal(AH.token, ta1.address)) === 0n, "the older account sells there and cashes out into the private balance, never into the new account");
  const again2 = await recoverTradingAll(D as never, setup, { fromBlock: afterShields });
  check(again2.current === 2 && again2.accounts.find((a) => a.index === 1)!.empty, "account 1 is now empty; account 2 stays current");
  const mine = [ta, ta1, ta2].map((x) => x.address.toLowerCase());
  let between = 0;
  for (let n = afterShields + 1n; n <= (await pub.getBlockNumber()); n++) {
    const blk = await pub.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of blk.transactions) {
      const from = mine.indexOf(tx.from.toLowerCase());
      if (from < 0) continue;
      const others = mine.filter((_, i) => i !== from);
      if ((tx.to && others.includes(tx.to.toLowerCase())) || others.some((o) => tx.input.toLowerCase().includes(o.slice(2)))) between++;
    }
  }
  check(between === 0, "no transaction from one of her trading accounts names another: not as receiver, nor in the data");

  // ── 13. Alice's wallet ──
  console.log("\n13 · Alice's wallet");
  check((await pub.getTransactionCount({ address: alice.account.address })) === aliceTxs, "no transaction from her wallet after her shields");
  const me = alice.account.address.toLowerCase().slice(2);
  let mentions = 0;
  for (let n = afterShields + 1n; n <= (await pub.getBlockNumber()); n++) {
    const blk = await pub.getBlock({ blockNumber: n, includeTransactions: true });
    for (const tx of blk.transactions) if (tx.from.toLowerCase() === `0x${me}` || tx.to?.toLowerCase() === `0x${me}` || tx.input.toLowerCase().includes(me)) mentions++;
  }
  check(mentions === 0, "her address appears in no transaction since her shields: not as sender, receiver, or anywhere in the data");
  note(`relayed calls in all: ${relayed} (funding pieces and cash-out shields only)`);
} catch (e) {
  failures++;
  console.error(e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
