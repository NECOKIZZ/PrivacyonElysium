/**
 * Markets, orders, quotes and price bounds for private trading: which pools a token trades in (Montra or Ascend), the
 * router order for a buy or a sale, what it would bring, and the least it may bring. Nothing here sends anything or
 * holds a key; the trading account (account.ts) does the sending.
 */
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, parseEther, zeroAddress, type Abi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { DEPLOYMENTS, HYPE, UNISWAP, vaultTakes } from "@privacy-for-elysium/eloscape";
import { PAD_ABI, montraPool, montraRouter } from "./pads.js";
import build from "./router.json";

export const ROUTER_ABI = build.CloakTradeRouter.abi as Abi;
/** Every CloakTradeRouter of ours, newest first (DEPLOYMENTS); new trades use the first. */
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


export const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const ASCEND_LP = parseAbi(["function poolCreator(bytes32) view returns (address)"]);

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

export const lc = (a: string) => a.toLowerCase();
const reverse = (hops: Hop[]): Hop[] => [...hops].reverse().map((h) => ({ key: h.key, zeroForOne: !h.zeroForOne }));
export const isHype = (a: Address) => lc(a) === lc(HYPE);
export const PAY_META: Record<string, [string, number]> = { [lc(HYPE)]: ["HYPE", 18], [lc(KNTQ)]: ["KNTQ", 18], [lc(USDC)]: ["USDC", 6] };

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
  /** Who gets what the trade brings (zero: the account that sends it). */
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


/** The call for the router: the native HYPE it takes (the input when native, plus the tip unless the output pays it). */
export function swapCall(o: Order): { value: bigint; data: Hex } {
  const value = (o.nativeIn ? o.amountIn : 0n) + (o.nativeOut ? 0n : o.tip);
  return { value, data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "swap", args: [o] }) };
}

/**
 * What an order would bring, by running it on the current chain state from `from` (the trading account, which holds the
 * input and has approved the router). Without `from`, a HYPE buy is run from an empty address given the HYPE.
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

/** A quote that needs no account: each pool's own exact-input quote, hop by hop (Montra's router quotes any v4 pool). */
export async function quoteHops(pub: PublicClient, hops: Hop[], amountIn: bigint): Promise<bigint> {
  const router = await montraRouter(pub);
  let amount = amountIn;
  for (const h of hops) {
    const r = await pub.simulateContract({ address: router, abi: PAD_ABI.montraRouter, functionName: "quoteExactIn", args: [h.key, h.zeroForOne, amount] } as never);
    amount = (r as { result: bigint }).result;
  }
  return amount;
}

/** Tokens for `amountIn` of the pairing (buy), or the pairing for `amountIn` tokens (sell), from the pools alone. */
export async function quote(pub: PublicClient, router: Address, m: Market, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  // the deadline from the chain's own clock (a device clock can be off)
  if (side === "buy" && isHype(m.pay)) return simulateOrder(pub, router, orderFor(m, "buy", amountIn, { deadline: await deadlineOf(pub) }));
  return quoteHops(pub, side === "buy" ? m.buy : m.sell, amountIn);
}

const less = (x: bigint, bps: number) => (x * BigInt(10_000 - bps)) / 10_000n;

/** Slippage up to 50%, in whole basis points. */
export function slipOf(bps: number | undefined): number {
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
 * `tipOut`: anything the order pays out of its output before the trader gets it (none for the trading account).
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
export const deadlineOf = async (pub: PublicClient) => (await pub.getBlock()).timestamp + 600n;

/** A market for a token whose route can't be read now: it can be held and moved, not traded. */
export function unknownMarket(token: Address, symbol: string, pay: Address): Market {
  const [paySymbol, payDecimals] = PAY_META[lc(pay)] ?? ["HYPE", 18];
  return { pad: "unknown", token, symbol, decimals: 18, pay, paySymbol, payDecimals, wrapper: zeroAddress, buy: [], sell: [] };
}

export const tokenBalance = (pub: PublicClient, token: Address, who: Address) => pub.readContract({ address: token, abi: ERC20, functionName: "balanceOf", args: [who] }) as Promise<bigint>;
export const payBalance = (pub: PublicClient, pay: Address, who: Address) => (isHype(pay) ? pub.getBalance({ address: who }) : tokenBalance(pub, pay, who));

/** Deploy CloakTradeRouter on Elysium's PoolManager. Ownerless; anyone may deploy their own. */
export async function deployRouter(wallet: WalletClient, pub: PublicClient): Promise<Address> {
  const hash = await wallet.deployContract({ abi: ROUTER_ABI, bytecode: build.CloakTradeRouter.bytecode as Hex, args: [UNISWAP.poolManager], account: wallet.account!, chain: wallet.chain });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success" || !r.contractAddress) throw new Error(`deploy failed (${hash})`);
  return r.contractAddress;
}
