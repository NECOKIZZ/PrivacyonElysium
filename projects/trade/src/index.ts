/**
 * Private trading on Elysium's launchpads (Montra and Ascend for now), straight from the private balance.
 *
 * A trader sees an ordinary token page: buy, sell, their holdings. Underneath, each holding is a **seat**: a one-time
 * account in Cloak's escrow (CloakGloamBids) that only the trader's private account can steer. Money goes vault →
 * seat → trade → back to the vault:
 *   1. open:  a private HYPE note (the seat's key note) leaves Gloam's vault straight to the seat's address. For a
 *             HYPE pair it is the whole purchase; for a token pair (KNTQ, USDC) a small key note opens the seat and
 *             the token follows it from the vault.
 *   2. trade: the seat buys and sells through CloakTradeRouter (ours: exact-input swaps on Elysium's Uniswap v4
 *             PoolManager, any hook), every call signed by the seat's key and sent by our keeper. The trader's wallet
 *             never appears; nothing on chain links the seat to it.
 *   3. home:  HYPE goes back into the vault through the escrow's own return (finish); a token (KNTQ, USDC) through
 *             the seat's own receive address (saleReceiveIndex), which shields it.
 * Only pairs Gloam's vault holds can be traded: what a sale brings must be able to go home.
 *
 * Nothing is kept only on the device. Every key comes from the private account: the seat's key from its note, its
 * rescue address and its sale receive address from the note's nullifier. So a new device finds every holding from
 * the chain (recoverPositions), finishes a sale that was cut off half way (the proceeds waiting at the seat or at its
 * receive address are brought home), and a seat left past its timeout is still sold from its rescue address
 * (sellFromRescue). The trader never sees a key.
 *
 * Every seat keeps trading through the router it was opened for (its label): our routers are a committed list
 * (DEPLOYMENTS), newest first, and the keeper serves them all, so a new router never strands an old holding. The
 * keeper is tipped what each trade costs it to send (it refuses less). Every note made on the way home is derived
 * (eloscape's notes.ts), so recoverNotes rebuilds whatever a lost device never announced.
 *
 * Checked on a fork of Elysium mainnet: test/trade.fork.ts, test/trade-recovery.fork.ts and test/lost-device.fork.ts.
 */
import {
  createWalletClient, custom, encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, parseAbi, parseEther, toHex, zeroAddress,
  type Abi, type Address, type Hex, type PublicClient, type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { GloamCore } from "@cloakely/sdk";
import {
  DEPLOYMENTS, HYPE, LEGACY_PRIVACY, PRIVACY, UNISWAP, arrivedOf, collectAsset, deriveNotes, exitFeeBps, fallbackIndex, grossFor, openSeat, recoverNotes, recoverSeats,
  returnSeat, seatCall, signSeatCall, vaultTakes, type FoundSeat, type NoteAccount, type ReceiveRoute, type Seat, type SeatDays, type Status,
} from "@privacy-for-elysium/eloscape";
import { PAD_ABI, montraPool, montraRouter } from "./pads.js";
import build from "./router.json";

export const ROUTER_ABI = build.CloakTradeRouter.abi as Abi;
/** Every CloakTradeRouter of ours, newest first (DEPLOYMENTS); new seats use the first. */
export const TRADE_ROUTERS: Address[] = DEPLOYMENTS.tradeRouters;
export const TRADE_ROUTER: Address | undefined = TRADE_ROUTERS[0];

export const ASCEND = {
  launchpad: "0xe0def4221b9840a610d4e7d55812a79a6431a8ec" as Address,
  factory: "0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19" as Address,
  whype: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address,
} as const;
export const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
export const KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0" as Address;
/** The pairs a token can be traded against privately: the assets Gloam's vault holds (each also checked live). */
export const PAY_ASSETS: Address[] = [HYPE, KNTQ, USDC];
/** Ascend's pools: the hook sets the fee (Uniswap v4's dynamic-fee flag), ticks 200 apart. */
const DYNAMIC_FEE = 0x800000;
const ASCEND_TICK_SPACING = 200;

/** Default life of a holding's seat: a year. */
export const TRADE_DAYS: SeatDays = 365;
/** The HYPE key note that opens a token-pair holding's seat (and pays its keeper tips). */
export const KEY_NOTE_HYPE = parseEther("0.02");
/** Each seat's own receive address for token sale proceeds: this base plus a number fixed by its note. */
export const SALE_RECEIVE_BASE = 4_000_000_000;

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const ASCEND_LP = parseAbi(["function poolCreator(bytes32) view returns (address)"]);
const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);
const BIDS_TIMEOUT = parseAbi(["function exitAfterTimeout((bytes32 nullifier, uint256 amount, address auction, address ownerKey, address fallbackTo, uint256 exitAfter) k, address[] tokens)"]);

/** What trading needs from the private account (the SDK's GloamPrivate): its vault cores and receive addresses. */
export interface TradeAccount extends NoteAccount {
  cores: GloamCore[];
  receiveAddress(n: number): Promise<Address>;
  collectReceived(n: number, onStatus?: Status): Promise<unknown[]>;
}
const coreOf = (a: TradeAccount) => deriveNotes(a).cores.find((c) => c.config.pool.toLowerCase() === PRIVACY.gloamVault.toLowerCase()) ?? a.cores[0];

// ── markets ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}
export interface Hop {
  key: PoolKey;
  zeroForOne: boolean;
}

/** A token and how to trade it from the private balance. */
export interface Market {
  /** "unknown": a token recovery found whose market can't be read right now (no route: it can be moved, not traded). */
  pad: "montra" | "ascend" | "unknown";
  token: Address;
  symbol: string;
  decimals: number;
  /** What it's bought with and sold for, from and to the private balance: HYPE (address zero), KNTQ or USDC. */
  pay: Address;
  paySymbol: string;
  payDecimals: number;
  /** The wrapped form a pool uses when HYPE goes in and out wrapped (Ascend's WHYPE); zero otherwise. */
  wrapper: Address;
  buy: Hop[];
  sell: Hop[];
}

const lc = (a: string) => a.toLowerCase();
const reverse = (hops: Hop[]): Hop[] => [...hops].reverse().map((h) => ({ key: h.key, zeroForOne: !h.zeroForOne }));
export const isHype = (a: Address) => lc(a) === lc(HYPE);
const PAY_META: Record<string, [string, number]> = { [lc(HYPE)]: ["HYPE", 18], [lc(KNTQ)]: ["KNTQ", 18], [lc(USDC)]: ["USDC", 6] };

/**
 * A Montra token, paid for in its own pairing when the vault holds it (HYPE, KNTQ, USDC), or with HYPE through two
 * pools for a token paired with a HYPE-paired Montra token. Any other pairing isn't tradable from the private balance.
 */
export async function montraMarket(pub: PublicClient, token: Address): Promise<Market> {
  const pool = await montraPool(pub, token);
  const hop = (p: typeof pool): Hop => ({ key: p.key as PoolKey, zeroForOne: p.buyZeroForOne });
  let buy: Hop[];
  let pay: Address;
  if (PAY_ASSETS.some((a) => lc(a) === lc(pool.quote)) && (await vaultTakes(pub, pool.quote))) {
    buy = [hop(pool)];
    pay = pool.quote;
  } else {
    const via = await montraPool(pub, pool.quote).catch(() => null);
    if (!via || !isHype(via.quote)) throw new Error(`${pool.symbol}'s pairing isn't one the private balance holds, so it can't be traded privately.`);
    buy = [hop(via), hop(pool)];
    pay = HYPE;
  }
  const [paySymbol, payDecimals] = PAY_META[lc(pay)];
  return { pad: "montra", token, symbol: pool.symbol, decimals: 18, pay, paySymbol, payDecimals, wrapper: zeroAddress, buy, sell: reverse(buy) };
}

/** The id of a v4 pool (keccak of its key), as the PoolManager computes it. */
export function poolIdOf(k: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  );
}

/**
 * An Ascend token. Its pool's key follows from the token alone (the pairing is WHYPE, KNTQ or USDC, the fee is the
 * hook's, ticks 200 apart, the launchpad is the hook), and the launchpad confirms it (poolCreator).
 */
export async function ascendMarket(pub: PublicClient, token: Address): Promise<Market> {
  for (const quote of [ASCEND.whype, KNTQ, USDC]) {
    const [c0, c1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
    const key: PoolKey = { currency0: c0, currency1: c1, fee: DYNAMIC_FEE, tickSpacing: ASCEND_TICK_SPACING, hooks: ASCEND.launchpad };
    const creator = await pub.readContract({ address: ASCEND.launchpad, abi: ASCEND_LP, functionName: "poolCreator", args: [poolIdOf(key)] }).catch(() => zeroAddress);
    if (lc(creator) === lc(zeroAddress)) continue;
    const wrapped = lc(quote) === lc(ASCEND.whype);
    const pay = wrapped ? HYPE : quote;
    if (!(await vaultTakes(pub, pay))) throw new Error("This token's pairing can't come back into the private balance right now.");
    const symbol = await pub.readContract({ address: token, abi: ERC20, functionName: "symbol" }).catch(() => "TOKEN");
    const buy: Hop[] = [{ key, zeroForOne: lc(c0) === lc(quote) }];
    const [paySymbol, payDecimals] = PAY_META[lc(pay)];
    return { pad: "ascend", token, symbol, decimals: 18, pay, paySymbol, payDecimals, wrapper: wrapped ? ASCEND.whype : zeroAddress, buy, sell: reverse(buy) };
  }
  throw new Error("Not an Ascend token.");
}

/** Montra or Ascend, whichever launched it. */
export async function findMarket(pub: PublicClient, token: Address): Promise<Market> {
  return montraMarket(pub, token).catch((e: Error) => ascendMarket(pub, token).catch(() => Promise.reject(e)));
}

// ── orders ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Order {
  route: Hop[];
  amountIn: bigint;
  minOut: bigint;
  deadline: bigint;
  nativeIn: boolean;
  nativeOut: boolean;
  wrapper: Address;
  tipTo: Address;
  tip: bigint;
  /** Who gets what the trade brings (zero: the seat that sends it). */
  to: Address;
}

/** The router order for a buy (the pairing in, the token out) or a sale (the token in, the pairing out). */
export function orderFor(m: Market, side: "buy" | "sell", amountIn: bigint, o: { minOut?: bigint; deadline?: bigint; tip?: bigint; tipTo?: Address; to?: Address } = {}): Order {
  const hype = isHype(m.pay);
  if (o.tip && (!o.tipTo || lc(o.tipTo) === lc(zeroAddress))) throw new Error("A tip needs someone to go to.");
  if (!(side === "buy" ? m.buy : m.sell).length) throw new Error(`${m.symbol || "This token"} can't be traded right now: its market couldn't be read.`);
  return {
    route: side === "buy" ? m.buy : m.sell,
    amountIn,
    minOut: o.minOut ?? 0n,
    deadline: o.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 600),
    nativeIn: side === "buy" && hype,
    nativeOut: side === "sell" && hype,
    wrapper: m.wrapper,
    tipTo: o.tip ? (o.tipTo ?? zeroAddress) : zeroAddress,
    tip: o.tip ?? 0n,
    to: o.to ?? zeroAddress,
  };
}

/**
 * An address a trade's output may be sent to instead of the seat: never zero, the router or a seat's own contracts.
 * Undefined means "keep it in the seat" (the usual: it stays private).
 */
function sendToOf(to: Address | undefined, router: Address): Address | undefined {
  if (!to) return undefined;
  if (lc(to) === lc(zeroAddress) || lc(to) === lc(router)) throw new Error("That address can't receive a trade.");
  return to;
}

/** The call for the router: the native HYPE it takes (the input when native, plus the tip unless the output pays it). */
export function swapCall(o: Order): { value: bigint; data: Hex } {
  const value = (o.nativeIn ? o.amountIn : 0n) + (o.nativeOut ? 0n : o.tip);
  return { value, data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "swap", args: [o] }) };
}

/**
 * What an order would bring, by running it on the current chain state from `from` (the seat, which holds the input
 * and has approved the router). Before a seat exists, a HYPE buy is run from an empty address given the HYPE.
 */
export async function simulateOrder(pub: PublicClient, router: Address, o: Order, from?: Address): Promise<bigint> {
  const c = swapCall({ ...o, minOut: 0n });
  const account = from ?? (`0x${"5e".repeat(20)}` as Address);
  const r = await pub.simulateContract({
    address: router, abi: ROUTER_ABI, functionName: "swap", args: [{ ...o, minOut: 0n }], value: c.value, account,
    ...(from ? {} : { stateOverride: [{ address: account, balance: c.value + parseEther("1") }] }),
  } as never);
  return r.result as unknown as bigint;
}

/** A quote that needs no seat: each pool's own exact-input quote, hop by hop (Montra's router quotes any v4 pool). */
export async function quoteHops(pub: PublicClient, hops: Hop[], amountIn: bigint): Promise<bigint> {
  const router = await montraRouter(pub);
  let amount = amountIn;
  for (const h of hops) {
    const r = await pub.simulateContract({ address: router, abi: PAD_ABI.montraRouter, functionName: "quoteExactIn", args: [h.key, h.zeroForOne, amount] } as never);
    amount = (r as { result: bigint }).result;
  }
  return amount;
}

/** Tokens for `amountIn` of the pairing (buy), or the pairing for `amountIn` tokens (sell), before any seat exists. */
export async function quote(pub: PublicClient, router: Address, m: Market, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  // the deadline from the chain's own clock (a device clock can be off)
  if (side === "buy" && isHype(m.pay)) return simulateOrder(pub, router, orderFor(m, "buy", amountIn, { deadline: await deadlineOf(pub) }));
  return quoteHops(pub, side === "buy" ? m.buy : m.sell, amountIn);
}

const less = (x: bigint, bps: number) => (x * BigInt(10_000 - bps)) / 10_000n;

/** Slippage up to 50%, in whole basis points. */
function slipOf(bps: number | undefined): number {
  const v = bps ?? 300;
  if (!Number.isInteger(v) || v < 0 || v > 5_000) throw new Error("Slippage must be between 0% and 50%.");
  return v;
}

/** The quote the trader saw and confirmed: `out` for `amountIn`. */
export interface Quoted {
  amountIn: bigint;
  out: bigint;
}

/**
 * The least an order may bring. Measured from the quote the trader confirmed (or, without one, the quote taken when
 * the trade started, before anything was sent), scaled to the amount really traded (which errs in the trader's favour
 * on a curve), not from the price at the moment of sending: someone who moves the pool between the quote and the
 * trade can't move the bound with it. Refuses before sending when the price has already moved past the slippage.
 * `tipOut`: what the order pays the keeper out of its output (a HYPE sale): quotes are before it, `expect` after.
 */
export function minOutFor(expect: bigint, amountIn: bigint, slippageBps: number, quoted?: Quoted, tipOut = 0n): bigint {
  const floor = less(expect, slippageBps);
  if (!quoted || quoted.amountIn <= 0n || quoted.out <= 0n) return floor;
  const scaled = less((quoted.out * amountIn) / quoted.amountIn, slippageBps);
  const want = scaled > tipOut ? scaled - tipOut : 0n;
  if (expect < want) throw new Error("The price moved more than your slippage since your quote. Check the new price and try again.");
  return want > floor ? want : floor;
}
/** Ten minutes from the chain's own clock (not the device's, which may be off). */
const deadlineOf = async (pub: PublicClient) => (await pub.getBlock()).timestamp + 600n;

// ── seats as holdings ────────────────────────────────────────────────────────────────────────────────────────────

/** A holding: one seat with one token in it. */
export interface Position {
  seat: Seat;
  market: Market;
}

/**
 * The rescue address for the seat whose fallback index is `n`: an address only the private account can sign for.
 * A seat left past its timeout sends what it holds there (tokens can't go into the vault). Never shown to the trader.
 */
export function rescueAccount(core: GloamCore, n: number): PrivateKeyAccount {
  return privateKeyToAccount(core.exitKeyFor(keccak256(toHex(`privacy-on-elysium/trade-rescue/${n}`))));
}
export const rescueAddress = (core: GloamCore, n: number) => Promise.resolve(rescueAccount(core, n).address);
/** The rescue key of a seat, from its note alone. */
export const seatRescue = (core: GloamCore, seat: Pick<Seat, "key">) => rescueAccount(core, fallbackIndex(seat.key.nullifier));

/** The receive-address index a seat's token proceeds go home through: fixed by its note, so any device finds it. */
export function saleReceiveIndex(nullifier: Hex): number {
  return SALE_RECEIVE_BASE + Number(BigInt(nullifier) % 1_000_000_000n);
}

/** A seat's way home through its receive address: anything there (HYPE and the pairing) is shielded by collect(). */
function homeRoute(acct: TradeAccount, seat: Seat, pay: Address): () => Promise<ReceiveRoute> {
  const n = saleReceiveIndex(seat.key.nullifier);
  return async () => ({
    address: await acct.receiveAddress(n),
    collect: async () => {
      await acct.collectReceived(n);
      if (!isHype(pay)) await collectAsset(acct, n, pay);
    },
  });
}

export interface TradeSetup {
  /** Our CloakTradeRouter that new seats use (the newest). */
  router: Address;
  /** Every router of ours, newest first (TRADE_ROUTERS by default; `router` is always included). */
  routers?: Address[];
  /**
   * The keeper's seat wallet, which sends the trades and is tipped what each costs it (it refuses any trade that
   * doesn't tip it); `tip` is the least tip. Read it from the keeper itself (keeperTipTo), not from a setting.
   */
  keeper: { address: Address; tip?: bigint };
}

/** Where trades tip this keeper: its own answer (GET /health → tipTo), so a changed keeper wallet is followed. */
export async function keeperTipTo(keeperUrl: string): Promise<Address> {
  const r = (await (await fetch(`${keeperUrl.replace(/\/+$/, "")}/health`)).json()) as { tipTo?: string };
  if (!r.tipTo || !/^0x[0-9a-fA-F]{40}$/.test(r.tipTo)) throw new Error("The keeper didn't say where to tip it, so trading is off for now.");
  return r.tipTo as Address;
}

/** Every router of ours this setup knows, newest first. */
export const routersOf = (s: TradeSetup): Address[] => [...new Set([s.router, ...(s.routers ?? TRADE_ROUTERS)].map(lc))] as Address[];

/** The router a seat trades through: the one it was opened for (its label), when it is one of ours. */
export function seatRouter(s: TradeSetup, seat: Pick<Seat, "key">): Address {
  const r = routersOf(s).find((x) => x === lc(seat.key.auction));
  if (!r) throw new Error("This holding was opened for a router this app doesn't know; update the app.");
  return seat.key.auction;
}

/** The keeper's tip over what sending a trade costs it (gas × price), for the price moving before it's sent. */
const TIP_MARGIN_BPS = 15_000n;

/**
 * The keeper's tip for this trade from this seat: what it costs the keeper to send, with a margin, and at least the
 * setup's least tip. Measured on the real call (signed with a trial tip), as the keeper measures it.
 */
async function tipFor(core: GloamCore, s: TradeSetup, seat: Seat, router: Address, o: Order): Promise<bigint> {
  const pub = core.config.publicClient as PublicClient;
  const least = s.keeper.tip ?? 0n;
  const gp = await pub.getGasPrice();
  const t = least > 0n ? least : gp * 1_000_000n;
  // a HYPE buy pays the tip from the HYPE it holds: the trial spends that much less
  const trial = { ...o, amountIn: o.nativeIn && o.amountIn + o.tip > t ? o.amountIn + o.tip - t : o.amountIn, tip: t, tipTo: s.keeper.address };
  const c = swapCall(trial);
  const signed = await signSeatCall(core, seat, { target: router, value: c.value, data: c.data });
  const gas = await pub.estimateGas({ account: s.keeper.address, to: seat.bids, data: signed.tx });
  const tip = (gas * gp * TIP_MARGIN_BPS) / 10_000n;
  return tip > least ? tip : least;
}

async function openTradeSeat(core: GloamCore, s: TradeSetup, amount: bigint, days: SeatDays, exclude: Set<bigint>, onStatus: Status): Promise<Seat> {
  return openSeat(core, {
    amount,
    fallbackTo: (nullifier) => rescueAddress(core, fallbackIndex(nullifier)),
    days,
    game: s.router,
    exclude,
  }, onStatus);
}

async function waitFor(what: string, ok: () => Promise<boolean>, ms = 120_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) if (await ok()) return;
  throw new Error(`Timed out waiting for ${what}.`);
}

const tokenBalance = (pub: PublicClient, token: Address, who: Address) => pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
const payBalance = (pub: PublicClient, pay: Address, who: Address) => (isHype(pay) ? pub.getBalance({ address: who }) : tokenBalance(pub, pay, who));

/**
 * Buy privately: `amount` of the private pairing (HYPE, KNTQ or USDC) goes into a new seat, which buys the token.
 * `amount` is what leaves the private balance; Gloam's exit fee and the keeper's tip come out of it (a token pair's
 * seat also takes its small HYPE key note).
 * With `to`, the tokens go straight to that address instead (public from there on: a cold wallet, a fresh address),
 * and the seat's leftovers go back to the private balance; the position is then not tracked here.
 */
export async function buyPrivately(
  acct: TradeAccount,
  s: TradeSetup,
  m: Market,
  p: { amount: bigint; slippageBps?: number; days?: SeatDays; quoted?: Quoted; to?: Address },
  onStatus: Status = () => {},
): Promise<{ position: Position; got: bigint; txs: Hex[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  // only what the vault takes back: a sale's proceeds must be able to come home
  if (!(await vaultTakes(pub, m.pay))) throw new Error(`Gloam's vault doesn't take ${m.paySymbol} back right now, so ${m.symbol} can't be bought privately.`);
  const exclude = new Set<bigint>();
  const slip = slipOf(p.slippageBps);
  if (p.amount <= 0n) throw new Error("Nothing to buy with.");
  const to = sendToOf(p.to, s.router);
  // checked before any money moves: the keeper sends no trade that doesn't tip it
  if (!s.keeper?.address || lc(s.keeper.address) === lc(zeroAddress)) throw new Error("No keeper to send the trade; trading is off for now.");
  // the price now, before anything is sent: the bound when the trader confirmed no quote; checked against the
  // confirmed quote before any money moves, and again just before the swap
  const now = await quote(pub, s.router, m, "buy", p.amount);
  if (p.quoted) minOutFor(now, p.amount, slip, p.quoted);
  const quoted = p.quoted ?? { amountIn: p.amount, out: now };
  // a first guess for a HYPE buy's amount: the real tip is measured once the seat exists
  let tip = s.keeper?.tip ?? 0n;
  const txs: Hex[] = [];
  let seat: Seat;
  let amountIn: bigint;
  if (isHype(m.pay)) {
    seat = await openTradeSeat(core, s, p.amount, p.days ?? TRADE_DAYS, exclude, onStatus);
    if (seat.arrived <= tip) throw new Error("Too little to cover the keeper's tip.");
    amountIn = seat.arrived - tip;
  } else {
    // the key note is HYPE (so every seat is found again the same way); the pairing follows it to the seat
    seat = await openTradeSeat(core, s, grossFor(KEY_NOTE_HYPE), p.days ?? TRADE_DAYS, exclude, onStatus);
    onStatus(`Moving ${m.paySymbol} from your private balance`);
    const note = await core.exactNote(m.pay, p.amount, onStatus, exclude);
    const sp = await core.spendProof(note, seat.account, onStatus);
    txs.push(await core.config.submit({
      kind: "unshield",
      to: PRIVACY.gloamVault,
      data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [sp.proof, sp.root, sp.nullifier, sp.asset, seat.account, sp.amount] }),
    }));
    amountIn = arrivedOf(p.amount, await exitFeeBps(pub));
    await waitFor(`the seat's ${m.paySymbol}`, async () => (await tokenBalance(pub, m.pay, seat.account)) >= amountIn);
    txs.push(await seatCall(core, seat, { target: m.pay, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.router, maxUint256] }) }));
  }
  txs.unshift(seat.txHash as Hex);
  await waitFor("the seat's HYPE", async () => (await pub.getBalance({ address: seat.account })) >= seat.arrived);
  onStatus(`Buying ${m.symbol}`);
  // a token-pair buy tips from the key note's HYPE (msg.value), a HYPE buy from the HYPE it spends
  const deadline = await deadlineOf(pub);
  tip = await tipFor(core, s, seat, s.router, orderFor(m, "buy", amountIn, { tip, tipTo: s.keeper?.address, deadline }));
  if (isHype(m.pay)) {
    if (seat.arrived <= tip) throw new Error("Too little to cover the keeper's tip.");
    amountIn = seat.arrived - tip;
  }
  const o = orderFor(m, "buy", amountIn, { tip, tipTo: s.keeper?.address, deadline, to });
  const expect = await simulateOrder(pub, s.router, o, seat.account);
  const call = swapCall({ ...o, minOut: minOutFor(expect, amountIn, slip, quoted) });
  const holder = to ?? seat.account;
  const had = await tokenBalance(pub, m.token, holder);
  txs.push(await seatCall(core, seat, { target: s.router, value: call.value, data: call.data }));
  const got = (await tokenBalance(pub, m.token, holder)) - had;
  // sent elsewhere: nothing stays in the seat but change, which goes home
  if (to) txs.push(...(await bringHome(acct, { seat, market: m }, onStatus)));
  return { position: { seat, market: m }, got, txs };
}

/** What a holding is: its tokens, what they'd sell for now (in the pairing), until when it stays private, and what's idle. */
export async function positionView(pub: PublicClient, pos: Position): Promise<{ tokens: bigint; worth: bigint; privateUntil: number; idle: bigint }> {
  const tokens = await tokenBalance(pub, pos.market.token, pos.seat.account);
  const worth = tokens > 0n ? await quoteHops(pub, pos.market.sell, tokens).catch(() => 0n) : 0n;
  const idle = await payBalance(pub, pos.market.pay, pos.seat.account);
  return { tokens, worth, privateUntil: Number(pos.seat.key.exitAfter), idle };
}

/**
 * Sell privately: `shareBps` of the holding (10,000 for all) is sold from its seat, and what it brings goes back to
 * the private balance (bringHome), or with `to`, straight to that address (a payment out, public from there on).
 * A partial sale leaves the rest in the seat.
 */
export async function sellPrivately(
  acct: TradeAccount,
  s: TradeSetup,
  pos: Position,
  p: { shareBps?: number; slippageBps?: number; quoted?: Quoted; to?: Address } = {},
  onStatus: Status = () => {},
): Promise<{ sold: bigint; got: bigint; txs: Hex[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const { seat, market: m } = pos;
  const share = p.shareBps ?? 10_000;
  if (!Number.isInteger(share) || share < 1 || share > 10_000) throw new Error("Sell between 0.01% and 100% of a holding.");
  const slip = slipOf(p.slippageBps);
  const held = await tokenBalance(pub, m.token, seat.account);
  const sold = (held * BigInt(share)) / 10_000n;
  if (sold === 0n) throw new Error("Nothing to sell.");
  const router = seatRouter(s, seat);
  const to = sendToOf(p.to, router);
  // the price now, before anything is sent (the approval below names the token): the bound without a confirmed quote
  const now = await quoteHops(pub, m.sell, sold);
  const quoted = p.quoted ?? { amountIn: sold, out: now };
  const txs: Hex[] = [];
  const allowance = (await pub.readContract({ address: m.token, abi: ERC20, functionName: "allowance", args: [seat.account, router] })) as bigint;
  if (allowance < sold) txs.push(await seatCall(core, seat, { target: m.token, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [router, maxUint256] }) }));
  onStatus(`Selling ${m.symbol}`);
  // a HYPE sale pays the tip out of what it brings; a token-pair sale out of the seat's key-note HYPE
  const deadline = await deadlineOf(pub);
  const tip = await tipFor(core, s, seat, router, orderFor(m, "sell", sold, { deadline }));
  if (!isHype(m.pay) && tip > 0n && (await pub.getBalance({ address: seat.account })) < tip)
    throw new Error("This holding's seat is out of HYPE for the keeper. Roll it over (a new seat brings new HYPE), then sell.");
  const o = orderFor(m, "sell", sold, { tip, tipTo: s.keeper?.address, deadline, to });
  const expect = await simulateOrder(pub, router, o, seat.account);
  const call = swapCall({ ...o, minOut: minOutFor(expect, sold, slip, quoted, isHype(m.pay) ? tip : 0n) });
  const holder = to ?? seat.account;
  const before = await payBalance(pub, m.pay, holder);
  txs.push(await seatCall(core, seat, { target: router, value: call.value, data: call.data }));
  const got = (await payBalance(pub, m.pay, holder)) - before;
  onStatus("Returning it to your private balance");
  txs.push(...(await bringHome(acct, pos, onStatus)));
  return { sold, got, txs };
}

/**
 * Everything in a seat but its token back into the private balance: a token pairing through the seat's receive
 * address, then HYPE through finish (last: a seat that holds nothing else is closed by it). Also collects anything
 * already waiting at that receive address (a sale cut off half way). Safe to repeat.
 */
export async function bringHome(acct: TradeAccount, pos: Position, onStatus: Status = () => {}): Promise<Hex[]> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const txs: Hex[] = [];
  const route = homeRoute(acct, pos.seat, pos.market.pay);
  if (!isHype(pos.market.pay)) {
    const idle = await tokenBalance(pub, pos.market.pay, pos.seat.account);
    if (idle > 0n) {
      const r = await route();
      txs.push(await seatCall(core, pos.seat, { target: pos.market.pay, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [r.address, idle] }) }));
    }
  }
  const r = await route();
  if ((await pub.getBalance({ address: r.address })) > 0n || (!isHype(pos.market.pay) && (await tokenBalance(pub, pos.market.pay, r.address)) > 0n)) {
    onStatus(`Sweeping the ${pos.market.paySymbol} into your private balance`);
    await r.collect();
  }
  txs.push(...(await returnSeat(core, pos.seat, onStatus, route)));
  return txs;
}

/**
 * Before a holding's seat times out: a new seat (a small HYPE key note), the tokens moved into it, and the old seat's
 * leftovers back to the private balance. The trader sees only a later "private until".
 */
export async function rollOver(acct: TradeAccount, s: TradeSetup, pos: Position, p: { days?: SeatDays } = {}, onStatus: Status = () => {}): Promise<Position> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const seat = await openTradeSeat(core, s, grossFor(KEY_NOTE_HYPE), p.days ?? TRADE_DAYS, new Set(), onStatus);
  await waitFor("the new seat", async () => (await pub.getBalance({ address: seat.account })) >= seat.arrived);
  const held = await tokenBalance(pub, pos.market.token, pos.seat.account);
  onStatus("Moving the holding to its new seat");
  if (held > 0n) await seatCall(core, pos.seat, { target: pos.market.token, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [seat.account, held] }) });
  await bringHome(acct, pos, onStatus);
  return { seat, market: pos.market };
}

/** A recovered holding, with what's left to do. */
export interface FoundPosition extends Position {
  tokens: bigint;
  /** The pairing or HYPE waiting in the seat or at its receive address (a sale cut off half way): bringHome finishes it. */
  waiting: boolean;
  /** Past its timeout: anyone could already have pushed it to its rescue address (sellFromRescue). */
  expired: boolean;
  /** Tokens already at the rescue address. */
  rescued: bigint;
  /** HYPE and the pairing at the rescue address (a timed-out seat's leftovers): sellFromRescue brings them home. */
  rescuedHype: bigint;
  rescuedPay: bigint;
  /** False when the token's market couldn't be read now (a node error, or its pairing closed in the vault for now). */
  known: boolean;
  /** True when some of its balances couldn't be read now: what it holds is unknown, not empty. Look again later. */
  unreadable: boolean;
}

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const word = (a: Address) => `0x${a.slice(2).toLowerCase().padStart(64, "0")}` as Hex;

/**
 * The ERC20s that reached each of these seats the only ways a holding's token or its pairing can: out of one of our
 * routers (a buy or a sale), from Gloam's vault (a token pairing's unshield), or from another of these seats (a
 * roll-over). Read from the chain's Transfer logs, in chunks. A Transfer
 * anyone else makes up (a junk token "sent" to a seat) is never even read.
 */
async function tokensReceived(pub: PublicClient, seats: Address[], routers: Address[], fromBlock: bigint, chunk: bigint): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>(seats.map((x) => [lc(x), new Set<string>()]));
  if (!seats.length) return out;
  const head = await pub.getBlockNumber();
  const groups: Hex[][] = [];
  for (let i = 0; i < seats.length; i += 50) groups.push(seats.slice(i, i + 50).map(word));
  // out of a router to these seats, and out of these seats to anywhere (kept only when it reached another seat)
  const sources = [...routers, PRIVACY.gloamVault, LEGACY_PRIVACY.gloamVault].map(word);
  const filters: (Hex[] | null)[][] = [...groups.map((g) => [sources, g]), ...groups.map((g) => [g, null])];
  for (const [senders, to] of filters)
    for (let from = fromBlock; from <= head; from += chunk) {
      const end = from + chunk - 1n > head ? head : from + chunk - 1n;
      const logs = (await pub.request({
        method: "eth_getLogs",
        params: [{ topics: [TRANSFER_TOPIC, senders, to], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${end.toString(16)}` }],
      } as never)) as { address: Address; topics: Hex[] }[];
      // ERC20 Transfer has 3 topics (an NFT's has 4)
      for (const l of logs) if (l.topics.length === 3) out.get(lc(`0x${l.topics[2].slice(26)}`))?.add(lc(l.address));
    }
  return out;
}

/** A market for a token whose route can't be read now: it can be moved home or rescued, not traded. */
function unknownMarket(token: Address, symbol: string, pay: Address): Market {
  const [paySymbol, payDecimals] = PAY_META[lc(pay)] ?? ["HYPE", 18];
  return { pad: "unknown", token, symbol, decimals: 18, pay, paySymbol, payDecimals, wrapper: zeroAddress, buy: [], sell: [] };
}

/**
 * Every holding of this private account, found from the chain alone: its trading seats (recoverSeats, labelled with
 * each of our routers), and in each, every token that reached it from our routers or from another of its seats (a
 * buy, a roll-over). A seat holding nothing, with nothing waiting and nothing at its rescue address, is left out; a
 * seat whose token's market can't be read now is kept (known: false), and so is one whose balances can't be read now
 * (unreadable: true): one seat never hides the others. Notes a lost device never announced come back first
 * (recoverNotes).
 */
export async function recoverPositions(acct: TradeAccount, routers: Address | Address[] = TRADE_ROUTERS, o: { logChunk?: bigint; onStatus?: Status } = {}): Promise<FoundPosition[]> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const labels = Array.isArray(routers) ? routers : [routers];
  const chunk = o.logChunk ?? 5_000_000n;
  await recoverNotes(acct, { logChunk: o.logChunk }).catch(() => 0);
  const seats: FoundSeat[] = await recoverSeats(core, { labels, receiveAddress: (n) => rescueAddress(core, n), logChunk: o.logChunk, onStatus: o.onStatus });
  if (!seats.length) return [];
  const [now, gp] = await Promise.all([pub.getBlock().then((b) => b.timestamp), pub.getGasPrice()]);
  // HYPE at a rescue address below this is only its leftover gas
  const dust = gp * 2n * 100_000n;
  const pays = PAY_ASSETS.filter((a) => !isHype(a)).map(lc);
  const first = seats.reduce((a, x) => (x.openedBlock < a ? x.openedBlock : a), seats[0].openedBlock);
  const received = await tokensReceived(pub, seats.map((x) => x.account), labels, first, chunk);
  const read = (p: Promise<bigint>) => p.catch(() => null);
  const out: FoundPosition[] = [];
  for (const seat of seats) {
    const got = [...(received.get(lc(seat.account)) ?? [])] as Address[];
    const traded = got.filter((t) => !pays.includes(lc(t)) && lc(t) !== lc(ASCEND.whype));
    const payIn = (got.find((t) => pays.includes(lc(t))) as Address | undefined) ?? HYPE;
    const expired = now > seat.key.exitAfter;
    try {
      const rescue = seatRescue(core, seat).address;
      const home = await acct.receiveAddress(saleReceiveIndex(seat.key.nullifier));
      const base = async (market: Market, known: boolean): Promise<FoundPosition> => {
        const pay = market.pay;
        const [tokens, rescued, rescuedHype, rescuedPay, homeHype, homePay, seatHype, seatPay] = await Promise.all([
          isHype(market.token) ? 0n : read(tokenBalance(pub, market.token, seat.account)),
          isHype(market.token) ? 0n : read(tokenBalance(pub, market.token, rescue)),
          read(pub.getBalance({ address: rescue })),
          isHype(pay) ? 0n : read(tokenBalance(pub, pay, rescue)),
          read(pub.getBalance({ address: home })),
          isHype(pay) ? 0n : read(tokenBalance(pub, pay, home)),
          read(pub.getBalance({ address: seat.account })),
          isHype(pay) ? 0n : read(tokenBalance(pub, pay, seat.account)),
        ]);
        // a balance that couldn't be read is kept as unknown, never taken as empty
        const unreadable = [tokens, rescued, rescuedHype, rescuedPay, homeHype, homePay, seatHype, seatPay].some((x) => x === null);
        const n = (x: bigint | null) => x ?? 0n;
        const idle = n(seatHype) + n(seatPay);
        return {
          seat, market, tokens: n(tokens), rescued: n(rescued), rescuedHype: n(rescuedHype) > dust ? n(rescuedHype) : 0n, rescuedPay: n(rescuedPay), known, expired, unreadable,
          waiting: n(homeHype) + n(homePay) > 0n || (n(tokens) === 0n && idle > 0n),
        };
      };
      const found: FoundPosition[] = [];
      const markets: { market: Market; known: boolean }[] = [];
      for (const token of traded) {
        try {
          markets.push({ market: await findMarket(pub, token), known: true });
        } catch {
          // never drop a holding because its market can't be read now: keep it, untradable until it can
          const symbol = await pub.readContract({ address: token, abi: ERC20, functionName: "symbol" }).catch(() => "");
          markets.push({ market: unknownMarket(token, symbol as string, payIn), known: false });
        }
      }
      for (const { market, known } of markets) {
        const f = await base(market, known);
        if (f.tokens > 0n || f.rescued > 0n || f.unreadable) found.push(f);
      }
      if (!found.length) {
        // nothing bought is left: what's left is the pairing or HYPE (a sale cut off, a buy cut off, or a timed-out
        // seat), shown under the token it last traded when there is one
        const last = markets[markets.length - 1];
        const f = await base(last?.market ?? unknownMarket(HYPE, "", payIn), last?.known ?? true);
        if (f.waiting || f.rescuedHype > 0n || f.rescuedPay > 0n || f.unreadable) found.push(f);
      }
      out.push(...found);
    } catch {
      // this seat couldn't be read at all now: kept, so it's looked at again rather than lost from view
      out.push({ seat, market: unknownMarket(HYPE, "", payIn), tokens: 0n, rescued: 0n, rescuedHype: 0n, rescuedPay: 0n, known: false, expired, waiting: false, unreadable: true });
    }
  }
  return out;
}

/**
 * After a seat's timeout, if it was never rolled over: its token and pairing go to its rescue address. Anyone may send
 * this; the keeper does. Then sellFromRescue sells from there. `also`: other tokens in the same seat.
 */
export async function rescueAfterTimeout(acct: TradeAccount, pos: Position, also: Address[] = []): Promise<{ tx: Hex; rescue: PrivateKeyAccount }> {
  const core = coreOf(acct);
  const tokens = [...new Set([pos.market.token, pos.market.pay, ...also].map(lc))].filter((t) => !isHype(t as Address)) as Address[];
  const tx = await core.config.submit({ kind: "escrow", to: pos.seat.bids, data: encodeFunctionData({ abi: BIDS_TIMEOUT, functionName: "exitAfterTimeout", args: [pos.seat.key as never, tokens] }) });
  return { tx, rescue: seatRescue(core, pos.seat) };
}

/**
 * The way out for a holding pushed to its rescue address: the rescue key (from the private account) sells the token
 * through the router (when its market can be read) and sends the proceeds, the pairing and the HYPE to the seat's
 * receive address, which shields them. With no token there (a seat that held only HYPE or its pairing), it only
 * sweeps. The rescue address needs a little HYPE for gas: cashed out to it from the private balance when it has none.
 * This address is public and unlinked, like the seat; it is never shown to the trader.
 */
export async function sellFromRescue(
  acct: TradeAccount,
  s: TradeSetup,
  pos: Position,
  p: { slippageBps?: number; quoted?: Quoted } = {},
  onStatus: Status = () => {},
): Promise<{ sold: bigint; unsold: bigint; collected: boolean }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const rescue = seatRescue(core, pos.seat);
  const m = pos.market;
  const held = isHype(m.token) ? 0n : await tokenBalance(pub, m.token, rescue.address);
  const canSell = held > 0n && m.sell.length > 0;
  // the price now, before anything is sent: the bound without a confirmed quote
  const quoted = canSell ? (p.quoted ?? { amountIn: held, out: await quoteHops(pub, m.sell, held) }) : undefined;
  const gp = await pub.getGasPrice();
  const need = gp * 2n * (canSell ? 900_000n : 150_000n);
  const have = await pub.getBalance({ address: rescue.address });
  if (have < need) {
    onStatus("Sending the rescue address a little HYPE for gas");
    await core.withdraw(HYPE, rescue.address, grossFor(need - have, await exitFeeBps(pub)), onStatus);
    await waitFor("the rescue address's gas", async () => (await pub.getBalance({ address: rescue.address })) >= need);
  }
  const wallet = createWalletClient({ account: rescue, chain: pub.chain, transport: custom({ request: pub.request as never }) });
  const send = async (to: Address, data: Hex, value = 0n) => {
    const hash = await wallet.sendTransaction({ account: rescue, chain: pub.chain, to, data, value } as never);
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (rc.status !== "success") throw new Error(`The rescue step failed (${hash}).`);
  };
  const r = await homeRoute(acct, pos.seat, m.pay)();
  let sold = 0n;
  if (canSell) {
    onStatus(`Selling ${m.symbol} from the rescue address`);
    await send(m.token, encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.router, held] }));
    const o = orderFor(m, "sell", held, { deadline: await deadlineOf(pub) });
    const expect = await simulateOrder(pub, s.router, o, rescue.address);
    await send(s.router, swapCall({ ...o, minOut: minOutFor(expect, held, slipOf(p.slippageBps), quoted) }).data);
    sold = held;
  }
  // everything of the pairing, and the HYPE but its last gas, to the seat's receive address
  if (!isHype(m.pay)) {
    const t = await tokenBalance(pub, m.pay, rescue.address);
    if (t > 0n) await send(m.pay, encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [r.address, t] }));
  }
  const left = (await pub.getBalance({ address: rescue.address })) - gp * 2n * 30_000n;
  if (left > 0n) await send(r.address, "0x", left);
  onStatus("Moving it into your private balance");
  await r.collect();
  return { sold, unsold: held - sold, collected: true };
}

// ── deploying the router ─────────────────────────────────────────────────────────────────────────────────────────

/** Deploy CloakTradeRouter on Elysium's PoolManager. Ownerless; anyone may deploy their own. */
export async function deployRouter(wallet: WalletClient, pub: PublicClient): Promise<Address> {
  const hash = await wallet.deployContract({ abi: ROUTER_ABI, bytecode: build.CloakTradeRouter.bytecode as Hex, args: [UNISWAP.poolManager], account: wallet.account!, chain: wallet.chain });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy failed (${hash})`);
  return r.contractAddress;
}

export { HYPE };
export * from "./pads.js";
