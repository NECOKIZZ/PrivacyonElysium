/**
 * The keeper as a web service: POST /gloam/relay {to, data} → {txHash}, the protocol of Cloak's keeper, so the apps'
 * gloamRelaySubmitter(KEEPER_URL) works unchanged. GET /health shows its wallets and what it spent this hour.
 *
 *   KEEPER_RELAY_KEY=0x… KEEPER_SEAT_KEY=0x… TRADE_ROUTER=0x… npm start -w services/keeper
 *
 * Keys come from the environment only (the host's secret store), never from a file in the repo. Each wallet needs a
 * little HYPE for gas; the seat calls are mostly repaid by the seats' tips.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createPublicClient, createWalletClient, http, isHex, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysium } from "@cloakely/sdk";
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
const ORIGINS = env("KEEPER_ORIGINS", "https://elysium.oncloak.xyz,http://localhost:5173").split(",");
const MAX_BODY = 1_500_000; // a two-note post-quantum call is about 600 KB of hex
const transport = http(RPC, { fetchOptions: { headers: { "User-Agent": "curl/8.5.0" } }, timeout: 120_000 });
const pub = createPublicClient({ chain: elysium, transport }) as PublicClient;
const wallet = (k: Hex) => createWalletClient({ chain: elysium, account: privateKeyToAccount(k), transport });
const tradeRouter = process.env.TRADE_ROUTER as Address | undefined;

const keeper = createKeeper({
  publicClient: pub,
  relayWallet: wallet(key("KEEPER_RELAY_KEY")),
  seatWallet: wallet(key("KEEPER_SEAT_KEY")),
  apps: defaultApps(pub, tradeRouter),
  log: (...a) => console.log(new Date().toISOString(), ...a),
});

function cors(req: IncomingMessage, res: ServerResponse) {
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) res.setHeader("access-control-allow-origin", o);
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
}
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
};

createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  if (req.method === "GET" && req.url === "/health") return json(res, 200, { ok: true, chainId: elysium.id, ...keeper.stats() });
  if (req.method !== "POST" || req.url !== "/gloam/relay") return json(res, 404, { error: "not found" });
  let size = 0;
  const parts: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return json(res, 413, { error: "request too large" });
    parts.push(c as Buffer);
  }
  let body: { to: Address; data: Hex };
  try {
    body = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return json(res, 400, { error: "malformed request" });
  }
  const sender = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "anonymous").split(",")[0].trim();
  try {
    const txHash = await keeper.relay({ to: body.to, data: body.data }, { sender });
    json(res, 200, { txHash });
  } catch (e) {
    const status = (e as { status?: number }).status ?? 500;
    json(res, status, { error: status === 500 ? "the keeper couldn't send this" : (e as Error).message });
    if (status === 500) console.error(e);
  }
}).listen(PORT, () => console.log(`keeper on :${PORT}, relay ${keeper.stats().seats.address}${tradeRouter ? `, trade router ${tradeRouter}` : ""}`));
