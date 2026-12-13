import { useCallback, useEffect, useMemo, useState } from "react";
import { formatEther, formatUnits, parseUnits, type WalletClient } from "viem";
import {
  DISCLOSURE, HYPERFLOW_SITE, MAX_TOP_UP, NO_WITHDRAW, USDC, accountLabel, aiIdentity, fundIdentity, hyperflowConfig, identityView, openApiKey, piecesOf, sealApiKey, sweepBack, topUp,
  type HyperflowConfig, type IdentityView,
} from "@privacy-for-elysium/hyperflow";
import { collectUsdc } from "@privacy-for-elysium/pantheon";
import { Footer, REPO, TopBar, go } from "../../pages/chrome";
import { OldBalance } from "../../pages/OldBalance";
import { CHAIN, RPC_URL, connectWallet, publicClient, visible } from "../../wallet";
import { fallbackFor, privateHype, sweepFallbacks, unlockPrivate, type Private } from "../../privacy";

const EXPLORER = "https://elysium.kinetiq.xyz/explorer/address/";
const TX = "https://elysium.kinetiq.xyz/explorer/tx/";
const AMOUNTS = [5, 10, 25, 50];
const WAITS: [number, string][] = [
  [0, "Now"],
  [10, "In 10 min"],
  [60, "In 1 hour"],
  [180, "In 3 hours"],
];

const usd = (v: bigint) => `$${Number(formatUnits(v, 6)).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const hype = (v: bigint) => Number(formatEther(v)).toLocaleString(undefined, { maximumFractionDigits: 5 });
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

/** This device's choices for the HyperFlow page: which identity, and its API key sealed under the private account. */
function prefs(address: string) {
  const key = `pfe.hyperflow.v1.99901.${address.toLowerCase()}`;
  type P = { index: number; sealed: Record<number, string> };
  return {
    load(): P {
      try {
        return { index: 0, sealed: {}, ...(JSON.parse(localStorage.getItem(key) ?? "{}") as Partial<P>) };
      } catch {
        return { index: 0, sealed: {} };
      }
    },
    save(p: P) {
      try {
        localStorage.setItem(key, JSON.stringify(p));
      } catch {}
    },
  };
}

/** A fresh receive address and its sweep, for HYPE and USDC. */
function receiveRoute(p: Private) {
  const next = fallbackFor(p.priv, p.address);
  return async () => {
    const address = await next();
    const n = Number(localStorage.getItem(`pfe.fallback.v1.99901.${p.address.toLowerCase()}`)) - 1;
    return { address, collect: async () => (await p.priv.collectReceived(n), await collectUsdc(p.priv as never, n)) };
  };
}

export function HyperflowPage() {
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [p, setP] = useState<Private | null>(null);
  const [cfg, setCfg] = useState<HyperflowConfig | null>(null);
  const [balUsdc, setBalUsdc] = useState<bigint | null>(null);
  const [balHype, setBalHype] = useState<bigint | null>(null);
  const [index, setIndex] = useState(0);
  const [view, setView] = useState<IdentityView | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [fundAmt, setFundAmt] = useState(10);
  const [buyAmt, setBuyAmt] = useState("");
  const [wait, setWait] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [apiKeyIn, setApiKeyIn] = useState("");
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [shieldAmt, setShieldAmt] = useState("");
  const [lastTx, setLastTx] = useState<string>("");

  const ready = !!p;
  const id = useMemo(() => (p ? aiIdentity(p.core, index) : null), [p, index]);
  const store = useMemo(() => (p ? prefs(p.address) : null), [p]);

  useEffect(() => {
    hyperflowConfig().then(setCfg).catch((e) => setError(msg(e)));
  }, []);

  const refresh = useCallback(async () => {
    if (!p || !id || !cfg || !visible()) return;
    const [h, u, v] = await Promise.all([
      privateHype(p.core).catch(() => null),
      p.core.sync().then(() => p.core.ownNotes(USDC).reduce((a, n) => a + n.amount, 0n)).catch(() => null),
      identityView(publicClient, cfg.payment, id.address).catch(() => null),
    ]);
    setBalHype(h);
    setBalUsdc(u);
    setView(v);
  }, [p, id, cfg]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);

  // the sealed API key for this identity, opened on this device
  useEffect(() => {
    setApiKey(null);
    if (!p || !id || !store) return;
    const sealed = store.load().sealed[id.index];
    if (sealed) openApiKey(p.core, id, sealed).then(setApiKey).catch(() => setApiKey(null));
  }, [p, id, store]);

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
      const u = await unlockPrivate(w);
      setP(u);
      setIndex(prefs(u.address).load().index);
      setStatus("");
      sweepFallbacks(u.priv, u.address).catch((e) => console.warn("fallback sweep:", e));
    });
  const disconnect = () => (setP(null), setWallet(null), setView(null), setBalUsdc(null), setBalHype(null), setApiKey(null), setShowKey(false));

  const pickIdentity = (i: number) => {
    if (!store) return;
    store.save({ ...store.load(), index: i });
    setIndex(i);
    setShowKey(false);
    setView(null);
  };

  const shield = () =>
    run("Adding USDC to your private balance", async () => {
      await p!.core.shield(wallet!, USDC, parseUnits(shieldAmt, 6), setStatus);
      setShieldAmt("");
      setStatus("Added. Wait a while before funding an identity: a deposit and a payment close together are easy to match.");
    });

  const fund = () =>
    run(`Sending ${usd(BigInt(fundAmt) * 1_000_000n)} to your AI identity`, async () => {
      const r = await fundIdentity(p!.core, id!, BigInt(fundAmt) * 1_000_000n, {}, setStatus);
      setStatus(`Your AI identity got ${r.pieces.map((x) => usd(x)).join(" + ")}${r.gas ? " and a little HYPE for gas" : ""}.`);
    });

  const buyAmount = (() => {
    try {
      const a = parseUnits(buyAmt || "0", 6);
      return a > 0n ? a : null;
    } catch {
      return null;
    }
  })();

  const buy = () => {
    setConfirm(false);
    run("Buying credits", async () => {
      if (wait > 0) {
        const until = Date.now() + wait * 60_000;
        while (Date.now() < until) {
          setStatus(`Buying in ${Math.ceil((until - Date.now()) / 60_000)} min. Keep this tab open.`);
          await new Promise((r) => setTimeout(r, 5_000));
        }
      }
      const r = await topUp(publicClient, CHAIN, RPC_URL, id!, cfg!, view!.accountId!, buyAmount!, setStatus);
      setLastTx(r.tx);
      setBuyAmt("");
      setStatus(`HyperFlow credited ${formatUnits(r.credit, 6)} credits.`);
    });
  };

  const sweep = () =>
    run("Bringing the identity's leftovers back", async () => {
      const r = await sweepBack(publicClient, CHAIN, RPC_URL, id!, receiveRoute(p!), setStatus);
      setStatus(`Back in your private balance: ${usd(r.usdc)} and ${hype(r.hype)} HYPE.`);
    });

  const saveKey = () =>
    run("Saving your API key on this device", async () => {
      const sealed = await sealApiKey(p!.core, id!, apiKeyIn.trim());
      const s = store!.load();
      store!.save({ ...s, sealed: { ...s.sealed, [id!.index]: sealed } });
      setApiKey(apiKeyIn.trim());
      setApiKeyIn("");
      setStatus("Saved, encrypted under your private account. It never leaves this device.");
    });

  const accountKnown = !!view?.accountId;
  const canBuy = ready && accountKnown && !!buyAmount && buyAmount <= MAX_TOP_UP && !!view && buyAmount <= view.usdc && view.hype > 0n;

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
        <div className="row" style={{ justifyContent: "flex-start", gap: 14 }}>
          <div className="logo" style={{ width: 52, height: 52, borderRadius: 14, overflow: "hidden" }}>
            <img src="/projects/hyperflow/logo.svg" alt="HyperFlow HI" style={{ width: 52 }} />
          </div>
          <div>
            <div className="eyebrow">HyperFlow HI · private pay</div>
            <div className="muted small">Unofficial</div>
          </div>
        </div>
        <div className="links">
          <span>
            HyperFlow: <a href={HYPERFLOW_SITE} target="_blank" rel="noreferrer">hi.hyperflow.fun</a>
          </span>
          <span>
            Cloak: <a href="https://oncloak.xyz" target="_blank" rel="noreferrer">oncloak.xyz</a>
          </span>
        </div>
        <h1 style={{ fontSize: "clamp(30px, 5vw, 46px)" }}>Pay for AI without your wallet or your name on it.</h1>
        <p className="lede">
          HyperFlow sells one API key for many AI labs, paid in USDC on Elysium. Here, a fresh AI identity made from your private account pays for the
          credits with money from your private balance. HyperFlow sees the identity, never your wallet, your email or your name.
        </p>
      </section>

      {p && <OldBalance priv={p.priv} onMoved={refresh} />}
      <div className="notice">
        <b>{DISCLOSURE}</b> Your IP is visible to HyperFlow too; use a VPN or Tor if that matters. <b>Not run by HyperFlow.</b> Independent and
        unofficial. {NO_WITHDRAW} HyperFlow's payment contract can be changed by a single key, so this page caps a top-up at {usd(MAX_TOP_UP)}. Your
        money sits in Gloam's shielded vault; Gloam keeps 0.5% when it leaves. Code: <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>.
      </div>

      {(status || error) && (
        <div className={error ? "err" : "status"} style={{ marginTop: 12 }} data-testid="status">
          {error || status}
          {lastTx && !error && (
            <>
              {" "}
              <a href={TX + lastTx} target="_blank" rel="noreferrer">
                view
              </a>
            </>
          )}
        </div>
      )}

      <div className="layout">
        <div>
          <div className="panel">
            <h2 style={{ marginTop: 0 }}>Your AI identity</h2>
            {!ready || !id ? (
              <p className="muted small">Connect to make your AI identity. It's made on your device from your private account: the same wallet gets it back on any device.</p>
            ) : (
              <>
                <div className="kv">
                  <span>Identity {id.index + 1}</span>
                  <span>
                    <a href={EXPLORER + id.address} target="_blank" rel="noreferrer" data-testid="identity">
                      {short(id.address)}
                    </a>
                  </span>
                </div>
                <div className="kv"><span>Holds</span><span>{view ? `${usd(view.usdc)} · ${hype(view.hype)} HYPE` : "…"}</span></div>
                <div className="kv"><span>HyperFlow account</span><span>{view?.accountId ? accountLabel(view.accountId) : "not yet (step 2)"}</span></div>
                <div className="kv"><span>Credits bought</span><span>{view ? `${formatUnits(view.credited, 6)} (${view.purchases.length} purchase${view.purchases.length === 1 ? "" : "s"})` : "…"}</span></div>
                <div className="row" style={{ justifyContent: "flex-start", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                  {id.index > 0 && <button className="btn" disabled={busy} onClick={() => pickIdentity(id.index - 1)}>← Identity {id.index}</button>}
                  <button className="btn" disabled={busy} onClick={() => pickIdentity(id.index + 1)} title="One identity per purpose: every top-up to one account is linked by it">
                    New identity
                  </button>
                  {view && (view.usdc > 0n || view.hype > 0n) && (
                    <button className="btn" disabled={busy} onClick={sweep}>Bring leftovers back</button>
                  )}
                </div>
                <p className="muted small" style={{ marginBottom: 0 }}>
                  One identity per purpose. Every top-up to one HyperFlow account is linked on chain by that account; a new identity starts clean.
                </p>
              </>
            )}
          </div>

          <div className="panel" style={{ marginTop: 16 }}>
            <h2 style={{ marginTop: 0 }}>2 · Sign in on HyperFlow with the identity (once)</h2>
            <ol className="muted small" style={{ paddingLeft: 18 }}>
              <li>Import the identity's key into a separate wallet (a new browser profile is best), never the one you use everywhere.</li>
              <li>
                On <a href={HYPERFLOW_SITE} target="_blank" rel="noreferrer">hi.hyperflow.fun</a>, sign in with that wallet. Not with email.
              </li>
              <li>Make an API key there, and buy your first credits on HyperFlow's own page, paying from the identity.</li>
              <li>Come back: this page finds the account from that purchase, and later top-ups happen here.</li>
            </ol>
            {ready && id && (
              showKey ? (
                <div className="summary" data-testid="identity-key">
                  <div className="muted small">Identity {id.index + 1} key. Anyone with it can spend what the identity holds. It's not your wallet's key and can't open your private balance.</div>
                  <code style={{ wordBreak: "break-all" }}>{id.key}</code>
                  <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
                    <button className="btn" onClick={() => navigator.clipboard?.writeText(id.key)}>Copy</button>
                    <button className="btn" onClick={() => setShowKey(false)}>Hide</button>
                  </div>
                </div>
              ) : (
                <button className="btn" onClick={() => setShowKey(true)}>Show the identity's key</button>
              )
            )}
          </div>

          <div className="panel" style={{ marginTop: 16 }}>
            <h2 style={{ marginTop: 0 }}>Your HyperFlow API key</h2>
            <p className="muted small">Kept on this device only, encrypted under your private account. Cloak's servers never see it.</p>
            {apiKey ? (
              <div className="kv">
                <span>Identity {index + 1}</span>
                <span>
                  <code>{apiKey.slice(0, 6)}…{apiKey.slice(-4)}</code>{" "}
                  <button className="linkbtn" onClick={() => navigator.clipboard?.writeText(apiKey)}>copy</button>
                </span>
              </div>
            ) : (
              <div className="row" style={{ gap: 8 }}>
                <input className="input" value={apiKeyIn} onChange={(e) => setApiKeyIn(e.target.value)} placeholder="Paste the API key HyperFlow showed you" aria-label="HyperFlow API key" disabled={!ready} />
                <button className="btn" disabled={!ready || busy || apiKeyIn.trim().length < 8} onClick={saveKey}>Save</button>
              </div>
            )}
            <p className="muted small" style={{ marginBottom: 0 }}>
              Its base URL is <code>https://api-hi.hyperflow.fun/v1</code> (OpenAI-compatible). Your remaining balance is on HyperFlow's console.
            </p>
          </div>
        </div>

        <div>
          <div className="panel">
            <h2 style={{ marginTop: 0 }}>Private balance</h2>
            <div className="kv"><span>USDC</span><span>{balUsdc === null ? "…" : usd(balUsdc)}</span></div>
            <div className="kv"><span>HYPE</span><span>{balHype === null ? "…" : hype(balHype)}</span></div>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <input className="input" value={shieldAmt} onChange={(e) => setShieldAmt(e.target.value)} inputMode="decimal" placeholder="USDC to add" aria-label="USDC to add" disabled={!ready} />
              <button className="btn" disabled={!ready || busy || !(Number(shieldAmt) > 0)} onClick={shield}>Add</button>
            </div>
            <p className="muted small" style={{ marginBottom: 0 }}>Adding is the one public step, from your wallet. Wait a while before funding an identity.</p>
          </div>

          <div className="panel" style={{ marginTop: 16 }}>
            <h2 style={{ marginTop: 0 }}>1 · Fund the identity</h2>
            <div className="chips">
              {AMOUNTS.map((a) => (
                <button key={a} className={fundAmt === a ? "on" : ""} onClick={() => setFundAmt(a)}>
                  ${a}
                </button>
              ))}
            </div>
            <p className="muted small">
              Sent as {safePieces(fundAmt)}, each its own private note, plus a little HYPE for gas. The chain sees a private balance paying a fresh address.
            </p>
            <button className="btn primary" disabled={!ready || busy || balUsdc === null} onClick={fund} data-testid="fund">
              Fund with ${fundAmt}
            </button>
          </div>

          <div className="panel" style={{ marginTop: 16 }}>
            <h2 style={{ marginTop: 0 }}>3 · Buy credits</h2>
            {!accountKnown ? (
              <p className="muted small">Make your first purchase on HyperFlow's own page with the identity (step 2). Top-ups happen here after that.</p>
            ) : (
              <>
                <label className="field">
                  <span>Amount (USDC, at most {usd(MAX_TOP_UP)})</span>
                  <input className="input" value={buyAmt} onChange={(e) => setBuyAmt(e.target.value)} inputMode="decimal" placeholder={view ? formatUnits(view.usdc > MAX_TOP_UP ? MAX_TOP_UP : view.usdc, 6) : "0"} aria-label="Credits to buy" />
                </label>
                <div className="stepper">
                  <span>When</span>
                  <span className="seg">
                    {WAITS.map(([m, l]) => (
                      <button key={m} className={wait === m ? "on" : ""} onClick={() => setWait(m)}>
                        {l}
                      </button>
                    ))}
                  </span>
                </div>
                <p className="muted small">Waiting after funding makes the two harder to match. A delayed purchase needs this tab open.</p>
                {confirm ? (
                  <div className="summary">
                    <div className="small">{NO_WITHDRAW}</div>
                    <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 6 }}>
                      <button className="btn" onClick={() => setConfirm(false)}>Back</button>
                      <button className="btn primary" disabled={busy} onClick={buy} data-testid="confirm-buy">Buy {buyAmount ? usd(buyAmount) : ""} of credits</button>
                    </div>
                  </div>
                ) : (
                  <button className="btn primary" disabled={!canBuy || busy} onClick={() => setConfirm(true)} data-testid="buy">
                    Buy credits
                  </button>
                )}
                {buyAmount && buyAmount > MAX_TOP_UP && <p className="err small">At most {usd(MAX_TOP_UP)} per top-up.</p>}
                {buyAmount && view && buyAmount <= MAX_TOP_UP && buyAmount > view.usdc && <p className="err small">The identity holds {usd(view.usdc)}. Fund it first.</p>}
              </>
            )}
            <p className="small" style={{ marginBottom: 0 }} data-testid="disclosure">
              {DISCLOSURE}
            </p>
          </div>

          <div className="panel" style={{ marginTop: 16 }}>
            <h2 style={{ marginTop: 0 }}>What's hidden, what isn't</h2>
            <div className="kv"><span>Which wallet paid</span><span className="up">hidden</span></div>
            <div className="kv"><span>Who owns the HyperFlow account</span><span className="up">hidden (sign in with the identity, never email)</span></div>
            <div className="kv"><span>Your prompts and answers</span><span className="down">seen by HyperFlow and the model</span></div>
            <div className="kv"><span>Your IP</span><span className="down">seen by HyperFlow</span></div>
            <div className="kv"><span>Top-ups to one account</span><span className="down">linked to each other</span></div>
          </div>
        </div>
      </div>
      <Footer />
    </div>
  );
}

function safePieces(a: number): string {
  try {
    return piecesOf(BigInt(a) * 1_000_000n).map((x) => `$${Number(x) / 1e6}`).join(" + ");
  } catch {
    return "—";
  }
}
