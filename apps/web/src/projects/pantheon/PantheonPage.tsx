import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatEther, formatUnits, isAddress, parseEther, parseUnits, type Address, type WalletClient } from "viem";
import { fromJson, toJson } from "@cloakely/sdk";
import { fallbackIndex, grossFor, recoverAllSeats, seatDaysLeft, type Seat } from "@privacy-for-elysium/eloscape";
import {
  FEE_HYPE, PANTHEON_SEAT_LABELS, USDC, acceptable, cancelPrivately, closePrivately, collectUsdc, engineOf, feedMarkets, keyOf, liquidationPrice, market, openPrivately, positionView, px18,
  recoverPantheon, roomOnChain, roomUsd, settlePrivately,
  type FeedMarket, type MarketRules, type PositionView, type PrivatePosition,
} from "@privacy-for-elysium/pantheon";
import { Footer, REPO, TopBar, go } from "../../pages/chrome";
import { OldBalance } from "../../pages/OldBalance";
import { connectWallet, publicClient, visible } from "../../wallet";
import { fallbackFor, fallbackOf, privateHype, sweepFallbacks, unlockPrivate, type Private } from "../../privacy";
import { Chart, type Line } from "./Chart";

const EXPLORER = "https://elysium.kinetiq.xyz/explorer/address/";
/** Pantheon's feed and chart, relayed by this site (api/pantheon/*.js): Pantheon's API sends no CORS headers. */
const PANTHEON_FEED = (import.meta.env.VITE_PANTHEON_FEED as string | undefined) ?? "/api/pantheon";
/** Pantheon's smallest trade. */
const MIN_USD = 5;
/** Pantheon's leverage outside market hours for stocks, indexes, commodities and FX (its rules page). */
const OFF_HOURS_FACTOR = 0.6;
const CLASSES = [
  ["all", "All"],
  ["elysium", "Elysium"],
  ["crypto", "Crypto"],
  ["stock", "Stocks"],
  ["index", "Indexes"],
  ["commodity", "Commodities"],
  ["fx", "FX"],
] as const;

const usd = (v: bigint, d = 2) => `$${Number(formatUnits(v, 6)).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const usdN = (n: number, d = 2) => `$${n.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const compact = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);
const hype = (v: bigint) => Number(formatEther(v)).toLocaleString(undefined, { maximumFractionDigits: 4 });
const px = (v: bigint | number) => {
  const n = typeof v === "bigint" ? Number(formatEther(v)) : v;
  return !n ? "—" : n >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 2 }) : n >= 1 ? n.toLocaleString(undefined, { maximumFractionDigits: 4 }) : n.toPrecision(4);
};
const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
const safe = <T,>(f: () => T, d: T): T => {
  try {
    return f();
  } catch {
    return d;
  }
};
const change = (m: FeedMarket) => (m.prevDayPx ? ((m.price - m.prevDayPx) / m.prevDayPx) * 100 : 0);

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

/** Pantheon's cap on what a trade can win: 9× the margin, and at most 3× its size on a long, its size on a short. */
const maxWin = (marginUsd: number, sizeUsd: number, isLong: boolean) => Math.max(0, Math.min(marginUsd * 9, sizeUsd * (isLong ? 3 : 1)));

/** The market picker: search, categories, price and 24 h change, like Pantheon's own list. */
function MarketPicker({ markets, value, onPick }: { markets: FeedMarket[]; value?: FeedMarket; onPick: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cls, setCls] = useState<string>("all");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  const list = markets
    .filter((m) => cls === "all" || m.cls === cls)
    .filter((m) => !q || `${m.symbol} ${m.name} ${m.key}`.toLowerCase().includes(q.toLowerCase()))
    .slice(0, 400);
  return (
    <div className="mkt-pick" ref={box}>
      <button onClick={() => setOpen(!open)} aria-haspopup="listbox" aria-expanded={open} data-testid="market-picker">
        {value ? value.symbol : "Markets"}
        <span className="muted small" style={{ fontWeight: 500 }}>{value ? value.name : ""}</span>
        <span className="caret">▾</span>
      </button>
      {open && (
        <div className="mkt-menu" role="listbox">
          <input className="input" autoFocus placeholder="Search a market" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search markets" style={{ marginTop: 0 }} />
          <span className="tabs" style={{ marginTop: 8 }}>
            {CLASSES.map(([k, label]) => (
              <button key={k} className={cls === k ? "on" : ""} onClick={() => setCls(k)}>
                {label}
              </button>
            ))}
          </span>
          <div className="mkt-list">
            {list.map((m) => (
              <button key={m.key} className={`mkt-row ${m.key === value?.key ? "on" : ""}`} onClick={() => (onPick(m.key), setOpen(false))} role="option" aria-selected={m.key === value?.key}>
                <span>
                  <b>{m.symbol}</b> <small>{m.name !== m.symbol ? m.name : ""}</small>
                </span>
                <span className="num">${px(m.price)}</span>
                <span className={`num ${change(m) >= 0 ? "up" : "down"}`}>{m.prevDayPx ? pct(change(m)) : ""}</span>
                <span className="num">
                  <small>{m.maxLeverage}×</small>
                </span>
              </button>
            ))}
            {!list.length && <p className="muted small">No market matches.</p>}
          </div>
        </div>
      )}
    </div>
  );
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
  const [key, setKey] = useState<string>(() => safe(() => localStorage.getItem("pfe.pantheon.market") ?? "", ""));
  const [isLong, setIsLong] = useState(true);
  const [kind, setKind] = useState<"market" | "limit">("market");
  const [limitPx, setLimitPx] = useState("");
  const [margin, setMargin] = useState("10");
  const [lev, setLev] = useState(2);
  const [tpOn, setTpOn] = useState(false);
  const [slOn, setSlOn] = useState(false);
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [slip, setSlip] = useState(200);
  const [rules, setRules] = useState<MarketRules | null>(null);
  const [room, setRoom] = useState<{ long: number; short: number; pool: number } | null>(null);
  const [book, setBook] = useState<Book>({ positions: [] });
  const [views, setViews] = useState<Record<string, PositionView>>({});
  const [tab, setTab] = useState<"open" | "past">("open");

  const store = useMemo(() => (p ? pantheonBook(p.address) : null), [p]);
  const save = (f: (b: Book) => Book) => store && store.save(f(store.load()));

  // every market in Pantheon's feed, refreshed every 15 s
  useEffect(() => {
    let live = true;
    const load = () =>
      feedMarkets(PANTHEON_FEED)
        .then((m) => {
          if (!live) return;
          const list = m.filter((x) => !x.paused);
          setMarkets(list);
          setKey((k) => (k && list.some((x) => x.key === k) ? k : (list.find((x) => x.cls === "elysium")?.key ?? list[0]?.key ?? "")));
        })
        .catch((e) => console.warn("Pantheon markets:", e));
    load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  const m = markets.find((x) => x.key === key);
  useEffect(() => {
    if (key) safe(() => localStorage.setItem("pfe.pantheon.market", key), undefined);
  }, [key]);

  // the market's rules and room, read from Pantheon's engine and pool
  useEffect(() => {
    if (!key) return;
    let live = true;
    setRules(null);
    setRoom(null);
    const load = async () => {
      const engine = await engineOf(publicClient);
      const [r, long, short] = await Promise.all([
        market(publicClient, engine, key, 1).then((x) => x.rules),
        roomOnChain(publicClient, engine, key, true),
        roomOnChain(publicClient, engine, key, false),
      ]);
      if (live) (setRules(r), setRoom({ long: long.side, short: short.side, pool: long.pool }));
    };
    load().catch((e) => console.warn("Pantheon market rules:", e));
    const t = setInterval(() => load().catch(() => {}), 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [key]);
  const maxLev = rules ? Math.max(1, Math.floor(rules.maxLeverage * (m?.offHours ? OFF_HOURS_FACTOR : 1))) : (m?.maxLeverage ?? 3);
  useEffect(() => {
    if (lev > maxLev) setLev(maxLev);
  }, [maxLev, lev]);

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
    const feed = await feedMarkets(PANTHEON_FEED).catch(() => [] as FeedMarket[]);
    const v: Record<string, PositionView> = {};
    for (const e of b.positions.filter((x) => !x.done)) {
      const got = await positionView(publicClient, e, feed.find((f) => f.key === keyOf(e))?.price).catch(() => null);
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
          const found = await recoverAllSeats(u.core, u.priv.legacy[0]?.core, { labels: PANTHEON_SEAT_LABELS, receiveAddress: (n) => u.priv.receiveAddress(n) });
          const got = await recoverPantheon(publicClient, found, PANTHEON_FEED);
          const bk = pantheonBook(u.address);
          const b = bk.load();
          const feed = await feedMarkets(PANTHEON_FEED).catch(() => [] as FeedMarket[]);
          const fresh: Entry[] = [];
          for (const g of got.filter((x) => !b.positions.some((y) => y.seat.account === x.seat.account))) {
            const f = feed.find((x) => x.key === keyOf(g));
            const v = await positionView(publicClient, g, f?.price).catch(() => null);
            const empty = v && (v.state === "closed" || v.state === "cancelled") && v.seatUsdc === 0n && v.seatHype === 0n && v.deferred === 0n && v.owed === 0n;
            fresh.push({ ...g, symbol: f?.symbol ?? "?", done: !!empty });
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

  // ── the order ticket ───────────────────────────────────────────────────────
  const last = m?.price ?? 0;
  const marginRaw = safe(() => parseUnits(margin || "0", 6), 0n);
  const marginUsd = Number(formatUnits(marginRaw, 6));
  const size = marginUsd * lev;
  const sideRoom = Math.min(room ? (isLong ? room.long : room.short) : Infinity, m ? roomUsd(m, isLong) : Infinity);
  const gross = grossFor(marginRaw);
  const feeHype = grossFor(FEE_HYPE);
  const limitN = Number(limitPx);
  const entry = kind === "limit" && limitN > 0 ? limitN : last * (isLong ? 1 + slip / 10_000 : 1 - slip / 10_000);
  const liq = rules && entry ? liquidationPrice(entry, isLong, lev, rules.maintenanceMarginBps, rules.tradeFeeBps) : 0;
  const tradeFee = rules ? (size * rules.tradeFeeBps) / 10_000 : 0;
  const hourly = rules ? (size * rules.borrowRatePerHour) / 100 / 10_000 : 0;
  const tpN = tpOn ? Number(tp) : 0, slN = slOn ? Number(sl) : 0;
  const tpBad = tpOn && (!(tpN > 0) || (isLong ? tpN <= entry : tpN >= entry));
  const slBad = slOn && (!(slN > 0) || (isLong ? slN >= entry || slN <= liq : slN <= entry || slN >= liq));
  const problem = !m
    ? "Pick a market."
    : marginUsd * lev < MIN_USD
      ? `Pantheon's smallest trade is $${MIN_USD} of size.`
      : size > sideRoom
        ? `Pantheon has room for $${Math.floor(sideRoom)} of ${isLong ? "longs" : "shorts"} on ${m.symbol} right now.`
        : kind === "limit" && !(limitN > 0)
          ? "Set the limit price."
          : tpBad
            ? `The take-profit must be ${isLong ? "above" : "below"} the entry.`
            : slBad
              ? `The stop must be between the entry and the liquidation price.`
              : p && balUsdc !== null && balUsdc < gross
                ? "Not enough private USDC: shield some first."
                : p && balHype !== null && balHype < feeHype
                  ? "Pantheon's fees are paid in HYPE: shield a little HYPE first."
                  : "";
  const open = () =>
    run("Opening privately", async () => {
      const engine = await engineOf(publicClient);
      const live = await market(publicClient, engine, m!.key, m!.price);
      const price = kind === "limit" ? px18(limitN) : acceptable(live.price, isLong, slip);
      const pp = await openPrivately(
        p!.core,
        { key: m!.key, feedPrice: m!.price, isLong, collateral: marginRaw, leverage: lev, price, limit: kind === "limit", takeProfit: tpOn ? px18(tpN) : 0n, stopLoss: slOn ? px18(slN) : 0n },
        // the seat is recorded the moment it exists, so an open that fails later never strands its money
        { fallbackTo: fallbackOf(p!.priv), onSeat: (s: Seat) => save((b) => ({ ...b, unfinished: [...(b.unfinished ?? []), s] })) },
        setStatus,
      );
      save((b) => ({ ...b, positions: [...b.positions, { ...pp, symbol: m!.symbol }], unfinished: (b.unfinished ?? []).filter((x) => x.account !== pp.seat.account) }));
      setTab("open");
      setStatus(`Order sent from a fresh seat (${short(pp.seat.account)}). Pantheon's keeper fills it in a few seconds.`);
    });

  // ── positions ──────────────────────────────────────────────────────────────
  const priceOf = (e: Entry) => markets.find((x) => x.key === keyOf(e))?.price;
  const close = (e: Entry) =>
    run(`Closing ${e.symbol}`, async () => {
      const live = await market(publicClient, e.engine, keyOf(e), priceOf(e));
      await closePrivately(p!.core, e, acceptable(live.price, !e.isLong, slip), setStatus);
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

  // lines on the chart: this market's open positions (entry, liquidation), and the ticket's take-profit and stop
  const lines: Line[] = useMemo(() => {
    const out: Line[] = [];
    for (const e of live.filter((x) => keyOf(x) === key)) {
      const v = views[e.seat.account];
      if (v?.state !== "open" || !v.entryPrice || !rules) continue;
      const en = Number(formatEther(v.entryPrice));
      out.push({ price: en, label: `${e.isLong ? "Long" : "Short"} ${e.leverage}×`, kind: "entry" });
      out.push({ price: liquidationPrice(en, e.isLong, e.leverage, rules.maintenanceMarginBps, rules.tradeFeeBps), label: "Liquidation", kind: "liq" });
    }
    if (tpOn && tpN > 0) out.push({ price: tpN, label: "Take-profit", kind: "tp" });
    if (slOn && slN > 0) out.push({ price: slN, label: "Stop", kind: "sl" });
    return out;
  }, [live, views, key, rules, tpOn, tpN, slOn, slN]);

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
            Pantheon: <a href="https://pantheonperps.com" target="_blank" rel="noreferrer">pantheonperps.com</a> ·{" "}
            <a href="https://x.com/pantheonperps" target="_blank" rel="noreferrer">@pantheonperps</a>
          </span>
          <span>
            Cloak: <a href="https://oncloak.xyz" target="_blank" rel="noreferrer">oncloak.xyz</a> · <a href="https://oncloak.xyz/docs" target="_blank" rel="noreferrer">docs</a>
          </span>
        </div>
        <h1 style={{ fontSize: "clamp(30px, 5vw, 46px)" }}>Trade Pantheon's perps, privately.</h1>
        <p className="lede">
          Elysium coins, crypto, stocks, indexes, commodities and FX. Every position opens from its own fresh address, paid from your private balance:
          Pantheon sees a new trader each time, never your wallet.
        </p>
      </section>

      {p && <OldBalance priv={p.priv} onMoved={refresh} />}
      <div className="notice">
        <b>Not run by Pantheon.</b> Independent and unofficial. Orders go to Pantheon's own engine under its rules, fees and limits. Your money sits in
        Gloam's shielded vault; Gloam keeps 0.5% when it leaves. <b>Privacy depends on how busy the vault is:</b> if you shield $500 and open $500 a
        minute later, the two are easy to match. Wait, and use round sizes. Verify the code: <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>.
      </div>

      <div className="mkt-bar">
        <MarketPicker markets={markets} value={m} onPick={setKey} />
        <div>
          <div className="stat-k">Price</div>
          <div className="stat-v" data-testid="price">{m ? `$${px(m.price)}` : "…"}</div>
        </div>
        <div>
          <div className="stat-k">24h</div>
          <div className={`stat-v ${m && change(m) >= 0 ? "up" : "down"}`}>{m?.prevDayPx ? pct(change(m)) : "—"}</div>
        </div>
        {m?.cls === "elysium" ? (
          <>
            <div>
              <div className="stat-k">Market cap</div>
              <div className="stat-v">{m.marketCapUsd ? compact(m.marketCapUsd) : "—"}</div>
            </div>
            <div>
              <div className="stat-k">Pool depth</div>
              <div className="stat-v">{m.depthUsd ? compact(m.depthUsd) : "—"}</div>
            </div>
          </>
        ) : (
          <>
            <div>
              <div className="stat-k">24h volume (Hyperliquid)</div>
              <div className="stat-v">{m?.dayVolumeUsd ? compact(m.dayVolumeUsd) : "—"}</div>
            </div>
            <div>
              <div className="stat-k">Open interest (Hyperliquid)</div>
              <div className="stat-v">{m?.openInterestUsd ? compact(m.openInterestUsd) : "—"}</div>
            </div>
          </>
        )}
        <div>
          <div className="stat-k">Most leverage</div>
          <div className="stat-v">{maxLev}×{m?.offHours ? " (off hours)" : ""}</div>
        </div>
        <div>
          <div className="stat-k">Room long / short</div>
          <div className="stat-v" data-testid="room">{room ? `${compact(Math.min(room.long, m ? roomUsd(m, true) : Infinity))} / ${compact(Math.min(room.short, m ? roomUsd(m, false) : Infinity))}` : "…"}</div>
        </div>
        <div>
          <div className="stat-k">Pantheon's pool</div>
          <div className="stat-v">{room ? compact(room.pool) : "…"}</div>
        </div>
      </div>

      <div className="layout">
        <div>
          {key && (
            <Chart
              market={key}
              feed={PANTHEON_FEED}
              lines={lines}
              source={m?.cls === "elysium" ? "Prices from its pool on Elysium, through Pantheon." : "Hyperliquid prices, through Pantheon."}
            />
          )}

          <div className="panel" style={{ marginTop: 16 }}>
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
                const en = v?.entryPrice ? Number(formatEther(v.entryPrice)) : 0;
                const mm = markets.find((x) => x.key === keyOf(e));
                return (
                  <div key={e.seat.account} className="summary" style={{ marginTop: 10 }} data-testid="position">
                    <div className="kv">
                      <span>
                        <button className="ilink" style={{ border: 0, background: "none", padding: 0, cursor: "pointer" }} onClick={() => setKey(keyOf(e))}>
                          <b style={{ color: "var(--text)" }}>{e.symbol}</b>
                        </button>{" "}
                        <span className={e.isLong ? "up" : "down"}>{e.isLong ? "long" : "short"}</span> {e.leverage}×
                      </span>
                      <span>{e.done ? "Returned" : stateLabel(v)}</span>
                    </div>
                    <div className="kv"><span>Margin</span><span>{usd(v?.collateral ?? e.collateral)}</span></div>
                    {v?.state === "open" && (
                      <>
                        <div className="kv"><span>Size · entry · now</span><span>{usd(v.size!)} · ${px(v.entryPrice!)} · ${px(mm?.price ?? 0)}</span></div>
                        {rules && keyOf(e) === key && <div className="kv"><span>Liquidation (about)</span><span>${px(liquidationPrice(en, e.isLong, e.leverage, rules.maintenanceMarginBps, rules.tradeFeeBps))}</span></div>}
                        {v.pnl !== undefined && (
                          <div className="kv"><span>Profit / loss</span><span className={v.pnl < 0n ? "down" : "up"}>{v.pnl < 0n ? "−" : "+"}{usd(v.pnl < 0n ? -v.pnl : v.pnl)}</span></div>
                        )}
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
                        {v?.state === "pending" && (() => {
                          const wait = v.cancellableAt ? Math.max(0, Math.ceil(v.cancellableAt - Date.now() / 1000)) : 0;
                          return wait > 0 ? (
                            <span className="muted small" title="Pantheon lets you cancel an order once it has waited 30 seconds unfilled">Cancel possible in {wait}s</span>
                          ) : (
                            <button className="btn" disabled={busy} onClick={() => cancel(e)}>Cancel</button>
                          );
                        })()}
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

        <div>
          <div className="panel play">
            <div className="side-tabs">
              <button className={`long ${isLong ? "on" : ""}`} onClick={() => setIsLong(true)}>Long</button>
              <button className={`short ${!isLong ? "on" : ""}`} onClick={() => setIsLong(false)}>Short</button>
            </div>
            <div className="stepper">
              <span>Order</span>
              <span className="seg">
                <button className={kind === "market" ? "on" : ""} onClick={() => setKind("market")}>Market</button>
                <button className={kind === "limit" ? "on" : ""} onClick={() => setKind("limit")}>Limit</button>
              </span>
            </div>
            {kind === "limit" && (
              <label className="field">
                <span>Limit price</span>
                <input className="input" value={limitPx} onChange={(e) => setLimitPx(e.target.value)} inputMode="decimal" placeholder={m ? px(m.price) : "0"} aria-label="Limit price" />
              </label>
            )}
            <div className="swap-box">
              <div className="k">
                <span>Margin</span>
                <span>{ready && balUsdc !== null ? `Private ${usd(balUsdc)}` : `$${MIN_USD} of size at least`}</span>
              </div>
              <div className="amt">
                <input value={margin} onChange={(e) => setMargin(e.target.value)} inputMode="decimal" placeholder="0" aria-label="Margin in USDC" />
                <span className="token-sel">USDC</span>
              </div>
            </div>
            <div className="field">
              <span>Leverage</span>
              <div className="lev">
                <input className="input" style={{ marginTop: 0 }} value={`${lev}×`} readOnly aria-label="Leverage" />
                <input type="range" min={1} max={maxLev} step={1} value={lev} onChange={(e) => setLev(Number(e.target.value))} aria-label="Leverage slider" />
              </div>
              <span className="chips" style={{ marginTop: 8 }}>
                {Array.from({ length: maxLev }, (_, i) => i + 1).map((v) => (
                  <button key={v} className={lev === v ? "on" : ""} onClick={() => setLev(v)}>
                    {v}×
                  </button>
                ))}
              </span>
            </div>
            <div className="trig">
              <span className="seg">
                <button className={!tpOn ? "on" : ""} onClick={() => setTpOn(false)}>None</button>
                <button className={tpOn ? "on" : ""} onClick={() => setTpOn(true)}>Take-profit</button>
              </span>
              {tpOn && <input className="input" style={{ marginTop: 0 }} value={tp} onChange={(e) => setTp(e.target.value)} inputMode="decimal" placeholder="Price" aria-label="Take-profit" />}
            </div>
            <div className="trig">
              <span className="seg">
                <button className={!slOn ? "on" : ""} onClick={() => setSlOn(false)}>None</button>
                <button className={slOn ? "on" : ""} onClick={() => setSlOn(true)}>Stop loss</button>
              </span>
              {slOn && <input className="input" style={{ marginTop: 0 }} value={sl} onChange={(e) => setSl(e.target.value)} inputMode="decimal" placeholder="Price" aria-label="Stop" />}
            </div>
            {kind === "market" && (
              <div className="stepper">
                <span>Slippage</span>
                <span className="chips">
                  {[50, 100, 200, 500].map((v) => (
                    <button key={v} className={slip === v ? "on" : ""} onClick={() => setSlip(v)}>
                      {v / 100}%
                    </button>
                  ))}
                </span>
              </div>
            )}
            <div className="summary">
              <div className="kv"><span>{kind === "limit" ? "Fills at" : `You'd ${isLong ? "buy" : "sell"} at worst`}</span><span>{entry ? `$${px(entry)}` : "—"}</span></div>
              <div className="kv"><span>Trade size</span><span>{size > 0 ? usdN(size) : "—"}</span></div>
              <div className="kv"><span>Liquidation price (about)</span><span>{liq > 0 ? `$${px(liq)}` : "—"}</span></div>
              <div className="kv"><span>Pantheon's fee, to open and again to close</span><span>{size > 0 && rules ? `${usdN(tradeFee, 3)} each (${rules.tradeFeeBps / 100}%)` : "—"}</span></div>
              <div className="kv"><span>Hourly fee while open</span><span>{size > 0 && rules ? usdN(hourly, 4) : "—"}</span></div>
              <div className="kv"><span>Most it can win</span><span>{size > 0 ? usdN(maxWin(marginUsd, size, isLong)) : "—"}</span></div>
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

          <div className="panel limits">
            <h2 style={{ margin: 0, fontSize: 18 }}>{m?.symbol ?? "This market"}'s limits</h2>
            <div className="kv"><span>Most leverage</span><span>{rules ? `${rules.maxLeverage}×${m?.offHours ? `, ${maxLev}× outside market hours` : ""}` : "…"}</span></div>
            <div className="kv"><span>Fee to open, and again to close</span><span>{rules ? `${rules.tradeFeeBps / 100}%` : "…"}</span></div>
            <div className="kv"><span>Hourly fee while open</span><span>{rules ? `${(rules.borrowRatePerHour / 100 / 100).toFixed(4)}%` : "…"}</span></div>
            <div className="kv"><span>Closes on its own at</span><span>{rules ? `${rules.maintenanceMarginBps / 100}% of size left as margin` : "…"}</span></div>
            <div className="kv"><span>Smallest trade</span><span>${MIN_USD}</span></div>
            <div className="kv"><span>Most a trade can win</span><span>9× its margin, at most 3× its size on a long, its size on a short</span></div>
            <div className="kv"><span>Payouts</span><span>Up to 10% of Pantheon's pool a day; the rest the next day</span></div>
          </div>
        </div>
      </div>

      <div className="status" role="status" style={{ margin: "12px 0" }}>{error ? <span className="err">{error}</span> : status}</div>
      <Footer />
    </div>
  );
}
