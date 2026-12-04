import { useCallback, useEffect, useState } from "react";
import { snapshot, type FeedItem, type Snapshot } from "@privacy-for-elysium/activity";
import { Footer, REPO, TopBar, go } from "./chrome";
import { RELAY_URL, publicClient, visible } from "../wallet";

const TX = "https://elysium.kinetiq.xyz/explorer/tx/";
const ADDR = "https://elysium.kinetiq.xyz/explorer/address/";
const CACHE = "pfe.activity.v3";
/** Below this much of an asset in Gloam's vault, a private amount is easy to match to a deposit. */
const THIN = { hype: 100, usdc: 1_000 };

const n = (x: number, d = 2) => x.toLocaleString(undefined, { maximumFractionDigits: d });
const usd = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${x.toFixed(2)}`);
const hype = (x: number) => `${x < 0.01 && x > 0 ? x.toPrecision(2) : n(x, x < 10 ? 3 : 1)} HYPE`;
const ago = (s?: number | null) => {
  if (!s) return "—";
  const d = Date.now() / 1000 - s;
  return d < 90 ? "just now" : d < 5400 ? `${Math.round(d / 60)} min ago` : d < 172_800 ? `${Math.round(d / 3600)} h ago` : `${Math.round(d / 86_400)} days ago`;
};
const LOGO: Record<FeedItem["platform"], string> = { eloscape: "/projects/eloscape/logo.svg", montra: "/projects/montra/logo.png", pantheon: "/projects/pantheon/logo.svg" };
const NAME: Record<FeedItem["platform"], string> = { eloscape: "Eloscape", montra: "Montra", pantheon: "Pantheon" };

function load(): Snapshot | null {
  try {
    const s = localStorage.getItem(CACHE);
    return s ? (JSON.parse(s, (k, v) => (k === "block" && typeof v === "string" ? BigInt(v) : v)) as Snapshot) : null;
  } catch {
    return null;
  }
}
function save(s: Snapshot) {
  try {
    localStorage.setItem(CACHE, JSON.stringify(s, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  } catch {}
}

function Stat({ k, v, sub, testid }: { k: string; v: string; sub?: string; testid?: string }) {
  return (
    <div className="act-stat">
      <div className="muted small">{k}</div>
      <div className="act-v" data-testid={testid}>{v}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

function Card({ id, title, children, href }: { id: FeedItem["platform"]; title: string; children: React.ReactNode; href: string }) {
  return (
    <div className="panel act-card" data-testid={`activity-${id}`}>
      <div className="row" style={{ justifyContent: "flex-start", gap: 10 }}>
        <div className="logo" style={{ width: 34, height: 34, borderRadius: 10, overflow: "hidden", background: "#0d0d0f", display: "grid", placeItems: "center" }}>
          <img src={LOGO[id]} alt="" style={{ width: 34 }} />
        </div>
        <h2 style={{ margin: 0, fontSize: 19 }}>{title}</h2>
        <a className="muted small" style={{ marginLeft: "auto" }} href={href} onClick={(e) => go(e, href)}>
          Open →
        </a>
      </div>
      {children}
    </div>
  );
}

export function ActivityPage() {
  const [s, setS] = useState<Snapshot | null>(load);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (!visible()) return;
    setBusy(true);
    setError("");
    try {
      const next = await snapshot(publicClient, { relayUrl: RELAY_URL });
      setS(next);
      save(next);
    } catch (e) {
      setError(e instanceof Error ? e.message.split("\n")[0]! : String(e));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 60_000);
    return () => clearInterval(t);
  }, [refresh]);

  const share = (a: number, b: number) => (a > 0 && b > 0 ? `${((a / b) * 100).toFixed(a / b < 0.01 ? 3 : 1)}% of the last 24h` : undefined);
  const plural = (x: number, one: string, many: string) => `${x} ${x === 1 ? one : many}`;

  return (
    <div className="wrap">
      <TopBar
        right={
          <button className="btn" onClick={refresh} disabled={busy}>
            {busy ? "Reading the chain…" : "Refresh"}
          </button>
        }
      />
      <a className="back" href="/" onClick={(e) => go(e, "/")}>
        ← All projects
      </a>
      <section className="hero" style={{ paddingTop: 22 }}>
        <div className="eyebrow">Activity</div>
        <h1 style={{ fontSize: "clamp(30px, 5vw, 46px)" }}>What's going through private mode.</h1>
        <p className="lede">
          Counted straight from the chain: every private seat is a contract Cloak's escrow deploys, so their plays, launches, trades and positions can
          be counted on each project without saying whose they are. Platform totals come from the projects' own contracts and APIs.
        </p>
        <p className="muted small">
          {s ? `Updated ${ago(s.at / 1000)} · block ${s.block.toLocaleString()}` : "Reading the chain…"} {error && <span className="err"> · {error}</span>}
        </p>
      </section>

      {!s ? (
        <div className="panel"><span className="shimmer" style={{ width: 240, height: 22 }} /></div>
      ) : (
        <>
          <div className="act-total" data-testid="private-total">
            <div className="muted small">Traded privately, all apps</div>
            <div className="act-big">{s.hypeUsd ? usd(s.totals.privateUsd) : "—"}</div>
            <div className="muted small">
              {n(s.totals.actions, 0)} private actions · Eloscape {usd(s.totals.eloscapeUsd)} · Montra {usd(s.totals.montraUsd)} · Pantheon {usd(s.totals.pantheonUsd)}
              {s.hypeUsd ? ` · HYPE at $${n(s.hypeUsd, 2)}` : ""}
            </div>
          </div>

          <div className="act-grid act-top">
            <Stat k="Private seats used" v={n(s.seats.total, 0)} sub={`Eloscape ${s.seats.eloscape} · Montra ${s.seats.montra} · Pantheon ${s.seats.pantheon}`} testid="seats" />
            <Stat k="Payouts from the private vault" v={n(s.vault.payouts, 0)} sub={`${s.vault.payouts24h} in the last 24h`} />
            <Stat k="Private balance pool (Gloam's vault)" v={`${n(s.vault.hype, 2)} HYPE`} sub={`${usd(s.vault.usdc)} USDC`} />
            <Stat k="Last private payout" v={ago(s.relay.lastTx)} sub={s.relay.up ? "Relay answering" : "Relay status unknown from here"} />
          </div>

          <div className="act-grid">
            <Card id="eloscape" title="Eloscape" href="/eloscape">
              <div className="act-grid two">
                <Stat k="Private plays" v={n(s.eloscape.private.plays, 0)} sub={`${s.eloscape.private.plays24h} in the last 24h`} />
                <Stat k="Staked privately" v={hype(s.eloscape.private.hype)} sub={share(s.eloscape.private.hype24h, s.eloscape.all24h.hype)} />
                <Stat k="All plays, last 24h" v={n(s.eloscape.all24h.plays, 0)} />
                <Stat k="All staked, last 24h" v={hype(s.eloscape.all24h.hype)} />
              </div>
            </Card>
            <Card id="montra" title="Montra" href="/montra">
              <div className="act-grid two">
                <Stat k="Private launches" v={n(s.montra.private.launches, 0)} />
                <Stat k="Private trades" v={n(s.montra.private.buys + s.montra.private.sells, 0)} sub={`${plural(s.montra.private.buys, "buy", "buys")} · ${plural(s.montra.private.sells, "sale", "sales")} · ${hype(s.montra.private.hypeTraded)}`} />
                <Stat k="Montra volume, last 24h" v={s.montra.all ? usd(s.montra.all.volume24hUsd) : "—"} sub={s.montra.all ? `${n(s.montra.all.swaps24h, 0)} swaps` : undefined} />
                <Stat k="Launched on Montra, last 24h" v={s.montra.all ? n(s.montra.all.launched24h, 0) : "—"} />
              </div>
            </Card>
            <Card id="pantheon" title="Pantheon" href="/pantheon">
              <div className="act-grid two">
                <Stat k="Private positions" v={n(s.pantheon.private.positions, 0)} sub={plural(s.pantheon.private.orders, "order", "orders")} />
                <Stat k="Private size traded" v={usd(s.pantheon.private.sizeUsd)} />
                <Stat k="All positions on Pantheon" v={n(s.pantheon.all.positions, 0)} sub={`${s.pantheon.all.orders} orders · ${usd(s.pantheon.all.size24hUsd)} opened in 24h`} />
                <Stat k="Pantheon's pool" v={usd(s.pantheon.all.poolUsd)} />
              </div>
            </Card>

          </div>

          <div className="act-grid">
            <div className="panel act-card">
              <h2 style={{ margin: 0, fontSize: 19 }}>Privacy health</h2>
              <p className="muted small" style={{ marginTop: 6 }}>
                Private mode hides who acted, but a private amount can still be matched to a deposit when the vault is nearly empty. The fuller the vault,
                the stronger everyone's privacy.
              </p>
              <div className="kv"><span>HYPE in the vault</span><span className={s.vault.hype < THIN.hype ? "err" : ""}>{n(s.vault.hype, 2)} {s.vault.hype < THIN.hype ? "· thin" : ""}</span></div>
              <div className="kv"><span>USDC in the vault</span><span className={s.vault.usdc < THIN.usdc ? "err" : ""}>{usd(s.vault.usdc)} {s.vault.usdc < THIN.usdc ? "· thin" : ""}</span></div>
              <p className="muted small">
                {s.vault.hype < THIN.hype || s.vault.usdc < THIN.usdc
                  ? "Thin for now: wait a while between shielding and using it, and use round amounts."
                  : "Healthy: amounts blend in."}
              </p>
            </div>
            <div className="panel act-card">
              <h2 style={{ margin: 0, fontSize: 19 }}>Relay</h2>
              <p className="muted small" style={{ marginTop: 6 }}>Cloak's relay sends every private transaction, so no wallet appears. It needs HYPE for gas.</p>
              <div className="kv"><span>Status</span><span>{s.relay.up ? "Answering" : "Unknown from here"}</span></div>
              <div className="kv">
                <span>Gas wallet</span>
                <span>
                  {s.relay.address ? <a href={ADDR + s.relay.address} target="_blank" rel="noreferrer">{`${s.relay.address.slice(0, 6)}…${s.relay.address.slice(-4)}`}</a> : "—"} ·{" "}
                  <span className={s.relay.hype < 0.2 ? "err" : ""}>{n(s.relay.hype, 3)} HYPE{s.relay.hype < 0.2 ? " · low" : ""}</span>
                </span>
              </div>
              <div className="kv"><span>Last private payout</span><span>{ago(s.relay.lastTx)}</span></div>
            </div>
          </div>

          <div className="panel" data-testid="activity-feed">
            <h2 style={{ margin: 0, fontSize: 19 }}>Latest private actions</h2>
            <p className="muted small" style={{ marginTop: 6 }}>Each one from a fresh seat. The transaction is public; who's behind it isn't.</p>
            {s.feed.length === 0 ? (
              <p className="muted small">Nothing yet.</p>
            ) : (
              <div className="act-feed">
                {s.feed.map((f) => (
                  <a key={f.tx + f.what} className="act-row" href={TX + f.tx} target="_blank" rel="noreferrer">
                    <img src={LOGO[f.platform]} alt="" />
                    <span>
                      <b>{f.what}</b>
                      <small>{NAME[f.platform]}</small>
                    </span>
                    <span className="num">{f.unit === "USD" ? usd(f.amount) : hype(f.amount)}</span>
                    <span className="muted small num">{ago(f.time)}</span>
                  </a>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      <p className="muted small" style={{ margin: "14px 0" }}>
        How it's counted: Gloam's vault payouts to addresses with Cloak's seat code, then each project's own events filtered by those addresses. Read it in
        the code: <a href={REPO} target="_blank" rel="noreferrer">projects/activity</a>.
      </p>
      <Footer />
    </div>
  );
}
