/**
 * Review PoC: where Montra's seed-fee harvest ("quoteToCreator") goes for a launcher-made pool (port 8621).
 *   NODE_USE_ENV_PROXY=1 npx tsx test/.review-launch/poc-harvest.fork.ts
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createPublicClient, createWalletClient, formatEther, http, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { elysium } from "@cloakely/sdk";
import { ELYSIUM_RPC, HYPE } from "../../projects/eloscape/src/index.js";
import { ABI, FEE_BOX_ABI, LAUNCHER_ABI, boxRoute, builderSuffix, deployLauncher, launchParams, launchRows, montraAddresses, tokenInfo } from "../../projects/montra/src/index.js";

const PORT = Number(process.env.PORT ?? 8621);
const RPC = `http://127.0.0.1:${PORT}`;
const ROOT = join(import.meta.dirname, "..", "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}
const node = spawn(join(ROOT, "node_modules", ".bin", "hardhat"), ["--config", join(ROOT, "test", "hardhat.fork.config.ts"), "node", "--port", String(PORT)], { cwd: ROOT, stdio: "ignore", env: { ...process.env, FORK_URL: process.env.FORK_URL ?? ELYSIUM_RPC } });
process.on("exit", () => node.kill());
for (let i = 0; ; i++) { try { await rpc("eth_chainId"); break; } catch { if (i > 900) throw new Error("fork did not start"); await sleep(100); } }
const chain = { ...elysium, rpcUrls: { default: { http: [RPC] } } };
const T = http(RPC, { timeout: 300_000, retryCount: 2 });
const pub = createPublicClient({ chain, transport: T, pollingInterval: 250 }) as PublicClient;
const W = (k: Hex) => createWalletClient({ chain, account: privateKeyToAccount(k), transport: T });
const user = W(generatePrivateKey()), deployer = W(generatePrivateKey()), bob = W(generatePrivateKey());
for (const w of [user, deployer, bob]) await rpc("hardhat_setBalance", [w.account.address, toHex(parseEther("100000"))]);
const wait = async (h: Hex) => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== "success") throw new Error(`reverted ${h}`); return r; };
const out = (...a: unknown[]) => console.log(...a);

const addrs = await montraAddresses(pub);
const rows = await launchRows(pub);
const row = rows.find((r) => r.quote.toLowerCase() === HYPE && r.earlyBuyFeeWindow === 0) ?? rows.find((r) => r.quote.toLowerCase() === HYPE)!;
const launcher = await deployLauncher(deployer as never, pub);
const ctl = privateKeyToAccount(generatePrivateKey()).address;
const dest = privateKeyToAccount(generatePrivateKey()).address;
const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
const box = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "predictBox", args: [ctl, salt] })) as Address;
const params = launchParams(boxRoute(box, { creator: 10_000, holders: 0 }), { name: "Harv", symbol: "HARV", choice: row.choice, devBuy: 0n, split: { creator: 10_000, holders: 0 } } as never, salt);
const rc = await wait(await user.writeContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "launchDirect", args: [params, row.choice, { controller: ctl, destination: dest }, builderSuffix()], value: 0n, gas: 4_000_000n } as never));
const ev = (await pub.getContractEvents({ address: launcher, abi: LAUNCHER_ABI, eventName: "Launched", fromBlock: rc.blockNumber })) as unknown as { args: { token: Address } }[];
const token = ev[0].args.token;
const info = await tokenInfo(pub, token);
const view = async () => {
  const cfg = (await pub.readContract({ address: info.hook, abi: ABI.hook, functionName: "poolConfig", args: [info.poolId] })) as { stage: number; liquiditySealed: boolean; lpHeldSeconds: number; lpCrossedAt: number };
  const [grad, lp, harv] = await Promise.all([
    pub.readContract({ address: addrs.lens, abi: ABI.lens, functionName: "graduationProgress", args: [info.hook, info.poolId] }),
    pub.readContract({ address: addrs.lens, abi: ABI.lens, functionName: "lpLineProgress", args: [info.hook, info.poolId] }),
    pub.readContract({ address: addrs.lens, abi: ABI.lens, functionName: "seedHarvestable", args: [info.hook, info.poolId] }),
  ]);
  return `stage ${cfg.stage} sealed ${cfg.liquiditySealed} lpCrossedAt ${cfg.lpCrossedAt} held ${cfg.lpHeldSeconds}s grad ${grad} lp ${lp} harvestable ${harv}`;
};
const buy = async (amt: bigint) => wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: info.buyZeroForOne, amountIn: amt, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: amt, gas: 3_000_000n } as never));
const sellPart = async (bps: bigint) => {
  const b = (await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [bob.account.address] })) as bigint;
  const s = (b * bps) / 10_000n;
  await wait(await bob.writeContract({ address: token, abi: ABI.token, functionName: "approve", args: [addrs.router, s] } as never));
  await wait(await bob.writeContract({ address: addrs.router, abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: !info.buyZeroForOne, amountIn: s, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], gas: 3_000_000n } as never));
};
out("launched", token, await view());
for (const amt of [100n, 300n, 1000n, 3000n, 10000n]) {
  try { await buy(parseEther(String(amt))); } catch (e) { out("buy failed", amt, (e as Error).message.split("\n")[0]); }
  out(`after buying ${amt}:`, await view());
}
await rpc("evm_increaseTime", [7 * 86400]); await rpc("evm_mine");
try { await buy(parseEther("10")); await sellPart(3000n); await buy(parseEther("10")); } catch (e) { out("trade failed", (e as Error).message.split("\n")[0]); }
out("after a week + trades:", await view());
const lB = await pub.getBalance({ address: launcher }), bB = await pub.getBalance({ address: box });
const lT = (await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [launcher] })) as bigint;
try {
  const h = await bob.writeContract({ address: info.hook, abi: ABI.hook, functionName: "harvestSeed", args: [info.poolId], gas: 3_000_000n } as never);
  const r = await pub.waitForTransactionReceipt({ hash: h });
  out("harvestSeed status:", r.status);
  for (const l of r.logs) if (l.address.toLowerCase() === info.hook.toLowerCase()) out("  hook log topics0", l.topics[0], "data", l.data.slice(0, 200));
} catch (e) { out("harvestSeed threw", (e as Error).message.split("\n").slice(0, 3).join(" | ")); }
out(`launcher HYPE ${formatEther(lB)} -> ${formatEther(await pub.getBalance({ address: launcher }))}; box HYPE ${formatEther(bB)} -> ${formatEther(await pub.getBalance({ address: box }))}; launcher token ${lT} -> ${await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [launcher] })}`);
out("creatorClaimable now:", await pub.readContract({ address: addrs.lens, abi: ABI.lens, functionName: "creatorClaimable", args: [info.hook, info.poolId] }));
const before = await pub.getBalance({ address: dest });
await wait(await bob.writeContract({ address: box, abi: FEE_BOX_ABI, functionName: "claim" } as never));
out("box.claim() delivered to destination:", formatEther((await pub.getBalance({ address: dest })) - before), "HYPE");
out("box holds launched token:", await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [box] }), " tab(poolId):", await pub.readContract({ address: info.hook, abi: ABI.hook, functionName: "tab", args: [info.poolId] }), " creatorTabTotal(HYPE):", await pub.readContract({ address: info.hook, abi: ABI.hook, functionName: "creatorTabTotal", args: ["0x0000000000000000000000000000000000000000"] }));
process.exit(0);
