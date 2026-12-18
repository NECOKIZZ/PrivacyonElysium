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
 * Checked on a fork of Elysium mainnet: test/trade.fork.ts and test/lost-device.fork.ts.
 */
import {
  createWalletClient, custom, encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, parseAbi, parseEther, toHex, zeroAddress,
  type Abi, type Address, type Hex, type PublicClient, type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { GloamCore } from "@cloakely/sdk";
import {
  HYPE, PRIVACY, UNISWAP, arrivedOf, collectAsset, exitAfterFor, exitFeeBps, fallbackIndex, grossFor, openSeat, recoverSeats, returnSeat, seatCall,
  vaultTakes, type FoundSeat, type ReceiveRoute, type Seat, type SeatDays, type Status,
} from "@privacy-for-elysium/eloscape";
import { PAD_ABI, montraPool, montraRouter } from "./pads.js";
import build from "./router.json";

export const ROUTER_ABI = build.CloakTradeRouter.abi as Abi;
/** Our CloakTradeRouter on Elysium mainnet; empty until it is deployed. */
export const TRADE_ROUTER = (import.meta as { env?: Record<string, string> }).env?.VITE_TRADE_ROUTER as Address | undefined;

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
export interface TradeAccount {
  cores: GloamCore[];
  receiveAddress(n: number): Promise<Address>;
  collectReceived(n: number, onStatus?: Status): Promise<unknown[]>;
}
const coreOf = (a: TradeAccount) => a.cores.find((c) => c.config.pool.toLowerCase() === PRIVACY.gloamVault.toLowerCase()) ?? a.cores[0];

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
  pad: "montra" | "ascend";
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
}

/** The router order for a buy (the pairing in, the token out) or a sale (the token in, the pairing out). */
export function orderFor(m: Market, side: "buy" | "sell", amountIn: bigint, o: { minOut?: bigint; deadline?: bigint; tip?: bigint; tipTo?: Address } = {}): Order {
  const hype = isHype(m.pay);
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
  };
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
  if (side === "buy" && isHype(m.pay)) return simulateOrder(pub, router, orderFor(m, "buy", amountIn));
  return quoteHops(pub, side === "buy" ? m.buy : m.sell, amountIn);
}

const less = (x: bigint, bps: number) => (x * BigInt(10_000 - bps)) / 10_000n;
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
  /** Our CloakTradeRouter. */
  router: Address;
  /** The keeper's seat wallet, when tips are paid; tip size per call. Leave out to tip nothing. */
  keeper?: { address: Address; tip: bigint };
}

async function openTradeSeat(core: GloamCore, s: TradeSetup, amount: bigint, days: SeatDays, exclude: Set<bigint>, onStatus: Status): Promise<Seat> {
  return openSeat(core, {
    amount,
    fallbackTo: (nullifier) => rescueAddress(core, fallbackIndex(nullifier)),
    exitAfter: exitAfterFor(days),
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
 */
export async function buyPrivately(
  acct: TradeAccount,
  s: TradeSetup,
  m: Market,
  p: { amount: bigint; slippageBps?: number; days?: SeatDays },
  onStatus: Status = () => {},
): Promise<{ position: Position; got: bigint; txs: Hex[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  // only what the vault takes back: a sale's proceeds must be able to come home
  if (!(await vaultTakes(pub, m.pay))) throw new Error(`Gloam's vault doesn't take ${m.paySymbol} back right now, so ${m.symbol} can't be bought privately.`);
  const exclude = new Set<bigint>();
  const slip = p.slippageBps ?? 300;
  const tip = s.keeper?.tip ?? 0n;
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
  const o = orderFor(m, "buy", amountIn, { tip, tipTo: s.keeper?.address, deadline: await deadlineOf(pub) });
  const expect = await simulateOrder(pub, s.router, o, seat.account);
  const call = swapCall({ ...o, minOut: less(expect, slip) });
  txs.push(await seatCall(core, seat, { target: s.router, value: call.value, data: call.data }));
  const got = await tokenBalance(pub, m.token, seat.account);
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
 * the private balance (bringHome). A partial sale leaves the rest in the seat.
 */
export async function sellPrivately(
  acct: TradeAccount,
  s: TradeSetup,
  pos: Position,
  p: { shareBps?: number; slippageBps?: number } = {},
  onStatus: Status = () => {},
): Promise<{ sold: bigint; got: bigint; txs: Hex[] }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const { seat, market: m } = pos;
  const held = await tokenBalance(pub, m.token, seat.account);
  const sold = (held * BigInt(p.shareBps ?? 10_000)) / 10_000n;
  if (sold === 0n) throw new Error("Nothing to sell.");
  const txs: Hex[] = [];
  const allowance = (await pub.readContract({ address: m.token, abi: ERC20, functionName: "allowance", args: [seat.account, s.router] })) as bigint;
  if (allowance < sold) txs.push(await seatCall(core, seat, { target: m.token, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.router, maxUint256] }) }));
  onStatus(`Selling ${m.symbol}`);
  // a HYPE sale pays the tip out of what it brings; a token-pair sale out of the seat's key-note HYPE, while it lasts
  const tip = s.keeper?.tip ?? 0n;
  const useTip = isHype(m.pay) ? tip : tip > 0n && (await pub.getBalance({ address: seat.account })) >= tip ? tip : 0n;
  const o = orderFor(m, "sell", sold, { tip: useTip, tipTo: s.keeper?.address, deadline: await deadlineOf(pub) });
  const expect = await simulateOrder(pub, s.router, o, seat.account);
  const call = swapCall({ ...o, minOut: less(expect, p.slippageBps ?? 300) });
  const before = await payBalance(pub, m.pay, seat.account);
  txs.push(await seatCall(core, seat, { target: s.router, value: call.value, data: call.data }));
  const got = (await payBalance(pub, m.pay, seat.account)) - before;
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
}

/**
 * Every holding of this private account, found from the chain alone: its trading seats (recoverSeats, labelled with
 * the router, fallbacks at the rescue addresses), each with the token its first swap bought and what's left to do.
 * Seats that hold nothing and have nothing waiting are left out.
 */
export async function recoverPositions(acct: TradeAccount, router: Address, o: { logChunk?: bigint; onStatus?: Status } = {}): Promise<FoundPosition[]> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const seats: FoundSeat[] = await recoverSeats(core, { labels: [router], receiveAddress: (n) => rescueAddress(core, n), logChunk: o.logChunk, onStatus: o.onStatus });
  const now = (await pub.getBlock()).timestamp;
  const out: FoundPosition[] = [];
  for (const seat of seats) {
    const logs = await pub.getContractEvents({ address: router, abi: ROUTER_ABI, eventName: "Swapped", args: { caller: seat.account }, fromBlock: seat.openedBlock } as never);
    const first = logs[0] as unknown as { args: { tokenOut: Address } } | undefined;
    const rescue = seatRescue(core, seat).address;
    let market: Market | null = null;
    if (first) market = await findMarket(pub, first.args.tokenOut).catch(() => null);
    else {
      // opened but never traded (cut off before the buy): bring back whatever reached it
      const pay = (await Promise.all(PAY_ASSETS.filter((a) => !isHype(a)).map(async (a) => ((await tokenBalance(pub, a, seat.account)) > 0n ? a : null)))).find(Boolean) ?? HYPE;
      market = { pad: "montra", token: HYPE, symbol: "", decimals: 18, pay, paySymbol: PAY_META[lc(pay)][0], payDecimals: PAY_META[lc(pay)][1], wrapper: zeroAddress, buy: [], sell: [] };
    }
    if (!market) continue;
    const tokens = isHype(market.token) ? 0n : await tokenBalance(pub, market.token, seat.account);
    const rescued = isHype(market.token) ? 0n : await tokenBalance(pub, market.token, rescue);
    const home = await acct.receiveAddress(saleReceiveIndex(seat.key.nullifier));
    const waitingAt = (await pub.getBalance({ address: home })) + (isHype(market.pay) ? 0n : await tokenBalance(pub, market.pay, home));
    const idle = (await pub.getBalance({ address: seat.account })) + (isHype(market.pay) ? 0n : await tokenBalance(pub, market.pay, seat.account));
    const waiting = waitingAt > 0n || (tokens === 0n && idle > 0n);
    if (tokens === 0n && !waiting && rescued === 0n) continue;
    out.push({ seat, market, tokens, waiting, expired: now > seat.key.exitAfter, rescued });
  }
  return out;
}

/**
 * After a seat's timeout, if it was never rolled over: its token and pairing go to its rescue address. Anyone may send
 * this; the keeper does. Then sellFromRescue sells from there.
 */
export async function rescueAfterTimeout(acct: TradeAccount, pos: Position): Promise<{ tx: Hex; rescue: PrivateKeyAccount }> {
  const core = coreOf(acct);
  const tokens = [pos.market.token, ...(isHype(pos.market.pay) ? [] : [pos.market.pay])].filter((t) => !isHype(t));
  const tx = await core.config.submit({ kind: "escrow", to: pos.seat.bids, data: encodeFunctionData({ abi: BIDS_TIMEOUT, functionName: "exitAfterTimeout", args: [pos.seat.key as never, tokens] }) });
  return { tx, rescue: seatRescue(core, pos.seat) };
}

/**
 * The way out for a holding pushed to its rescue address: the rescue key (from the private account) sells the token
 * through the router and sends the proceeds to the seat's receive address, which shields them. The rescue address
 * needs a little HYPE for gas: cashed out to it from the private balance when it has none. This address is public
 * and unlinked, like the seat; it is never shown to the trader.
 */
export async function sellFromRescue(acct: TradeAccount, s: TradeSetup, pos: Position, onStatus: Status = () => {}): Promise<{ sold: bigint; collected: boolean }> {
  const core = coreOf(acct);
  const pub = core.config.publicClient as PublicClient;
  const rescue = seatRescue(core, pos.seat);
  const gp = await pub.getGasPrice();
  const need = gp * 2n * 900_000n;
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
  const m = pos.market;
  const sold = await tokenBalance(pub, m.token, rescue.address);
  const home = homeRoute(acct, pos.seat, m.pay);
  const r = await home();
  if (sold > 0n) {
    onStatus(`Selling ${m.symbol} from the rescue address`);
    await send(m.token, encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.router, sold] }));
    const o = orderFor(m, "sell", sold, { deadline: await deadlineOf(pub) });
    const expect = await simulateOrder(pub, s.router, o, rescue.address);
    await send(s.router, swapCall({ ...o, minOut: less(expect, 300) }).data);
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
  return { sold, collected: true };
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
