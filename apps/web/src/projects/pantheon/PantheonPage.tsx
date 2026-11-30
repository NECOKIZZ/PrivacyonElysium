import { useCallback, useEffect, useMemo, useState } from "react";
import { formatEther, formatUnits, isAddress, parseEther, parseUnits, type Address, type WalletClient } from "viem";
import { fromJson, toJson } from "@cloakely/sdk";
import { fallbackIndex, grossFor, recoverSeats, seatDaysLeft, type Seat } from "@privacy-for-elysium/eloscape";
import {
  FEE_HYPE, PANTHEON_SEAT_LABELS, USDC, acceptable, cancelPrivately, closePrivately, collectUsdc, engineOf, feedMarkets, market, openPrivately, positionView, recoverPantheon, roomUsd, settlePrivately,
  type FeedMarket, type PositionView, type PrivatePosition,
} from "@privacy-for-elysium/pantheon";
import { Footer, REPO, TopBar, go } from "../../pages/chrome";
import { connectWallet, publicClient, visible } from "../../wallet";
import { fallbackFor, fallbackOf, privateHype, sweepFallbacks, unlockPrivate, type Private } from "../../privacy";

const EXPLORER = "https://elysium.kinetiq.xyz/explorer/address/";
/** Pantheon's feed, relayed by this site (api/pantheon/markets.js): Pantheon's API sends no CORS headers. */
const PANTHEON_FEED = (import.meta.env.VITE_PANTHEON_FEED as string | undefined) ?? "/api/pantheon";
const usd = (v: bigint, d = 2) => `$${Number(formatUnits(v, 6)).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const hype = (v: bigint) => Number(formatEther(v)).toLocaleString(undefined, { maximumFractionDigits: 4 });
const px = (v: bigint | number) => {
  const n = typeof v === "bigint" ? Number(formatEther(v)) : v;
  return n === 0 ? "—" : n >= 1 ? n.toLocaleString(undefined, { maximumFractionDigits: 4 }) : n.toPrecision(4);
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
const safe = <T,>(f: () => T, d: T): T => {
  try {
    return f();
  } catch {
    return d;
  }
};

type Entry = PrivatePosition & { symbol: string; done?: boolean };
type Book = { positions: Entry[]; unfinished?: Seat[] };

/** This device's record of the trader's private positions (no secrets: each seat's key comes from the account). */
function pantheonBook(wallet: string) {
  const key = `pfe.pantheon.v1.99901.${wallet.toLowerCase()}`;
  return {
    load(): Book {
      try {
        const s = localStorage.getItem(key);
        return s ? (fromJson(s) as Book) : { positions: [] };
      } catch {
        return { positions: [] };
      }
    },
    save(b: Book) {
      try {
        localStorage.setItem(key, toJson(b));
      } catch {}
    },
  };
}

/** A fresh receive address and its sweep, for HYPE and for USDC (the SDK's own sweep doesn't list USDC). */
function receiveRouteUsdc(p: Private) {
  const next = fallbackFor(p.priv, p.address);
  return async () => {
    const address = await next();
    const n = Number(localStorage.getItem(`pfe.fallback.v1.99901.${p.address.toLowerCase()}`)) - 1;
    return { address, collect: async () => (await p.priv.collectReceived(n), await collectUsdc(p.priv as never, n)) };
  };
}

export function PantheonPage() {
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [p, setP] = useState<Private | null>(null);
  const [balUsdc, setBalUsdc] = useState<bigint | null>(null);
  const [balHype, setBalHype] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState<"" | "shield" | "withdraw">("");
  const [asset, setAsset] = useState<"USDC" | "HYPE">("USDC");
  const [moveAmt, setMoveAmt] = useState("");
  const [outTo, setOutTo] = useState("");
  const [markets, setMarkets] = useState<FeedMarket[]>([]);
  const [token, setToken] = useState<string>("");
  const [isLong, setIsLong] = useState(true);
  const [margin, setMargin] = useState("10");
  const [lev, setLev] = useState(2);
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [book, setBook] = useState<Book>({ positions: [] });
  const [views, setViews] = useState<Record<string, PositionView>>({});
  const [tab, setTab] = useState<"open" | "past">("open");

  const store = useMemo(() => (p ? pantheonBook(p.address) : null), [p]);
  const save = (f: (b: Book) => Book) => store && store.save(f(store.load()));

  // Pantheon's Elysium-token markets, from its own public feed, refreshed every 30 s
  useEffect(() => {
    let live = true;
    const load = () =>
      feedMarkets(PANTHEON_FEED)
        .then((m) => {
          if (!live) return;
          const list = m.filter((x) => !x.paused).sort((a, b) => roomUsd(b, true) + roomUsd(b, false) - roomUsd(a, true) - roomUsd(a, false));
          setMarkets(list);
          setToken((t) => t || list[0]?.token || "");
        })
        .catch((e) => console.warn("Pantheon markets:", e));
    load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  const m = markets.find((x) => x.token === token);
  useEffect(() => {
    if (m && lev > m.maxLeverage) setLev(m.maxLeverage);
  }, [m, lev]);

  const refresh = useCallback(async () => {
    if (!p || !store || !visible()) return;
    const [h, u] = await Promise.all([
      privateHype(p.core).catch(() => null),
      p.core.sync().then(() => p.core.ownNotes(USDC).reduce((a, n) => a + n.amount, 0n)).catch(() => null),
    ]);
    setBalHype(h);
    setBalUsdc(u);
    const b = store.load();
    setBook(b);
    const v: Record<string, PositionView> = {};
    for (const e of b.positions.filter((x) => !x.done)) {
      const got = await positionView(publicClient, e).catch(() => null);
      if (got) v[e.seat.account] = got;
    }
    setViews(v);
  }, [p, store]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = async (label: string, f: () => Promise<unknown>, after: "refresh" | "none" = "refresh") => {
    setBusy(true);
    setError("");
    setStatus(label);
    try {
      await f();
      if (after === "refresh") await refresh();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const connect = () =>
    run(
      "Connecting wallet",
      async () => {
        const w = wallet ?? (await connectWallet());
        setWallet(w);
        setStatus("Sign once to open your private account (no transaction, no gas)");
        const u = await unlockPrivate(w);
        setP(u);
        setStatus("");
        sweepFallbacks(u.priv, u.address).catch((e) => console.warn("fallback sweep:", e));
        // positions this device doesn't know (a new device, cleared storage): found again from the chain
        (async () => {
          const found = await recoverSeats(u.core, { labels: PANTHEON_SEAT_LABELS, receiveAddress: (n) => u.priv.receiveAddress(n) });
          const got = await recoverPantheon(publicClient, found, PANTHEON_FEED);
          const bk = pantheonBook(u.address);
          const b = bk.load();
          const feed = await feedMarkets(PANTHEON_FEED).catch(() => [] as FeedMarket[]);
          const fresh: Entry[] = [];
          for (const g of got.filter((x) => !b.positions.some((y) => y.seat.account === x.seat.account))) {
            const v = await positionView(publicClient, g).catch(() => null);
            const empty = v && (v.state === "closed" || v.state === "cancelled") && v.seatUsdc === 0n && v.seatHype === 0n && v.deferred === 0n && v.owed === 0n;
            fresh.push({ ...g, symbol: feed.find((f) => f.token === g.token)?.symbol ?? "?", done: !!empty });
          }
          if (fresh.length) {
            bk.save({ ...b, positions: [...b.positions, ...fresh] });
            const open = fresh.filter((x) => !x.done).length;
            if (open) setStatus(`Found ${open} position${open === 1 ? "" : "s"} of yours on chain.`);
            setBook(bk.load());
          }
          // a timed-out seat's USDC lands at its fallback: bring it back
          for (const s of found) await collectUsdc(u.priv as never, fallbackIndex(s.key.nullifier)).catch(() => 0n);
        })().catch((e) => console.warn("Pantheon recovery:", e));
      },
      "none",
    );
  const disconnect = () => (setP(null), setWallet(null), setBalHype(null), setBalUsdc(null), setBook({ positions: [] }), setViews({}), setSheet(""));

  // ── order ──────────────────────────────────────────────────────────────────
  const marginRaw = safe(() => parseUnits(margin || "0", 6), 0n);
  const size = Number(formatUnits(marginRaw, 6)) * lev;
  const room = m ? roomUsd(m, isLong) : 0;
  const gross = grossFor(marginRaw);
  const feeHype = grossFor(FEE_HYPE);
  const tpRaw = safe(() => (tp ? parseEther(tp) : 0n), -1n);
  const slRaw = safe(() => (sl ? parseEther(sl) : 0n), -1n);
  const last = m?.price ?? 0;
  const tpBad = tpRaw < 0n || (tpRaw > 0n && (isLong ? Number(tp) <= last : Number(tp) >= last));
  const slBad = slRaw < 0n || (slRaw > 0n && (isLong ? Number(sl) >= last : Number(sl) <= last));
  const problem = !m
    ? "Pick a market."
    : marginRaw < 1_000_000n
      ? "At least $1 of margin."
      : size > room
        ? `Pantheon has room for $${room.toFixed(0)} of ${isLong ? "longs" : "shorts"} on ${m.symbol} right now.`
        : tpBad
          ? `The take-profit must be ${isLong ? "above" : "below"} the price.`
          : slBad
            ? `The stop must be ${isLong ? "below" : "above"} the price.`
            : p && balUsdc !== null && balUsdc < gross
              ? "Not enough private USDC: shield some first."
              : p && balHype !== null && balHype < feeHype
                ? "Pantheon's fees are paid in HYPE: shield a little HYPE first."
                : "";
  const open = () =>
    run("Opening privately", async () => {
      const engine = await engineOf(publicClient);
      const live = await market(publicClient, engine, m!.token as Address);
      const pp = await openPrivately(
        p!.core,
        { token: m!.token as Address, isLong, collateral: marginRaw, leverage: lev, price: acceptable(live.price, isLong, 200), takeProfit: tpRaw > 0n ? tpRaw : 0n, stopLoss: slRaw > 0n ? slRaw : 0n },
        // the seat is recorded the moment it exists, so an open that fails later never strands its money
        { fallbackTo: fallbackOf(p!.priv), onSeat: (s: Seat) => save((b) => ({ ...b, unfinished: [...(b.unfinished ?? []), s] })) },
        setStatus,
      );
      save((b) => ({ ...b, positions: [...b.positions, { ...pp, symbol: m!.symbol }], unfinished: (b.unfinished ?? []).filter((x) => x.account !== pp.seat.account) }));
      setTab("open");
      setStatus(`Order sent from a fresh seat (${short(pp.seat.account)}). Pantheon's keeper fills it in a few seconds.`);
    });

  // ── positions ──────────────────────────────────────────────────────────────
  const close = (e: Entry) =>
    run(`Closing ${e.symbol}`, async () => {
      const live = await market(publicClient, e.engine, e.token);
      await closePrivately(p!.core, e, acceptable(live.price, !e.isLong, 200), setStatus);
      setStatus("Close sent. Pantheon's keeper fills it in a few seconds; then bring the money back.");
    });
  const cancel = (e: Entry) => run("Cancelling", async () => (await cancelPrivately(p!.core, e, setStatus), setStatus("Cancelled. Bring the margin back when you like.")));
  const settle = (e: Entry) =>
    run("Returning to your private balance", async () => {
      const r = await settlePrivately(p!.core, e, receiveRouteUsdc(p!), setStatus);
      save((b) => ({ ...b, positions: b.positions.map((x) => (x.seat.account === e.seat.account ? { ...x, done: true } : x)) }));
      setStatus(`${usd(r.usdc)} and ${hype(r.hype)} HYPE are back in your private balance.`);
    });

  const move = () =>
    run(sheet === "shield" ? "Shielding" : "Withdrawing", async () => {
      if (sheet === "shield") {
        if (asset === "HYPE") await p!.priv.shieldHype(wallet!, parseEther(moveAmt), setStatus);
        else await p!.core.shield(wallet!, USDC, parseUnits(moveAmt, 6), setStatus);
      } else if (asset === "HYPE") await p!.priv.unshieldHype(outTo as Address, parseEther(moveAmt), setStatus);
      else await p!.core.withdraw(USDC, outTo as Address, parseUnits(moveAmt, 6), setStatus);
      setSheet("");
      setStatus(sheet === "shield" ? "Shielded." : "Withdrawn.");
    });

  const ready = !!p;
  const live = book.positions.filter((x) => !x.done);
  const past = book.positions.filter((x) => x.done);
  const stateLabel = (v?: PositionView) =>
    !v ? "Reading…" : v.state === "pending" ? "Waiting for Pantheon's keeper" : v.state === "open" ? "Open" : v.state === "cancelled" ? `Cancelled${v.cancelReason ? ` (${v.cancelReason.replace(/_/g, " ")})` : ""}` : "Closed";

  return (
    <div className="wrap">
      <TopBar
        right={
          ready ? (
            <button className="btn wallet-btn" onClick={disconnect} title="Disconnect">
              <span className="dot" />
              {short(p!.address)}
            </button>
          ) : busy && wallet?.account ? (
            <button className="btn wallet-btn opening" disabled title="Connected. Opening your private account…">
              <span className="dot" />
              {short(wallet.account.address)}
              <span className="muted small">opening…</span>
            </button>
          ) : (
            <button className="btn primary" onClick={connect} disabled={busy}>
              Connect
            </button>
          )
        }
      />
      <a className="back" href="/" onClick={(e) => go(e, "/")}>
        ← All projects
      </a>
      <section className="hero" style={{ paddingTop: 22 }}>
        <div className="row" style={{ justifyContent: "flex-start", gap: 14 }}>
          <div className="logo" style={{ width: 52, height: 52, borderRadius: 14, overflow: "hidden" }}>
            <img src="/projects/pantheon/logo.svg" alt="Pantheon logo" style={{ width: 52 }} />
          </div>
          <div>
            <div className="eyebrow">Pantheon · private mode</div>
            <div className="muted small">Unofficial</div>
          </div>
        </div>
        <div className="links">
          <span>
            Pantheon: <a href="https://pantheonperps.com" target="_blank" rel="noreferrer">pantheonperps.com</a>
          </span>
          <span>
            Cloak: <a href="https://oncloak.xyz" target="_blank" rel="noreferrer">oncloak.xyz</a> · <a href="https://oncloak.xyz/docs" target="_blank" rel="noreferrer">docs</a>
          </span>
        </div>
        <h1 style={{ fontSize: "clamp(30px, 5vw, 46px)" }}>Trade Pantheon's perps, privately.</h1>
        <p className="lede">Every position opens from its own fresh address, paid from your private balance. Pantheon sees a new trader each time, never your wallet.</p>
      </section>

      <div className="notice">
        <b>Not run by Pantheon.</b> Independent and unofficial. Orders go to Pantheon's own engine under its rules, fees and limits (3× at most, small
        side caps while its pool is small). Your money sits in Gloam's shielded vault; Gloam keeps 0.5% when it leaves. <b>Privacy depends on how busy
        the vault is:</b> if you shield $500 and open $500 a minute later, the two are easy to match. Wait, and use round sizes. Verify the code:{" "}
        <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>.
      </div>

      <div className="layout">
        <div>
          <div className="panel play">
            <h2 style={{ margin: 0 }}>Open a position privately</h2>
            <label className="field">
              <span>Market</span>
              <select className="input" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Market">
                {markets.map((x) => (
                  <option key={x.token} value={x.token}>
                    {x.symbol} · ${px(x.price)} · room L ${roomUsd(x, true).toFixed(0)} / S ${roomUsd(x, false).toFixed(0)}
                  </option>
                ))}
              </select>
            </label>
            <div className="stepper">
              <span>Side</span>
              <span className="tabs">
                <button className={isLong ? "on" : ""} onClick={() => setIsLong(true)}>Long</button>
                <button className={!isLong ? "on" : ""} onClick={() => setIsLong(false)}>Short</button>
              </span>
            </div>
            <div className="swap-box">
              <div className="k">
                <span>Margin</span>
                <span>{ready && balUsdc !== null ? `Private ${usd(balUsdc)}` : ""}</span>
              </div>
              <div className="amt">
                <input value={margin} onChange={(e) => setMargin(e.target.value)} inputMode="decimal" placeholder="0" aria-label="Margin in USDC" />
                <span className="token-sel">USDC</span>
              </div>
            </div>
            <div className="stepper">
              <span>Leverage</span>
              <span className="chips">
                {Array.from({ length: m?.maxLeverage ?? 3 }, (_, i) => i + 1).map((v) => (
                  <button key={v} className={lev === v ? "on" : ""} onClick={() => setLev(v)}>
                    {v}×
                  </button>
                ))}
              </span>
            </div>
            <div className="sheet" style={{ marginTop: 8 }}>
              <input className="input" value={tp} onChange={(e) => setTp(e.target.value)} inputMode="decimal" placeholder="Take-profit price (optional)" aria-label="Take-profit" />
              <input className="input" value={sl} onChange={(e) => setSl(e.target.value)} inputMode="decimal" placeholder="Stop price (optional)" aria-label="Stop" />
            </div>
            <div className="summary">
              <div className="kv"><span>Price now</span><span>{m ? `$${px(m.price)}` : "—"}</span></div>
              <div className="kv"><span>Position size</span><span>{size > 0 ? `$${size.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : "—"}</span></div>
              <div className="kv"><span>Pantheon's trade fee</span><span>{size > 0 ? `about $${(size * 0.002).toFixed(2)}` : "—"}</span></div>
              <div className="kv"><span>Gas money for Pantheon's orders</span><span>{hype(feeHype)} HYPE, the rest comes back</span></div>
              <div className="kv total"><span>From your private balance</span><span>{marginRaw > 0n ? `${usd(gross)} + ${hype(feeHype)} HYPE` : "—"}</span></div>
            </div>
            {problem && marginRaw > 0n && <p className="err small">{problem}</p>}
            <button className="btn primary big" disabled={busy || (ready && !!problem)} onClick={ready ? open : connect} data-testid="open">
              {!ready ? "Connect" : busy ? "Working…" : `${isLong ? "Long" : "Short"} ${m?.symbol ?? ""} privately`}
            </button>
            <div className="seen-below">
              <div className="kv seen-row"><span>Others see</span><span>A fresh address opened a {lev}× {isLong ? "long" : "short"} on {m?.symbol ?? "this market"} with this margin.</span></div>
              <div className="kv seen-row"><span>Hidden</span><span>Your wallet, and your other positions.</span></div>
            </div>
          </div>
        </div>

        <div>
          <div className="panel">
            <div className="muted small">Private balance</div>
            <div className="row" style={{ marginTop: 4 }}>
              <span className="stat" data-testid="private-balance">
                {!ready ? "—" : balUsdc !== null ? usd(balUsdc) : <span className="shimmer" style={{ width: 120, height: 26 }} />}
                {ready && balHype !== null && <span className="muted small" style={{ marginLeft: 10 }}>+ {hype(balHype)} HYPE</span>}
              </span>
              <span style={{ display: "flex", gap: 8 }}>
                <button className={`btn ${sheet === "shield" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "shield" ? "" : "shield") : connect())}>
                  Shield
                </button>
                <button className={`btn ${sheet === "withdraw" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "withdraw" ? "" : "withdraw") : connect())}>
                  Withdraw
                </button>
              </span>
            </div>
            {ready && sheet && (
              <div className="sheet col">
                <span className="tabs">
                  <button className={asset === "USDC" ? "on" : ""} onClick={() => setAsset("USDC")}>USDC</button>
                  <button className={asset === "HYPE" ? "on" : ""} onClick={() => setAsset("HYPE")}>HYPE</button>
                </span>
                {sheet === "withdraw" && <input className="input" placeholder="0x… destination address" value={outTo} onChange={(e) => setOutTo(e.target.value.trim())} />}
                <div className="sheet" style={{ marginTop: 0 }}>
                  <input className="input" placeholder={`${asset} to ${sheet}`} value={moveAmt} onChange={(e) => setMoveAmt(e.target.value)} inputMode="decimal" />
                  <button className="btn primary" disabled={busy || !moveAmt || (sheet === "withdraw" && !isAddress(outTo))} onClick={move}>
                    {sheet === "shield" ? "Shield" : "Withdraw"}
                  </button>
                </div>
                {sheet === "shield" && <span className="muted small">Shielding is the one step your wallet sends. Positions need USDC for margin and a little HYPE for Pantheon's fees.</span>}
              </div>
            )}
          </div>

          <div className="panel">
            <div className="row">
              <h2 style={{ margin: 0 }}>Your positions</h2>
              <span className="tabs">
                <button className={tab === "open" ? "on" : ""} onClick={() => setTab("open")}>Live {live.length ? `(${live.length})` : ""}</button>
                <button className={tab === "past" ? "on" : ""} onClick={() => setTab("past")}>Done</button>
              </span>
            </div>
            {!ready ? (
              <p className="muted small">Connect to see your private positions. They're found again from the chain on any device.</p>
            ) : (tab === "open" ? live : past).length === 0 ? (
              <p className="muted small">{tab === "open" ? "No live positions." : "Nothing finished yet."}</p>
            ) : (
              (tab === "open" ? live : past).map((e) => {
                const v = views[e.seat.account];
                const back = v && (v.state === "closed" || v.state === "cancelled");
                return (
                  <div key={e.seat.account} className="summary" style={{ marginTop: 10 }} data-testid="position">
                    <div className="kv">
                      <span>
                        <b style={{ color: "var(--text)" }}>{e.symbol}</b> {e.isLong ? "long" : "short"} {e.leverage}×
                      </span>
                      <span>{e.done ? "Returned" : stateLabel(v)}</span>
                    </div>
                    <div className="kv"><span>Margin</span><span>{usd(v?.collateral ?? e.collateral)}</span></div>
                    {v?.state === "open" && (
                      <>
                        <div className="kv"><span>Size · entry</span><span>{usd(v.size!)} · ${px(v.entryPrice!)}</span></div>
                        <div className="kv"><span>Profit / loss</span><span className={v.pnl! < 0n ? "err" : ""}>{v.pnl! < 0n ? "−" : "+"}{usd(v.pnl! < 0n ? -v.pnl! : v.pnl!)}</span></div>
                      </>
                    )}
                    {back && <div className="kv"><span>Waiting in the seat</span><span>{usd(v!.seatUsdc + v!.deferred + v!.owed)} + {hype(v!.seatHype)} HYPE</span></div>}
                    <div className="kv">
                      <span>Seat</span>
                      <span>
                        <a href={EXPLORER + e.seat.account} target="_blank" rel="noreferrer">{short(e.seat.account)}</a> · {seatDaysLeft(e.seat)} days left
                      </span>
                    </div>
                    {!e.done && (
                      <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
                        {v?.state === "pending" && <button className="btn" disabled={busy} onClick={() => cancel(e)}>Cancel</button>}
                        {v?.state === "open" && <button className="btn" disabled={busy} onClick={() => close(e)}>Close</button>}
                        {back && <button className="btn primary" disabled={busy} onClick={() => settle(e)}>Bring it back</button>}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <div className="status" role="status" style={{ margin: "12px 0" }}>{error ? <span className="err">{error}</span> : status}</div>
      <Footer />
    </div>
  );
}

