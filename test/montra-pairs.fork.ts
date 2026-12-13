/**
 * Montra's pairings, privately, on a fork of Elysium MAINNET: a KNTQ-paired launch with no first buy and a custom
 * supply, a MONTRA-paired launch whose first buy the mine pays in MONTRA (bought with HYPE first), and a private buy
 * and sale of a MONTRA-paired token through MONTRA's pool. Montra's real factory and router, Gloam's real vault,
 * Cloak's real escrow, real proofs. Nothing is deployed.
 *
 *   npm run test:montra:pairs     (anvil on PATH, or this repo's Hardhat node; network access to the Elysium RPC and jsDelivr)
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, gloamProvers, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, fallbackIndex, type ReceiveRoute } from "../projects/eloscape/src/index.js";
import { ABI, buyPrivately, holdingView, hypeRoute, launchFromMine, launchRows, sellPrivately, tokenInfo } from "../projects/montra/src/index.js";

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
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

const ROOT = join(import.meta.dirname, "..");
const useAnvil = spawnSync("anvil", ["--version"]).status === 0;
const node = useAnvil
  ? spawn("anvil", ["--fork-url", process.env.FORK_URL ?? ELYSIUM_RPC, "--chain-id", String(ELYSIUM_MAINNET), "--port", String(PORT), "--silent"], { stdio: "ignore" })
  : spawn(join(ROOT, "node_modules", ".bin", "hardhat"), ["--config", join(ROOT, "test", "hardhat.fork.config.ts"), "node", "--port", String(PORT)], { cwd: ROOT, stdio: "ignore" });
process.on("exit", () => node.kill());
for (let i = 0; ; i++) {
  try { await rpc("eth_chainId"); break; } catch { if (i > 600) throw new Error("the fork did not start"); await sleep(100); }
}
const NS = useAnvil ? "anvil" : "hardhat";
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const T = http(RPC, { timeout: 300_000, retryCount: 3 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const wallet = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const alice = wallet(KEYS.alice), relayer = wallet(KEYS.relayer);
for (const a of [alice, relayer]) await rpc(`${NS}_setBalance`, [a.account.address, toHex(parseEther("500"))]);
const sent: Hex[] = [];
async function submit(call: { kind: string; to: Address; data: Hex }): Promise<Hex> {
  const hash = await relayer.sendTransaction({ to: call.to, data: call.data });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`relayed ${call.kind} reverted (${hash})`);
  sent.push(hash);
  return hash;
}
/** Supply as chosen, less the few wei the pool burns when it starts. */
const near = (got: bigint, want: bigint) => got <= want && want - got < 10n ** 9n;
const TOKEN = parseAbi(["function totalSupply() view returns (uint256)", "function creator() view returns (address)"]);

try {
  // the menu is read from mainnet itself: identical on the fork, and ~70 batched reads through a fork are very slow
  const rows = await launchRows(createPublicClient({ chain: elysium, transport: http(ELYSIUM_RPC) }) as PublicClient);
  const quotes = [...new Set(rows.map((r) => r.quoteSymbol))];
  check(quotes.includes("HYPE") && quotes.includes("MONTRA") && quotes.includes("KNTQ") && quotes.length >= 8, `Montra's menu offers ${quotes.length} pairings: ${quotes.join(", ")}`);
  const kntq = rows.find((r) => r.quoteSymbol === "KNTQ" && r.totalFeePips === 20_000 && r.earlyBuyFeeWindow === 30)!;
  const montra = rows.find((r) => r.quoteSymbol === "MONTRA" && r.totalFeePips === 10_000 && r.earlyBuyFeeWindow === 0)!;
  check(!!kntq && !!montra, `rows picked by pairing, fee and anti-snipe: KNTQ 2% with 30 s anti-snipe (row ${kntq?.id}), MONTRA 1% (row ${montra?.id})`);

  let saved: unknown[] = [];
  const A = await GloamPrivate.unlock(alice, {
    publicClient: pub, chainId: ELYSIUM_MAINNET,
    gloamVault: { pool: PRIVACY.gloamVault, poolBlock: PRIVACY.gloamVaultBlock },
    payMemo: PRIVACY.memoBoard, whype: PRIVACY.whype, bids: PRIVACY.bids, receive: PRIVACY.receive,
    provers: gloamProvers(), submit, logChunk: 50_000n,
    records: { load: () => saved as never, save: (x: unknown[]) => (saved = x) },
  } as never);
  const core = A.cores[0] as GloamCore;
  const privateHype = async () => (await core.sync(), core.ownNotes(HYPE).reduce((a, n) => a + n.amount, 0n));
  log("Alice shields 5 HYPE");
  await A.shieldHype(alice, parseEther("5"));
  check((await privateHype()) === parseEther("5"), "Alice holds 5 HYPE privately");
  let nextIdx = 1000;
  const viaReceive = async (): Promise<ReceiveRoute> => { const n = nextIdx++; return { address: await A.receiveAddress(n), collect: () => A.collectReceived(n) }; };
  const plan = { fallbackTo: (n: Hex) => A.receiveAddress(fallbackIndex(n)) };
  const step = (s: string) => log("   ", s);

  log("1 · A KNTQ-paired launch, no first buy, 10 billion supply");
  const k = await launchFromMine(core, { name: "Kinetiq Pair Test", symbol: "KPT", choice: kntq.choice, devBuy: 0n, supply: 10_000_000_000n, split: { creator: 10_000, holders: 0 } }, plan, step);
  const ki = await tokenInfo(pub, k.token);
  check(ki.quote.toLowerCase() === kntq.quote.toLowerCase(), `KPT pairs with KNTQ (${ki.quote.slice(0, 10)}…)`);
  check(near(await pub.readContract({ address: k.token, abi: TOKEN, functionName: "totalSupply" }), 10_000_000_000n * 10n ** 18n), "KPT's supply is 10 billion, as chosen");
  check((await pub.readContract({ address: k.token, abi: TOKEN, functionName: "creator" })).toLowerCase() === k.seat.account.toLowerCase(), "the mine is KPT's creator");
  let refused = "";
  await hypeRoute(pub, ki).catch((e) => (refused = (e as Error).message));
  check(/can't be bought with HYPE/.test(refused), `a private buy of a KNTQ-paired token is refused up front: "${refused}"`);

  log("2 · A MONTRA-paired launch with no first buy; a first buy in MONTRA is refused before any money moves");
  let refusedBuy = "";
  await launchFromMine(core, { name: "x", symbol: "X", choice: montra.choice, devBuy: parseEther("0.2"), split: { creator: 10_000, holders: 0 } }, plan, step).catch((e) => (refusedBuy = (e as Error).message));
  check(/launch without one/.test(refusedBuy), `refused: "${refusedBuy}"`);
  const m = await launchFromMine(core, { name: "Montra Pair Test", symbol: "MPT", choice: montra.choice, devBuy: 0n, supply: 1_000_000_000_000n, split: { creator: 5_000, holders: 5_000 } }, plan, step);
  const mi = await tokenInfo(pub, m.token);
  check(mi.quote.toLowerCase() === montra.quote.toLowerCase(), `MPT pairs with MONTRA (${mi.quote.slice(0, 10)}…)`);
  check(near(await pub.readContract({ address: m.token, abi: TOKEN, functionName: "totalSupply" }), 10n ** 12n * 10n ** 18n), "MPT's supply is one trillion, as chosen");
  check(m.recipient.toLowerCase() !== m.seat.account.toLowerCase(), `half its fees to holders: the fee recipient is a splitter ${m.recipient.slice(0, 10)}…`);

  log("3 · A HYPE-paired launch with a first buy, then a private buy and sale of it");
  const hypeRow = rows.find((r) => r.quoteSymbol === "HYPE" && r.totalFeePips === 30_000 && r.earlyBuyFeeWindow === 0)!;
  const t = await launchFromMine(core, { name: "Hype Pair Test", symbol: "HPT", choice: hypeRow.choice, devBuy: parseEther("0.2"), supply: 100_000_000_000n, split: { creator: 10_000, holders: 0 } }, plan, step);
  check((await holdingView(pub, { seat: t.seat, token: t.token })).balance > 0n && near(await pub.readContract({ address: t.token, abi: TOKEN, functionName: "totalSupply" }), 10n ** 11n * 10n ** 18n), "HPT: 3% fee row, 100 billion supply, and the mine holds its first buy");
  const before = await privateHype();
  const h = await buyPrivately(core, t.token, parseEther("0.3"), plan, {}, step);
  const hv = await holdingView(pub, h);
  check(hv.balance > 0n, `the holding seat ${h.seat.account.slice(0, 10)}… holds ${formatEther(hv.balance)} HPT`);
  const sold = await sellPrivately(core, h, viaReceive, {}, step);
  const after = await privateHype();
  check(sold.hypeOut > parseEther("0.25"), `sold back for ${formatEther(sold.hypeOut)} HYPE`);
  check(after > before - parseEther("0.1"), `Alice's private HYPE ${formatEther(before)} → ${formatEther(after)}`);

  const txs = await Promise.all(sent.map((x) => pub.getTransaction({ hash: x })));
  check(txs.every((t) => t.from.toLowerCase() === relayer.account.address.toLowerCase()), `all ${txs.length} private transactions were sent by the relay`);
  check(txs.every((t) => !t.input.toLowerCase().includes(alice.account.address.slice(2).toLowerCase())), "Alice's wallet address is in none of their calldata");
  void ABI;
} catch (e) {
  failures++;
  console.error(e);
} finally {
  node.kill();
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}
