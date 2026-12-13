# Montra: private launches through our launcher, with a permanent fee box

Contracts: `projects/montra/contracts/` (`CloakMontraLauncher.sol`, `CloakLaunchEscrow.sol`, `CloakFeeBox.sol`), built by
`npm run build:launcher` into `projects/montra/src/launcher.json`. App side, in `projects/montra/src/index.ts`:
`launchCost`, `launchPrivate`, `reclaimLaunchAddress`, `claimFeeBox`, `repointFeeBox`, `recoverLaunches` (and, for an
own keeper later, `prepareEscrowLaunch` / `sendEscrowLaunch` / `launchExit`). Test: `npm run test:montra:launcher`
(mainnet fork, Gloam's post-quantum vault, **Cloak's relay code unmodified** as the relay; see `test/cloak-relay/`).

Montra no longer uses seats. Private buying, selling and holding of Montra tokens (the old mine and holding seats) are
retired for now and come back with private trading. Eloscape, Pantheon and HyperFlow still use seats.

## Why

A seat made the creator hid the wallet, but seats expire (two years at most) while creator fees run for as long as the
token trades. A creator whose fees could be followed to a public wallet gets tracked and FUDded on every move.

## Asks nothing of Cloak

Privacy on Elysium only uses what Cloak already offers. Cloak's relay sends a fixed set of calls: vault transfers and
cash-outs (to any ordinary address), memo posts, and the receive-address shield. It refuses anything else (our launcher,
a fee box). So the launch is split so that the relay only ever does those things, and the rest is sent by a one-time
address of the creator's own that pays its own gas. The test runs Cloak's relay code byte for byte and checks that every
relayed call is one of those, and that the relay refuses the launcher and the box.

## How it works

1. **Launch address.** Launch k of a private account has its own **launch address**: a key derived from the account's
   seed (so from the connected wallet), never linked to the wallet or to the other launches.
2. **Cash out.** The app asks Cloak's relay for one cash-out from the private balance to the launch address:
   Montra's launch fee + the first buy + a gas budget (the launch and four claims, at twice today's gas price), plus the
   vault's exit fee (`launchCost`).
3. **Launch.** The launch address calls `launchDirect` on our launcher, paying its own gas. In the same transaction the
   launcher makes the launch's **fee box** (a minimal clone), checks it's in the fee route (alone, or as the creator's
   slot of a split with holders and our builder slot), calls Montra's `launchWith` as the creator, and returns the
   first buy's tokens and any HYPE left over to the launch address. The launcher keeps nothing.
4. **Fee box.** No owner, no expiry. It can only send HYPE to one **destination**: a receive address of the creator's
   private account (index `2,000,000,000 + k`), or a gas refund on a claim the controller signed. It forwards any token
   it holds to the same destination with `sweep`.
5. **Fees.** Anyone can call `claim()`: the box pulls the creator fees from Montra's hook (or its splitter) and forwards
   them to the destination, where they wait. **Claim** in the app has the launch address send `claimWithRefund` (signed
   by the controller; the box pays the launch address's gas back out of the fees, so its gas budget doesn't run down),
   then Cloak's relay shields the receive address into the private balance. If the launch address ever runs low, the
   app cashes out a little more to it first.
6. **Controller.** Another key from the seed. It never sends a transaction and never holds money. It signs exactly two
   things: a claim with a refund, and a **repoint** of the destination (to receive index
   `2,000,000,000 + k + j·100,000,000`, in case a receive address ever has a problem). Signatures carry a nonce and a
   deadline. The launch address sends them.
7. **If a launch fails after the cash out** (Montra refuses the terms, the price moved), the HYPE waits at the launch
   address. The page shows it as **Unfinished**: launching again uses it without a second cash-out, or **Bring it back**
   shields it into the private balance (`reclaimLaunchAddress`). The launch address pays that deposit itself and must
   hold its full gas limit up front (the SDK sets 17.9M for a post-quantum proof check that uses about 5.6M), so a few
   hundredths of a HYPE stay behind; the next launch, which uses the same address, uses them.
8. **Recovery.** Connect the same wallet anywhere: the controllers for k = 0, 1, 2, … are derived again and looked up in
   the launcher's `Launched` events, which give every box, token and destination; the launch addresses come from the
   same k. Nothing is stored on a server.

The trade-offs against a one-transaction launch: two transactions instead of one, and the launch address is visible
holding HYPE (and the dev buy) between them, but it is new and unlinked. Cloak's relay has a shared hourly gas budget
(1 HYPE by default), so at busy times the cash-out may have to wait.

## Kept for an own keeper: the escrow launch

`launch(...)` / `exit(...)` (one note, one transaction, through a one-time CREATE2 escrow bound to every field of the
launch, with a refund note and an exit key) stays in the contract and the SDK. Cloak's relay doesn't send it, so it
needs a keeper of our own; the test sends it with one, and checks the refund and exit paths.

## What an observer sees

Token → fee box → a receive address → Gloam's vault. The launcher is the creator of every Cloak launch; the box names
no one; the receive address and the launch address are unlinked to the wallet, and each launch has its own, so launches
don't link to each other. The amounts and times of claims are public, as are the creator's later withdrawals from the
vault: wait and use round amounts before moving fees anywhere public.

Public launches stay public: tokens already launched from a known wallet are not migrated (the creator is known anyway).

## Cloak's post-quantum vault (13 Dec 2026)

Gloam's vault moved to post-quantum proofs (`@cloakely/sdk` 1.0.2, vault `0x10c4…87e1`). A spend's proof is about
152 KB and a deposit's about 61 KB, more than one Elysium transaction carries (95,000 bytes), so the relay writes a
spend's proof to Gloam's proof stage in parts and then forwards the call (`walletCoreSubmitter` does the same in the
tests). A cash-out costs about 25M gas (staging included) and a shield about 5.6M, both paid by the relay;
the launch itself about 1.1M (1.25M with a splitter) and a claim about 0.3M, paid by the launch address. The old vault is kept for moving out only: every page shows a **Move it** banner while the
account still has HYPE there.

## Montra's change on 12 Dec 2026

Launching by a config row's id stopped: every row is switched off and `launch` reverts `ConfigDisabled`. Every launch now
goes through `launchWith(params, choice)` with `configId` 0 and a choice from the factory's terms book (pairing, fee tier,
anti-snipe window, shape, the opening and a 200-tick slack). `launchRows` reads the book (`terms().quotes`, `menuOf`),
each row carrying its `choice`; the opening is read again just before a launch is proved (`freshChoice`).

## Ideas taken from Gloam's launcher

Gloam's `GloamMontraLauncher` (gloamtrade/gloam) also makes itself the creator of private launches. From it: the
one-note CREATE2 escrow bound to every field of the launch, with a refund note and an exit key; launch only while
Montra's registry still names the factory (`MontraMoved`); refuse a permit (`PermitNotAllowed`); refuse a route naming
the launcher or zero (`BadFeeRoute`); take HYPE only while opening an escrow.

## Guards

`BadRefund` (no refund note, or more than the note), `Expired`, `MontraMoved`, `BadFeeRoute` (configId not 0, or the
route names zero or the launcher), `PermitNotAllowed`, `QuotePaysFirstBuy` (a note pays HYPE, so a token pairing has no
first buy), `BadRecipient` (first buy to zero, the launcher, the vault or the factory), `BoxNotInRoute` /
`BoxNotRecipient`, `ShortInput`, `EscrowUsed`, `BadExit`, `NativeRefused`, `Reentrancy`.

## Before going live

- Deploy the launcher once (`deployLauncher`, on Gloam's post-quantum vault and Montra's registry) and set
  `MONTRA_LAUNCHER` (or `VITE_MONTRA_LAUNCHER` for the site).
- Nothing to ask of Cloak: the launch uses only the cash-out, memo and receive calls its relay already sends.
- An independent review of the three contracts before real money.
