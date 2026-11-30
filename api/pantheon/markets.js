/**
 * Pantheon's Elysium-token markets for the private trading page: Pantheon's public feed (pantheonperps.com/api/markets)
 * trimmed to what the page uses. Pantheon's API sends no CORS headers, so a browser on this site can't read it
 * directly. Read-only, one fixed upstream URL, cached for 15 s: not an open proxy.
 *
 *   GET /api/pantheon/markets  ->  { markets: [{ symbol, name, maxLeverage, markPx, elysium: {...} }] }
 */
const FEED = process.env.PANTHEON_FEED || "https://pantheonperps.com/api/markets";

export async function GET() {
  try {
    const r = await fetch(FEED, { headers: { accept: "application/json" } });
    if (!r.ok) return Response.json({ error: `Pantheon answered ${r.status}.` }, { status: 502 });
    const j = await r.json();
    const markets = (j.markets ?? [])
      .filter((m) => m && m.elysium)
      .map((m) => ({ symbol: m.symbol, name: m.name, maxLeverage: m.maxLeverage, markPx: m.markPx, elysium: m.elysium }));
    return Response.json({ markets }, { headers: { "cache-control": "public, s-maxage=15, stale-while-revalidate=30" } });
  } catch {
    return Response.json({ error: "Pantheon's feed didn't answer." }, { status: 502 });
  }
}
