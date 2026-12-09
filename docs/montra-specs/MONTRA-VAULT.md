# A vault for Montra tokens: hold any Montra token as a private note

Status: idea, explored Dec 9, 2026 (Bob: "I'm open to exploring anything"). Not built. For Bob to decide.

## The idea

Today a Montra token bought privately sits at a public address (a seat or a fresh one). Nobody knows whose it is, but
the position itself is public. Only tokens a vault lists can be held as private notes, and Gloam's Elysium vault lists
four (HYPE, USDC, KNTQ, $CLOAK).

So: one vault that **admits every Montra token automatically**, as long as Montra's own factory made it and it trades in
a pool behind Montra's own hook. A private buy then lands straight in that vault as a note, and the position is as
hidden as a HYPE balance. Sells go the other way, note in and note out. It is presented under Privacy on Elysium.

## Why it is close: Cloak already has the parts

| Part | Exists today | What it does |
|---|---|---|
| A vault that admits tokens automatically | `CloakLaunchVault2` (testnet, Dec 4) | Admits every token made by an approved launch factory, with no per-token listing |
| A vault with its own caps per token | `CloakEcosystemVault2` (testnet) | Caps per deposit and in total, raised only after 3 days in public, lowered at once |
| Private swaps into and out of Montra pools | `CloakRouterV5` (testnet) | Trades v4 pools whose hook is on the approved list. Montra's hook was fork-tested for it (`CloakRouterV4Montra`) |
| A swap between two vaults | `CloakRouterV5` | HYPE note in Gloam's vault in, token note in a Cloak vault out, and back |

The new piece is the **admission rule**: instead of "made by Cloak's factory", "made by Montra's factory, behind a hook
Montra's registry knows". Everything else is the vault and router Cloak already built.

## How it would work

**`MontraVault`**: Gloam's open-source vault (MIT), the same code Cloak's launch and ecosystem vaults use, plus:
- **Admission, automatic.** Anyone calls `admit(token)`. The vault checks, from Montra's own contracts, not from the
  token's say-so (a fake token can claim any factory):
  1. Montra's registry knows the token's hook (`isKnownHook`).
  2. That hook holds a pool for this token, registered by Montra's factory (`poolKey(token.poolId())` names the token).
  3. The token's code is Montra's `LaunchToken` (its code hash matches Montra's token master clone).
  Then the token gets the vault's default caps. No owner decides per token.
- **Default caps, small.** A cap per deposit and in total for each admitted token, as a share of its supply (for
  example 1% per deposit and 10% in total). They limit what a bad token could ever trap. Raising them waits 3 days
  in public, lowering is instant, like every Cloak setting (D-16).
- **No owner powers over balances.** The same rules as Cloak's other vaults: a pauser can stop new admissions,
  withdrawals never close, nobody can move anyone's notes.

**`CloakRouterV5`**: one setting added. It learns the Montra vault as a home for Montra tokens (after Cloak's launch
vault, Cloak's ecosystem vaults and Gloam's vault, so a token Gloam lists, like $CLOAK, stays in Gloam's vault).
Montra's hook goes on the approved list through the usual 3-day wait.

**A private buy then:** a HYPE note in Gloam's vault, a Montra pool swap, the token as a new note in the Montra vault.
One transaction through Cloak's relay. **A private sell** is the reverse, back to a HYPE note. Private sends, payment
links and balances work for every admitted token, as they do for any vault asset.

## What it costs and what can go wrong

1. **Holder rewards are lost for shielded tokens.** Montra tokens pay their holders (in HYPE). Montra pushes rewards
   only to addresses with no code, and the vault can't claim on its notes' behalf, since nobody knows who holds what
   inside it. So **anyone holding a Montra token privately in the vault earns no holder rewards**. Montra's token has an
   exclusion list (`isExcluded`, `eligibleSupply`). If the vault is excluded, its share goes to the public holders
   instead of being stuck. Either way, the page must say so plainly before a buy into the vault.
2. **A small crowd.** Privacy grows with use. A new vault starts empty, and a token with three private holders hides
   them poorly. Gloam's vault has the crowd. The HYPE side of every trade stays in Gloam's vault, which helps.
3. **Old proofs or new ones.** Cloak's vault copies use the proofs Gloam used until Dec 9 (Groth16 on BN254), which Gloam
   just dropped as unsafe in the long run. A new vault should use Gloam's post-quantum proof checker (open source, the
   same vault code with a different checker), and Cloak's SDK must prove with it. That is the longest part of the work.
   It also sets the gas: a cash-out from Gloam's vault and a deposit into the Montra vault in one swap is about 13 to 15
   million gas of proofs, under Elysium's 32 million, plus the swap. Measured on a fork before anything ships.
4. **What a Montra token can still do.** Its code has buy and sell tax rates (`buyTaxRate`, `sellTaxRate`, `taxBps`) and
   a `custodian`. Before the first admission: read `LaunchToken` on a fork and confirm a plain transfer into and out of
   the vault always moves the exact amount, and nothing can freeze the vault's balance. If any of that fails, the
   admission rule refuses those tokens (or Montra tokens at all).
5. **A fake token.** Covered by checking Montra's hook and the code hash, never the token's own answers. Fuzzed and
   fork-tested against real and fake Montra tokens.
6. **Montra changes.** Montra's registry can repoint its factory or add hooks. The vault reads the registry at
   admission, and Montra's hooks are pinned in the router's approved list, so a new Montra hook waits 3 days before
   trades through it.
7. **Not audited.** Like Cloak's other contracts, until the outside audit. Small caps until then.

## Name and place

On Privacy on Elysium, not on oncloak.xyz, as Bob asked: "Montra vault", one more project card. The contracts
themselves sit in Cloak's repository, next to the vaults they copy, and Cloak's keeper relays for them.

## What it would take

1. The vault with the admission rule, unit tests, fuzz (fake tokens, caps, one home per token), and fork tests against
   Montra's live factory, hook and tokens. The `LaunchToken` transfer check (point 4) first, since it can stop the idea.
2. Gloam's post-quantum proof checker in the vault, and Cloak's SDK proving with it. Shared with moving every other
   Cloak vault and router to post-quantum proofs, which has to happen anyway.
3. Router V5 learns the Montra vault. Montra's hook on its approved list.
4. The Montra page: "Hold as a private note" as the default for a buy, with the holder-rewards warning. Seats and fresh
   addresses stay as options.
5. Montra is mainnet only: fork tests, then small caps on mainnet with Bob's approval (D-21).

## Questions for Bob

1. Worth losing holder rewards for a private position? (Montra tokens that pay rewards make this a real trade.)
2. Default caps per token: 1% of supply per deposit and 10% in total, or other numbers?
3. Order: after the private launcher (`PRIVATE-LAUNCH-AND-BUY.md`), or together, since both need the post-quantum
   proofs?
