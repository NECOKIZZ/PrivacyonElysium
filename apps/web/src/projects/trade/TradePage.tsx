/**
 * Private trading from one trading account (docs/SPEC-TRADE.md). The account is a plain address made from the private
 * account's own keys, the same on every device. Add funds moves standard pieces from the private balance into it;
 * every buy and sale after that is one ordinary transaction from it, with no proof, relay or keeper; Cash out shields
 * what it holds back into the private balance. Its trades can be linked to each other; they can't be linked to the
 * wallet.
 *
 * Its own page and its own package (@privacy-for-elysium/trade): nothing here touches launching, and launching
 * touches nothing here.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, isAddress, parseEther, parseUnits, type Address, type WalletClient } from "viem";
import {
  GAS_RESERVE, HYPE, KNTQ, NeedsFunds, PAY_ASSETS, TRADE_ROUTER, USDC, balanceOf, balancesOf, buyPrivately, cashOut, findMarket, finishCashOut, fundTradingAccount,
  planFunding, quote, quoteHops, recoverTradingAll, sellPrivately, suggestNewAccount, tradingAccount, worthOf,
  type AccountView, type Balances, type FundingPlan, type Holding, type Market, type TradeAccount, type TradeSetup, type Waiting,
} from "@privacy-for-elysium/trade";
import { Footer, REPO, TopBar, go } from "../../pages/chrome";
import { KEEPER_URL, RELAY_URL, connectWallet, publicClient, visible } from "../../wallet";
import { unlockPrivate, type Private } from "../../privacy";

const EXPLORER = "https://elysium.kinetiq.xyz/explorer/address/";
const ROUTER = (import.meta.env.VITE_TRADE_ROUTER as Address | undefined) ?? TRADE_ROUTER;
const ASSETS: { addr: Address; symbol: string; decimals: number }[] = [
  { addr: HYPE, symbol: "HYPE", decimals: 18 },
  { addr: KNTQ, symbol: "KNTQ", decimals: 18 },
  { addr: USDC, symbol: "USDC", decimals: 6 },
];
const lc = (a: string) => a.toLowerCase();
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));
const amt = (v: bigint, decimals: number, d = 4) => {
  const s = Number(formatUnits(v, decimals));
  return s === 0 ? "0" : s < 10 ** -d ? `<${10 ** -d}` : s.toLocaleString(undefined, { maximumFractionDigits: d });
};
const assetOf = (a: Address) => ASSETS.find((x) => lc(x.addr) === lc(a)) ?? ASSETS[0];

/** The one-time warning, once per wallet on this device. */
const seenKey = (w: string) => `pfe.trade.account.seen.v1.${lc(w)}`;
const seen = (w: string) => {
  try {
    return localStorage.getItem(seenKey(w)) === "1";
  } catch {
    return false;
  }
};

/** Where the trader last dismissed the "start a new account" suggestion (trade count), per wallet and account. */
const dismissKey = (w: string, i: number) => `pfe.trade.newaccount.dismissed.v1.${lc(w)}.${i}`;
const dismissedAt = (w: string, i: number) => {
  try {
    return Number(localStorage.getItem(dismissKey(w, i)) ?? "0") || 0;
  } catch {
    return 0;
  }
};

type Row = Holding & { worth: bigint };
type Sheet = "" | "fund" | "cashout" | "shield" | "withdraw" | "newaccount";

export function TradePage() {
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [p, setP] = useState<Private | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [warn, setWarn] = useState(false);
  const [priv, setPriv] = useState<Record<string, bigint> | null>(null);
  const [acctBal, setAcctBal] = useState<Balances | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [waiting, setWaiting] = useState<Waiting[]>([]);
  const [sheet, setSheet] = useState<Sheet>("");
  const [asset, setAsset] = useState<Address>(HYPE);
  const [sheetAmt, setSheetAmt] = useState("");
  const [outTo, setOutTo] = useState("");
  const [plan, setPlan] = useState<FundingPlan | null>(null);
  // every account of this wallet, from the chain; `fresh` is a new account being started (it counts once funded)
  const [current, setCurrent] = useState(0);
  const [nextIdx, setNextIdx] = useState(0);
  const [fresh, setFresh] = useState<number | null>(null);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [hideHint, setHideHint] = useState(0);

  // the market
  const [tokenIn, setTokenIn] = useState(() => new URLSearchParams(window.location.search).get("token") ?? "");
  const [market, setMarket] = useState<Market | null>(null);
  const [marketErr, setMarketErr] = useState("");
  const [amount, setAmount] = useState("");
  const [slip, setSlip] = useState(3);
  const [expect, setExpect] = useState<bigint | null>(null);
  const [short_, setShort] = useState<NeedsFunds | null>(null);

  const acct = p ? (p.priv as unknown as TradeAccount) : null;
  const active = fresh ?? current;
  const setup = useMemo<TradeSetup | null>(() => (p && ROUTER ? { router: ROUTER, owner: p.address as Address, index: active } : null), [p, active]);
  const ta = useMemo(() => (acct ? tradingAccount(acct, active) : null), [acct, active]);
  const view = accounts.find((a) => a.index === active);
  const older = accounts.filter((a) => a.index !== active && !a.empty);

  // find the token's market as its address is typed, Montra first, then Ascend
  useEffect(() => {
    setMarket(null);
    setMarketErr("");
    setExpect(null);
    setShort(null);
    const t = tokenIn.trim();
    if (!t) return;
    if (!isAddress(t)) return setMarketErr("Paste the token's address (0x…).");
    let live = true;
    findMarket(publicClient, t as Address)
      .then((m) => live && setMarket(m))
      .catch((e) => (console.warn("market:", e), live && setMarketErr("Not a Montra or Ascend token that can be traded privately. Only tokens paired with HYPE, KNTQ or USDC are.")));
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
    setShort(null);
    if (!market || amountIn === 0n) return;
    let live = true;
    const t = setTimeout(() => (ROUTER ? quote(publicClient, ROUTER, market, "buy", amountIn) : quoteHops(publicClient, market.buy, amountIn)).then((q) => live && setExpect(q)).catch(() => live && setExpect(0n)), 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [market, amountIn]);

  const refresh = useCallback(async () => {
    if (!p || !ta || !visible()) return;
    try {
      await p.core.sync();
      setPriv(Object.fromEntries(PAY_ASSETS.map((a) => [lc(a), p.core.ownNotes(a).reduce((s, n) => s + n.amount, 0n)])));
      setAcctBal(await balancesOf(publicClient, ta.address));
    } catch (e) {
      console.warn("balance:", e);
    }
  }, [p, ta]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 30_000);
    return () => clearInterval(t);
  }, [refresh]);

  // every account, its holdings and any unfinished cash-out, always from the chain (a new device sees the same)
  const findAll = useCallback(async () => {
    if (!acct || !setup) return;
    const r = await recoverTradingAll(acct, setup);
    setCurrent(r.current);
    setNextIdx(r.next);
    setAccounts(r.accounts);
    // a new account that got funded is now the current one
    setFresh((f) => (f !== null && f <= r.current ? null : f));
    const mine = r.accounts.find((a) => a.index === (fresh ?? r.current));
    setAcctBal(mine?.balances ?? null);
    setWaiting(mine?.waiting ?? []);
    setRows(await Promise.all((mine?.holdings ?? []).map(async (h) => ({ ...h, worth: await worthOf(publicClient, h) }))));
  }, [acct, setup, fresh]);
  useEffect(() => {
    findAll().catch((e) => console.warn("holdings:", e));
  }, [findAll]);

  const run = async (label: string, f: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    setStatus(label);
    try {
      await f();
      await refresh();
      await findAll().catch(() => {});
    } catch (e) {
      if (e instanceof NeedsFunds) setShort(e);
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
      // funding and cash-outs need a relay (ours if set, else Cloak's). Trading itself needs none.
      const u = await unlockPrivate(w, KEEPER_URL ?? RELAY_URL);
      setP(u);
      setStatus("");
      if (!seen(u.address)) setWarn(true);
    });
  const disconnect = () => (
    setP(null), setWallet(null), setPriv(null), setAcctBal(null), setRows([]), setWaiting([]), setSheet(""), setPlan(null), setAccounts([]), setFresh(null), setCurrent(0)
  );
  const okWarning = () => {
    try {
      localStorage.setItem(seenKey(p!.address), "1");
    } catch {}
    setWarn(false);
  };

  const ready = !!p && !!setup;
  const privOf = (a: Address) => priv?.[lc(a)] ?? 0n;
  const accOf = (a: Address) => (acctBal ? balanceOf(acctBal, a) : 0n);

  // ── actions ────────────────────────────────────────────────────────────────
  const prepareFunding = (a: Address, want: bigint) =>
    run("Working out the pieces", async () => {
      setPlan(await planFunding(acct!, a, want));
      setStatus("");
    });
  const fund = (pl: FundingPlan) =>
    run(`Adding ${assetOf(pl.asset).symbol}`, async () => {
      await fundTradingAccount(acct!, pl, {}, setStatus);
      setPlan(null);
      setSheet("");
      setShort(null);
      setStatus("Added. Your trading balance is ready.");
    });
  const buy = () =>
    run(`Buying ${market!.symbol}`, async () => {
      const r = await buyPrivately(acct!, setup!, market!, { amount: amountIn, slippageBps: slip * 100 }, setStatus);
      setAmount("");
      setStatus(`Bought ${amt(r.got, market!.decimals)} ${market!.symbol}.`);
    });
  const fundThenBuy = (n: NeedsFunds) =>
    run(`Adding ${assetOf(n.asset).symbol}`, async () => {
      const pl = await planFunding(acct!, n.asset, n.short);
      await fundTradingAccount(acct!, pl, {}, setStatus);
      setShort(null);
      const r = await buyPrivately(acct!, setup!, market!, { amount: amountIn, slippageBps: slip * 100 }, setStatus);
      setAmount("");
      setStatus(`Bought ${amt(r.got, market!.decimals)} ${market!.symbol}.`);
    });
  const sell = (h: Row, shareBps: number) =>
    run(`Selling ${h.market.symbol}`, async () => {
      const r = await sellPrivately(acct!, setup!, h.market, { shareBps, slippageBps: slip * 100 }, setStatus);
      setStatus(`Sold for ${amt(r.got, h.market.payDecimals)} ${h.market.paySymbol}. It's in your trading balance.`);
    });
  const doCashOut = (a: Address, all: boolean) =>
    run(`Cashing out ${assetOf(a).symbol}`, async () => {
      const x = assetOf(a);
      const r = await cashOut(acct!, a, all ? { all: true, index: active } : { amount: parseUnits(sheetAmt || "0", x.decimals), index: active }, setStatus);
      setSheet("");
      setSheetAmt("");
      setStatus(`${amt(r.sent, x.decimals)} ${x.symbol} is back in your private balance.`);
    });
  const finish = (index = active) =>
    run("Finishing the cash out", async () => {
      const left = await finishCashOut(acct!, index, setStatus);
      setStatus(left.length ? "Part of it is still waiting. Try again in a little while." : "Done. It's in your private balance.");
    });
  // older accounts: sell what they still hold, and cash everything out (never into the new account)
  const sellOld = (a: AccountView, h: Holding) =>
    run(`Selling ${h.market.symbol} from account ${a.index + 1}`, async () => {
      const r = await sellPrivately(acct!, { ...setup!, index: a.index }, h.market, { slippageBps: slip * 100 }, setStatus);
      setStatus(`Sold for ${amt(r.got, h.market.payDecimals)} ${h.market.paySymbol}. Cash it out to your private balance next.`);
    });
  const cashOutOld = (a: AccountView) =>
    run(`Cashing out account ${a.index + 1}`, async () => {
      for (const x of ASSETS.filter((x) => x.addr !== HYPE)) if (balanceOf(a.balances, x.addr) > 0n) await cashOut(acct!, x.addr, { all: true, index: a.index }, setStatus);
      if (a.balances.hype > parseEther("0.0005")) await cashOut(acct!, HYPE, { all: true, index: a.index }, setStatus);
      setStatus(`Account ${a.index + 1} is cashed out to your private balance.`);
    });
  const startNew = () => {
    setFresh(nextIdx);
    setAcctBal(null);
    setRows([]);
    setWaiting([]);
    setPlan(null);
    setSheet("fund");
    setStatus(`Account ${nextIdx + 1} is ready. It starts once you add funds.`);
  };
  const dismissHint = () => {
    try {
      localStorage.setItem(dismissKey(p!.address, active), String(view?.trades ?? 0));
    } catch {}
    setHideHint((n) => n + 1);
  };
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
  const shortBy = market && ready ? amountIn - accOf(market.pay) + (lc(market.pay) === lc(HYPE) ? GAS_RESERVE / 2n : 0n) : 0n;
  const canBuy = ready && !busy && !!market && amountIn > 0n && (expect ?? 0n) > 0n;
  const fundAmt = (() => {
    try {
      return sheetAmt ? parseUnits(sheetAmt, assetOf(asset).decimals) : 0n;
    } catch {
      return 0n;
    }
  })();

  return (
    <div className="wrap">
      <TopBar
        right={
          p ? (
            <button className="btn wallet-btn" onClick={disconnect} title="Disconnect">
              <span className="dot" />
              {short(p.address)}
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
          Add funds from your private balance to your trading account, then buy and sell Montra and Ascend tokens in one click each. Cash
          out whenever you like, straight back into your private balance.
        </p>
      </section>

      <div className="notice">
        <b>Your trades can be linked to each other. Your wallet is not shown.</b> Not run by Montra or Ascend. Trades go through an
        open, ownerless router to the launchpads' own pools. Only pairs Gloam's vault holds can be traded (HYPE, KNTQ, USDC). Gloam keeps
        0.5% of what leaves the vault. Verify the code on <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>.
      </div>
      {!ROUTER && <p className="err small">Private trading opens once its router is live on Elysium.</p>}

      {warn && (
        <div className="panel" role="dialog" aria-label="Before you trade">
          <h2 style={{ marginTop: 0 }}>Before you trade</h2>
          <p>
            Your trades come from one trading account. Anyone can see that account's trades, balance and history, and link them to each
            other. Nobody can see that it is yours, and nothing links it to your wallet.
          </p>
          <p className="muted small">
            Adding a round amount ahead of time is more private than adding the exact cost of one trade. Your trading account is made from
            your private account, so any device finds it again with the same wallet.
          </p>
          <button className="btn primary" onClick={okWarning}>I understand</button>
        </div>
      )}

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
                <span>{ready && pay ? `Trading ${amt(accOf(pay.addr), pay.decimals)} ${pay.symbol}` : ""}</span>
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
            {market && expect === 0n && <p className="err small">No quote for this amount. The pool may be too thin.</p>}
            {short_ || (ready && market && shortBy > 0n) ? (
              <button
                className="btn primary big"
                disabled={busy || !canBuy}
                onClick={() => fundThenBuy(short_ ?? new NeedsFunds(market!.pay, shortBy, ""))}
              >
                {busy ? "Working…" : `Add funds and buy`}
              </button>
            ) : (
              <button className="btn primary big" disabled={busy || (ready && !canBuy)} onClick={ready ? buy : connect}>
                {!ready ? "Connect" : busy ? "Working…" : `Buy ${market?.symbol ?? "token"}`}
              </button>
            )}
            <div className="seen-below">
              <div className="kv seen-row"><span>Others see</span><span>One account's trades, balance and history.</span></div>
              <div className="kv seen-row"><span>Hidden</span><span>Which wallet it belongs to.</span></div>
            </div>
          </div>
        </div>

        <div>
          <div className="panel">
            <div className="kv">
              <span className="muted small">Trading balance{ready ? ` · account ${active + 1}` : ""}{fresh !== null ? " (new)" : ""}</span>
              <span className="muted small">{view ? `${view.trades} trade${view.trades === 1 ? "" : "s"}` : ""}</span>
            </div>
            <div style={{ display: "grid", gap: 4, marginTop: 6 }} data-testid="trading-balance">
              {ASSETS.map((a) => (
                <div key={a.addr} className="kv">
                  <span>{a.symbol}</span>
                  <span>{!ready ? "—" : acctBal ? amt(accOf(a.addr), a.decimals) : <span className="shimmer" style={{ width: 80, height: 14 }} />}</span>
                </div>
              ))}
            </div>
            {ta && (
              <p className="muted small" style={{ marginBottom: 0 }}>
                Trading account <a href={EXPLORER + ta.address} target="_blank" rel="noreferrer"><code>{short(ta.address)}</code></a>
              </p>
            )}
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end", gap: 8 }}>
              <button className={`btn ${sheet === "fund" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? (setPlan(null), setSheet(sheet === "fund" ? "" : "fund")) : connect())}>Add funds</button>
              <button className={`btn ${sheet === "cashout" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "cashout" ? "" : "cashout") : connect())}>Cash out</button>
            </div>
            {ready && (sheet === "fund" || sheet === "cashout") && (
              <div className="sheet col">
                <span className="seg small">
                  {ASSETS.map((a) => (
                    <button key={a.addr} className={lc(asset) === lc(a.addr) ? "on" : ""} onClick={() => (setAsset(a.addr), setPlan(null))}>{a.symbol}</button>
                  ))}
                </span>
                {sheet === "fund" && <p className="muted small" style={{ margin: 0 }}>Adding a round amount ahead of time is more private than adding the exact cost of one trade.</p>}
                <div className="sheet" style={{ marginTop: 0 }}>
                  <input className="input" placeholder={`${assetOf(asset).symbol} amount`} value={sheetAmt} onChange={(e) => (setSheetAmt(e.target.value), setPlan(null))} inputMode="decimal" />
                  {sheet === "fund" ? (
                    <button className="btn primary" disabled={busy || fundAmt === 0n} onClick={() => prepareFunding(asset, fundAmt)}>Next</button>
                  ) : (
                    <button className="btn primary" disabled={busy || fundAmt === 0n} onClick={() => doCashOut(asset, false)}>Cash out</button>
                  )}
                </div>
                {sheet === "cashout" && (
                  <button className="btn small" disabled={busy || accOf(asset) === 0n} onClick={() => doCashOut(asset, true)}>
                    Cash out all {assetOf(asset).symbol}{lc(asset) === lc(HYPE) ? " (gas included)" : ""}
                  </button>
                )}
                {sheet === "fund" && plan && (
                  <div className="col" style={{ gap: 4 }}>
                    <div className="kv small"><span>Adds</span><span>{plan.pieces.map((x) => amt(x.amount, assetOf(x.asset).decimals)).join(" + ")} {assetOf(plan.asset).symbol}{plan.gas ? ` and ${amt(plan.gas, 18)} HYPE for gas` : ""}</span></div>
                    <div className="kv small"><span>From your private balance</span><span>{plan.cost.map((c) => `${amt(c.amount, assetOf(c.asset).decimals)} ${assetOf(c.asset).symbol}`).join(" and ")}</span></div>
                    <p className="muted small" style={{ margin: 0 }}>Rounded up to standard sizes, so the pieces look like everyone else's.</p>
                    <button className="btn primary" disabled={busy} onClick={() => fund(plan)}>Add funds</button>
                  </div>
                )}
              </div>
            )}
            {ready && fresh === null && view && suggestNewAccount(view.trades, dismissedAt(p!.address, active)) && hideHint >= 0 && (
              <div className="col" style={{ marginTop: 10, gap: 6 }} data-testid="new-account-hint">
                <span className="small">
                  This account has made {view.trades} trades. Starting a new account keeps your older trades separate from new ones.
                  {view.empty ? " It's empty now, the best moment to change." : ""}
                </span>
                <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                  <button className="btn small" disabled={busy} onClick={dismissHint}>Not now</button>
                  <button className="btn small primary" disabled={busy} onClick={() => setSheet("newaccount")}>Start a new account</button>
                </div>
              </div>
            )}
            {ready && fresh === null && view && view.trades > 0 && !suggestNewAccount(view.trades, dismissedAt(p!.address, active)) && (
              <div className="row" style={{ marginTop: 8, justifyContent: "flex-end" }}>
                <button className="btn small" disabled={busy} onClick={() => setSheet(sheet === "newaccount" ? "" : "newaccount")}>Start a new account</button>
              </div>
            )}
            {ready && sheet === "newaccount" && (
              <div className="sheet col" data-testid="new-account-sheet">
                <p className="small" style={{ margin: 0 }}>
                  A new account starts with no history. Nothing moves straight from this account to the new one, because that would link
                  them. Tokens you hold stay here until you sell them. Cash out here, and add funds to the new account later.
                </p>
                <p className="muted small" style={{ margin: 0 }}>
                  Waiting a while, and adding a different round amount, keeps your two accounts apart. Adding funds costs Gloam's 0.5% again,
                  plus a little HYPE for gas.
                </p>
                <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                  <button className="btn small" onClick={() => setSheet("")}>Cancel</button>
                  <button className="btn small primary" disabled={busy} onClick={startNew}>Start account {nextIdx + 1}</button>
                </div>
              </div>
            )}
            {ready && waiting.length > 0 && (
              <div className="row" style={{ marginTop: 10, justifyContent: "space-between", gap: 8 }}>
                <span className="small">A cash out of {waiting.map((w) => `${amt(w.amount, assetOf(w.asset).decimals)} ${assetOf(w.asset).symbol}`).join(" and ")} didn't finish.</span>
                <button className="btn small primary" disabled={busy} onClick={() => finish()}>Finish cash out</button>
              </div>
            )}
          </div>

          <div className="panel">
            <h2 style={{ marginTop: 0 }}>Your holdings{rows.length ? ` · ${rows.length}` : ""}</h2>
            {!ready && <p className="muted small">Connect to see your holdings. A new device finds them again from the chain.</p>}
            {ready && !rows.length && <p className="muted small">None yet.</p>}
            {rows.map((h) => (
              <div key={h.market.token} className="tk-mine" style={{ borderTop: "1px solid var(--line)", paddingTop: 10, marginTop: 10 }}>
                <div className="kv">
                  <span><b style={{ color: "var(--text)" }}>{h.market.symbol}</b> <span className="muted small">{h.market.pad === "montra" ? "Montra" : "Ascend"}</span></span>
                  <span>{amt(h.tokens, h.market.decimals)} {h.market.symbol}</span>
                </div>
                {h.worth > 0n && <div className="kv small"><span>Worth about</span><span>{amt(h.worth, h.market.payDecimals)} {h.market.paySymbol}</span></div>}
                <div className="row" style={{ justifyContent: "flex-end", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                  <button className="btn small" disabled={busy || !h.known} onClick={() => sell(h, 5_000)}>Sell half</button>
                  <button className="btn small" disabled={busy || !h.known} onClick={() => sell(h, 10_000)}>Sell all</button>
                </div>
              </div>
            ))}
          </div>

          {ready && older.length > 0 && (
            <div className="panel" data-testid="older-accounts">
              <h2 style={{ marginTop: 0 }}>Older accounts</h2>
              <p className="muted small" style={{ marginTop: 0 }}>Sell what's left and cash out. New trades come from account {active + 1}.</p>
              {older.map((a) => (
                <div key={a.index} style={{ borderTop: "1px solid var(--line)", paddingTop: 10, marginTop: 10 }}>
                  <div className="kv">
                    <span><b style={{ color: "var(--text)" }}>Account {a.index + 1}</b> <span className="muted small">{a.trades} trades</span></span>
                    <span className="small">
                      {ASSETS.filter((x) => balanceOf(a.balances, x.addr) > 0n).map((x) => `${amt(balanceOf(a.balances, x.addr), x.decimals)} ${x.symbol}`).join(" and ") || "No money"}
                    </span>
                  </div>
                  {a.holdings.filter((h) => h.tokens > 0n).map((h) => (
                    <div key={h.market.token} className="kv small" style={{ marginTop: 6 }}>
                      <span>{amt(h.tokens, h.market.decimals)} {h.market.symbol}</span>
                      <button className="btn small" disabled={busy || !h.known} onClick={() => sellOld(a, h)}>Sell all</button>
                    </div>
                  ))}
                  <div className="row" style={{ justifyContent: "flex-end", gap: 6, marginTop: 8 }}>
                    {a.waiting.length > 0 && <button className="btn small primary" disabled={busy} onClick={() => finish(a.index)}>Finish cash out</button>}
                    <button
                      className="btn small"
                      disabled={busy || (a.balances.hype <= parseEther("0.0005") && a.balances.usdc === 0n && a.balances.kntq === 0n)}
                      onClick={() => cashOutOld(a)}
                    >
                      Cash out everything
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="panel">
            <div className="muted small">Private balance</div>
            <div style={{ display: "grid", gap: 4, marginTop: 6 }} data-testid="private-balance">
              {ASSETS.map((a) => (
                <div key={a.addr} className="kv">
                  <span>{a.symbol}</span>
                  <span>{!ready ? "—" : priv ? amt(privOf(a.addr), a.decimals) : <span className="shimmer" style={{ width: 80, height: 14 }} />}</span>
                </div>
              ))}
            </div>
            <div className="row" style={{ marginTop: 10, justifyContent: "flex-end", gap: 8 }}>
              <button className={`btn ${sheet === "shield" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "shield" ? "" : "shield") : connect())}>Shield</button>
              <button className={`btn ${sheet === "withdraw" ? "primary" : ""}`} disabled={busy} onClick={() => (ready ? setSheet(sheet === "withdraw" ? "" : "withdraw") : connect())}>Withdraw</button>
            </div>
            {ready && (sheet === "shield" || sheet === "withdraw") && (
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
        </div>
      </div>

      <div className="status" style={{ margin: "12px 0" }}>{error ? <span className="err">{error}</span> : status}</div>

      <div className="panel howto">
        <h2>How it works</h2>
        <ol>
          <li><b>Connect</b> and sign once. It opens your private account. No transaction, no gas.</li>
          <li><b>Shield</b> HYPE, KNTQ or USDC into your private balance, ideally well before you trade. This is the one step your wallet takes.</li>
          <li><b>Add funds.</b> Standard pieces move from Gloam's vault to your trading account, with a little HYPE for gas.</li>
          <li><b>Buy and sell</b> in one transaction each. What you buy and what sales bring stay in your trading balance.</li>
          <li><b>Cash out</b> whenever you like. It goes back into your private balance.</li>
          <li><b>If a cash out stops half way,</b> "Finish cash out" completes it.</li>
          <li><b>New account.</b> After a while, start a fresh trading account with no history. The old one keeps its tokens until you sell them there.</li>
          <li><b>New device?</b> Connect with the same wallet. Your trading accounts and holdings are found again from the chain.</li>
        </ol>
        <p className="muted small">
          Launching is separate. <a href="/montra" onClick={(e) => go(e, "/montra")}>Launch on Montra privately</a>.
        </p>
      </div>
      <Footer />
    </div>
  );
}
