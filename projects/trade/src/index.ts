/**
 * Private trading on Elysium's launchpads (Montra and Ascend for now), straight from the private balance.
 *
 * A trader sees an ordinary token page: buy, sell, their holdings. Underneath, each holding is a **seat**: a one-time
 * account in Cloak's escrow (CloakGloamBids) that only the trader's private account can steer, opened by a private
 * note leaving Gloam's vault straight to it. The seat buys and sells through CloakTradeRouter (ours: exact-input swaps
 * on Elysium's Uniswap v4 PoolManager, any hook), every call signed by the seat's key and sent by our keeper, so the
 * trader's wallet never appears and nothing on chain links the seat to it. What a sale brings back returns to the
 * private balance. The trader never handles a key: the seat's key and its rescue key both come from the private
 * account, so a new device finds every holding again from the chain (recoverPositions).
 *
 * - HYPE pairs (Montra's native HYPE pools, Ascend's WHYPE pools): bought with private HYPE, sold back to it.
 * - USDC pairs (Ascend): bought with private USDC, sold back to it through a fresh receive address (the escrow's own
 *   return can't put USDC into Gloam's vault). These seats also take a little private HYPE, as their key note.
 * - A seat is private until its timeout (a year by default, `privateUntil`). After it, anyone can push what it still
 *   holds to its rescue address (derived from the private account, never shown); before it, `rollOver` moves the
 *   tokens into a new seat with a new timeout.
 *
 * Checked on a fork of Elysium mainnet: test/trade.fork.ts.
 */
import {
  encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, parseAbi, parseEther, toHex, zeroAddress,
  type Abi, type Address, type Hex, type PublicClient, type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { GloamCore } from "@cloakely/sdk";
import {
  HYPE, PRIVACY, UNISWAP, arrivedOf, exitAfterFor, exitFeeBps, fallbackIndex, grossFor, openSeat, recoverSeats, returnSeat, seatCall,
  type FoundSeat, type ReceiveRoute, type Seat, type SeatDays, type Status,
} from "@privacy-for-elysium/eloscape";
import { PAD_ABI, montraHypePath, montraRouter, vaultTakes } from "./pads.js";
import build from "./router.json";

export const ROUTER_ABI = build.CloakTradeRouter.abi as Abi;
/** Our CloakTradeRouter on Elysium mainnet; empty until it is deployed. */
export const TRADE_ROUTER = (import.meta as { env?: Record<string, string> }).env?.VITE_TRADE_ROUTER as Address | undefined;

export const ASCEND = {
  launchpad: "0xe0def4221b9840a610d4e7d55812a79a6431a8ec" as Address,
  factory: "0x63f6a8A8d0257c0363251a50cdE8A8b1046e4d19" as Address,
  whype: "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address,
  usdc: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address,
} as const;
export const USDC = ASCEND.usdc;
/** Ascend's pools: the hook sets the fee (Uniswap v4's dynamic-fee flag), ticks 200 apart. */
const DYNAMIC_FEE = 0x800000;
const ASCEND_TICK_SPACING = 200;

/** Default life of a holding's seat: a year. */
export const TRADE_DAYS: SeatDays = 365;
/** HYPE that opens a USDC holding's seat (its key note), and pays its keeper tips. */
export const USDC_SEAT_HYPE = parseEther("0.02");

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const ASCEND_LP = parseAbi(["function poolCreator(bytes32) view returns (address)", "function poolTokenIs0(bytes32) view returns (bool)"]);
const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);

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
  /** What it's bought with and sold for: private HYPE, or private USDC. */
  pay: "HYPE" | "USDC";
  /** The wrapped form the last pool uses, when HYPE goes in and out wrapped (Ascend's WHYPE); zero otherwise. */
  wrapper: Address;
  buy: Hop[];
  sell: Hop[];
}

const lc = (a: string) => a.toLowerCase();
const ends = (h: Hop): [Address, Address] => (h.zeroForOne ? [h.key.currency0, h.key.currency1] : [h.key.currency1, h.key.currency0]);
const reverse = (hops: Hop[]): Hop[] => [...hops].reverse().map((h) => ({ key: h.key, zeroForOne: !h.zeroForOne }));

/** A Montra token, bought with HYPE through one pool, or two for a token paired with a HYPE-paired Montra token. */
export async function montraMarket(pub: PublicClient, token: Address): Promise<Market> {
  const path = await montraHypePath(pub, token);
  const buy = path.map((i) => ({ key: i.key as PoolKey, zeroForOne: i.buyZeroForOne }));
  return { pad: "montra", token, symbol: path.at(-1)!.symbol, decimals: 18, pay: "HYPE", wrapper: zeroAddress, buy, sell: reverse(buy) };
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
 * An Ascend token. Its pool's key follows from the token alone (the pairing is WHYPE or USDC, the fee is the hook's,
 * ticks 200 apart, the launchpad is the hook), and the launchpad confirms it (poolCreator).
 */
export async function ascendMarket(pub: PublicClient, token: Address): Promise<Market> {
  for (const quote of [ASCEND.whype, ASCEND.usdc]) {
    const [c0, c1] = BigInt(token) < BigInt(quote) ? [token, quote] : [quote, token];
    const key: PoolKey = { currency0: c0, currency1: c1, fee: DYNAMIC_FEE, tickSpacing: ASCEND_TICK_SPACING, hooks: ASCEND.launchpad };
    const creator = await pub.readContract({ address: ASCEND.launchpad, abi: ASCEND_LP, functionName: "poolCreator", args: [poolIdOf(key)] }).catch(() => zeroAddress);
    if (lc(creator) === lc(zeroAddress)) continue;
    const symbol = await pub.readContract({ address: token, abi: ERC20, functionName: "symbol" }).catch(() => "TOKEN");
    const buy: Hop[] = [{ key, zeroForOne: lc(c0) === lc(quote) }];
    const usdc = lc(quote) === lc(ASCEND.usdc);
    return { pad: "ascend", token, symbol, decimals: 18, pay: usdc ? "USDC" : "HYPE", wrapper: usdc ? zeroAddress : ASCEND.whype, buy, sell: reverse(buy) };
  }
  throw new Error("Not an Ascend token.");
}

/** Montra or Ascend, whichever launched it. */
export async function findMarket(pub: PublicClient, token: Address): Promise<Market> {
  return montraMarket(pub, token).catch(() => ascendMarket(pub, token));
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

/** The router order for a buy (HYPE or USDC in, the token out) or a sale (the token in, HYPE or USDC out). */
export function orderFor(m: Market, side: "buy" | "sell", amountIn: bigint, o: { minOut?: bigint; deadline?: bigint; tip?: bigint; tipTo?: Address } = {}): Order {
  const hype = m.pay === "HYPE";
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

/**
 * A quote that needs no seat: each pool's own exact-input quote, hop by hop (Montra's router quotes any v4 pool).
 * Montra's quote takes the hook's fee into account only on Montra's own pools; take it as a guide on Ascend's.
 */
export async function quoteHops(pub: PublicClient, hops: Hop[], amountIn: bigint): Promise<bigint> {
  const router = await montraRouter(pub);
  let amount = amountIn;
  for (const h of hops) {
    const r = await pub.simulateContract({ address: router, abi: PAD_ABI.montraRouter, functionName: "quoteExactIn", args: [h.key, h.zeroForOne, amount] } as never);
    amount = r.result as bigint;
  }
  return amount;
}

/** Tokens for `amountIn` (buy) or HYPE/USDC for `amountIn` tokens (sell), before any seat exists. */
export async function quote(pub: PublicClient, router: Address, m: Market, side: "buy" | "sell", amountIn: bigint): Promise<bigint> {
  if (side === "buy" && m.pay === "HYPE") return simulateOrder(pub, router, orderFor(m, "buy", amountIn));
  return quoteHops(pub, side === "buy" ? m.buy : m.sell, amountIn);
}

const less = (x: bigint, bps: number) => (x * BigInt(10_000 - bps)) / 10_000n;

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

/**
 * Buy privately: `amount` of private HYPE (or USDC, for a USDC pair) goes into a new seat, which buys the token.
 * `amount` is what leaves the private balance; Gloam's exit fee and the keeper's tip come out of it.
 */
export async function buyPrivately(
  core: GloamCore,
  s: TradeSetup,
  m: Market,
  p: { amount: bigint; slippageBps?: number; days?: SeatDays },
  onStatus: Status = () => {},
): Promise<{ position: Position; got: bigint; txs: Hex[] }> {
  const pub = core.config.publicClient as PublicClient;
  const exclude = new Set<bigint>();
  const slip = p.slippageBps ?? 300;
  const tip = s.keeper?.tip ?? 0n;
  const txs: Hex[] = [];
  // only what the vault takes back: a sale's proceeds must be able to come home
  if (!(await vaultTakes(pub, PRIVACY.gloamVault, m.pay === "HYPE" ? HYPE : USDC))) throw new Error(`Gloam's vault doesn't take ${m.pay} back right now, so ${m.symbol} can't be bought privately.`);
  let seat: Seat;
  let amountIn: bigint;
  if (m.pay === "HYPE") {
    seat = await openTradeSeat(core, s, p.amount, p.days ?? TRADE_DAYS, exclude, onStatus);
    if (seat.arrived <= tip) throw new Error("Too little to cover the keeper's tip.");
    amountIn = seat.arrived - tip;
  } else {
    // the key note is HYPE (so the seat is found again like every other); the USDC follows it to the seat
    seat = await openTradeSeat(core, s, grossFor(USDC_SEAT_HYPE), p.days ?? TRADE_DAYS, exclude, onStatus);
    onStatus("Moving USDC from your private balance");
    const note = await core.exactNote(USDC, p.amount, onStatus, exclude);
    const sp = await core.spendProof(note, seat.account, onStatus);
    txs.push(await core.config.submit({
      kind: "unshield",
      to: PRIVACY.gloamVault,
      data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [sp.proof, sp.root, sp.nullifier, sp.asset, seat.account, sp.amount] }),
    }));
    amountIn = arrivedOf(p.amount, await exitFeeBps(pub));
    await waitFor("the seat's USDC", async () => (await tokenBalance(pub, USDC, seat.account)) >= amountIn);
    txs.push(await seatCall(core, seat, { target: USDC, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.router, amountIn] }) }));
  }
  txs.unshift(seat.txHash as Hex);
  await waitFor("the seat's HYPE", async () => (await pub.getBalance({ address: seat.account })) >= seat.arrived);
  onStatus(`Buying ${m.symbol}`);
  const o = orderFor(m, "buy", amountIn, { tip, tipTo: s.keeper?.address });
  const expect = await simulateOrder(pub, s.router, o, seat.account);
  const call = swapCall({ ...o, minOut: less(expect, slip) });
  txs.push(await seatCall(core, seat, { target: s.router, value: call.value, data: call.data }));
  const got = await tokenBalance(pub, m.token, seat.account);
  return { position: { seat, market: m }, got, txs };
}

/** What a holding is: its tokens, what they'd sell for now (HYPE or USDC), and until when it stays private. */
export async function positionView(pub: PublicClient, router: Address, pos: Position): Promise<{ tokens: bigint; worth: bigint; privateUntil: number; idle: bigint }> {
  const tokens = await tokenBalance(pub, pos.market.token, pos.seat.account);
  const worth = tokens > 0n ? await quoteHops(pub, pos.market.sell, tokens).catch(() => 0n) : 0n;
  const idle = pos.market.pay === "HYPE" ? await pub.getBalance({ address: pos.seat.account }) : await tokenBalance(pub, USDC, pos.seat.account);
  void router;
  return { tokens, worth, privateUntil: Number(pos.seat.key.exitAfter), idle };
}

/**
 * Sell privately: `shareBps` of the holding (10,000 for all) is sold from its seat, and what it brings goes back to
 * the private balance. HYPE returns through the escrow's own return (finish); USDC through a fresh receive address of
 * the private account (`viaReceive`, as Pantheon returns its margin). A partial sale leaves the rest in the seat.
 */
export async function sellPrivately(
  core: GloamCore,
  s: TradeSetup,
  pos: Position,
  p: { shareBps?: number; slippageBps?: number; viaReceive?: () => Promise<ReceiveRoute> } = {},
  onStatus: Status = () => {},
): Promise<{ sold: bigint; got: bigint; txs: Hex[] }> {
  const pub = core.config.publicClient as PublicClient;
  const { seat, market: m } = pos;
  const share = BigInt(p.shareBps ?? 10_000);
  const held = await tokenBalance(pub, m.token, seat.account);
  const sold = (held * share) / 10_000n;
  if (sold === 0n) throw new Error("Nothing to sell.");
  const txs: Hex[] = [];
  const allowance = (await pub.readContract({ address: m.token, abi: ERC20, functionName: "allowance", args: [seat.account, s.router] })) as bigint;
  if (allowance < sold) txs.push(await seatCall(core, seat, { target: m.token, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [s.router, maxUint256] }) }));
  onStatus(`Selling ${m.symbol}`);
  // a HYPE sale pays the tip out of what it brings; a USDC sale out of the seat's key-note HYPE
  const tip = s.keeper?.tip ?? 0n;
  const usdcTip = m.pay === "USDC" && tip > 0n && (await pub.getBalance({ address: seat.account })) >= tip ? tip : 0n;
  const o = orderFor(m, "sell", sold, { tip: m.pay === "HYPE" ? tip : usdcTip, tipTo: s.keeper?.address });
  const expect = await simulateOrder(pub, s.router, o, seat.account);
  const call = swapCall({ ...o, minOut: less(expect, p.slippageBps ?? 300) });
  const before = m.pay === "HYPE" ? await pub.getBalance({ address: seat.account }) : await tokenBalance(pub, USDC, seat.account);
  txs.push(await seatCall(core, seat, { target: s.router, value: call.value, data: call.data }));
  const after = m.pay === "HYPE" ? await pub.getBalance({ address: seat.account }) : await tokenBalance(pub, USDC, seat.account);
  const got = after - before;
  onStatus("Returning it to your private balance");
  txs.push(...(await bringHome(core, pos, p.viaReceive, onStatus)));
  return { sold, got, txs };
}

/**
 * Everything but the token back into the private balance: USDC through a receive address, then HYPE through finish
 * (last: a seat that holds nothing else is closed by it).
 */
export async function bringHome(core: GloamCore, pos: Position, viaReceive?: () => Promise<ReceiveRoute>, onStatus: Status = () => {}): Promise<Hex[]> {
  const pub = core.config.publicClient as PublicClient;
  const txs: Hex[] = [];
  const usdc = await tokenBalance(pub, USDC, pos.seat.account);
  if (usdc > 0n) {
    if (!viaReceive) throw new Error("USDC comes home through a receive address of the private account.");
    const route = await viaReceive();
    txs.push(await seatCall(core, pos.seat, { target: USDC, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [route.address, usdc] }) }));
    onStatus("Sweeping the USDC into your private balance");
    await route.collect();
  }
  txs.push(...(await returnSeat(core, pos.seat, onStatus, viaReceive)));
  return txs;
}

/**
 * Before a holding's seat times out: a new seat (a small HYPE key note), the tokens moved into it, and the old seat's
 * HYPE back to the private balance. The trader sees only a later "private until".
 */
export async function rollOver(core: GloamCore, s: TradeSetup, pos: Position, p: { days?: SeatDays; viaReceive?: () => Promise<ReceiveRoute> } = {}, onStatus: Status = () => {}): Promise<Position> {
  const pub = core.config.publicClient as PublicClient;
  const seat = await openTradeSeat(core, s, grossFor(USDC_SEAT_HYPE), p.days ?? TRADE_DAYS, new Set(), onStatus);
  await waitFor("the new seat", async () => (await pub.getBalance({ address: seat.account })) >= seat.arrived);
  const held = await tokenBalance(pub, pos.market.token, pos.seat.account);
  onStatus("Moving the holding to its new seat");
  if (held > 0n) await seatCall(core, pos.seat, { target: pos.market.token, data: encodeFunctionData({ abi: ERC20, functionName: "transfer", args: [seat.account, held] }) });
  await bringHome(core, pos, p.viaReceive, onStatus);
  return { seat, market: pos.market };
}

/**
 * Every holding of this private account, found from the chain: its trading seats (recoverSeats, with the router as
 * the label and the rescue addresses as fallbacks), each with the token its first swap bought.
 */
export async function recoverPositions(core: GloamCore, router: Address, o: { logChunk?: bigint; onStatus?: Status } = {}): Promise<Position[]> {
  const pub = core.config.publicClient as PublicClient;
  const seats: FoundSeat[] = await recoverSeats(core, { labels: [router], receiveAddress: (n) => rescueAddress(core, n), logChunk: o.logChunk, onStatus: o.onStatus });
  const out: Position[] = [];
  for (const seat of seats) {
    const logs = await pub.getContractEvents({ address: router, abi: ROUTER_ABI, eventName: "Swapped", args: { caller: seat.account }, fromBlock: seat.openedBlock } as never);
    const first = logs[0] as unknown as { args: { tokenOut: Address } } | undefined;
    if (!first) continue;
    const market = await findMarket(pub, first.args.tokenOut).catch(() => null);
    if (market) out.push({ seat, market });
  }
  return out;
}

/**
 * After a seat's timeout, if it was never rolled over: its tokens (and HYPE) go to its rescue address. Anyone may send
 * this; the keeper does. The rescue key then signs from there.
 */
export async function rescueAfterTimeout(core: GloamCore, pos: Position): Promise<{ tx: Hex; rescue: PrivateKeyAccount }> {
  const BIDS = parseAbi(["function exitAfterTimeout((bytes32 nullifier, uint256 amount, address auction, address ownerKey, address fallbackTo, uint256 exitAfter) k, address[] tokens)"]);
  const tx = await core.config.submit({ kind: "escrow", to: pos.seat.bids, data: encodeFunctionData({ abi: BIDS, functionName: "exitAfterTimeout", args: [pos.seat.key as never, [pos.market.token, USDC]] }) });
  return { tx, rescue: rescueAccount(core, fallbackIndex(pos.seat.key.nullifier)) };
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
