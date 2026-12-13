# Montra: private launches through Cloak's launcher, with a permanent fee box

Contracts: `projects/montra/contracts/` (`CloakMontraLauncher.sol`, `CloakLaunchEscrow.sol`, `CloakFeeBox.sol`), built by
`npm run build:launcher` into `projects/montra/src/launcher.json`. App side, in `projects/montra/src/index.ts`:
`prepareLaunch` / `sendLaunch` (or `launchPrivate`, both), `launchExit`, `claimFeeBox`, `repointFeeBox`,
`recoverLaunches`. Test: `npm run test:montra:launcher` (mainnet fork, Gloam's post-quantum vault).

Montra no longer uses seats. Private buying, selling and holding of Montra tokens (the old mine and holding seats) are
retired for now and come back with private trading. Eloscape, Pantheon and HyperFlow still use seats.

## Why

A seat made the creator hid the wallet, but seats expire (two years at most) while creator fees run for as long as the
token trades. A creator whose fees could be followed to a public wallet gets tracked and FUDded on every move.

## How it works

1. **Launch: one note, one transaction.** The app proves one HYPE note of Gloam's vault (Montra's launch fee plus the
   first buy, plus the vault's exit fee) spent to a **one-time escrow address**: a CREATE2 address of the launcher,
   derived from the note's nullifier, the amount, `launchHash` (every field Montra gets, the fee box, and where the
   first buy goes), a refund note, a one-time exit key and a deadline. Cloak's relay sends `launch(...)` (its proofs
   staged in parts first: post-quantum proofs are bigger than one Elysium transaction takes). The launcher unshields
   the note to the escrow, opens it (`CloakLaunchEscrow` pays the launcher and leaves only an invalid opcode behind),
   calls Montra's `launchWith`, and sends the first buy's tokens to the creator's **dev address** for this launch (a
   key from the private account's seed). Any HYPE left over goes to the fee box's destination. The launcher keeps
   nothing.
2. **Fee box.** In the same transaction the launcher makes a **fee box** for this launch (a minimal clone) and checks
   it's in the fee route: alone, or as the creator's slot of a split with holders and our builder slot. The box:
   - has no owner and no expiry;
   - can only send HYPE to one **destination**: a receive address of the creator's private account (index
     `2,000,000,000 + k` for the creator's k-th launch), or a gas refund on a claim the controller signed;
   - forwards any token it holds (a token-paired pool's fees) to the same destination with `sweep`.
3. **Fees.** Anyone can call `claim()`: the box pulls the creator fees from Montra's hook (or its splitter) and forwards
   all of it to the destination, where it waits. The creator collects it into the private balance whenever they like:
   **Claim** in the app signs a `claimWithRefund` (the box pays the relay the claim's and the deposit's gas out of the
   fees), then shields the receive address. Nothing runs, and nothing costs anything, unless someone asks.
4. **Controller.** A key derived from the private account's seed, so from the connected wallet. It never sends a
   transaction and never holds money. It can sign exactly two things: a claim with a refund, and a **repoint** of the
   destination (in case receive addresses ever have a problem). Signatures carry a nonce and a deadline.
5. **If the proof travels alone.** Anyone who sees the launch's unshield could send it by itself: the note then sits
   at the escrow address, which only this launch can open. Calling the same launch again then puts it back into the
   vault as the refund note made in advance (`LaunchRefund`), the rest to the destination. If even that can't land
   (the vault's deposit cap is full), the one-time exit key signs the escrow's money out to an address of the creator's
   choosing (`exit`). The page keeps a proved launch as **Unfinished** until it lands: Send again, Drop, or Take out.
6. **Recovery.** Connect the same wallet anywhere: the controllers for k = 0, 1, 2, … are derived again and looked up in
   the launcher's `Launched` events, which give every box, token and destination; the dev addresses come from the same
   k. Nothing is stored on a server.

## What an observer sees

Token → fee box → a receive address → Gloam's vault. The launcher is the creator of every Cloak launch; the box names
no one; the receive address and the dev address are unlinked to the wallet, and each launch has its own, so launches
don't link to each other. The amounts and times of claims are public, as are the creator's later withdrawals from the
vault: wait and use round amounts before moving fees anywhere public.

Public launches stay public: tokens already launched from a known wallet are not migrated (the creator is known anyway).

## Cloak's post-quantum vault (13 Dec 2026)

Gloam's vault moved to post-quantum proofs (`@cloakely/sdk` 1.0.2, vault `0x10c4…87e1`). A spend's proof is about
152 KB and a deposit's about 61 KB, more than one Elysium transaction carries (95,000 bytes), so the relay writes a
spend's proof to Gloam's proof stage in parts and then forwards the call (`walletCoreSubmitter` does the same in the
tests). A launch costs about 16M gas to stage plus the launch itself; a shield about 5.6M. The fee box's claim refund
counts a 6M-gas deposit. The old vault is kept for moving out only: every page shows a **Move it** banner while the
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
- Cloak's relay must send `kind: "montraLaunch"` calls to the launcher (`launch`, `exit`; staged like any post-quantum
  spend) and `kind: "feebox"` calls (`claimWithRefund`, `repoint`) to a box whose `launcher()` is ours.
- An independent review of the three contracts before real money.
