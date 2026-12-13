# Montra: private launches with a permanent fee box

Contracts: `projects/montra/contracts/` (`CloakMontraLauncher.sol`, `CloakFeeBox.sol`), built by
`npm run build:launcher` into `projects/montra/src/launcher.json`. App side: `launchPrivate`, `claimFeeBox`,
`repointFeeBox`, `recoverLaunches` in `projects/montra/src/index.ts`. Test: `npm run test:montra:launcher` (mainnet fork).

## Why

A seat made the creator ("mine") hid the wallet, but seats expire (two years at most) while creator fees run for as long
as the token trades. A creator whose fees could be followed to a public wallet gets tracked and FUDded on every move.

## How it works

1. **Launch.** A seat funded from the private balance pays Montra's launch fee and the first buy, and calls the
   **Cloak launcher**. The launcher calls Montra's `launchWith`, so Montra records the *launcher* as the creator: the same
   address for every Cloak launch. The first buy's tokens and any HYPE left over go back to the seat (a holding like any
   other, sold privately later). The launcher keeps nothing.
2. **Fee box.** In the same transaction the launcher makes a **fee box** for this launch (a minimal clone) and names it
   in the fee route: alone, or as the creator's slot of a split with holders and our builder slot. The box:
   - has no owner and no expiry;
   - can only send HYPE to one **destination**: a receive address of the creator's private account (index
     `2,000,000,000 + k` for the creator's k-th launch), or a gas refund on a claim the controller signed;
   - forwards any token it holds (a token-paired pool's fees) to the same destination with `sweep`.
3. **Fees.** Anyone can call `claim()`: the box pulls the creator fees from Montra's hook (or its splitter) and forwards
   all of it to the destination, where it waits. The creator collects it into the private balance whenever they like:
   **Claim** in the app signs a `claimWithRefund` (the box pays the relay the claim's and the deposit's gas out of the
   fees), then sweeps the receive address. Nothing runs, and nothing costs anything, unless someone asks.
4. **Controller.** A key derived from the private account's seed, so from the connected wallet. It never sends a
   transaction and never holds money. It can sign exactly two things: a claim with a refund, and a **repoint** of the
   destination (in case receive addresses ever have a problem). Signatures carry a nonce and a deadline.
5. **Recovery.** Connect the same wallet anywhere: the controllers for k = 0, 1, 2, … are derived again and looked up in
   the launcher's `Launched` events, which give every box, token and destination. Nothing is stored on a server.

## What an observer sees

Token → fee box → a receive address → Gloam's vault. The launcher is the creator of every Cloak launch; the box names
no one; the receive address is unlinked to the wallet, and each launch has its own, so launches don't link to each
other. The amounts and times of claims are public, as are the creator's later withdrawals from the vault: wait and use
round amounts before moving fees anywhere public.

Public launches stay public: tokens already launched from a known wallet are not migrated (the creator is known anyway).

## Montra's change on 12 Dec 2026

Launching by a config row's id stopped: every row is switched off and `launch` reverts `ConfigDisabled`. Every launch now
goes through `launchWith(params, choice)` with `configId` 0 and a choice from the factory's terms book (pairing, fee tier,
anti-snipe window, shape, the opening and a 200-tick slack). `launchRows` now reads the book (`terms().quotes`,
`menuOf`), each row carrying its `choice`; the opening is read again just before a launch (`freshChoice`). Both the old
seat launch (`launchFromMine`) and the launcher use `launchWith`. Hook, token, splitter, router and lens are unchanged.

## Ideas taken from Gloam's launcher

Gloam's `GloamMontraLauncher` (gloamtrade/gloam, not deployed yet) also makes itself the creator of private launches.
From it: launch only while Montra's registry still names the factory (`MontraMoved`), refuse a permit
(`PermitNotAllowed`), refuse a route naming the launcher or zero (`BadFeeRoute`), and take HYPE only during a launch.
Later: Gloam spends one note straight into a CREATE2 escrow bound to every field of the launch, so a launch needs no
seat and is one transaction. Worth adopting once its escrow is live.

## Before going live

- Deploy the launcher once (`deployLauncher`) and set `MONTRA_LAUNCHER`.
- Cloak's relay must send `kind: "feebox"` calls: `claimWithRefund` and `repoint` to a box whose `launcher()` is ours.
- Wire the launch page to `launchPrivate` and a fee-box card (waiting fees, Claim, Repoint).
- An independent review of the two contracts before real money.
