# Adding Kalos (kalos.fun) — go-live spec

*Privacy on Elysium, 19 Dec 2026. A runbook for switching on a third launchpad, Kalos, once kalos.fun is live. It
sits on top of `SPEC-LAUNCH.md` (launching) and `SPEC-TRADE.md` (trading); read those for the how and why. This
doc is only the steps, the one piece of code still to write, and the checks. Nothing here changes core Cloak: Kalos
is added the same independent way Montra and Ascend were, and can be rolled back the same way.*

Kalos is deliberately **not** deployed yet. The launcher goes live with Montra and Ascend; Kalos is announced and
queued afterward, so the public can look at its adapter for 48 hours before it can be switched on. This is the
innovation shelf — turn it on only if the launcher gets traction and kalos.fun is live and worth listing.

---

## What already exists

Most of Kalos is built and tested; it is wired the same as the other pads.

| Piece | Where | State |
| --- | --- | --- |
| Launch adapter (contract) | `projects/launch/contracts/pads/KalosPad.sol` | Built. Launches on Kalos's factory with the box in the creator's fee slot; the box pulls fees through Kalos's hook. |
| Pad module (client) | `projects/launch/src/pads/kalos.ts` | Built. `kalosLaunch(pub, input)` turns the creator's choices into a `PadLaunch`; checks Kalos's own rules (paused, opening market-cap bounds per pairing, fee tier 0–4). |
| Constructor args | `PAD_ARGS.KalosPad` in `projects/launch/src/index.ts` | Set: factory `0x1331…Bad62E`. |
| Launch fee claim | `claimFees(...)` in `projects/launch/src/index.ts` | Built. HYPE and USDC pairings both covered. |
| Spec | `SPEC-LAUNCH.md` (§A rules, §B.4 example, Part D) | Covers how Kalos is queued and added. |

Addresses the adapter and module hard-code, to re-verify against kalos.fun before go-live
(`projects/launch/src/pads/kalos.ts`): factory `0x1331Ede3432dD5E71a0E84921541951624Bad62E`,
hook `0x9Ab821DF794d93F985bbA88691684EC4234B65CF`, USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`.

Supply is fixed at 1,000,000,000 (18 decimals); fee tiers are `KALOS_TIER_FEE` (10,000 / 20,000 / 30,000 / 50,000 /
100,000 pips). HYPE pairings allow a first buy at launch; USDC pairings do not (buy privately right after instead).

---

## The one piece of code still to write

**A trade-side market reader for Kalos.** Launching a Kalos token works today; *trading it privately* does not yet,
because `findMarket` only knows Montra and Ascend:

```ts
// projects/trade/src/index.ts
export async function findMarket(pub, token) {
  return montraMarket(pub, token).catch((e) => ascendMarket(pub, token).catch(() => Promise.reject(e)));
}
```

Before Kalos tokens can be bought and sold through the private trade module, add a `kalosMarket(pub, token)` that
returns a `Market` (the pair, the pay asset, the buy and sell routes, symbols), the same shape `montraMarket` and
`ascendMarket` return, reading Kalos's pool/hook for the token's live pair and route. Then extend `findMarket` to try
it:

```ts
return montraMarket(pub, token)
  .catch(() => ascendMarket(pub, token))
  .catch((e) => kalosMarket(pub, token).catch(() => Promise.reject(e)));
```

Everything downstream of `Market` (orders, seats, buy/sell, `to`, recovery) is pad-agnostic and needs no change. Add a
fork test alongside `test/trade.fork.ts`: launch a Kalos token, find its market, buy and sell it privately (HYPE and
USDC pairings), and recover it on a fresh device — mirroring the Montra and Ascend sections already there.

Until this reader exists, a Kalos token can be launched but its holders cannot trade it through us; so **the reader
ships before, or with, enabling the pad** — not after.

---

## Steps, in order

1. **Re-verify kalos.fun is live** and the three addresses above match its deployed factory, hook and USDC on
   Elysium mainnet (chain 99901). If any moved, update `projects/launch/src/pads/kalos.ts` and `PAD_ARGS.KalosPad`,
   and re-run `npm run test:launch` and `npm run test:launch:note`.
2. **Write the trade-side reader** (`kalosMarket` + `findMarket` + a fork test), per the section above. Get it green.
3. **Deploy `KalosPad`** against the live launcher, with `PAD_ARGS.KalosPad(launcher)`. The pad's admin is the same
   multisig that owns the launcher.
4. **Announce and queue the adapter** on the launcher's 48-hour public queue (admin-only add). Adapters are never
   removed or swapped, and a new adapter can't touch any fee box made before it; an adapter someone else gets listed
   is ignored no matter what it calls itself (`SPEC-LAUNCH.md` §A, §B.2). Record the queued address publicly.
5. **Wait 48 hours**, then switch the adapter on (admin).
6. **Record the pad address** in `DEPLOYMENTS.launchers[0].pads` as `{ Kalos: <padAddress> }`
   (`projects/eloscape/src/deployments.ts`). A launchpad not listed here is not used, so this line is what actually
   turns Kalos on for our app. The keeper needs no new config — it already serves the launcher
   (`services/keeper` `launchers`); the new pad rides the launcher it is queued on.
7. **Smoke-test on a fork** against the live addresses: `kalosLaunch` a token (HYPE pairing with a first buy, and a
   USDC pairing), confirm the box collects fees, `findMarket` resolves it, buy and sell it privately, and recover it
   on a fresh device. Then one small real launch from a funded wallet (Bob), traded and claimed, before announcing.

## Rolling it back

Because Kalos is independent, turning it off is just removing the `Kalos` entry from `DEPLOYMENTS.launchers[].pads`
and hiding it in the UI: the on-chain adapter stays (adapters are never removed), but our app stops offering or using
it, and existing Montra/Ascend launches and all trading are untouched. No core-Cloak change is involved either way.

## Future launchpads (Boxer, Ellis Pump, …)

The same shape: a `*.ts` pad module + a `*Pad.sol` adapter + `PAD_ARGS` entry for launching, a `*Market` reader +
`findMarket` branch for trading, then queue → wait 48h → switch on → record in `DEPLOYMENTS`. Keeping the launch and
trade sides split by pad is what makes each new launchpad a small, isolated add.
