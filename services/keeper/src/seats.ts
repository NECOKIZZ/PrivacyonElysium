/**
 * Our own rules for seat calls: the calls a seat (a one-time account in Cloak's escrow, CloakGloamBids) makes for one
 * of our apps, sent and paid for by our keeper. Cloak's relay serves bid accounts on Cloak's own sales only; seats
 * opened by an unshield for Eloscape, Pantheon or trading are ours to send, so this is where they're checked.
 *
 * A call is sent only when all of these hold:
 *  - it's one of the escrow's owner-signed or timeout calls: ownerCall, finish, exit, exitAfterTimeout;
 *  - the seat's key names one of our apps (its `auction`), and the vault really paid this seat: an Unshield of the
 *    key's own note to the key's own account (which binds the whole key) (a spent note alone isn't enough: anyone could pair
 *    a public nullifier with a key of their own and get an empty "seat" for free);
 *  - an ownerCall goes to one of that app's contracts, approves one of them, moves a token out (transfer), or pays
 *    the keeper back (plain HYPE to the keeper's own address). A call to anything but the app's contracts (a token's
 *    transfer or approve) gets a small gas cap, so a contract of an attacker's own can't run long on our gas;
 *  - exits name at most a few tokens;
 *  - a call into an app that pays its own way (trading: tipOf) is that app's paying call, and tips the keeper at
 *    least what it costs to send (gas × price, measured just before sending), so nobody can spend the keeper's gas
 *    on trades;
 *  - it passes a simulation (again just before it's sent), and stays under a gas cap; only `finish` (which carries
 *    proofs) may be sent in parts;
 *  - the seat hasn't used up its calls for the day, the caller its share of the hour (failed sends included, with a
 *    smaller share of their own), and the keeper its hourly budget, with a reserve it never spends.
 * Every send is charged at what it really cost, whether it landed or reverted.
 * The escrow checks the owner's signature itself; a made-up key or a bad signature fails the simulation and costs
 * nothing. Sends go one at a time from the seat wallet (its own nonce line).
 *
 * The same wallet, rules and budget also send our launchers' one-transaction launches (CloakLauncher.launchFromNote):
 * a private note pays the launch, through a one-time escrow. Sent only when the call tips this keeper at least what it
 * costs in full (writing its proofs in parts, then the call itself, at today's price), and it passes a simulation (a
 * made-up proof or signature fails there, free), again just before the call itself. A launch whose note was taken out
 * alone is the same call on its refund path, which pays the tip too.
 * The exit (a one-time key's signed way out) is small and sent the same way.
 */
import { decodeFunctionData, encodeFunctionData, keccak256, pad, parseAbi, parseEther, toFunctionSelector, zeroAddress, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { PROOF_STAGE_NOT_READY_MESSAGE, cloakStagePlan, proofStageReady, remainingWrites, writtenParts } from "@cloakely/sdk";
// @ts-ignore Cloak's plain JavaScript module, copied as is (cloak/README)
import { makeQueue } from "../cloak/sendQueue.mjs";

const KEY = "(bytes32 nullifier, uint256 amount, address auction, address ownerKey, address fallbackTo, uint256 exitAfter)";
const DEPOSIT = "(bytes proof, bytes32 commitment, address asset, uint256 amount)";
const SEAT_ABI = parseAbi([
  `function ownerCall(${KEY} k, address target, uint256 value, bytes data, bytes signature)`,
  `function finish(${KEY} k, ${DEPOSIT}[] deposits, bytes signature)`,
  `function exit(${KEY} k, address to, address[] tokens, bytes signature)`,
  `function exitAfterTimeout(${KEY} k, address[] tokens)`,
]);
const READ = parseAbi([
  "function hypeVault() view returns (address)",
  "function isSpent(bytes32) view returns (bool)",
  `function accountFor(${KEY} k) view returns (address)`,
]);
/** CloakLauncher's calls this keeper sends. */
const NOTE_LAUNCH = "(uint256 padId, bytes params, (address controller, address destination) box, bytes32 salt, (address buyTo, address gasTo, address tipTo, uint256 tip) payout)";
const ESCROW_KEY = "(bytes32 nullifier, uint256 amount, bytes32 actionHash, bytes32 refundCommitment, uint256 refundAmount, address exitKey, uint256 deadline)";
const LAUNCHER_ABI = parseAbi([
  `function launchFromNote((bytes proof, bytes32 root, bytes32 nullifier, uint256 amount) s, ${NOTE_LAUNCH} x, (bytes proof, bytes32 commitment, uint256 amount) r, address exitKey, uint256 deadline, bytes sig)`,
  `function exit(${ESCROW_KEY} k, address to, bytes signature)`,
  "function vault() view returns (address)",
]);
const ERC20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function transfer(address to, uint256 amount) returns (bool)"]);
const APPROVE = toFunctionSelector("function approve(address,uint256)");
const TRANSFER = toFunctionSelector("function transfer(address,uint256)");

type Fn = "ownerCall" | "finish" | "exit" | "exitAfterTimeout" | "launch" | "launchRefund" | "launchExit";
/** How many of each a seat (or a launch's note) gets in a day: plenty for real use (a trade is two or three calls), not a loop. */
const PER_SEAT_DAY: Record<Fn, number> = { ownerCall: 60, finish: 8, exit: 4, exitAfterTimeout: 3, launch: 3, launchRefund: 2, launchExit: 2 };
/** Calls that carry proofs, so may be sent in parts. */
const STAGED_OK = new Set<Fn>(["finish", "launch", "launchRefund"]);
const DAY_MS = 86_400_000;
/** Gloam's vault: Unshield(bytes32 indexed nullifier, address indexed asset, address indexed to, uint256 amount). */
const UNSHIELD_TOPIC = "0x30b76ac0da56cfe7d189cac50fddb8605587482a710e09bbf79ef47e5ef8c300" as Hex;
/**
 * A call to anything but the app's own contracts is a token's transfer or approve. Measured as the whole seat call
 * (the escrow's signature check, and the seat account's creation on its first call), it stays well under this.
 */
const OUTSIDE_GAS_CAP = 600_000n;
/** An exit names at most this many tokens (a seat holds its token and its pairing). */
const MAX_EXIT_TOKENS = 4;
/** Gas one staged part costs at most (a 24 KB data contract), for the reservation. */
const PART_GAS = 6_000_000n;
const FORWARD_GAS = 15_000_000n;
/** The most gas a launcher call may take (a note's spend and the launch itself). */
const LAUNCH_GAS_CAP = 60_000_000n;

export interface SeatApp {
  /** Shown in logs. */
  name: string;
  /** The label the app's seats carry (their key's `auction`). */
  label: Address;
  /** Contracts its seats may call or approve; read fresh on each call when a function (an engine that can change). */
  targets: Address[] | (() => Promise<Address[]>);
  /**
   * For an app whose calls pay the keeper back (a trade tips it): the tip a call to its contracts pays and to whom,
   * or null for a call that doesn't (refused). Such calls are sent only when the tip covers what they cost.
   */
  tipOf?: (target: Address, data: Hex) => { tipTo: Address; tip: bigint } | null;
}

export interface SeatRelayOptions {
  publicClient: PublicClient;
  /** The keeper's wallet for seat calls: its own nonce line, apart from the wallet Cloak's relay code sends from. */
  walletClient: WalletClient;
  /** The escrows seats live in (Cloak's current CloakGloamBids, and the old one while seats drain from it). */
  bids: Address[];
  /** Our launchers, whose one-transaction launches this keeper sends (each must tip it). */
  launchers?: Address[];
  apps: SeatApp[];
  /** All seat calls in one hour may cost at most this (default 1 HYPE). */
  hourlySpendWei?: bigint;
  /** One caller (the keeper passes the IP) may use at most this percent of the hour's budget (default 60). */
  senderPct?: bigint;
  /** Calls without a proof (ownerCall, exits) above this much gas are refused (default 3M). */
  noProofGasCap?: bigint;
  /** The seat wallet never spends below this (default 0.2 HYPE). */
  reserveWei?: bigint;
  /** One caller's failed sends may cost at most this percent of the hour's budget (default 10). */
  revertPct?: bigint;
  /** Seat calls waiting to be sent at once, at most (default 32); more are told to retry. */
  maxQueued?: number;
  /** How long a send may wait for its receipt before it's replaced (default 180 s). */
  receiptTimeoutMs?: number;
  log?: (...a: unknown[]) => void;
}

export type RelayError = Error & { status: number };
const fail = (status: number, message: string): RelayError => Object.assign(new Error(message), { status });
const lc = (a: string) => a.toLowerCase();

export function createSeatRelay(o: SeatRelayOptions) {
  const pub = o.publicClient;
  const wallet = o.walletClient;
  const me = wallet.account!.address;
  const bids = new Set(o.bids.map(lc));
  const launchers = new Set((o.launchers ?? []).map(lc));
  const apps = new Map(o.apps.map((a) => [lc(a.label), a]));
  const hourly = o.hourlySpendWei ?? 10n ** 18n;
  const senderPct = o.senderPct ?? 60n;
  const gasCap = o.noProofGasCap ?? 3_000_000n;
  const reserve = o.reserveWei ?? parseEther("0.2");
  const revertPct = o.revertPct ?? 10n;
  const maxQueued = o.maxQueued ?? 32;
  const receiptTimeout = o.receiptTimeoutMs ?? 180_000;
  const log = o.log ?? (() => {});
  let queued = 0;
  const reverted = new Map<string, bigint>();
  /** Seats whose funding was found (the account): checked once. */
  const funded = new Set<string>();
  const inTurn = makeQueue() as <T>(fn: () => Promise<T>) => Promise<T>;
  const perSeat = new Map<string, { day: number; n: number }>();
  const inflight = new Set<string>();
  let windowStart = Date.now();
  let spent = 0n;
  let reserved = 0n;
  const bySender = new Map<string, bigint>();
  const vaultOf = new Map<string, Address>();

  const roll = () => {
    if (Date.now() - windowStart > 3_600_000) {
      windowStart = Date.now();
      spent = 0n;
      bySender.clear();
      reverted.clear();
    }
  };

  async function targetsOf(app: SeatApp): Promise<Set<string>> {
    const t = typeof app.targets === "function" ? await app.targets() : app.targets;
    return new Set(t.map(lc));
  }

  /**
   * Why an ownerCall from this app's seat isn't ours to send (`why`), or that it is; `outside` when it goes to
   * something other than the app's own contracts (a token's approve or transfer), which gets the small gas cap.
   */
  async function refuseCall(app: SeatApp, target: Address, value: bigint, data: Hex): Promise<{ why: string | null; outside: boolean; tip?: bigint }> {
    if (lc(target) === lc(me)) return { why: data === "0x" || data === "0x00" ? null : "only plain HYPE goes to the keeper", outside: true };
    const allowed = await targetsOf(app);
    if (allowed.has(lc(target))) {
      if (!app.tipOf) return { why: null, outside: false };
      const t = app.tipOf(target, data);
      if (!t) return { why: `not a ${app.name} call this keeper sends`, outside: false };
      if (lc(t.tipTo) !== lc(me)) return { why: `a ${app.name} call tips this keeper (${me}) for its gas`, outside: false };
      return { why: null, outside: false, tip: t.tip };
    }
    const sel = data.slice(0, 10).toLowerCase();
    // exactly the 68 bytes of approve(address,uint256) or transfer(address,uint256): no padding to run long on
    if (value !== 0n || data.length !== 2 + 8 + 128) return { why: `a ${app.name} seat's calls go only to ${app.name}'s contracts`, outside: true };
    if (sel === APPROVE) {
      const { args } = decodeFunctionData({ abi: ERC20, data });
      return { why: allowed.has(lc(args[0] as Address)) ? null : `an approval only for ${app.name}'s contracts`, outside: true };
    }
    // a token out of the seat: to a new seat when one is rolled over, a game's reward to the player's choice
    if (sel === TRANSFER) return { why: null, outside: true };
    return { why: `a ${app.name} seat's calls go only to ${app.name}'s contracts`, outside: true };
  }

  /** Did the vault pay this very seat: an Unshield of the key's note, in HYPE, to the key's own account? */
  async function paid(vault: Address, k: { nullifier: Hex }, account: Address): Promise<boolean> {
    if (funded.has(lc(account))) return true;
    // a raw eth_getLogs: viem's getLogs filters by event and args, and would drop a plain topics filter
    const logs = (await pub.request({
      method: "eth_getLogs",
      params: [{ address: vault, topics: [UNSHIELD_TOPIC, k.nullifier, pad(zeroAddress), pad(account)], fromBlock: "0x0", toBlock: "latest" }],
    } as never)) as unknown[];
    // the recipient is the key's own account, which binds every field of the key (amount included): a key made up
    // around someone else's note can't name an account that note paid. (The logged amount is after the vault's fee.)
    const ok = (logs as unknown[]).length > 0;
    if (ok) {
      if (funded.size > 100_000) funded.clear();
      funded.add(lc(account));
    }
    return ok;
  }

  type Checked = { fn: Fn; account: Address; name: string; staged: boolean; cap: bigint; tip?: bigint };

  /** A launcher call: a note launch that tips this keeper, its refund path, or an exit. */
  async function checkLaunch(body: { to: Address; data: Hex }): Promise<Checked> {
    let d;
    try {
      d = decodeFunctionData({ abi: LAUNCHER_ABI, data: body.data });
    } catch {
      throw fail(400, "not a launcher call this keeper serves");
    }
    const staged = !!cloakStagePlan(await pub.getChainId(), body.to, body.data);
    if (d.functionName === "exit") {
      if (staged) throw fail(413, "too large for this call");
      return { fn: "launchExit", account: (d.args[0] as { nullifier: Hex }).nullifier.slice(0, 42) as Address, name: "Launch", staged, cap: gasCap };
    }
    if (d.functionName !== "launchFromNote") throw fail(400, "not a launcher call this keeper serves");
    const [sp, x] = d.args as unknown as [{ nullifier: Hex }, { payout: { tipTo: Address; tip: bigint } }];
    let vault = vaultOf.get(lc(body.to));
    try {
      if (!vault) {
        vault = (await pub.readContract({ address: body.to, abi: LAUNCHER_ABI, functionName: "vault" })) as Address;
        vaultOf.set(lc(body.to), vault);
      }
    } catch {
      throw fail(400, "not a launcher this keeper can read");
    }
    const account = sp.nullifier.slice(0, 42) as Address;
    const spent = (await pub.readContract({ address: vault, abi: READ, functionName: "isSpent", args: [sp.nullifier] }).catch(() => null)) as boolean | null;
    if (spent === null) throw fail(503, "the vault can't be read right now, try again");
    // the launch, or (its note already left the vault alone) the refund: both pay the tip, and must cover their cost
    if (lc(x.payout.tipTo) !== lc(me)) throw fail(400, `a launch tips this keeper (${me}) for its gas`);
    return { fn: spent ? "launchRefund" : "launch", account, name: "Launch", staged, cap: LAUNCH_GAS_CAP, tip: x.payout.tip };
  }

  async function check(body: { to: Address; data: Hex }): Promise<Checked> {
    if (launchers.has(lc(body.to))) return checkLaunch(body);
    let d;
    try {
      d = decodeFunctionData({ abi: SEAT_ABI, data: body.data });
    } catch {
      throw fail(400, "not a seat call this keeper serves");
    }
    const fn = d.functionName as Fn;
    const k = d.args[0] as { nullifier: Hex; amount: bigint; auction: Address };
    const app = apps.get(lc(k.auction));
    if (!app) throw fail(400, "not a seat of an app this keeper serves");
    let account: Address;
    let vault = vaultOf.get(lc(body.to));
    try {
      account = (await pub.readContract({ address: body.to, abi: READ, functionName: "accountFor", args: [d.args[0] as never] })) as Address;
      if (!vault) {
        vault = (await pub.readContract({ address: body.to, abi: READ, functionName: "hypeVault" })) as Address;
        vaultOf.set(lc(body.to), vault);
      }
    } catch {
      throw fail(400, "not a seat this keeper can read");
    }
    if (!(await paid(vault, k, account).catch(() => false))) throw fail(400, "this seat isn't funded (no deposit from the vault to it)");
    let cap = gasCap;
    let tip: bigint | undefined;
    if (fn === "ownerCall") {
      const [, target, value, data] = d.args as unknown as [unknown, Address, bigint, Hex];
      const r = await refuseCall(app, target, value, data);
      if (r.why) throw fail(400, r.why);
      if (r.outside) cap = OUTSIDE_GAS_CAP;
      tip = r.tip;
    }
    if (fn === "exit" || fn === "exitAfterTimeout") {
      const tokens = (fn === "exit" ? d.args[2] : d.args[1]) as Address[];
      if (tokens.length > MAX_EXIT_TOKENS) throw fail(400, `an exit names at most ${MAX_EXIT_TOKENS} tokens`);
    }
    const staged = !!cloakStagePlan(await pub.getChainId(), body.to, body.data);
    // only finish carries proofs: anything else that large is padding
    if (staged && fn !== "finish") throw fail(413, "too large for this call");
    return { fn, account, name: app.name, staged, cap, tip };
  }

  /**
   * What a call sent in parts costs in gas: each part write still to send, and the call itself (estimated whole: an
   * estimate has no size limit; forward() adds a little, so it's counted at 1.1 times).
   */
  async function stagedGas(body: { to: Address; data: Hex }): Promise<{ writes: bigint; call: bigint }> {
    const plan = cloakStagePlan(await pub.getChainId(), body.to, body.data)!;
    let writes = 0n;
    for (const w of remainingWrites(plan, await writtenParts(pub, plan))) writes += await pub.estimateGas({ account: me, to: plan.stage, data: w.data as Hex });
    const call = await pub.estimateGas({ account: me, to: body.to, data: body.data });
    return { writes, call: (call * 11n) / 10n };
  }

  /** A paying call whose tip doesn't cover `gas` at today's price is refused. */
  async function coversGas(tip: bigint | undefined, gas: bigint): Promise<void> {
    if (tip === undefined) return;
    const cost = gas * (await pub.getGasPrice());
    if (tip < cost) throw fail(402, `the tip (${tip} wei) doesn't cover this call's gas (${cost} wei)`);
  }

  /**
   * Send one seat call. `ctx.sender` names the caller for its share of the hour; `ctx.dryRun` checks and simulates,
   * sends nothing. Returns the transaction hash (the final one, for a call sent in parts).
   */
  async function relay(body: { to: Address; data: Hex }, ctx: { sender?: string; dryRun?: boolean } = {}): Promise<Hex | null> {
    if (!body || typeof body.to !== "string" || typeof body.data !== "string" || !/^0x[0-9a-fA-F]*$/.test(body.data)) throw fail(400, "malformed request");
    if (!bids.has(lc(body.to)) && !launchers.has(lc(body.to))) throw fail(400, "not an escrow this keeper serves");
    const { fn, account, name, staged, cap, tip } = await check(body);
    if (staged && !STAGED_OK.has(fn)) throw fail(413, "too large for this call");
    const dayKey = `${fn}:${lc(account)}`;
    const day = Math.floor(Date.now() / DAY_MS);
    const c = perSeat.get(dayKey);
    if (c && c.day === day && c.n >= PER_SEAT_DAY[fn]) throw fail(429, "this seat has had all the calls it gets today");

    // the whole call, as the escrow will see it: a bad signature, a spent seat, a failing target end here, free
    let gas = 0n;
    let full = 0n; // a staged call's whole cost in gas (its part writes and the call), when it pays for itself
    try {
      if (staged) {
        await pub.call({ account: me, to: body.to, data: body.data });
        if (tip !== undefined) {
          const g = await stagedGas(body);
          if (g.call > cap) throw fail(400, "this call costs more gas than the keeper pays for");
          full = g.writes + g.call;
        }
      } else gas = await pub.estimateGas({ account: me, to: body.to, data: body.data });
    } catch (e) {
      if ((e as RelayError).status) throw e;
      throw fail(400, `this call would fail: ${(e as { shortMessage?: string }).shortMessage ?? (e as Error).message}`);
    }
    if (!staged && gas > (fn === "finish" ? gasCap * 4n : cap)) throw fail(400, "this call costs more gas than the keeper pays for");
    await coversGas(tip, staged ? full : gas);
    if (ctx.dryRun) return null;

    roll();
    const sender = ctx.sender ?? "anonymous";
    const price = await pub.getGasPrice();
    let guessGas = (gas * 12n) / 10n;
    if (staged) {
      const plan = cloakStagePlan(await pub.getChainId(), body.to, body.data)!;
      guessGas = full > 0n ? (full * 12n) / 10n : BigInt(remainingWrites(plan, await writtenParts(pub, plan)).length) * PART_GAS + FORWARD_GAS;
    }
    const guess = guessGas * price;
    if (spent + reserved + guess > hourly) throw fail(503, "the keeper's hourly budget is spent, try again later");
    if ((bySender.get(sender) ?? 0n) + guess > (hourly * senderPct) / 100n) throw fail(429, "you've used your share of the keeper this hour");
    if ((reverted.get(sender) ?? 0n) > (hourly * revertPct) / 100n) throw fail(429, "too many of your calls failed this hour");
    if ((await pub.getBalance({ address: me })) < reserve + reserved + guess) throw fail(503, "the keeper is low on gas, try again later");
    if (queued >= maxQueued) throw fail(503, "the keeper is busy, try again in a moment");
    const lockKey = `${lc(body.to)}:${keccak256(body.data)}`;
    if (inflight.has(lockKey)) throw fail(409, "this call is already being sent");
    inflight.add(lockKey);
    reserved += guess;
    queued++;
    let cost = 0n;
    let landed = false;
    try {
      const hash = await inTurn(async () => {
        const before = await pub.getBalance({ address: me });
        try {
          const send = async (to: Address, data: Hex, g?: bigint) => {
            const h = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to, data, ...(g ? { gas: g } : {}) });
            const r = await waitOrReplace(h);
            if (r !== "success") throw fail(400, `reverted on chain (${h})`);
            return h;
          };
          let h: Hex;
          if (!staged) {
            // again, just before sending: the chain may have moved since the first check
            let g: bigint;
            try {
              g = await pub.estimateGas({ account: me, to: body.to, data: body.data });
            } catch (e) {
              throw fail(400, `this call would fail: ${(e as { shortMessage?: string }).shortMessage ?? (e as Error).message}`);
            }
            if (g > (fn === "finish" ? gasCap * 4n : cap)) throw fail(400, "this call costs more gas than the keeper pays for");
            await coversGas(tip, g);
            h = await send(body.to, body.data, (g * 12n) / 10n);
          } else {
            // too large for one transaction (post-quantum proofs): the parts go to Gloam's proof stage first, then forward
            const plan = cloakStagePlan(await pub.getChainId(), body.to, body.data)!;
            if (!(await proofStageReady(pub, plan.stage))) throw fail(503, PROOF_STAGE_NOT_READY_MESSAGE);
            await pub.call({ account: me, to: body.to, data: body.data }).catch((e) => {
              throw fail(400, `this call would fail: ${(e as { shortMessage?: string }).shortMessage ?? (e as Error).message}`);
            });
            // again, just before the parts go: the price may have moved since the first check
            if (tip !== undefined) {
              const g = await stagedGas(body);
              await coversGas(tip, g.writes + g.call);
            }
            for (const w of remainingWrites(plan, await writtenParts(pub, plan))) await send(plan.stage, w.data as Hex);
            // once more before the call itself: the chain may have moved while the parts went (a note spent elsewhere)
            await pub.call({ account: me, to: body.to, data: body.data }).catch((e) => {
              throw fail(400, `this call would fail now: ${(e as { shortMessage?: string }).shortMessage ?? (e as Error).message}`);
            });
            h = await send(plan.stage, plan.forward as Hex);
          }
          landed = true;
          return h;
        } finally {
          // every send is charged at what it cost: one that reverts costs gas too
          cost = before - (await pub.getBalance({ address: me }).catch(() => before));
        }
      });
      const cur = perSeat.get(dayKey);
      perSeat.set(dayKey, { day, n: cur && cur.day === day ? cur.n + 1 : 1 });
      log(`[seats] ${name} ${fn} ${account} ${hash} cost ${cost}`);
      return hash;
    } finally {
      if (cost > 0n) {
        spent += cost;
        bySender.set(sender, (bySender.get(sender) ?? 0n) + cost);
        if (!landed) reverted.set(sender, (reverted.get(sender) ?? 0n) + cost);
      }
      reserved -= guess;
      queued--;
      inflight.delete(lockKey);
    }
  }

  /**
   * A send's receipt, or, if it doesn't land in time (dropped, underpriced), the same nonce replaced by an empty send
   * to ourselves at twice the price, so one stuck send can't hold every later one behind it.
   */
  async function waitOrReplace(h: Hex): Promise<"success" | "reverted" | "replaced"> {
    try {
      return (await pub.waitForTransactionReceipt({ hash: h, timeout: receiptTimeout })).status;
    } catch (e) {
      log(`[seats] ${h} didn't land in time, replacing it: ${(e as Error).message?.split("\n")[0]}`);
      const tx = await pub.getTransaction({ hash: h }).catch(() => null);
      if (!tx) return "replaced"; // never reached the node: its nonce is free
      const price = ((await pub.getGasPrice()) * 2n > (tx.gasPrice ?? 0n) * 2n ? (await pub.getGasPrice()) * 2n : (tx.gasPrice ?? 0n) * 2n) + 1n;
      const r = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to: me, value: 0n, nonce: tx.nonce, gasPrice: price, gas: 21_000n } as never);
      await pub.waitForTransactionReceipt({ hash: r, timeout: receiptTimeout }).catch(() => {});
      return "replaced";
    }
  }

  const stats = () => ({ spentWei: spent, budgetWei: hourly, address: me, queued });
  return Object.assign(relay, { stats, serves: (to: string) => bids.has(lc(to)) || launchers.has(lc(to)) });
}

/** For tests and tools: the ownerCall data a seat would send (as the apps build it), to check the rules directly. */
export const seatAbi = SEAT_ABI;
export const encodeApprove = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: ERC20, functionName: "approve", args: [spender, amount] });
