/**
 * Pantheon's markets for the private trading page: Pantheon's public feed (pantheonperps.com/api/markets), trimmed to
 * what the page uses. Pantheon's API sends no CORS headers, so a browser on this site can't read it directly.
 * Read-only, one fixed upstream URL, cached for 15 s: not an open proxy.
 *
 *   GET /api/pantheon/markets  ->  { markets: [{ id, symbol, name, cls, markPx, prevDayPx, ..., elysium?: {...} }] }
 */
const FEED = process.env.PANTHEON_FEED || "https://pantheonperps.com/api/markets";
const KEEP = ["id", "symbol", "name", "cls", "dex", "markPx", "prevDayPx", "dayVolumeUsd", "openInterestUsd", "offHours", "maxLeverage", "elysium"];

export async function GET() {
  try {
    const r = await fetch(FEED, { headers: { accept: "application/json" } });
    if (!r.ok) return Response.json({ error: `Pantheon answered ${r.status}.` }, { status: 502 });
    const j = await r.json();
    const markets = (j.markets ?? []).filter((m) => m && m.id).map((m) => Object.fromEntries(KEEP.filter((k) => k in m).map((k) => [k, m[k]])));
    return Response.json({ markets }, { headers: { "cache-control": "public, s-maxage=15, stale-while-revalidate=30" } });
  } catch {
    return Response.json({ error: "Pantheon's feed didn't answer." }, { status: 502 });
  }
}
