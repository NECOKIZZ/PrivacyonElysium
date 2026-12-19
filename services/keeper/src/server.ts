/**
 * The keeper as a web service: POST /gloam/relay {to, data} → {txHash}, the protocol of Cloak's keeper, so the apps'
 * gloamRelaySubmitter(KEEPER_URL) works unchanged. GET /health shows its wallets and what it spent this hour.
 *
 *   KEEPER_RELAY_KEY=0x… KEEPER_SEAT_KEY=0x… TRADE_ROUTERS=0x…,0x… LAUNCHERS=0x… npm start -w services/keeper
 *
 * Keys come from the environment only (the host's secret store), never from a file in the repo. Each wallet needs a
 * little HYPE for gas; the seat calls are mostly repaid by the seats' tips.
 *
 * Settings: ELYSIUM_RPC, PORT, KEEPER_ORIGINS (the sites allowed to call it), TRUST_PROXY_HOPS (how many proxies the
 * host puts in front, whose X-Forwarded-For entries are trusted; 0 when it faces the internet directly),
 * KEEPER_PER_MIN (requests per minute from one caller), KEEPER_HEALTH_DETAIL=1 (wallets and spend on /health).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createPublicClient, createWalletClient, http, isHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysium } from "@cloakely/sdk";
import { DEPLOYMENTS } from "@privacy-for-elysium/eloscape";
import { createKeeper } from "./keeper.js";
import { defaultApps } from "./apps.js";

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`set ${k}`);
  return v;
};
const key = (k: string) => {
  const v = env(k);
  if (!isHex(v) || v.length !== 66) throw new Error(`${k} must be a 32-byte hex private key`);
  return v as Hex;
};

const RPC = env("ELYSIUM_RPC", "https://rpc.elysium.kinetiq.xyz");
const PORT = Number(env("PORT", "8787"));
const ORIGINS = env("KEEPER_ORIGINS", "https://elysium.oncloak.xyz").split(",").map((o) => o.trim()).filter(Boolean);
const PROXY_HOPS = Number(env("TRUST_PROXY_HOPS", "0"));
const PER_MIN = Number(env("KEEPER_PER_MIN", "30"));
const MAX_ACTIVE = Number(env("KEEPER_MAX_ACTIVE", "64"));
const HEALTH_DETAIL = process.env.KEEPER_HEALTH_DETAIL === "1";
const MAX_BODY = 1_500_000; // a two-note post-quantum call is about 600 KB of hex
const transport = http(RPC, { fetchOptions: { headers: { "User-Agent": "curl/8.5.0" } }, timeout: 120_000 });
const pub = createPublicClient({ chain: elysium, transport }) as PublicClient;
const wallet = (k: Hex) => createWalletClient({ chain: elysium, account: privateKeyToAccount(k), transport });
// our routers (DEPLOYMENTS), plus any given here (comma separated) before the list is updated
const launchers = [...DEPLOYMENTS.launchers.map((l) => l.address), ...(process.env.LAUNCHERS ?? "").split(",").map((x) => x.trim()).filter(Boolean)] as Address[];
const tradeRouters = [...DEPLOYMENTS.tradeRouters, ...(process.env.TRADE_ROUTERS ?? process.env.TRADE_ROUTER ?? "").split(",").map((x) => x.trim()).filter(Boolean)] as Address[];

const keeper = createKeeper({
  publicClient: pub,
  relayWallet: wallet(key("KEEPER_RELAY_KEY")),
  seatWallet: wallet(key("KEEPER_SEAT_KEY")),
  apps: defaultApps(pub, tradeRouters),
  launchers,
  log: (...a) => console.log(new Date().toISOString(), ...a.map((x) => (x instanceof Error ? x.message.split("\n")[0] : x))),
});

// a failure anywhere is logged, never the end of the process
process.on("unhandledRejection", (e) => console.error("unhandled:", e instanceof Error ? e.message.split("\n")[0] : e));
process.on("uncaughtException", (e) => console.error("uncaught:", e.message.split("\n")[0]));

/**
 * Who is calling: the connection's own address, or, behind TRUST_PROXY_HOPS proxies, the entry the outermost of them
 * added to X-Forwarded-For (counted from the right: everything left of it is the caller's own say-so).
 */
function callerOf(req: IncomingMessage): string {
  const direct = req.socket.remoteAddress ?? "unknown";
  if (PROXY_HOPS <= 0) return direct;
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return xff[xff.length - PROXY_HOPS] ?? direct;
}

/** Requests per minute, per caller (a token bucket), and how many are being handled at once. */
const buckets = new Map<string, { tokens: number; at: number }>();
function allowed(caller: string): boolean {
  const now = Date.now();
  const b = buckets.get(caller) ?? { tokens: PER_MIN, at: now };
  b.tokens = Math.min(PER_MIN, b.tokens + ((now - b.at) / 60_000) * PER_MIN);
  b.at = now;
  if (b.tokens < 1) return (buckets.set(caller, b), false);
  b.tokens -= 1;
  buckets.set(caller, b);
  if (buckets.size > 50_000) for (const [k, v] of buckets) if (now - v.at > 120_000) buckets.delete(k);
  return true;
}
let active = 0;

function cors(req: IncomingMessage, res: ServerResponse) {
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) res.setHeader("access-control-allow-origin", o);
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
}
const json = (res: ServerResponse, status: number, body: unknown) => {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
};

async function handle(req: IncomingMessage, res: ServerResponse) {
  cors(req, res);
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  // tipTo: where trades tip this keeper (its seat wallet, public on chain anyway): the apps read it here
  if (req.method === "GET" && req.url === "/health") {
    const st = keeper.stats();
    return json(res, 200, HEALTH_DETAIL ? { ok: true, chainId: elysium.id, tipTo: st.seats.address, ...st } : { ok: true, tipTo: st.seats.address });
  }
  if (req.method !== "POST" || req.url !== "/gloam/relay") return json(res, 404, { error: "not found" });
  // a browser on another site gets no preflight-free way in: JSON only, from our sites only
  const origin = req.headers.origin;
  if (origin && !ORIGINS.includes(origin)) return json(res, 403, { error: "origin not allowed" });
  if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "send JSON" });
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return (json(res, 413, { error: "request too large" }), void req.destroy());
  const sender = callerOf(req);
  if (!allowed(sender)) return json(res, 429, { error: "too many requests, slow down" });
  if (active >= MAX_ACTIVE) return json(res, 503, { error: "the keeper is busy, try again in a moment" });
  active++;
  try {
    let size = 0;
    const parts: Buffer[] = [];
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) return (json(res, 413, { error: "request too large" }), void req.destroy());
      parts.push(c as Buffer);
    }
    let body: { to: Address; data: Hex };
    try {
      body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    } catch {
      return json(res, 400, { error: "malformed request" });
    }
    if (!body || typeof body !== "object") return json(res, 400, { error: "malformed request" });
    try {
      const txHash = await keeper.relay({ to: body.to, data: body.data }, { sender });
      json(res, 200, { txHash });
    } catch (e) {
      const status = (e as { status?: number }).status ?? 500;
      json(res, status, { error: status === 500 ? "the keeper couldn't send this" : (e as Error).message });
      if (status === 500) console.error("relay:", (e as Error).message?.split("\n")[0]);
    }
  } finally {
    active--;
  }
}

const server = createServer((req, res) => {
  req.on("error", () => {}); // a client that hangs up mid-upload ends its own request, nothing else
  handle(req, res).catch((e) => {
    console.error("request:", e instanceof Error ? e.message.split("\n")[0] : e);
    json(res, 500, { error: "the keeper couldn't handle this" });
  });
});
server.headersTimeout = 10_000;
server.requestTimeout = 30_000; // the body must arrive in time; a send then takes what it takes
server.timeout = 0;
server.listen(PORT, () => console.log(`keeper on :${PORT}${tradeRouters.length ? `, trade routers ${tradeRouters.join(", ")}` : ""}${launchers.length ? `, launchers ${launchers.join(", ")}` : ""}`));
