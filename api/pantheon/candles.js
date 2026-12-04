/**
 * Pantheon's price candles for one market, for the private trading page's chart (pantheonperps.com/api/candles).
 * Pantheon's API sends no CORS headers, so this site relays it. Only a market name and a known interval pass through,
 * to one fixed upstream: not an open proxy.
 *
 *   GET /api/pantheon/candles?market=BTC&interval=1h  ->  { candles: [{ t, o, h, l, c }] }
 */
const UPSTREAM = process.env.PANTHEON_CANDLES || "https://pantheonperps.com/api/candles";
const INTERVALS = new Set(["1m", "5m", "15m", "1h", "4h", "1d"]);
const MARKET = /^(elysium:0x[0-9a-fA-F]{40}|[A-Za-z0-9]{1,12}:?[A-Za-z0-9._-]{0,24})$/;

export async function GET(request) {
  const q = new URL(request.url).searchParams;
  const market = q.get("market") ?? "";
  const interval = q.get("interval") ?? "";
  if (!MARKET.test(market) || !INTERVALS.has(interval)) return Response.json({ error: "Unknown market or interval." }, { status: 400 });
  try {
    const r = await fetch(`${UPSTREAM}?market=${encodeURIComponent(market)}&interval=${interval}`, { headers: { accept: "application/json" } });
    if (!r.ok) return Response.json({ error: `Pantheon answered ${r.status}.` }, { status: 502 });
    const j = await r.json();
    const candles = (j.candles ?? []).map((k) => ({ t: k.t, o: k.o, h: k.h, l: k.l, c: k.c }));
    const fresh = interval === "1m" || interval === "5m" ? 10 : 30;
    return Response.json({ candles }, { headers: { "cache-control": `public, s-maxage=${fresh}, stale-while-revalidate=${fresh * 2}` } });
  } catch {
    return Response.json({ error: "Pantheon's chart didn't answer." }, { status: 502 });
  }
}
