import { useEffect, useState } from "react";
import { formatEther } from "viem";
import type { GloamPrivate } from "@cloakely/sdk";

const fmt = (v: bigint) => Number(formatEther(v)).toLocaleString(undefined, { maximumFractionDigits: 6 });
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e));

/**
 * HYPE still in Gloam's old (pre-post-quantum) vault: shown once the private account is open, with one button that moves
 * it into the new vault (the SDK's moveToPostQuantum: each old note's exit and the new note's deposit in one call).
 */
export function OldBalance({ priv, onMoved }: { priv: GloamPrivate; onMoved?: () => void }) {
  const [old, setOld] = useState<bigint | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    let live = true;
    if (!priv.legacy.length) return;
    priv
      .legacyBalances()
      .then((b) => live && setOld(b.filter((x) => BigInt(x.asset) === 0n).reduce((a, x) => a + x.amount, 0n)))
      .catch((e) => console.warn("old vault balance:", e));
    return () => {
      live = false;
    };
  }, [priv]);
  if (!old) return null;
  const move = async () => {
    setBusy(true);
    setNote("");
    try {
      const r = await priv.moveToPostQuantum(setNote);
      const got = r.moved.reduce((a, m) => a + m.amountOut, 0n);
      setNote(`Moved: ${fmt(got)} HYPE is in your private balance on the new vault.${r.unlisted.length ? " Some notes the new vault doesn't take stayed behind." : ""}`);
      setOld(r.unlisted.filter((x) => BigInt(x.asset) === 0n).reduce((a, x) => a + x.amount, 0n));
      onMoved?.();
    } catch (e) {
      setNote(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="notice" data-testid="old-balance">
      <b>{fmt(old)} HYPE is still in Gloam's old vault.</b> Gloam's vault moved to post-quantum proofs. Move your HYPE over to use it here: it stays
      private on the way (the old vault's exit fee comes off).{" "}
      <button className="btn small primary" disabled={busy} onClick={move}>
        {busy ? "Moving…" : "Move it"}
      </button>
      {note && <div className="muted small" style={{ marginTop: 6 }}>{note}</div>}
    </div>
  );
}
