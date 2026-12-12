# HyperFlow HI: pay for AI without your wallet or your name on it

[HyperFlow HI](https://hi.hyperflow.fun) sells one OpenAI-compatible API key (`https://api-hi.hyperflow.fun/v1`) for
many AI labs. Credits are bought with Elysium's USDC, 1 credit = $1. This page lets the credits be paid from the
private balance in Gloam's vault, through a fresh **AI identity**, so HyperFlow never sees the user's wallet, email or
name.

**What it hides:** which wallet paid, and who owns the HyperFlow account. **What it doesn't:** HyperFlow and the AI
model see the prompts and answers; HyperFlow sees the visitor's IP; every top-up to one account is linked by it.
The page says so next to the button: "Cloak hides who paid. HyperFlow and the AI model still see your prompts."

## Phase 0 (built): no new contracts

1. **The AI identity** is a normal address whose key is made on the device from the private account's seed
   (`keccak256(abi.encode("cloak-ai-identity-v1", noteSeed, "hyperflow", i))`, as the SDK makes its one-time escrow
   keys). The same wallet gets it back on any device. "New identity" moves to `i + 1`. One identity per purpose.
2. **Fund it**: USDC leaves the private balance in standard pieces ($50, $25, $10, $5), each its own note, each arriving
   as exactly that round amount, plus 0.002 HYPE for gas. Cloak's relay sends every transaction.
3. **Sign in on HyperFlow's own site** with the identity (its key imported into a separate wallet), never email. Make
   an API key there and buy the first credits on HyperFlow's own page. This site doesn't sign in to HyperFlow for the
   user: HyperFlow's sign-in (Privy) belongs to its own site and origin.
4. **Later top-ups from this page**: the account is read from the identity's first purchase on chain (`Bought`, payer =
   the identity), and the identity signs USDC's permit and calls `buyWithPermit` itself, on the device. A purchase can
   wait 10 minutes to 3 hours after funding (tab open).
5. **Leftovers back**: the identity's USDC and HYPE return to the private balance through a fresh receive address.
6. **The API key** is kept on the device only, encrypted (AES-GCM) under a key from the private account.

Rules: at most $50 per top-up; "Credits stay with HyperFlow and can't be withdrawn yet." shown before confirming.

## Validated on Elysium mainnet (Dec 12, 2026)

| | |
| --- | --- |
| Payment contract | `0x9398D5B93Bb6B87D7acED339343978e7bf5bAbff` (UUPS proxy; implementation `0x0022…bd5c`), read live from `/public/config` |
| Calls | `buy(token, amount, accountId)`, `buyWithPermit(…, deadline, v, r, s)`; event `Bought(accountId, payer, token, amount, credit)` |
| History | 7 purchases ever, all `buyWithPermit`, each paid by the sending wallet; smallest $1 |
| USDC permit | EIP-712 domain ("USDC", "1", 99901) |
| Admin | owner `0xd158…c5b6`, one plain wallet, no timelock: the reason for the $50 cap |
| Sign-in | Privy (app `cmrq6eww201pk0cjtzq7w5wbb`); HyperFlow's `/api/*` needs a Privy token, so an API key alone can't read the balance |
| Gas | one `buyWithPermit` ≈ 127k gas ≈ 0.000135 HYPE |

`npm run test:hyperflow`: 24 checks on a mainnet fork against HyperFlow's real contract (identity derivation, standard
pieces arriving exact, purchases from the identity credited 1:1, the account read back from chain, the $50 cap, the
sweep back to the private balance, the user's wallet sending nothing after its shield).

## Not yet

- **Phase 1 (spec only):** a one-time payer contract per top-up (CloakAIPay), so a top-up needs no funded identity.
  Waits on HyperFlow confirming it credits `accountId` whoever pays (check A), a stable account id (B), and Gloam's
  new vaults. Nothing vault-bound goes to mainnet before them.
- **Testnet:** HyperFlow is mainnet-only; the fork test runs against its real contract instead of a mock.
- **A live check:** one real $5 round trip on mainnet by the user before announcing.
