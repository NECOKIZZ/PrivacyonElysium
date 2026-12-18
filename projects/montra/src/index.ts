/**
 * Private launches on Montra (montramarkets.xyz), Elysium's Uniswap v4 launchpad, through Cloak's launcher.
 *
 * One private HYPE note in Gloam's vault (post-quantum) pays for the whole launch, in one transaction sent by Cloak's
 * relay: the note is taken out to a one-time escrow address that only this launch can open, and the launcher
 * (CloakMontraLauncher) opens it, launches the token on Montra, makes its fee box, and sends the first buy's tokens to
 * a dev address of the creator's own. Nothing names the creator's wallet.
 *
 *  - The launcher is the token's creator. The creator's share of the fees goes to the launch's **fee box**
 *    (CloakFeeBox): permanent, ownerless, and able to pay only to one receive address of the creator's private account,
 *    which shields what arrives. The box's controller key comes from the connected wallet's private account, so a new
 *    device finds every box again (recoverLaunches).
 *  - If the unshield ever lands without its launch (someone sent the proof alone), anyone can call the launch again
 *    and the money goes back into the vault as a refund note made in advance; if even that can't land, the one-time
 *    exit key signs it out (launchExit).
 *
 * Private buying, selling and holding (Montra seats) are retired for now; they come back with trading.
 *
 * Contracts and ABIs are Montra's own (montramarkets.xyz/docs/abis.json, build in abis.json): every address is read
 * from Montra's registry, as Montra's docs ask. Checked on a fork of Elysium mainnet (test/montra-launcher.fork.ts).
 */
import { createWalletClient, custom, decodeEventLog, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, stringToHex, toHex, zeroAddress, type Abi, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import type { GloamCore } from "@cloakely/sdk";
import { HYPE, PRIVACY, collectAsset, exitFeeBps, grossFor, vaultTakes, type Status } from "@privacy-for-elysium/eloscape";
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
 * ERC-8021 attribution for Montra Builders: the code's ASCII, its length in one byte, schema 0, then the 16-byte
 * marker, appended after the factory call's calldata (montramarkets.xyz/docs/builders). Cloak's launcher appends it
 * to its own factory call, where Montra's indexer finds it.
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
  // only pairings Gloam's vault holds (HYPE, KNTQ, USDC today): a launch's creator fees come in its pairing, and
  // they must be able to come back into the private balance
  const active = assets.filter((_, i) => lines[i].status === LINE_ACTIVE);
  const takes = await Promise.all(active.map((a) => vaultTakes(pub, a)));
  const open = active.filter((_, i) => takes[i]);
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
 * tokens) have no HYPE route through Montra's pools, so they can't be bought privately yet.
 */
export async function hypeRoute(pub: PublicClient, info: TokenInfo): Promise<TokenInfo[]> {
  if (info.quote.toLowerCase() === HYPE) return [info];
  const via = await tokenInfo(pub, info.quote).catch(() => null);
  if (via && via.quote.toLowerCase() === HYPE) return [via, info];
  const sym = await pub.readContract({ address: info.quote, abi: ERC20_META, functionName: "symbol" }).catch(() => "its pairing");
  throw new Error(`${info.symbol} is paired with ${sym}, which can't be bought with HYPE through Montra's pools yet.`);
}
/** Tokens out for `hypeIn` (a buy) or HYPE out for `tokenIn` (a sale), as Montra's router quotes them. */
export async function quote(pub: PublicClient, info: TokenInfo, buy: boolean, amountIn: bigint): Promise<bigint> {
  const { router } = await montraAddresses(pub);
  const zeroForOne = buy ? info.buyZeroForOne : !info.buyZeroForOne;
  const r = await pub.simulateContract({ address: router, abi: ABI.router, functionName: "quoteExactIn", args: [info.key, zeroForOne, amountIn] });
  return r.result as bigint;
}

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
  /** HYPE spent on the first buy (0 for none). Only a HYPE pairing can have one: the note pays in HYPE. */
  devBuy: bigint;
  /** Total supply in whole coins (Montra's default, one billion, when left out). */
  supply?: bigint;
  /** Where the creator side of the fee goes, in basis points summing to 10,000: the creator (the fee box), the holders, us. */
  split: { creator: number; holders: number; builder?: { to: Address; bps: number } };
}

/** feeRecipients/feeShares for a split: none for the creator alone, one for a single route, two to four for a splitter. */
export function feeRoute(creator: Address, s: LaunchInput["split"]): { recipients: Address[]; shares: number[] } {
  const parts: [Address, number][] = [];
  if (s.creator > 0) parts.push([creator, s.creator]);
  if (s.holders > 0) parts.push([HOLDERS, s.holders]);
  if (s.builder && s.builder.bps > 0) {
    if (s.builder.bps > 2_000) throw new Error("Montra allows our own slot at most 20% of the creator side.");
    parts.push([s.builder.to, s.builder.bps]);
  }
  if (parts.reduce((a, [, b]) => a + b, 0) !== 10_000) throw new Error("The fee split must add up to 100%.");
  if (parts.length === 1 && parts[0][0] === creator) return { recipients: [], shares: [] };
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

/** The factory's launch calldata for a public launch by `creator`, with our builder code appended. */
export function launchCalldata(creator: Address, p: LaunchInput, salt: Hex, code: string = BUILDER_CODE, firstBuy: bigint = p.devBuy): Hex {
  const data = encodeFunctionData({ abi: ABI.factory, functionName: "launchWith", args: [launchParams(feeRoute(creator, p.split), p, salt, firstBuy), p.choice] });
  return (data + builderSuffix(code).slice(2)) as Hex;
}

/** A fee claim runs only when what it claims covers its gas this many basis points over (1.5 times). */
const WORTH_BPS = 15_000n;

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

// ── private launches through Cloak's launcher: a launch address, a permanent fee box ─────────────────────────────
//
// The launcher (CloakMontraLauncher) is the creator of every token launched through it, so a launch names no one.
// The creator side of the fees goes to that launch's CloakFeeBox: permanent, ownerless, and able to send fees only to
// one receive address of the creator's private account (index FEE_ROUTE_BASE + k for the creator's k-th launch).
// The box's controller is a key derived from the private account's seed (so from the connected wallet), which can only
// sign two things: a claim that refunds its sender's gas, and a repoint of the destination. Lose the device: connect
// the same wallet, and recoverLaunches finds every box again from the controllers' Launched events.
//
// Each launch has its own **launch address**, also a key from the seed (devAccount). Cloak's relay cashes one note out
// of the vault to it, as it does any cash out; the launch address calls launchDirect itself and pays its own gas, and
// keeps the first buy's tokens and a little HYPE for gas. It sends the box's claims too (the box refunds the gas), so
// nothing here needs a relay that knows the launcher: Privacy on Elysium only uses what Cloak's relay already serves
// (the cash out, the memo, and the receive address's shield). The launcher's one-call escrow launch (launch, exit)
// stays for a relay that serves it, our own keeper one day: prepareEscrowLaunch and sendEscrowLaunch.

export const LAUNCHER_ABI = launcherBuild.CloakMontraLauncher.abi as Abi;
export const LAUNCHER_BYTECODE = launcherBuild.CloakMontraLauncher.bytecode as Hex;
export const FEE_BOX_ABI = launcherBuild.CloakFeeBox.abi as Abi;
/** Cloak's launcher on Elysium mainnet: not deployed yet (deployLauncher, once). */
export const MONTRA_LAUNCHER: Address | undefined = undefined;
/** Receive-address indexes kept for fee boxes: base + k for the k-th launch. */
export const FEE_ROUTE_BASE = 2_000_000_000;
/** Gas a box claim costs at most (hook or splitter, plus the forward), for the relay's refund. */
export const BOX_CLAIM_GAS = 260_000n;
/** Launches with no Launched event for this many indexes in a row end the scan. */
const RECOVER_GAP = 5;
/** The vault's highest possible exit fee (MAX_WITHDRAW_FEE_BPS): the refund note always fits what reaches the escrow. */
const MAX_EXIT_FEE_BPS = 100n;
/** How long a launch's proofs stay good: post-quantum proving and the staged send take minutes. */
const LAUNCH_LIFE = 3_600n;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** What a launch's escrow address is derived from (CloakMontraLauncher.EscrowKey). */
export interface LaunchEscrowKey {
  nullifier: Hex;
  amount: bigint;
  actionHash: Hex;
  refundCommitment: Hex;
  refundAmount: bigint;
  exitKey: Address;
  deadline: bigint;
}

export interface PrivateLaunch {
  /** The creator's k-th launch: its controller key, dev address and receive address all come from k. */
  k: number;
  token: Address;
  poolId: Hex;
  hook: Address;
  /** What it pairs with, and so what its creator fees come in (HYPE is address zero). */
  quote: Address;
  box: Address;
  /** The fee splitter, when the creator shares the fees with holders or us. */
  splitter?: Address;
  /** Where the box sends fees (receive address FEE_ROUTE_BASE + k, unless repointed). */
  destination: Address;
  /** This launch's own address (devAccount(core, k)): it sent the launch, holds the first buy's tokens and a little HYPE for gas. */
  dev: Address;
  symbol: string;
  name: string;
  launchTx: Hex;
}

/** What the launch and fee-box flows need from the private account (the SDK's GloamPrivate). */
export interface FeeAccount {
  receiveAddress(n: number): Promise<Address>;
  collectReceived(n: number, onStatus?: Status): Promise<unknown[]>;
  shieldHype(wallet: WalletClient, amount: bigint, onStatus?: Status): Promise<Hex>;
}

function seedKey(core: GloamCore, tag: string, k: number): PrivateKeyAccount {
  const h = BigInt(keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "uint256" }], [tag, core.keys.noteSeed, BigInt(k)])));
  return privateKeyToAccount(toHex((h % (SECP_N - 1n)) + 1n, { size: 32 }));
}

/** The controller key of the creator's k-th fee box, derived from the private account's seed. */
export const feeController = (core: GloamCore, k: number): PrivateKeyAccount => seedKey(core, "cloak-montra-feebox-v1", k);

/** The launch address of the creator's k-th launch (it sends the launch and the claims, and keeps the first buy), from the seed. */
export const devAccount = (core: GloamCore, k: number): PrivateKeyAccount => seedKey(core, "cloak-montra-dev-v1", k);

/** The receive-address index of the creator's k-th fee box. */
export const feeRouteIndex = (k: number) => FEE_ROUTE_BASE + k;

/** Deploy the launcher (once per chain), on Gloam's vault and Montra's registry; it checks the factory on every launch. */
export async function deployLauncher(
  wallet: { deployContract: (a: never) => Promise<Hex> },
  pub: PublicClient,
  vault: Address = PRIVACY.gloamVault,
  registry: Address = MONTRA_REGISTRY,
): Promise<Address> {
  const hash = await wallet.deployContract({ abi: LAUNCHER_ABI, bytecode: LAUNCHER_BYTECODE, args: [vault, registry] } as never);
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

/** Gas a launchDirect takes at most (the fee box, Montra's launch and first buy; measured on a mainnet fork, with room). */
export const LAUNCH_GAS = 3_000_000n;
/** Box claims the launch address keeps gas for, on top of the launch (each claim refunds its own gas after). */
export const CLAIMS_KEPT = 4n;
/** Gas price headroom on what a launch address is funded with: twice today's price. */
const GAS_HEADROOM = 2n;

/** A launch's cost: Montra's fee, the gas its launch address keeps, what's cashed out to it, and the note that pays it. */
export async function launchCost(pub: PublicClient, devBuy: bigint): Promise<{ launchFee: bigint; gas: bigint; cashOut: bigint; note: bigint }> {
  const { factory } = await montraAddresses(pub);
  const [launchFee, feeBps, gp] = await Promise.all([
    pub.readContract({ address: factory, abi: ABI.factory, functionName: "launchFee" }) as Promise<bigint>,
    exitFeeBps(pub),
    pub.getGasPrice(),
  ]);
  const gas = gp * GAS_HEADROOM * (LAUNCH_GAS + BOX_CLAIM_GAS * CLAIMS_KEPT);
  const cashOut = launchFee + devBuy + gas;
  return { launchFee, gas, cashOut, note: grossFor(cashOut, feeBps) };
}

/** A wallet for a seed-derived key (a launch address), signing here and sending through `pub`'s RPC. */
export function seedWallet(pub: PublicClient, account: PrivateKeyAccount): WalletClient {
  return createWalletClient({ account, chain: pub.chain, transport: custom({ request: pub.request as never }) });
}

/**
 * Make sure `to` holds at least `want` HYPE: cash out what's missing from the private balance (through the account's
 * relay, a plain cash out), and wait until it's there. Returns what was cashed out (0 when it already had enough).
 */
export async function fundFromPrivate(core: GloamCore, to: Address, want: bigint, onStatus: Status = () => {}): Promise<bigint> {
  const pub = core.config.publicClient as PublicClient;
  const have = await pub.getBalance({ address: to });
  if (have >= want) return 0n;
  const gross = grossFor(want - have, await exitFeeBps(pub));
  onStatus("Cashing out to the launch address");
  const hs = (await core.withdraw(HYPE, to, gross, onStatus)) as Hex[];
  for (const h of hs) {
    const r = await pub.waitForTransactionReceipt({ hash: h, timeout: 300_000 });
    if (r.status !== "success") throw new Error("The cash out to the launch address failed; your HYPE is still private.");
  }
  for (let i = 0; (await pub.getBalance({ address: to })) < want; i++) {
    if (i > 120) throw new Error("The cash out landed but the launch address is still short.");
    await new Promise((r) => setTimeout(r, 1000));
  }
  return gross;
}

/**
 * Launch a token privately through Cloak's launcher. One note is cashed out to this launch's own address (skipped
 * when an earlier try already funded it), which calls launchDirect: the launcher is the creator, the creator's share of
 * the fees goes to a new permanent fee box paying only receive address FEE_ROUTE_BASE + k, and the first buy's tokens
 * and the gas money stay at the launch address. If the launch fails, the HYPE waits there: launch again with the same
 * k (it's used, not cashed out twice), or bring it back with reclaimLaunchAddress.
 */
export async function launchPrivate(core: GloamCore, acct: FeeAccount, launcher: Address, p: LaunchInput, k: number, onStatus: Status = () => {}): Promise<PrivateLaunch> {
  const pub = core.config.publicClient as PublicClient;
  if (p.supply !== undefined && (p.supply < 1_000_000_000n || p.supply > 1_000_000_000_000_000n)) throw new Error("Supply is one billion to one quadrillion coins.");
  if (!(await vaultTakes(pub, p.choice.quote))) throw new Error("This pairing can't be launched privately: its creator fees couldn't come back into the private balance.");
  if (p.choice.quote.toLowerCase() !== HYPE && p.devBuy > 0n) throw new Error("A first buy at launch needs a HYPE pairing; buy it privately right after the launch instead.");
  const cost = await launchCost(pub, p.devBuy);
  const choice = await freshChoice(pub, p.choice);
  const op = devAccount(core, k);
  const controller = feeController(core, k).address;
  const destination = await acct.receiveAddress(feeRouteIndex(k));
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const box = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "predictBox", args: [controller, salt] })) as Address;
  const params = launchParams(boxRoute(box, p.split), p, salt);
  const args = [params, choice, { controller, destination }, builderSuffix()] as const;
  const value = cost.launchFee + p.devBuy;

  await fundFromPrivate(core, op.address, cost.cashOut, onStatus);
  onStatus("Launching through Cloak's launcher");
  const { request } = await pub.simulateContract({ account: op, address: launcher, abi: LAUNCHER_ABI, functionName: "launchDirect", args: args as never, value });
  const launchTx = await seedWallet(pub, op).writeContract(request as never);
  const rc = await pub.waitForTransactionReceipt({ hash: launchTx, timeout: 300_000 });
  if (rc.status !== "success") throw new Error("The launch failed; its HYPE is waiting at the launch address. Launch again to use it.");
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
    k, token, poolId: info.poolId, hook: info.hook, quote: info.quote, box: ev.box as Address, splitter: splitter === zeroAddress ? undefined : splitter,
    destination, dev: op.address, symbol: info.symbol, name: info.name, launchTx,
  };
}

/**
 * The gas limit the SDK sets on a post-quantum deposit (1.9M + 16M for the proof check; about 5.6M is used), plus a
 * memo post from the wallet if the relay's memo budget is spent. The wallet must hold limit × max fee up front.
 */
export const SHIELD_GAS = 18_200_000n;

/**
 * Bring a launch address's HYPE back into the private balance (an unfinished launch's money, or gas it no longer
 * needs), keeping `keep` there. The launch address sends it to its launch's receive address (a plain transfer, a few
 * tens of thousands of gas), and the receive address is shielded by the relay, so even the last few cents of gas come home.
 */
export async function reclaimLaunchAddress(core: GloamCore, acct: FeeAccount, k: number, keep = 0n, onStatus: Status = () => {}): Promise<bigint> {
  const pub = core.config.publicClient as PublicClient;
  const op = devAccount(core, k);
  const [bal, gp, fees] = await Promise.all([pub.getBalance({ address: op.address }), pub.getGasPrice(), pub.estimateFeesPerGas().catch(() => ({ maxFeePerGas: 0n }))]);
  const maxFee = (fees.maxFeePerGas ?? 0n) > gp * GAS_HEADROOM ? fees.maxFeePerGas! : gp * GAS_HEADROOM;
  const n = feeRouteIndex(k);
  const to = await acct.receiveAddress(n);
  // a receive address already used is a small contract, so a transfer to it costs a little more than 21,000: measured
  const gas = ((await pub.estimateGas({ account: op.address, to, value: 1n }).catch(() => 60_000n)) * 12n) / 10n;
  const amount = bal - keep - maxFee * gas;
  if (amount <= 0n) throw new Error("Not enough at the launch address to be worth bringing back.");
  onStatus("Bringing the launch address's HYPE back into your private balance");
  const hash = await seedWallet(pub, op).sendTransaction({ account: op, chain: pub.chain, to, value: amount, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: maxFee < gp ? maxFee : gp } as never);
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (rc.status !== "success") throw new Error("The transfer from the launch address failed; its HYPE is still there.");
  await acct.collectReceived(n, onStatus);
  return amount;
}

/** An escrow launch proved and ready to send (for a relay that serves the launcher): kept until it lands, so its escrow can be exited. */
export interface PreparedLaunch {
  launcher: Address;
  k: number;
  key: LaunchEscrowKey;
  escrow: Address;
  box: Address;
  destination: Address;
  dev: Address;
  data: Hex;
  refund: { commitment: bigint; amount: bigint; secret: bigint; ticket: string };
}

/**
 * Prove an escrow launch: one HYPE note (Montra's fee and the first buy, after the vault's exit fee) spent to this
 * launch's escrow, for launch() in one call. Nothing is sent. Cloak's relay doesn't serve the launcher, so this is
 * for a relay that does (our own keeper); launchPrivate is the way that works today.
 * The launcher is the creator; the creator's share of the fees goes to a new permanent fee box that forwards only to
 * receive address FEE_ROUTE_BASE + k; the first buy goes to devAccount(core, k).
 */
export async function prepareEscrowLaunch(core: GloamCore, acct: FeeAccount, launcher: Address, p: LaunchInput, k: number, onStatus: Status = () => {}): Promise<PreparedLaunch> {
  const pub = core.config.publicClient as PublicClient;
  if (p.supply !== undefined && (p.supply < 1_000_000_000n || p.supply > 1_000_000_000_000_000n)) throw new Error("Supply is one billion to one quadrillion coins.");
  if (!(await vaultTakes(pub, p.choice.quote))) throw new Error("This pairing can't be launched privately: its creator fees couldn't come back into the private balance.");
  if (p.choice.quote.toLowerCase() !== HYPE && p.devBuy > 0n) throw new Error("A first buy at launch needs a HYPE pairing; buy it privately right after the launch instead.");
  const { launchFee } = await launchCost(pub, p.devBuy);
  const amount = launchFee + p.devBuy === 0n ? 0n : grossFor(launchFee + p.devBuy, await exitFeeBps(pub));
  if (amount === 0n) throw new Error("Montra's launch is free and there's no first buy: nothing to pay from the note.");
  const choice = await freshChoice(pub, p.choice);

  const controller = feeController(core, k).address;
  const destination = await acct.receiveAddress(feeRouteIndex(k));
  const dev = devAccount(core, k).address;
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const box = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "predictBox", args: [controller, salt] })) as Address;
  const params = launchParams(boxRoute(box, p.split), p, salt);
  const b = { controller, destination };
  const actionHash = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "launchHash", args: [params, choice, b, dev] })) as Hex;

  const note = await core.exactNote(HYPE, amount, onStatus);
  onStatus("Proving the refund note");
  const refundAmount = amount - (amount * MAX_EXIT_FEE_BPS + 9_999n) / 10_000n;
  const refund = await core.depositFor(HYPE, refundAmount);
  const nullifier = toHex(note.nullifier, { size: 32 });
  const key: LaunchEscrowKey = {
    nullifier,
    amount,
    actionHash,
    refundCommitment: refund.deposit.commitment,
    refundAmount,
    exitKey: privateKeyToAccount(core.exitKeyFor(nullifier)).address,
    deadline: (await pub.getBlock()).timestamp + LAUNCH_LIFE,
  };
  const escrow = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "escrowFor", args: [key] })) as Address;
  const s = await core.spendProof(note, escrow, onStatus);
  const data = encodeFunctionData({
    abi: LAUNCHER_ABI,
    functionName: "launch",
    args: [
      { proof: s.proof, root: s.root, nullifier: s.nullifier, amount: s.amount },
      params,
      choice,
      b,
      dev,
      { proof: refund.deposit.proof, commitment: refund.deposit.commitment, amount: refundAmount },
      key.exitKey,
      key.deadline,
      builderSuffix(),
    ],
  });
  return {
    launcher, k, key, escrow, box, destination, dev, data,
    refund: { commitment: refund.note.commitment, amount: refundAmount, secret: refund.note.secret, ticket: refund.ticket },
  };
}

/** The launch didn't happen and its note went back into the private balance as the refund note. */
export class LaunchRefunded extends Error {
  constructor(readonly tx: Hex) {
    super("The launch didn't go through: your HYPE went back into your private balance.");
  }
}

/**
 * Send a prepared escrow launch through the account's relay (its proofs staged in parts first: post-quantum proofs are
 * bigger than one Elysium transaction takes). Returns the launch, or throws LaunchRefunded when the note came back.
 */
export async function sendEscrowLaunch(core: GloamCore, x: PreparedLaunch, onStatus: Status = () => {}): Promise<PrivateLaunch> {
  const pub = core.config.publicClient as PublicClient;
  onStatus("Launching through Cloak's launcher");
  const launchTx = (await core.config.submit({ kind: "montraLaunch", to: x.launcher, data: x.data } as never)) as Hex;
  const rc = await pub.waitForTransactionReceipt({ hash: launchTx });
  if (rc.status !== "success") throw new Error("The launch transaction failed; your note wasn't spent.");
  let ev: Record<string, unknown> | undefined;
  let refunded = false;
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== x.launcher.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: LAUNCHER_ABI, data: l.data, topics: l.topics });
      if (e.eventName === "Launched") ev = e.args as unknown as Record<string, unknown>;
      if (e.eventName === "LaunchRefund") refunded = true;
    } catch {}
  }
  if (refunded) {
    core.track({ commitment: x.refund.commitment, asset: HYPE, amount: x.refund.amount, secret: x.refund.secret });
    await core.postSafe(x.refund.commitment, [x.refund.ticket], onStatus);
    throw new LaunchRefunded(launchTx);
  }
  if (!ev) throw new Error("The launch didn't go through.");
  const token = ev.token as Address;
  const info = await tokenInfo(pub, token);
  const splitter = ev.splitter as Address;
  return {
    k: x.k, token, poolId: info.poolId, hook: info.hook, quote: info.quote, box: ev.box as Address, splitter: splitter === zeroAddress ? undefined : splitter,
    destination: x.destination, dev: x.dev, symbol: info.symbol, name: info.name, launchTx,
  };
}

/**
 * The last way out: when a launch's note was taken out to its escrow but neither the launch nor the refund can land
 * (the vault's deposit cap is full), its one-time exit key signs the escrow's money out to `to`, in the clear.
 */
export async function launchExit(core: GloamCore, launcher: Address, key: LaunchEscrowKey, to: Address): Promise<Hex> {
  const pub = core.config.publicClient as PublicClient;
  const escrow = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "escrowFor", args: [key] })) as Address;
  const digest = (await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "exitDigest", args: [escrow, to] })) as Hex;
  const signature = await privateKeyToAccount(core.exitKeyFor(key.nullifier)).sign({ hash: digest });
  return (await core.config.submit({ kind: "montraLaunch", to: launcher, data: encodeFunctionData({ abi: LAUNCHER_ABI, functionName: "exit", args: [key, to, signature] }) } as never)) as Hex;
}

/**
 * Sell `shareBps` of the first buy's tokens still at the launch address (10,000 for all), through Montra's own router,
 * the proceeds paid straight to the launch's receive address and shielded into the private balance. The launch
 * address signs (its key comes from the seed, so this works on any device); it pays the gas from what it kept.
 */
export async function sellDevTokens(core: GloamCore, acct: FeeAccount, l: PrivateLaunch, shareBps = 10_000, onStatus: Status = () => {}): Promise<{ sold: bigint; collected: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const op = devAccount(core, l.k);
  const held = await devBalance(pub, l);
  const sold = (held * BigInt(shareBps)) / 10_000n;
  if (sold === 0n) throw new Error("No first-buy tokens left at the launch address.");
  const { router } = await montraAddresses(pub);
  const info = await tokenInfo(pub, l.token);
  const n = feeRouteIndex(l.k);
  const to = await acct.receiveAddress(n);
  await gasFor(core, op.address, 400_000n, onStatus);
  const w = seedWallet(pub, op);
  onStatus(`Selling ${info.symbol} from the launch address`);
  const send = async (data: Hex, target: Address) => {
    const hash = await w.sendTransaction({ account: op, chain: pub.chain, to: target, data } as never);
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (rc.status !== "success") throw new Error("The sale failed; the tokens are still at the launch address.");
  };
  await send(encodeFunctionData({ abi: ERC20_MOVE, functionName: "approve", args: [router, sold] }), l.token);
  const deadline = (await pub.getBlock()).timestamp + 600n;
  const minAmountOut = ((await quote(pub, info, false, sold)) * 97n) / 100n; // 3% slippage at most
  await send(encodeFunctionData({ abi: ABI.router, functionName: "swapExactIn", args: [{ key: info.key, zeroForOne: !info.buyZeroForOne, amountIn: sold, minAmountOut, recipient: to, deadline }] }), router);
  onStatus("Moving it into your private balance");
  let collected = 0n;
  if (info.quote.toLowerCase() === HYPE) {
    const b = await pub.getBalance({ address: to });
    await acct.collectReceived(n, onStatus);
    collected = b - (await pub.getBalance({ address: to }));
  } else collected = await collectAsset(acct as never, n, info.quote, onStatus);
  return { sold, collected };
}

/** The first buy's tokens still at a launch's dev address. */
export async function devBalance(pub: PublicClient, l: Pick<PrivateLaunch, "token" | "dev">): Promise<bigint> {
  return (await pub.readContract({ address: l.token, abi: ERC20_MOVE, functionName: "balanceOf", args: [l.dev] })) as bigint;
}

/** A fee box's money: still in Montra, sitting in the box, and waiting at its destination for the creator to collect. */
export async function feeBoxView(pub: PublicClient, l: Pick<PrivateLaunch, "box" | "hook" | "poolId" | "splitter" | "destination"> & { quote?: Address }): Promise<{ owed: bigint; inBox: bigint; waiting: bigint }> {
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
  // a token pairing's fees come in the token (KNTQ, USDC), a HYPE pairing's in HYPE
  const held = (a: Address) => (!l.quote || l.quote.toLowerCase() === HYPE ? pub.getBalance({ address: a }) : (pub.readContract({ address: l.quote, abi: ERC20_MOVE, functionName: "balanceOf", args: [a] }) as Promise<bigint>));
  const [inBox, waiting] = await Promise.all([held(l.box), held(l.destination)]);
  return { owed, inBox, waiting };
}

const SIG_LIFE = 3_600n;

/** Repointed destinations are receive addresses FEE_ROUTE_BASE + k + j * REPOINT_STRIDE (j = 1, 2, …). */
export const REPOINT_STRIDE = 100_000_000;
const REPOINTS_TRIED = 8;

/** The receive-address index a box pays (its own, or one it was repointed to), or undefined for an outside address. */
export async function destinationIndex(acct: FeeAccount, l: Pick<PrivateLaunch, "k" | "destination">): Promise<number | undefined> {
  for (let j = 0; j <= REPOINTS_TRIED; j++) {
    const n = feeRouteIndex(l.k) + j * REPOINT_STRIDE;
    if ((await acct.receiveAddress(n)).toLowerCase() === l.destination.toLowerCase()) return n;
  }
  return undefined;
}

/** Make sure a launch address can pay `gas` at today's price (a little cash out when it can't). */
async function gasFor(core: GloamCore, op: Address, gas: bigint, onStatus: Status): Promise<void> {
  const pub = core.config.publicClient as PublicClient;
  const gp = await pub.getGasPrice();
  const need = gp * GAS_HEADROOM * gas;
  if ((await pub.getBalance({ address: op })) >= need) return;
  onStatus("Topping up the launch address's gas");
  await fundFromPrivate(core, op, need * CLAIMS_KEPT, onStatus);
}

/**
 * Claim a fee box into the private balance: the controller signs a claim refunding its sender's gas, the launch
 * address sends it (the box pays it back), and the receive address is shielded into the private balance (Cloak's
 * relay sends that, as for any receive address). Refuses amounts that don't cover their gas 1.5 times; what's
 * already waiting at the address is collected either way.
 */
export async function claimFeeBox(core: GloamCore, acct: FeeAccount, l: PrivateLaunch, onStatus: Status = () => {}): Promise<{ claimed: bigint; refund: bigint; collected: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  if (l.quote && l.quote.toLowerCase() !== HYPE) return claimTokenFeeBox(core, acct, l, onStatus);
  const v = await feeBoxView(pub, l);
  const gp = await pub.getGasPrice();
  const op = devAccount(core, l.k);
  // A box behind a fee splitter costs more to claim than one on the hook: measure it (claim() is open to anyone, so
  // it simulates without a signature), plus the signature check and the refund payment.
  const measured = await pub.estimateGas({ account: op.address, to: l.box, data: encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "claim" }) }).catch(() => BOX_CLAIM_GAS);
  const claimGas = measured + 40_000n > BOX_CLAIM_GAS ? measured + 40_000n : BOX_CLAIM_GAS;
  const refund = gp * claimGas;
  let claimed = 0n;
  if ((v.owed + v.inBox) * 10_000n >= refund * WORTH_BPS) {
    onStatus("Claiming your creator fees from the fee box");
    await gasFor(core, op.address, claimGas, onStatus);
    const nonce = (await pub.readContract({ address: l.box, abi: FEE_BOX_ABI, functionName: "nonce" })) as bigint;
    const deadline = (await pub.getBlock()).timestamp + SIG_LIFE;
    const signature = await feeController(core, l.k).signTypedData({
      domain: { name: "CloakFeeBox", version: "1", chainId: await pub.getChainId(), verifyingContract: l.box },
      types: { Claim: [{ name: "refund", type: "uint256" }, { name: "refundTo", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
      primaryType: "Claim",
      message: { refund, refundTo: zeroAddress, nonce, deadline },
    });
    const before = await pub.getBalance({ address: l.destination });
    const hash = await seedWallet(pub, op).sendTransaction({
      account: op, chain: pub.chain, to: l.box, gas: (claimGas * 13n) / 10n + 60_000n,
      data: encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "claimWithRefund", args: [refund, zeroAddress, deadline, signature] }),
    } as never);
    const rc = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
    if (rc.status !== "success") throw new Error("The fee claim failed.");
    claimed = (await pub.getBalance({ address: l.destination })) - before;
  } else if (v.waiting === 0n) throw new Error("Not worth claiming yet: the fees don't cover their own gas.");
  const n = await destinationIndex(acct, l);
  if (n === undefined) return { claimed, refund: claimed > 0n ? refund : 0n, collected: 0n }; // pointed outside: nothing to shield
  onStatus("Moving your fees into your private balance");
  const waiting = await pub.getBalance({ address: l.destination });
  await acct.collectReceived(n, onStatus);
  const collected = waiting - (await pub.getBalance({ address: l.destination }));
  return { claimed, refund: claimed > 0n ? refund : 0n, collected };
}

/**
 * claimFeeBox for a token pairing (KNTQ, USDC): the box holds no HYPE to refund gas from, so the launch address sends
 * the open claim() and sweep(token) itself, paying their gas (topped up from the private balance when short), and the
 * token at the receive address is shielded into the private balance (collectAsset).
 */
async function claimTokenFeeBox(core: GloamCore, acct: FeeAccount, l: PrivateLaunch, onStatus: Status): Promise<{ claimed: bigint; refund: bigint; collected: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const v = await feeBoxView(pub, l);
  let claimed = 0n;
  if (v.owed + v.inBox > 0n) {
    onStatus("Claiming your creator fees from the fee box");
    const op = devAccount(core, l.k);
    await gasFor(core, op.address, BOX_CLAIM_GAS + 120_000n, onStatus);
    const w = seedWallet(pub, op);
    const before = v.waiting;
    for (const data of [encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "claim" }), encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "sweep", args: [l.quote] })]) {
      const hash = await w.sendTransaction({ account: op, chain: pub.chain, to: l.box, data } as never);
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
      if (rc.status !== "success") throw new Error("The fee claim failed.");
    }
    claimed = (await feeBoxView(pub, l)).waiting - before;
  } else if (v.waiting === 0n) throw new Error("Nothing to claim yet.");
  const n = await destinationIndex(acct, l);
  if (n === undefined) return { claimed, refund: 0n, collected: 0n };
  onStatus("Moving your fees into your private balance");
  const collected = await collectAsset(acct as never, n, l.quote, onStatus);
  return { claimed, refund: 0n, collected };
}

/**
 * Point a fee box at another receive address of the private account (the j-th repoint index, j ≥ 1), or at `to` if
 * given (an outside address: fees sent there aren't shielded by this app). Signed by its controller, sent by the
 * launch address. Returns the transaction and the new destination.
 */
export async function repointFeeBox(core: GloamCore, acct: FeeAccount, l: PrivateLaunch, j = 1, to?: Address): Promise<{ tx: Hex; destination: Address }> {
  const pub = core.config.publicClient as PublicClient;
  const destination = to ?? (await acct.receiveAddress(feeRouteIndex(l.k) + j * REPOINT_STRIDE));
  const op = devAccount(core, l.k);
  await gasFor(core, op.address, 150_000n, () => {});
  const nonce = (await pub.readContract({ address: l.box, abi: FEE_BOX_ABI, functionName: "nonce" })) as bigint;
  const deadline = (await pub.getBlock()).timestamp + SIG_LIFE;
  const signature = await feeController(core, l.k).signTypedData({
    domain: { name: "CloakFeeBox", version: "1", chainId: await pub.getChainId(), verifyingContract: l.box },
    types: { Repoint: [{ name: "destination", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Repoint",
    message: { destination, nonce, deadline },
  });
  const tx = await seedWallet(pub, op).sendTransaction({
    account: op, chain: pub.chain, to: l.box,
    data: encodeFunctionData({ abi: FEE_BOX_ABI, functionName: "repoint", args: [destination, deadline, signature] }),
  } as never);
  const rc = await pub.waitForTransactionReceipt({ hash: tx, timeout: 300_000 });
  if (rc.status !== "success") throw new Error("The repoint failed.");
  return { tx, destination };
}

/**
 * Every launch this private account made through the launcher, found from the chain alone: the controllers of k = 0,
 * 1, 2, … are derived from the seed and looked up in the launcher's Launched events until RECOVER_GAP misses in a row.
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
      out.push({ k, token, poolId: info.poolId, hook: info.hook, quote: info.quote, box, splitter: splitter === zeroAddress ? undefined : splitter, destination, dev: devAccount(core, k).address, symbol: info.symbol, name: info.name, launchTx: l.transactionHash! });
    }
  }
  return out;
}
