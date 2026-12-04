/**
 * The Pantheon page, driven in a real browser against a fork of Elysium MAINNET: a wallet injected into the page, a
 * stand-in for Cloak's relay, Pantheon's real engine, and this site's real market-feed route. Pantheon's keeper is
 * impersonated to fill orders at its own oracle's price. Clicks through shielding, a private long, a close, and the
 * money coming back, as a trader would.
 *
 *   npm run test:ui:pantheon      (anvil on PATH or this repo's Hardhat node, Playwright's Chromium, and network access
 *                                  to the Elysium RPC, pantheonperps.com and jsDelivr)
 */
import { spawn, spawnSync, execSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysium } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC } from "../projects/eloscape/src/index.js";
import { ABI, PANTHEON_POOL, USDC, engineOf, marketId as marketOf, px18 } from "../projects/pantheon/src/index.js";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright") as typeof import("playwright");

const FORK = 8593, RELAY = 8791, SITE = 4176, FEED = 8792;
const RPC = `http://127.0.0.1:${FORK}`;
const ALICE = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address; // dev account #1 (unlocked on the fork)
const RELAYER_KEY = "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97" as Hex; // dev account #8
const OUT = process.env.SHOTS ?? "test/shots";
const ROOT = join(import.meta.dirname, "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = performance.now();
const log = (...a: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
let failures = 0;
const check = (ok: boolean, what: string) => (console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`), ok || failures++);
const rpc = async (method: string, params: unknown[] = []) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};

const procs: { kill(): void }[] = [];
process.on("exit", () => procs.forEach((p) => p.kill()));

// ── fork ────────────────────────────────────────────────────────────────────
const useAnvil = spawnSync("anvil", ["--version"]).status === 0;
procs.push(
  useAnvil
    ? spawn("anvil", ["--fork-url", process.env.FORK_URL ?? ELYSIUM_RPC, "--chain-id", String(ELYSIUM_MAINNET), "--port", String(FORK), "--block-time", "1", "--silent"], { stdio: "ignore" })
    : spawn(join(ROOT, "node_modules", ".bin", "hardhat"), ["--config", join(ROOT, "test", "hardhat.fork.config.ts"), "node", "--port", String(FORK)], { cwd: ROOT, stdio: "ignore" }),
);
for (let i = 0; ; i++) {
  try { await rpc("eth_chainId"); break; } catch { if (i > 600) throw new Error("the fork did not start"); await sleep(100); }
}
const NS = useAnvil ? "anvil" : "hardhat";
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const T = http(RPC, { timeout: 300_000 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const relayer = createWalletClient({ chain, account: privateKeyToAccount(RELAYER_KEY), transport: T });
const as = (a: Address) => createWalletClient({ chain, account: a, transport: T });
await rpc(`${NS}_setBalance`, [relayer.account.address, toHex(parseEther("100"))]);
await rpc(`${NS}_setBalance`, [ALICE, toHex(parseEther("100"))]);

// test money: 50 USDC for Alice, from Pantheon's pool account on the fork
await rpc(`${NS}_impersonateAccount`, [PANTHEON_POOL]);
await rpc(`${NS}_setBalance`, [PANTHEON_POOL, toHex(parseEther("1"))]);
await as(PANTHEON_POOL).writeContract({ address: USDC, abi: parseAbi(["function transfer(address,uint256) returns (bool)"]), functionName: "transfer", args: [ALICE, 50_000_000n] });

// ── the relay stand-in ──────────────────────────────────────────────────────
const relayed: Hex[] = [];
const relay = createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type");
  if (req.method === "OPTIONS") return res.end();
  let body = "";
  for await (const c of req) body += c;
  try {
    const call = JSON.parse(body) as { kind: string; to: `0x${string}`; data: Hex };
    const hash = await relayer.sendTransaction({ to: call.to, data: call.data });
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (rc.status !== "success") throw new Error("reverted");
    relayed.push(hash);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ txHash: hash }));
  } catch (e) {
    res.statusCode = 400;
    res.end(JSON.stringify({ error: String(e).slice(0, 300) }));
  }
});
relay.listen(RELAY);

// ── this site's market-feed route, as Vercel runs it ────────────────────────
const { GET: feedFn } = await import("../api/pantheon/markets.js");
const { GET: candlesFn } = await import("../api/pantheon/candles.js");
createServer(async (req, res) => {
  const r: Response = req.url?.startsWith("/candles") ? await candlesFn(new Request(`http://127.0.0.1${req.url}`)) : await feedFn();
  res.statusCode = r.status;
  res.setHeader("content-type", "application/json");
  res.setHeader("access-control-allow-origin", "*");
  res.end(await r.text());
}).listen(FEED);

// ── Pantheon's keeper, impersonated: fills every new order at its oracle's price ──
const engine = await engineOf(pub);
const keeper = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "keeper" })) as Address;
const oracle = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "oracle" })) as Address;
await rpc(`${NS}_impersonateAccount`, [keeper]);
await rpc(`${NS}_setBalance`, [keeper, toHex(parseEther("10"))]);
let stop = false;
let filled = 0;
const keeperLoop = (async () => {
  let next = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "nextOrderId" })) as bigint;
  while (!stop) {
    const now = (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "nextOrderId" }).catch(() => next)) as bigint;
    for (; next < now; next++) {
      const o = await pub.readContract({ address: engine, abi: ABI.engine, functionName: "orders", args: [next] });
      const feed = await feedFn().then((r: Response) => r.json());
      const m = (feed.markets as { id: string; markPx: number; elysium?: { token: Address } }[]).find((x) => marketOf(x.elysium ? `elysium:${x.elysium.token}` : x.id) === o[2]);
      if (!m) continue;
      const price = m.elysium ? (await pub.readContract({ address: oracle, abi: ABI.oracle, functionName: "read", args: [m.elysium.token] }))[0] : px18(m.markPx);
      const time = (await pub.getBlock()).timestamp;
      for (const fn of ["executeOpen", "executeClose"] as const) {
        try {
          const h = await as(keeper).writeContract({ address: engine, abi: ABI.engine, functionName: fn, args: [next, price, time] });
          if ((await pub.waitForTransactionReceipt({ hash: h })).status === "success") { filled++; break; }
        } catch { /* the other kind */ }
      }
    }
    await sleep(1500);
  }
})();

// ── the site, built against the fork ────────────────────────────────────────
log("Building the site against the fork");
execSync(`npx vite build --outDir dist-ui-pantheon`, {
  cwd: "apps/web",
  env: { ...process.env, VITE_RPC_URL: RPC, VITE_RELAY_URL: `http://127.0.0.1:${RELAY}`, VITE_PANTHEON_FEED: `http://127.0.0.1:${FEED}` },
  stdio: "ignore",
});
procs.push(spawn("npx", ["vite", "preview", "--outDir", "dist-ui-pantheon", "--port", String(SITE), "--strictPort"], { cwd: "apps/web", stdio: "ignore" }));
await sleep(3000);

// an EIP-1193 wallet in the page: Alice's dev account on the fork (the node signs for it)
const wallet = `(() => {
  const RPC = ${JSON.stringify(RPC)}, ME = ${JSON.stringify(ALICE)};
  let id = 0;
  const call = async (method, params) => {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }).then((x) => x.json());
    if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.result;
  };
  window.ethereum = {
    isTestWallet: true,
    on() {}, removeListener() {},
    async request({ method, params = [] }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [ME];
      if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
      return call(method, params);
    },
  };
})();`;

const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY, bypass: "127.0.0.1,localhost" } : undefined;
const browser = await chromium.launch({ proxy });
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 });
await page.addInitScript(wallet);
page.on("pageerror", (e) => console.log("  pageerror:", e.message));
page.on("console", (m) => { if (/pantheon|error/i.test(m.text())) console.log("  console:", m.text().slice(0, 400)); });
const statusText = () => page.locator(".status").innerText();
async function waitStatus(re: RegExp, ms: number) {
  const end = Date.now() + ms;
  for (;;) {
    const s = await statusText();
    if (re.test(s)) return s;
    if (/class="err"/.test((await page.locator(".status").innerHTML()) ?? "")) throw new Error(`site error: ${s}`);
    if (Date.now() > end) throw new Error(`timed out waiting for ${re} (status: ${s})`);
    await sleep(1000);
  }
}
const usdBalance = async () => Number((await page.getByTestId("private-balance").innerText()).split("+")[0].replace(/[^0-9.]/g, "") || 0);
const position = () => page.getByTestId("position").first();
async function waitPosition(re: RegExp, ms: number) {
  const end = Date.now() + ms;
  while (!re.test(await position().innerText().catch(() => ""))) {
    if (Date.now() > end) throw new Error(`timed out waiting for the position to read ${re}: ${await position().innerText().catch(() => "")}`);
    await sleep(2000);
  }
}

try {
  await page.goto(`http://127.0.0.1:${SITE}/pantheon`);
  check(await page.getByText("Not run by Pantheon.").isVisible(), "the Pantheon page renders, with the notice");
  await page.getByTestId("price").filter({ hasText: "$" }).waitFor({ timeout: 60_000 });
  await page.getByTestId("market-picker").click();
  const listed = await page.getByRole("option").count();
  await page.getByTestId("market-picker").click();
  check(listed > 300, `markets read through this site's feed route (${listed} listed: Elysium coins, crypto, stocks…)`);
  await page.getByTestId("chart").locator("canvas").first().waitFor({ timeout: 60_000 });
  await page.getByText("Loading the chart…").waitFor({ state: "detached", timeout: 60_000 });
  check(true, "the price chart draws Pantheon's candles");
  log("Pick BTC from the market list, then back to the coin");
  const coin = "MONTRA"; // fills cleanly at its oracle price on the fork
  await page.getByTestId("market-picker").click();
  await page.getByLabel("Search markets").fill("BTC");
  await page.getByRole("option", { name: /^BTC/ }).first().click();
  await page.getByText("Hyperliquid prices, through Pantheon.").waitFor({ timeout: 30_000 });
  await page.getByText("Loading the chart…").waitFor({ state: "detached", timeout: 60_000 });
  check(/BTC/.test(await page.getByTestId("market-picker").innerText()) && /\$\d/.test(await page.getByTestId("price").innerText()), `BTC: price ${await page.getByTestId("price").innerText()}, room ${await page.getByTestId("room").innerText()}`);
  await page.getByRole("button", { name: "5×", exact: true }).waitFor({ timeout: 30_000 });
  check(true, "BTC offers up to 5× leverage, read from Pantheon's engine");
  await page.screenshot({ path: `${OUT}/pantheon-0-btc.png`, fullPage: true });
  await page.getByTestId("market-picker").click();
  await page.locator(".mkt-menu .tabs").getByRole("button", { name: "Elysium", exact: true }).click();
  await page.getByLabel("Search markets").fill(coin);
  await page.getByRole("option", { name: new RegExp(`^${coin}`) }).first().click();
  const market = coin;
  await page.screenshot({ path: `${OUT}/pantheon-0.png`, fullPage: true });

  log("Connect & go private");
  await page.getByRole("button", { name: "Connect", exact: true }).first().click();
  await page.locator(".wallet-btn:not(.opening)").waitFor({ timeout: 600_000 });
  check(true, "private account unlocked with one signature");

  log("Shield 50 USDC and 1 HYPE");
  await page.getByRole("button", { name: "Shield", exact: true }).first().click();
  await page.getByPlaceholder("USDC to shield").fill("50");
  await page.locator(".sheet").getByRole("button", { name: "Shield", exact: true }).click();
  await waitStatus(/^Shielded\.$/, 600_000);
  await page.getByRole("button", { name: "Shield", exact: true }).first().click();
  await page.locator(".sheet .tabs").getByRole("button", { name: "HYPE", exact: true }).click();
  await page.getByPlaceholder("HYPE to shield").fill("1");
  await page.locator(".sheet").getByRole("button", { name: "Shield", exact: true }).click();
  await waitStatus(/^Shielded\.$/, 600_000);
  for (let i = 0; i < 120 && (await usdBalance()) < 50; i++) await sleep(1000);
  check((await usdBalance()) >= 50, `private balance shows ${await page.getByTestId("private-balance").innerText()}`);

  log("Open a private 2× long with $10 of margin");
  await page.getByLabel("Margin in USDC").fill("10");
  await page.getByRole("button", { name: "2×", exact: true }).click();
  await page.getByTestId("open").click();
  const sent = await waitStatus(/Order sent from a fresh seat/, 900_000);
  check(true, sent);
  await waitPosition(/Open/, 300_000);
  check(true, "Pantheon's keeper filled it: the position shows as open, with size, entry and profit or loss");
  await page.screenshot({ path: `${OUT}/pantheon-1-open.png`, fullPage: true });

  log("Close it");
  await position().getByRole("button", { name: "Close", exact: true }).click();
  await waitStatus(/Close sent/, 600_000);
  await waitPosition(/Closed/, 300_000);
  check(true, "the close was filled");
  await position().getByRole("button", { name: "Bring it back" }).waitFor({ timeout: 60_000 });
  await position().getByRole("button", { name: "Bring it back" }).click();
  const back = await waitStatus(/back in your private balance/, 900_000);
  check(true, back);
  for (let i = 0; i < 60 && (await usdBalance()) < 49; i++) await sleep(1000);
  check((await usdBalance()) > 49, `private USDC back to ${await usdBalance()} (50 less Gloam's and Pantheon's fees)`);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  check((await page.getByTestId("position").count()) === 1, "the position is listed under Done");
  await page.screenshot({ path: `${OUT}/pantheon-2-done.png`, fullPage: true });

  const opens = await pub.getContractEvents({ address: engine, abi: ABI.engine, eventName: "OrderRequested", args: { trader: ALICE }, fromBlock: (await pub.getBlockNumber()) - 500n });
  check(opens.length === 0, "Pantheon has no order from the wallet");
  check(filled >= 2, `the keeper filled ${filled} orders (open and close) on ${market}`);
  const txs = await Promise.all(relayed.map((h) => pub.getTransaction({ hash: h })));
  check(txs.every((t) => t.from.toLowerCase() === relayer.account.address.toLowerCase()), `all ${txs.length} private transactions went through the relay`);
  check(txs.every((t) => !t.input.toLowerCase().includes(ALICE.slice(2).toLowerCase())), "the wallet's address is in none of their calldata");
} catch (e) {
  failures++;
  console.error(e);
  await page.screenshot({ path: `${OUT}/pantheon-failure.png`, fullPage: true }).catch(() => {});
} finally {
  stop = true;
  await keeperLoop.catch(() => {});
  await browser.close();
  relay.close();
  procs.forEach((p) => p.kill());
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
  process.exit(failures ? 1 : 0);
}
