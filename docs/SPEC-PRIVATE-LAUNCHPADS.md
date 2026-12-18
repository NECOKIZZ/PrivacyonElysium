# Spec: launch and trade on any launchpad, privately, from a private balance

Status: draft for review, 18 Dec 2026. Nothing here is deployed. Facts marked **(chain)** were read from Elysium
mainnet (chain 99901); **(source)** from a contract's verified source; **(to confirm)** still needs a fork test.

> **The detailed specs are now two, one per project:** `docs/SPEC-LAUNCH.md` (launching) and `docs/SPEC-TRADE.md`
> (trading), each with a technical part, a plain-words part with examples and scenarios, and recovery. This file stays
> the overview and the research record.

## 1. Goal

One app where a user, from their private HYPE balance on Cloak (Gloam's post-quantum vault), can:

- launch a token on **Montra** or **Ascend** (more launchpads later), with nothing on chain pointing to their wallet;
- buy, sell and hold any token of those launchpads the same way;
- see an ordinary trading screen: a token page, a chart, Buy and Sell, a position. The machinery stays hidden.

Rules this build keeps:

- **Independent of Cloak's operations.** It uses only what Cloak provides as a third party: the SDK, the vault and
  the deployed contracts. It never needs Cloak to change code, settings or its relay. Anything that must be sent for
  us is sent by **our own keeper** (section 4.3).
- **No new vault.** Private money stays in Cloak's vault as HYPE.
- **No key export** in the app.
- Permissionless where the launchpads allow it: we ask no launchpad for anything to work.

## 2. What is on Elysium today

### 2.1 Montra (live with us already)

- Registry `0xF1E2…2aa7`; factory `0x38D3…cD15`; router `0xc6E9…A157`; hook `0x6b12…F8EC` **(chain)**.
- Uniswap v4 pools on the shared PoolManager `0xe2e1…23F1`, paired with native HYPE. About 237,000 pools carry
  Montra's hook **(chain)**.
- The caller of `launchWith` becomes the creator; fee recipients are set at launch. Our launcher and fee box are built
  and tested (docs/MONTRA-LAUNCHER.md), not deployed.

### 2.2 Ascend

App: app.ascendlaunch.xyz (live), docs: docs.ascendlaunch.xyz. Both refuse automated reads (403 behind
Cloudflare), so everything below comes from the chain and Ascend's verified source; the docs' answers to section 9's
Ascend questions are still to be read by hand.

- **AscendLaunchpadV5** `0xe0DE…A8EC`, verified source, MIT **(source)**. It is the v4 hook itself; about 6,150 pools
  carry it, on the same PoolManager as Montra **(chain)**. Not paused **(chain)**.
- **Launch only through Ascend's EscrowFactory** `0x63f6…4d19` (`launch` from anything else reverts
  `NotEscrowFactory`) **(source)**. The factory's source is not verified. From a real launch's calldata
  (`0x01c2cec9`, 5.19M gas with a 3 WHYPE dev buy) it takes Ascend's `LaunchParams` plus the caller's address twice
  (owner and payout, it seems) and the metadata **(chain, to confirm)**. Anyone can call it (the launch we read came
  from an ordinary wallet).
- **Every pool's creator is a CreatorEscrow** the factory makes; it receives all fees and runs the split (creator,
  builder, protocol). Its owner claims with `claim()` **(source + third-party docs)**. Whether the owner can be a
  contract (our fee box) and whether it can be someone other than the caller **(to confirm)**.
- **Quotes:** USDC `0xb47c…0B65` (the base quote) and WHYPE `0xbA87…5E81`, both allowed **(chain)**. That WHYPE is not
  Montra's WHYPE (`0x6521…7d15`); it wraps native HYPE all the same **(to confirm)**.
- **Fees:** the creator picks the pool's fee, 1% to 10%, fixed for life; a builder fee up to 1% on top only for
  launchers Ascend's owner approved **(source)**. We don't need that approval; it would be an extra income line.
- **Supply** 1,000,000,000 tokens; tick spacing 200; a "bid" buys tokens back inside a 5% band, capped per 10 minutes
  (`maxClip`) **(source)**.
- **Swaps:** no restriction on who swaps. Any caller that swaps through the PoolManager pays the pool's fee in the
  quote **(source)**.

### 2.3 Other launchpads seen on the PoolManager (for later)

By number of pools, from every `Initialize` on the PoolManager **(chain)**: TaxLaunchHook `0x3ea9…beacc` (2,071),
KleosV5Hook `0x0fa7…2acc` (418), PerpMeV4Guard `0xb676…e000` (301), SentHook `0x2709…6acc` (157), LaunchHook
`0xf46c…f8ec` (156), KalosLaunchHook `0x9ab8…65cf` (127), and several unverified hooks with hundreds to thousands of
pools. **Brew:** not found under that name, on chain or on the web. A link is needed.

### 2.4 Cloak's contracts we use

- Gloam's post-quantum vault `0x10c4…87e1`: takes HYPE only (12 HYPE per deposit, 600 total right now) **(chain)**.
  No vault takes Montra or Ascend tokens, and only a vault's owner can list one **(chain)**.
- CloakGloamBids `0x9c72…8596` (the seat contract), its rules **(source, CloakBids.sol)**:
  - `ownerCall(key, target, value, data, sig)`: any target but the vaults and the contract itself, any time after the
    seat's note is spent. No expiry check, no bid needed.
  - `finish(key, deposits, sig)`: puts HYPE back into the vault as new notes. A seat that still holds something stays
    open, so HYPE can go back while tokens stay.
  - `exitAfterTimeout(key, tokens)`: after `exitAfter`, **anyone** can push the seat's HYPE and the named tokens to
    its fallback address.
- **Cloak's relay no longer sends seat calls** unless the seat is a bid on a sale Cloak's factories made (since
  12 Dec 2026, checked with a dry run of its code on mainnet). Opening a seat (a vault cash-out) and receive-address
  shields are still served. This is why we run our own keeper.

### 2.5 How Gloam does it (from Gloam's founder and `GloamMontraLauncher.sol`, MIT)

A shared launcher spends one private note and calls Montra's factory or router, so Montra records the launcher as the
creator or buyer (it points to no one). Tokens and a little gas go to a fresh address the user picks. Each launch or
buy goes through a one-time escrow tied to the proof, with a refund or an exit key if it doesn't settle. No owner, no
upgrade, nothing held between calls. Buying only: a sale is the fresh address's own business. Built against Montra,
not switched on yet. We take the same principles; our seats add selling, holding and a way home for the money.

## 3. Design in one picture

```
private balance (Cloak's vault, HYPE)
   │  cash-out to a seat (one proof)                     ▲ finish(): HYPE back as notes
   ▼                                                     │
 seat (CloakGloamBids account) ── ownerCall ──► our TradeRouter ──► PoolManager ──► Montra / Ascend pools
   │                                   (signed by the seat key, sent by our keeper)
   └── holds the position's tokens; expires; rolls over before it does

 launch: seat ── ownerCall ──► our Launcher ──► pad adapter ──► Montra factory / Ascend EscrowFactory
                                        └► fee box (permanent) ◄── creator fees ──► receive address ──► private balance
```

## 4. Components

### 4.1 Seats as positions (hidden)

- One seat per position (a token the user holds). Buying more of the same token goes into the same seat; that links
  the buys to each other, never to the wallet.
- The seat key and the fallback are derived from the private account (as Eloscape and Pantheon do), so a new device
  finds every position from the chain.
- **Fallback must be able to move tokens.** Today a seat's fallback is a receive address, made to shield HYPE; whether a
  token sent there can ever leave it **(to confirm)**. For trading seats the fallback is a seed-derived **rescue address** (an ordinary key),
  so tokens pushed there after expiry can still be sold or moved by the app.
- **Expiry and roll-over.** A seat lives up to two years (our own recovery list, `SEAT_DAYS`). The app shows
  "private until <date>". Before it, the app rolls the position into a fresh seat: one `ownerCall` that transfers the
  tokens to the new seat (links the two seats, not the wallet). If a user never comes back, `exitAfterTimeout` sends
  everything to their rescue address, so nothing is lost.

### 4.2 TradeRouter (new contract, ours)

- Stateless, no owner, no upgrade. Swaps through the PoolManager by `unlock`, so it trades any v4 pool on Elysium
  whatever its hook: Montra's, Ascend's, and later others. One call can hop through several pools (HYPE → USDC →
  token for a USDC-quoted Ascend token).
- Wraps and unwraps WHYPE (either WHYPE) as a route needs, so the seat only ever holds native HYPE and tokens.
- Takes an optional keeper fee in the same call (section 4.3), so a trade is one seat call.
- Checks a minimum out and a deadline; refuses to send anything anywhere but the caller.

### 4.3 Our keeper (new service, ours)

- A small server with a gas wallet that sends signed seat calls. It cannot change them (they are signed by the seat
  key) and cannot take anything (the seat contract checks every call).
- Sends only: vault cash-outs to seat addresses; seat `ownerCall` to our TradeRouter, our Launcher, a token's
  `transfer` to the user's next seat, and fee-box claims; `finish`; `exitAfterTimeout`. Everything else is refused,
  like Cloak's relay does for its own contracts.
- Paid back per trade from the trade itself (a small HYPE fee in the TradeRouter call), so it doesn't run down.
  Budgets per hour and per seat so nobody can drain it.
- It also fixes Eloscape, Pantheon and HyperFlow, whose seat calls Cloak's relay now refuses.
- Cloak's relay stays a fallback for what it still serves (cash-outs, receive shields), never a requirement.

### 4.4 Launcher v2 and pad adapters (replaces the undeployed CloakMontraLauncher)

- **Launcher**: the one creator-facing contract, shared by everyone (so it points to no one). No owner over money,
  no upgrade. For each launch it makes a fee box and calls the pad's adapter.
- **Pad adapter**: one small contract per launchpad that knows how to launch there, where creator fees come from and
  how to claim them. Montra's is what CloakMontraLauncher does today; Ascend's calls the EscrowFactory and claims from
  the CreatorEscrow.
- **Fee box**: as today (permanent, pays one receive address, repointable by the controller key), but its claim asks
  its adapter where to pull from. The adapter is fixed in the box when it's made, so later changes can't touch it.
- **Listing a launchpad** = deploy its adapter and add it to the Launcher's list. The list is append-only and the only
  owner power (a timelocked multisig). Removing a pad stops new launches only; existing boxes and positions keep
  working.

## 5. Flows

### 5.1 Buy

1. The user types an amount on a token page and presses Buy.
2. No position yet: the app cashes out the amount plus a small gas reserve to a new seat (one proof, sent by our
   keeper). A position exists: the cash-out goes into the same seat.
3. The seat's `ownerCall` to the TradeRouter buys the token (wrapping HYPE, hopping through USDC if needed).
4. The position shows: tokens, value, P&L, "private until".

### 5.2 Sell

1. The user picks a share (1% to 100%) and presses Sell.
2. The seat's `ownerCall` to the TradeRouter sells it for native HYPE.
3. `finish` puts the HYPE back into the private balance as new notes. With tokens left, the seat stays open.

### 5.3 Launch

1. The user fills the launch form and picks the launchpad (Montra or Ascend), the pairing, the fee split and an
   optional first buy.
2. A seat is funded with the launch fee and the first buy; its `ownerCall` to the Launcher launches through the pad
   adapter. The Launcher is the creator (Montra) or the CreatorEscrow's owner points at the fee box (Ascend, to
   confirm). The first buy's tokens stay in the seat as the creator's first position.
3. Creator fees: anyone can claim the box to the receive address; the app shields it into the private balance.

### 5.4 Recovery

Connect the same wallet on any device: positions (seats), launches (fee boxes) and rescue addresses are found from
the chain by derivation, as today. Nothing is stored on a server.

## 6. What anyone can see

| | Public | Hidden |
| --- | --- | --- |
| A buy | A seat bought this token for this much | Who the seat belongs to |
| A position | The seat's balance | That it's yours, or that your other seats are |
| A sell | The seat sold, HYPE went into the vault | Where it went after |
| A launch | The token, its pool, the shared launcher, the fee box | The creator |
| Creator fees | Claims to a receive address, then into the vault | Who receives them |
| Timing and amounts | Everything happens in the open, at a time and size | Not hidden: the app pads amounts and spaces steps |

## 7. Ascend specifics

- Supported first: **WHYPE-quoted** Ascend tokens (no extra hop). **USDC-quoted** tokens go HYPE → USDC → token
  through a HYPE/USDC pool; which pool and how deep **(to confirm)**.
- A launch from us picks WHYPE or USDC, the fee (1% to 10%) and an optional dev buy paid in that quote.
- Creator fees arrive in the quote (WHYPE or USDC). The fee box unwraps WHYPE; USDC is swapped to HYPE before it is
  shielded (the vault takes HYPE only).
- Gas: a launch with a dev buy used 5.19M gas; swaps run Ascend's fee replay, so trades cost more than Montra's
  **(to confirm on fork)**.

## 8. What a launchpad needs to be listable

1. Its pools trade on a contract anyone can call (a v4 pool on Elysium's PoolManager is ideal: the TradeRouter
   already trades it).
2. Anyone may launch, and the creator or fee recipient can be a contract (our Launcher or a fee box).
3. No allowlist on who swaps.
4. Its tokens are ordinary ERC-20s (no transfer tax that breaks a swap, or the adapter handles it).

A launchpad missing 2 can still be traded privately, just not launched on privately.

## 9. Open questions to settle on a fork before building

1. Ascend's EscrowFactory: the exact `launch` call, who the CreatorEscrow's owner is, whether it can be a contract,
   and whether owner and payer can differ.
2. Where Ascend's dev-buy tokens go (the escrow, the payer or the creator).
3. The HYPE/USDC route and its depth; whether Ascend's WHYPE wraps native HYPE one to one.
4. That direct PoolManager swaps from our TradeRouter work on Montra's hook as they do on Ascend's (Cloak's router V5
   already swaps Montra pools directly, which suggests yes).
5. That the mainnet CloakGloamBids is the CloakBids.sol we read (bytecode check).
6. Brew: which launchpad, its contracts, and whether it meets section 8.

### 9.1 Answered by the fork proof (test/ascend-probe.fork.ts, 17 checks, 18 Dec 2026)

- **Ascend's launch call** (`0x01c2cec9` on the EscrowFactory, confirmed by Ascend): Ascend's `LaunchParams`, then
  `(address feeRecipient, address devBuyTo, uint256, uint256, address ruleSet, int24 startTick)`, then 192 bytes of
  metadata (`ascend.metadata.v1` and an IPFS link). It decodes and re-encodes byte for byte.
- **First address = the CreatorEscrow's `recipient`** (creator fees); **second = where the dev-buy tokens go**; the
  payer (the caller, who approves the quote) is neither. So a shared launcher can pay and name a fee box and a seat.
- **A contract can be the recipient.** The fee box works.
- **Claims are open to anyone and always pay the recipient** (`claim(recipient)`, in WHYPE); claiming to anyone else
  pays nothing. In the test the escrow's claimable share was 10% of the pool's fees at that stage (the rest is split by
  the rule set). The fee box must unwrap WHYPE before the receive address shields it.
- **One draft swap contract trades both launchpads** straight through the PoolManager, native HYPE in and out: Ascend
  buy 249k gas, sell 174k; Montra buy 145k, sell 132k.
- **A seat trades from a private balance with our keeper sending**: a real post-quantum note opened a seat, the seat
  bought and sold an Ascend token through the router, and `finish` put the HYPE back as notes. The user's wallet sent
  one transaction (the shield). Cloak's relay was not used.
- Still open: the HYPE/USDC route (USDC-quoted Ascend tokens), the receive-address fallback for tokens, Brew.

## 10. Phases

1. **Fork proof.** Answer section 9; trade one Montra and one Ascend token from a seat through a TradeRouter draft,
   sent by a keeper draft. No UI.
2. **Trading.** TradeRouter, keeper, seat positions with roll-over and rescue address, the trading screen. Montra and
   Ascend. Eloscape, Pantheon and HyperFlow switch to the keeper.
3. **Launching.** Launcher v2, the Montra and Ascend adapters, fee box v2; the launch form with a launchpad picker.
4. **Review.** An independent review of every new contract and the keeper before real money; then deploy.
5. **More launchpads.** Each one: research against section 8, an adapter, a fork test, listing.

### 10.1 Phase 2 so far (18 Dec 2026)

Built and checked on a fork of Elysium mainnet (`npm run build:trade && npm run test:trade`, test/trade.fork.ts), every
private call sent by our keeper in process, none through Cloak's relay:

- **CloakTradeRouter** (`projects/trade/contracts`): exact-input swaps through the PoolManager, one or more hops, any
  hook; native HYPE in/out (wrapping for WHYPE pools); everything back to the caller (no recipient argument); an
  optional tip to the keeper; no owner, no storage. Guards checked: plain HYPE refused, wrong msg.value, expired,
  below minimum out, hops that don't join.
- **Trading library** (`projects/trade/src`): markets from the token address alone (Montra through its token and
  hook; Ascend by building the key: WHYPE or USDC pair, dynamic-fee flag 0x800000, ticks 200, the launchpad as hook,
  confirmed by `poolCreator`); quotes; buy/sell/roll-over/recovery/rescue on hidden seats labelled with the router.
  A seat's fallback is a rescue address derived from the private account (never shown), so tokens pushed out after
  the timeout can still be signed for.
- **Our keeper** (`services/keeper`): POST /gloam/relay, the protocol of Cloak's keeper. Two wallets: Cloak's relay
  code (MIT, byte for byte) for the vault, memos and receive addresses; our seat rules for CloakGloamBids seats
  (owner calls, finish, exits): the seat's label must be one of our apps (Eloscape, Pantheon, Trade), the seat funded,
  owner calls only to that app's contracts, approvals only for them, token transfers out, plain HYPE to the keeper;
  simulated first, a gas cap on calls without a proof, per-seat daily counts, hourly budget and per-caller share.
- Fork results: Montra buy 1 HYPE, half sold, the holding found again by a fresh device from the chain alone, rolled
  over into a new seat, the rest sold; Ascend WHYPE token bought with 2 HYPE and sold; Ascend USDC token bought with
  40 private USDC and sold back to private USDC through a receive address; the keeper refusing a stray target, a
  foreign approval, a bad signature and an unknown app; a holding past its timeout pushed to its rescue address;
  Alice's wallet sending nothing after her shields.

Still to do in phase 2: the trading screen in the web app; the apps switch their submitter to our keeper
(`KEEPER_URL`), keeping Cloak's keeper URL only for reads (/leaves, Activity); re-run the Eloscape, Pantheon and
HyperFlow fork tests through our keeper; deploy the keeper and the router (phase 4 review first).

### 10.2 Rules set by the owner (18 Dec 2026)

- **Two projects, built apart.** Launching (`projects/montra` now, the launcher v2 later) and trading
  (`projects/trade`) don't import each other; each reads the launchpads it needs on its own (`projects/trade/src/pads.ts`),
  so a fault in one can't stop the other. In the web app each gets its own screens, loaded and failing on their own.
  The keeper checks each app's seats by that app's own rule, per call, so one app's rule failing refuses only its calls.
- **Launch only against what the vault holds.** A launch's creator fees are paid in the token it is paired with, and
  they must come back into the private balance: so launches pair with HYPE, KNTQ or USDC (read live from the vault's
  deposit limits), and are paid for with private HYPE (Montra's launch fee).
- **Trade only what the vault holds.** A market is tradable only if its pair is an asset Gloam's vault takes back
  (HYPE, KNTQ, USDC today; checked against the vault's deposit limit before every buy), since a sale's proceeds go home.
- **The keeper speaks Cloak's keeper protocol** (POST /gloam/relay), and its seat rules are one self-contained module,
  so the flow can later run on whichever keeper serves it without the apps changing.
