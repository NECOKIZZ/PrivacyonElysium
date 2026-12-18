import { useCallback, useEffect, useMemo, useState } from "react";
import { formatEther, formatUnits, isAddress, parseEther, type Address, type WalletClient } from "viem";
import { fromJson, toJson } from "@cloakely/sdk";
import {
  BOX_CLAIM_GAS, BUILDER_CODE, FEE_ROUTE_BASE, MONTRA_LAUNCHER, SUPPLY_CHOICES, claimFeeBox, devAccount, devBalance, feeBoxView, launchCost, launchPrivate, launchRows, launchTime,
  nextLaunchIndex, reclaimLaunchAddress, recoverLaunches, sellDevTokens, tokenCard, type LaunchRow, type PrivateLaunch, type TokenMarket, type TokenProfile,
} from "@privacy-for-elysium/montra";
import { Icon, ImagePicker, TokenSheet, num, uploadImage, uploadMetadata, useHypeUsd, type PickedImage } from "./tokenui";
import { Footer, REPO, TopBar, go } from "../../pages/chrome";
import { OldBalance } from "../../pages/OldBalance";
import { connectWallet, publicClient, visible } from "../../wallet";
import { privateHype, unlockPrivate, type Private } from "../../privacy";

const EXPLORER = "https://elysium.kinetiq.xyz/explorer/address/";
const MONTRA_TOKEN = "https://montramarkets.xyz/token/";
const TX = "https://elysium.kinetiq.xyz/explorer/tx/";
/** Cloak's launcher: the deployed one, or a build-time override until it is. */
const LAUNCHER = (import.meta.env.VITE_MONTRA_LAUNCHER as Address | undefined) ?? MONTRA_LAUNCHER;
/** Our own slot in a creator's fee split (Montra allows at most 20%). Off until the payout wallet is chosen. */
const BUILDER_FEE_TO = import.meta.env.VITE_BUILDER_FEE_TO as Address | undefined;
const BUILDER_FEE_BPS = Number(import.meta.env.VITE_BUILDER_FEE_BPS ?? 0);
const fmt = (v: bigint, d = 4) => {
  const s = Number(formatEther(v));
  return s === 0 ? "0" : s < 10 ** -d ? `<${10 ** -d}` : s.toLocaleString(undefined, { maximumFractionDigits: d });
};
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const HYPE_ADDR = "0x0000000000000000000000000000000000000000";
const SUPPLY_LABEL: Record<string, string> = { "1000000000": "1B", "10000000000": "10B", "100000000000": "100B", "1000000000000": "1T" };
/** The pairings a launch can take: the ones Gloam's vault holds, so creator fees can come back private. */
const PAIRS: Record<string, { symbol: string; decimals: number; icon?: string }> = {
  [HYPE_ADDR]: { symbol: "HYPE", decimals: 18, icon: "/tokens/hype.svg" },
  "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0": { symbol: "KNTQ", decimals: 18 },
  "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65": { symbol: "USDC", decimals: 6 },
};
const pairOf = (q?: string) => PAIRS[(q ?? HYPE_ADDR).toLowerCase()] ?? { symbol: "?", decimals: 18 };
const fmtIn = (v: bigint, q?: string, d = 6) => {
  const s = Number(formatUnits(v, pairOf(q).decimals));
  return `${s === 0 ? "0" : s < 10 ** -d ? `<${10 ** -d}` : s.toLocaleString(undefined, { maximumFractionDigits: d })} ${pairOf(q).symbol}`;
};
/** HYPE left at a launch address above this is worth bringing back. */
const RECLAIM_FLOOR = parseEther("0.005");
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

/** This device's record of the creator's launches (no secrets: every key comes from the private account). */
type Book = { launches: PrivateLaunch[] };

function montraBook(wallet: string) {
  const key = `pfe.montra.v2.99901.${wallet.toLowerCase()}`;
  const empty = (): Book => ({ launches: [] });
  return {
    load(): Book {
      try {
        const s = localStorage.getItem(key);
        return s ? { ...empty(), ...(fromJson(s) as Book) } : empty();
      } catch {
        return empty();
      }
    },
    save(b: Book) {
      try {
        localStorage.setItem(key, toJson(b));
      } catch {}
    },
  };
}

type BoxView = { owed: bigint; inBox: bigint; waiting: bigint; dev: bigint; hype: bigint };

export function MontraPage() {
  const [wallet, setWallet] = useState<WalletClient | null>(null);
  const [p, setP] = useState<Private | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [tokBal, setTokBal] = useState<Record<string, bigint>>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState<"" | "shield" | "withdraw">("");
  const [shieldAmt, setShieldAmt] = useState("1");
  const [outTo, setOutTo] = useState("");
  const [outAmt, setOutAmt] = useState("");
  const [rows, setRows] = useState<LaunchRow[]>([]);
  const [book, setBook] = useState<Book>({ launches: [] });
  const [boxView, setBoxView] = useState<Record<string, BoxView>>({});
  const [claimFloor, setClaimFloor] = useState<bigint | null>(null);
  const [cards, setCards] = useState<Record<string, { profile: TokenProfile; market: TokenMarket }>>({});
  const [justLaunched, setJustLaunched] = useState<PrivateLaunch | null>(null);
  const [launchedAt, setLaunchedAt] = useState<Record<string, number>>({});
  /** HYPE an unfinished launch left at the next launch address (its index, and how much). */
  const [unfinished, setUnfinished] = useState<{ k: number; amount: bigint } | null>(null);
  const usdPerHype = useHypeUsd();
  const usdOrHype = (hype: number) => (usdPerHype ? `$${num(hype * usdPerHype)}` : `${num(hype)} HYPE`);
  const launcherMaker = { label: "by Cloak's launcher", addr: LAUNCHER ?? "", href: EXPLORER + (LAUNCHER ?? ""), title: "The creator on chain is Cloak's launcher, shared by every private launch" };
  const montraLink = (token: string) => (
    <a className="ilink" href={MONTRA_TOKEN + token} target="_blank" rel="noreferrer">
      <img src="/projects/montra/logo.png" alt="" />
      montra
    </a>
  );
  const tokenLinks = (token: string, launchTx?: string) => (
    <>
      {montraLink(token)}
      <a className="ilink" href={launchTx ? TX + launchTx : EXPLORER + token} target="_blank" rel="noreferrer">
        {Icon.out}
        {launchTx ? "launch tx" : "explorer"}
      </a>
    </>
  );

  // launch form
  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [image, setImage] = useState<PickedImage>({ kind: "none" });
  const [website, setWebsite] = useState("");
  const [twitter, setTwitter] = useState("");
  const [telegram, setTelegram] = useState("");
  const [discord, setDiscord] = useState("");
  const [feePct, setFeePct] = useState(1);
  const [snipe, setSnipe] = useState(0);
  const [supply, setSupply] = useState<bigint>(SUPPLY_CHOICES[0]);
  const [devBuy, setDevBuy] = useState("0.1");
  const [pair, setPair] = useState<string>(HYPE_ADDR);
  const [holdersPct, setHoldersPct] = useState(0);

  const store = useMemo(() => (p ? montraBook(p.address) : null), [p]);
  const save = (f: (b: Book) => Book) => {
    if (!store) return;
    store.save(f(store.load()));
    setBook(store.load());
  };
  useEffect(() => {
    // Montra's menu, read live; a slow or busy RPC gets retried until it answers
    let live = true;
    const load = (tries: number) =>
      launchRows(publicClient)
        .then((r) => live && setRows(r))
        .catch((e) => (console.warn("Montra rows:", e), live && tries < 20 && setTimeout(() => load(tries + 1), 5000)));
    load(0);
    return () => {
      live = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!p || !store || !visible()) return;
    setBal(await privateHype(p.core).catch(() => null));
    // creator fees of KNTQ and USDC launches arrive in those
    setTokBal(Object.fromEntries(Object.keys(PAIRS).filter((a) => a !== HYPE_ADDR).map((a) => [a, p.core.ownNotes(a as Address).reduce((s, n) => s + n.amount, 0n)])));
    const b = store.load();
    setBook(b);
    publicClient.getGasPrice().then((gp) => setClaimFloor((gp * BOX_CLAIM_GAS * 3n) / 2n)).catch(() => {});
    const bv: typeof boxView = {};
    for (const l of b.launches) {
      const [v, dev, hype] = await Promise.all([
        feeBoxView(publicClient, l).catch(() => ({ owed: 0n, inBox: 0n, waiting: 0n })),
        devBalance(publicClient, l).catch(() => 0n),
        publicClient.getBalance({ address: l.dev }).catch(() => 0n),
      ]);
      bv[l.token] = { ...v, dev, hype };
    }
    setBoxView(bv);
    // a launch that was cashed out to but didn't go through: its HYPE waits at the next launch address
    if (LAUNCHER) {
      const k = await nextLaunchIndex(publicClient, LAUNCHER, p.core).catch(() => null);
      const amount = k === null ? 0n : await publicClient.getBalance({ address: devAccount(p.core, k).address }).catch(() => 0n);
      setUnfinished(k !== null && amount > 0n ? { k, amount } : null);
    }
    // each token's picture, links, price, market cap and liquidity, from the chain
    const got = await Promise.all(b.launches.map((l) => tokenCard(publicClient, l.token).then((c) => [l.token, c] as const).catch(() => null)));
    setCards((old) => ({ ...old, ...Object.fromEntries(got.filter((x) => !!x)) }));
    const times = await Promise.all(b.launches.map((l) => launchTime(publicClient, l.launchTx).then((t) => [l.token, t] as const).catch(() => null)));
    setLaunchedAt((old) => ({ ...old, ...Object.fromEntries(times.filter((x) => !!x)) }));
  }, [p, store]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 30000);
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
    run("Connecting wallet", async () => {
      const w = wallet ?? (await connectWallet());
      setWallet(w);
      setStatus("Sign once to open your private account (no transaction, no gas)");
      const u = await unlockPrivate(w);
      setP(u);
      setStatus("");
      if (!LAUNCHER) return;
      // launches this device doesn't know (a new device, cleared storage): found again from the chain by their fee-box keys
      (async () => {
        const found = await recoverLaunches(publicClient, LAUNCHER, u.core);
        const bk = montraBook(u.address);
        const b = bk.load();
        const fresh = found.filter((l) => !b.launches.some((x) => x.token === l.token));
        const launches = b.launches.map((x) => found.find((l) => l.token === x.token) ?? x); // a repointed box shows its new destination
        if (fresh.length || launches.some((l, i) => l !== b.launches[i])) {
          bk.save({ ...b, launches: [...launches, ...fresh] });
          setBook(bk.load());
          if (fresh.length) setStatus(`Found ${fresh.length} launch${fresh.length === 1 ? "" : "es"} of yours on chain.`);
        }
      })().catch((e) => console.warn("launch recovery:", e));
    }, "none");
  const disconnect = () => (setP(null), setWallet(null), setBal(null), setBook({ launches: [] }), setUnfinished(null), setSheet(""));

  // ── launch ─────────────────────────────────────────────────────────────────
  // the pairings Gloam's vault holds (HYPE, KNTQ, USDC): launchRows lists only those. The launch is paid in HYPE either way.
  const pairChoices = [...new Set(rows.map((r) => r.quote.toLowerCase()))].filter((q) => PAIRS[q]).sort((a, b) => Object.keys(PAIRS).indexOf(a) - Object.keys(PAIRS).indexOf(b));
  const pairRows = rows.filter((r) => r.quote.toLowerCase() === pair);
  const hypePair = pair === HYPE_ADDR;
  const feeChoices = [...new Set(pairRows.map((r) => r.totalFeePips / 10_000))].sort((a, b) => a - b);
  useEffect(() => {
    // a pairing may not offer the fee tier picked for another
    if (feeChoices.length && !feeChoices.includes(feePct)) setFeePct(feeChoices[0]);
  }, [pair, rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const snipeChoices = [...new Set(pairRows.filter((r) => r.totalFeePips / 10_000 === feePct).map((r) => r.earlyBuyFeeWindow))].sort((a, b) => a - b);
  const row = pairRows.find((r) => r.totalFeePips / 10_000 === feePct && r.earlyBuyFeeWindow === snipe) ?? pairRows.find((r) => r.totalFeePips / 10_000 === feePct) ?? pairRows[0];

  const builderBps = BUILDER_FEE_TO && isAddress(BUILDER_FEE_TO) ? Math.min(2_000, Math.max(0, BUILDER_FEE_BPS)) : 0;
  const creatorBps = 10_000 - builderBps - holdersPct * 100;
  let devWei = 0n;
  try {
    devWei = hypePair ? parseEther(devBuy || "0") : 0n; // a first buy at launch is HYPE only: buy a token pair privately right after
  } catch {}
  const [cost, setCost] = useState<{ launchFee: bigint; note: bigint } | null>(null);
  useEffect(() => {
    let live = true;
    setCost(null);
    launchCost(publicClient, devWei).then((c) => live && setCost(c)).catch(() => {});
    return () => {
      live = false;
    };
  }, [devWei]);
  const imageOk = image.kind === "none" || image.kind === "file" || image.kind === "link";
  const canLaunch = !!p && !!LAUNCHER && !busy && imageOk && name.trim().length > 0 && /^[A-Za-z0-9]{1,16}$/.test(symbol) && !!row && creatorBps > 0 && !!cost && cost.note > 0n && (bal ?? 0n) >= cost.note;
  const launch = () =>
    run("Launching privately", async () => {
      setJustLaunched(null);
      // the image and the token's details are stored first (Montra's own store, through this site), before any HYPE moves
      let logoUri = "";
      if (image.kind === "file") {
        setStatus("Storing the image");
        logoUri = await uploadImage(image.file);
      } else if (image.kind === "link") logoUri = image.uri;
      setStatus("Storing the token's details");
      const socials = { website: website.trim(), twitter: twitter.trim(), telegram: telegram.trim(), discord: discord.trim() };
      const metadataURI = await uploadMetadata({
        name: name.trim(),
        symbol: symbol.trim().toUpperCase(),
        description: description.trim(),
        ...(logoUri ? { image: logoUri } : {}),
        ...Object.fromEntries(Object.entries(socials).filter(([, v]) => /^https?:\/\//i.test(v))),
      });
      setStatus("Finding your next launch number");
      const k = await nextLaunchIndex(publicClient, LAUNCHER!, p!.core);
      // a cash out, then the launch from this launch's own address: an earlier try's HYPE there is used, not cashed out again
      const l = await launchPrivate(
        p!.core,
        p!.priv,
        LAUNCHER!,
        {
          name: name.trim(),
          symbol: symbol.trim().toUpperCase(),
          metadataURI,
          logo: logoUri,
          description: description.trim(),
          socials,
          choice: row!.choice,
          devBuy: devWei,
          supply,
          split: { creator: creatorBps, holders: holdersPct * 100, builder: builderBps ? { to: BUILDER_FEE_TO!, bps: builderBps } : undefined },
        },
        k,
        setStatus,
      );
      save((b) => ({ launches: [...b.launches, l] }));
      setJustLaunched(l);
      setTimeout(() => document.getElementById("launched")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
      setStatus("");
      setName("");
      setSymbol("");
      setDescription("");
      setImage({ kind: "none" });
      setWebsite("");
      setTwitter("");
      setTelegram("");
      setDiscord("");
    });

  // ── fee boxes ──────────────────────────────────────────────────────────────
  const claimFees = (l: PrivateLaunch) =>
    run(`Claiming ${l.symbol} fees`, async () => {
      const r = await claimFeeBox(p!.core, p!.priv, l, setStatus);
      setStatus(`${fmtIn(r.collected, l.quote)} of ${l.symbol} fees are in your private balance${r.refund > 0n ? ` (gas ${fmt(r.refund, 6)} HYPE, paid from them)` : ""}.`);
    });
  const sellFirstBuy = (l: PrivateLaunch, shareBps: number) =>
    run(`Selling ${l.symbol} from your first buy`, async () => {
      const r = await sellDevTokens(p!.core, p!.priv, l, shareBps, setStatus);
      setStatus(`${fmtIn(r.collected, l.quote)} from your first buy is in your private balance.`);
    });
  const reclaim = (l: PrivateLaunch) =>
    run(`Bringing back ${l.symbol}'s launch-address HYPE`, async () => {
      const got = await reclaimLaunchAddress(p!.core, p!.priv, l.k, 0n, setStatus);
      setStatus(`${fmt(got)} HYPE is back in your private balance.`);
    });
  const bringBack = (k: number) =>
    run("Bringing it back", async () => {
      const got = await reclaimLaunchAddress(p!.core, p!.priv, k, 0n, setStatus);
      setStatus(`${fmt(got)} HYPE is back in your private balance.`);
    });

  const ready = !!p;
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
          <div className="logo" style={{ width: 52, height: 52, borderRadius: 14, background: "#0d0d0f", display: "grid", placeItems: "center", overflow: "hidden" }}>
            <img src="/projects/montra/logo.png" alt="Montra logo" style={{ width: 52 }} />
          </div>
          <div>
            <div className="eyebrow">Montra · private mode</div>
            <div className="muted small">Unofficial</div>
          </div>
        </div>
        <div className="links">
          <span>
            Montra: <a href="https://montramarkets.xyz" target="_blank" rel="noreferrer">montramarkets.xyz</a> ·{" "}
            <a href="https://x.com/MontraXYZ" target="_blank" rel="noreferrer">@MontraXYZ</a>
          </span>
          <span>
            Cloak: <a href="https://oncloak.xyz" target="_blank" rel="noreferrer">oncloak.xyz</a> · <a href="https://oncloak.xyz/docs" target="_blank" rel="noreferrer">docs</a>
          </span>
        </div>
        <h1 style={{ fontSize: "clamp(30px, 5vw, 46px)" }}>Launch on Montra, privately.</h1>
        <p className="lede">
          Launch a token through Cloak's launcher, paid from your private balance, so your wallet never shows as the dev. Its creator fees
          go to a fee box that only ever pays your private balance.
        </p>
      </section>

      {p && <OldBalance priv={p.priv} onMoved={refresh} />}
      <div className="notice">
        <b>Not run by Montra.</b> Independent and unofficial. Launches go to Montra's own contracts, read from its registry, under its
        rules and fees. Your HYPE sits in Gloam's shielded vault; Gloam keeps 0.5% when it leaves. Launches carry this site's Montra Builders code (
        <code>{BUILDER_CODE}</code>), which says a launch came through this site, never who made it. Verify the code:{" "}
        <a href={REPO} target="_blank" rel="noreferrer">GitHub</a>.
      </div>
      <div className="layout">
        <div>
          <div className="panel play">
            <div className="row">
              <h2 style={{ margin: 0 }}>Launch privately</h2>
            </div>
            <label className="field">
              <span>Name</span>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="My Token" maxLength={48} />
            </label>
            <label className="field">
              <span>Ticker</span>
              <input className="input" value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} placeholder="TICKER" maxLength={16} />
            </label>
            <label className="field">
              <span>Description</span>
              <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="One line about it" maxLength={280} />
            </label>
            <ImagePicker value={image} onChange={setImage} symbol={symbol} disabled={busy} />
            <div className="sheet" style={{ marginTop: 8 }}>
              <input className="input" value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="Website" />
              <input className="input" value={twitter} onChange={(e) => setTwitter(e.target.value)} placeholder="X" />
              <input className="input" value={telegram} onChange={(e) => setTelegram(e.target.value)} placeholder="Telegram" />
              <input className="input" value={discord} onChange={(e) => setDiscord(e.target.value)} placeholder="Discord" />
            </div>
            <div className="stepper">
              <span>Paired with</span>
              <span className="chips">
                {(pairChoices.length ? pairChoices : [HYPE_ADDR]).map((q) => (
                  <button key={q} className={pair === q ? "on" : ""} onClick={() => setPair(q)} style={{ padding: "0 10px" }}>
                    {pairOf(q).symbol}
                  </button>
                ))}
              </span>
            </div>
            {!hypePair && (
              <p className="muted small" style={{ marginTop: 0 }}>
                The launch is still paid in HYPE from your private balance; trades and creator fees are in {pairOf(pair).symbol}, and the fees come back
                into your private balance as {pairOf(pair).symbol}. A first buy at launch needs a HYPE pairing: buy it privately right after, on{" "}
                <a href="/trade" onClick={(e) => go(e, "/trade")}>Trade</a>.
              </p>
            )}
            <div className="stepper">
              <span>Fee per trade</span>
              <span className="chips">
                {feeChoices.map((v) => (
                  <button key={v} className={feePct === v ? "on" : ""} onClick={() => setFeePct(v)}>
                    {v}%
                  </button>
                ))}
              </span>
            </div>
            <div className="stepper">
              <span>Anti-snipe</span>
              <span className="chips" style={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
                {snipeChoices.map((v) => (
                  <button key={v} className={(row?.earlyBuyFeeWindow ?? 0) === v ? "on" : ""} onClick={() => setSnipe(v)} style={{ padding: "0 10px" }}>
                    {v === 0 ? "Off" : v < 60 ? `${v}s` : `${v / 60}m`}
                  </button>
                ))}
              </span>
            </div>
            {(row?.earlyBuyFeeWindow ?? 0) > 0 && <p className="muted small" style={{ marginTop: 0 }}>Buys pay a high fee for the first {row!.earlyBuyFeeWindow < 60 ? `${row!.earlyBuyFeeWindow} seconds` : `${row!.earlyBuyFeeWindow / 60} minutes`}, falling to your fee per trade; sales never pay it, and neither does your first buy. The extra goes to holders.</p>}
            <div className="stepper">
              <span>Supply</span>
              <span className="chips">
                {SUPPLY_CHOICES.map((v) => (
                  <button key={String(v)} className={supply === v ? "on" : ""} onClick={() => setSupply(v)} style={{ padding: "0 10px" }}>
                    {SUPPLY_LABEL[String(v)]}
                  </button>
                ))}
              </span>
            </div>
            {hypePair && <div className="swap-box">
              <div className="k">
                <span>Dev buy</span>
                <span>{ready && bal !== null ? `Private ${fmt(bal)} HYPE` : ""}</span>
              </div>
              <div className="amt">
                <input value={devBuy} onChange={(e) => setDevBuy(e.target.value)} inputMode="decimal" placeholder="0" aria-label="Dev buy" />
                <span className="token-sel">
                  <img src="/tokens/hype.svg" alt="" width={26} height={26} />
                  HYPE
                </span>
              </div>
            </div>}
            <div className="stepper">
              <span>Creator fees to holders</span>
              <span className="chips">
                {[0, 25, 50, 100].map((v) => (
                  <button key={v} className={holdersPct === v ? "on" : ""} onClick={() => setHoldersPct(Math.min(v, Math.floor((10_000 - builderBps) / 100)))}>
                    {v}%
                  </button>
                ))}
              </span>
            </div>
            <div className="summary">
              <div className="kv"><span>Your fee box gets</span><span>{(creatorBps / 100).toFixed(0)}% of the creator fees, privately</span></div>
              <div className="kv"><span>Holders get</span><span>{holdersPct}%</span></div>
              {builderBps > 0 && <div className="kv"><span>This site's fee</span><span>{builderBps / 100}% of the creator fees</span></div>}
              <div className="kv"><span>Paired with</span><span>{pairOf(pair).symbol} · {feePct}% per trade{(row?.earlyBuyFeeWindow ?? 0) > 0 ? " · anti-snipe" : ""}</span></div>
              <div className="kv"><span>Supply</span><span>{SUPPLY_LABEL[String(supply)]} coins</span></div>
              <div className="kv"><span>Dev buy</span><span>{devWei > 0n ? `${fmt(devWei)} HYPE` : hypePair ? "—" : "after launch, on Trade"}</span></div>
              {cost && <div className="kv"><span>Montra's launch fee</span><span>{cost.launchFee > 0n ? `${fmt(cost.launchFee, 6)} HYPE` : "none"}</span></div>}
              <div className="kv total"><span>From your private balance</span><span>{cost && cost.note > 0n ? `${fmt(cost.note, 6)} HYPE` : "—"}</span></div>
            </div>
            {!LAUNCHER && <p className="err small">Cloak's launcher isn't deployed on Elysium yet: private launches open as soon as it is.</p>}
            {ready && cost && (bal ?? 0n) < cost.note && <p className="err small">Not enough in your private balance: shield some HYPE first.</p>}
            <button className="btn primary big" disabled={busy || (ready && !canLaunch)} onClick={ready ? launch : connect}>
              {!ready ? "Connect" : busy ? "Working…" : `Launch ${symbol || "token"} privately`}
            </button>
            <div className="seen-below">
              <div className="kv seen-row"><span>Others see</span><span>Cloak's launcher launched {symbol || "the token"}, sent from a fresh address that holds its dev buy, its creator fees going to a fee box.</span></div>
              <div className="kv seen-row"><span>Hidden</span><span>Your wallet, and that the fees and the dev buy are yours.</span></div>
            </div>
          </div>
        </div>

        <div>
          <div className="panel">
            <div className="muted small">Private balance</div>
            <div className="row" style={{ marginTop: 4 }}>
              <span className="stat" data-testid="private-balance">
                {!ready ? "—" : bal !== null ? `${fmt(bal)} HYPE` : <span className="shimmer" style={{ width: 120, height: 26 }} />}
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
            {ready && Object.values(tokBal).some((v) => v > 0n) && (
              <div className="muted small" style={{ marginTop: 6 }}>
                Also {Object.entries(tokBal).filter(([, v]) => v > 0n).map(([a, v]) => fmtIn(v, a, 4)).join(" · ")} from creator fees
              </div>
            )}
            {ready && sheet === "shield" && (
              <div className="sheet">
                <input className="input" placeholder="HYPE to shield" value={shieldAmt} onChange={(e) => setShieldAmt(e.target.value)} inputMode="decimal" />
                <button className="btn primary" disabled={busy || !shieldAmt} onClick={() => run("Shielding", async () => (await p!.priv.shieldHype(wallet!, parseEther(shieldAmt || "0"), setStatus), setSheet(""), setStatus("Shielded.")))}>
                  Shield
                </button>
              </div>
            )}
            {ready && sheet === "withdraw" && (
              <div className="sheet col">
                <input className="input" placeholder="0x… destination address" value={outTo} onChange={(e) => setOutTo(e.target.value.trim())} />
                <div className="sheet" style={{ marginTop: 0 }}>
                  <input className="input" placeholder="HYPE to withdraw" value={outAmt} onChange={(e) => setOutAmt(e.target.value)} inputMode="decimal" />
                  <button className="btn primary" disabled={busy || !isAddress(outTo) || !outAmt} onClick={() => run("Withdrawing", async () => (await p!.priv.unshieldHype(outTo as Address, parseEther(outAmt || "0"), setStatus), setSheet(""), setStatus("Withdrawn.")))}>
                    Withdraw
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="panel">
            <h2 style={{ margin: 0 }}>Private trading</h2>
            <p className="muted small">
              Buying and selling any Montra or Ascend token privately, your own launches included, is on its own page:{" "}
              <a href="/trade" onClick={(e) => go(e, "/trade")}>Trade</a>. It runs separately from launching, so one never stops the other. Your
              first buys stay at their launch addresses, which only your private account controls; sell them from your launches below.
            </p>
          </div>
        </div>
      </div>

      <div className="status" style={{ margin: "12px 0" }}>{error ? <span className="err">{error}</span> : status}</div>

      {justLaunched && (
        <section className="launched" id="launched" data-testid="launched">
          <div className="launched-head">
            <h2>
              {justLaunched.symbol} is live <span className="pill live">{Icon.lock} Launched privately</span>
            </h2>
            <button className="btn small" onClick={() => setJustLaunched(null)}>Close</button>
          </div>
          <TokenSheet
            token={justLaunched.token}
            profile={cards[justLaunched.token]?.profile}
            market={cards[justLaunched.token]?.market}
            fallback={justLaunched}
            usdPerHype={usdPerHype}
            launchedAt={launchedAt[justLaunched.token]}
            maker={launcherMaker}
            extraLinks={tokenLinks(justLaunched.token, justLaunched.launchTx)}
          />
          <dl className="chain-sees">
            <div><dt>Creator on chain</dt><dd>Cloak's launcher, shared by every private launch</dd></div>
            <div><dt>Your wallet</dt><dd>Appears nowhere in it</dd></div>
            <div><dt>Fees go to</dt><dd>Its fee box, then a receive address of your private account, then your private balance</dd></div>
            <div><dt>Launch address</dt><dd> <a href={EXPLORER + justLaunched.dev} target="_blank" rel="noreferrer"><code>{short(justLaunched.dev)}</code></a>: sent the launch and holds the dev buy; made from your private account</dd></div>
          </dl>
        </section>
      )}

      {ready && (
        <div className="panel">
          <h2 style={{ marginTop: 0 }}>Your launches{book.launches.length ? ` · ${book.launches.length}` : ""}</h2>
          <p className="muted small">
            Each launch has its own fee box: it pays only a receive address of your private account. Claiming pays its own gas from the fees
            {claimFloor !== null ? `, so it opens once a box is owed about ${fmt(claimFloor, 5)} HYPE` : ""}. Anyone can also push a box's fees to
            your receive address; they wait there until you claim.
          </p>
          {!book.launches.length && <p className="muted small">No launches yet.</p>}
          {[...book.launches].reverse().map((l) => {
            const v = boxView[l.token];
            const c = cards[l.token];
            const due = v ? v.owed + v.inBox : 0n;
            const hypeFees = pairOf(l.quote).symbol === "HYPE";
            const worth = !!v && (hypeFees ? (claimFloor !== null && due >= claimFloor) || v.waiting > 0n : due > 0n || v.waiting > 0n);
            const devHype = v && c ? Number(formatEther(v.dev)) * c.market.priceHype : 0;
            return (
              <TokenSheet
                key={l.token}
                token={l.token}
                profile={c?.profile}
                market={c?.market}
                fallback={l}
                usdPerHype={usdPerHype}
                launchedAt={launchedAt[l.token]}
                maker={launcherMaker}
                extraLinks={tokenLinks(l.token)}
              >
                <div className="tk-mine">
                  <div className="tok-foot">
                    <span className="facts">
                      {v ? (
                        <>
                          <span>Fees owed <b>{fmtIn(due, l.quote)}</b></span>
                          {v.waiting > 0n ? <span>Waiting to shield <b>{fmtIn(v.waiting, l.quote)}</b></span> : null}
                          {v.dev > 0n ? <span>Dev buy <b>{num(Number(formatEther(v.dev)))} {l.symbol}</b>{c ? ` ≈ ${usdOrHype(devHype)}` : ""}</span> : null}
                        </>
                      ) : (
                        <span className="shimmer" style={{ width: 160, height: 14 }} />
                      )}
                    </span>
                    <span className="tok-actions">
                      <button className="btn small" disabled={busy || !worth} onClick={() => claimFees(l)}>{worth || !v ? "Claim fees" : "Not worth claiming yet"}</button>
                      {v && v.dev > 0n && (
                        <>
                          <button className="btn small" disabled={busy} onClick={() => sellFirstBuy(l, 5_000)}>Sell half the first buy</button>
                          <button className="btn small" disabled={busy} onClick={() => sellFirstBuy(l, 10_000)}>Sell all of it</button>
                        </>
                      )}
                      {v && v.dev === 0n && v.hype > RECLAIM_FLOOR && (
                        <button className="btn small" disabled={busy} title="HYPE left at this launch's address, for gas" onClick={() => reclaim(l)}>
                          Bring back {fmt(v.hype, 4)} HYPE
                        </button>
                      )}
                      <a className="btn small" href={`/trade?token=${l.token}`} onClick={(e) => go(e, `/trade?token=${l.token}`)}>Trade</a>
                    </span>
                  </div>
                  <span className="muted small">
                    Fee box <a href={EXPLORER + l.box} target="_blank" rel="noreferrer"><code>{short(l.box)}</code></a> · pays{" "}
                    <a href={EXPLORER + l.destination} target="_blank" rel="noreferrer"><code>{short(l.destination)}</code></a> · launch address{" "}
                    <a href={EXPLORER + l.dev} target="_blank" rel="noreferrer"><code>{short(l.dev)}</code></a>
                  </span>
                </div>
              </TokenSheet>
            );
          })}

          {unfinished && (
            <>
              <h2 style={{ marginTop: 18 }}>Unfinished</h2>
              <p className="muted small">
                A launch was paid for but didn't go through: {fmt(unfinished.amount, 6)} HYPE waits at your next launch address
                (<a href={EXPLORER + devAccount(p!.core, unfinished.k).address} target="_blank" rel="noreferrer"><code>{short(devAccount(p!.core, unfinished.k).address)}</code></a>),
                which only your private account controls. Your next launch uses it; or bring it back into your private balance.
              </p>
              <button className="btn small" disabled={busy} onClick={() => bringBack(unfinished.k)}>Bring it back</button>
            </>
          )}
        </div>
      )}

      <div className="panel howto">
        <h2>How it works</h2>
        <ol>
          <li><b>Connect</b> and sign once. It opens your private account; no transaction, no gas.</li>
          <li><b>Shield</b> HYPE into your private balance, ideally well before you launch. This is the one public step.</li>
          <li><b>Launch.</b> One private note is cashed out to a fresh address made for this launch from your private account; that address calls Cloak's launcher, paying Montra's launch fee, your dev buy and its own gas. Cloak's launcher is the creator on chain, for every private launch alike, so a launch names no one.</li>
          <li><b>Your fees</b> go to the launch's fee box: permanent, owned by no one, and able to pay only a receive address of your private account, which shields what arrives. Claiming pays its own gas from the fees.</li>
          <li><b>Pairing.</b> HYPE, KNTQ or USDC: the ones Gloam's vault holds, so creator fees can always come back into your private balance. The launch itself is paid in HYPE; a first buy at launch needs a HYPE pairing.</li>
          <li><b>Your dev buy</b> stays at that launch address, with a little HYPE for gas. Sell it from here: what it brings goes back into your private balance. It also sends your fee claims, and the fee box pays its gas back. Once it holds no tokens, bring its leftover HYPE back too.</li>
          <li><b>If something goes wrong,</b> a launch that doesn't go through leaves its HYPE at the launch address: your next launch uses it, or bring it back into your private balance. A fee box can be pointed at another of your receive addresses, signed by its key.</li>
          <li><b>New device?</b> Connect with the same wallet: your launches, fee boxes and launch addresses are found again from the chain.</li>
        </ol>
        <p className="muted small">Receive addresses for fee boxes start at index {FEE_ROUTE_BASE.toLocaleString()}.</p>
      </div>
      <Footer />
    </div>
  );
}
