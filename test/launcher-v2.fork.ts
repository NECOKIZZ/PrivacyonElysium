/**
 * Launcher v2 on a fork of Elysium mainnet: one CloakLauncher, launchpad adapters ("pads") for Montra and Ascend
 * listed at deployment, and Kalos listed afterwards through the public 48-hour queue, as it will be on mainnet.
 *
 * Every launch is sent by a launch address of its own; the fee box is the creator-fee recipient. Each launch is traded
 * by a stranger and its fees claimed into the box's destination: HYPE pairings (Montra, Ascend's WHYPE, Kalos) and a
 * token pairing (Ascend's USDC). Also checked: copying a launch makes a different box (no squatting), anyone's
 * Launched event names its real sender (no spoofing that recovery would believe), pads keep nothing, only the
 * launcher can drive a pad or a box, and a pad can't be added early.
 *
 *   node scripts/build-launch.mjs && npm run test:launch
 */
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  concat, createPublicClient, encodeFunctionData, createWalletClient, decodeAbiParameters, decodeEventLog, encodeAbiParameters, formatEther, formatUnits, http, keccak256, parseAbi,
  parseAbiParameters, parseEther, toHex, zeroAddress, type Abi, type Address, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { elysium } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, PRIVACY } from "../projects/eloscape/src/index.js";
import { ABI as MONTRA, builderSuffix, launchParams, launchRows, montraAddresses, tokenInfo } from "../projects/montra/src/index.js";
import { ascendMarket, deployRouter, orderFor, swapCall, type Market } from "../projects/trade/src/index.js";
import build from "../projects/launch/src/contracts.json";
import { ASCEND as PAD_ASCEND } from "../projects/launch/src/pads/ascend.js";

const C = build as unknown as Record<string, { abi: Abi; bytecode: Hex }>;
const MONTRA_REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7" as Address;
const ASCEND = {
  launchpad: "0xe0def4221b9840a610d4e7d55812a79a6431a8ec" as Address,
  factory: "0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19" as Address,
  whype: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address,
  sampleTx: "0x456a984bdfb9fa55d76fed8917f7e6517d04679176c31f250e095dd48dc78270" as Hex,
};
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
const KALOS = { factory: "0x1331Ede3432dD5E71a0E84921541951624Bad62E" as Address, hook: "0x9Ab821DF794d93F985bbA88691684EC4234B65CF" as Address };
const ASCEND_PARAMS = "(string name,string symbol,address quote,uint256 devBuyQuote,uint256 minDevOut,bytes32 salt,address creator,uint24 fee,uint24 builderFee)";
const ASCEND_ARGS = parseAbiParameters(`${ASCEND_PARAMS} p, address a1, address a2, uint256 w3, uint256 w4, address ruleSet, int24 startTick`);
const ASCEND_PAD_PARAMS = parseAbiParameters(`${ASCEND_PARAMS} p, uint256 w3, uint256 w4, address ruleSet, int24 startTick, bytes suffix`);
const KALOS_P =
  "(string name,string symbol,string metadataURI,bytes32 salt,(uint256 chainId,uint256 amount,address pair,uint256 openMarketCap)[] shares,uint256 creatorBuyIn,uint256 creatorMinOut,(uint8 tier,uint24 initialFee,uint24 antiSnipeFee,uint16 antiSnipeSeconds,address[] recipients,uint16[] shares) terms,uint8 coinVariant,address[] excluded,bool contractRecipients)";
const KALOS_HOOK = parseAbi(["function owed(bytes32 id, uint256 slot) view returns (uint256)", "function recipientOf(bytes32 id, uint256 slot) view returns (address)"]);
const MONTRA_PAD_PARAMS = [
  {
    type: "tuple", components: [
      { name: "name", type: "string" }, { name: "symbol", type: "string" }, { name: "metadataURI", type: "string" },
      { name: "profile", type: "tuple", components: [{ name: "logo", type: "string" }, { name: "description", type: "string" }, { name: "socials", type: "tuple", components: ["telegram", "twitter", "discord", "website", "extra"].map((n) => ({ name: n, type: "string" })) }] },
      { name: "configId", type: "uint256" }, { name: "supply", type: "uint256" }, { name: "salt", type: "bytes32" }, { name: "feeRecipients", type: "address[]" }, { name: "feeShares", type: "uint16[]" },
      { name: "firstBuyAmount", type: "uint256" }, { name: "firstBuyMinOut", type: "uint256" },
      { name: "permit", type: "tuple", components: [{ name: "deadline", type: "uint256" }, { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" }] },
    ],
  },
  {
    type: "tuple", components: [
      { name: "quote", type: "address" }, { name: "epoch", type: "uint8" }, { name: "shape", type: "uint8" }, { name: "tier", type: "uint8" }, { name: "window", type: "uint8" },
      { name: "openTick", type: "int24" }, { name: "slackTicks", type: "uint24" }, { name: "ext", type: "bytes32" },
    ],
  },
  { type: "bytes" },
] as const;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);

const PORT = 8611;
const RPC = `http://127.0.0.1:${PORT}`;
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
type Wallet = ReturnType<typeof W>;
const [admin, bob, stranger] = [W(generatePrivateKey()), W(generatePrivateKey()), W(generatePrivateKey())];
for (const w of [admin, bob, stranger]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("10000"))]);
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const bal = (token: Address, who: Address) => (token === zeroAddress ? pub.getBalance({ address: who }) : (pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>));
const reverts = async (p: Promise<unknown>, re?: RegExp) => {
  try { await p; return false; } catch (e) { return re ? re.test(String((e as Error).message ?? e)) : true; }
};
const deploy = async (name: string, args: unknown[] = []) => (await wait(await admin.deployContract({ abi: C[name].abi, bytecode: C[name].bytecode, args } as never))).contractAddress as Address;
const later = async (s: number) => { await rpc("evm_increaseTime", [s]); await rpc("evm_mine"); };

/** A creator's launch: its own sender (a fresh, funded address), a controller key, a destination. */
async function creator() {
  const dev = W(generatePrivateKey());
  await rpc(`${NS}_setBalance`, [dev.account.address, toHex(parseEther("100"))]);
  return { dev, controller: privateKeyToAccount(generatePrivateKey()), destination: privateKeyToAccount(generatePrivateKey()).address };
}
type Creator = Awaited<ReturnType<typeof creator>>;

try {
  console.log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);

  // ── 1. Deployment: the launcher, then Montra and Ascend listed at once (before the first launch) ──
  console.log("\n1. Deploying the launcher with Montra and Ascend");
  const launcher = await deploy("CloakLauncher", [admin.account.address, PRIVACY.gloamVault]);
  const L = { address: launcher, abi: C.CloakLauncher.abi } as const;
  const montraPad = await deploy("MontraPad", [launcher, MONTRA_REGISTRY]);
  const ascendPad = await deploy("AscendPad", [launcher, ASCEND.factory, ASCEND.launchpad, ASCEND.whype, USDC]);
  const kalosPad = await deploy("KalosPad", [launcher, KALOS.factory]);
  for (const p of [montraPad, ascendPad]) await wait(await admin.writeContract({ ...L, functionName: "queuePad", args: [p] }));
  const count = async () => (await pub.readContract({ ...L, functionName: "padCount" })) as bigint;
  check((await count()) === 2n, "Montra (0) and Ascend (1) are listed at once, before any launch");
  check(await reverts(stranger.writeContract({ ...L, functionName: "queuePad", args: [kalosPad] })), "only the admin can queue a launchpad");
  // nobody can launch before the admin opens the launcher, so nobody can push a pad of the setup into the queue
  check(await reverts(stranger.writeContract({ ...L, functionName: "launch", args: [0n, "0x", { controller: stranger.account.address, destination: stranger.account.address }, toHex(1n, { size: 32 }), zeroAddress], gas: 3_000_000n } as never)), "no launch before the launcher is opened");
  check(await reverts(stranger.writeContract({ ...L, functionName: "open" })), "only the admin opens it");
  await wait(await admin.writeContract({ ...L, functionName: "open" }));
  check((await pub.readContract({ ...L, functionName: "opened" })) === true, "the admin opens it once both pads are listed");
  check(await reverts(admin.writeContract({ ...L, functionName: "open" })), "it opens once");
  const impl = (await pub.readContract({ ...L, functionName: "boxImplementation" })) as Address;
  check(await reverts(stranger.writeContract({ address: impl, abi: C.CloakLaunchBox.abi, functionName: "initialize", args: [stranger.account.address, stranger.account.address] })), "the box implementation can't be taken over");

  type Done = { token: Address; poolId: Hex; box: Address; sender: Address; controller: Address; padId: bigint; tx: Hex };
  async function launch(c: Creator, padId: number, params: Hex, value: bigint, salt: Hex = toHex(crypto.getRandomValues(new Uint8Array(32))), from: Wallet = c.dev): Promise<Done> {
    const tx = await from.writeContract({ ...L, functionName: "launch", args: [BigInt(padId), params, { controller: c.controller.address, destination: c.destination }, salt, zeroAddress], value, gas: 12_000_000n } as never);
    const rc = await wait(tx);
    note(`launch gas ${rc.gasUsed}`);
    for (const l of rc.logs) {
      if (l.address.toLowerCase() !== launcher.toLowerCase()) continue;
      const e = decodeEventLog({ abi: C.CloakLauncher.abi, data: l.data, topics: l.topics }) as { eventName: string; args: Record<string, unknown> };
      if (e.eventName === "Launched") return { token: e.args.token as Address, poolId: e.args.poolId as Hex, box: e.args.box as Address, sender: e.args.sender as Address, controller: e.args.controller as Address, padId: e.args.padId as bigint, tx };
    }
    throw new Error("no Launched event");
  }
  const predict = (c: Creator, salt: Hex, sender = c.dev.account.address) => pub.readContract({ ...L, functionName: "predictBox", args: [c.controller.address, sender, salt] }) as Promise<Address>;
  async function padsKeepNothing(token: Address, what: string) {
    let left = 0n;
    for (const p of [montraPad, ascendPad, kalosPad, launcher]) for (const a of [zeroAddress, token, ASCEND.whype, USDC]) left += await bal(a, p);
    check(left === 0n, `${what}: the launcher and pads keep nothing (HYPE, WHYPE, USDC, the token)`);
  }
  async function claimBy(box: Address, feeAsset: Address, dest: Address, what: string) {
    const before = await bal(feeAsset, dest);
    await wait(await stranger.writeContract({ address: box, abi: C.CloakLaunchBox.abi, functionName: "claim", gas: 3_000_000n } as never));
    const got = (await bal(feeAsset, dest)) - before;
    note(`${what}: ${feeAsset === zeroAddress ? `${formatEther(got)} HYPE` : `${formatUnits(got, 6)} USDC`} to the destination`);
    check(got > 0n, `${what}: anyone's claim() brings the creator fees to the destination`);
    let inBox = 0n;
    for (const a of [zeroAddress, ASCEND.whype, USDC]) inBox += await bal(a, box);
    check(inBox === 0n, `${what}: nothing stays in the box`);
    return got;
  }

  // ── 2. Montra, HYPE pairing, with a first buy ──
  console.log("\n2. A private launch on Montra (HYPE, first buy 1 HYPE)");
  const rows = await launchRows(pub);
  const row = rows.find((r) => r.quote === zeroAddress)!;
  const { factory: mFactory } = await montraAddresses(pub);
  const mFee = (await pub.readContract({ address: mFactory, abi: MONTRA.factory, functionName: "launchFee" })) as bigint;
  const m1 = await creator();
  const mSalt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const mBox = await predict(m1, mSalt);
  const firstBuy = parseEther("1");
  const mInput = { name: "Private Montra", symbol: "PMON", choice: row.choice, devBuy: firstBuy, split: { creator: 10_000, holders: 0 } };
  const montraParams = (box: Address, choice = row.choice) =>
    encodeAbiParameters(MONTRA_PAD_PARAMS, [launchParams({ recipients: [box], shares: [10_000] }, { ...mInput, choice }, `0x${"0".repeat(64)}`) as never, choice as never, builderSuffix()]);
  const devBefore = await pub.getBalance({ address: m1.dev.account.address });
  const ml = await launch(m1, 0, montraParams(mBox), mFee + firstBuy + parseEther("0.5"), mSalt);
  check(ml.box === mBox, "the fee box is where predictBox said");
  check(ml.sender.toLowerCase() === m1.dev.account.address.toLowerCase() && ml.controller === m1.controller.address && ml.padId === 0n, "Launched names the sender, the controller and Montra");
  const mInfo = await tokenInfo(pub, ml.token);
  const hookRecipient = (await pub.readContract({ address: mInfo.hook, abi: parseAbi(["function recipientOf(bytes32) view returns (address)"]), functionName: "recipientOf", args: [mInfo.poolId] })) as Address;
  check(hookRecipient === mBox, "Montra's hook pays the creator fees to the box");
  check((await bal(ml.token, m1.dev.account.address)) > 0n, "the first buy's tokens went to the sender");
  const spent = devBefore - (await pub.getBalance({ address: m1.dev.account.address }));
  check(spent < mFee + firstBuy + parseEther("0.05"), `the sender paid the fee and first buy only; the extra 0.5 HYPE came back (${formatEther(spent)} HYPE)`);
  await padsKeepNothing(ml.token, "Montra");
  const { router: mRouter } = await montraAddresses(pub);
  const mBuy = parseEther("20");
  await wait(await bob.writeContract({ address: mRouter, abi: MONTRA.router, functionName: "swapExactIn", args: [{ key: mInfo.key, zeroForOne: mInfo.buyZeroForOne, amountIn: mBuy, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: mBuy }));
  const mGot = await bal(ml.token, bob.account.address);
  await wait(await bob.writeContract({ address: ml.token, abi: ERC20, functionName: "approve", args: [mRouter, mGot] }));
  await wait(await bob.writeContract({ address: mRouter, abi: MONTRA.router, functionName: "swapExactIn", args: [{ key: mInfo.key, zeroForOne: !mInfo.buyZeroForOne, amountIn: mGot, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }] }));
  const est = await pub.estimateGas({ account: stranger.account.address, to: mBox, data: encodeFunctionData({ abi: C.CloakLaunchBox.abi, functionName: "claim" }) });
  note(`a claim is estimated at ${est} gas`);
  check(await reverts(stranger.writeContract({ address: mBox, abi: C.CloakLaunchBox.abi, functionName: "claim", gas: est / 2n } as never)), "a claim sent with too little gas fails, rather than skipping Montra's fees");
  await claimBy(mBox, zeroAddress, m1.destination, "Montra");

  // the controller-signed claim with a gas refund
  await wait(await bob.writeContract({ address: mRouter, abi: MONTRA.router, functionName: "swapExactIn", args: [{ key: mInfo.key, zeroForOne: mInfo.buyZeroForOne, amountIn: mBuy, minAmountOut: 0n, recipient: bob.account.address, deadline: 2n ** 40n }], value: mBuy }));
  const BoxC = { address: mBox, abi: C.CloakLaunchBox.abi } as const;
  const deadline = (await pub.getBlock()).timestamp + 3600n;
  const refund = parseEther("0.0001");
  const sign = (refundTo: Address, nonce: bigint, who = m1.controller) => who.signTypedData({
    domain: { name: "CloakLaunchBox", version: "1", chainId: ELYSIUM_MAINNET, verifyingContract: mBox },
    types: { Claim: [{ name: "refund", type: "uint256" }, { name: "refundTo", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Claim", message: { refund, refundTo, nonce, deadline },
  });
  const forged = await sign(m1.dev.account.address, 0n, privateKeyToAccount(generatePrivateKey()));
  check(await reverts(m1.dev.writeContract({ ...BoxC, functionName: "claimWithRefund", args: [refund, m1.dev.account.address, deadline, forged] })), "a claim signed by anyone but the controller is refused");
  check(await reverts(m1.dev.writeContract({ ...BoxC, functionName: "claimWithRefund", args: [refund, zeroAddress, deadline, await sign(zeroAddress, 0n)] })), "a refund must name who it pays (no tx.origin)");
  const destBefore = await bal(zeroAddress, m1.destination);
  await wait(await m1.dev.writeContract({ ...BoxC, functionName: "claimWithRefund", args: [refund, m1.dev.account.address, deadline, await sign(m1.dev.account.address, 0n)] }));
  check((await bal(zeroAddress, m1.destination)) > destBefore, "the controller's claim with a gas refund pays the rest to the destination");
  check(await reverts(m1.dev.writeContract({ ...BoxC, functionName: "claimWithRefund", args: [refund, m1.dev.account.address, deadline, await sign(m1.dev.account.address, 0n)] })), "a signed claim can't be replayed");
  check(await reverts(stranger.writeContract({ ...BoxC, functionName: "setPool", args: [stranger.account.address, zeroAddress, zeroAddress, "0x"] })), "only the launcher sets a box's pool, once");

  // ── 3. Copying a launch, and spoofing one ──
  console.log("\n3. Copies and fakes");
  const m2 = await creator();
  const cSalt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const victimBox = await predict(m2, cSalt);
  // the stranger replays m2's exact call (same controller, salt, params naming m2's box) first: it makes a box of its
  // own, which isn't in the fee route, so its launch fails, and m2's launch goes through
  check(await reverts(launch({ ...m2, dev: stranger }, 0, montraParams(victimBox), mFee + parseEther("1.1"), cSalt, stranger)), "a copy of someone's launch sent by another address fails (its box isn't the one the params name)");
  const attackerBox = await predict({ ...m2, destination: stranger.account.address }, cSalt, stranger.account.address);
  check(attackerBox !== victimBox, "the same controller and salt from another sender give a different box: nobody can squat a creator's box");
  const m2l = await launch(m2, 0, montraParams(victimBox), mFee + parseEther("1.1"), cSalt);
  check(m2l.box === victimBox, "the creator's own launch still lands on its box");
  const spoof = await launch({ ...m2, dev: stranger, destination: stranger.account.address }, 0, montraParams(attackerBox), mFee + parseEther("1.1"), cSalt, stranger);
  check(spoof.controller === m2.controller.address && spoof.sender.toLowerCase() === stranger.account.address.toLowerCase(), "a fake launch under someone's controller shows its real sender, so recovery (sender = own launch address) skips it");
  const mine = (await pub.getContractEvents({ ...L, eventName: "Launched", args: { controller: m2.controller.address, sender: m2.dev.account.address } as never, fromBlock: 0n })) as unknown[];
  check(mine.length === 1, "filtering by controller and sender finds the creator's one real launch");
  check(await reverts(stranger.writeContract({ address: montraPad, abi: C.MontraPad.abi, functionName: "launch", args: ["0x", stranger.account.address, stranger.account.address, cSalt] })), "only the launcher can drive a pad");
  check(await reverts(stranger.sendTransaction({ to: montraPad, value: 1n })) && (await reverts(stranger.sendTransaction({ to: launcher, value: 1n }))), "the pads and the launcher refuse stray HYPE");
  check(await reverts(launch(m2, 7, "0x", 0n)), "an unlisted pad id is refused");

  // ── 4. Ascend, WHYPE pairing with a dev buy, and USDC pairing ──
  console.log("\n4. Private launches on Ascend (WHYPE with a first buy, USDC)");
  const sample = await pub.getTransaction({ hash: ASCEND.sampleTx });
  const body = `0x${sample.input.slice(10)}` as Hex;
  // the sample gives the factory's fixed arguments; the opening tick is the one the product sends today (Ascend moves it)
  const [p0, , , w3, w4, ruleSet] = decodeAbiParameters(ASCEND_ARGS, body) as unknown as [Record<string, unknown>, Address, Address, bigint, bigint, Address, number];
  const headLen = (encodeAbiParameters(ASCEND_ARGS, decodeAbiParameters(ASCEND_ARGS, body) as never).length - 2) / 2;
  const aSuffix = `0x${body.slice(2 + headLen * 2)}` as Hex;
  const ascendParams = (quote: Address, devBuy: bigint, tick: number) =>
    encodeAbiParameters(ASCEND_PAD_PARAMS, [
      { name: "Private Ascend", symbol: "PASC", quote, devBuyQuote: devBuy, minDevOut: 0n, salt: `0x${"0".repeat(64)}`, creator: zeroAddress, fee: Number(p0.fee), builderFee: 0 },
      w3, w4, ruleSet, tick, aSuffix,
    ] as never);
  const router = await deployRouter(admin as never, pub);
  async function trade(m: Market, buyIn: bigint, payToken?: Address) {
    const o = orderFor(m, "buy", buyIn, { deadline: 2n ** 40n });
    if (payToken) await wait(await bob.writeContract({ address: payToken, abi: ERC20, functionName: "approve", args: [router, buyIn] }));
    let c = swapCall(o);
    await wait(await bob.sendTransaction({ to: router, data: c.data, value: c.value, gas: 3_000_000n }));
    const got = await bal(m.token, bob.account.address);
    await wait(await bob.writeContract({ address: m.token, abi: ERC20, functionName: "approve", args: [router, got] }));
    c = swapCall(orderFor(m, "sell", got, { deadline: 2n ** 40n }));
    await wait(await bob.sendTransaction({ to: router, data: c.data, value: c.value, gas: 3_000_000n }));
  }
  const a1 = await creator();
  const al = await launch(a1, 1, ascendParams(ASCEND.whype, parseEther("1"), PAD_ASCEND.startTick.whype), parseEther("1.3"));
  check(al.padId === 1n && (await bal(al.token, a1.dev.account.address)) > 0n, "Ascend: launched, and the first buy's tokens went to the sender");
  await padsKeepNothing(al.token, "Ascend WHYPE");
  await trade(await ascendMarket(pub, al.token), parseEther("20"));
  await claimBy(al.box, zeroAddress, a1.destination, "Ascend WHYPE (unwrapped to HYPE)");

  // USDC for the trader, from the vault's own float (it holds USDC)
  await rpc(`${NS}_impersonateAccount`, [PRIVACY.gloamVault]);
  await rpc(`${NS}_setBalance`, [PRIVACY.gloamVault, toHex(parseEther("10"))]);
  const vaultW = createWalletClient({ chain, account: PRIVACY.gloamVault as Address, transport: T });
  const usdcFloat = await bal(USDC, PRIVACY.gloamVault as Address);
  note(`the vault's USDC float: ${formatUnits(usdcFloat, 6)}`);
  await wait(await vaultW.writeContract({ address: USDC, abi: ERC20, functionName: "transfer", args: [bob.account.address, usdcFloat / 2n] } as never));
  const a2 = await creator();
  check(await reverts(launch(a2, 1, ascendParams(USDC, 10n ** 6n, -400600), parseEther("0.1"))), "a USDC pairing can't carry a first buy (the launch is paid in HYPE)");
  const al2 = await launch(a2, 1, ascendParams(USDC, 0n, -400600), 0n);
  await padsKeepNothing(al2.token, "Ascend USDC");
  await trade(await ascendMarket(pub, al2.token), usdcFloat / 2n, USDC);
  await claimBy(al2.box, USDC, a2.destination, "Ascend USDC");

  // ── 5. Kalos, listed after go-live through the public queue ──
  console.log("\n5. Listing Kalos after launches have started (48 hours in public), then a private launch on it");
  await wait(await admin.writeContract({ ...L, functionName: "queuePad", args: [kalosPad] }));
  check((await count()) === 2n, "after the first launch, queuing doesn't list a pad");
  check(await reverts(stranger.writeContract({ ...L, functionName: "addPad", args: [kalosPad] })), "Kalos can't be added before its 48 hours");
  await later(47 * 3600);
  check(await reverts(stranger.writeContract({ ...L, functionName: "addPad", args: [kalosPad] })), "nor at 47 hours");
  await later(3600 + 1);
  await wait(await stranger.writeContract({ ...L, functionName: "addPad", args: [kalosPad] }));
  check((await count()) === 3n, "after 48 hours anyone can add it: Kalos is pad 2");
  check(await reverts(stranger.writeContract({ ...L, functionName: "addPad", args: [kalosPad] })), "a pad is listed once");

  const k1 = await creator();
  const kSalt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const kBox = await predict(k1, kSalt);
  const kalosParams = (box: Address, buyIn: bigint) =>
    encodeAbiParameters(parseAbiParameters(`${KALOS_P} p`), [{
      name: "Private Kalos", symbol: "PKAL", metadataURI: "", salt: `0x${"0".repeat(64)}`,
      shares: [{ chainId: BigInt(ELYSIUM_MAINNET), amount: 10n ** 27n, pair: zeroAddress, openMarketCap: parseEther("55") }],
      creatorBuyIn: buyIn, creatorMinOut: 0n,
      terms: { tier: 0, initialFee: 10_000, antiSnipeFee: 0, antiSnipeSeconds: 0, recipients: [box], shares: [10_000] },
      coinVariant: 0, excluded: [], contractRecipients: false,
    }] as never);
  check(await reverts(launch(k1, 2, kalosParams(privateKeyToAccount(generatePrivateKey()).address, 0n), 0n, kSalt)), "Kalos: a launch whose fee recipients don't include its box is refused");
  const kl = await launch(k1, 2, kalosParams(kBox, parseEther("0.5")), parseEther("0.6"), kSalt);
  check(kl.box === kBox && kl.padId === 2n, "Kalos: launched through the launcher, fees to the predicted box");
  const slot0 = (await pub.readContract({ address: KALOS.hook, abi: KALOS_HOOK, functionName: "recipientOf", args: [kl.poolId, 0n] }).catch(() => zeroAddress)) as Address;
  check(slot0 === kBox, "Kalos's hook has the box in fee slot 0");
  check((await bal(kl.token, k1.dev.account.address)) > 0n, "the first buy's tokens went to the sender");
  await padsKeepNothing(kl.token, "Kalos");
  const [c0, c1] = BigInt(kl.token) < 0n ? [kl.token, zeroAddress] : [zeroAddress, kl.token];
  const kKey = { currency0: c0, currency1: c1, fee: 8_388_608, tickSpacing: 200, hooks: KALOS.hook };
  check(keccak256(encodeAbiParameters(parseAbiParameters("address,address,uint24,int24,address"), [c0, c1, kKey.fee, kKey.tickSpacing, kKey.hooks])) === kl.poolId, "the Kalos pool key (native HYPE, dynamic fee, ticks 200, Kalos's hook) matches its pool id");
  const kMarket = { pad: "montra", token: kl.token, symbol: "PKAL", decimals: 18, pay: zeroAddress, paySymbol: "HYPE", payDecimals: 18, wrapper: zeroAddress, buy: [{ key: kKey, zeroForOne: true }], sell: [{ key: kKey, zeroForOne: false }] } as unknown as Market;
  await trade(kMarket, parseEther("20"));
  const owed = (await pub.readContract({ address: KALOS.hook, abi: KALOS_HOOK, functionName: "owed", args: [kl.poolId, 0n] }).catch(() => -1n)) as bigint;
  note(`Kalos owes the box ${owed >= 0n ? formatEther(owed) : "?"} HYPE`);
  await claimBy(kBox, zeroAddress, k1.destination, "Kalos");

  // ── 6. The admin ──
  console.log("\n6. The admin role");
  const late = await deploy("MontraPad", [launcher, MONTRA_REGISTRY]);
  await wait(await admin.writeContract({ ...L, functionName: "queuePad", args: [late] }));
  await wait(await admin.writeContract({ ...L, functionName: "renounceAdmin" }));
  check(await reverts(admin.writeContract({ ...L, functionName: "queuePad", args: [stranger.account.address] })), "after renouncing, no pad can ever be queued");
  await later(48 * 3600 + 60);
  check(await reverts(stranger.writeContract({ ...L, functionName: "addPad", args: [late] })), "nor added: a pad queued before the admin gave up is never listed, even after its 48 hours");
  check((await bal(zeroAddress, launcher)) === 0n, "the launcher holds no money");
} catch (e) {
  failures++;
  console.error("\nError:", e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
