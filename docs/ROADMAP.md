# Roadmap

What Privacy on Elysium plans to build next. Nothing here is live until its row in the README says so.

## Live

| Item | State |
|---|---|
| Eloscape: Private Play, Private Auto, Sealed Play, Split Play | Live on mainnet |
| Montra and Ascend: private launching and trading | Moved to their own repository, [NECOKIZZ/cloak-launchpad](https://github.com/NECOKIZZ/cloak-launchpad) |
| Pantheon: private perps through seats | Built and stress-tested on a mainnet fork (open, fill, cancel after 30 s, close, every dollar back, recovery). Pending one live $10 round trip before announcing |
| Activity: private volume across all apps in USD, privacy health, relay status | Live |
| HyperFlow HI: pay for AI credits from the private balance through an AI identity (Phase 0, no new contracts) | Built and tested on a mainnet fork against HyperFlow's real contract ([HYPERFLOW.md](HYPERFLOW.md)). Pending one live $5 round trip |

## Next

### Cloak Wallet: private identities for any dApp

**The idea.** Every integration here repeats one pattern: money leaves the private balance in Gloam's vault, a fresh
address uses the dApp, the money goes back. Today each dApp needs its own page. A wallet does it once, for every dApp
on Elysium, without the dApp integrating anything: open the dApp's own site, press Connect, pick Cloak, and the site
gets a fresh private identity instead of the user's wallet.

**How it would work**
1. **One identity per site.** Each dApp origin gets its own normal address (an EOA), derived from the user's private
   Cloak account, so it is recoverable on any device from one signature, as seats are today. A "new identity" button
   starts a clean one.
2. **Fund from the private balance.** Top-ups come out of Gloam's vault in standard amounts (50, 100, 200…) with an
   optional random delay, and identities can be kept pre-funded, so a top-up doesn't line up with a trade. Each
   identity also gets a little HYPE for gas.
3. **Sign and send like any wallet**, including message signatures, permits and typed data. Plain EOAs, not
   contracts, so no dApp breaks.
4. **Sweep back.** Leftovers return to the private balance on disconnect or on demand.
5. **Dashboard.** The private balance, each site's identity, activity.

Seats stay where their extra guarantees matter (timeouts to a fallback, the relay paying gas); the wallet uses plain
addresses because compatibility decides whether people keep a wallet installed.

**What it hides, and what it doesn't**
- Hides which real wallet is behind each site's identity, and that two sites' identities belong together.
- Doesn't hide that everything one identity does on one site is linked (by design: a trading account needs
  continuity).
- Doesn't hide the user's IP from the dApp's own website and RPC. Say so in the wallet; suggest a VPN.
- The vault is small, so amounts and timing are the weak point: the standard sizes, delays and pre-funding exist for
  that.

**Phases**
1. **Web version first (validation).** A page on elysium.oncloak.xyz that connects to dApps through WalletConnect
   with a private identity. No store review, no extension security surface; it tests whether people use it.
2. **Browser extension.** Elysium only, HYPE and USDC: connect, fund, sign, sweep, dashboard. Open source,
   reproducible builds, a professional audit before real money.
3. **Later:** pre-funded identity pools, per-site rules (spend caps, auto-sweep), other chains Gloam supports.

**Risks.** A wallet holds keys and is a prime target: clear signing screens that name the identity and the site,
phishing protection, an audit. Regulators read "privacy wallet" as "mixer": lean on Gloam's compliance (screening on
deposits and withdrawals, caps, optional proof of funds). Chrome Web Store review of wallets is slow.

**What others do.** See [PRIVATE-WALLETS.md](PRIVATE-WALLETS.md). In short: per-dApp addresses are the direction the
Ethereum Foundation's Kohaku is taking (Vitalik called global unique addresses "a norm that needs to be broken"),
Ambire shipped Privacy Pools transfers in its extension on 1 December 2026, and RAILGUN's wallets keep funds shielded
and call dApps through an adapter contract. Nobody offers this on Elysium.

### HyperFlow Phase 1: CloakAIPay

A one-time payer contract per top-up, so buying credits needs no funded identity: the vault's proof pays the contract,
which calls `buy` for the account and returns the money as notes if it fails. Spec only. It waits on HyperFlow
confirming it credits an account whoever pays, a stable account id, and Gloam's new vaults. See
[HYPERFLOW.md](HYPERFLOW.md).

### Cloaked Perps on Elysium's precompiles

Private perps settled through Elysium's CoreWriter once it is published. The contracts and spec live in the
cloakperps repo; see its `docs/PRECOMPILES.md`.

### Hidden stops (planned, not built)

Stops kept off-chain until they fire; see the cloakperps `docs/SPEC.md`, section 12.
