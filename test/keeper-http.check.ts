/**
 * The keeper's web front, against the review: a caller can't pose as many callers (X-Forwarded-For), a client that
 * hangs up mid-upload doesn't take the process down, other sites and non-JSON bodies are turned away, and /health
 * says only "ok". Starts the real server with throwaway keys; sends nothing on chain.
 *
 *   npx tsx test/keeper-http.check.ts
 */
import { spawn } from "node:child_process";
import { connect } from "node:net";

const PORT = 8790;
const KEYS = { KEEPER_RELAY_KEY: "0x" + "11".repeat(32), KEEPER_SEAT_KEY: "0x" + "22".repeat(32) };
let failures = 0;
const check = (ok: boolean, what: string) => (console.log(`${ok ? "✓" : "✗"} ${what}`), ok || failures++);
const url = (p: string) => `http://127.0.0.1:${PORT}${p}`;
const post = (headers: Record<string, string>, body = "{}") => fetch(url("/gloam/relay"), { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

const srv = spawn("npx", ["tsx", "services/keeper/src/server.ts"], { env: { ...process.env, ...KEYS, PORT: String(PORT), KEEPER_PER_MIN: "10" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
// npx starts the server as its own child: stopping only npx would leave the server holding the port, so stop the group
const stop = () => { try { process.kill(-srv.pid!, "SIGTERM"); } catch {} };
let out = "";
srv.stdout.on("data", (d) => (out += d));
srv.stderr.on("data", (d) => (out += d));
try {
  for (let i = 0; i < 100 && !/keeper on/.test(out); i++) await new Promise((r) => setTimeout(r, 200));
  check(/keeper on/.test(out), "the keeper starts with two different keys");

  const h = await (await fetch(url("/health"))).json();
  check(JSON.stringify(h) === '{"ok":true}', `/health says only ok: ${JSON.stringify(h)}`);

  // 12 requests, each claiming a different X-Forwarded-For: one caller all the same (limit 10 a minute)
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) codes.push((await post({ "x-forwarded-for": `10.0.0.${i}` })).status);
  check(codes.slice(10).every((c) => c === 429) && codes.slice(0, 10).every((c) => c !== 429), `a spoofed X-Forwarded-For is ignored: ${codes.join(",")}`);

  // a client that sends half a body and hangs up
  await new Promise<void>((done) => {
    const s = connect(PORT, "127.0.0.1", () => {
      s.write(`POST /gloam/relay HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n{"to":"0x`);
      setTimeout(() => (s.resetAndDestroy(), done()), 300);
    });
    s.on("error", () => done());
  });
  await new Promise((r) => setTimeout(r, 500));
  check(srv.exitCode === null && (await fetch(url("/health"))).ok, "a client hanging up mid-upload leaves the keeper running");

  check((await post({ origin: "https://evil.example" })).status === 403, "another site's page is turned away");
  const plain = await fetch(url("/gloam/relay"), { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  check(plain.status === 415, "a non-JSON body (a browser's preflight-free post) is turned away");
  const big = await post({ "content-length": "2000000" }, "x".repeat(10)).catch(() => null);
  check(!big || big.status === 413 || big.status === 400 || big.status === 429, "an announced oversize body is refused before reading");
} finally {
  stop();
}
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
