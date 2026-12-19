/**
 * Private trading: buy and sell Montra and Ascend tokens from the private balance. Each holding sits in its own seat
 * (a fresh address only the private account controls), opened and run through our keeper. The trader sees a normal
 * swap screen, their holdings and how long each stays private; never a seat, a key or a rescue address.
 *
 * Its own page and its own package (@privacy-for-elysium/trade): nothing here touches launching, and launching
 * touches nothing here.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, isAddress, parseEther, parseUnits, type Address, type WalletClient } from "viem";
import { fromJson, toJson } from "@cloakely/sdk";
import {
  HYPE, KNTQ, PAY_ASSETS, TRADE_DAYS, TRADE_ROUTER, USDC, buyPrivately, bringHome, findMarket, positionView, quote, quoteHops, recoverPositions, keeperTipTo, rescueAfterTimeout, rollOver, routersOf, sellFromRescue,
  sellPrivately, type FoundPosition, type Market, type Position, type TradeAccount, type TradeSetup,
} from "@privacy-for-elysium/trade";
import { Footer, REPO, TopBar, go } from "../../pages/chrome";
import { KEEPER_TIP, KEEPER_TIP_TO, KEEPER_URL, connectWallet, publicClient, visible } from "../../wallet";
import { unlockPrivate, type Private } from "../../privacy";

const EXPLORER = "https://elysium.kinetiq.xyz/explorer/address/";
const ROUTER = (import.meta.env.VITE_TRADE_ROUTER as Address | undefined) ?? TRADE_ROUTER;
// the keeper's tip address comes from the keeper itself on unlock (keeperTipTo); no trade starts without it
let SETUP: TradeSetup | null = null;
const READY = !!ROUTER && !!KEEPER_URL;
async function setupTrading(): Promise<TradeSetup | null> {
  if (!ROUTER || !KEEPER_URL) return null;
  const address = await keeperTipTo(KEEPER_URL).catch(() => (KEEPER_TIP_TO && isAddress(KEEPER_TIP_TO) ? KEEPER_TIP_TO : null));
  return (SETUP = address ? { router: ROUTER, keeper: { address, tip: parseEther(KEEPER_TIP) } } : null);
}
const need = (): TradeSetup => {
  if (!SETUP) throw new Error("The keeper isn't answering, so trading is off for now.");
  return SETUP;
};
const ASSETS: { addr: Address; symbol: string; decimals: number }[] = [
  { addr: HYPE, symbol: "HYPE", decimals: 18 },
  { addr: KNTQ, symbol: "KNTQ", decimals: 18 },
  { addr: USDC, symbol: "USDC", decimals: 6 },
];
const DAY_CHOICES = [30, 90, 365, 730] as const;
const ROLL_WINDOW = 14 * 86_400; // offer the roll-over in the last two weeks
const lc = (a: string) => a.toLowerCase();
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
const amt = (v: bigint, decimals: number, d = 4) => {
  const s = Number(formatUnits(v, decimals));
  return s === 0 ? "0" : s < 10 ** -d ? `<${10 ** -d}` : s.toLocaleString(undefined, { maximumFractionDigits: d });
};
const day = (secs: number) => new Date(secs * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
const idOf = (p: Position) => p.seat.key.nullifier;

/** This device's list of holdings. A cache only: every holding is found again from the chain on connect. */
type Book = { positions: Position[] };
function tradeBook(wallet: string) {
  const key = `pfe.trade.v1.99901.${lc(wallet)}`;
  return {
    load(): Book {
      try {
        const s = localStorage.getItem(key);
        return s ? { positions: (fromJson(s) as Partial<Book>).positions ?? [] } : { positions: [] };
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

type View = { tokens: bigint; worth: bigint; privateUntil: number; idle: bigint };
type Flags = Pick<FoundPosition, "waiting" | "expired" | "rescued">;

export function TradePage() {
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [p, setP] = useState<Private | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [bals, setBals] = useState<Record<string, bigint> | null>(null);
  const [book, setBook] = useState<Book>({ positions: [] });
  const [views, setViews] = useState<Record<string, View>>({});
  const [flags, setFlags] = useState<Record<string, Flags>>({});
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [sheet, setSheet] = useState<"" | "shield" | "withdraw">("");
  const [asset, setAsset] = useState<Address>(HYPE);
  const [sheetAmt, setSheetAmt] = useState("");
  const [outTo, setOutTo] = useState("");

  // the market
  const [tokenIn, setTokenIn] = useState(() => new URLSearchParams(window.location.search).get("token") ?? "");
  const [market, setMarket] = useState<Market | null>(null);
  const [marketErr, setMarketErr] = useState("");
  const [amount, setAmount] = useState("");
  const [slip, setSlip] = useState(3);
  const [days, setDays] = useState<number>(TRADE_DAYS);
  const [expect, setExpect] = useState<bigint | null>(null);

  const acct = p ? (p.priv as unknown as TradeAccount) : null;
  const store = useMemo(() => (p ? tradeBook(p.address) : null), [p]);
  const save = (f: (b: Book) => Book) => {
    if (!store) return;
    store.save(f(store.load()));
    setBook(store.load());
  };

  // find the token's market as its address is typed: Montra first, then Ascend
  useEffect(() => {
    setMarket(null);
    setMarketErr("");
    setExpect(null);
    const t = tokenIn.trim();
    if (!t) return;
    if (!isAddress(t)) return setMarketErr("Paste the token's address (0x…).");
    let live = true;
    findMarket(publicClient, t as Address)
      .then((m) => live && setMarket(m))
      .catch((e) => (console.warn("market:", e), live && setMarketErr("Not a Montra or Ascend token that can be traded privately: only tokens paired with HYPE, KNTQ or USDC are.")));
    return () => {
      live = false;
    };
  }, [tokenIn]);

  let amountIn = 0n;
  try {
    amountIn = market && amount ? parseUnits(amount, market.payDecimals) : 0n;
  } catch {}
  useEffect(() => {
    setExpect(null);
    if (!market || amountIn === 0n) return;
    let live = true;
    // a price shows before the router is live too (straight from the pools)
    const t = setTimeout(() => (ROUTER ? quote(publicClient, ROUTER, market, "buy", amountIn) : quoteHops(publicClient, market.buy, amountIn)).then((q) => live && setExpect(q)).catch(() => live && setExpect(0n)), 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [market, amountIn]);

  const refresh = useCallback(async () => {
    if (!p || !store || !visible()) return;
    setNow(Math.floor(Date.now() / 1000));
    try {
      await p.core.sync();
      setBals(Object.fromEntries(PAY_ASSETS.map((a) => [lc(a), p.core.ownNotes(a).reduce((s, n) => s + n.amount, 0n)])));
    } catch (e) {
      console.warn("balance:", e);
    }
    const b = store.load();
    setBook(b);
    const got = await Promise.all(b.positions.map((x) => positionView(publicClient, x).then((v) => [idOf(x), v] as const).catch(() => null)));
    setViews((old) => ({ ...old, ...Object.fromEntries(got.filter((x) => !!x)) }));
  }, [p, store]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 30_000);
    return () => clearInterval(t);
  }, [refresh]);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    setStatus(label);
    try {
      await f();
      await refresh();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const connect = () =>
    run("Connecting wallet", async () => {
      const w = wallet ?? (await connectWallet());
      setWallet(w);
      setStatus("Sign once to open your private account (no transaction, no gas)");
      // trades go through our own keeper: Cloak's relay only serves Cloak's own seats
      const u = await unlockPrivate(w, KEEPER_URL);
      setP(u);
      setStatus("");
      if (!(await setupTrading())) return setStatus("The keeper isn't answering, so trading is off for now.");
      // holdings this device doesn't know (a new device, cleared storage): found again from the chain
      (async () => {
        const found = await recoverPositions(u.priv as unknown as TradeAccount, routersOf(need()), { logChunk: 5_000_000n });
        const bk = tradeBook(u.address);
        const b = bk.load();
        const known = new Set(b.positions.map(idOf));
        const fresh = found.filter((x) => !known.has(idOf(x)));
        bk.save({ positions: [...b.positions, ...fresh.map(({ seat, market }) => ({ seat, market }))] });
        setBook(bk.load());
        setFlags(Object.fromEntries(found.map((x) => [idOf(x), { waiting: x.waiting, expired: x.expired, rescued: x.rescued }])));
        if (fresh.length) setStatus(`Found ${fresh.length} holding${fresh.length === 1 ? "" : "s"} of yours on chain.`);
      })().catch((e) => console.warn("holding recovery:", e));
    });
  const disconnect = () => (setP(null), setWallet(null), setBals(null), setBook({ positions: [] }), setViews({}), setFlags({}), setSheet(""));

  const assetOf = (a: Address) => ASSETS.find((x) => lc(x.addr) === lc(a)) ?? ASSETS[0];
  const balOf = (a: Address) => bals?.[lc(a)] ?? 0n;
  const ready = !!p;

  // ── actions ────────────────────────────────────────────────────────────────
  const buy = () =>
    run(`Buying ${market!.symbol} privately`, async () => {
      const r = await buyPrivately(acct!, need(), market!, { amount: amountIn, slippageBps: slip * 100, days: days as never }, setStatus);
      save((b) => ({ positions: [...b.positions, r.position] }));
      setAmount("");
      setStatus(`Bought ${amt(r.got, market!.decimals)} ${market!.symbol}, privately.`);
    });
  const sell = (pos: Position, shareBps: number) =>
    run(`Selling ${pos.market.symbol}`, async () => {
      const r = await sellPrivately(acct!, need(), pos, { shareBps, slippageBps: slip * 100 }, setStatus);
      if (shareBps === 10_000) save((b) => ({ positions: b.positions.filter((x) => idOf(x) !== idOf(pos)) }));
      setStatus(`Sold for ${amt(r.got, pos.market.payDecimals)} ${pos.market.paySymbol}: it's in your private balance.`);
    });
  const finish = (pos: Position) =>
    run("Finishing the sale", async () => {
      await bringHome(acct!, pos, setStatus);
      const v = await positionView(publicClient, pos);
      if (v.tokens === 0n) save((b) => ({ positions: b.positions.filter((x) => idOf(x) !== idOf(pos)) }));
      setFlags((f) => ({ ...f, [idOf(pos)]: { ...f[idOf(pos)], waiting: false } }));
      setStatus("Done: it's in your private balance.");
    });
  const extend = (pos: Position) =>
    run(`Keeping ${pos.market.symbol} private longer`, async () => {
      const next = await rollOver(acct!, need(), pos, { days: days as never }, setStatus);
      save((b) => ({ positions: b.positions.map((x) => (idOf(x) === idOf(pos) ? next : x)) }));
      setStatus(`${pos.market.symbol} stays private until ${day(Number(next.seat.key.exitAfter))}.`);
    });
  const rescue = (pos: Position) =>
    run(`Selling ${pos.market.symbol}`, async () => {
      const f = flags[idOf(pos)];
      if (!f?.rescued) {
        setStatus("Moving the expired holding out");
        await rescueAfterTimeout(acct!, pos).catch((e) => {
          // someone may already have pushed it: carry on if the tokens are there
          console.warn("timeout exit:", e);
        });
      }
      await sellFromRescue(acct!, need(), pos, {}, setStatus);
      save((b) => ({ positions: b.positions.filter((x) => idOf(x) !== idOf(pos)) }));
      setStatus("Sold: it's in your private balance.");
    });
  const shield = () =>
    run(`Shielding ${assetOf(asset).symbol}`, async () => {
      const a = assetOf(asset);
      await p!.core.shield(wallet!, a.addr, parseUnits(sheetAmt || "0", a.decimals), setStatus);
      setSheet("");
      setStatus("Shielded.");
    });
  const withdraw = () =>
    run(`Withdrawing ${assetOf(asset).symbol}`, async () => {
      const a = assetOf(asset);
      await p!.core.withdraw(a.addr, outTo as Address, parseUnits(sheetAmt || "0", a.decimals), setStatus);
      setSheet("");
      setStatus("Withdrawn.");
    });

  const pay = market ? assetOf(market.pay) : null;
  const canBuy = ready && READY && !busy && !!market && amountIn > 0n && amountIn <= balOf(market.pay) && (expect ?? 0n) > 0n;
  const holdings = [...book.positions].reverse();

  return (
    <div className="wrap">
      <TopBar
        right={
          ready ? (
            <button className="btn wallet-btn" onClick={disconnect} title="Disconnect">
              <span className="dot" />
              {short(p!.address)}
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
        <div className="eyebrow">Montra · Ascend · private mode</div>
        <h1 style={{ fontSize: "clamp(30px, 5vw, 46px)" }}>Trade tokens, privately.</h1>
        <p className="lede">
          Buy and sell Montra and Ascend tokens from your private balance, paid in HYPE, KNTQ or USDC. Your wallet never trades: each
          holding sits at its own fresh address that only your private account controls, and sales go straight back to your private balance.
        </p>
      </section>

      <div className="notice">
        <b>Not run by Montra or Ascend.</b> Independent and unofficial. Trades go through an open, ownerless router to the launchpads' own
        pools. Only pairs Gloam's vault holds can be traded (HYPE, KNTQ, USDC), so every sale can come back into your private balance. Gloam
        keeps 0.5% of what leaves the vault. Verify the code: <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>.
      </div>
      {!READY && <p className="err small">Private trading opens once its router and keeper are live on Elysium.</p>}

      <div className="layout">
        <div>
          <div className="panel play">
            <h2 style={{ margin: 0 }}>Buy</h2>
            <label className="field">
              <span>Token address</span>
              <input className="input" value={tokenIn} onChange={(e) => setTokenIn(e.target.value.trim())} placeholder="0x… a Montra or Ascend token" />
            </label>
            {marketErr && <p className="err small">{marketErr}</p>}
            {market && (
              <p className="muted small">
                <b>{market.symbol}</b> on {market.pad === "montra" ? "Montra" : "Ascend"}, paid in {market.paySymbol}
                {market.buy.length > 1 ? " (through two pools)" : ""} ·{" "}
                <a href={EXPLORER + market.token} target="_blank" rel="noreferrer"><code>{short(market.token)}</code></a>
              </p>
            )}
            <div className="swap-box">
              <div className="k">
                <span>You pay</span>
                <span>{ready && pay ? `Private ${amt(balOf(pay.addr), pay.decimals)} ${pay.symbol}` : ""}</span>
              </div>
              <div className="amt">
                <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0" aria-label="Amount to pay" />
                <span className="token-sel" style={{ paddingLeft: 14 }}>{pay?.symbol ?? "—"}</span>
              </div>
            </div>
            <div className="swap-box">
              <div className="k"><span>You get about</span><span /></div>
              <div className="amt">
                <input readOnly value={expect !== null && market ? amt(expect, market.decimals) : ""} placeholder="0" aria-label="Tokens out" />
                <span className="token-sel" style={{ paddingLeft: 14 }}>{market?.symbol ?? "—"}</span>
              </div>
            </div>
            <div className="stepper">
              <span>Max slippage</span>
              <span className="chips">
                {[1, 3, 5, 10].map((v) => (
                  <button key={v} className={slip === v ? "on" : ""} onClick={() => setSlip(v)}>{v}%</button>
                ))}
              </span>
            </div>
            <div className="stepper">
              <span>Private until</span>
              <span className="chips">
                {DAY_CHOICES.map((v) => (
                  <button key={v} className={days === v ? "on" : ""} onClick={() => setDays(v)} style={{ padding: "0 10px" }}>
                    {v < 365 ? `${v}d` : `${v / 365}y`}
                  </button>
                ))}
              </span>
            </div>
            <p className="muted small" style={{ marginTop: 0 }}>
              Until {day(now + days * 86_400)} or so. Before then, keep it private longer with one click; or sell. Afterwards it can still be sold, privately.
            </p>
            {ready && market && amountIn > balOf(market.pay) && <p className="err small">Not enough {market.paySymbol} in your private balance: shield some first.</p>}
            {market && expect === 0n && <p className="err small">No quote for this amount: the pool may be too thin.</p>}
            <button className="btn primary big" disabled={busy || (ready && !canBuy)} onClick={ready ? buy : connect}>
              {!ready ? "Connect" : busy ? "Working…" : `Buy ${market?.symbol ?? "token"} privately`}
            </button>
            <div className="seen-below">
              <div className="kv seen-row"><span>Others see</span><span>A fresh address bought {market?.symbol ?? "the token"}, paid from Gloam's vault.</span></div>
              <div className="kv seen-row"><span>Hidden</span><span>Your wallet, and that the holding is yours.</span></div>
            </div>
          </div>
        </div>

        <div>
          <div className="panel">
            <div className="muted small">Private balance</div>
            <div style={{ display: "grid", gap: 4, marginTop: 6 }} data-testid="private-balance">
              {ASSETS.map((a) => (
                <div key={a.addr} className="kv">
                  <span>{a.symbol}</span>
                  <span>{!ready ? "—" : bals ? amt(balOf(a.addr), a.decimals) : <span className="shimmer" style={{ width: 80, height: 14 }} />}</span>
                </div>
              ))}
            </div>
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end", gap: 8 }}>
              <button className={`btn ${sheet === "shield" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "shield" ? "" : "shield") : connect())}>Shield</button>
              <button className={`btn ${sheet === "withdraw" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "withdraw" ? "" : "withdraw") : connect())}>Withdraw</button>
            </div>
            {ready && sheet && (
              <div className="sheet col">
                <span className="seg small">
                  {ASSETS.map((a) => (
                    <button key={a.addr} className={lc(asset) === lc(a.addr) ? "on" : ""} onClick={() => setAsset(a.addr)}>{a.symbol}</button>
                  ))}
                </span>
                {sheet === "withdraw" && <input className="input" placeholder="0x… destination address" value={outTo} onChange={(e) => setOutTo(e.target.value.trim())} />}
                <div className="sheet" style={{ marginTop: 0 }}>
                  <input className="input" placeholder={`${assetOf(asset).symbol} to ${sheet}`} value={sheetAmt} onChange={(e) => setSheetAmt(e.target.value)} inputMode="decimal" />
                  <button className="btn primary" disabled={busy || !sheetAmt || (sheet === "withdraw" && !isAddress(outTo))} onClick={sheet === "shield" ? shield : withdraw}>
                    {sheet === "shield" ? "Shield" : "Withdraw"}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="panel">
            <h2 style={{ marginTop: 0 }}>Your holdings{holdings.length ? ` · ${holdings.length}` : ""}</h2>
            {!ready && <p className="muted small">Connect to see your holdings. A new device finds them again from the chain.</p>}
            {ready && !holdings.length && <p className="muted small">None yet.</p>}
            {holdings.map((pos) => {
              const v = views[idOf(pos)];
              const f = flags[idOf(pos)];
              const m = pos.market;
              const until = Number(pos.seat.key.exitAfter);
              const expired = now > until || !!f?.expired;
              const soon = !expired && until - now < ROLL_WINDOW;
              const unfinished = !!f?.waiting || (!!v && v.tokens === 0n && v.idle > 0n);
              const named = m.symbol || "A sale";
              return (
                <div key={idOf(pos)} className="tk-mine" style={{ borderTop: "1px solid var(--line)", paddingTop: 10, marginTop: 10 }}>
                  <div className="kv">
                    <span><b style={{ color: "var(--text)" }}>{named}</b> <span className="muted small">{m.pad === "montra" ? "Montra" : "Ascend"}</span></span>
                    <span>{v ? (m.symbol ? `${amt(v.tokens, m.decimals)} ${m.symbol}` : "") : <span className="shimmer" style={{ width: 90, height: 14 }} />}</span>
                  </div>
                  {v && v.tokens > 0n && <div className="kv small"><span>Worth about</span><span>{amt(v.worth, m.payDecimals)} {m.paySymbol}</span></div>}
                  <div className="kv small">
                    <span>Private until</span>
                    <span className={expired || soon ? "err" : ""}>{day(until)}{expired ? " · ended" : soon ? " · soon" : ""}</span>
                  </div>
                  <div className="row" style={{ justifyContent: "flex-end", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                    {unfinished && <button className="btn small primary" disabled={busy || !READY} onClick={() => finish(pos)}>Finish sale</button>}
                    {!expired && v && v.tokens > 0n && (
                      <>
                        {soon && <button className="btn small primary" disabled={busy || !READY} onClick={() => extend(pos)}>Keep private longer</button>}
                        <button className="btn small" disabled={busy || !READY} onClick={() => sell(pos, 5_000)}>Sell half</button>
                        <button className="btn small" disabled={busy || !READY} onClick={() => sell(pos, 10_000)}>Sell all</button>
                      </>
                    )}
                    {expired && ((v?.tokens ?? 0n) > 0n || (f?.rescued ?? 0n) > 0n) && (
                      <button className="btn small primary" disabled={busy || !READY} onClick={() => rescue(pos)}>Sell privately</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="status" style={{ margin: "12px 0" }}>{error ? <span className="err">{error}</span> : status}</div>

      <div className="panel howto">
        <h2>How it works</h2>
        <ol>
          <li><b>Connect</b> and sign once. It opens your private account; no transaction, no gas.</li>
          <li><b>Shield</b> HYPE, KNTQ or USDC into your private balance, ideally well before you trade. This is the one public step.</li>
          <li><b>Buy.</b> What you pay leaves Gloam's vault straight to a fresh address made for this holding, which buys the token. Nothing links it to your wallet.</li>
          <li><b>Hold.</b> The holding stays there, private until the date shown. Before then, keep it private longer in one click.</li>
          <li><b>Sell.</b> The holding sells, and what it brings goes straight back into your private balance.</li>
          <li><b>If something stops half way,</b> "Finish sale" completes it. A holding past its date can still be sold privately.</li>
          <li><b>New device?</b> Connect with the same wallet: your holdings are found again from the chain.</li>
        </ol>
        <p className="muted small">
          Launching is separate: <a href="/montra" onClick={(e) => go(e, "/montra")}>launch on Montra privately</a>.
        </p>
      </div>
      <Footer />
    </div>
  );
}
