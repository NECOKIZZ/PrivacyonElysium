# Montra: private launch and private buy in one transaction

Status: spec, Dec 9, 2026. Written, not reviewed by Bob yet. Nothing gets built until he has.

Privacy on Elysium only. **Nothing here changes Cloak core**: not Cloak's three vaults (Gloam's vault, the ecosystem
vault, the launch vault), not router V5, not Cloak's keeper. Montra isn't partnering with us on this. It is us seeing
what can be done with Montra, on our own side.

## Why

Today every private Montra action on this site goes through a **seat**: the private balance funds a one-time account,
then the seat calls Montra, then later the seat claims and sells. That is three or more transactions, a key per seat, a
fallback address and a timeout, even for a one-off launch or buy.

Gloam built the same two actions without any account (`GloamMontraLauncher`, gloamtrade/gloam #503, Dec 4). The money
goes straight from the vault into Montra in **one transaction**, and every private launch shows the **same creator** on
Montra: the launcher contract. That hides people better than a fresh seat per launch, and it costs less.

This spec copies Gloam's design for the two one-off actions, launch and buy, and keeps seats only where an account has
to live over time: claiming creator fees privately, holding a token for its rewards, and selling back into the private
balance.

## How Gloam does it (what we copy)

Read from `contracts/src/GloamMontraLauncher.sol` in Gloam's repository. It is written and fork-tested (17 tests against
Montra's live contracts), but not deployed: `MONTRA_LAUNCHER_ADDRESS` is still empty in their app.

**One escrow per action.** The vault's cash-out proof has one free field, where the money goes. The launcher sets it to
an escrow address worked out (CREATE2) from everything about the action:
- the note being spent (its nullifier and amount)
- every field of the launch or the buy, and where its tokens go
- a refund note made in advance
- a one-time exit key
- a deadline

So only the note's owner can start it, a copied proof with any change points at a different escrow and the vault
refuses it, and no two notes ever share an escrow.

**Launch.** In one transaction the launcher cashes the note out to its escrow, opens the escrow, and calls Montra's
factory `launch` itself. Montra records **the launcher** as the token's creator, the same for everyone. The creator's
first buy, and whatever the note held beyond the launch, go to a fresh address the person chose. Rules it enforces:
- the creator's fee share must name 1 to 4 recipients, or the holders slot. Never the launcher, the vault or zero,
  because the launcher can't claim fees
- no permit
- the launch fee is paid in HYPE
- it runs only while Montra's registry still names the factory it was deployed with

**Buy.** In one transaction the note pays Montra's router for an exact-input swap on one pool. The tokens go to a fresh
address, plus a little HYPE for gas if the note was HYPE. It runs only on pools whose hook Montra's registry knows, and
only through the router the registry names now.

**If something goes wrong.**
- If anyone sends the cash-out alone (the proof is public once broadcast), the money waits at the escrow. The same call
  then sees the note already spent and puts the money back into the vault as the owner's refund note.
- If the refund can't land because the vault is full for that asset, `exit` sends the escrow's money to an address the
  one-time exit key signed for.
- If Montra moved its factory or router, the call reverts and the note never leaves the vault.

No owner, no admin, no upgrade. It holds nothing between calls.

**What Gloam's version does not do.** Tokens land at a fresh **public** address, not in the private balance. There is no
private sell. Creator fees must go to public addresses named at launch and are claimed in public.

## Our version

### The contract: `PrivateMontraLauncher`

Gloam's launcher, with the same escrow, refund and exit rules. It lives in **this repo** (a `contracts/` folder, with
its own deployment record), so the README's "this repo deploys no contracts" changes to "this repo deploys one contract,
the Montra launcher". Differences from Gloam's:

1. **Our builder code.** The launch keeps Montra's builder attribution (ERC-8021, code `cloak`) that our current
   launches already append, so Montra Builders credits us (see "Builder code" below).
2. **Fee recipients can be a seat that doesn't exist yet.** A seat's address comes from `accountFor(key)` on the seat
   contract this site already uses, before the seat is made. Naming it as a fee recipient costs nothing at launch, and
   the seat is made only when there are fees worth claiming (see "Creator fees").
3. **The first buy can go to a seat or to a fresh address**, the creator's choice, in the same transaction.
4. **The vault is Gloam's new post-quantum vault** on Elysium (`0x10c4b04c78c9d4713877f36f0ded13ac61f487e1`), with proofs
   from Gloam's current SDK. Not the old vault, where deposits and swaps are paused since Dec 7 and Dec 9. Gloam's vault
   is public infrastructure anyone can build on, as Gloam's own launcher does.

Everything else is Gloam's: no owner, every approval set back to zero, nothing held between calls, leftovers from a
refund to this site's treasury.

### Launch, step by step

What the person picks on the page: name, symbol, picture, socials, the Montra launch option, the supply, the first buy
(optional) and where it goes, and the creator fee route.

1. The page carves one private note of exactly `launch fee + first buy` (plus a little HYPE for gas where the first buy
   goes to a fresh address), from the private balance.
2. It works out the fee route (below), the escrow address, a refund note and an exit key, and makes the cash-out proof
   naming the escrow.
3. This site's relay sends `launch(...)` to the launcher. One transaction: note out of the vault, Montra launch, first
   buy handed on.
4. The page saves the launch (token, pool, fee route, the fee seat's key) on the device, encrypted like today's seats,
   so recovery finds it.

What Montra and the chain see: the launcher as creator, the first buy and where it went, the fee route. Not the wallet.

### Creator fees (checked against Montra's docs, Dec 9)

Read from montramarkets.xyz/docs (fees, launching, builders, builder-terms, reference).

**Who controls a pool's fees is the recipient, not the creator.** Montra calls the `launch` caller the creator (here,
the shared launcher), but every fee power sits with the pool's **recipient**:
- `claim(poolId, to)` and `claimTab`: the recipient only. Creator fees are never pushed: they wait in the hook until
  the recipient claims them.
- `updateRecipient(poolId, newRecipient)`: the recipient only, at any time. Unclaimed fees and the fee lever go with
  it. **There is no accept step**, so the page must prove the new address is the person's before handing on.
- `lowerTotalFee` and `lockFee` (the fee lever): the recipient, when it's a single address.
- If `feeRecipients` is empty, the caller becomes the recipient. Through the launcher that would be the launcher, which
  can't claim, so **every launch must name at least one recipient** (the launcher refuses an empty route).

**The routes Montra allows:**

| Route | `feeRecipients` | Who holds the fee lever | How it's paid |
|---|---|---|---|
| **100% to you** (default) | one address, share 10,000: your **fee seat**, or a fresh address of yours | You | You claim when you like. A fee seat claims and sends it back into your private balance as HYPE |
| **A split** | two to four addresses, shares summing to 10,000. Montra makes a `FeeSplitter` clone and the pool pays it | Nobody: "a splitter or the holders cannot pull the lever" | Anyone calls `distribute()`. Each recipient collects its own share and can hand on only its own slot (`rotate`). Shares never change |
| **Holders** | `address(1)` | Nobody, the fee is locked from birth | Paid to the token's holders as rewards |
| **Builder slot** | one slot in a split, at most 20% (Montra's builder terms) | as a split | This site's treasury collects it |

Montra refuses system contracts as recipients (its factory, the pool manager, the vault, the quote token, another
launch's token or splitter). The launcher also refuses itself, Gloam's vault and zero.

**Fee seat.** For "100% to you" the page works out a fee seat's address from a fresh key and names it. The seat is made
only when the fees cover the claim's gas 1.5 times. Then it claims and the HYPE goes back into the private balance. It
runs when the person opens the page, since only their device holds the seat's key. A fresh public address works too,
and is just as unlinked, but the person claims from it themselves and pays its gas.

**Builder code.** Montra pays a builder 25% of the protocol fee on a launch for 90 days, when the launch carries the
builder's code (ERC-8021, appended after the factory call) and the launching contract is registered on Montra's
builder desk. We register `PrivateMontraLauncher` there (proof: its deploy transaction from our wallet).

### Buy, step by step

The same for the first buy at launch and for every normal buy (Bob, Dec 9).

1. The person picks a token, an amount, and where it goes:
   - **A seat**: a new holding seat, worked out from a fresh key. The tokens land at the seat's address in the buy
     transaction. The seat is made later, only when it needs to act (claim rewards or sell back into the private
     balance). Run by the page through the relay, so no gas of your own.
   - **A fresh address**: Gloam's behaviour. Tokens and a little gas HYPE go there. A plain wallet key the person can
     import into any wallet and use for as long as they like, paying its own gas.
2. One note, the escrow, the refund note and the exit key, as in a launch. This site's relay sends `buy(...)`. One
   transaction.

What Montra and the chain see: a buy by the launcher, tokens to a fresh address or a seat. Not the wallet.

### How private a bought token is

Only the person is hidden, not the position. Nobody can tell who bought: the money came out of the shared vault through
a shared contract, and the relay sent it. But the token sits at a public address, a seat or a fresh one, and its
balance, timing and every later move are public. Sending from it to a known wallet makes the link. The Buy screen says
this plainly.

Fees and rewards a seat collects come back into the private balance when the person opens the page and they are worth
more than 1.5 times the gas. It is not automatic in the background: only the person's device holds the seat's key.

### What stays on seats

| Action | How |
|---|---|
| Claim creator fees privately | Fee seat, made on first claim (above) |
| Hold for holder rewards, claim them | Holding seat, as now. Montra's `pushRewards` (anyone, for a 0.25% bounty) pays only addresses with no code, so it reaches a fresh address, and a seat **only until the seat is made**. Once made, the seat claims its rewards itself |
| Sell back into the private balance | Holding seat, as now (`sellPrivately`) |
| Buy more of a token already held | Launcher buy with the holding seat's address as `to`. No seat call |

Existing mines and holdings keep working unchanged. Recovery reads both the old seat records and the new launcher
events (`PrivateLaunch`, `PrivateBuy`).

### Gas

Gloam's post-quantum proofs cost about 6 to 9 million gas each to check on chain. Elysium allows 32 million per
transaction. A launch or a buy checks one cash-out proof, plus Montra's own work. A forced refund checks one deposit
proof. Both are measured on a mainnet fork before anything ships. **Decided Dec 9:** if the refund path comes close to
the limit, it is dropped, and a cash-out sent alone leaves only by the exit key.

## Kept apart from Cloak core

| | How |
|---|---|
| The contract | `PrivateMontraLauncher`, in this repo, with its own deployment record |
| The relay | Its own relay: the same keeper code run as a separate service with its own wallet, allowing only this site's contracts. Cloak's keeper and its allowlist are not touched |
| Cloak's SDK | Used as a library, as today (`vendor/`). The launcher's calls live in `projects/montra`, not in the SDK |
| Seats and receive addresses | The seat and receive contracts this site already uses, as they are, unchanged. When Cloak core redeploys them on Gloam's new vault, this site points at the new ones |
| Name | Privacy on Elysium only. Independent and unofficial, as the README says |

## What changes in this repo

| Where | Change |
|---|---|
| `contracts/` (new) | `PrivateMontraLauncher` and its fork tests against Montra's live registry, factory, router and pools, with real post-quantum proofs |
| `relay/` (new) or a separate service | This site's own relay for the launcher's calls |
| `projects/montra` | `launchPrivately` and `buyPrivately` through the launcher: escrow key, refund note, exit key and signature, the fee seat's address. Fee seat and holding seat made lazily. Recovery reads launcher events |
| `apps/web`, the Montra page | Launch and Buy in one step instead of three. Buy asks where the tokens go: a seat or a fresh address |
| `README.md` | The launcher, its address, and the relay |

## Tests

- **Contract, on a fork of Elysium mainnet:** launch and buy in HYPE and in each listed asset Montra pairs with; a copied
  proof with each field changed is refused; the cash-out sent alone ends in the refund note; a full vault ends in an
  exit; Montra's factory or router moved means a revert with the note still in the vault; a fee route naming the
  launcher, the vault or zero is refused; gas under 32 million for every path.
- **End to end on the same fork:** a launch with a 100% fee seat, trades to make fees, then the fee seat made, claimed
  and the fees back in the private balance. A buy into a holding seat, rewards pushed to it, then sold back into the
  private balance. A buy to a fresh address.
- **Mainnet:** Montra is mainnet only, so after the fork runs, one small launch and one small buy with Bob's approval.

## Decisions (Bob, Dec 9)

1. Our own launcher, ahead of Gloam's.
2. Every buy offers a seat or a fresh address, for the first buy and for normal buys.
3. "100% to you" is the default fee route. Splits, holders and the builder slot are options.
4. The refund path is dropped if gas gets tight. The exit key stays.
5. Privacy on Elysium stays apart from Cloak core: its own contract and relay, no changes to Cloak's vaults, router or
   keeper.
6. The Montra vault idea is shelved (below).

## Open questions

1. Which wallet is this site's treasury (refund leftovers, the builder slot)?
2. Where the relay runs (a second Render service next to Cloak's, or elsewhere)?
3. Seats and receive addresses today sit on Gloam's old vault. This site can only use seats on the new vault once
   Cloak core redeploys them there for the post-quantum move. Wait for that, or launch with "fresh address" only first?
4. Status: written, not reviewed by Bob yet. Nothing gets built until it is.

---

## Deprecated: a vault for Montra tokens

**Shelved Dec 9 (Bob): too much work and custody for now. Kept here in case we need one later.**

The idea: one vault, run by this site, that admits every Montra token automatically, so a buy lands as a private note
and the position itself is hidden, not just the buyer. A buy would then offer a third choice, "into our vault", next to
a seat and a fresh address.

**How it would have worked.** Gloam's open-source vault code (MIT), plus an admission rule anyone can trigger: the
vault checks from Montra's own contracts, never from the token's own answers, that Montra's registry knows the token's
hook, that the hook holds a pool for this token registered by Montra's factory, and that the token's code is Montra's
`LaunchToken`. Each admitted token gets small default caps (for example 1% of supply per deposit and 10% in total),
raised only after 3 days in public. The launcher would buy with a HYPE note from Gloam's vault and deposit the tokens
into the Montra vault as a note (made for the minimum accepted, since Montra's router swaps exact input), and sell the
reverse way.

**Why it was shelved, and what anyone reviving it must solve:**
1. **Custody.** We would hold everyone's Montra tokens in a contract we run, and answer for it.
2. **Holder rewards are lost.** Montra pushes rewards only to addresses with no code, and the vault can't claim for its
   notes, since nobody knows who holds what inside it. Shielded holders earn nothing (or, if Montra excludes the vault
   via `isExcluded`, its share goes to the public holders).
3. **A small crowd.** A new vault starts empty, and a token with three private holders hides them poorly.
4. **Proofs.** It should use Gloam's post-quantum proof checker, and the SDK must prove with it. A swap into it checks
   two proofs (about 13 to 15 million gas) plus the swap.
5. **Montra's token.** `LaunchToken` has `buyTaxRate`, `sellTaxRate`, `taxBps` and a `custodian`. A transfer in and out
   must always move the exact amount, and nothing may freeze the vault's balance. Never checked.
6. **Fake tokens and Montra changes.** Admission reads Montra's registry and hook. A new Montra hook would need its own
   review.
