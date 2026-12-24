/**
 * The whole private flow, then a lost device, on a fork of Elysium mainnet. Alice launches two tokens privately (a
 * HYPE pair with a first buy, a KNTQ pair), trades privately (HYPE and KNTQ pairs, her own token too), and a sale is
 * cut off half way. Then her device is gone: everything it kept is dropped. A new device with only her wallet must
 * find and finish everything from the chain: her private balance, both launches and their fee boxes (HYPE and KNTQ
 * fees), the first buy's tokens, the trading account with every holding, the cut-off cash-out, the launch addresses'
 * leftover HYPE.
 * Every private call is sent by our keeper (services/keeper, in process).
 *
 *   npm run build:trade && npm run test:lost-device
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, encodeFunctionData, formatEther, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { GloamPrivate, elysium, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import {
  ABI, claimFeeBox, deployLauncher, devBalance, launchPrivate, launchRows, montraAddresses, montraTokens, nextLaunchIndex, reclaimLaunchAddress,
  recoverLaunches, sellDevTokens, tokenInfo,
} from "../projects/montra/src/index.js";
import { PANTHEON_POOL } from "../projects/pantheon/src/index.js";
import {
  KNTQ, USDC, balancesOf, buyPrivately, cashOut, deployRouter, findMarket, finishCashOut, fundTradingAccount, isHype, planFunding, recoverTrading, sellPrivately, sendFrom,
  tradingAccount, type TradeSetup,
} from "../projects/trade/src/index.js";
import { createKeeper } from "../services/keeper/src/keeper.js";
import { defaultApps } from "../services/keeper/src/apps.js";

const PORT = 8601;
const RPC = `http://127.0.0.1:${PORT}`;
const K = { alice: generatePrivateKey(), relayer: generatePrivateKey(), seater: generatePrivateKey(), deployer: generatePrivateKey(), bob: generatePrivateKey() };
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
const alice = W(K.alice), relayer = W(K.relayer), seater = W(K.seater), deployer = W(K.deployer), bob = W(K.bob);
for (const w of [alice, relayer, seater, deployer, bob]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("1000"))]);
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
const fmt = (x: bigint, asset: Address) => (asset.toLowerCase() === USDC.toLowerCase() ? `${Number(x) / 1e6} USDC` : `${formatEther(x)} ${isHype(asset) ? "HYPE" : "KNTQ"}`);

/** Test money from an address that holds it (the PoolManager holds every pool's tokens; Pantheon's pool holds USDC). */
async function give(token: Address, from: Address, to: Address, amount: bigint) {
  await rpc(`${NS}_impersonateAccount`, [from]);
  await rpc(`${NS}_setBalance`, [from, toHex(parseEther("10"))]);
  const w = createWalletClient({ chain, account: from, transport: T });
  await wait(await w.writeContract({ address: token, abi: ERC20, functionName: "transfer", args: [to, amount] } as never));
}

try {
  console.log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);
  const addrs = await montraAddresses(pub);
  const launcher = await deployLauncher(deployer as never, pub);
  const router = await deployRouter(deployer as never, pub);
  const keeper = createKeeper({ publicClient: pub, relayWallet: relayer as never, seatWallet: seater as never, apps: defaultApps(pub, [router]), hourlySpendWei: parseEther("50") });
  const submit = (call: { kind: string; to: Address; data: Hex }) => keeper.submit(call, "alice");
  const setup: TradeSetup = { router, owner: alice.account.address };
  note(`launcher ${launcher}, router ${router}, keeper in process`);
  const unlock = (records: { load: () => never; save: (x: unknown[]) => void }) =>
    GloamPrivate.unlock(alice as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit, logChunk: 50_000n, records } as never);
  const holds = async (c: GloamCore, asset: Address) => (await c.sync(), c.ownNotes(asset).reduce((a: bigint, n: { amount: bigint }) => a + n.amount, 0n));
  const say = (s: string) => note(s);

  // ════════════════════ device 1 ════════════════════
  console.log("\n1 · Device 1: Alice shields 15 HYPE, 300 KNTQ and 60 USDC (her only public steps)");
  await give(KNTQ, addrs.poolManager, alice.account.address, parseEther("300"));
  await give(USDC, PANTHEON_POOL, alice.account.address, 60_000_000n);
  let saved: unknown[] = [];
  const A = await unlock({ load: () => saved as never, save: (x) => (saved = x) });
  const core = A.cores[0] as GloamCore;
  await A.shieldHype(alice as never, parseEther("15"));
  await core.shield(alice as never, KNTQ, parseEther("300"));
  await core.shield(alice as never, USDC, 60_000_000n);
  const aliceTxs = await pub.getTransactionCount({ address: alice.account.address });
  check((await holds(core, HYPE)) === parseEther("15") && (await holds(core, KNTQ)) === parseEther("300") && (await holds(core, USDC)) === 60_000_000n, `private: 15 HYPE, 300 KNTQ, 60 USDC (${aliceTxs} wallet transactions)`);

  console.log("\n2 · Device 1: two private launches, a HYPE pair with a 0.3 HYPE first buy and a KNTQ pair");
  const rows = await launchRows(pub);
  const pairs = [...new Set(rows.map((r) => r.quoteSymbol))];
  check(pairs.length > 0 && rows.every((r) => [HYPE, KNTQ, USDC].map((a) => a.toLowerCase()).includes(r.quote.toLowerCase())), `the launch menu offers only pairs the vault holds: ${pairs.join(", ")}`);
  const rowFor = (q: Address) => rows.find((r) => r.quote.toLowerCase() === q.toLowerCase() && r.earlyBuyFeeWindow === 0) ?? rows.find((r) => r.quote.toLowerCase() === q.toLowerCase())!;
  const k0 = await nextLaunchIndex(pub, launcher, core);
  const L1 = await launchPrivate(core, A as never, launcher, { name: "Lost Hype", symbol: "LHYP", choice: rowFor(HYPE).choice, devBuy: parseEther("0.3"), split: { creator: 10_000, holders: 0 } }, k0, say);
  const L2 = await launchPrivate(core, A as never, launcher, { name: "Lost Kntq", symbol: "LKNQ", choice: rowFor(KNTQ).choice, devBuy: 0n, split: { creator: 10_000, holders: 0 } }, k0 + 1, say);
  check(isHype(L1.quote) && L2.quote.toLowerCase() === KNTQ.toLowerCase(), `launched ${L1.symbol} (HYPE pair) and ${L2.symbol} (KNTQ pair)`);
  const dev1 = await devBalance(pub, L1);
  check(dev1 > 0n, `${formatEther(dev1)} ${L1.symbol} from the first buy at its launch address`);

  // Bob trades both, publicly, so the fee boxes have something to claim
  await give(KNTQ, addrs.poolManager, bob.account.address, parseEther("500"));
  for (const [tok, amt] of [[L1.token, parseEther("8")], [L2.token, parseEther("200")]] as const) {
    const info = await tokenInfo(pub, tok);
    const native = isHype(info.quote);
    if (!native) await wait(await bob.writeContract({ address: info.quote, abi: ERC20, functionName: "approve", args: [addrs.router, amt] } as never));
    await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: info.buyZeroForOne, amountIn: amt, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], ...(native ? { value: amt } : {}) } as never));
    const got = await bal(tok, bob.account.address);
    await wait(await bob.writeContract({ address: tok, abi: ERC20, functionName: "approve", args: [addrs.router, got] } as never));
    await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: !info.buyZeroForOne, amountIn: got / 2n, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }] } as never));
  }
  note("Bob bought and half sold both tokens");

  console.log("\n3 · Device 1: Alice funds her trading account and trades");
  const ta = tradingAccount(A as never);
  const fromBlock = await pub.getBlockNumber();
  await fundTradingAccount(A as never, await planFunding(A as never, HYPE, parseEther("2")), {}, say);
  await fundTradingAccount(A as never, await planFunding(A as never, KNTQ, parseEther("40")), {}, say);
  const tb = await balancesOf(pub, ta.address);
  check(tb.hype > parseEther("2") && tb.kntq === parseEther("40"), `trading account ${ta.address.slice(0, 10)}…: ${formatEther(tb.hype)} HYPE, ${formatEther(tb.kntq)} KNTQ`);
  const top = (await montraTokens({ sort: "volume", limit: 1 }))[0] as { address?: Address; token?: Address };
  const mTop = await findMarket(pub, (top.address ?? top.token)!);
  const m1 = await findMarket(pub, L1.token);
  const m2 = await findMarket(pub, L2.token);
  check(isHype(mTop.pay) && isHype(m1.pay) && m2.pay.toLowerCase() === KNTQ.toLowerCase(), `${mTop.symbol} and ${m1.symbol} trade against HYPE, ${m2.symbol} against KNTQ`);
  const p1 = await buyPrivately(A as never, setup, mTop, { amount: parseEther("1") }, say);
  await sellPrivately(A as never, setup, mTop, { shareBps: 5_000 }, say);
  const p3 = await buyPrivately(A as never, setup, m1, { amount: parseEther("0.5") }, say);
  const p2 = await buyPrivately(A as never, setup, m2, { amount: parseEther("40") }, say);
  check(p1.got > 0n && p2.got > 0n && p3.got > 0n, `holdings: half of ${formatEther(p1.got)} ${mTop.symbol}, ${formatEther(p3.got)} ${m1.symbol}, ${formatEther(p2.got)} ${m2.symbol} (bought with 40 KNTQ)`);
  // a cash-out cut off half way: the token sells, its KNTQ reaches the account's receive address, the device is lost
  const s2 = await sellPrivately(A as never, setup, m2, {}, say);
  const home = await A.receiveAddress(ta.home);
  await sendFrom(pub, ta, { to: KNTQ, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [home, s2.got] }) });
  const stranded = await bal(KNTQ, home);
  check(stranded === s2.got && stranded > 0n, `cut off half way: the ${m2.symbol} sold, ${formatEther(stranded)} KNTQ waiting at the receive address`);

  const before = { hype: await holds(core, HYPE), kntq: await holds(core, KNTQ), usdc: await holds(core, USDC) };
  note(`private at the moment the device is lost: ${fmt(before.hype, HYPE)}, ${fmt(before.kntq, KNTQ)}, ${fmt(before.usdc, USDC)}`);

  // ════════════════════ the device is lost ════════════════════
  console.log("\n4 · Device 1 is lost: nothing it kept survives. Device 2 has only Alice's wallet.");
  saved = [];
  const B = await unlock({ load: () => [] as never, save: () => {} });
  const bCore = B.cores[0] as GloamCore;
  const now = { hype: await holds(bCore, HYPE), kntq: await holds(bCore, KNTQ), usdc: await holds(bCore, USDC) };
  check(now.hype === before.hype && now.kntq === before.kntq && now.usdc === before.usdc, `the private balance, found from the chain: ${fmt(now.hype, HYPE)}, ${fmt(now.kntq, KNTQ)}, ${fmt(now.usdc, USDC)}`);

  console.log("\n5 · Device 2 finds the launches, claims both fee boxes, sells the first buy");
  const launches = await recoverLaunches(pub, launcher, bCore);
  check(launches.length === 2 && launches.some((l) => l.token === L1.token && isHype(l.quote)) && launches.some((l) => l.token === L2.token && l.quote.toLowerCase() === KNTQ.toLowerCase()), `found both launches with their fee boxes (${launches.map((l) => `${l.symbol}: box ${l.box.slice(0, 10)}…`).join(", ")})`);
  for (const l of launches) {
    const asset = isHype(l.quote) ? HYPE : KNTQ;
    const b0 = await holds(bCore, asset);
    const c = await claimFeeBox(bCore, B as never, l, say);
    const b1 = await holds(bCore, asset);
    check(c.collected > 0n && b1 - b0 === c.collected, `${l.symbol}'s creator fees: ${fmt(c.collected, asset)} into the private balance`);
  }
  const L1b = launches.find((l) => l.token === L1.token)!;
  const h0 = await holds(bCore, HYPE);
  const sd = await sellDevTokens(bCore, B as never, L1b, 10_000, say);
  check(sd.sold === dev1 && (await holds(bCore, HYPE)) > h0, `sold the first buy's ${formatEther(sd.sold)} ${L1.symbol}: +${formatEther((await holds(bCore, HYPE)) - h0)} HYPE private`);

  console.log("\n6 · Device 2 finds the trading account, its holdings and the cut-off cash-out");
  const found = await recoverTrading(B as never, setup, { fromBlock });
  const byToken = (x: Address) => found.holdings.find((f) => f.market.token.toLowerCase() === x.toLowerCase());
  check(found.account === ta.address, "the same trading account, from the wallet alone");
  check(found.holdings.length === 2 && !!byToken(mTop.token) && !!byToken(L1.token), `found ${found.holdings.length} holdings: ${found.holdings.map((f) => `${f.market.symbol} ${formatEther(f.tokens)}`).join(", ")} (the sold-out ${m2.symbol} isn't listed)`);
  check(found.waiting.some((w) => w.asset.toLowerCase() === KNTQ.toLowerCase() && w.amount === stranded), `the cut-off cash-out: ${formatEther(stranded)} KNTQ waiting`);
  const kn0 = await holds(bCore, KNTQ);
  await finishCashOut(B as never, 0, say);
  const kn1 = await holds(bCore, KNTQ);
  check(kn1 - kn0 === stranded && (await bal(KNTQ, home)) === 0n, `the cut-off cash-out finished: +${fmt(kn1 - kn0, KNTQ)} private`);
  for (const f of found.holdings) {
    const r = await sellPrivately(B as never, setup, f.market, {}, say);
    check(r.got > 0n && (await bal(f.market.token, ta.address)) === 0n, `sold ${f.market.symbol} from device 2: +${formatEther(r.got)} HYPE in the trading account`);
  }
  const hb6 = await holds(bCore, HYPE);
  await cashOut(B as never, HYPE, { all: true }, say);
  check((await holds(bCore, HYPE)) > hb6, `cashed everything out: +${formatEther((await holds(bCore, HYPE)) - hb6)} HYPE private`);
  const after = await recoverTrading(B as never, setup, { fromBlock });
  check(after.holdings.length === 0 && after.waiting.length === 0, "nothing left open");

  console.log("\n7 · Device 2 brings the launch addresses' leftover gas home");
  for (const l of launches) {
    const hb = await holds(bCore, HYPE);
    const left = await pub.getBalance({ address: l.dev });
    const back = await reclaimLaunchAddress(bCore, B as never, l.k, 0n, say);
    const dust = await pub.getBalance({ address: l.dev });
    check(back > 0n && (await holds(bCore, HYPE)) - hb === back && dust < parseEther("0.001"), `${l.symbol}'s launch address: ${formatEther(back)} of its ${formatEther(left)} HYPE back private (${formatEther(dust)} left for the transfer's gas)`);
  }

  console.log("\n8 · Alice's wallet");
  check((await pub.getTransactionCount({ address: alice.account.address })) === aliceTxs, "no transaction from Alice's wallet after her shields, on either device");
  const end = { hype: await holds(bCore, HYPE), kntq: await holds(bCore, KNTQ), usdc: await holds(bCore, USDC) };
  note(`private at the end: ${fmt(end.hype, HYPE)}, ${fmt(end.kntq, KNTQ)}, ${fmt(end.usdc, USDC)}`);
} catch (e) {
  failures++;
  console.error(e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
