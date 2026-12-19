# Private trading (spec)

*Privacy on Elysium, 19 Dec 2026. One of two separate projects: this one trades tokens, `SPEC-LAUNCH.md` launches
them. Neither imports the other, so either can break without breaking the other.*

Part A is the technical spec. Part B explains it in plain words, with examples and scenarios. Part C is recovery, in
both forms. Part D is the keeper. Part E is what's still to do.

---

## Part A: technical spec

### A.1 What it does

A trader buys and sells tokens on Montra and Ascend **from their private balance** in Gloam's vault, and what a sale
brings goes **back into the private balance**. On chain, the trader's wallet never appears. The screen looks like
normal trading (token page, buy, sell, holdings with a "private until" date); there are no keys to show or save.

### A.2 Code and contracts

| Piece | Where | What it is |
|---|---|---|
| Trading library | `projects/trade/src/index.ts`, `pads.ts` | Markets, quotes, buy, sell, roll-over, recovery, rescue. Reads the launchpads itself (`pads.ts`); does **not** import the launch code. Shared base: `projects/eloscape` (seats, vault config, `collectAsset`). |
| CloakTradeRouter | `projects/trade/contracts/CloakTradeRouter.sol` (`npm run build:trade`) | Exact-input swaps through Elysium's Uniswap v4 PoolManager, one or more hops, on any pool whatever its hook (Montra's, Ascend's, …). |
| Seats | Cloak's live escrow CloakGloamBids `0x9c72…8596` | Used exactly as its code allows; nothing new deployed for seats. |
| Our keeper | `services/keeper` | Sends every private transaction (Part D). |

**CloakTradeRouter**, in full:
- `swap(Order)` with `Order = {route: Hop[], amountIn, minOut, deadline, nativeIn, nativeOut, wrapper, tipTo, tip, to}`
  and `Hop = {PoolKey key, bool zeroForOne}`.
- What a trade brings goes to `to`, or to `msg.sender` when `to` is zero (the usual: it stays in the seat); native
  change always goes back to `msg.sender`. The order is inside the seat's signed call, so whoever sends it can't
  redirect it. `to` can't be the router or the PoolManager.
- Native HYPE in or out. When a pool trades WHYPE (Ascend), it wraps on the way in and unwraps on the way out.
  Tokens in are pulled from the caller (approve first).
- Checks: deadline, non-empty route, hops that join (each hop's input is the last one's output, and later hops must
  consume exactly what the previous gave), `msg.value` exactly right, `minOut`.
- An optional tip in native HYPE to `tipTo` (the keeper): out of the native output on a sale, otherwise from
  `msg.value`.
- Holds nothing between calls; refunds leftover native; refuses plain HYPE sent to it.
- No owner, no upgrade, no storage. 5.2 KB.

### A.3 Markets: which tokens, against what

A token is tradable privately when its pool pairs it with an asset Gloam's vault holds, because the sale's proceeds
must go home: **HYPE, KNTQ, USDC** today, each also checked live (`vaultTakes`: the vault's `depositLimit` > 0)
before every buy.

`findMarket(token)` works from the token address alone:
- **Montra** (`montraMarket`): the token gives its pool id and hook, and the hook gives the key. If the pairing is HYPE,
  KNTQ or USDC, one hop, paid in that pairing. If the pairing is a Montra token that is itself paired with HYPE, two
  hops paid in HYPE. Anything else is refused.
- **Ascend** (`ascendMarket`): the key is built: the pairing is WHYPE, KNTQ or USDC (in that order), the fee is the
  dynamic-fee flag `0x800000`, ticks are 200 apart, and the hook is the launchpad. The launchpad's `poolCreator(poolId)`
  confirms it. A WHYPE pool trades as native HYPE (the router wraps and unwraps).

Quotes: a HYPE buy is simulated through our router; anything else uses Montra's router `quoteExactIn` hop by hop
(it quotes any v4 pool; on the fork it matched our router's own result exactly on an Ascend pool). Before each real
trade, the order is also simulated from the seat itself. The bound is measured from the **quote the trader confirmed**
(`quoted`, scaled to the amount really traded), not only from the price at that moment: `minOut` = the higher of the
two, minus the slippage (3% by default, at most 50%). If the price has already moved past the slippage from the
confirmed quote, the trade is refused before money moves (for a buy, before the seat is even opened). Someone who
moves the pool between the quote and the trade can't drag the bound with it.

The router refuses orders that would lose money by mistake: a tip with no recipient (it would be burned), a native
first or last pool not paid or paid out natively, and a pool that takes or gives the wrong sign (a broken hook). Its
`Swapped` event reports what the first pool really took (`paid`), which is less than the order's input when the pool
stopped at its price limit and the rest was refunded.

### A.4 Holdings are seats

A **seat** is a one-time account in Cloak's escrow (CloakGloamBids). Its address is fixed by its key
`{nullifier, amount, auction, ownerKey, fallbackTo, exitAfter}`:

| Key field | For a trading seat |
|---|---|
| `nullifier`, `amount` | The HYPE note that opened it (its key note). |
| `auction` | The router it was opened for: the label that marks it a trading seat. It keeps trading through that router for its whole life. Our routers are a committed list (`DEPLOYMENTS.tradeRouters`, newest first); new seats use the newest. |
| `ownerKey` | `core.exitKeyFor(nullifier)`: only the private account can sign for the seat. |
| `fallbackTo` | The seat's **rescue address**: a key derived from the private account (`rescueAccount(core, fallbackIndex(nullifier))`), never shown. |
| `exitAfter` | Opening day + one of 7, 30, 90, 180, 365, 730 days (default 365): the "private until" date. The day is taken from the chain's own clock (`openSeat`), as recovery rebuilds it: a device whose clock is off still opens a seat recovery finds. |

Escrow rules used: `ownerCall` (any target but vaults and the escrow itself, signed by the owner key) for approvals
and swaps; `finish` (owner-signed) returns HYPE to the vault as new notes; `exit` (owner-signed) sends everything to a
chosen address; `exitAfterTimeout`, after `exitAfter`, lets anyone push what it holds to `fallbackTo`. That last
one is why the fallback is a rescue address we control: tokens pushed there can still be sold.

Each seat also has its own **receive address** for proceeds: receive address number `saleReceiveIndex(nullifier)` =
4,000,000,000 + (nullifier mod 10⁹). `finish` can only put HYPE into Gloam's vault, so a token pairing (KNTQ, USDC)
goes home through that receive address, which the relay shields (`collectAsset`).

### A.5 The money path: vault → seat → vault

**Buy** (`buyPrivately(acct, setup, market, {amount, slippageBps, days, to})`):
1. *HYPE pair:* one private HYPE note of `amount` is unshielded straight to the new seat's address (the vault's proof
   names the address, so it can't be redirected). That note is the key note.
   *KNTQ/USDC pair:* a small HYPE key note (0.02 HYPE) opens the seat. Then a note of exactly `amount` of the pairing is
   unshielded to the same seat, and the seat approves the router.
2. The seat calls `router.swap` (an `ownerCall` signed by the seat's key, sent by our keeper). The tokens land in the
   seat. That is the holding.
3. *With `to`:* the tokens go straight to that address instead (a cold wallet, a fresh address), and the seat's change
   goes home at once (`bringHome`). Nothing is held privately afterwards, so nothing is tracked.

**Sell** (`sellPrivately(acct, setup, position, {shareBps, slippageBps, to})`):
1. The seat approves the router once (max) and calls `router.swap` for `shareBps` of what it holds.
2. `bringHome`:
   - a token pairing (KNTQ/USDC) goes from the seat to its receive address, which is shielded;
   - anything already waiting at that receive address is shielded too;
   - HYPE goes back by `finish`, last, because finish closes a seat that holds nothing else.
   A partial sale leaves the remaining tokens in the seat, which stays open.
3. *With `to`:* what the sale brings goes straight to that address (a payment out) instead of back to the private
   balance; the seat's change still goes home.

**Roll-over** (`rollOver`): before the timeout, a new seat (0.02 HYPE key note) receives the tokens
(`ownerCall` transfer), and the old seat's leftovers go home. The trader just sees a later "private until".

**Costs.** Gloam's exit fee on each note that leaves the vault. Each trade tips the keeper what it costs the keeper to
send it: the call's gas, measured as the keeper measures it, × today's gas price × 1.5 (at least the setup's least
tip). It comes from the HYPE on a HYPE pair and from the key note on a token pair. The keeper refuses a trade that
doesn't tip at least its gas. The key note's 0.02 HYPE pays for dozens of trades; a seat that runs out is rolled over
(the new seat brings a new key note).

**Slippage.** Every trade's bound comes from a quote: the one the trader confirmed, or else the one taken when the trade
started, before anything was sent. It is never taken from the price at the moment of sending. On a HYPE sale the tip
comes out of the output, and the bound allows for it.

### A.6 What anyone can see

| Seen on chain | Links to the trader's wallet? |
|---|---|
| The vault paying a fresh address | No: the proof hides which note paid |
| That address (the seat) buying and selling through our router | No: a fresh address, sent by our keeper (shared by all users) |
| The seat's tokens going to its receive address, or HYPE back into the vault | No: receive addresses and new notes belong to the private account, not the wallet |
| The seat's lifetime ("private until") | Visible in its key, unlinked |
| A buy's tokens or a sale's proceeds sent to a `to` the trader named | Whatever that address is: the trader's choice, public. The app warns against naming the wallet the private balance came from. |

What is visible: that *some* private user holds *this much* of a token in *this* seat, and when they trade it.
Two holdings of the same person are separate seats with nothing on chain joining them.

### A.7 Limits

- The vault's per-deposit limits (today: 12 HYPE, 1,400 KNTQ, 500 USDC per deposit) are handled by splitting into
  several notes. Its total limits (600 HYPE, 70,000 KNTQ, 25,000 USDC) mean that if the vault is full, proceeds wait at
  the seat's receive address until there is room. Nothing is lost.
- A seat can live at most two years. Roll it over, or it becomes rescuable (A.4, C).
- Fee-on-transfer or rebasing tokens aren't supported (the router checks amounts exactly).

---

## Part B: in plain words

### B.1 The picture

**Gloam's vault** is a big shared safe; your **private balance** is your share, and nobody can tell whose share is
whose. Trading privately means taking money out of the safe, buying a token with it somewhere nobody can trace back
to you, and when you sell, putting the money back into the safe.

The "somewhere" is a **seat**. Think of it as a **numbered locker** at a station:
- Each holding gets its own locker, opened just for it.
- Only your private account has the key, and the key is made from your private account, so you never carry it around.
- The locker isn't in your name. Anyone can see that locker #7 holds 30,000 EQTR, but not whose locker it is.
- Every locker has an expiry date (a year by default, at most two). Before it, you can move the contents to a fresh
  locker (roll-over). If you never come back, after the date the station staff move the contents to your
  **rescue shelf**, which also only you can open.

The **keeper** is a courier who carries your signed instructions to the chain ("locker #7: sell everything"). The
courier can read the instruction but can't change it, because your signature covers every word. It's the courier's
address that shows up on chain, and it's the same courier for everyone, so it reveals nothing.

**The router** is the counter where the locker trades: it takes the payment, does the swap on Montra or Ascend, and
hands the result straight back to the same locker. It has no "send it somewhere else" option, so nobody can
redirect your trade.

### B.2 Example: Alice buys EQTR on Montra with 1 HYPE

1. Alice opens EQTR's page, types 1 HYPE, sees "about 32,000 EQTR", taps Buy.
2. 1 HYPE leaves her private balance and lands in a brand-new locker (minus the safe's small exit fee).
3. The locker buys EQTR through the router. The keeper sends it.
4. Her holdings now show "EQTR: 31,900, worth about 0.95 HYPE, private until 18 Dec 2027".
5. On chain: "the safe paid some address; that address bought EQTR". Alice's wallet did nothing.

### B.3 Example: Alice sells half, then the rest

1. She taps Sell 50%. The locker sells half its EQTR, and the HYPE goes straight back into the safe as new private
   notes. Her private balance goes up by about 0.48 HYPE. The other half stays in the locker.
2. Later she sells the rest. The locker is emptied and closed.

### B.4 Example: a KNTQ-paired token

Alice wants LKNQ, which trades against KNTQ.
1. She pays 40 KNTQ from her private balance. Behind the scenes a locker is opened with a tiny bit of HYPE (its key,
   and money for the courier's tips), and the 40 KNTQ follow it into the locker.
2. The locker buys LKNQ. When she sells, the locker gets KNTQ back and puts it in its own deposit slot (its receive
   address), and the KNTQ goes into the safe as private KNTQ.

### B.5 Example: an Ascend token

Same as Montra. Ascend's HYPE pools use wrapped HYPE (WHYPE), and the router wraps and unwraps automatically, so Alice
pays and receives plain HYPE. A USDC-paired Ascend token is bought with private USDC and sold back to private USDC.

### B.6 Scenarios

- **Alice's phone dies in the middle of a sale.** Say the locker had already sold her tokens for KNTQ, but the KNTQ
  hadn't gone home yet. On her new phone, the app finds the locker, sees KNTQ waiting, and finishes the job:
  +39 KNTQ back in her private balance (Part C).
- **Alice forgets a holding for over a year.** After its date, anyone can push the locker's contents to her rescue
  shelf (the keeper does it). Her app finds them there, sends the shelf a few cents of HYPE for gas, sells the
  tokens, and the money goes back into the safe. Nothing is lost.
- **The keeper is down.** Nothing is lost: holdings sit in their lockers. When the keeper is back, trading resumes.
  If it never came back, any other relay (or the app itself) can send the same signed calls, and after the expiry
  date the rescue path works regardless.
- **Someone intercepts Alice's instruction and edits it** (sell to me instead, sell more, sell later). The signature
  no longer matches, the escrow refuses, and the keeper's check catches it before sending (proven on the fork: "a call
  with a bad signature fails the simulation, unsent").
- **Someone tries to use the courier to do something else with a locker** (call another contract, approve a
  stranger). The keeper refuses (proven: "a Trade seat's calls go only to Trade's contracts", "an approval only for
  Trade's contracts").
- **The safe is full for USDC.** The USDC from a sale waits in that locker's deposit slot, and the next sweep moves it
  in.
- **Alice wants the tokens somewhere else** (her cold wallet, a fresh address for a friend). She names it: the buy
  sends them straight there, and the locker's change goes back into the safe. Or she sells and names where the
  money goes: it's paid there directly instead of coming back into the safe. Whatever she names is public from then
  on, so it shouldn't be the wallet she shields from.
- **The price moves while Alice is deciding, or someone pushes it.** The price she confirmed is the reference: if the
  trade would fill more than 3% worse than what she saw, it refuses rather than filling badly.

---

## Part C: recovery

### C.1 Technical

Nothing about a holding lives only on the device. Every key and address comes from the private account and the
note that opened the seat:

| Lost on the device | Found again by |
|---|---|
| The private balance | The SDK re-reads the vault's sealed memos (unlock with no saved records). |
| Which seats are trading seats | `recoverPositions(acct, routers)` (all of ours by default): `recoverSeats` lists the account's spent HYPE notes, finds their unshields in the vault's logs (`Unshield(nullifier, asset, to)`, all read and matched on the device, so the node isn't told which nullifiers are the account's), and rebuilds each candidate key (label = router, fallback = that note's rescue address, the opening day ± 1 × the 6 lifetimes) until one gives exactly that address. |
| Which token a seat holds | Every ERC20 that reached the seat **from one of our routers** (a buy or a sale), **from Gloam's vault** (a token pairing's unshield) **or from another of the account's seats** (a roll-over, which has no swap of its own), from the chain's `Transfer` logs, read in chunks. A Transfer anyone else makes up (a junk token "sent" to a seat) is never read, so it can't break or clutter recovery. A seat is never taken as "untraded" while it holds a token. |
| A balance that can't be read now | Kept with `unreadable: true` (unknown, not empty), and each seat is read on its own: one bad seat or node error never hides the others. |
| A token whose market can't be read now | Kept, with `known: false` (a node error, or its pairing closed in the vault for now): it can be moved or rescued, and traded again once its market reads. |
| A sale cut off half way | `waiting`: the pairing or HYPE idle in the seat, or waiting at its receive address. `bringHome` finishes it (safe to repeat). |
| A seat opened but never traded | Found the same way; its HYPE (and any pairing) is brought home. |
| A seat past its timeout | `expired`; `rescueAfterTimeout` pushes it to the rescue address. What's there is counted (`rescued` tokens, `rescuedHype`, `rescuedPay`), and `sellFromRescue` sells the token if there is one, then sweeps the pairing and HYPE home. |
| A note whose sealed memo never went out (device lost mid-sweep, mid-return, mid-claim) | Every note the app makes is **derived** (eloscape `notes.ts`): nonce = keccak(seed, vault, asset, amount, j), with j the first not already in the vault. The vault logs every shield with its asset and amount. So `recoverNotes` reads those logs (all of them, no filter naming the account), recomputes this seed's notes for each asset and amount, and tracks the ones in the vault. This covers HYPE and tokens, seat returns, receive-address sweeps and launch fees, in every app; `recoverPositions` runs it first. It doesn't cover the change of a private payment, whose amount the vault doesn't log; that still needs its memo. |
| The rescue key | `seatRescue(core, seat)`, from the note alone. |

**Proved on forks:**
- `npm run test:lost-device` (19 checks). After launches and trades, the device is wiped. The new device finds 3
  holdings (EQTR, LHYP, LKNQ with its sale cut off), finishes the cut-off sale (+39 KNTQ, exactly what was stranded),
  sells the other two, and nothing is left open.
- `npm run test:trade` (section 6b): a buy sent straight to an address Alice chose (none stays in the seat, its change
  goes home), and a sale paid straight to another.
- `npm run test:trade` (sections 4 and 8). A new device finds a half-sold holding from the chain alone and rolls it
  over. A holding left past its timeout ends at the rescue address, and a new device derives the same rescue key and
  sells from there back into the private balance.
- `npm run test:trade:recovery` (25 checks): both reviews' findings, each reproduced before its fix. A rolled-over
  holding is found again as its token and survives bringHome; HYPE at a rescue address is found and swept home, and
  when that sweep's memo is lost a new device rebuilds it; a buy refuses a price 10% worse than the confirmed quote
  before any money moves; a USDC sweep whose memo was lost is rebuilt by a new device; the router refuses a tip with
  nowhere to go and a native pool paid as a token. Also: a made-up Transfer of a junk token to a seat doesn't affect
  recovery; the keeper refuses a trade with no tip, or with too small a tip; and after a new router is deployed, a
  holding on the old one is found, sold through the keeper that now serves both, and new holdings open on the new one.

### C.2 In plain words

Every locker's key, its rescue shelf and its deposit slot are all cut from your private account's master key,
using the receipt of the money that opened the locker. A new phone looks at the safe's public record of "money went
to address X", checks "would my master key have made a locker at X?", and if yes, that's yours. Then it looks at what
each locker holds and finishes anything left half done.

As with launching: losing the phone or the app data is fine. **Losing the wallet itself** loses the master key.

---

## Part D: our keeper

`services/keeper` speaks the same protocol as Cloak's keeper (`POST /gloam/relay {to, data}` → `{txHash}`), so the
apps switch between keepers by URL alone. It has two parts, each with its own wallet so their transaction counters
never collide:
1. **Cloak's relay code**, byte for byte (MIT, `services/keeper/cloak/`), for vault cash-outs and private transfers,
   memos and receive-address shields: exactly what Cloak's keeper serves, on our gas.
2. **Our seat rules** (`services/keeper/src/seats.ts`) for seat calls (`ownerCall`, `finish`, `exit`, `exitAfterTimeout`):
   - the seat's label must be one of our apps (Trade = **every** router in `DEPLOYMENTS.tradeRouters`, plus any given
     in `TRADE_ROUTERS` until the list is updated; also Eloscape and Pantheon);
   - the seat must be funded;
   - an `ownerCall` may only go to that app's contracts, approve one of them, move a token out (`transfer`), or pay
     the keeper plain HYPE;
   - a call into a router must be a trade (`swap`) that tips the keeper's own address at least the call's gas × today's
     price, checked on the estimate and again just before sending. Nobody can make the keeper pay for trades;
   - every call is simulated first (a bad signature or a failing call costs nothing);
   - calls without a proof have a gas cap (3M);
   - each seat has daily call counts, there's an hourly budget, and each caller gets a share of it.

Each app's rule is checked per call, so a failure in one app's rule refuses only that app's calls.

---

## Part E: still to do

- The trading screen in the web app: token page, buy/sell, holdings with "private until", automatic roll-over
  reminders, recovery on unlock.
- Switch the apps to our keeper (`KEEPER_URL`), keeping Cloak's keeper URL for reads only.
- Re-run the Eloscape, Pantheon and HyperFlow fork tests through our keeper.
- Deploy the router and the keeper, and record the router in `DEPLOYMENTS.tradeRouters`. A later router goes to the
  front of that list and the old one stays, so its seats keep trading.
- The node operator (RPC) and our keeper operator can still link one user's seats when the app reads them all in one
  session (it reads their balances). Spacing reads out or using a private RPC would help; nothing on chain links them.
  A roll-over does link the old seat and the new one on chain (a token moves from one to the other).
