/**
 * Our own rules for seat calls: the calls a seat (a one-time account in Cloak's escrow, CloakGloamBids) makes for one
 * of our apps, sent and paid for by our keeper. Cloak's relay serves bid accounts on Cloak's own sales only; seats
 * opened by an unshield for Eloscape, Pantheon or trading are ours to send, so this is where they're checked.
 *
 * A call is sent only when all of these hold:
 *  - it's one of the escrow's owner-signed or timeout calls: ownerCall, finish, exit, exitAfterTimeout;
 *  - the seat's key names one of our apps (its `auction`), and its note has left the vault (the seat is funded);
 *  - an ownerCall goes to one of that app's contracts, approves one of them, moves a token out (transfer), or pays
 *    the keeper back (plain HYPE to the keeper's own address);
 *  - it passes a simulation, and a call that carries no proof stays under a gas cap;
 *  - the seat hasn't used up its calls for the day, the caller its share of the hour, and the keeper its hourly budget.
 * The escrow checks the owner's signature itself; a made-up key or a bad signature fails the simulation and costs
 * nothing. Sends go one at a time from the seat wallet (its own nonce line).
 */
import { decodeFunctionData, encodeFunctionData, parseAbi, toFunctionSelector, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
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
const ERC20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function transfer(address to, uint256 amount) returns (bool)"]);
const APPROVE = toFunctionSelector("function approve(address,uint256)");
const TRANSFER = toFunctionSelector("function transfer(address,uint256)");

type Fn = "ownerCall" | "finish" | "exit" | "exitAfterTimeout";
/** How many of each a seat gets in a day: plenty for real use (a trade is two or three calls), not a loop. */
const PER_SEAT_DAY: Record<Fn, number> = { ownerCall: 60, finish: 8, exit: 4, exitAfterTimeout: 3 };
const DAY_MS = 86_400_000;

export interface SeatApp {
  /** Shown in logs. */
  name: string;
  /** The label the app's seats carry (their key's `auction`). */
  label: Address;
  /** Contracts its seats may call or approve; read fresh on each call when a function (an engine that can change). */
  targets: Address[] | (() => Promise<Address[]>);
}

export interface SeatRelayOptions {
  publicClient: PublicClient;
  /** The keeper's wallet for seat calls: its own nonce line, apart from the wallet Cloak's relay code sends from. */
  walletClient: WalletClient;
  /** The escrows seats live in (Cloak's current CloakGloamBids, and the old one while seats drain from it). */
  bids: Address[];
  apps: SeatApp[];
  /** All seat calls in one hour may cost at most this (default 1 HYPE). */
  hourlySpendWei?: bigint;
  /** One caller (the keeper passes the IP) may use at most this percent of the hour's budget (default 60). */
  senderPct?: bigint;
  /** Calls without a proof (ownerCall, exits) above this much gas are refused (default 3M). */
  noProofGasCap?: bigint;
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
  const apps = new Map(o.apps.map((a) => [lc(a.label), a]));
  const hourly = o.hourlySpendWei ?? 10n ** 18n;
  const senderPct = o.senderPct ?? 60n;
  const gasCap = o.noProofGasCap ?? 3_000_000n;
  const log = o.log ?? (() => {});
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
    }
  };

  async function targetsOf(app: SeatApp): Promise<Set<string>> {
    const t = typeof app.targets === "function" ? await app.targets() : app.targets;
    return new Set(t.map(lc));
  }

  /** Why an ownerCall from this app's seat isn't ours to send, or null when it is. */
  async function refuseCall(app: SeatApp, target: Address, value: bigint, data: Hex): Promise<string | null> {
    if (lc(target) === lc(me)) return data === "0x" || data === "0x00" ? null : "only plain HYPE goes to the keeper";
    const allowed = await targetsOf(app);
    if (allowed.has(lc(target))) return null;
    const sel = data.slice(0, 10).toLowerCase();
    if (value === 0n && sel === APPROVE) {
      const { args } = decodeFunctionData({ abi: ERC20, data });
      return allowed.has(lc(args[0] as Address)) ? null : `an approval only for ${app.name}'s contracts`;
    }
    // a token out of the seat: to a new seat when one is rolled over, a game's reward to the player's choice
    if (value === 0n && sel === TRANSFER) return null;
    return `a ${app.name} seat's calls go only to ${app.name}'s contracts`;
  }

  async function check(body: { to: Address; data: Hex }): Promise<{ fn: Fn; account: Address; app: SeatApp; staged: boolean }> {
    let d;
    try {
      d = decodeFunctionData({ abi: SEAT_ABI, data: body.data });
    } catch {
      throw fail(400, "not a seat call this keeper serves");
    }
    const fn = d.functionName as Fn;
    const k = d.args[0] as { nullifier: Hex; auction: Address };
    const app = apps.get(lc(k.auction));
    if (!app) throw fail(400, "not a seat of an app this keeper serves");
    const account = (await pub.readContract({ address: body.to, abi: READ, functionName: "accountFor", args: [d.args[0] as never] })) as Address;
    let vault = vaultOf.get(lc(body.to));
    if (!vault) {
      vault = (await pub.readContract({ address: body.to, abi: READ, functionName: "hypeVault" })) as Address;
      vaultOf.set(lc(body.to), vault);
    }
    if (!(await pub.readContract({ address: vault, abi: READ, functionName: "isSpent", args: [k.nullifier] }))) throw fail(400, "this seat isn't funded yet");
    if (fn === "ownerCall") {
      const [, target, value, data] = d.args as unknown as [unknown, Address, bigint, Hex];
      const why = await refuseCall(app, target, value, data);
      if (why) throw fail(400, why);
    }
    const staged = !!cloakStagePlan(await pub.getChainId(), body.to, body.data);
    return { fn, account, app, staged };
  }

  /**
   * Send one seat call. `ctx.sender` names the caller for its share of the hour; `ctx.dryRun` checks and simulates,
   * sends nothing. Returns the transaction hash (the final one, for a call sent in parts).
   */
  async function relay(body: { to: Address; data: Hex }, ctx: { sender?: string; dryRun?: boolean } = {}): Promise<Hex | null> {
    if (!body || typeof body.to !== "string" || typeof body.data !== "string" || !/^0x[0-9a-fA-F]*$/.test(body.data)) throw fail(400, "malformed request");
    if (!bids.has(lc(body.to))) throw fail(400, "not an escrow this keeper serves");
    const { fn, account, app, staged } = await check(body);
    const dayKey = `${fn}:${lc(account)}`;
    const day = Math.floor(Date.now() / DAY_MS);
    const c = perSeat.get(dayKey);
    if (c && c.day === day && c.n >= PER_SEAT_DAY[fn]) throw fail(429, "this seat has had all the calls it gets today");

    // the whole call, as the escrow will see it: a bad signature, a spent seat, a failing target end here, free
    let gas = 0n;
    try {
      if (staged) await pub.call({ account: me, to: body.to, data: body.data });
      else gas = await pub.estimateGas({ account: me, to: body.to, data: body.data });
    } catch (e) {
      throw fail(400, `this call would fail: ${(e as { shortMessage?: string }).shortMessage ?? (e as Error).message}`);
    }
    if (!staged && fn !== "finish" && gas > gasCap) throw fail(400, "this call costs more gas than the keeper pays for");
    if (ctx.dryRun) return null;

    roll();
    const sender = ctx.sender ?? "anonymous";
    const price = await pub.getGasPrice();
    const guess = (staged ? 25_000_000n : (gas * 12n) / 10n) * price;
    if (spent + reserved + guess > hourly) throw fail(503, "the keeper's hourly budget is spent, try again later");
    if ((bySender.get(sender) ?? 0n) + guess > (hourly * senderPct) / 100n) throw fail(429, "you've used your share of the keeper this hour");
    const lockKey = `${lc(body.to)}:${body.data.length}:${body.data.slice(0, 600)}:${body.data.slice(-200)}`;
    if (inflight.has(lockKey)) throw fail(409, "this call is already being sent");
    inflight.add(lockKey);
    reserved += guess;
    try {
      const { hash, cost } = await inTurn(async () => {
        const before = await pub.getBalance({ address: me });
        const send = async (to: Address, data: Hex, g?: bigint) => {
          const h = await wallet.sendTransaction({ account: wallet.account!, chain: wallet.chain, to, data, ...(g ? { gas: g } : {}) });
          const r = await pub.waitForTransactionReceipt({ hash: h });
          if (r.status !== "success") throw fail(400, `reverted on chain (${h})`);
          return h;
        };
        let h: Hex;
        if (!staged) h = await send(body.to, body.data, (gas * 12n) / 10n);
        else {
          // too large for one transaction (post-quantum proofs): the parts go to Gloam's proof stage first, then forward
          const plan = cloakStagePlan(await pub.getChainId(), body.to, body.data)!;
          if (!(await proofStageReady(pub, plan.stage))) throw fail(503, PROOF_STAGE_NOT_READY_MESSAGE);
          for (const w of remainingWrites(plan, await writtenParts(pub, plan))) await send(plan.stage, w.data as Hex);
          h = await send(plan.stage, plan.forward as Hex);
        }
        return { hash: h, cost: before - (await pub.getBalance({ address: me })) };
      });
      spent += cost;
      bySender.set(sender, (bySender.get(sender) ?? 0n) + cost);
      const cur = perSeat.get(dayKey);
      perSeat.set(dayKey, { day, n: cur && cur.day === day ? cur.n + 1 : 1 });
      log(`[seats] ${app.name} ${fn} ${account} ${hash} cost ${cost}`);
      return hash;
    } finally {
      reserved -= guess;
      inflight.delete(lockKey);
    }
  }

  const stats = () => ({ spentWei: spent, budgetWei: hourly, address: me });
  return Object.assign(relay, { stats, serves: (to: string) => bids.has(lc(to)) });
}

/** For tests and tools: the ownerCall data a seat would send (as the apps build it), to check the rules directly. */
export const seatAbi = SEAT_ABI;
export const encodeApprove = (spender: Address, amount: bigint): Hex => encodeFunctionData({ abi: ERC20, functionName: "approve", args: [spender, amount] });
