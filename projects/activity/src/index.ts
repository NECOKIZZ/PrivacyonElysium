/**
 * Activity across the projects this site makes private, read from the chain and the projects' own public APIs.
 *
 * How private activity is found, with nothing kept on a server: every seat is a BidAccount that Cloak's escrow deploys
 * by CREATE2, so all seats share one code. The seats are the addresses Gloam's vault paid out to (its Unshield events)
 * that carry that code. Each project's own events index the address that acted (Eloscape's `Deployed` user, Montra's
 * `TokenLaunched` creator and router `Swapped` sender, Pantheon's `OrderRequested` and `PositionOpened` trader), so one
 * filtered log query per event finds everything our seats did there.
 *
 * Nothing here says who a seat belongs to: that is the point. It shows how much went through private mode.
 */
import { formatEther, keccak256, parseAbi, stringToHex, type Address, type Hex, type PublicClient } from "viem";
import { ELOSCAPE, PRIVACY, UNSHIELD_TOPIC } from "@privacy-for-elysium/eloscape";

export const GLOAM_VAULT_BLOCK = 3_248_495n;
export const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
export const MONTRA_REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7" as Address;
export const PANTHEON_POOL = "0x9d73f372666fedce9c91baa751c5eefdbd55ecdc" as Address;
export const PANTHEON_ENGINES: Address[] = ["0xb0bcf9cf6a4ee65d6fc4c5497b789db9f9724be4", "0xDEA954c2093d94A17e8afB0c46A9596e5D1a2C7C"];
export const MONTRA_API = "https://api.montramarkets.xyz";
/** keccak256 of a deployed seat's code (CloakGloamBids' BidAccount), read from mainnet seats on Dec 3, 2026. */
export const SEAT_CODE_PREFIX = "0x583afdb6d930";

const EV = {
  deployed: parseAbi(["event Deployed(uint64 indexed roundId, address indexed user, uint256 amountPerBlock, uint256 blockMask, uint256 totalAmount)"])[0],
  launched: parseAbi(["event TokenLaunched(address indexed token, address indexed creator, bytes32 indexed poolId, uint256 configId, address quote, bool quoteIsCurrency0, uint256 supply, int24 startTick, address feeRecipient, bool feeLocked, uint256 firstBuyIn, uint256 firstBuyOut)"])[0],
  swapped: parseAbi(["event Swapped(bytes32 indexed poolId, address indexed sender, address indexed recipient, bool zeroForOne, uint256 amountIn, uint256 amountOut)"])[0],
  orderRequested: parseAbi(["event OrderRequested(uint256 indexed orderId, address indexed trader, bytes32 indexed market, uint8 kind)"])[0],
  positionOpened: parseAbi(["event PositionOpened(uint256 indexed positionId, address indexed trader, bytes32 indexed market, bool isLong, uint256 collateral, uint256 size, uint256 entryPrice)"])[0],
};
const REGISTRY = parseAbi(["function get(bytes32) view returns (address)"]);
const POOL = parseAbi(["function totalAssets() view returns (uint256)", "function engine() view returns (address)"]);
const ENGINE = parseAbi(["function nextPositionId() view returns (uint256)", "function nextOrderId() view returns (uint256)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export type Platform = "eloscape" | "montra" | "pantheon";

export interface FeedItem {
  platform: Platform;
  what: string;
  /** In the platform's own unit (HYPE for Eloscape and Montra, USD for Pantheon). */
  amount: number;
  unit: "HYPE" | "USD";
  block: bigint;
  time?: number;
  tx: Hex;
}

export interface Snapshot {
  at: number;
  /** HYPE's price in USD (Montra's config, which reads Hyperliquid), and every private amount in USD with it. */
  hypeUsd: number | null;
  totals: { privateUsd: number; eloscapeUsd: number; montraUsd: number; pantheonUsd: number; actions: number };
  block: bigint;
  /** Seats that acted on a platform (a seat funded but never used isn't counted). */
  seats: { total: number; eloscape: number; montra: number; pantheon: number };
  eloscape: { private: { plays: number; hype: number; plays24h: number; hype24h: number }; all24h: { plays: number; hype: number } };
  montra: {
    /** hypeTraded: HYPE spent and received in private trades, first buys at launch included. */
    private: { launches: number; buys: number; sells: number; hypeTraded: number };
    all: { volume24hUsd: number; launched24h: number; swaps24h: number; volumeUsd: number } | null;
  };
  pantheon: { private: { orders: number; positions: number; sizeUsd: number }; all: { positions: number; orders: number; poolUsd: number; size24hUsd: number } };
  vault: { hype: number; usdc: number; payouts: number; payouts24h: number };
  relay: { address: Address | null; hype: number; lastTx: number | null; up: boolean | null };
  feed: FeedItem[];
}

type Log = { address: Address; topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex };
const hexBlock = (b: bigint) => `0x${b.toString(16)}` as Hex;
const pad = (a: string) => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}` as Hex;
const addrOf = (topic: Hex) => `0x${topic.slice(26)}` as Address;
const word = (data: Hex, i: number) => BigInt(`0x${data.slice(2 + 64 * i, 66 + 64 * i)}`);
const eth = (x: bigint) => Number(formatEther(x));

async function getLogs(pub: PublicClient, p: { address?: Address | Address[]; topics: (Hex | Hex[] | null)[]; fromBlock: bigint; toBlock: bigint }): Promise<Log[]> {
  return (await pub.request({
    method: "eth_getLogs",
    params: [{ address: p.address, topics: p.topics, fromBlock: hexBlock(p.fromBlock), toBlock: hexBlock(p.toBlock) }],
  } as never)) as Log[];
}

/** Logs for events whose indexed address (at topic `slot`) is one of `who`, in batches the RPC accepts. */
async function logsBy(pub: PublicClient, address: Address | Address[] | undefined, sig: Hex, slot: 1 | 2 | 3, who: Address[], fromBlock: bigint, toBlock: bigint): Promise<Log[]> {
  const out: Log[] = [];
  for (let i = 0; i < who.length; i += 40) {
    const topics: (Hex | Hex[] | null)[] = [sig, null, null, null].slice(0, slot + 1) as (Hex | null)[];
    topics[slot] = who.slice(i, i + 40).map(pad);
    out.push(...(await getLogs(pub, { address, topics, fromBlock, toBlock })));
  }
  return out;
}

const topicOf = (e: { name: string; inputs: readonly { type: string }[] }) => keccak256(new TextEncoder().encode(`${e.name}(${e.inputs.map((i) => i.type).join(",")})`)) as Hex;

/** The block about `seconds` ago, from the chain's recent pace. */
async function blockAgo(pub: PublicClient, head: bigint, seconds: number): Promise<bigint> {
  const back = 200_000n;
  const [now, then] = await Promise.all([pub.getBlock({ blockNumber: head }), pub.getBlock({ blockNumber: head > back ? head - back : 0n })]);
  const perBlock = Number(now.timestamp - then.timestamp) / Number(back) || 1;
  const n = BigInt(Math.ceil(seconds / perBlock));
  return head > n ? head - n : 0n;
}

/** Everyone Gloam's vault has paid out to (seats among them), and the payouts. */
export async function vaultPayouts(pub: PublicClient, head: bigint): Promise<{ recipients: Address[]; payouts: Log[] }> {
  const payouts = await getLogs(pub, { address: PRIVACY.gloamVault, topics: [UNSHIELD_TOPIC], fromBlock: GLOAM_VAULT_BLOCK, toBlock: head });
  const recipients = [...new Set(payouts.map((l) => addrOf(l.topics[3]!).toLowerCase()))] as Address[];
  return { recipients, payouts };
}

/**
 * Which of `addrs` are seats: their code is Cloak's BidAccount. A wallet the vault paid out to that then trades in
 * public has no such code, so it never counts as private. Reads go in small batches, each retried, since the public
 * RPC rate-limits: a seat dropped here would vanish from every count.
 */
export async function seatsAmong(pub: PublicClient, addrs: Address[]): Promise<Set<string>> {
  const codeOf = async (a: Address): Promise<Hex | undefined> => {
    for (let k = 0; k < 5; k++) {
      try {
        return (await pub.getCode({ address: a })) ?? "0x";
      } catch {
        await new Promise((r) => setTimeout(r, 500 * (k + 1)));
      }
    }
    return undefined;
  };
  const out = new Set<string>();
  for (let i = 0; i < addrs.length; i += 8) {
    const part = addrs.slice(i, i + 8);
    const codes = await Promise.all(part.map(codeOf));
    part.forEach((a, j) => codes[j] && codes[j] !== "0x" && keccak256(codes[j]!).startsWith(SEAT_CODE_PREFIX) && out.add(a.toLowerCase()));
  }
  return out;
}

/** A full snapshot. `relayUrl` is Cloak's relay (its /leaves answer says it's up); `montraApi` is Montra's API. */
export async function snapshot(pub: PublicClient, opts: { relayUrl?: string; montraApi?: string } = {}): Promise<Snapshot> {
  const head = await pub.getBlockNumber();
  const name = (x: string) => stringToHex(x, { size: 32 });
  // everything that doesn't depend on the seats, at once
  const [day, found, factory, router, engine, montraAll, hypeUsd] = await Promise.all([
    blockAgo(pub, head, 86_400),
    vaultPayouts(pub, head),
    pub.readContract({ address: MONTRA_REGISTRY, abi: REGISTRY, functionName: "get", args: [name("factory")] }),
    pub.readContract({ address: MONTRA_REGISTRY, abi: REGISTRY, functionName: "get", args: [name("router")] }),
    pub.readContract({ address: PANTHEON_POOL, abi: POOL, functionName: "engine" }).catch(() => PANTHEON_ENGINES[1]!),
    fetch(`${opts.montraApi ?? MONTRA_API}/api/stats`)
      .then((r) => r.json() as Promise<Record<string, number>>)
      .then((j) => ({ volume24hUsd: Number(j.volume24hUsd ?? 0), launched24h: Number(j.launched24h ?? 0), swaps24h: Number(j.swaps24h ?? 0), volumeUsd: Number(j.volumeUsd ?? 0) }))
      .catch(() => null),
    fetch(`${opts.montraApi ?? MONTRA_API}/api/config`)
      .then((r) => r.json() as Promise<{ quotes?: { symbol: string; usd?: number }[] }>)
      .then((j) => Number(j.quotes?.find((q) => q.symbol === "HYPE")?.usd ?? 0) || null)
      .catch(() => null),
  ]);
  const { recipients, payouts } = found;
  // the platforms' events are read for everyone the vault paid; only those with seat code count (below)
  const seats = recipients;
  const from = payouts[0] ? BigInt(payouts[0].blockNumber) : head;
  const engines = [...new Set([...PANTHEON_ENGINES, engine].map((a) => a.toLowerCase()))] as Address[];
  const none = Promise.resolve([] as Log[]);
  const tDeployed = topicOf(EV.deployed);

  // every log query and read, at once
  const [eloPrivate, eloAll24, launches, swaps, pOrders, pOpened, pAll24, poolAssets, counts, vHype, vUsdc] = await Promise.all([
    seats.length ? logsBy(pub, ELOSCAPE.game, tDeployed, 2, seats, from, head) : none,
    getLogs(pub, { address: ELOSCAPE.game, topics: [tDeployed], fromBlock: day, toBlock: head }).catch(() => [] as Log[]),
    seats.length ? logsBy(pub, factory, topicOf(EV.launched), 2, seats, from, head) : none,
    seats.length ? logsBy(pub, router, topicOf(EV.swapped), 2, seats, from, head) : none,
    seats.length ? logsBy(pub, engines, topicOf(EV.orderRequested), 2, seats, from, head) : none,
    seats.length ? logsBy(pub, engines, topicOf(EV.positionOpened), 2, seats, from, head) : none,
    getLogs(pub, { address: engines, topics: [topicOf(EV.positionOpened)], fromBlock: day, toBlock: head }).catch(() => [] as Log[]),
    pub.readContract({ address: PANTHEON_POOL, abi: POOL, functionName: "totalAssets" }).catch(() => 0n),
    Promise.all([
      ...engines.map((e) => pub.readContract({ address: e, abi: ENGINE, functionName: "nextPositionId" }).catch(() => 1n)),
      ...engines.map((e) => pub.readContract({ address: e, abi: ENGINE, functionName: "nextOrderId" }).catch(() => 1n)),
    ]),
    pub.getBalance({ address: PRIVACY.gloamVault }),
    pub.readContract({ address: USDC, abi: ERC20, functionName: "balanceOf", args: [PRIVACY.gloamVault] }).catch(() => 0n),
  ]);
  const eloAmount = (l: Log) => eth(word(l.data, 2));
  // HYPE-paired pools have HYPE as currency0: a buy (zeroForOne) spends HYPE, a sale returns it
  const swapHype = (l: Log) => (word(l.data, 0) === 1n ? eth(word(l.data, 1)) : eth(word(l.data, 2)));
  const sizeUsd = (l: Log) => Number(word(l.data, 2)) / 1e6;
  const posCount = counts.slice(0, engines.length).reduce((a, b) => a + Number(b) - 1, 0);
  const ordCount = counts.slice(engines.length).reduce((a, b) => a + Number(b) - 1, 0);

  // ── seats by platform: of everyone the vault paid who then acted somewhere, the ones with seat code ──
  const actor = (l: Log) => addrOf(l.topics[2]!).toLowerCase();
  const acted = [...new Set([...eloPrivate, ...launches, ...swaps, ...pOrders].map(actor))] as Address[];
  const seatSet = await seatsAmong(pub, acted);
  const mine = (logs: Log[]) => logs.filter((l) => seatSet.has(actor(l)));
  [eloPrivate, launches, swaps, pOrders, pOpened].forEach((list) => list.splice(0, list.length, ...mine(list)));
  const by = (logs: Log[]) => new Set(logs.map(actor));
  const elo = by(eloPrivate), mon = new Set([...by(launches), ...by(swaps)]), pan = by(pOrders);

  // ── the relay: Cloak's keeper (its /health names it) and the last private payout it sent ──
  const last = payouts.at(-1);
  const [health, lastBlock, lastTx] = await Promise.all([
    opts.relayUrl
      ? fetch(`${opts.relayUrl.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(20_000) })
          .then((r) => (r.ok ? (r.json() as Promise<{ keeper?: Address }>) : null))
          .catch(() => null)
      : Promise.resolve(undefined),
    last ? pub.getBlock({ blockNumber: BigInt(last.blockNumber) }).catch(() => null) : Promise.resolve(null),
    last ? pub.getTransaction({ hash: last.transactionHash }).catch(() => null) : Promise.resolve(null),
  ]);
  // the relay's gas wallet: as its /health names it, else whoever sent the last private payout
  const relayer = health?.keeper ?? lastTx?.from ?? null;
  const relayerHype = relayer ? eth(await pub.getBalance({ address: relayer }).catch(() => 0n)) : 0;
  // a /health that doesn't answer here (another site's address, a sleeping host) is unknown, not down
  const up = health ? true : null;

  // ── the feed: the latest private actions ──
  const feed: FeedItem[] = [
    ...eloPrivate.map((l) => ({ platform: "eloscape" as const, what: "Private play", amount: eloAmount(l), unit: "HYPE" as const, block: BigInt(l.blockNumber), tx: l.transactionHash })),
    ...launches.map((l) => ({ platform: "montra" as const, what: "Private launch", amount: eth(word(l.data, 7)), unit: "HYPE" as const, block: BigInt(l.blockNumber), tx: l.transactionHash })),
    ...swaps.map((l) => ({ platform: "montra" as const, what: word(l.data, 0) === 1n ? "Private buy" : "Private sale", amount: swapHype(l), unit: "HYPE" as const, block: BigInt(l.blockNumber), tx: l.transactionHash })),
    ...pOpened.map((l) => ({ platform: "pantheon" as const, what: `Private ${word(l.data, 0) === 1n ? "long" : "short"}`, amount: sizeUsd(l), unit: "USD" as const, block: BigInt(l.blockNumber), tx: l.transactionHash })),
  ]
    .sort((a, b) => (a.block < b.block ? 1 : -1))
    .slice(0, 25);
  const blocks = [...new Set(feed.map((f) => f.block))];
  const stamps = new Map(await Promise.all(blocks.map(async (b) => [b, await pub.getBlock({ blockNumber: b }).then((x) => Number(x.timestamp)).catch(() => undefined)] as const)));
  feed.forEach((f) => (f.time = stamps.get(f.block)));

  const px = hypeUsd ?? 0;
  const eloscapeUsd = eloPrivate.reduce((x, l) => x + eloAmount(l), 0) * px;
  const montraUsd = (swaps.reduce((x, l) => x + swapHype(l), 0) + launches.reduce((x, l) => x + eth(word(l.data, 7)), 0)) * px;
  const pantheonUsd = pOpened.reduce((x, l) => x + sizeUsd(l), 0);
  const totals = {
    privateUsd: eloscapeUsd + montraUsd + pantheonUsd,
    eloscapeUsd,
    montraUsd,
    pantheonUsd,
    actions: eloPrivate.length + launches.length + swaps.length + pOpened.length,
  };
  const isDay = (l: Log) => BigInt(l.blockNumber) >= day;
  return {
    at: Date.now(),
    hypeUsd,
    totals,
    block: head,
    seats: { total: seatSet.size, eloscape: elo.size, montra: mon.size, pantheon: pan.size },
    eloscape: {
      private: {
        plays: eloPrivate.length,
        hype: eloPrivate.reduce((a, l) => a + eloAmount(l), 0),
        plays24h: eloPrivate.filter(isDay).length,
        hype24h: eloPrivate.filter(isDay).reduce((a, l) => a + eloAmount(l), 0),
      },
      all24h: { plays: eloAll24.length, hype: eloAll24.reduce((a, l) => a + eloAmount(l), 0) },
    },
    montra: {
      private: {
        launches: launches.length,
        buys: swaps.filter((l) => word(l.data, 0) === 1n).length,
        sells: swaps.filter((l) => word(l.data, 0) !== 1n).length,
        hypeTraded: swaps.reduce((a, l) => a + swapHype(l), 0) + launches.reduce((a, l) => a + eth(word(l.data, 7)), 0),
      },
      all: montraAll,
    },
    pantheon: {
      private: { orders: pOrders.length, positions: pOpened.length, sizeUsd: pOpened.reduce((a, l) => a + sizeUsd(l), 0) },
      all: { positions: posCount, orders: ordCount, poolUsd: Number(poolAssets) / 1e6, size24hUsd: pAll24.reduce((a, l) => a + sizeUsd(l), 0) },
    },
    vault: { hype: eth(vHype), usdc: Number(vUsdc) / 1e6, payouts: payouts.length, payouts24h: payouts.filter(isDay).length },
    relay: { address: relayer, hype: relayerHype, lastTx: lastBlock ? Number(lastBlock.timestamp) : null, up },
    feed,
  };
}
