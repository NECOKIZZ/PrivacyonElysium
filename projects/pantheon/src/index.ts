/**
 * Private perps on Pantheon (pantheonperps.com), Elysium's perps venue: every position is opened by its own seat.
 *
 * A seat is a one-time account of Cloak's escrow (CloakGloamBids), funded from the trader's private balance in Gloam's
 * vault with two notes: the USDC margin and a little HYPE for Pantheon's execution fees. Every call it makes is signed
 * by a one-time key only the trader's device can derive, and sent by Cloak's relay, so the trader's wallet never
 * appears. Pantheon sees a fresh address trading; two positions never share one.
 *
 * Pantheon's calls and their shapes come from its live contracts and its own client bundle (docs/PANTHEON.md). The
 * engine is read from Pantheon's pool at every open, and each position remembers its engine, so an engine swap needs no
 * change here.
 */
import { decodeFunctionData, encodeFunctionData, encodePacked, keccak256, parseAbi, parseEther, parseEventLogs, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { CLOAK_GLOAM_BIDS_ABI, type GloamCore } from "@cloakely/sdk";
import { PRIVACY, exitAfterFor, grossFor, openSeat, returnSeat, seatCall, type FoundSeat, type ReceiveRoute, type Seat, type SeatDays, type Status } from "@privacy-for-elysium/eloscape";

/** Pantheon's LP pool on Elysium mainnet: it names the live engine (`engine()`), and labels every Pantheon seat. */
export const PANTHEON_POOL = "0x9d73f372666fedce9c91baa751c5eefdbd55ecdc" as Address;
/** Pantheon's margin: Elysium's USDC (6 decimals), the same token Gloam's vault holds privately. */
export const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
/** Engines Pantheon has run, oldest first: recovery looks for positions on each (the pool's current one is added). */
export const KNOWN_ENGINES: Address[] = ["0xb0bcf9cf6a4ee65d6fc4c5497b789db9f9724be4", "0xDEA954c2093d94A17e8afB0c46A9596e5D1a2C7C"];
/** Pantheon's public market feed. */
export const PANTHEON_API = "https://pantheonperps.com/api";

/** How long a position's seat lives by default before anyone may push its funds to its fallback. */
export const POSITION_DAYS: SeatDays = 180;
/** HYPE a seat takes for Pantheon's execution fees: an open, a close and a trigger change at 0.0005 each, plus room. */
export const FEE_HYPE = parseEther("0.003");

export const ABI = {
  pool: parseAbi(["function totalAssets() view returns (uint256)", "function freeAssets() view returns (uint256)", "function engine() view returns (address)", "function proposedEngine() view returns (address)", "function engineReadyAt() view returns (uint256)"]),
  engine: parseAbi([
    "function requestOpen(bytes32 market, bool isLong, uint256 collateral, uint16 leverage, uint256 price, bool limit, uint128 takeProfit, uint128 stopLoss) payable returns (uint256)",
    "function requestClose(uint256 positionId, uint256 acceptablePrice) payable returns (uint256)",
    "function requestTrigger(uint256 positionId, uint256 price, bool stopLoss) payable returns (uint256)",
    "function cancelOrder(uint256 orderId)",
    "function executionFee() view returns (uint256)",
    "function oracle() view returns (address)",
    "function keeper() view returns (address)",
    "function paused() view returns (bool)",
    "function nextOrderId() view returns (uint256)",
    "function orders(uint256) view returns (uint8 kind, address trader, bytes32 market, bool isLong, uint256 collateral, uint16 leverage, uint256 acceptablePrice, uint256 positionId, uint64 createdAt)",
    "function positions(uint256) view returns (address trader, bytes32 market, bool isLong, uint256 collateral, uint256 size, uint256 entryPrice, uint256 reserved, uint64 openedAt, uint32 borrowRatePerHour, uint16 maintenanceMarginBps, uint16 tradeFeeBps)",
    "function markets(bytes32) view returns (bool enabled, uint16 maxLeverage, uint16 maintenanceMarginBps, uint16 tradeFeeBps, uint32 borrowRatePerHour, uint16 maxMarketShareBps, uint16 maxSideShareBps)",
    "function pnlOf(uint256 positionId, uint256 price) view returns (int256 pnl, uint256 fees)",
    "function deferred(address) view returns (uint256)",
    "function longSize(bytes32) view returns (uint256)",
    "function shortSize(bytes32) view returns (uint256)",
    "function owed(address) view returns (uint256)",
    "function claimDeferred(address trader) returns (uint256)",
    "function claimOwed()",
    "function executeOpen(uint256 orderId, uint256 fillPrice, uint64 priceTime)",
    "function executeClose(uint256 orderId, uint256 fillPrice, uint64 priceTime)",
    "event OrderRequested(uint256 indexed orderId, address indexed trader, bytes32 indexed market, uint8 kind)",
    "event OrderCancelled(uint256 indexed orderId, string reason)",
    "event PositionOpened(uint256 indexed positionId, address indexed trader, bytes32 indexed market, bool isLong, uint256 collateral, uint256 size, uint256 entryPrice)",
    "event PositionClosed(uint256 indexed positionId, uint256 exitPrice, int256 pnl, uint256 fees, uint256 payout)",
    "event PositionLiquidated(uint256 indexed positionId, uint256 markPrice)",
    "event Deferred(address indexed trader, uint256 amount)",
  ]),
  oracle: parseAbi(["function read(address) view returns (uint256 price, uint256 depth)"]),
  erc20: parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function transfer(address to, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)", "function allowance(address, address) view returns (uint256)"]),
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const BIDS = CLOAK_GLOAM_BIDS_ABI as any;
const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── markets and reads ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Pantheon's on-chain id for a market, from its name in Pantheon's feed: keccak256("elysium:" ‖ token address) for an
 * Elysium coin (checked against a live position), keccak256(name) for the rest ("BTC", "xyz:NVDA"…), as Pantheon's own
 * page computes it. Each listed id was checked enabled on the engine.
 */
export function marketId(key: string): Hex {
  const t = tokenOf(key);
  return t ? keccak256(encodePacked(["string", "address"], ["elysium:", t])) : keccak256(toHex(key));
}

/** The Elysium token behind a market name, or null for Pantheon's Hyperliquid-priced markets. */
export function tokenOf(key: string): Address | null {
  return /^elysium:0x[0-9a-fA-F]{40}$/.test(key) ? (key.slice(8) as Address) : null;
}

/** The name of an Elysium token's market. */
export const elysiumKey = (token: Address) => `elysium:${token}`;

/** The engine Pantheon's pool trades through now. */
export function engineOf(pub: PublicClient): Promise<Address> {
  return pub.readContract({ address: PANTHEON_POOL, abi: ABI.pool, functionName: "engine" });
}

export interface MarketRules {
  enabled: boolean;
  maxLeverage: number;
  maintenanceMarginBps: number;
  tradeFeeBps: number;
  borrowRatePerHour: number;
  maxMarketShareBps: number;
  maxSideShareBps: number;
}

/** A USD price as Pantheon's 18 decimals. */
export const px18 = (usd: number): bigint => parseEther(usd.toFixed(18).replace(/0+$/, "").replace(/\.$/, ""));

/**
 * A market's rules on an engine, and its price now (18-decimal USD). An Elysium coin's price is Pantheon's own oracle;
 * a Hyperliquid-priced market's is the mark price from Pantheon's feed, passed in as `feedPrice`.
 */
export async function market(pub: PublicClient, engine: Address, key: string, feedPrice?: number): Promise<{ rules: MarketRules; price: bigint; fee: bigint }> {
  const [r, oracle, fee] = await Promise.all([
    pub.readContract({ address: engine, abi: ABI.engine, functionName: "markets", args: [marketId(key)] }),
    pub.readContract({ address: engine, abi: ABI.engine, functionName: "oracle" }),
    pub.readContract({ address: engine, abi: ABI.engine, functionName: "executionFee" }),
  ]);
  const token = tokenOf(key);
  let price: bigint;
  if (token) [price] = await pub.readContract({ address: oracle, abi: ABI.oracle, functionName: "read", args: [token] });
  else if (feedPrice && feedPrice > 0) price = px18(feedPrice);
  else throw new Error(`No price for ${key}: pass Pantheon's feed price.`);
  const rules: MarketRules = { enabled: r[0], maxLeverage: r[1], maintenanceMarginBps: r[2], tradeFeeBps: r[3], borrowRatePerHour: r[4], maxMarketShareBps: r[5], maxSideShareBps: r[6] };
  return { rules, price, fee };
}

/**
 * Room for a new position on one side of a market, in USD of size: the engine's caps (a share of the pool's money per
 * market and per side) less what's already open there. Pantheon cancels an order over it.
 */
export async function roomOnChain(pub: PublicClient, engine: Address, key: string, isLong: boolean): Promise<{ side: number; market: number; pool: number }> {
  const id = marketId(key);
  const [r, assets, long, short] = await Promise.all([
    pub.readContract({ address: engine, abi: ABI.engine, functionName: "markets", args: [id] }),
    pub.readContract({ address: PANTHEON_POOL, abi: ABI.pool, functionName: "totalAssets" }),
    pub.readContract({ address: engine, abi: ABI.engine, functionName: "longSize", args: [id] }),
    pub.readContract({ address: engine, abi: ABI.engine, functionName: "shortSize", args: [id] }),
  ]);
  const usd = (x: bigint) => Number(x) / 1e6;
  const sideCap = (assets * BigInt(r[6])) / 10_000n, marketCap = (assets * BigInt(r[5])) / 10_000n;
  const side = Math.max(0, usd(sideCap - (isLong ? long : short)));
  const mkt = Math.max(0, usd(marketCap - long - short));
  return { side: Math.min(side, mkt), market: mkt, pool: usd(assets) };
}

/** A market as Pantheon's feed lists it. */
export interface FeedMarket {
  /** Pantheon's name for it: "BTC", "xyz:NVDA", "elysium:0x…". */
  key: string;
  /** The Elysium token, for Elysium coins. */
  token?: Address;
  symbol: string;
  name: string;
  /** "elysium", "crypto", "stock", "index", "commodity" or "fx". */
  cls: string;
  price: number;
  prevDayPx: number;
  dayVolumeUsd: number;
  openInterestUsd: number;
  marketCapUsd: number;
  /** Elysium coins: the depth of their pool on Elysium. */
  depthUsd: number;
  paused: boolean;
  /** Stocks and the like outside market hours. */
  offHours: boolean;
  /** Elysium coins only: Pantheon's per-side caps in its feed. */
  sideCapUsd?: number;
  longUsd?: number;
  shortUsd?: number;
  maxLeverage: number;
}

/** Every market in Pantheon's public feed: Elysium coins, and the Hyperliquid-priced crypto, stocks, indexes and more. */
export async function feedMarkets(api: string = PANTHEON_API): Promise<FeedMarket[]> {
  const r = await fetch(`${api.replace(/\/$/, "")}/markets`);
  if (!r.ok) throw new Error(`Pantheon's market feed answered ${r.status}.`);
  const j = (await r.json()) as { markets: Record<string, unknown>[] };
  return j.markets.map((m) => {
    const e = m.elysium as Record<string, unknown> | undefined;
    const key = e ? elysiumKey(e.token as Address) : String(m.id);
    return {
      key,
      token: e ? (e.token as Address) : undefined,
      symbol: String(m.symbol),
      name: String(m.name ?? m.symbol),
      cls: String(m.cls ?? (e ? "elysium" : "crypto")),
      price: Number(e?.livePx ?? m.markPx ?? 0),
      prevDayPx: Number(m.prevDayPx ?? 0),
      dayVolumeUsd: Number(m.dayVolumeUsd ?? 0),
      openInterestUsd: Number(m.openInterestUsd ?? 0),
      marketCapUsd: Number(e?.marketCapUsd ?? 0),
      depthUsd: Number(e?.depthUsd ?? 0),
      paused: Boolean(e?.paused),
      offHours: Boolean(m.offHours),
      sideCapUsd: e ? Number(e.sideCapUsd ?? 0) : undefined,
      longUsd: e ? Number(e.longUsd ?? 0) : undefined,
      shortUsd: e ? Number(e.shortUsd ?? 0) : undefined,
      maxLeverage: Number(m.maxLeverage ?? 3),
    };
  });
}

/** Room for an Elysium coin from the feed's own caps (Pantheon adds a coin cap of its own on top of the engine's). */
export function roomUsd(m: FeedMarket, isLong: boolean): number {
  if (m.sideCapUsd === undefined) return Infinity;
  return Math.max(0, m.sideCapUsd - ((isLong ? m.longUsd : m.shortUsd) ?? 0));
}

/** Pantheon's candles for a market (interval "1m", "5m", "15m", "1h", "4h" or "1d"), oldest first. */
export interface Candle { t: number; o: number; h: number; l: number; c: number }
export async function candles(key: string, interval: string, api: string = PANTHEON_API): Promise<Candle[]> {
  const r = await fetch(`${api.replace(/\/$/, "")}/candles?market=${encodeURIComponent(key)}&interval=${interval}`);
  if (!r.ok) throw new Error(`Pantheon's chart answered ${r.status}.`);
  return ((await r.json()) as { candles: Candle[] }).candles ?? [];
}

/**
 * Where an isolated position closes on its own: when its loss reaches its margin less the maintenance margin.
 * Approximate (Pantheon's fees and hourly borrowing move it a little closer over time).
 */
export function liquidationPrice(entry: number, isLong: boolean, leverage: number, maintenanceMarginBps: number, tradeFeeBps = 0): number {
  const room = 1 / leverage - maintenanceMarginBps / 10_000 / leverage - tradeFeeBps / 10_000;
  return isLong ? entry * (1 - room) : entry * (1 + room);
}

// ── a private position ──────────────────────────────────────────────────────────────────────────────────────────

export interface PrivatePosition {
  seat: Seat;
  /** The engine the order went to: its close and claims go there, even after Pantheon swaps engines. */
  engine: Address;
  /** Pantheon's name for the market ("BTC", "elysium:0x…"). Older records carry only `token`. */
  key: string;
  token?: Address;
  market: Hex;
  isLong: boolean;
  /** USDC margin (6 decimals) the seat put up. */
  collateral: bigint;
  leverage: number;
  orderId: bigint;
  positionId?: bigint;
}

export interface OpenInput {
  /** Pantheon's name for the market ("BTC", "elysium:0x…"). */
  key: string;
  /** The market's price now, from Pantheon's feed, for Hyperliquid-priced markets. */
  feedPrice?: number;
  isLong: boolean;
  /** Margin in USDC (6 decimals), as it should reach Pantheon. Gloam's exit fee comes on top. */
  collateral: bigint;
  leverage: number;
  /** The worst fill price accepted (18 decimals); with `limit`, the limit price. */
  price: bigint;
  limit?: boolean;
  takeProfit?: bigint;
  stopLoss?: bigint;
  /** HYPE for execution fees (FEE_HYPE by default). */
  feeHype?: bigint;
  days?: SeatDays;
}

export interface SeatPlan {
  /** The seat's fallback: a receive address of the private account derived from the note (never the wallet). */
  fallbackTo: (nullifier: Hex) => Promise<Address>;
  /** Called once the seat exists: save it at once. */
  onSeat?: (seat: Seat) => void;
}

/** Acceptable price for a market order, `slippageBps` worse than `price` for the trader. */
export function acceptable(price: bigint, isLong: boolean, slippageBps = 100): bigint {
  return isLong ? (price * BigInt(10_000 + slippageBps)) / 10_000n : (price * BigInt(10_000 - slippageBps)) / 10_000n;
}

async function waitFor(what: string, ok: () => Promise<boolean>, tries = 180): Promise<void> {
  for (let i = 0; i < tries; i++) {
    if (await ok()) return;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** Unshield exactly `net` USDC (after Gloam's fee) from the private balance straight to an address the account owns. */
async function sendUsdc(core: GloamCore, to: Address, net: bigint, exclude: Set<bigint>, onStatus: Status): Promise<void> {
  onStatus("Moving USDC margin from your private balance");
  const note = await core.exactNote(USDC, grossFor(net), onStatus, exclude);
  exclude.add(note.commitment);
  const s = await core.spendProof(note, to, onStatus);
  await core.config.submit({
    kind: "unshield",
    to: PRIVACY.gloamVault,
    data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [s.proof, s.root, s.nullifier, s.asset, to, s.amount] }),
  });
}

/**
 * Open a position privately: a fresh seat gets the fee HYPE and the USDC margin from the private balance, approves
 * the engine for exactly the margin, and asks Pantheon to open. Pantheon's keeper then fills or cancels it.
 */
export async function openPrivately(core: GloamCore, p: OpenInput, plan: SeatPlan, onStatus: Status = () => {}): Promise<PrivatePosition> {
  const pub = core.config.publicClient as PublicClient;
  const engine = await engineOf(pub);
  const m = await market(pub, engine, p.key, p.feedPrice);
  if (!m.rules.enabled) throw new Error("Pantheon isn't taking orders on this market.");
  if (p.leverage < 1 || p.leverage > m.rules.maxLeverage) throw new Error(`Leverage on this market is 1× to ${m.rules.maxLeverage}×.`);
  if (await pub.readContract({ address: engine, abi: ABI.engine, functionName: "paused" })) throw new Error("Pantheon is paused right now.");
  const feeHype = p.feeHype ?? FEE_HYPE;
  if (feeHype < m.fee) throw new Error("Not enough HYPE for Pantheon's execution fee.");

  const exclude = new Set<bigint>();
  const seat = await openSeat(core, { amount: grossFor(feeHype), fallbackTo: plan.fallbackTo, exitAfter: exitAfterFor(p.days ?? POSITION_DAYS), game: PANTHEON_POOL, exclude }, onStatus);
  plan.onSeat?.(seat);
  await sendUsdc(core, seat.account, p.collateral, exclude, onStatus);
  onStatus("Waiting for the seat's margin to land");
  await waitFor("the seat's margin", async () => (await pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [seat.account] })) >= p.collateral && (await pub.getBalance({ address: seat.account })) >= m.fee);

  onStatus("Approving Pantheon for the margin");
  await seatCall(core, seat, { target: USDC, data: encodeFunctionData({ abi: ABI.erc20, functionName: "approve", args: [engine, p.collateral] }) });
  onStatus("Asking Pantheon to open");
  const tx = await seatCall(core, seat, {
    target: engine,
    value: m.fee,
    data: encodeFunctionData({
      abi: ABI.engine,
      functionName: "requestOpen",
      args: [marketId(p.key), p.isLong, p.collateral, p.leverage, p.price, p.limit ?? false, p.takeProfit ?? 0n, p.stopLoss ?? 0n],
    }),
  });
  const rc = await pub.waitForTransactionReceipt({ hash: tx });
  const req = parseEventLogs({ abi: ABI.engine, logs: rc.logs, eventName: "OrderRequested" }).find((l) => l.args.trader.toLowerCase() === seat.account.toLowerCase());
  if (!req) throw new Error("Pantheon didn't record the order.");
  return { seat, engine, key: p.key, token: tokenOf(p.key) ?? undefined, market: marketId(p.key), isLong: p.isLong, collateral: p.collateral, leverage: p.leverage, orderId: req.args.orderId };
}

export type PositionState = "pending" | "cancelled" | "open" | "closed";

export interface PositionView {
  state: PositionState;
  cancelReason?: string;
  /** Pending only: when the order was placed (seconds), and when Pantheon lets it be cancelled. */
  createdAt?: number;
  cancellableAt?: number;
  positionId?: bigint;
  size?: bigint;
  entryPrice?: bigint;
  collateral?: bigint;
  /** Profit or loss now, after fees (USDC, 6 decimals), at the oracle's price. */
  pnl?: bigint;
  price?: bigint;
  /** What the seat holds now, and what Pantheon still owes it. */
  seatUsdc: bigint;
  seatHype: bigint;
  deferred: bigint;
  owed: bigint;
}

/** Where a private position stands, read from its engine's events and state. */
export async function positionView(pub: PublicClient, pp: PrivatePosition, feedPrice?: number): Promise<PositionView> {
  const seat = pp.seat.account;
  const from = await openedBlock(pub, pp);
  const [opened, cancelled, seatUsdc, seatHype, deferred, owed] = await Promise.all([
    pub.getContractEvents({ address: pp.engine, abi: ABI.engine, eventName: "PositionOpened", args: { trader: seat }, fromBlock: from }),
    pub.getContractEvents({ address: pp.engine, abi: ABI.engine, eventName: "OrderCancelled", args: { orderId: pp.orderId }, fromBlock: from }),
    pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [seat] }),
    pub.getBalance({ address: seat }),
    pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "deferred", args: [seat] }),
    pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "owed", args: [seat] }),
  ]);
  const base = { seatUsdc, seatHype, deferred, owed };
  const o = opened.at(-1);
  if (!o) {
    if (cancelled.length) return { state: "cancelled", cancelReason: cancelled[0].args.reason, ...base };
    const ord = await pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "orders", args: [pp.orderId] }).catch(() => null);
    const createdAt = ord ? Number(ord[8]) : undefined;
    return { state: "pending", createdAt, cancellableAt: createdAt ? createdAt + CANCEL_AFTER : undefined, ...base };
  }
  const positionId = o.args.positionId!;
  pp.positionId = positionId;
  const pos = await pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "positions", args: [positionId] });
  if (pos[0] === zeroAddress || pos[4] === 0n) return { state: "closed", positionId, ...base };
  const open = { state: "open" as const, positionId, collateral: pos[3], size: pos[4], entryPrice: pos[5], ...base };
  const m = await market(pub, pp.engine, keyOf(pp), feedPrice).catch(() => null);
  if (!m) return open; // no price to value it at right now
  const [pnl] = await pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "pnlOf", args: [positionId, m.price] });
  return { ...open, pnl, price: m.price };
}

/** A position's market name (older records only kept the Elysium token). */
export const keyOf = (pp: Pick<PrivatePosition, "key" | "token">): string => pp.key ?? elysiumKey(pp.token!);

const openedCache = new Map<string, bigint>();
/** The block the seat's open landed in or before: events are read from there, not from the chain's start. */
async function openedBlock(pub: PublicClient, pp: PrivatePosition): Promise<bigint> {
  const k = pp.seat.account.toLowerCase();
  if (!openedCache.has(k)) {
    const tx = await pub.getTransactionReceipt({ hash: pp.seat.txHash }).catch(() => null);
    openedCache.set(k, tx ? tx.blockNumber : 0n);
  }
  return openedCache.get(k)!;
}

async function positionIdOf(pub: PublicClient, pp: PrivatePosition): Promise<bigint> {
  if (pp.positionId !== undefined) return pp.positionId;
  const v = await positionView(pub, pp);
  if (v.positionId === undefined) throw new Error("This position hasn't opened yet.");
  return v.positionId;
}

/** Ask Pantheon to close the position at `acceptablePrice` or better (its keeper fills it). */
export async function closePrivately(core: GloamCore, pp: PrivatePosition, acceptablePrice: bigint, onStatus: Status = () => {}): Promise<Hex> {
  const pub = core.config.publicClient as PublicClient;
  const id = await positionIdOf(pub, pp);
  const fee = await pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "executionFee" });
  onStatus("Asking Pantheon to close");
  return seatCall(core, pp.seat, { target: pp.engine, value: fee, data: encodeFunctionData({ abi: ABI.engine, functionName: "requestClose", args: [id, acceptablePrice] }) });
}

/** Set or move the position's take-profit (`stopLoss` false) or stop (`stopLoss` true). */
export async function setTrigger(core: GloamCore, pp: PrivatePosition, price: bigint, stopLoss: boolean, onStatus: Status = () => {}): Promise<Hex> {
  const pub = core.config.publicClient as PublicClient;
  const id = await positionIdOf(pub, pp);
  const fee = await pub.readContract({ address: pp.engine, abi: ABI.engine, functionName: "executionFee" });
  onStatus(stopLoss ? "Setting the stop" : "Setting the take-profit");
  return seatCall(core, pp.seat, { target: pp.engine, value: fee, data: encodeFunctionData({ abi: ABI.engine, functionName: "requestTrigger", args: [id, price, stopLoss] }) });
}

/** Cancel the open order while Pantheon hasn't filled it yet; the margin comes back to the seat. */
export async function cancelPrivately(core: GloamCore, pp: PrivatePosition, onStatus: Status = () => {}): Promise<Hex> {
  const pub = core.config.publicClient as PublicClient;
  const data = encodeFunctionData({ abi: ABI.engine, functionName: "cancelOrder", args: [pp.orderId] });
  // Pantheon refuses a cancel before the order has waited CANCEL_AFTER seconds (TooEarly): say so plainly
  try {
    await pub.call({ account: pp.seat.account, to: pp.engine, data });
  } catch (e) {
    if (/0x085de625|TooEarly/.test(String((e as { details?: string })?.details ?? "") + String(e))) {
      throw new Error(`Pantheon lets you cancel an order once it has waited ${CANCEL_AFTER} seconds unfilled. Try again in a moment.`);
    }
  }
  onStatus("Cancelling the order");
  return seatCall(core, pp.seat, { target: pp.engine, data });
}

/** Pantheon's rule: a market order not filled after this many seconds may be cancelled (its rules page). */
export const CANCEL_AFTER = 30;

/**
 * After the position has closed (or its order was cancelled): collect what Pantheon still owes the seat, then bring
 * the seat's USDC and leftover HYPE back into the private balance.
 *
 * USDC goes through a fresh receive address of the private account (`viaReceive`), which deposits it into Gloam's
 * vault: the escrow's own finish() sends tokens to Cloak's launch vault, which doesn't hold USDC. The HYPE goes back
 * through finish() into Gloam's vault, last, since finish closes the seat.
 */
export async function settlePrivately(
  core: GloamCore,
  pp: PrivatePosition,
  viaReceive: () => Promise<ReceiveRoute>,
  onStatus: Status = () => {},
): Promise<{ usdc: bigint; hype: bigint; txs: Hex[] }> {
  const pub = core.config.publicClient as PublicClient;
  const v = await positionView(pub, pp);
  if (v.state === "open" || v.state === "pending") throw new Error("Close the position (or cancel the order) first.");
  const txs: Hex[] = [];
  if (v.deferred > 0n) {
    onStatus("Collecting the payout Pantheon deferred");
    txs.push(await seatCall(core, pp.seat, { target: pp.engine, data: encodeFunctionData({ abi: ABI.engine, functionName: "claimDeferred", args: [pp.seat.account] }) }));
  }
  if (v.owed > 0n) {
    onStatus("Collecting what Pantheon owes the seat");
    txs.push(await seatCall(core, pp.seat, { target: pp.engine, data: encodeFunctionData({ abi: ABI.engine, functionName: "claimOwed" }) }));
  }
  const usdc = await pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [pp.seat.account] });
  if (usdc > 0n) {
    const route = await viaReceive();
    onStatus("Moving the USDC to a fresh receive address of your private account");
    txs.push(await seatCall(core, pp.seat, { target: USDC, data: encodeFunctionData({ abi: ABI.erc20, functionName: "transfer", args: [route.address, usdc] }) }));
    onStatus("Sweeping it into your private balance");
    await route.collect();
  }
  const hype = await pub.getBalance({ address: pp.seat.account });
  if (hype > 0n) txs.push(...(await returnSeat(core, pp.seat, onStatus, viaReceive)));
  return { usdc, hype, txs };
}

// ── USDC home through a receive address ──────────────────────────────────────────────────────────────────────

const RECEIVE = parseAbi([
  "function shieldDigest(address box, address vault, address asset, uint256 amount, bytes32 commitment) view returns (bytes32)",
  "function shield(address ownerKey, uint256 n, address vault, address asset, uint256 amount, bytes32 commitment, bytes proof, bytes signature)",
]);
const LIMIT = parseAbi(["function depositLimit(address) view returns (uint128 perDeposit, uint128 total)", "function deposited(address) view returns (uint256)"]);

/** The parts of the SDK's private account a USDC sweep needs (GloamPrivate). */
export interface ReceiveAccount {
  cores: GloamCore[];
  receiveAddress(n: number): Promise<Address>;
}

/**
 * Move the USDC waiting at receive address `n` into Gloam's vault as new private notes, as the SDK's
 * collectReceived() does for its listed tokens (which don't include USDC): a note of exactly the amount, proved here,
 * signed by the address's owner key, sent by the relay, and announced so any device finds it. Deposits are capped per
 * deposit and in total by the vault; what doesn't fit now waits at the address for the next sweep.
 */
export async function collectUsdc(priv: ReceiveAccount, n: number, onStatus: Status = () => {}): Promise<bigint> {
  const core = priv.cores.find((c) => c.config.pool.toLowerCase() === PRIVACY.gloamVault.toLowerCase()) ?? priv.cores[0];
  const pub = core.config.publicClient as PublicClient;
  const box = await priv.receiveAddress(n);
  // the SDK keeps the owner key's maker private in its types; it's the same key collectReceived() signs with
  const key = (priv as unknown as { receiveKey(n: number): { address: Address; sign(p: { hash: Hex }): Promise<Hex> } }).receiveKey(n);
  let left = await pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [box] });
  let moved = 0n;
  while (left > 0n) {
    const [per, total] = await pub.readContract({ address: core.config.pool, abi: LIMIT, functionName: "depositLimit", args: [USDC] });
    const dep = await pub.readContract({ address: core.config.pool, abi: LIMIT, functionName: "deposited", args: [USDC] });
    let amount = left < per ? left : per;
    if (amount > (total > dep ? total - dep : 0n)) amount = total > dep ? total - dep : 0n;
    if (amount === 0n) break;
    onStatus("Moving the USDC into your private balance");
    const m = await core.depositFor(USDC, amount);
    const digest = await pub.readContract({ address: PRIVACY.receive, abi: RECEIVE, functionName: "shieldDigest", args: [box, core.config.pool, USDC, amount, m.deposit.commitment] });
    const signature = await key.sign({ hash: digest });
    await core.config.submit({
      kind: "escrow",
      to: PRIVACY.receive,
      data: encodeFunctionData({ abi: RECEIVE, functionName: "shield", args: [key.address, BigInt(n), core.config.pool, USDC, amount, m.deposit.commitment, m.deposit.proof, signature] }),
    });
    core.track({ commitment: m.note.commitment, asset: USDC, amount, secret: m.note.secret });
    await core.postSafe(BigInt(m.deposit.commitment), [m.ticket], onStatus);
    moved += amount;
    left -= amount;
  }
  return moved;
}

// ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The label every Pantheon seat carries (its key's `auction`), for recoverSeats. */
export const PANTHEON_SEAT_LABELS: Address[] = [PANTHEON_POOL];

/**
 * Turn seats found on chain (recoverSeats with PANTHEON_SEAT_LABELS) back into positions: each seat's first order on
 * any engine Pantheon has run.
 */
export async function recoverPantheon(pub: PublicClient, seats: FoundSeat[], api: string = PANTHEON_API): Promise<PrivatePosition[]> {
  const engines = [...new Set([...KNOWN_ENGINES, await engineOf(pub)].map((a) => a.toLowerCase()))] as Address[];
  const out: PrivatePosition[] = [];
  for (const s of seats) {
    if (s.label.toLowerCase() !== PANTHEON_POOL.toLowerCase()) continue;
    for (const engine of engines) {
      const reqs = await pub.getContractEvents({ address: engine, abi: ABI.engine, eventName: "OrderRequested", args: { trader: s.account }, fromBlock: s.openedBlock });
      const first = reqs[0];
      if (!first) continue;
      const orderId = first.args.orderId!;
      // a filled or cancelled order is cleared from `orders`, so the open's own calldata is the record
      const tx = await pub.getTransaction({ hash: first.transactionHash! });
      const inner = decodeSeatCall(tx.input);
      if (!inner) continue;
      const [mkt, isLong, collateral, leverage] = inner;
      const key = (await keyOfMarket(mkt, api)) ?? mkt;
      const opened = await pub.getContractEvents({ address: engine, abi: ABI.engine, eventName: "PositionOpened", args: { trader: s.account }, fromBlock: first.blockNumber! });
      out.push({ seat: s, engine, key, token: tokenOf(key) ?? undefined, market: mkt, isLong, collateral, leverage, orderId, positionId: opened[0]?.args.positionId });
      break;
    }
  }
  return out;
}

/** The requestOpen arguments inside a relayed ownerCall (escrow call → seat call → Pantheon's engine). */
function decodeSeatCall(input: Hex): readonly [Hex, boolean, bigint, number] | null {
  try {
    const outer = decodeFunctionData({ abi: BIDS, data: input });
    if (outer.functionName !== "ownerCall") return null;
    const data = (outer.args as unknown[])[3] as Hex;
    const inner = decodeFunctionData({ abi: ABI.engine, data });
    if (inner.functionName !== "requestOpen") return null;
    const a = inner.args as readonly unknown[];
    return [a[0] as Hex, a[1] as boolean, a[2] as bigint, a[3] as number];
  } catch {
    return null;
  }
}

/** The market name behind an on-chain id, from Pantheon's feed (null when the feed doesn't list it). */
async function keyOfMarket(id: Hex, api: string): Promise<string | null> {
  try {
    return (await feedMarkets(api)).find((m) => marketId(m.key) === id)?.key ?? null;
  } catch {
    return null;
  }
}
