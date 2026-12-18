/**
 * Phase 1 fork proof (docs/SPEC-PRIVATE-LAUNCHPADS.md, section 9): what Ascend's unverified EscrowFactory and
 * CreatorEscrow actually do, and whether one draft swap contract trades both Ascend and Montra pools directly through
 * Elysium's PoolManager. A probe: it prints what it finds and checks only what the design relies on.
 *
 *   node test/build-drafts.mjs && npm run test:ascend:probe
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient, createWalletClient, decodeAbiParameters, encodeFunctionData, decodeEventLog, encodeAbiParameters, formatEther, http, keccak256, parseAbi, parseAbiItem,
  parseAbiParameters, parseEther, toHex, concat, zeroAddress, type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { GloamPrivate, elysium, walletCoreSubmitter, type GloamCore } from "@cloakely/sdk";
import { ELYSIUM_MAINNET, ELYSIUM_RPC, HYPE, PRIVACY, privacyUnlockConfig } from "../projects/eloscape/src/index.js";
import { openSeat, returnSeat, seatCall } from "../projects/eloscape/src/seat.js";
import { montraTokens, tokenInfo } from "../projects/montra/src/index.js";

const ASCEND = {
  launchpad: "0xe0def4221b9840a610d4e7d55812a79a6431a8ec" as Address,
  factory: "0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19" as Address,
  whype: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address,
  usdc: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address,
  /** a real launch (WHYPE, 3 WHYPE dev buy) whose calldata is the template */
  sampleTx: "0x456a984bdfb9fa55d76fed8917f7e6517d04679176c31f250e095dd48dc78270" as Hex,
};
const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1" as Address;
const LAUNCH_SEL = "0x01c2cec9";
const PARAMS = "(string name,string symbol,address quote,uint256 devBuyQuote,uint256 minDevOut,bytes32 salt,address creator,uint24 fee,uint24 builderFee)";
const LAUNCH_ARGS = parseAbiParameters(`${PARAMS} p, address a1, address a2, uint256 w3, uint256 w4, address ruleSet, int24 startTick`);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"]);
const WRAP = parseAbi(["function deposit() payable", "function withdraw(uint256)"]);
const ESCROW = parseAbi(["function recipient() view returns (address)", "function claimable(address) view returns (uint256)", "function held() view returns (uint256)", "function pending() view returns (uint256)", "function claim(address)", "function settle()", "function token() view returns (address)"]);
const LP = parseAbi(["function collect(bytes32) returns (uint256)", "function poolCreator(bytes32) view returns (address)", "function creatorOwedQuote(bytes32) view returns (uint256)", "function accruedFees(bytes32) view returns (uint256)"]);
const LAUNCHED = parseAbiItem("event Launched(bytes32 indexed poolId, address indexed token, address indexed creator, address quote, uint256 supplySeeded, uint256 devBuyTokens, uint24 fee, uint24 builderFee)");
const INIT = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const drafts = JSON.parse(readFileSync(join(import.meta.dirname, "contracts", "drafts.json"), "utf8"));

const PORT = 8599;
const RPC = `http://127.0.0.1:${PORT}`;
const K = { alice: generatePrivateKey(), keeper: generatePrivateKey(), a: generatePrivateKey(), b: generatePrivateKey(), c: generatePrivateKey(), bob: generatePrivateKey(), stranger: generatePrivateKey() };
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
const alice = W(K.alice), keeper = W(K.keeper), A = W(K.a), B = W(K.b), C = W(K.c), bob = W(K.bob), stranger = W(K.stranger);
for (const w of [alice, keeper, A, B, C, bob, stranger]) await rpc(`${NS}_setBalance`, [w.account.address, toHex(parseEther("1000"))]);
const wait = async (hash: Hex) => {
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (r.status !== "success") throw new Error(`reverted (${hash})`);
  return r;
};
const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;

try {
  console.log(`Fork of Elysium mainnet at block ${await pub.getBlockNumber()} (${useAnvil ? "anvil" : "Hardhat"})`);
  const deploy = async (w: typeof A, name: string, args: unknown[] = []) => {
    const hash = await w.deployContract({ abi: drafts[name].abi, bytecode: drafts[name].bytecode, args } as never);
    return (await wait(hash)).contractAddress as Address;
  };
  const router = await deploy(A, "DraftTradeRouter", [PM]);
  const fwd = await deploy(A, "DraftForwarder");
  note(`draft router ${router}, forwarder ${fwd} (owned by A)`);

  // the template: a real launch's arguments and the bytes after them
  const sample = await pub.getTransaction({ hash: ASCEND.sampleTx });
  const body = `0x${sample.input.slice(10)}` as Hex;
  const [p0, , , w3, w4, ruleSet, startTick] = decodeAbiParameters(LAUNCH_ARGS, body) as unknown as [Record<string, unknown>, Address, Address, bigint, bigint, Address, number];
  const headLen = (encodeAbiParameters(LAUNCH_ARGS, decodeAbiParameters(LAUNCH_ARGS, body) as never).length - 2) / 2;
  const suffix = `0x${body.slice(2 + headLen * 2)}` as Hex;
  check(sample.input.toLowerCase() === concat([LAUNCH_SEL, encodeAbiParameters(LAUNCH_ARGS, decodeAbiParameters(LAUNCH_ARGS, body) as never), suffix]).toLowerCase(), `the launch call decodes and re-encodes byte for byte (${headLen} bytes + ${(suffix.length - 2) / 2} after them)`);
  note("template:", JSON.stringify({ ...p0, devBuyQuote: String(p0.devBuyQuote), minDevOut: String(p0.minDevOut) }), "w3", w3, "w4", w4, "ruleSet", ruleSet, "startTick", startTick);
  note("bytes after the arguments:", Buffer.from(suffix.slice(2), "hex").toString("latin1").replace(/[^\x20-\x7e]/g, "."));

  type Launch = { poolId: Hex; token: Address; escrow: Address; key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }; rc: Awaited<ReturnType<typeof wait>> };
  async function ascendLaunch(payer: typeof A, a1: Address, a2: Address, devBuy: bigint, name: string): Promise<Launch> {
    if (devBuy > 0n) {
      await wait(await payer.writeContract({ address: ASCEND.whype, abi: WRAP, functionName: "deposit", value: devBuy } as never));
      await wait(await payer.writeContract({ address: ASCEND.whype, abi: ERC20, functionName: "approve", args: [ASCEND.factory, devBuy] } as never));
    }
    const p = { ...p0, name, symbol: name.slice(0, 5).toUpperCase(), devBuyQuote: devBuy, minDevOut: 0n, salt: keccak256(toHex(`${name}-${Date.now()}`)), creator: zeroAddress };
    const data = concat([LAUNCH_SEL, encodeAbiParameters(LAUNCH_ARGS, [p, a1, a2, w3, w4, ruleSet, startTick] as never), suffix]);
    const hash = await payer.sendTransaction({ to: ASCEND.factory, data, gas: 12_000_000n } as never);
    const rc = await wait(hash);
    const l = rc.logs.find((x) => x.address.toLowerCase() === ASCEND.launchpad && x.topics[0] === keccak256(toHex("Launched(bytes32,address,address,address,uint256,uint256,uint24,uint24)")))!;
    const ev = decodeEventLog({ abi: [LAUNCHED], data: l.data, topics: l.topics }).args as { poolId: Hex; token: Address; creator: Address };
    const il = rc.logs.find((x) => x.address.toLowerCase() === PM && x.topics[1] === ev.poolId)!;
    const ie = decodeEventLog({ abi: [INIT], data: il.data, topics: il.topics }).args as { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
    return { poolId: ev.poolId, token: ev.token, escrow: ev.creator, key: { currency0: ie.currency0, currency1: ie.currency1, fee: ie.fee, tickSpacing: ie.tickSpacing, hooks: ie.hooks }, rc };
  }

  // ── 1. Which address slot does what ──
  console.log("\n1 · C pays, A in the first slot, B in the second, 0.5 WHYPE dev buy");
  const L1 = await ascendLaunch(C, A.account.address, B.account.address, parseEther("0.5"), "Probe One");
  note(`token ${L1.token}, escrow ${L1.escrow}, gas ${L1.rc.gasUsed}`);
  const rcpt = (await pub.readContract({ address: L1.escrow, abi: ESCROW, functionName: "recipient" })) as Address;
  const who = (x: Address) => (x.toLowerCase() === A.account.address.toLowerCase() ? "A (slot 1)" : x.toLowerCase() === B.account.address.toLowerCase() ? "B (slot 2)" : x.toLowerCase() === C.account.address.toLowerCase() ? "C (payer)" : x);
  note(`escrow recipient: ${who(rcpt)}`);
  const devTo = await Promise.all([A, B, C].map((w) => bal(L1.token, w.account.address)));
  note(`dev-buy tokens: A ${formatEther(devTo[0])}, B ${formatEther(devTo[1])}, C ${formatEther(devTo[2])}, escrow ${formatEther(await bal(L1.token, L1.escrow))}`);
  check(rcpt.toLowerCase() !== C.account.address.toLowerCase(), "the payer needn't be the escrow's recipient (a shared launcher can pay)");
  check(devTo[2] === 0n, "the dev-buy tokens needn't go to the payer");

  // ── 2. A contract in both slots ──
  console.log("\n2 · C pays, a contract (the forwarder) in both slots, no dev buy");
  let L2: Launch | null = null;
  try {
    L2 = await ascendLaunch(C, fwd, fwd, 0n, "Probe Two");
    note(`token ${L2.token}, escrow ${L2.escrow}, gas ${L2.rc.gasUsed}`);
  } catch (e) {
    note("refused:", (e as Error).message.split("\n")[0]);
  }
  check(!!L2, "a contract can be the escrow's recipient (so a fee box can)");

  // ── 3. Trading both ways through the draft router, then the creator fees ──
  const L = L2 ?? L1;
  console.log(`\n3 · Bob trades ${L === L2 ? "Probe Two" : "Probe One"} through the draft router: native HYPE in and out`);
  const tokenIs0 = L.key.currency0.toLowerCase() === L.token.toLowerCase();
  const buyHype = parseEther("5");
  const hype0 = await pub.getBalance({ address: bob.account.address });
  let rc = await wait(await bob.writeContract({ address: router, abi: drafts.DraftTradeRouter.abi, functionName: "swapExactIn", args: [L.key, !tokenIs0, buyHype, 1n, bob.account.address, ASCEND.whype], value: buyHype, gas: 3_000_000n } as never));
  const got = await bal(L.token, bob.account.address);
  check(got > 0n, `bought ${formatEther(got)} tokens for 5 HYPE (gas ${rc.gasUsed})`);
  await wait(await bob.writeContract({ address: L.token, abi: ERC20, functionName: "approve", args: [router, got] } as never));
  const before = await pub.getBalance({ address: bob.account.address });
  rc = await wait(await bob.writeContract({ address: router, abi: drafts.DraftTradeRouter.abi, functionName: "swapExactIn", args: [L.key, tokenIs0, got / 2n, 1n, bob.account.address, ASCEND.whype], gas: 3_000_000n } as never));
  const back = (await pub.getBalance({ address: bob.account.address })) - before + rc.gasUsed * rc.effectiveGasPrice;
  check(back > 0n, `sold half back for ${formatEther(back)} native HYPE (gas ${rc.gasUsed})`);
  note(`Bob's net after the round trip: ${formatEther((await pub.getBalance({ address: bob.account.address })) - hype0)} HYPE`);

  const lpOwed = await pub.readContract({ address: ASCEND.launchpad, abi: LP, functionName: "accruedFees", args: [L.poolId] }).catch(() => "?");
  note(`launchpad accruedFees: ${lpOwed}`);
  const collectTx = await stranger.writeContract({ address: ASCEND.launchpad, abi: LP, functionName: "collect", args: [L.poolId], gas: 3_000_000n } as never).then(wait).then(() => "ok").catch((e: Error) => e.message.split("\n")[0]);
  note(`launchpad.collect by a stranger: ${collectTx}`);
  const recip = (await pub.readContract({ address: L.escrow, abi: ESCROW, functionName: "recipient" })) as Address;
  for (const f of ["held", "pending"] as const) note(`escrow ${f}: ${await pub.readContract({ address: L.escrow, abi: ESCROW, functionName: f }).catch(() => "?")}`);
  note(`escrow claimable(recipient): ${await pub.readContract({ address: L.escrow, abi: ESCROW, functionName: "claimable", args: [recip] }).catch(() => "?")}`);
  const wBefore = await bal(ASCEND.whype, recip), nBefore = await pub.getBalance({ address: recip });
  const sClaim = await stranger.writeContract({ address: L.escrow, abi: ESCROW, functionName: "claim", args: [recip], gas: 3_000_000n } as never).then(wait).then(() => "ok").catch((e: Error) => e.message.split("\n")[0]);
  note(`escrow.claim(recipient) sent by a stranger: ${sClaim}`);
  const wGot = (await bal(ASCEND.whype, recip)) - wBefore, nGot = (await pub.getBalance({ address: recip })) - nBefore;
  note(`the recipient got ${formatEther(wGot)} WHYPE and ${formatEther(nGot)} native HYPE`);
  check(wGot + nGot > 0n, "creator fees reach the recipient, and anyone can trigger the claim");
  const sToMe = await stranger.writeContract({ address: L.escrow, abi: ESCROW, functionName: "claim", args: [stranger.account.address], gas: 3_000_000n } as never).then(wait).then(() => "ok").catch((e: Error) => e.message.split("\n")[0]);
  check(sToMe !== "ok" || (await bal(ASCEND.whype, stranger.account.address)) === 0n, `a stranger can't claim to themselves (${sToMe === "ok" ? "sent, got nothing" : "refused"})`);

  // ── 4. A Montra pool, swapped directly ──
  console.log("\n4 · Bob buys and sells a Montra token through the same draft router");
  const t = (await montraTokens({ sort: "volume", limit: 1 }))[0] as { address?: Address; token?: Address };
  const info = await tokenInfo(pub, (t.address ?? t.token)!);
  const mk = info.key as { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
  note(`${info.symbol} ${info.token}, hook ${mk.hooks}, paired with ${mk.currency0 === zeroAddress ? "native HYPE" : mk.currency0}`);
  const mIs0 = mk.currency0.toLowerCase() === info.token.toLowerCase();
  rc = await wait(await bob.writeContract({ address: router, abi: drafts.DraftTradeRouter.abi, functionName: "swapExactIn", args: [mk, !mIs0, parseEther("1"), 1n, bob.account.address, zeroAddress], value: parseEther("1"), gas: 3_000_000n } as never));
  const mGot = await bal(info.token, bob.account.address);
  check(mGot > 0n, `bought ${formatEther(mGot)} ${info.symbol} for 1 HYPE straight through the PoolManager (gas ${rc.gasUsed})`);
  await wait(await bob.writeContract({ address: info.token, abi: ERC20, functionName: "approve", args: [router, mGot] } as never));
  const mb = await pub.getBalance({ address: bob.account.address });
  rc = await wait(await bob.writeContract({ address: router, abi: drafts.DraftTradeRouter.abi, functionName: "swapExactIn", args: [mk, mIs0, mGot, 1n, bob.account.address, zeroAddress], gas: 3_000_000n } as never));
  check((await pub.getBalance({ address: bob.account.address })) - mb + rc.gasUsed * rc.effectiveGasPrice > 0n, `sold it all back for native HYPE (gas ${rc.gasUsed})`);

  // ── 5. A seat trades from a private balance, sent by our own keeper (a stand-in here) ──
  console.log("\n5 · Alice: a private balance, a seat, a buy and a sell on Ascend, the HYPE back, every call sent by our keeper");
  const keeperSubmit = walletCoreSubmitter(pub, keeper as never);
  const priv = await GloamPrivate.unlock(alice as never, { publicClient: pub, chainId: ELYSIUM_MAINNET, ...privacyUnlockConfig(), submit: keeperSubmit, logChunk: 50_000n, records: { load: () => [] as never, save: () => {} } } as never);
  const core = priv.cores[0] as GloamCore;
  const privateHype = async () => (await core.sync(), core.ownNotes(HYPE).reduce((a: bigint, n: { amount: bigint }) => a + n.amount, 0n));
  await priv.shieldHype(alice as never, parseEther("3"));
  const p0h = await privateHype();
  check(p0h === parseEther("3"), `Alice's private balance: ${formatEther(p0h)} HYPE (her only public step)`);
  const rescue = privateKeyToAccount(generatePrivateKey()).address;
  const now = (await pub.getBlock()).timestamp;
  const seat = await openSeat(core, { amount: parseEther("2"), fallbackTo: rescue, exitAfter: now + 30n * 86_400n, game: router });
  await wait(seat.txHash as Hex);
  const seatHype = await pub.getBalance({ address: seat.account });
  check(seatHype === seat.arrived, `a seat ${seat.account} holds ${formatEther(seatHype)} HYPE (2 HYPE less the vault's exit fee)`);
  const buyIn = parseEther("1.5");
  const R = drafts.DraftTradeRouter.abi;
  const enc = (fn: string, args: unknown[]) => encodeFunctionData({ abi: R, functionName: fn, args } as never);
  await wait(await seatCall(core, seat as never, { target: router, value: buyIn, data: enc("swapExactIn", [L.key, !tokenIs0, buyIn, 1n, seat.account, ASCEND.whype]) }));
  const seatTok = await bal(L.token, seat.account);
  check(seatTok > 0n, `the seat bought ${formatEther(seatTok)} tokens with 1.5 HYPE (one seat call)`);
  const tx = await pub.getTransaction({ hash: (await pub.getBlock({ includeTransactions: true })).transactions.at(-1)!.hash as Hex });
  check(tx.from.toLowerCase() === keeper.account.address.toLowerCase(), "sent by the keeper, signed by the seat's key");
  await wait(await seatCall(core, seat as never, { target: L.token, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [router, seatTok] }) }));
  await wait(await seatCall(core, seat as never, { target: router, data: enc("swapExactIn", [L.key, tokenIs0, seatTok, 1n, seat.account, ASCEND.whype]) }));
  const afterSell = await pub.getBalance({ address: seat.account });
  check((await bal(L.token, seat.account)) === 0n && afterSell > seatHype - buyIn, `sold everything: the seat holds ${formatEther(afterSell)} HYPE`);
  const pBefore = await privateHype();
  await returnSeat(core, seat as never);
  const pAfter = await privateHype();
  check(pAfter - pBefore === afterSell, `+${formatEther(pAfter - pBefore)} HYPE back in Alice's private balance`);
  const aliceTxs = await pub.getTransactionCount({ address: alice.account.address });
  check(aliceTxs === 1, "Alice's wallet sent exactly one transaction (the shield)");
} catch (e) {
  failures++;
  console.error(e);
}
console.log(failures ? `\n${failures} of ${checks} check(s) FAILED` : `\nall ${checks} checks passed`);
node.kill();
process.exit(failures ? 1 : 0);
