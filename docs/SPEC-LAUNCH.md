# Private launching (spec)

*Privacy on Elysium, 19 Dec 2026. One of two separate projects: this one launches tokens, `SPEC-TRADE.md` trades
them. Neither imports the other, so either can break without breaking the other.*

Part A is the technical spec: what was built, how, with which contracts and rules. Part B explains the same thing in
plain words, with examples and scenarios. Part C is recovery (what happens when a device is lost), in both forms.
Part D is what's still to do.

This replaces the first, Montra-only launcher (`projects/montra/contracts/CloakMontraLauncher.sol`), which was never
deployed. Its design carries over; it is now one launcher for every launchpad.

---

## Part A: technical spec

### A.1 What it does

A creator launches a token on a launchpad (Montra, Ascend, Kalos, and more later) and pays for it from their
**private balance** in Gloam's vault. On chain, nothing names the creator's wallet: not the launch, not the token's
creator, not where the fees go.

### A.2 Code and contracts

| Piece | Where | What it is |
|---|---|---|
| Launch library | `projects/launch/src/index.ts` | Launches, claims, repoints, recovers. The same code for every launchpad. |
| Launchpad modules | `projects/launch/src/pads/{montra,ascend,kalos}.ts` | Turn the creator's choices into a launch for that launchpad (`PadLaunch`). |
| CloakLauncher | `projects/launch/contracts/CloakLauncher.sol` | The one launcher. It makes the fee box and hands the launch to the launchpad's adapter. Keeps the list of adapters. |
| Pad adapters | `projects/launch/contracts/pads/{MontraPad,AscendPad,KalosPad}.sol` | One small contract per launchpad: how to launch there with the box as fee recipient, and how the box pulls its fees. |
| CloakLaunchBox | `projects/launch/contracts/CloakLaunchBox.sol` | One per launch (a minimal clone). Takes the creator fees and can only forward them to the creator's receive address. Permanent, ownerless. |
| CloakNoteEscrow | `projects/launch/contracts/CloakNoteEscrow.sol` | A one-launch drop-off point for the one-transaction launch (A.6b): the vault pays a note into it, and only the launcher opens it, once. |
| Build | `npm run build:launch` | solc 0.8.28, into `projects/launch/src/contracts.json`. |

None is deployed on mainnet yet (`LAUNCHERS` is empty): an independent review of the new launcher comes first.

### A.3 Launchpads, and how new ones are added

Every launchpad gets an adapter (`ICloakPad`) that keeps the same rules:

- it launches only when the launcher calls it, with the launch's HYPE;
- it uses exactly the salt the launcher gives it (bound to the sender, A.6);
- the box is a creator-fee recipient exactly once, and nothing else in the launch can point fees elsewhere;
- the first buy's tokens and every leftover (HYPE, wrapped HYPE, the pairing) go back to the sender; the pad keeps nothing;
- `pull()` is run by the box (by delegatecall) and only calls the launchpad to bring the box's fees in.

| Launchpad | Contract it calls | Pairings the vault can take back | First buy | Fees come in | How the box pulls |
|---|---|---|---|---|---|
| Montra | the factory from Montra's registry (`launchWith`, our builder code appended) | HYPE, KNTQ, USDC | HYPE pairing only | the pairing | hook `claim`, or the fee splitter |
| Ascend | EscrowFactory (`0x63f6…4d19`) | WHYPE, USDC | WHYPE pairing only (the pad wraps it) | WHYPE (the box unwraps it to HYPE) or USDC | launchpad `collect`, then the creator escrow's `claim` |
| Kalos | factory `0x1331…Bad62E`, this chain only | HYPE, USDC | HYPE pairing only | the pairing | hook `claim` for the box's slot |

**Ascend's creator fee.** The creator picks 1% to 10% on every buy and sell (`fee` in pips, 10_000 = 1%), fixed at
launch, 1% by default as on Ascend's site. Ascend's own share (0.65% at first) is inside it. Ascend's factory refuses
less than 1%, including 0 (read by eth_call, Dec 2026), so `ascendLaunch` refuses it before anything is sent.

**Ascend's opening tick.** Ascend's factory takes only the opening tick its own site sends, and refuses any other
with error `0x18a64f93`. Ascend can change it. By 24 Dec 2026 the WHYPE tick had moved from -166000 to -166600, so
HYPE-paired Ascend launches failed until `ASCEND.startTick` in `projects/launch/src/pads/ascend.ts` was updated (the
USDC tick, -400600, is unchanged). The pad contract takes the tick from the launch's params, so a change needs only
the client, never a new pad. If the error comes back, read the tick from Ascend's latest launch (word 6 of its
factory call) and update that constant.

**Listing (the only admin power).** Pads are added and never removed or changed. A pad can't reach a box made before
it (each box keeps the pad it was made with). The launcher starts **closed**: nobody can launch, and the admin adds
pads at once (Montra and Ascend at deployment). `deployLauncher` lists them, checks the list, and only then calls
`open()`. So nobody can push a launch in between and force the setup's second pad into the queue. Once open, the
admin can only *queue* a pad, which anyone can add once **48 hours** have passed, in public. The admin can also
cancel a queued pad, hand the role on (offer and accept), or give it up for good. Giving it up also **closes the
list**: a pad still queued then is never added. The admin holds no money and can't touch boxes, pads, launches or
anyone's funds. It should be a multisig.

**Our app only uses our own pads.** Listing a pad on the launcher doesn't make the app use it. The app keeps a
committed list of our deployments (`DEPLOYMENTS` in `projects/eloscape/src/deployments.ts`): each launcher's address,
and the pad address we deployed for each launchpad. `padIdOf` looks for the pad **at that address**, never by the name
a pad reports. A pad someone else got listed, even one that calls itself "Kalos" (a compromised admin, say), is never
used, and neither is a launchpad our list doesn't name yet. So even a compromised admin can't route a creator's launch
or fees through a pad of its own.

**Kalos goes live this way.** The launcher deploys with Montra and Ascend. Kalos's adapter is queued after go-live,
and is added 48 hours later. Adding Boxer, Ellis Pump or the next launchpad is the same: one adapter contract (about
100 lines), one module in `src/pads/`, a fork test, then the queue.

### A.4 Which pairs can be launched against

A launch's creator fees are paid in the token it is paired with. They must be able to go back into the private balance,
so **a launch may be paired only with an asset Gloam's vault holds**: HYPE, KNTQ and USDC today. `launchPrivate`
checks the fee asset against the vault's live deposit limit and refuses any other. The launch itself is always paid in
HYPE (the launchpad's fee and the first buy, sent as value; anything unused comes back).

### A.5 Keys: everything comes from the private account

The private account's seed (`core.keys.noteSeed`) gives, for the creator's k-th launch (k = 0, 1, 2, …):

- **launch address** `devAccount(core, k)` (tag `"cloak-launch-dev-v2"`): an ordinary address that sends the launch,
  keeps the first buy's tokens and a little gas, and sends the claims.
- **box controller** `boxController(core, k)` (tag `"cloak-launch-controller-v2"`): never sends a transaction; it
  only signs a claim with a gas refund, and a repoint.
- **fee destination**: receive address number `routeIndex(core, k)` of the private account. The index is hashed from
  the seed and k (2^41 plus a 40-bit hash), because a receive address's index is public when it shields, and plain
  indexes (base + k) would count a creator's launches. Repoint j uses `routeIndex(core, k, j)`.

`nextLaunchIndex` finds the first unused k: after every launch recovery finds, and after every launch address that
holds money or has sent anything (a failed launch's money is never mixed with a new one).

### A.6 Launching

There are two ways, making the same launch (same launcher, pads, box and recovery):

- **One transaction through our keeper** (`launchFromNote`, A.6b): the default once our keeper is live.
- **Two steps** (`launchPrivate`, below): a cash-out to the launch address, which then sends the launch. It needs only
  what Cloak's relay already sends, so it works even without our keeper.

Either way the creator may name **`buyTo`**: an address of their choice that gets the first buy's tokens instead of
the launch address (a cold wallet, a locker, a fresh address). It is public from there on, so the app warns against
naming the wallet the private balance came from.

#### Two steps: `launchPrivate`

1. **Choose.** A launchpad module builds the `PadLaunch`: `montraLaunch(pub, input)`, `ascendLaunch(input)`,
   `kalosLaunch(pub, input)`. Each checks the launchpad's own rules (Montra's live opening, Kalos's market-cap bounds
   and pause, no first buy on a token pairing).
0. **Retry check.** If the k-th launch already landed (its `Launched` event, sent by k's launch address), it is
   returned as it is, and nothing is paid again. If the launch address has a send still pending, it waits.
2. **Cost.** `launchCost` = the HYPE sent, plus gas for the launch and 2 claims at the most gas a claim may be given
   (3M), at twice today's gas price, plus Gloam's exit fee on the note. Later claims top this up only when it runs low.
3. **Cash out.** One private HYPE note leaves the vault to the launch address (sent by the relay). Skipped when an
   earlier try already funded it.
4. **Launch.** The launch address calls `launcher.launch(padId, params, {controller, destination}, salt)`. The salt
   comes from the seed and k (`launchSalt`), so a retry can only ever make that same box, which fails if the first
   try landed: a launch is never made, or paid for, twice. The launcher
   binds the salt to the sender (`keccak(sender, salt)`), makes the box at a CREATE2 address from the controller and
   that bound salt (`predictBox` gives it in advance, so the params can name it), and calls the pad, which launches.
5. **Event.** `Launched(token, controller, sender, padId, poolId, box)`, with token, controller and sender indexed.

**Why the salt is bound to the sender.** Someone who copies a launch transaction and sends it themselves gets a
different box (and a different launchpad salt). Their copy names the creator's box in its fee route, which isn't
theirs, so the pad refuses it, and the creator's own launch still goes through. Nobody can take over a creator's box
or make their launch fail by copying it.

Measured on a fork: about 1.2M gas on Montra, 5.5M on Ascend, 2.0M on Kalos.

### A.6b One transaction: `launchFromNote`

The pattern of Gloam's launcher, on our launcher and sent by our keeper (Cloak's relay doesn't send launcher calls):

1. **Cost.** `noteLaunchCost` = the HYPE the launch sends + gas for 2 claims (as above) + **the keeper's tip** (its gas
   at 1.5 times today's price: the launch, the note's spend, and writing the proofs to Gloam's proof stage in parts),
   plus Gloam's exit fee on the note.
2. **Prove.** One private HYPE note of exactly that amount, a **refund note** made in advance (the note less the
   vault's highest possible exit fee and the tip), a **one-time exit key** from the seed and the note (`exitKeyFor`), and a
   deadline (30 minutes). The note's unshield proof names a **one-time escrow**: an address CREATE2 derives from the
   note, the launch (pad, params, box, salt, where everything goes, the tip), the refund note, the exit key and the
   deadline. Changing anything names another escrow, and the vault refuses the proof.
3. **Sign.** The box's controller signs the escrow (`controllerDigest`), so nobody can launch under someone else's
   controller with a note of their own.
4. **Send.** Our keeper sends `launchFromNote` (in parts: two proofs are about 215 KB, one transaction takes
   85,000 bytes). In one transaction the vault pays the escrow, the launcher opens it, pays the keeper its tip, and
   launches as `launchPrivate` would for the k-th launch address: the same box address, the first buy to `buyTo` or
   the launch address, and every HYPE left over to the launch address for its claims.
5. **If the note was taken out alone** (anyone who sees the proof can send the unshield by itself): the money waits in
   the escrow, which only the launcher opens. The keeper's same call then puts it back into the vault as the refund
   note (no launch, but the tip is still paid: the keeper's work is the same, and nobody can have it send refunds
   for free), and the app throws `LaunchRefunded`. If even that can't land (the vault's deposit limit is full), the
   creator resends the call later, or `noteLaunchExit` has the exit key sign the money out to an address of their
   choice. Both need the prepared launch, which the app is handed before sending (`onPrepared`) and gets back on
   any error (`err.prepared`): it keeps it until the launch lands.

**A k launches once, whichever way.** The box comes from k's controller and launch address, so a second attempt for
the same k (a retry, or the other way) fails before its note leaves the vault. The launchpad's salt comes from the
controller too: a note launch may name any launch address as `gasTo`, so someone who read a creator's launch address
and salt from its staged parts could otherwise launch first with them, under a controller of their own, and take the
creator's launchpad salt (reproduced on the fork before the fix). `launchFromNote` also returns a launch
that already landed, like `launchPrivate`.

**The keeper's rule.** It sends a `launchFromNote` only when the call tips its own address at least what the call
costs in full (every part write and the call, estimated at the price when it sends, checked again just before), and
passes a simulation (a made-up proof or a copied call with another signature fails there, free). The refund path
pays the tip too. Launches are capped at 3 per note a day. Just before the call itself (after the parts), the keeper
simulates it once more and doesn't send it if it would fail now. **What's left:** someone who spends their own note
elsewhere while its parts are being written makes the keeper pay those part writes (no tip, no call); it's bounded by
their share of the keeper's failed sends each hour, and costs them a cash-out each time.

**Measured on a fork** (`npm run test:launch:note`): the call itself is the launch plus about 8.9M gas (10.0M in all on
Montra, 14.4M on Ascend, well under a transaction's 32M); the part writes about 27.5M. At today's mainnet gas price
(0.5 gwei) that's about 0.02 HYPE of keeper gas per launch, which the tip pays. The two-step way costs the creator
nothing for the cash-out's gas (Cloak's relay pays it), so it stays as the cheaper fallback.

### A.7 Creator fees: `claimFees`

- **HYPE fees** (Montra or Kalos HYPE pairings, Ascend WHYPE). The controller signs `claimWithRefund(refund,
  refundTo = the launch address, …)`. The box pulls the fees, unwraps WHYPE, pays the launch address back for gas, and
  forwards the rest to the destination, which is then shielded (`collectReceived`). It only claims when the fees are
  worth at least 1.5 times the gas. What's already waiting is shielded either way.
- **Token fees** (KNTQ, USDC). The box has no HYPE to refund from, so the launch address sends the open `claim()`
  itself and pays the gas. The token at the destination is shielded with `collectAsset`, within the vault's deposit
  limits; what doesn't fit waits for the next sweep.
- **What's claimable** (`feeView`) is read by running `claim()` as a call, so it is right for every launchpad.
- **Gas.** A pull that fails for want of gas makes the claim fail, so a claim sent with too little gas can't quietly
  skip the fees. The box checks what's left after a failed pull, and also passes on the pads' own `OutOfGas()` (a
  pad reports it when the launchpad's call inside it ran out). Some launchpads still swallow such a failure
  deep inside their own code (Ascend does), so `claimGasOf` raises the gas until a claim brings what a claim with
  plenty of gas brings.
- **Where the fees go** is read from the box at each claim (`destination()`), so a repoint made from another device is
  followed.
- **Repoint.** `repointBox` points future fees at another receive address of the launch, or outside if the creator
  wants. It is signed by the controller.
- Anyone may call `claim()`; it can only ever pay the destination.

### A.8 The first buy's tokens, and leftover gas

The first buy's tokens stay at the launch address (`devBalance`), or at `buyTo` when the creator named one; selling
them is trading's job. `reclaimLaunchAddress`
sends a launch address's spare HYPE to the launch's receive address in one plain transfer, and the relay shields it.

### A.9 What anyone can see

| Seen on chain | Links to the creator's wallet? |
|---|---|
| A vault cash out to a fresh address (two steps), or our keeper's one-transaction launch | No: the vault's proof hides which note paid |
| That address launching through the launcher | No: the address is new and derived from the private seed |
| The launchpad's creator field | The launchpad's adapter, the same for every private launch there |
| Fees going to a fee box, then to a receive address, then into the vault | No: the receive address belongs to the private account, not the wallet |
| The receive address's index | A hash: it doesn't count launches |
| The first buy at the launch address | Visible as a holder, unlinked |
| The first buy at a `buyTo` the creator named | Whatever that address is: the creator's choice, public |

---

## Part B: in plain words

### B.1 The picture

Think of **Gloam's vault** as a big shared safe used by everybody. Your **private balance** is your share of what's in
it. Nobody looking at the safe can tell whose share is whose. When money leaves the safe, nobody can tell whose share
it came out of.

Launching privately means: money comes out of the safe, does the launch, and the fees the launch earns go back into
the safe, without your wallet ever showing up.

The pieces:

- **The launcher** is one common contract that does every private launch, on any launchpad it knows.
- **An adapter** is a small plug for each launchpad: one for Montra, one for Ascend, one for Kalos. On each launchpad,
  the adapter shows as the token's creator, for *every* private launch there, so the creator field tells nobody
  anything: like every parcel showing the same courier company instead of a sender's name.
- **The launch address** is a fresh, single-use address made just for this one launch, worked out from your private
  account. It's like a prepaid card bought for one purchase.
- **The fee box** is like a post-office box with a forwarding order: whatever arrives is forwarded to one address of
  yours, and nowhere else, forever. No one owns it, so no one can steal from it.
- **Your receive address** is like a numbered deposit slot belonging to your private account. Money dropped there can
  be put into the safe under your name, and only you can do that. The slot numbers are scrambled, so nobody can count
  your launches from them.

### B.2 Adding a launchpad

New launchpads get a new adapter. Before the launcher opens, the team adds adapters straight away (Montra and Ascend).
After that, a new adapter has to be announced publicly and wait 48 hours before it can be switched on, so everyone
can look at it first. Adapters are never removed or swapped, and a new adapter can't touch any fee box made before
it. Our app also has to be updated with the new adapter's address before it uses it: an adapter someone else gets
listed is ignored, whatever it's called. That's how Kalos will be added after go-live, and how Boxer or Ellis Pump
would be.

### B.3 Example: Alice launches on Montra, paired with HYPE

1. Alice has 40 HYPE in her private balance. She picks Montra, fills in name, symbol and picture, picks a HYPE
   pairing, and asks for a 0.5 HYPE first buy.
2. The app works out the cost: Montra's launch fee + 0.5 HYPE + a little gas money. One private note of that size
   leaves the safe to her brand-new launch address. Anyone watching sees "the safe paid some address", and that's all.
3. The launch address asks the launcher to launch. The launcher makes the fee box, and Montra's adapter launches with
   "the creator's fees go to that box". The first buy lands at the launch address.
4. People trade. Every trade pays a fee; Alice's share piles up for her fee box.
5. Alice taps "Claim fees". The box pulls the fees, pays back the gas, and forwards the rest to her receive address,
   which goes into the safe. On the fork, after 30 HYPE of trading, her private balance went up by 0.36 HYPE. Her
   wallet never moved.

### B.4 Example: Ascend with USDC, and Kalos

- **Ascend, USDC pairing.** The launch is paid in HYPE (Ascend charges no launch fee; it's just gas), with no first buy.
  Fees come in USDC: claiming sends the USDC to her receive address, and it goes into the safe as private USDC.
- **Ascend, HYPE pairing.** Ascend pays fees in wrapped HYPE; the fee box unwraps it, so Alice gets plain private HYPE.
- **Kalos.** Alice picks a starting market cap within Kalos's limits (15 to 1,500 HYPE today) and a fee tier. It works
  like Montra.

### B.5 One transaction, and choosing where the first buy goes

With our keeper, Alice's launch is one transaction. Her one private note goes into a one-time locker that only the
launcher can open, and only for exactly the launch she signed: the launch, the keeper's pay for sending it, and her
launch address's gas money, all at once. Her launch address never sits holding HYPE before the launch. It costs her a
small tip to our keeper (about 0.03 HYPE at today's gas price) instead of nothing, because Cloak's relay pays the
two-step cash-out's gas but doesn't send launches.

Alice can also say where the first buy goes: her launch address (the default), or an address she picks. That address
is public from then on, so she shouldn't pick the wallet she shields from.

### B.6 Scenarios

- **The launch fails half way.** The HYPE is sitting at the launch address. Tapping "Launch" again uses that same
  address and money; nothing is paid twice. Or "Bring it back" returns it to the private balance.
- **The app errors, but the launch actually landed.** Tapping "Launch" again finds the launch that landed and shows
  it. It doesn't launch a second token or pay again.
- **The phone dies right after fees come home** (before the app could post the note's sealed memo). Nothing is lost:
  the new phone rebuilds that note from the chain (C.1).
- **Someone copies Alice's launch transaction** and sends it first. Their copy gets a different box, so it fails, and
  Alice's own launch goes through. With the one-transaction launch, a copy changed in any way is refused by the vault,
  and an unchanged copy just sends Alice's own launch.
- **Someone takes Alice's note out of the safe by itself** (they saw her proof). The money waits in her one-time
  locker. Our keeper's call then puts it back into her private balance instead of launching, and she can launch
  again. If even that can't happen, her one-time exit key takes it out to an address she picks.
- **Someone fakes a launch "for" Alice** (using her box signer's public address). Her app only believes launches sent
  by her own launch addresses, so it ignores the fake.
- **Someone calls Alice's fee box "claim"** for her. Fine: the box can only pay Alice's address. They paid the gas,
  Alice got the fees. If they send it with too little gas, it just fails.
- **Alice wants her fees to go elsewhere.** She repoints the box: to another of her receive addresses (still private),
  or outside if she chooses.
- **The fees are tiny.** A HYPE claim waits until the fees are worth 1.5 times the gas, so she never loses money
  claiming.
- **The safe is full for USDC right now** (it has a total limit per asset). The USDC waits at her receive address, and
  the next claim moves it in.

---

## Part C: recovery

### C.1 Technical

Nothing about a launch lives only on the device. Everything is recomputed from the private account's seed plus the
chain:

| Lost on the device | Found again by |
|---|---|
| The private balance | The SDK re-reads the vault's sealed memos (`GloamPrivate.unlock` with no saved records). |
| Which launches exist | `recoverLaunches(pub, core, launchers)`: for k = 0, 1, 2, …, the `Launched` events with k's controller **and** sent by k's launch address, on every launcher in the list; stop after 5 indexes in a row whose launch address was never used (no launch, no send, no money). |
| Each launch's box, token, pool, launchpad, fee asset | The `Launched` event, and the box's own fields (`pad`, `feeAsset`, `wrapped`, `destination`). |
| Where fees go | The box's `destination()`; `destinationIndex` tries the launch's own receive address and up to 8 repoints. |
| The launch address and its key | `devAccount(core, k)`. |
| The first buy's tokens | `devBalance` at the launch address. |
| Unclaimed fees | `claimFees`, from any device. |
| Leftover gas or a failed launch's money | `reclaimLaunchAddress(k)`. |
| A fee note whose sealed memo never went out (the device was lost mid-claim) | `recoverNotes` (eloscape). Every note the app makes is **derived** from the seed and its asset and amount (`notes.ts`), and the vault logs every shield with its asset and amount. So the new device recomputes the note and checks that it's in the vault. This covers HYPE and token fees alike, and every other app's notes. |

**Proved on a fork** (`npm run test:launch:client`). Alice launches on Montra (HYPE), Ascend (WHYPE, then USDC) and,
after Kalos is queued and added 48 hours later, on Kalos. Traders trade each, and she claims fees into her private
balance. A stranger fakes a launch under her first box's signer. Then she loses her device. A fresh unlock finds all
four launches (and not the fake), with the right launchpads, boxes and fee assets, and the next free index. She claims
Kalos's fees, repoints the Montra box and claims again, and brings a launch address's leftover gas home. Also proved:
a retry of a landed launch pays nothing; a second pad named "Kalos" listed before ours is never used; and a HYPE fee
claim whose memo was dropped is rebuilt by a new device from the chain alone.

One-transaction launches are found the same way: their `Launched` event names the k-th launch address as the sender
(`npm run test:launch:note` also checks: Montra with the first buy sent to an address of Alice's choice, Ascend, a
two-step launch with `buyTo`, a k never launching twice, the keeper refusing untipped, under-tipped, re-signed,
redirected and replayed launches with no note moving, a note taken out alone coming back as the refund note, another
taken out by its exit key, someone launching first with Alice's launch address and salt under their own controller
without blocking her, and a new device finding every launch).

### C.2 In plain words

Your private account is like a master key. Every launch's pieces (the prepaid launch address, the fee box's signer,
the deposit slot) are cut from that master key in a fixed order: launch 0, launch 1, launch 2… A new phone can cut the
same keys again and check the chain: "was there a launch sent by address 0? yes. Address 1? yes. Address 2? no… no…
no… done." Then it knows every launch, on every launchpad, its fee box, and what's waiting, and can claim or bring back
everything.

**What you must not lose is your wallet**: the master key is made from it. Losing the phone, the browser or the app
data is fine.

---

## Part D: still to do

- Deploy with Montra and Ascend (admin: a multisig), record the launcher and pads in `DEPLOYMENTS`, and queue Kalos
  after go-live (then add its pad address to `DEPLOYMENTS`).
- On Ascend, a claim sent with the gas a wallet estimates can succeed and bring nothing, because Ascend swallows the
  out-of-gas failure inside its own code. No fees are lost. Our app sizes the gas by simulation (`claimGasOf`); other
  callers should do the same.
- Retire the old Montra-only launcher code in `projects/montra` once the new one is live.
- The web launch screen on the new client: pick a launchpad, then its pairings and options; launch through the keeper by default (two steps when it's down), and an
  optional "send the first buy to" field with a warning against the shielding wallet.
- Deploy the keeper with the launcher's address (`LAUNCHERS`, until it's in `DEPLOYMENTS`).
