/**
 * Private launches and private holding on Montra (montramarkets.xyz), Elysium's Uniswap v4 launchpad.
 *
 * Every Montra call here is made by a seat: a one-time account of Cloak's escrow (CloakGloamBids), funded from the
 * player's private balance in Gloam's vault and driven by an owner key only the player's device can derive. Cloak's
 * relay sends the transactions, so the player's wallet never appears.
 *
 *  - A **mine** is the seat that launches a token. Montra makes the caller the creator, so the mine is the creator and
 *    (unless the fees go elsewhere) the fee recipient. Its creator fees are claimed into the private balance.
 *  - A **holding** is a seat that buys a Montra token and holds it. It earns Montra's holder rewards like any holder,
 *    claims them into the private balance, and sells back into it.
 *
 * Gas rule: what pays out pays its own way. A fee claim or a reward claim sends the relay the claim's gas (from the
 * transactions' receipts, plus estimates for the payment and the deposit) out of what it claimed, and runs only when
 * what it would claim covers that at least 1.5 times. Launches and trades are sent like Eloscape plays.
 *
 * Contracts and ABIs are Montra's own (montramarkets.xyz/docs/abis.json, build in abis.json): every address is read
 * from Montra's registry, as Montra's docs ask. Checked on a fork of Elysium mainnet (test/montra.fork.ts).
 */
import { decodeEventLog, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, stringToHex, toHex, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import type { GloamCore } from "@cloakely/sdk";
import { HYPE, PRIVACY, exitAfterFor, grossFor, openSeat, seatCall, returnSeat, type FoundSeat, type ReceiveRoute, type Seat, type SeatDays, type Status } from "@privacy-for-elysium/eloscape";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import abis from "./abis.json";
import launcherBuild from "./launcher.json";

const C = abis.contracts as unknown as Record<string, Abi>;
export const ABI = {
  registry: C.LaunchpadRegistry,
  factory: C.LaunchFactory,
  hook: C.LaunchHook,
  token: C.LaunchToken,
  lens: C.LaunchLens,
  router: C.LaunchRouter,
  splitter: C.FeeSplitter,
  terms: C.LaunchTerms,
};

/** Montra's registry on Elysium mainnet: the one address an integration hard-codes (Montra's docs, Contracts). */
export const MONTRA_REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7" as Address;
/** In a fee route, address one names the token's holders (Montra's `HOLDERS`). */
export const HOLDERS = "0x0000000000000000000000000000000000000001" as Address;
/** Our Montra Builders code, put on every launch as an ERC-8021 suffix. */
export const BUILDER_CODE = "cloak";
/**
 * How long a mine or a holding seat lives by default before anyone may push what it holds to its fallback (a receive
 * address of the private account). The creator or holder picks from SEAT_DAYS, up to two years.
 */
export const MINE_DAYS: SeatDays = 365;
/** What a mine is funded with when the launch itself costs nothing (no first buy): it comes back with the first claim. */
export const MINE_FLOAT = 1_000_000_000_000_000n; // 0.001 HYPE
export const HOLDING_DAYS: SeatDays = 180;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A trade's deadline from the chain's own clock (a device clock can be off), ten minutes ahead. */
const deadline = async (pub: PublicClient) => (await pub.getBlock()).timestamp + 600n;

/**
 * ERC-8021 attribution for Montra Builders: the code's ASCII, its length in one byte, schema 0, then the 16-byte
 * marker, appended after the factory call's calldata (montramarkets.xyz/docs/builders). Inside a seat's call it sits
 * in the escrow's calldata, which Montra's indexer still finds.
 */
export function builderSuffix(code: string = BUILDER_CODE): Hex {
  if (!/^[a-z0-9][a-z0-9-]{2,31}$/.test(code)) throw new Error("Builder codes are 3 to 32 of a-z, 0-9 and dashes.");
  const ascii = Array.from(code, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  return `0x${ascii}${code.length.toString(16).padStart(2, "0")}00${"8021".repeat(8)}` as Hex;
}

// ── addresses and reads ──────────────────────────────────────────────────────────────────────────────────────────

export interface MontraAddresses {
  factory: Address;
  router: Address;
  lens: Address;
  poolManager: Address;
}

const cache = new Map<string, Promise<MontraAddresses>>();
/** Montra's addresses, read from its registry (once per client). */
export function montraAddresses(pub: PublicClient, registry: Address = MONTRA_REGISTRY): Promise<MontraAddresses> {
  const k = `${registry}`;
  if (!cache.has(k)) {
    const get = (name: string) => pub.readContract({ address: registry, abi: ABI.registry, functionName: "get", args: [stringToHex(name, { size: 32 })] }) as Promise<Address>;
    const p = Promise.all([get("factory"), get("router"), get("lens"), get("poolManager")]).then(([factory, router, lens, poolManager]) => {
      if ([factory, router, lens].some((a) => !a || a === zeroAddress)) throw new Error("Montra's registry didn't name its contracts.");
      return { factory, router, lens, poolManager };
    });
    p.catch(() => cache.delete(k));
    cache.set(k, p);
  }
  return cache.get(k)!;
}

/**
 * The terms a launch picks from Montra's terms book (launchWith's Choice): the pairing, and a fee tier, an anti-snipe
 * window and a shape by the book's ids, with the opening the launch expects and how far it may move (Montra's docs,
 * Moving to launchWith). Launching by a config row's id stopped on 12 Dec 2026.
 */
export interface LaunchChoice {
  quote: Address;
  epoch: number;
  shape: number;
  tier: number;
  window: number;
  openTick: number;
  slackTicks: number;
  ext: Hex;
}

/** What Montra's own site sends: about 2% of movement in the opening before the launch reverts OpeningMoved. */
export const OPENING_SLACK = 200;

export interface LaunchRow {
  /** The term key Montra logs as TokenLaunched's configId: TERM_BASE | epoch << 24 | shape << 16 | tier << 8 | window. */
  id: bigint;
  /** What the token pairs with: HYPE (address zero), MONTRA, KNTQ, or a stock or index token. */
  quote: Address;
  /** The pairing's symbol and decimals, read from its token. */
  quoteSymbol: string;
  quoteDecimals: number;
  totalFeePips: number;
  earlyBuyFeeWindow: number;
  moduleSetId: bigint;
  /** What launchWith takes for these terms (the opening as read now). */
  choice: LaunchChoice;
}

const TERM_BASE = 1n << 40n;
const LINE_ACTIVE = 1;

/** The terms book's menu: every pairing open now, each fee tier and anti-snipe window it offers, read from the chain. */
export async function launchRows(pub: PublicClient): Promise<LaunchRow[]> {
  const { factory } = await montraAddresses(pub);
  const book = (await pub.readContract({ address: factory, abi: ABI.factory, functionName: "terms" })) as Address;
  const [epoch, count] = (await Promise.all([
    pub.readContract({ address: book, abi: ABI.terms, functionName: "EPOCH" }),
    pub.readContract({ address: book, abi: ABI.terms, functionName: "quoteCount" }),
  ])) as [number, bigint];
  const [assets, lines] = (await pub.readContract({ address: book, abi: ABI.terms, functionName: "quotes", args: [0n, count] })) as [Address[], { status: number }[]];
  const open = assets.filter((_, i) => lines[i].status === LINE_ACTIVE);
  const menus = await pub.multicall({ contracts: open.map((a) => ({ address: book, abi: ABI.terms, functionName: "menuOf", args: [a] }) as const), allowFailure: true });
  const quotes = open.filter((q) => q.toLowerCase() !== HYPE) as Address[];
  const meta = new Map<string, { symbol: string; decimals: number }>([[HYPE, { symbol: "HYPE", decimals: 18 }]]);
  if (quotes.length) {
    const got = await pub.multicall({
      contracts: quotes.flatMap((q) => [{ address: q, abi: ERC20_META, functionName: "symbol" }, { address: q, abi: ERC20_META, functionName: "decimals" }] as const),
      allowFailure: true,
    });
    quotes.forEach((q, i) => meta.set(q.toLowerCase(), { symbol: String(got[2 * i].result ?? "?"), decimals: Number(got[2 * i + 1].result ?? 18) }));
  }
  type Menu = [
    { openTick: number },
    { shapeId: number; exists: boolean },
    { moduleSetId: number },
    { totalFeePips: number }[],
    readonly number[],
    { length: number }[],
    readonly number[],
    boolean,
  ];
  const rows: LaunchRow[] = [];
  open.forEach((quote, i) => {
    const r = menus[i];
    if (r.status !== "success") return;
    const [line, menu, shape, tiers, tierIds, windows, windowIds, plain] = r.result as unknown as Menu;
    if (!menu.exists) return;
    const ws: { id: number; length: number }[] = windowIds.map((id, j) => ({ id, length: windows[j].length }));
    if (plain && !ws.some((w) => w.id === 0)) ws.unshift({ id: 0, length: 0 });
    const m = meta.get(quote.toLowerCase()) ?? { symbol: "?", decimals: 18 };
    tierIds.forEach((tier, j) => {
      for (const w of ws) {
        const choice: LaunchChoice = { quote, epoch, shape: menu.shapeId, tier, window: w.id, openTick: line.openTick, slackTicks: OPENING_SLACK, ext: `0x${"0".repeat(64)}` };
        rows.push({
          id: TERM_BASE | (BigInt(epoch) << 24n) | (BigInt(menu.shapeId) << 16n) | (BigInt(tier) << 8n) | BigInt(w.id),
          quote, quoteSymbol: m.symbol, quoteDecimals: m.decimals,
          totalFeePips: tiers[j].totalFeePips, earlyBuyFeeWindow: w.length, moduleSetId: BigInt(shape.moduleSetId), choice,
        });
      }
    });
  });
  return rows;
}

/** The choice with the pairing's opening as it is now (it moves; a launch refuses an opening more than the slack away). */
export async function freshChoice(pub: PublicClient, c: LaunchChoice): Promise<LaunchChoice> {
  const { factory } = await montraAddresses(pub);
  const book = (await pub.readContract({ address: factory, abi: ABI.factory, functionName: "terms" })) as Address;
  const line = (await pub.readContract({ address: book, abi: ABI.terms, functionName: "quote", args: [c.quote] })) as { openTick: number };
  return { ...c, openTick: line.openTick };
}
const ERC20_META = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);
const ERC20_MOVE = parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function balanceOf(address) view returns (uint256)"]);

/** Montra's supply choices, in whole coins (its launch page: one billion to one quadrillion). */
export const SUPPLY_CHOICES = [1_000_000_000n, 10_000_000_000n, 100_000_000_000n, 1_000_000_000_000n] as const;

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface TokenInfo {
  token: Address;
  poolId: Hex;
  hook: Address;
  key: PoolKey;
  symbol: string;
  name: string;
  /** What it pairs with (HYPE is address zero). */
  quote: Address;
  /** The swap direction that buys the token with its pairing. */
  buyZeroForOne: boolean;
}

/** A Montra token's pool, read from the token and its hook. */
export async function tokenInfo(pub: PublicClient, token: Address): Promise<TokenInfo> {
  const [poolId, hook, symbol, name] = await Promise.all([
    pub.readContract({ address: token, abi: ABI.token, functionName: "poolId" }) as Promise<Hex>,
    pub.readContract({ address: token, abi: ABI.token, functionName: "hook" }) as Promise<Address>,
    pub.readContract({ address: token, abi: ABI.token, functionName: "symbol" }) as Promise<string>,
    pub.readContract({ address: token, abi: ABI.token, functionName: "name" }) as Promise<string>,
  ]);
  const key = (await pub.readContract({ address: hook, abi: ABI.hook, functionName: "poolKey", args: [poolId] })) as PoolKey;
  const quote = key.currency0.toLowerCase() === token.toLowerCase() ? key.currency1 : key.currency0;
  return { token, poolId, hook, key, symbol, name, quote, buyZeroForOne: key.currency0.toLowerCase() === quote.toLowerCase() };
}

/**
 * The swaps that buy `info`'s token with HYPE: one for a HYPE-paired token, two for a token paired with a HYPE-paired
 * Montra token (MONTRA: HYPE → MONTRA → the token, as Montra's own page routes it). Other pairings (KNTQ, stock
 * tokens) have no HYPE route through Montra's pools, so a seat can't buy them privately yet.
 */
export async function hypeRoute(pub: PublicClient, info: TokenInfo): Promise<TokenInfo[]> {
  if (info.quote.toLowerCase() === HYPE) return [info];
  const via = await tokenInfo(pub, info.quote).catch(() => null);
  if (via && via.quote.toLowerCase() === HYPE) return [via, info];
  const sym = await pub.readContract({ address: info.quote, abi: ERC20_META, functionName: "symbol" }).catch(() => "its pairing");
  throw new Error(`${info.symbol} is paired with ${sym}, which can't be bought with HYPE through Montra's pools yet.`);
}

/**
 * Swap `amountIn` through `hops` from the seat (buy: HYPE in, the last token out; sell: the reverse), each hop
 * quoted first and refused below `maxSlippageBps`. Token inputs are approved to Montra's router for exactly the amount.
 * Returns what came out.
 */
export async function seatSwap(core: GloamCore, seat: Seat, hops: TokenInfo[], buy: boolean, amountIn: bigint, maxSlippageBps = 1_000, onStatus: Status = () => {}): Promise<bigint> {
  const pub = core.config.publicClient as PublicClient;
  const { router } = await montraAddresses(pub);
  let amt = amountIn;
  for (const h of buy ? hops : [...hops].reverse()) {
    const input = buy ? h.quote : h.token;
    const output = buy ? h.token : h.quote;
    const zeroForOne = buy ? h.buyZeroForOne : !h.buyZeroForOne;
    const out = await quote(pub, h, buy, amt);
    const minOut = (out * BigInt(10_000 - maxSlippageBps)) / 10_000n;
    const bal = () => (output.toLowerCase() === HYPE ? pub.getBalance({ address: seat.account }) : (pub.readContract({ address: output, abi: ERC20_MOVE, functionName: "balanceOf", args: [seat.account] }) as Promise<bigint>));
    const before = await bal();
    if (input.toLowerCase() !== HYPE) await seatCall(core, seat, { target: input, data: encodeFunctionData({ abi: ERC20_MOVE, functionName: "approve", args: [router, amt] }) });
    onStatus(buy ? `Buying ${h.symbol}` : `Selling ${h.symbol}`);
    await seatCall(core, seat, {
      target: router,
      value: input.toLowerCase() === HYPE ? amt : 0n,
      data: encodeFunctionData({ abi: ABI.router, functionName: "swapExactIn", args: [{ key: h.key, zeroForOne, amountIn: amt, minAmountOut: minOut, recipient: seat.account, deadline: await deadline(pub) }] }),
    });
    amt = (await bal()) - before;
  }
  return amt;
}

/** Tokens out for `hypeIn` (a buy) or HYPE out for `tokenIn` (a sale), as Montra's router quotes them. */
export async function quote(pub: PublicClient, info: TokenInfo, buy: boolean, amountIn: bigint): Promise<bigint> {
  const { router } = await montraAddresses(pub);
  const zeroForOne = buy ? info.buyZeroForOne : !info.buyZeroForOne;
  const r = await pub.simulateContract({ address: router, abi: ABI.router, functionName: "quoteExactIn", args: [info.key, zeroForOne, amountIn] });
  return r.result as bigint;
}

// ── seats ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface SeatPlan {
  /** The seat's fallback: a receive address of the private account derived from the note (never the wallet). */
  fallbackTo: (nullifier: Hex) => Promise<Address>;
  /** Called once the seat exists: save it at once. */
  onSeat?: (seat: Seat) => void;
}

async function waitFunded(pub: PublicClient, seat: Seat, atLeast: bigint): Promise<void> {
  for (let i = 0; i < 180; i++) {
    if ((await pub.getBalance({ address: seat.account })) >= atLeast) return;
    await sleep(1000);
  }
  throw new Error("The seat wasn't funded in time.");
}

/**
 * Open a seat holding `net` HYPE, funded in standard pieces when `pieces` lists them (each piece's own note leaves
 * the vault to the same seat, so the seat's total doesn't match any one note). The first piece opens the seat.
 */
export async function openFundedSeat(core: GloamCore, net: bigint, plan: SeatPlan, days: number, label: Address, pieces?: bigint[], onStatus: Status = () => {}): Promise<Seat> {
  const pub = core.config.publicClient as PublicClient;
  const parts = pieces?.length ? pieces : [net];
  const exclude = new Set<bigint>();
  const seat = await openSeat(core, { amount: grossFor(parts[0]), fallbackTo: plan.fallbackTo, exitAfter: exitAfterFor(days), game: label, exclude }, onStatus);
  plan.onSeat?.(seat);
  await addPieces(core, seat.account, parts.slice(1), exclude, onStatus, 2);
  await waitFunded(pub, seat, parts.reduce((a, b) => a + b, 0n));
  return seat;
}

/** Unshield more pieces straight into an address the account already owns (a seat): each arrives as its net amount. */
async function addPieces(core: GloamCore, to: Address, parts: bigint[], exclude: Set<bigint>, onStatus: Status, first = 1): Promise<void> {
  const total = parts.length + first - 1;
  for (let i = 0; i < parts.length; i++) {
    onStatus(total > 1 ? `Adding piece ${first + i} of ${total}` : "Moving HYPE from your private balance");
    const note = await core.exactNote(HYPE, grossFor(parts[i]), onStatus, exclude);
    exclude.add(note.commitment);
    const s = await core.spendProof(note, to, onStatus);
    await core.config.submit({
      kind: "unshield",
      to: PRIVACY.gloamVault,
      data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [s.proof, s.root, s.nullifier, s.asset, to, s.amount] }),
    });
  }
}

/**
 * Buy more of a token into a seat you already have (a holding, or a mine buying more of its own token), paid from the
 * private balance. The new HYPE goes to the same address, so on chain it reads as that address buying again: it
 * links the buys to each other, never to the wallet. Recovery isn't affected (the seat is found by its first note).
 */
export async function buyMore(core: GloamCore, seat: Seat, token: Address, net: bigint, opts: { pieces?: bigint[]; maxSlippageBps?: number } = {}, onStatus: Status = () => {}): Promise<{ spent: bigint; bought: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  if (seatDaysLeftOf(seat) < 1) throw new Error("This seat is at its end date: buy from a fresh one instead.");
  const info = await tokenInfo(pub, token);
  const hops = await hypeRoute(pub, info);
  const parts = opts.pieces?.length ? opts.pieces : [net];
  const before = await pub.getBalance({ address: seat.account });
  const held = (await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [seat.account] })) as bigint;
  await addPieces(core, seat.account, parts, new Set(), onStatus);
  await waitFunded(pub, seat, before + net);
  onStatus(`Buying more ${info.symbol} from the same address`);
  await seatSwap(core, seat, hops, true, net, opts.maxSlippageBps, onStatus);
  const now = (await pub.readContract({ address: token, abi: ABI.token, functionName: "balanceOf", args: [seat.account] })) as bigint;
  return { spent: net, bought: now - held };
}
const seatDaysLeftOf = (seat: Seat) => (Number(seat.key.exitAfter) - Date.now() / 1000) / 86_400;

const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);

// ── launching ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface LaunchInput {
  name: string;
  symbol: string;
  metadataURI?: string;
  logo?: string;
  description?: string;
  socials?: { telegram?: string; twitter?: string; discord?: string; website?: string };
  /** The terms, from launchRows (a row's `choice`). */
  choice: LaunchChoice;
  /** HYPE the mine spends on the first buy (0 for none). For a MONTRA pairing it's swapped to MONTRA first. */
  devBuy: bigint;
  /** Total supply in whole coins (Montra's default, one billion, when left out). */
  supply?: bigint;
  /** Where the creator side of the fee goes, in basis points summing to 10,000: the mine (private), the holders, us. */
  split: { creator: number; holders: number; builder?: { to: Address; bps: number } };
  /** Fund the mine in these standard pieces (summing to devBuy + launch fee) to hide the amount. */
  pieces?: bigint[];
  /** How long the mine lives (default a year, at most two). */
  days?: SeatDays;
}

export interface Mine {
  seat: Seat;
  token: Address;
  poolId: Hex;
  hook: Address;
  /** The fee recipient: the mine itself, the token (holders only), or a splitter. */
  recipient: Address;
  splitter?: Address;
  symbol: string;
  name: string;
  launchTx: Hex;
}

/** feeRecipients/feeShares for a split: none for the mine alone, one for a single route, two to four for a splitter. */
export function feeRoute(mine: Address, s: LaunchInput["split"]): { recipients: Address[]; shares: number[] } {
  const parts: [Address, number][] = [];
  if (s.creator > 0) parts.push([mine, s.creator]);
  if (s.holders > 0) parts.push([HOLDERS, s.holders]);
  if (s.builder && s.builder.bps > 0) {
    if (s.builder.bps > 2_000) throw new Error("Montra allows our own slot at most 20% of the creator side.");
    parts.push([s.builder.to, s.builder.bps]);
  }
  if (parts.reduce((a, [, b]) => a + b, 0) !== 10_000) throw new Error("The fee split must add up to 100%.");
  if (parts.length === 1 && parts[0][0] === mine) return { recipients: [], shares: [] };
  return { recipients: parts.map(([a]) => a), shares: parts.map(([, b]) => b) };
}

/** The factory's LaunchParams for a launch whose fee route is `route`. */
export function launchParams(route: { recipients: Address[]; shares: number[] }, p: LaunchInput, salt: Hex, firstBuy: bigint = p.devBuy) {
  return {
    name: p.name,
    symbol: p.symbol,
    metadataURI: p.metadataURI ?? "",
    profile: {
      logo: p.logo ?? "",
      description: p.description ?? "",
      socials: { telegram: p.socials?.telegram ?? "", twitter: p.socials?.twitter ?? "", discord: p.socials?.discord ?? "", website: p.socials?.website ?? "", extra: "" },
    },
    configId: 0n,
    supply: p.supply ? p.supply * 10n ** 18n : 0n,
    salt,
    feeRecipients: route.recipients,
    feeShares: route.shares,
    firstBuyAmount: firstBuy,
    firstBuyMinOut: 0n,
    permit: { deadline: 0n, v: 0, r: `0x${"0".repeat(64)}` as Hex, s: `0x${"0".repeat(64)}` as Hex },
  };
}

/** The factory's launch calldata, with our builder code appended. */
export function launchCalldata(mine: Address, p: LaunchInput, salt: Hex, code: string = BUILDER_CODE, firstBuy: bigint = p.devBuy): Hex {
  const data = encodeFunctionData({ abi: ABI.factory, functionName: "launchWith", args: [launchParams(feeRoute(mine, p.split), p, salt, firstBuy), p.choice] });
  return (data + builderSuffix(code).slice(2)) as Hex;
}

/**
 * Launch a token from a fresh mine seat. The seat is funded with the dev buy plus Montra's launch fee (in pieces if
 * asked), then calls the factory: the mine becomes the token's creator and, for the creator slot, its fee recipient.
 */
export async function launchFromMine(core: GloamCore, p: LaunchInput, plan: SeatPlan, onStatus: Status = () => {}): Promise<Mine> {
  const pub = core.config.publicClient as PublicClient;
  const { factory } = await montraAddresses(pub);
  const fee = (await pub.readContract({ address: factory, abi: ABI.factory, functionName: "launchFee" })) as bigint;
  const value = p.devBuy + fee;
  // a launch with no first buy (and Montra's launch fee at zero) still needs a note to open the mine from: a little
  // HYPE that stays in the mine and comes back with its first claim
  const fund = value > 0n ? value : MINE_FLOAT;
  if (p.supply !== undefined && (p.supply < 1_000_000_000n || p.supply > 1_000_000_000_000_000n)) throw new Error("Supply is one billion to one quadrillion coins.");
  p = { ...p, choice: await freshChoice(pub, p.choice) };
  const row = { quote: p.choice.quote };
  const native = row.quote.toLowerCase() === HYPE;
  // a first buy in another pairing is paid in that token: the mine buys it with HYPE first (MONTRA has a HYPE pool)
  const via = !native && p.devBuy > 0n ? await tokenInfo(pub, row.quote).catch(() => null) : null;
  if (!native && p.devBuy > 0n && (!via || via.quote.toLowerCase() !== HYPE)) throw new Error("A first buy in this pairing needs its token, which can't be bought with HYPE through Montra's pools: launch without one.");
  if (p.pieces?.length && p.pieces.reduce((a, b) => a + b, 0n) !== fund) throw new Error("The pieces must add up to the dev buy plus the launch fee.");
  const seat = await openFundedSeat(core, fund, plan, p.days ?? MINE_DAYS, factory, p.pieces, onStatus);
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  let firstBuy = p.devBuy;
  if (via) {
    onStatus(`Buying ${via.symbol} for the first buy`);
    firstBuy = await seatSwap(core, seat, [via], true, p.devBuy, 1_000, onStatus);
    await seatCall(core, seat, { target: row.quote, data: encodeFunctionData({ abi: ERC20_MOVE, functionName: "approve", args: [factory, firstBuy] }) });
  }
  onStatus("Launching from your mine");
  const launchTx = await seatCall(core, seat, { target: factory, value: native ? value : fee, data: launchCalldata(seat.account, p, salt, BUILDER_CODE, firstBuy) });
  const rc = await pub.waitForTransactionReceipt({ hash: launchTx });
  let launched: Record<string, unknown> | undefined;
  let splitter: Address | undefined;
  for (const l of rc.logs) {
    try {
      const e = decodeEventLog({ abi: ABI.factory, data: l.data, topics: l.topics });
      const args = e.args as unknown as Record<string, unknown>;
      if (e.eventName === "TokenLaunched") launched = args;
      if (e.eventName === "FeeSplitterDeployed") splitter = args.splitter as Address;
    } catch {}
  }
  if (!launched) throw new Error("The launch didn't go through.");
  const token = launched.token as Address;
  const info = await tokenInfo(pub, token);
  return { seat, token, poolId: info.poolId, hook: info.hook, recipient: launched.feeRecipient as Address, splitter, symbol: p.symbol, name: p.name, launchTx };
}

// ── paying out: the claim pays its own gas ──────────────────────────────────────────────────────────────────────

/** Gas estimates for the parts of a payout we can't read from a receipt before sending them. */
export const PAYOUT_GAS = { pay: 70_000n, forward: 60_000n, deposit: 450_000n };
const WORTH_BPS = 15_000n;

/** The gas a payout costs at today's price, with the claim's own gas estimated at `claimGas`. */
export async function payoutCost(pub: PublicClient, claimGas: bigint): Promise<bigint> {
  const gp = await pub.getGasPrice();
  return gp * (claimGas + PAYOUT_GAS.pay + PAYOUT_GAS.forward + PAYOUT_GAS.deposit);
}

/** Is `amount` worth paying out now? It must cover its own gas 1.5 times. */
export async function worthPaying(pub: PublicClient, amount: bigint, claimGas: bigint): Promise<{ worth: boolean; cost: bigint }> {
  const cost = await payoutCost(pub, claimGas);
  return { worth: amount * 10_000n >= cost * WORTH_BPS, cost };
}

/**
 * After claiming into the seat: pay the relay the claim's real gas plus the estimated payment, forward and deposit,
 * forward the rest to a fresh receive address and sweep it into the private balance. Returns what reached it.
 */
async function settlePayout(core: GloamCore, seat: Seat, claimTxs: Hex[], viaReceive: () => Promise<ReceiveRoute>, onStatus: Status): Promise<{ paid: bigint; gas: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const [relayTx, receipts, gp] = await Promise.all([
    pub.getTransaction({ hash: claimTxs[0] }),
    Promise.all(claimTxs.map((hash) => pub.waitForTransactionReceipt({ hash }))),
    pub.getGasPrice(),
  ]);
  const gas = receipts.reduce((a, r) => a + r.gasUsed * r.effectiveGasPrice, 0n) + gp * (PAYOUT_GAS.pay + PAYOUT_GAS.forward + PAYOUT_GAS.deposit);
  const bal = await pub.getBalance({ address: seat.account });
  if (bal <= gas) throw new Error("What was claimed doesn't cover its own gas yet.");
  onStatus("Paying the claim's gas from what it claimed");
  await seatCall(core, seat, { target: relayTx.from, value: gas, data: "0x" });
  const route = await viaReceive();
  const rest = bal - gas;
  onStatus("Moving it to a fresh receive address of your private account");
  await seatCall(core, seat, { target: route.address, value: rest, data: "0x" });
  onStatus("Sweeping it into your private balance");
  await route.collect();
  return { paid: rest, gas };
}

/** What the mine's creator fees come to now (its share of a split included). */
export async function mineOwed(pub: PublicClient, mine: Pick<Mine, "seat" | "hook" | "poolId" | "recipient" | "splitter">): Promise<bigint> {
  const { lens } = await montraAddresses(pub);
  const pool = (await pub.readContract({ address: lens, abi: ABI.lens, functionName: "creatorClaimable", args: [mine.hook, mine.poolId] })) as bigint;
  if (mine.recipient.toLowerCase() === mine.seat.account.toLowerCase()) return pool;
  if (!mine.splitter) return 0n;
  const [owed, recipients, shares] = await Promise.all([
    pub.readContract({ address: mine.splitter, abi: ABI.splitter, functionName: "owed", args: [mine.seat.account] }) as Promise<bigint>,
    pub.readContract({ address: mine.splitter, abi: ABI.splitter, functionName: "recipients" }) as Promise<Address[]>,
    pub.readContract({ address: mine.splitter, abi: ABI.splitter, functionName: "shares" }) as Promise<readonly number[]>,
  ]);
  const i = recipients.findIndex((a) => a.toLowerCase() === mine.seat.account.toLowerCase());
  return owed + (i < 0 ? 0n : (pool * BigInt(shares[i])) / 10_000n);
}

const MINE_CLAIM_GAS = 220_000n;

/** Claim the mine's creator fees into the private balance, paying their own gas. Refuses amounts not worth it yet. */
export async function claimMineFees(core: GloamCore, mine: Mine, viaReceive: () => Promise<ReceiveRoute>, onStatus: Status = () => {}): Promise<{ paid: bigint; gas: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const owed = await mineOwed(pub, mine);
  const w = await worthPaying(pub, owed, MINE_CLAIM_GAS);
  if (!w.worth) throw new Error("Not worth claiming yet: the fees don't cover their own gas.");
  const txs: Hex[] = [];
  onStatus("Claiming your creator fees");
  if (mine.recipient.toLowerCase() === mine.seat.account.toLowerCase()) {
    txs.push(await seatCall(core, seat(mine), { target: mine.hook, data: encodeFunctionData({ abi: ABI.hook, functionName: "claim", args: [mine.poolId, mine.seat.account] }) }));
  } else if (mine.splitter) {
    txs.push(await seatCall(core, seat(mine), { target: mine.splitter, data: encodeFunctionData({ abi: ABI.splitter, functionName: "distribute" }) }));
    const due = (await pub.readContract({ address: mine.splitter, abi: ABI.splitter, functionName: "owed", args: [mine.seat.account] })) as bigint;
    txs.push(await seatCall(core, seat(mine), { target: mine.splitter, data: encodeFunctionData({ abi: ABI.splitter, functionName: "collect", args: [mine.seat.account, due] }) }));
  } else throw new Error("This mine's fees go to the holders: there is nothing for it to claim.");
  return settlePayout(core, mine.seat, txs, viaReceive, onStatus);
}
const seat = (m: Mine) => m.seat;

// ── holding privately ───────────────────────────────────────────────────────────────────────────────────────────

export interface Holding {
  seat: Seat;
  token: Address;
  symbol: string;
  name: string;
  /** HYPE that went into the buy. */
  spent: bigint;
}

/** Buy `net` HYPE of a Montra token from a fresh seat (in pieces if asked); the seat holds what it bought. */
export async function buyPrivately(core: GloamCore, token: Address, net: bigint, plan: SeatPlan, opts: { pieces?: bigint[]; maxSlippageBps?: number; days?: SeatDays } = {}, onStatus: Status = () => {}): Promise<Holding> {
  const pub = core.config.publicClient as PublicClient;
  const info = await tokenInfo(pub, token);
  const hops = await hypeRoute(pub, info); // checked before any money moves
  const { router } = await montraAddresses(pub);
  const s = await openFundedSeat(core, net, plan, opts.days ?? HOLDING_DAYS, router, opts.pieces, onStatus);
  onStatus(`Buying ${info.symbol} from the seat`);
  await seatSwap(core, s, hops, true, net, opts.maxSlippageBps, onStatus);
  return { seat: s, token, symbol: info.symbol, name: info.name, spent: net };
}

/** A holding's tokens and the rewards it has earned. */
export async function holdingView(pub: PublicClient, h: Pick<Holding, "seat" | "token">): Promise<{ balance: bigint; earned: bigint }> {
  const [balance, earned] = await Promise.all([
    pub.readContract({ address: h.token, abi: ABI.token, functionName: "balanceOf", args: [h.seat.account] }) as Promise<bigint>,
    pub.readContract({ address: h.token, abi: ABI.token, functionName: "earned", args: [h.seat.account] }) as Promise<bigint>,
  ]);
  return { balance, earned };
}

const REWARD_CLAIM_GAS = 120_000n;

/** Claim a holding's rewards into the private balance, paying their own gas. Refuses amounts not worth it yet. */
export async function claimHoldingRewards(core: GloamCore, h: Holding, viaReceive: () => Promise<ReceiveRoute>, onStatus: Status = () => {}): Promise<{ paid: bigint; gas: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const { earned } = await holdingView(pub, h);
  // rewards are paid in the token's pairing: a MONTRA-paired holding's are valued (and then sold) through MONTRA's pool
  const info = await tokenInfo(pub, h.token);
  const hops = await hypeRoute(pub, info);
  const inHype = hops.length === 2 && earned > 0n ? await quote(pub, hops[0], false, earned) : earned;
  const w = await worthPaying(pub, inHype, hops.length === 2 ? REWARD_CLAIM_GAS + 400_000n : REWARD_CLAIM_GAS);
  if (!w.worth) throw new Error("Not worth claiming yet: the rewards don't cover their own gas.");
  onStatus(`Claiming ${h.symbol} holder rewards`);
  const tx = await seatCall(core, h.seat, { target: h.token, data: encodeFunctionData({ abi: ABI.token, functionName: "claimRewards", args: [h.seat.account] }) });
  if (hops.length === 2) {
    const mid = (await pub.readContract({ address: info.quote, abi: ERC20_MOVE, functionName: "balanceOf", args: [h.seat.account] })) as bigint;
    if (mid > 0n) await seatSwap(core, h.seat, [hops[0]], false, mid, 1_000, onStatus);
  }
  return settlePayout(core, h.seat, [tx], viaReceive, onStatus);
}

/**
 * Sell everything a holding holds and bring the HYPE (rewards included) back into the private balance. The seat
 * claims its rewards, approves Montra's router, sells, and returns.
 */
export async function sellPrivately(core: GloamCore, h: Holding, viaReceive: () => Promise<ReceiveRoute>, opts: { maxSlippageBps?: number } = {}, onStatus: Status = () => {}): Promise<{ hypeOut: bigint; txs: Hex[] }> {
  const pub = core.config.publicClient as PublicClient;
  const info = await tokenInfo(pub, h.token);
  const hops = await hypeRoute(pub, info);
  const { balance, earned } = await holdingView(pub, h);
  if (earned > 0n) {
    onStatus("Claiming its rewards first");
    await seatCall(core, h.seat, { target: h.token, data: encodeFunctionData({ abi: ABI.token, functionName: "claimRewards", args: [h.seat.account] }) });
  }
  const before = await pub.getBalance({ address: h.seat.account });
  if (balance > 0n) await seatSwap(core, h.seat, [info], false, balance, opts.maxSlippageBps, onStatus);
  // a MONTRA-paired holding ends up with MONTRA (the sale, and rewards paid in MONTRA): sell all of it for HYPE
  if (hops.length === 2) {
    const mid = (await pub.readContract({ address: info.quote, abi: ERC20_MOVE, functionName: "balanceOf", args: [h.seat.account] })) as bigint;
    if (mid > 0n) await seatSwap(core, h.seat, [hops[0]], false, mid, opts.maxSlippageBps, onStatus);
  }
  const hypeOut = (await pub.getBalance({ address: h.seat.account })) - before;
  onStatus("Returning the HYPE to your private balance");
  const txs = await returnSeat(core, h.seat, onStatus, viaReceive);
  return { hypeOut, txs };
}

// ── recovery ────────────────────────────────────────────────────────────────────────────────────────────────────

/** The apps Montra seats are opened for (their keys' `auction`): mines name the factory, holdings the router. */
export async function montraSeatLabels(pub: PublicClient): Promise<Address[]> {
  const { factory, router } = await montraAddresses(pub);
  return [factory, router];
}

/**
 * Turn seats found on chain (recoverSeats) back into mines and holdings: a mine is the creator of a TokenLaunched
 * near its funding block; a holding received a Montra token from the router's swap near its funding block.
 */
export async function recoverMontra(pub: PublicClient, seats: FoundSeat[]): Promise<{ mines: Mine[]; holdings: Holding[] }> {
  const { factory, router } = await montraAddresses(pub);
  const mines: Mine[] = [];
  const holdings: Holding[] = [];
  const window = 20_000n;
  for (const s of seats) {
    const a = s.account.toLowerCase();
    if (s.label.toLowerCase() === factory.toLowerCase()) {
      const logs = await pub.getContractEvents({ address: factory, abi: ABI.factory, eventName: "TokenLaunched", args: { creator: s.account } as never, fromBlock: s.openedBlock, toBlock: s.openedBlock + window });
      for (const l of logs) {
        const e = l.args as unknown as Record<string, unknown>;
        const token = e.token as Address;
        const info = await tokenInfo(pub, token);
        const recipient = (await pub.readContract({ address: info.hook, abi: ABI.hook, functionName: "recipientOf", args: [info.poolId] })) as Address;
        const rc = await pub.getTransactionReceipt({ hash: l.transactionHash! });
        let splitter: Address | undefined;
        for (const x of rc.logs) {
          try {
            const d = decodeEventLog({ abi: ABI.factory, data: x.data, topics: x.topics });
            if (d.eventName === "FeeSplitterDeployed") splitter = (d.args as unknown as Record<string, unknown>).splitter as Address;
          } catch {}
        }
        mines.push({ seat: s, token, poolId: info.poolId, hook: info.hook, recipient, splitter, symbol: info.symbol, name: info.name, launchTx: l.transactionHash! });
      }
    } else if (s.label.toLowerCase() === router.toLowerCase()) {
      // the first Montra token the seat received after it was funded
      const logs = await pub.request({
        method: "eth_getLogs",
        params: [{ topics: [TRANSFER_TOPIC, null, `0x${"0".repeat(24)}${a.slice(2)}`], fromBlock: `0x${s.openedBlock.toString(16)}`, toBlock: `0x${(s.openedBlock + window).toString(16)}` }],
      } as never) as { address: Address }[];
      // the Montra tokens it received; a MONTRA-paired buy receives MONTRA first, then the token itself
      const got: TokenInfo[] = [];
      for (const l of logs) {
        if (got.some((g) => g.token.toLowerCase() === l.address.toLowerCase())) continue;
        try {
          got.push(await tokenInfo(pub, l.address));
        } catch {}
        if (got.length >= 3) break;
      }
      const held = got.find((g) => got.some((x) => x.token.toLowerCase() === g.quote.toLowerCase())) ?? got[0];
      if (held) holdings.push({ seat: s, token: getAddress(held.token), symbol: held.symbol, name: held.name, spent: s.arrived });
    }
  }
  return { mines, holdings };
}
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// ── a token's card: profile and market, read from the chain ─────────────────────────────────────────────────────

export interface TokenProfile {
  name: string;
  symbol: string;
  /** The image URI as launched (render only http(s):// and ipfs://; see imageSrc). */
  logo: string;
  description: string;
  socials: { telegram: string; twitter: string; discord: string; website: string };
  metadataURI: string;
}

export interface TokenMarket {
  /** HYPE per whole token, from the pool's current price. */
  priceHype: number;
  /** Price × supply, in HYPE. */
  marketCapHype: number;
  /** HYPE held by the token's locked launch position at the current price (what a seller can actually get out). */
  liquidityHype: number;
  supply: bigint;
  /** "new", "graduated"…: Montra's stage, and progress to the next one in basis points. */
  stage: number;
  graduationBps: number;
}

const Q96 = 2 ** 96;
const sqrtAt = (tick: number) => Math.sqrt(1.0001 ** tick) * Q96;

/** HYPE in a position of liquidity `L` between two ticks, at the pool's sqrt price (currency0 = HYPE), in HYPE. */
export function positionHype(L: bigint, sqrtPriceX96: bigint, tickLower: number, tickUpper: number): number {
  const l = Number(L);
  const sp = Number(sqrtPriceX96);
  const sa = sqrtAt(tickLower);
  const sb = sqrtAt(tickUpper);
  const s = Math.min(Math.max(sp, sa), sb);
  if (s >= sb) return 0;
  return (l * (sb - s) * Q96) / (s * sb) / 1e18;
}

/** A Montra token's on-chain profile and market: one multicall to its token and Montra's lens. */
export async function tokenCard(pub: PublicClient, token: Address): Promise<{ profile: TokenProfile; market: TokenMarket }> {
  const { lens } = await montraAddresses(pub);
  const [view, info, name, symbol, supply, meta] = (await pub.multicall({
    contracts: [
      { address: lens, abi: ABI.lens, functionName: "tokenView", args: [token] },
      { address: token, abi: ABI.token, functionName: "getTokenInfo" },
      { address: token, abi: ABI.token, functionName: "name" },
      { address: token, abi: ABI.token, functionName: "symbol" },
      { address: token, abi: ABI.token, functionName: "totalSupply" },
      { address: token, abi: ABI.token, functionName: "metaURI" },
    ],
    allowFailure: false,
  })) as unknown as [Record<string, any>, [Address, string, string, Record<string, string>], string, string, bigint, string];
  const sqrt = view.sqrtPriceX96 as bigint;
  if (view.key.currency0 !== HYPE) throw new Error("Only HYPE-paired Montra tokens are supported.");
  // currency0 is HYPE: the pool's price is tokens per HYPE, so HYPE per token is its inverse
  const priceHype = sqrt > 0n ? (Q96 / Number(sqrt)) ** 2 : 0;
  const cfg = view.config;
  const liquidityHype = positionHype(cfg.seedLiquidity as bigint, sqrt, Number(cfg.seedTickLower), Number(cfg.seedTickUpper));
  const s = info[3] ?? {};
  return {
    profile: {
      name,
      symbol,
      logo: info[1] ?? "",
      description: info[2] ?? "",
      socials: { telegram: s.telegram ?? "", twitter: s.twitter ?? "", discord: s.discord ?? "", website: s.website ?? "" },
      metadataURI: meta ?? "",
    },
    market: {
      priceHype,
      marketCapHype: priceHype * (Number(supply) / 1e18),
      liquidityHype,
      supply,
      stage: Number(cfg.stage),
      graduationBps: Number(view.graduationProgressBps),
    },
  };
}

/**
 * A browser-loadable URL for a token's image, or "" when it can't be shown. Only http(s):// and ipfs:// render
 * (Montra's rule: profiles are whatever the launcher sent). ipfs:// goes through a gateway that serves it.
 */
export function imageSrc(uri: string): string {
  const u = (uri ?? "").trim();
  if (/^ipfs:\/\//i.test(u)) return `https://ipfs.filebase.io/ipfs/${u.replace(/^ipfs:\/\/(ipfs\/)?/i, "")}`;
  if (/^https?:\/\/[^\s"'<>]+$/i.test(u)) return u;
  return "";
}

/** The image types Montra stores, and its size limit. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** When a mine's token launched (seconds), from its launch transaction's block. */
export async function launchTime(pub: PublicClient, launchTx: Hex): Promise<number> {
  const rc = await pub.getTransactionReceipt({ hash: launchTx });
  return Number((await pub.getBlock({ blockNumber: rc.blockNumber })).timestamp);
}

// ── Montra's public API: its token list and charts (montramarkets.xyz's own data; it allows any site) ─────────────

export const MONTRA_API = "https://api.montramarkets.xyz";

export interface ListedToken {
  address: Address;
  name: string;
  symbol: string;
  imageUrl?: string;
  /** What it pairs with. Only HYPE-paired tokens can be held privately. */
  quote: { address: Address; symbol: string };
  priceUsd: number;
  marketCapUsd: number;
  volume24hUsd: number;
  change24hPct: number | null;
  holders: number;
  launchedAt: number;
}

/** Montra's tokens, as its Explore page lists them: sorted by "trending", "new", "mcap" or "volume", or searched. */
export async function montraTokens(p: { sort?: "trending" | "new" | "mcap" | "volume"; search?: string; limit?: number } = {}, api = MONTRA_API): Promise<ListedToken[]> {
  const q = new URLSearchParams({ limit: String(p.limit ?? 30), ...(p.search ? { search: p.search } : { sort: p.sort ?? "trending" }) });
  const r = await fetch(`${api}/api/tokens?${q}`);
  if (!r.ok) throw new Error(`Montra's token list answered ${r.status}.`);
  const j = (await r.json()) as { tokens: Record<string, unknown>[] };
  return j.tokens.map((t) => ({
    address: t.address as Address,
    name: String(t.name),
    symbol: String(t.symbol),
    imageUrl: (t.imageUrl as string | undefined) || undefined,
    quote: { address: (t.quote as { address: Address }).address, symbol: (t.quote as { symbol: string }).symbol },
    priceUsd: Number(t.priceUsd ?? 0),
    marketCapUsd: Number(t.marketCapUsd ?? 0),
    volume24hUsd: Number(t.volume24hUsd ?? 0),
    change24hPct: t.change24hPct === null || t.change24hPct === undefined ? null : Number(t.change24hPct),
    holders: Number(t.holders ?? 0),
    launchedAt: Number(t.launchedAt ?? 0),
  }));
}

/** A Montra token's candles (prices in its pairing, e.g. HYPE), oldest first; interval 1m, 5m, 15m, 1h, 4h or 1d. */
export async function montraCandles(token: Address, interval: string, api = MONTRA_API): Promise<{ t: number; o: number; h: number; l: number; c: number }[]> {
  const r = await fetch(`${api}/api/tokens/${token}/candles?interval=${interval}`);
  if (!r.ok) throw new Error(`Montra's chart answered ${r.status}.`);
  const j = (await r.json()) as { candles: { t: number; open: string; high: string; low: string; close: string }[] };
  return j.candles.map((k) => ({ t: Math.floor(k.t / 1000), o: Number(k.open), h: Number(k.high), l: Number(k.low), c: Number(k.close) }));
}

// ── private launches through Cloak's launcher: a permanent fee box per launch ───────────────────────────────────
//
// The launcher (CloakMontraLauncher) is the creator of every token launched through it, so a launch names no one.
// The creator side of the fees goes to that launch's CloakFeeBox: permanent, ownerless, and able to send fees only to
// one receive address of the creator's private account (index FEE_ROUTE_BASE + k for the creator's k-th launch).
// The box's controller is a key derived from the private account's seed (so from the connected wallet), which can only
// sign two things: a claim that refunds the relay's gas, and a repoint of the destination. Lose the device: connect the
// same wallet, and recoverLaunches finds every box again from the controllers' Launched events.
//
// The launch itself is paid from a seat funded from the private balance; that seat keeps the first buy's tokens and
// is a holding like any other (labelled with the router, so recovery finds it as one).


export const LAUNCHER_ABI = launcherBuild.CloakMontraLauncher.abi as Abi;
export const LAUNCHER_BYTECODE = launcherBuild.CloakMontraLauncher.bytecode as Hex;
export const FEE_BOX_ABI = launcherBuild.CloakFeeBox.abi as Abi;
/** Cloak's launcher on Elysium mainnet: not deployed yet (deployLauncher, once). */
export const MONTRA_LAUNCHER: Address | undefined = undefined;
/** Receive-address indexes kept for fee boxes: base + k for the k-th launch (seat fallbacks use 10M to 1.01B). */
export const FEE_ROUTE_BASE = 2_000_000_000;
/** Gas a box claim costs at most (hook or splitter, plus the forward), for the relay's refund. */
export const BOX_CLAIM_GAS = 260_000n;
/** Launches with no Launched event for this many indexes in a row end the scan. */
const RECOVER_GAP = 5;

export interface PrivateLaunch {
  /** The creator's k-th launch: its controller key and its receive address both come from k. */
  k: number;
  token: Address;
  poolId: Hex;
  hook: Address;
  box: Address;
  /** The fee splitter, when the creator shares the fees with holders or us. */
  splitter?: Address;
  /** Where the box sends fees (receive address FEE_ROUTE_BASE + k, unless repointed). */
  destination: Address;
  symbol: string;
  name: string;
  launchTx: Hex;
  /** The seat that paid for the launch and holds the first buy's tokens. */
  holding?: Holding;
}

/** What the fee-box flows need from the private account (the SDK's GloamPrivate). */
export interface FeeAccount {
  receiveAddress(n: number): Promise<Address>;
  collectReceived(n: number, onStatus?: Status): Promise<unknown[]>;
}

/** The controller key of the creator's k-th fee box, derived from the private account's seed. */
export function feeController(core: GloamCore, k: number): PrivateKeyAccount {
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const h = BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }], ["cloak-montra-feebox-v1", core.keys.noteSeed, BigInt(k)])));
  return privateKeyToAccount(toHex((h % (N - 1n)) + 1n, { size: 32 }));
}

/** The receive-address index of the creator's k-th fee box. */
export const feeRouteIndex = (k: number) => FEE_ROUTE_BASE + k;

/** Deploy the launcher (once per chain): it reads Montra's factory from the registry, and checks it again on every launch. */
export async function deployLauncher(wallet: { deployContract: (a: never) => Promise<Hex> }, pub: PublicClient, registry: Address = MONTRA_REGISTRY): Promise<Address> {
  const hash = await wallet.deployContract({ abi: LAUNCHER_ABI, bytecode: LAUNCHER_BYTECODE, args: [registry] } as never);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (!rc.contractAddress) throw new Error("The launcher didn't deploy.");
  return rc.contractAddress;
}

/** The fee route with the box in the creator's slot: the box alone, or one slot of a split. */
export function boxRoute(box: Address, s: LaunchInput["split"]): { recipients: Address[]; shares: number[] } {
  if (s.creator <= 0) throw new Error("A private launch through the launcher needs a creator share: that's what the fee box is for.");
  const r = feeRoute(box, s);
  return r.recipients.length ? r : { recipients: [box], shares: [10_000] };
}

/** The next unused k for this private account (after the launches recoverLaunches finds). */
export async function nextLaunchIndex(pub: PublicClient, launcher: Address, core: GloamCore, fromBlock = 0n): Promise<number> {
  const found = await recoverLaunches(pub, launcher, core, fromBlock);
  return found.length ? Math.max(...found.map((l) => l.k)) + 1 : 0;
}

/**
 * Launch a token privately through Cloak's launcher. A seat funded from the private balance (in pieces if asked) pays
 * Montra's launch fee and the first buy and keeps the bought tokens; the launcher is the creator, and the creator's
 * share of the fees goes to a new permanent fee box that forwards only to receive address FEE_ROUTE_BASE + k.
 */
export async function launchPrivate(core: GloamCore, acct: FeeAccount, launcher: Address, p: LaunchInput, plan: SeatPlan, k: number, onStatus: Status = () => {}): Promise<PrivateLaunch> {
  const pub = core.config.publicClient as PublicClient;
  const { factory, router } = await montraAddresses(pub);
  const fee = (await pub.readContract({ address: factory, abi: ABI.factory, functionName: "launchFee" })) as bigint;
  const value = p.devBuy + fee;
  const fund = value > 0n ? value : MINE_FLOAT;
  if (p.supply !== undefined && (p.supply < 1_000_000_000n || p.supply > 1_000_000_000_000_000n)) throw new Error("Supply is one billion to one quadrillion coins.");
  p = { ...p, choice: await freshChoice(pub, p.choice) };
  const row = { quote: p.choice.quote };
  const native = row.quote.toLowerCase() === HYPE;
  const via = !native && p.devBuy > 0n ? await tokenInfo(pub, row.quote).catch(() => null) : null;
  if (!native && p.devBuy > 0n && (!via || via.quote.toLowerCase() !== HYPE)) throw new Error("A first buy in this pairing needs its token, which can't be bought with HYPE through Montra's pools: launch without one.");
  if (p.pieces?.length && p.pieces.reduce((a, b) => a + b, 0n) !== fund) throw new Error("The pieces must add up to the dev buy plus the launch fee.");

  const controller = feeController(core, k).address;
  const destination = await acct.receiveAddress(feeRouteIndex(k));
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const box = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "predictBox", args: [controller, salt] })) as Address;
  const route = boxRoute(box, p.split); // checked before any money moves

  const seat = await openFundedSeat(core, fund, plan, p.days ?? HOLDING_DAYS, router, p.pieces, onStatus);
  let firstBuy = p.devBuy;
  if (via) {
    onStatus(`Buying ${via.symbol} for the first buy`);
    firstBuy = await seatSwap(core, seat, [via], true, p.devBuy, 1_000, onStatus);
    await seatCall(core, seat, { target: row.quote, data: encodeFunctionData({ abi: ERC20_MOVE, functionName: "approve", args: [launcher, firstBuy] }) });
  }
  onStatus("Launching through Cloak's launcher");
  const data = encodeFunctionData({
    abi: LAUNCHER_ABI,
    functionName: "launch",
    args: [launchParams(route, p, salt, firstBuy), p.choice, controller, destination, builderSuffix()],
  });
  const launchTx = await seatCall(core, seat, { target: launcher, value: native ? value : fee, data });
  const rc = await pub.waitForTransactionReceipt({ hash: launchTx });
  let ev: Record<string, unknown> | undefined;
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== launcher.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: LAUNCHER_ABI, data: l.data, topics: l.topics });
      if (e.eventName === "Launched") ev = e.args as unknown as Record<string, unknown>;
    } catch {}
  }
  if (!ev) throw new Error("The launch didn't go through.");
  const token = ev.token as Address;
  const info = await tokenInfo(pub, token);
  const splitter = ev.splitter as Address;
  return {
    k, token, poolId: info.poolId, hook: info.hook, box: ev.box as Address, splitter: splitter === zeroAddress ? undefined : splitter, destination,
    symbol: info.symbol, name: info.name, launchTx,
    holding: { seat, token, symbol: info.symbol, name: info.name, spent: p.devBuy },
  };
}

/** A fee box's money: still in Montra, sitting in the box, and waiting at its destination for the creator to collect. */
export async function feeBoxView(pub: PublicClient, l: Pick<PrivateLaunch, "box" | "hook" | "poolId" | "splitter" | "destination">): Promise<{ owed: bigint; inBox: bigint; waiting: bigint }> {
  const { lens } = await montraAddresses(pub);
  const pool = (await pub.readContract({ address: lens, abi: ABI.lens, functionName: "creatorClaimable", args: [l.hook, l.poolId] })) as bigint;
  let owed = pool;
  if (l.splitter) {
    const [o, recipients, shares] = await Promise.all([
      pub.readContract({ address: l.splitter, abi: ABI.splitter, functionName: "owed", args: [l.box] }) as Promise<bigint>,
      pub.readContract({ address: l.splitter, abi: ABI.splitter, functionName: "recipients" }) as Promise<Address[]>,
      pub.readContract({ address: l.splitter, abi: ABI.splitter, functionName: "shares" }) as Promise<readonly number[]>,
    ]);
    const i = recipients.findIndex((a) => a.toLowerCase() === l.box.toLowerCase());
    owed = o + (i < 0 ? 0n : (pool * BigInt(shares[i])) / 10_000n);
  }
  const [inBox, waiting] = await Promise.all([pub.getBalance({ address: l.box }), pub.getBalance({ address: l.destination })]);
  return { owed, inBox, waiting };
}

const SIG_LIFE = 3_600n;

/**
 * Claim a fee box into the private balance: the controller signs a claim refunding the relay's gas (the claim's, and
 * the deposit's that follows) out of the fees, the relay sends it, and the receive address is swept into the private
 * balance. Refuses amounts that don't cover their gas 1.5 times; what's already waiting at the address is collected
 * either way.
 */
export async function claimFeeBox(core: GloamCore, acct: FeeAccount, l: PrivateLaunch, onStatus: Status = () => {}): Promise<{ claimed: bigint; refund: bigint; collected: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const v = await feeBoxView(pub, l);
  const gp = await pub.getGasPrice();
  const refund = gp * (BOX_CLAIM_GAS + PAYOUT_GAS.deposit);
  let claimed = 0n;
  if ((v.owed + v.inBox) * 10_000n >= refund * WORTH_BPS) {
    onStatus("Claiming your creator fees from the fee box");
    const box = l.box;
    const nonce = (await pub.readContract({ address: box, abi: FEE_BOX_ABI, functionName: "nonce" })) as bigint;
    const deadline = (await pub.getBlock()).timestamp + SIG_LIFE;
    const signature = await feeController(core, l.k).signTypedData({
      domain: { name: "CloakFeeBox", version: "1", chainId: await pub.getChainId(), verifyingContract: box },
      types: { Claim: [{ name: "refund", type: "uint256" }, { name: "refundTo", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
      primaryType: "Claim",
      message: { refund, refundTo: zeroAddress, nonce, deadline },
    });
    const before = await pub.getBalance({ address: l.destination });
    const hash = await core.config.submit({ kind: "feebox", to: box, data: encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "claimWithRefund", args: [refund, zeroAddress, deadline, signature] }) } as never);
    await pub.waitForTransactionReceipt({ hash: hash as Hex });
    claimed = (await pub.getBalance({ address: l.destination })) - before;
  } else if (v.waiting === 0n) throw new Error("Not worth claiming yet: the fees don't cover their own gas.");
  onStatus("Moving your fees into your private balance");
  const waiting = await pub.getBalance({ address: l.destination });
  await acct.collectReceived(feeRouteIndex(l.k), onStatus);
  const collected = waiting - (await pub.getBalance({ address: l.destination }));
  return { claimed, refund: claimed > 0n ? refund : 0n, collected };
}

/** Point a fee box at a new destination (say, another receive address), signed by its controller and sent by the relay. */
export async function repointFeeBox(core: GloamCore, l: PrivateLaunch, destination: Address): Promise<Hex> {
  const pub = core.config.publicClient as PublicClient;
  const nonce = (await pub.readContract({ address: l.box, abi: FEE_BOX_ABI, functionName: "nonce" })) as bigint;
  const deadline = (await pub.getBlock()).timestamp + SIG_LIFE;
  const signature = await feeController(core, l.k).signTypedData({
    domain: { name: "CloakFeeBox", version: "1", chainId: await pub.getChainId(), verifyingContract: l.box },
    types: { Repoint: [{ name: "destination", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Repoint",
    message: { destination, nonce, deadline },
  });
  return (await core.config.submit({ kind: "feebox", to: l.box, data: encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "repoint", args: [destination, deadline, signature] }) } as never)) as Hex;
}

/**
 * Every launch this private account made through the launcher, found from the chain alone: the controllers of k = 0,
 * 1, 2, … are derived from the seed and looked up in the launcher's Launched events until RECOVER_GAP misses in a row.
 * The first-buy holdings come back through recoverSeats/recoverMontra like any holding.
 */
export async function recoverLaunches(pub: PublicClient, launcher: Address, core: GloamCore, fromBlock = 0n): Promise<PrivateLaunch[]> {
  const out: PrivateLaunch[] = [];
  for (let k = 0, miss = 0; miss < RECOVER_GAP; k++) {
    const controller = feeController(core, k).address;
    const logs = await pub.getContractEvents({ address: launcher, abi: LAUNCHER_ABI, eventName: "Launched", args: { controller } as never, fromBlock });
    if (!logs.length) {
      miss++;
      continue;
    }
    miss = 0;
    for (const l of logs) {
      const e = l.args as unknown as Record<string, unknown>;
      const token = e.token as Address;
      const info = await tokenInfo(pub, token);
      const box = e.box as Address;
      const destination = (await pub.readContract({ address: box, abi: FEE_BOX_ABI, functionName: "destination" })) as Address;
      const splitter = e.splitter as Address;
      out.push({ k, token, poolId: info.poolId, hook: info.hook, box, splitter: splitter === zeroAddress ? undefined : splitter, destination, symbol: info.symbol, name: info.name, launchTx: l.transactionHash! });
    }
  }
  return out;
}
