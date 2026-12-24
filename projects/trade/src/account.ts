/**
 * The trading account: one lasting address per private account, from which the trader buys and sells.
 *
 *   key      made on the device from the private account's seed (tradingKey), never stored, sent or shown. The same
 *            wallet gives the same account on any device.
 *   fund     private notes leave Gloam's vault straight to the account (the relay sends each unshield), in standard
 *            pieces, never the exact cost of one trade. A little HYPE goes with the first funding, for gas.
 *   trade    the account signs and sends CloakTradeRouter.swap itself: one transaction (two when the router has to be
 *            approved for the asset it pulls, always for that exact amount). No proof, keeper or tip per trade, so a
 *            funded account trades with every relay down. Sale proceeds stay in the account for the next trade.
 *   cash out the account pays its own receive address (homeIndex: a hashed number, so it never shows which account
 *            of how many it is), which shields what it gets into the private balance (collectReceived for HYPE,
 *            collectAsset for USDC and KNTQ).
 *   change   accounts are numbered 0, 1, 2, ... from the same seed. The current one is the highest used; a new one
 *            becomes current when it is first funded. Nothing ever moves directly between two accounts: money goes
 *            through the private balance, and tokens stay where they were bought until sold there.
 *
 * The main wallet never signs for, funds, or receives from the account on chain. What is public: the account, its
 * balance and every trade it makes, all linked to each other; the vault paying it; it paying a receive address. What
 * is hidden: which wallet it belongs to.
 *
 * Nothing is kept only on the device. A new device derives the same account and reads its balances, the tokens our
 * routers sent it (never a token someone else sent), and anything still waiting at its receive address.
 */
import {
  createWalletClient, custom, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseEther, parseEventLogs, toHex,
  type Address, type Hex, type PublicClient, type TransactionReceipt,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { GloamCore } from "@cloakely/sdk";
import { HYPE, PRIVACY, STANDARD_SIZES, collectAsset, deriveNotes, exitFeeBps, grossFor, recoverNotes, vaultTakes, type NoteAccount, type Status } from "@privacy-for-elysium/eloscape";
import {
  ASCEND, ERC20, KNTQ, PAY_ASSETS, ROUTER_ABI, TRADE_ROUTERS, USDC, deadlineOf, findMarket, isHype, lc, minOutFor, orderFor, payBalance, quote, quoteHops,
  simulateOrder, slipOf, swapCall, tokenBalance, unknownMarket, type Market, type Quoted,
} from "./market.js";

/** What trading needs from the private account (the SDK's GloamPrivate): its vault cores and receive addresses. */
export interface TradeAccount extends NoteAccount {
  cores: GloamCore[];
  receiveAddress(n: number): Promise<Address>;
  collectReceived(n: number, onStatus?: Status): Promise<unknown[]>;
}
const coreOf = (a: TradeAccount) => deriveNotes(a).cores.find((c) => lc(c.config.pool) === lc(PRIVACY.gloamVault)) ?? a.cores[0];

export interface TradeSetup {
  /** Our CloakTradeRouter that new trades use (the newest). */
  router: Address;
  /** Every router of ours, newest first (TRADE_ROUTERS by default; `router` is always included): holdings bought through any of them are found. */
  routers?: Address[];
  /** Which trading account (0, 1, 2, ...; findAccounts gives the current one). */
  index?: number;
  /** The connected wallet. Never touched on chain; only used to refuse sending a trade's output to it. */
  owner?: Address;
}
/** Every router of ours this setup knows, newest first. */
export const routersOf = (s: TradeSetup): Address[] => [...new Set([s.router, ...(s.routers ?? TRADE_ROUTERS)].map(lc))] as Address[];

// ── the account ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Domain of the trading account's key. Fixed for good: once money sits in an account, its derivation can't change. */
export const TRADE_ACCOUNT_DOMAIN = "cloak-trade-account-v1";
/** HYPE the account keeps for gas. At ~0.5 gwei a trade costs ~0.0001-0.0005 HYPE, so this covers well over 100. */
export const GAS_RESERVE = parseEther("0.02");
/** Domain of each account's home receive index. Fixed for good, like the account's own. */
export const TRADE_HOME_DOMAIN = "cloak-trade-home-v1";
/**
 * Home receive indexes are 2^42 + a 40-bit hash: clear of every other range in use (10M to 1.01B, 2B, 4B to 5B, 2^40
 * Montra terms, 2^41 to 2^41 + 2^40 launch routes). Hashed, because a receive index is public when it shields: plain
 * numbers (base + index) would show whose second or third account a cash-out came from.
 */
export const TRADE_HOME_BASE = 2 ** 42;
/** Suggest a new account after this many trades (and again after each as many more). */
export const TRADES_BEFORE_NEW_ACCOUNT = 10;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * The key of trading account `index`: keccak256(abi.encode(TRADE_ACCOUNT_DOMAIN, noteSeed, index)) brought into the
 * curve's range, as HyperFlow's identities are made. It says nothing about the private account or the wallet, and
 * nothing else can be derived from it.
 */
export function tradingKey(core: GloamCore, index = 0): Hex {
  if (!Number.isInteger(index) || index < 0) throw new Error("A trading account's number is a whole number from 0.");
  const k = BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }], [TRADE_ACCOUNT_DOMAIN, core.keys.noteSeed, BigInt(index)])));
  return toHex((k % (SECP_N - 1n)) + 1n, { size: 32 });
}

/** The receive-address number trading account `index` cashes out through. */
export function homeIndex(core: GloamCore, index = 0): number {
  if (!Number.isInteger(index) || index < 0) throw new Error("A trading account's number is a whole number from 0.");
  const h = BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }], [TRADE_HOME_DOMAIN, core.keys.noteSeed, BigInt(index)])));
  return TRADE_HOME_BASE + Number(h % 2n ** 40n);
}

export interface TradingAccount {
  index: number;
  address: Address;
  /** Signs the account's own transactions. In memory only. */
  signer: PrivateKeyAccount;
  /** Its receive-address number for cash-outs. */
  home: number;
}

export function tradingAccount(acct: TradeAccount, index = 0): TradingAccount {
  const core = coreOf(acct);
  const signer = privateKeyToAccount(tradingKey(core, index));
  return { index, address: signer.address, signer, home: homeIndex(core, index) };
}

export interface Balances {
  hype: bigint;
  usdc: bigint;
  kntq: bigint;
}
export async function balancesOf(pub: PublicClient, who: Address): Promise<Balances> {
  const [hype, usdc, kntq] = await Promise.all([pub.getBalance({ address: who }), tokenBalance(pub, USDC, who), tokenBalance(pub, KNTQ, who)]);
  return { hype, usdc, kntq };
}
/** The account's balance of an asset it can pay with (HYPE, KNTQ, USDC). */
export const balanceOf = (b: Balances, asset: Address) => (isHype(asset) ? b.hype : lc(asset) === lc(USDC) ? b.usdc : lc(asset) === lc(KNTQ) ? b.kntq : 0n);

/** How many of the owner's accounts past this one sendToOf also refuses (a new one may be started any time). */
const OWN_LOOKAHEAD = 2;
/**
 * A trade's output may go elsewhere (a cold wallet, a fresh address), but never to zero, a router, the trader's own
 * wallet, or another of their trading accounts (that would link the two accounts for good).
 */
function sendToOf(acct: TradeAccount, to: Address | undefined, s: TradeSetup, own: TradingAccount): Address | undefined {
  if (!to || lc(to) === lc(own.address)) return undefined;
  if (BigInt(to) === 0n || routersOf(s).includes(lc(to) as Address)) throw new Error("That address can't receive a trade.");
  if (s.owner && lc(to) === lc(s.owner)) throw new Error("Sending it to your own wallet would link your wallet to your trading account for good.");
  for (let i = 0; i <= own.index + OWN_LOOKAHEAD; i++)
    if (lc(tradingAccount(acct, i).address) === lc(to)) throw new Error("That is another of your trading accounts. Sending to it would link the two for good. Cash out, then add funds to the other one instead.");
  return to;
}

// ── sending ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The account sent something at the same moment from elsewhere (another tab or device), so this send's outcome can't
 * be known. Nothing was sent twice. Look at the account again and start over with a fresh quote.
 */
export class SendUnsure extends Error {}

const queues = new Map<string, Promise<unknown>>();
/** One send at a time per account: in this page, and across tabs where the browser offers locks. */
function oneAtATime<T>(who: Address, f: () => Promise<T>): Promise<T> {
  const key = lc(who);
  const locks = (globalThis as { navigator?: { locks?: { request(name: string, f: () => Promise<T>): Promise<T> } } }).navigator?.locks;
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(() => (locks ? locks.request(`cloak-trade-${key}`, f) : f()));
  queues.set(key, run.catch(() => {}));
  return run;
}
const firstLine = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
const NONCE_TAKEN = /nonce too low|already known|nonce has already been used|replacement transaction underpriced|known transaction/i;

/**
 * Send a transaction from the trading account and wait for it. Simulated first (the gas estimate runs it), signed
 * here with the pending nonce, and sent raw, so its hash is known before it leaves. If sending fails for any reason
 * (a dropped response included), the chain is asked for that hash before anything else: a send that landed is never
 * sent again.
 */
export async function sendFrom(pub: PublicClient, ta: TradingAccount, tx: { to: Address; data?: Hex; value?: bigint }): Promise<TransactionReceipt> {
  return oneAtATime(ta.address, async () => {
    const wallet = createWalletClient({ account: ta.signer, chain: pub.chain, transport: custom({ request: pub.request as never }) });
    const nonce = await pub.getTransactionCount({ address: ta.address, blockTag: "pending" });
    const req = await wallet.prepareTransactionRequest({ account: ta.signer, chain: pub.chain, to: tx.to, data: tx.data, value: tx.value ?? 0n, nonce } as never);
    const raw = await wallet.signTransaction(req as never);
    const hash = keccak256(raw);
    try {
      await pub.sendRawTransaction({ serializedTransaction: raw });
    } catch (e) {
      const landed = await pub.waitForTransactionReceipt({ hash, timeout: 20_000, pollingInterval: 1_000 }).catch(() => null);
      if (landed) return done(landed);
      if (NONCE_TAKEN.test(firstLine(e))) throw new SendUnsure("Your trading account sent something else at the same moment (another tab or device). Nothing was sent twice. Check your balance and try again.");
      throw e;
    }
    return done(await pub.waitForTransactionReceipt({ hash, timeout: 300_000 }));
  });
}
function done(r: TransactionReceipt): TransactionReceipt {
  if (r.status !== "success") throw new Error(`The transaction failed (${r.transactionHash}).`);
  return r;
}

/** The account doesn't hold enough: add `short` of `asset` (shown to the trader, who can add funds and carry on). */
export class NeedsFunds extends Error {
  constructor(readonly asset: Address, readonly short: bigint, message: string) {
    super(message);
  }
}
/** HYPE a step needs for gas: twice the price, for `gas` units. */
const gasFor = async (pub: PublicClient, gas: bigint) => (await pub.getGasPrice()) * 2n * gas;
const APPROVE_GAS = 80_000n;
const SWAP_GAS = 900_000n;

/** Approve the router for exactly `amount`: no standing approval is ever left behind on a trading account. */
async function approveExact(pub: PublicClient, ta: TradingAccount, token: Address, router: Address, amount: bigint): Promise<void> {
  const has = await pub.readContract({ address: token, abi: ERC20, functionName: "allowance", args: [ta.address, router] });
  if (has === amount) return;
  await sendFrom(pub, ta, { to: token, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [router, amount] }) });
}

/** What the router's Swapped event says the trade brought. */
function swappedOut(r: TransactionReceipt, router: Address): bigint {
  const ev = (parseEventLogs({ abi: ROUTER_ABI, logs: r.logs }) as { address: Address; eventName?: string; args: unknown }[]).find((l) => l.eventName === "Swapped" && lc(l.address) === lc(router));
  return (ev?.args as { amountOut?: bigint } | undefined)?.amountOut ?? 0n;
}

// ── funding ──────────────────────────────────────────────────────────────────────────────────────────────────────

const unit = (x: number, d: number) => BigInt(Math.round(x * 1e6)) * 10n ** BigInt(d - 6);
/** The standard pieces each asset is added in, largest first. Every piece is its own private note. */
export const FUND_SIZES: Record<string, bigint[]> = {
  [lc(HYPE)]: STANDARD_SIZES,
  [lc(USDC)]: [1000, 500, 200, 100, 50, 20, 10, 5, 2, 1].map((x) => unit(x, 6)),
  [lc(KNTQ)]: [1000, 500, 200, 100, 50, 20, 10, 5, 2, 1, 0.5, 0.2, 0.1].map((x) => unit(x, 18)),
};
/** At most this many pieces for an amount up to four of the largest size (more of the largest past that). */
export const MAX_PIECES = 4;

/**
 * The pieces `amount` is added in: rounded up to the finest step that needs at most MAX_PIECES standard pieces. The
 * total is shown before the trader confirms; it is at least `amount`, often a round figure above it.
 */
export function fundingPieces(asset: Address, amount: bigint): bigint[] {
  const sizes = FUND_SIZES[lc(asset)];
  if (!sizes) throw new Error("Only HYPE, KNTQ and USDC can be added to the trading account.");
  if (amount <= 0n) throw new Error("Nothing to add.");
  const largest = sizes[0];
  if (amount > largest * BigInt(MAX_PIECES)) {
    const n = (amount + largest - 1n) / largest;
    if (n > 25n) throw new Error("Add that in a few steps, a little at a time.");
    return Array.from({ length: Number(n) }, () => largest);
  }
  for (const step of [...sizes].reverse()) {
    let left = ((amount + step - 1n) / step) * step;
    const pieces: bigint[] = [];
    for (const s of sizes) if (s >= step) while (left >= s) (pieces.push(s), (left -= s));
    if (left === 0n && pieces.length <= MAX_PIECES) return pieces;
  }
  return [largest];
}

export interface FundingPlan {
  index: number;
  asset: Address;
  /** The pieces that will arrive, largest first; a HYPE piece for gas comes first when the account is low. */
  pieces: { asset: Address; amount: bigint; gas?: boolean }[];
  /** What arrives in the account, of `asset` (gas not counted). */
  total: bigint;
  /** HYPE added for gas (0 when the account has enough). */
  gas: bigint;
  /** What leaves the private balance, per asset: each piece plus Gloam's exit fee. */
  cost: { asset: Address; amount: bigint }[];
  /** The account's balances when planned: a retry sends only the pieces that haven't arrived since. */
  start: Balances;
}

export async function planFunding(acct: TradeAccount, asset: Address, amount: bigint, index = 0): Promise<FundingPlan> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  if (!PAY_ASSETS.some((a) => lc(a) === lc(asset))) throw new Error("Only HYPE, KNTQ and USDC can be added to the trading account.");
  const ta = tradingAccount(acct, index);
  const [start, fee] = await Promise.all([balancesOf(pub, ta.address), exitFeeBps(pub)]);
  const gas = start.hype < GAS_RESERVE / 2n ? GAS_RESERVE : 0n;
  const main = fundingPieces(asset, amount).map((a) => ({ asset, amount: a }));
  const pieces = [...(gas ? [{ asset: HYPE, amount: gas, gas: true }] : []), ...main];
  const costs = new Map<string, bigint>();
  for (const p of pieces) costs.set(lc(p.asset), (costs.get(lc(p.asset)) ?? 0n) + grossFor(p.amount, fee));
  return {
    index, asset, pieces, gas, start,
    total: main.reduce((s, p) => s + p.amount, 0n),
    cost: [...costs].map(([a, amount]) => ({ asset: a as Address, amount })),
  };
}

/** HYPE a funding may lose to the account's own gas while it runs, and still count a piece as arrived. */
const GAS_SLACK = parseEther("0.0005");

/**
 * Send a plan's pieces from the private balance to the trading account, one private note each, by the relay. Run it
 * again after an interruption: pieces that already arrived (by the account's balances against the plan's start) are
 * not sent again. `spacingMs` spreads the pieces out in time.
 */
export async function fundTradingAccount(acct: TradeAccount, plan: FundingPlan, o: { spacingMs?: number } = {}, onStatus: Status = () => {}): Promise<{ sent: number }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const ta = tradingAccount(acct, plan.index);
  const now = await balancesOf(pub, ta.address);
  const arrived = new Map<string, bigint>();
  for (const a of [HYPE, USDC, KNTQ]) {
    const d = balanceOf(now, a) - balanceOf(plan.start, a) + (isHype(a) ? GAS_SLACK : 0n);
    arrived.set(lc(a), d > 0n ? d : 0n);
  }
  const fee = await exitFeeBps(pub);
  const exclude = new Set<bigint>();
  let sent = 0;
  for (const [i, p] of plan.pieces.entries()) {
    const have = arrived.get(lc(p.asset)) ?? 0n;
    if (have >= p.amount) {
      arrived.set(lc(p.asset), have - p.amount);
      continue;
    }
    if (sent > 0 && o.spacingMs) await new Promise((r) => setTimeout(r, o.spacingMs));
    const sym = isHype(p.asset) ? "HYPE" : lc(p.asset) === lc(USDC) ? "USDC" : "KNTQ";
    onStatus(p.gas ? "Adding a little HYPE for gas" : `Adding ${sym} to your trading account (${i + 1 - (plan.gas ? 1 : 0)} of ${plan.pieces.length - (plan.gas ? 1 : 0)})`);
    const before = await payBalance(pub, p.asset, ta.address);
    const note = await core.exactNote(p.asset, grossFor(p.amount, fee), onStatus, exclude);
    exclude.add(note.commitment);
    const s = await core.spendProof(note, ta.address, onStatus);
    await core.config.submit({
      kind: "unshield",
      to: PRIVACY.gloamVault,
      data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [s.proof, s.root, s.nullifier, s.asset, ta.address, s.amount] }),
    });
    await waitFor("the funds to arrive", async () => (await payBalance(pub, p.asset, ta.address)) >= before + p.amount - (isHype(p.asset) ? GAS_SLACK : 0n));
    sent++;
  }
  return { sent };
}
const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);

async function waitFor(what: string, ok: () => Promise<boolean>, ms = 180_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) if (await ok()) return;
  throw new Error(`Timed out waiting for ${what}. Look again in a minute: nothing is lost, and adding funds again sends only what didn't arrive.`);
}

// ── trading ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Buy privately: the trading account pays `amount` of the token's pairing (HYPE, KNTQ or USDC) for the token. If the
 * account holds too little, NeedsFunds says how much to add. The bound is the quote the trader confirmed (`quoted`),
 * or the one taken when the buy started, checked before anything is sent and again by the router. With `to`, the
 * tokens go to that address instead (public from there on).
 */
export async function buyPrivately(
  acct: TradeAccount,
  s: TradeSetup,
  m: Market,
  p: { amount: bigint; slippageBps?: number; quoted?: Quoted; to?: Address },
  onStatus: Status = () => {},
): Promise<{ got: bigint; txs: Hex[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const ta = tradingAccount(acct, s.index ?? 0);
  // only what the vault takes back: a sale's proceeds must be able to come home
  if (!(await vaultTakes(pub, m.pay))) throw new Error(`Gloam's vault doesn't take ${m.paySymbol} back right now, so ${m.symbol} can't be bought privately.`);
  if (p.amount <= 0n) throw new Error("Nothing to buy with.");
  const slip = slipOf(p.slippageBps);
  const to = sendToOf(acct, p.to, s, ta);
  const now = await quote(pub, s.router, m, "buy", p.amount);
  if (p.quoted) minOutFor(now, p.amount, slip, p.quoted);
  const quoted = p.quoted ?? { amountIn: p.amount, out: now };
  const hype = isHype(m.pay);
  const gas = await gasFor(pub, SWAP_GAS + (hype ? 0n : APPROVE_GAS));
  const b = await balancesOf(pub, ta.address);
  if (hype && b.hype < p.amount + gas) throw new NeedsFunds(HYPE, p.amount + gas - b.hype, "Not enough HYPE in your trading account. Add funds first.");
  if (!hype && balanceOf(b, m.pay) < p.amount) throw new NeedsFunds(m.pay, p.amount - balanceOf(b, m.pay), `Not enough ${m.paySymbol} in your trading account. Add funds first.`);
  if (!hype && b.hype < gas) throw new NeedsFunds(HYPE, gas - b.hype, "Your trading account needs a little HYPE for gas. Add some first.");
  const txs: Hex[] = [];
  if (!hype) {
    onStatus(`Approving ${m.paySymbol}`);
    await approveExact(pub, ta, m.pay, s.router, p.amount);
  }
  onStatus(`Buying ${m.symbol}`);
  const o = orderFor(m, "buy", p.amount, { deadline: await deadlineOf(pub), to });
  const expect = await simulateOrder(pub, s.router, o, ta.address);
  const call = swapCall({ ...o, minOut: minOutFor(expect, p.amount, slip, quoted) });
  const r = await sendFrom(pub, ta, { to: s.router, data: call.data, value: call.value });
  txs.push(r.transactionHash);
  return { got: swappedOut(r, s.router), txs };
}

/**
 * Sell privately: `shareBps` of the account's holding of the token (10,000 for all). What it brings stays in the
 * trading account for the next trade (cashOut takes it to the private balance), or with `to`, goes to that address.
 */
export async function sellPrivately(
  acct: TradeAccount,
  s: TradeSetup,
  m: Market,
  p: { shareBps?: number; slippageBps?: number; quoted?: Quoted; to?: Address } = {},
  onStatus: Status = () => {},
): Promise<{ sold: bigint; got: bigint; txs: Hex[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const ta = tradingAccount(acct, s.index ?? 0);
  const share = p.shareBps ?? 10_000;
  if (!Number.isInteger(share) || share < 1 || share > 10_000) throw new Error("Sell between 0.01% and 100% of a holding.");
  if (!m.sell.length) throw new Error(`${m.symbol || "This token"} can't be traded right now: its market couldn't be read.`);
  const slip = slipOf(p.slippageBps);
  const to = sendToOf(acct, p.to, s, ta);
  const held = await tokenBalance(pub, m.token, ta.address);
  const sold = (held * BigInt(share)) / 10_000n;
  if (sold === 0n) throw new Error("Nothing to sell.");
  const now = await quoteHops(pub, m.sell, sold);
  if (p.quoted) minOutFor(now, sold, slip, p.quoted);
  const quoted = p.quoted ?? { amountIn: sold, out: now };
  const gas = await gasFor(pub, SWAP_GAS + APPROVE_GAS);
  const hype = await pub.getBalance({ address: ta.address });
  if (hype < gas) throw new NeedsFunds(HYPE, gas - hype, "Your trading account needs a little HYPE for gas. Add some first.");
  onStatus(`Approving ${m.symbol}`);
  await approveExact(pub, ta, m.token, s.router, sold);
  onStatus(`Selling ${m.symbol}`);
  const o = orderFor(m, "sell", sold, { deadline: await deadlineOf(pub), to });
  const expect = await simulateOrder(pub, s.router, o, ta.address);
  const call = swapCall({ ...o, minOut: minOutFor(expect, sold, slip, quoted) });
  const r = await sendFrom(pub, ta, { to: s.router, data: call.data, value: call.value });
  return { sold, got: swappedOut(r, s.router), txs: [r.transactionHash] };
}

// ── cashing out ──────────────────────────────────────────────────────────────────────────────────────────────────

const TRANSFER_GAS = 70_000n;

/**
 * Move `amount` of an asset (HYPE, KNTQ or USDC) from the trading account into the private balance: the account pays
 * its own receive address, which shields it. HYPE keeps GAS_RESERVE behind unless `all`. If the vault can't take it
 * all now (its deposit caps), the rest waits at the receive address: finishCashOut moves it later.
 * Tokens the vault doesn't hold can't go home this way: sell them first.
 */
export async function cashOut(
  acct: TradeAccount,
  asset: Address,
  p: { amount?: bigint; all?: boolean; index?: number } = {},
  onStatus: Status = () => {},
): Promise<{ sent: bigint; moved: Waiting[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  if (!PAY_ASSETS.some((a) => lc(a) === lc(asset))) throw new Error("Only HYPE, KNTQ and USDC go back into the private balance. Sell other tokens first.");
  const ta = tradingAccount(acct, p.index ?? 0);
  const home = await acct.receiveAddress(ta.home);
  const gas = await gasFor(pub, TRANSFER_GAS);
  const b = await balancesOf(pub, ta.address);
  let sent: bigint;
  if (isHype(asset)) {
    const max = b.hype - (p.all ? gas : GAS_RESERVE > gas ? GAS_RESERVE : gas);
    sent = p.amount ?? max;
    if (sent <= 0n || sent > max) throw new Error(p.all ? "Not enough HYPE to cash out." : "That would leave too little HYPE for gas. Cash out less, or everything.");
    onStatus("Sending it to your private balance");
    await sendFrom(pub, ta, { to: home, value: sent });
  } else {
    const have = balanceOf(b, asset);
    sent = p.amount ?? have;
    if (sent <= 0n || sent > have) throw new Error("Not that much in your trading account.");
    if (b.hype < gas) throw new NeedsFunds(HYPE, gas - b.hype, "Your trading account needs a little HYPE for gas. Add some first.");
    onStatus("Sending it to your private balance");
    await sendFrom(pub, ta, { to: asset, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [home, sent] }) });
  }
  const before = await waitingAt(pub, home);
  await finishCashOut(acct, ta.index, onStatus);
  const after = await waitingAt(pub, home);
  const moved = before.map((w) => ({ asset: w.asset, amount: w.amount - (after.find((x) => x.asset === w.asset)?.amount ?? 0n) })).filter((w) => w.amount > 0n);
  return { sent, moved };
}

export interface Waiting {
  asset: Address;
  amount: bigint;
}
async function waitingAt(pub: PublicClient, home: Address): Promise<Waiting[]> {
  const b = await balancesOf(pub, home);
  return [
    { asset: HYPE, amount: b.hype },
    { asset: USDC, amount: b.usdc },
    { asset: KNTQ, amount: b.kntq },
  ].filter((w) => w.amount > 0n);
}

/** Shield whatever waits at the trading account's receive address (a cash-out cut off, or held back by the vault's caps). Safe to repeat. */
export async function finishCashOut(acct: TradeAccount, index = 0, onStatus: Status = () => {}): Promise<Waiting[]> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const n = tradingAccount(acct, index).home;
  const home = await acct.receiveAddress(n);
  const waiting = await waitingAt(pub, home);
  if (!waiting.length) return [];
  onStatus("Moving it into your private balance");
  if (waiting.some((w) => isHype(w.asset))) await acct.collectReceived(n, onStatus);
  for (const w of waiting) if (!isHype(w.asset) && (await vaultTakes(pub, w.asset))) await collectAsset(acct, n, w.asset, onStatus);
  return waitingAt(pub, home);
}

// ── finding everything ───────────────────────────────────────────────────────────────────────────────────────────

/** A token the trading account holds. */
export interface Holding {
  market: Market;
  tokens: bigint;
  /** False when the token's market can't be read now: it is still held, just not tradable until it can be read. */
  known: boolean;
}

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const word = (a: Address) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex;

/**
 * The tokens that reached `who` out of one of our routers (a buy), from the chain's Transfer logs in chunks. A token
 * anyone else sends the account is never even read, so junk and scam tokens are never listed.
 */
export async function tokensBought(pub: PublicClient, who: Address, routers: Address[], o: { fromBlock?: bigint; logChunk?: bigint } = {}): Promise<Address[]> {
  const head = await pub.getBlockNumber();
  const chunk = o.logChunk ?? 5_000_000n;
  const found = new Set<string>();
  for (let from = o.fromBlock ?? 0n; from <= head; from += chunk) {
    const end = from + chunk - 1n > head ? head : from + chunk - 1n;
    const logs = (await pub.request({
      method: "eth_getLogs",
      params: [{ topics: [TRANSFER_TOPIC, routers.map(word), word(who)], fromBlock: toHex(from), toBlock: toHex(end) }],
    } as never)) as { address: Address; topics: Hex[] }[];
    // ERC20 Transfer has 3 topics (an NFT's has 4)
    for (const l of logs) if (l.topics.length === 3) found.add(lc(l.address));
  }
  const skip = [...PAY_ASSETS, ASCEND.whype].map(lc);
  return [...found].filter((t) => !skip.includes(t)) as Address[];
}

/**
 * Everything the trading account holds, from the chain alone: its balances, each token our routers sent it that it
 * still holds (a token whose market can't be read now is kept, known: false), and anything waiting at its receive
 * address (finishCashOut moves it). Notes a lost device never announced come back first (recoverNotes).
 */
export async function recoverTrading(
  acct: TradeAccount,
  s: TradeSetup,
  o: { fromBlock?: bigint; logChunk?: bigint; skipNotes?: boolean } = {},
): Promise<{ account: Address; balances: Balances; holdings: Holding[]; waiting: Waiting[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const ta = tradingAccount(acct, s.index ?? 0);
  if (!o.skipNotes) await recoverNotes(acct, { logChunk: o.logChunk }).catch(() => 0);
  const [balances, tokens, waiting] = await Promise.all([
    balancesOf(pub, ta.address),
    tokensBought(pub, ta.address, routersOf(s), o),
    acct.receiveAddress(ta.home).then((h) => waitingAt(pub, h)),
  ]);
  return { account: ta.address, balances, holdings: await holdingsFrom(pub, ta.address, tokens), waiting };
}

/** The account's holding of each of these tokens (none held: left out; a balance that can't be read: kept, unknown). */
export async function holdingsFrom(pub: PublicClient, who: Address, tokens: Address[]): Promise<Holding[]> {
  const out: Holding[] = [];
  for (const token of tokens) {
    const held = await tokenBalance(pub, token, who).catch(() => null);
    if (held === 0n) continue;
    const market = await findMarket(pub, token).then(
      (m) => ({ m, known: true }),
      async () => ({ m: unknownMarket(token, (await pub.readContract({ address: token, abi: ERC20, functionName: "symbol" }).catch(() => "")) as string, HYPE), known: false }),
    );
    out.push({ market: market.m, tokens: held ?? 0n, known: market.known && held !== null });
  }
  return out;
}

/** What a holding is worth now, in its pairing (0 when no quote can be had). */
export const worthOf = (pub: PublicClient, h: Holding) => (h.tokens > 0n && h.market.sell.length ? quoteHops(pub, h.market.sell, h.tokens).catch(() => 0n) : Promise.resolve(0n));

// ── more than one account ────────────────────────────────────────────────────────────────────────────────────────

/** Has trading account `index` ever been used: sent anything, or held anything, or had a cash-out wait at its home. */
export async function accountUsed(acct: TradeAccount, index: number): Promise<boolean> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const ta = tradingAccount(acct, index);
  const [nonce, b, w] = await Promise.all([
    pub.getTransactionCount({ address: ta.address }),
    balancesOf(pub, ta.address),
    acct.receiveAddress(ta.home).then((h) => waitingAt(pub, h)),
  ]);
  return nonce > 0 || b.hype > 0n || b.usdc > 0n || b.kntq > 0n || w.length > 0;
}

/**
 * The owner's trading accounts, from the chain alone: index 0, 1, 2, ... while used, plus one more checked past the
 * first unused (a funding cut off before its first piece leaves no gap after it). `current` is the highest used (0
 * when none is), the one new trades come from. `next` is the account "Start a new account" funds.
 */
export async function findAccounts(acct: TradeAccount, o: { lookahead?: number; max?: number } = {}): Promise<{ used: number[]; current: number; next: number }> {
  const used: number[] = [];
  const look = o.lookahead ?? 1;
  for (let i = 0, misses = 0; i < (o.max ?? 1000) && misses <= look; i++) {
    if (await accountUsed(acct, i)) (used.push(i), (misses = 0));
    else misses++;
  }
  const current = used.length ? used[used.length - 1] : 0;
  return { used, current, next: used.length ? current + 1 : 0 };
}

const SWAPPED_TOPIC = keccak256(toHex("Swapped(address,address,address,uint256,uint256,uint256,address)"));
/** How many trades (router swaps) the account has made, from the routers' Swapped events (their caller is indexed). Approvals and cash-outs don't count. */
export async function tradeCount(pub: PublicClient, who: Address, routers: Address[], o: { fromBlock?: bigint; logChunk?: bigint } = {}): Promise<number> {
  const head = await pub.getBlockNumber();
  const chunk = o.logChunk ?? 5_000_000n;
  let n = 0;
  for (let from = o.fromBlock ?? 0n; from <= head; from += chunk) {
    const end = from + chunk - 1n > head ? head : from + chunk - 1n;
    const logs = (await pub.request({ method: "eth_getLogs", params: [{ address: routers, topics: [SWAPPED_TOPIC, word(who)], fromBlock: toHex(from), toBlock: toHex(end) }] } as never)) as unknown[];
    n += logs.length;
  }
  return n;
}

/** Whether to suggest a new account: after every TRADES_BEFORE_NEW_ACCOUNT trades not yet dismissed. Best when the account is empty. */
export function suggestNewAccount(trades: number, dismissedAt = 0): boolean {
  return trades >= TRADES_BEFORE_NEW_ACCOUNT && trades >= dismissedAt + TRADES_BEFORE_NEW_ACCOUNT;
}

export interface AccountView {
  index: number;
  account: Address;
  balances: Balances;
  holdings: Holding[];
  waiting: Waiting[];
  trades: number;
  /** Holds nothing and nothing waits: an older account like this needs no attention. */
  empty: boolean;
}

/**
 * Every trading account of the owner, from the chain alone (any device, nothing stored): which is current, and for
 * each used one its balances, holdings, unfinished cash-out and trade count. Notes a lost device never announced come
 * back first, once.
 */
export async function recoverTradingAll(
  acct: TradeAccount,
  s: TradeSetup,
  o: { fromBlock?: bigint; logChunk?: bigint } = {},
): Promise<{ current: number; next: number; accounts: AccountView[] }> {
  const pub = coreOf(acct).config.publicClient as PublicClient;
  await recoverNotes(acct, { logChunk: o.logChunk }).catch(() => 0);
  const { used, current, next } = await findAccounts(acct);
  const indexes = used.length ? used : [0];
  const accounts: AccountView[] = [];
  for (const index of indexes) {
    const r = await recoverTrading(acct, { ...s, index }, { ...o, skipNotes: true });
    const trades = await tradeCount(pub, r.account, routersOf(s), o);
    const b = r.balances;
    const empty = !r.holdings.some((h) => h.tokens > 0n) && !r.waiting.length && b.usdc === 0n && b.kntq === 0n && b.hype < parseEther("0.0005");
    accounts.push({ index, ...r, trades, empty });
  }
  return { current, next, accounts };
}

