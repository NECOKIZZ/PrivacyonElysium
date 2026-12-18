# Private launching (spec)

*Privacy on Elysium, 18 Dec 2026. One of two separate projects: this one launches tokens, `SPEC-TRADE.md` trades
them. Neither imports the other, so either can break without breaking the other.*

Part A is the technical spec: what was built, how, with which contracts and rules. Part B explains the same thing in
plain words, with examples and scenarios. Part C is recovery (what happens when a device is lost), in both forms.
Part D is what's still to do.

---

## Part A: technical spec

### A.1 What it does

A creator launches a token on Montra (Ascend next) and pays for it from their **private balance** in Gloam's vault.
On chain, nothing names the creator's wallet: not the launch, not the token's creator, not where the fees go.

### A.2 Code and contracts

| Piece | Where | What it is |
|---|---|---|
| Launch library | `projects/montra/src/index.ts` | Builds, sends, claims, recovers. Imports only the shared base (`projects/eloscape`: vault config, seats, `collectAsset`). |
| CloakMontraLauncher | `projects/montra/contracts/CloakMontraLauncher.sol` | The shared launcher. It is the "creator" Montra sees for every private launch, so the creator field names no one. |
| CloakFeeBox | `projects/montra/contracts/CloakFeeBox.sol` | One per launch (a minimal clone). Receives the creator's share of fees; can only forward to the creator's receive address. Permanent, ownerless. |
| CloakLaunchEscrow | `projects/montra/contracts/CloakLaunchEscrow.sol` | The one-time drop-off for the escrow path (A.6). |
| Builder code | `builderSuffix("cloak")` | Montra Builders attribution (ERC-8021) on every launch. |

None is deployed on mainnet yet (`MONTRA_LAUNCHER` is empty): an independent review comes first (umbrella spec,
phase 4).

### A.3 Which pairs can be launched against

A launch's creator fees are paid in the token it is paired with. They must be able to go back into the private balance,
so **a launch may be paired only with an asset Gloam's vault holds**. Today those are HYPE, KNTQ and USDC. This is
read live: `launchRows` keeps only Montra's active pairings whose `depositLimit` in the vault is above zero, and
`launchPrivate` refuses any other. If the vault lists another asset tomorrow, it shows up with no code change.

| Pairing | Launch paid with | First buy at launch | Creator fees come in |
|---|---|---|---|
| HYPE (Montra's native pools) | private HYPE | yes, in HYPE | HYPE |
| KNTQ | private HYPE (Montra's launch fee is HYPE) | no: buy it privately right after, with trading (it becomes a holding) | KNTQ |
| USDC | private HYPE | no: same as KNTQ | USDC |

The launch itself is always paid in HYPE, because Montra's launch fee is HYPE (`launchFee()`, sent as value).

### A.4 Keys: everything comes from the private account

The private account's seed (`core.keys.noteSeed`) gives, for the creator's k-th launch (k = 0, 1, 2, …):

- **launch address** `devAccount(core, k)`: an ordinary address that sends the launch and keeps the first buy's tokens
  and a little gas. Key = `keccak256("cloak-montra-dev-v1", seed, k)` mod the curve order.
- **fee controller** `feeController(core, k)`: never sends a transaction; it only signs two kinds of message for the
  fee box (a claim with a gas refund, and a repoint). Key from tag `"cloak-montra-feebox-v1"`.
- **fee destination**: receive address number `FEE_ROUTE_BASE + k` (2,000,000,000 + k) of the private account. A
  receive address belongs to the account; whatever arrives there can be shielded into the private balance by its owner
  key (CloakReceive), and the relay sends that shield.

`nextLaunchIndex` finds the first unused k (it reads the launcher's `Launched` events by controller), so a failed launch
doesn't use up its index and the next try reuses it.

### A.5 The live path: `launchPrivate` (direct)

1. **Cost.** `launchCost(devBuy)` = Montra's `launchFee` + the first buy + a gas reserve of today's gas price × 2 ×
   (3,000,000 launch gas + 4 fee claims × 260,000). The note that pays it is that plus Gloam's exit fee (`grossFor`).
2. **Cash out.** One private HYPE note leaves the vault to the launch address (a plain cash out, sent by the relay).
   If an earlier try already funded the address, nothing is cashed out again.
3. **Launch.** The launch address calls `launcher.launchDirect(params, choice, {controller, destination}, suffix)`
   with `value = launchFee + devBuy`. The launcher:
   - checks the factory against Montra's registry;
   - creates the fee box (CREATE2 from controller + salt, so `predictBox` knows its address in advance) and points the
     launch's creator fee route at it (`boxRoute`: the box alone, or a Montra fee splitter when the creator shares
     with holders or a builder slot);
   - calls Montra's `launchWith` as the creator, with the builder code appended;
   - sends the first buy's tokens to the launch address.
4. **Event.** `Launched(token, poolId, controller, box, splitter)`: this is how recovery finds it.

Fee split (`split`): creator / holders / builder slot, in basis points summing to 10,000. Montra caps the builder
slot at 20% of the creator side. All-creator launches skip the splitter.

### A.6 The other path: the escrow launch (built, not live)

`prepareEscrowLaunch` / `sendEscrowLaunch`: one note is unshielded straight to a **one-time escrow** whose address
CREATE2 derives from the note, every field of the launch, a refund note, a one-time exit key and a deadline (Gloam's
GloamMontraLauncher pattern). The launcher opens the escrow and launches in the same transaction. Changing anything
gives a different escrow, so the vault rejects the copied proof. If the launch can't happen, anyone can trigger the
refund note back into the vault; failing that, the exit key signs the money out. This needs a relay that sends the
launcher's call. Cloak's relay doesn't, so the direct path is live, and the escrow path waits for our keeper to serve it.

### A.7 Creator fees: `claimFeeBox`

- **HYPE pair.** The launch address sends `claimWithRefund(refund, 0, deadline, sig)`, signed by the controller. The
  box pulls the fees (from Montra's hook, or the splitter), pays the sender's gas back out of them, and forwards the
  rest to the destination. The destination is shielded (`collectReceived`). A claim only runs if the fees cover 1.5×
  their gas; what's already waiting is shielded either way.
- **Token pair (KNTQ, USDC).** The box holds no HYPE to refund gas from, so the launch address sends the open `claim()`
  and `sweep(token)` itself, paying the gas from what it kept (topped up from the private balance if short). The token
  at the destination is shielded with `collectAsset` (the vault's deposit limits are respected; what doesn't fit waits
  there for the next sweep).
- **Repoint.** `repointFeeBox` points future fees at another receive address (`FEE_ROUTE_BASE + k + j × 100,000,000`),
  or outside if the creator wants. It's signed by the controller.
- Anyone may call `claim()`; it can only ever pay the destination.

### A.8 The first buy's tokens: `sellDevTokens`

They sit at the launch address. `sellDevTokens(k, share)` sells them through Montra's own router. The launch address
signs, the slippage limit is 3%, and the proceeds are paid straight to the launch's receive address and shielded.

### A.9 Leftover gas: `reclaimLaunchAddress`

The launch address sends what it no longer needs to its receive address in one plain transfer (measured; a receive
address already used is a small contract, so a few tens of thousands of gas), and the relay shields it. It used to shield by itself, which costs a post-quantum deposit's gas (about 18M) and left about 0.03 HYPE
behind per launch; now only the transfer's own gas stays.

### A.10 What anyone can see

| Seen on chain | Links to the creator's wallet? |
|---|---|
| A vault cash out to a fresh address | No: the vault's proof hides which note paid |
| That address launching through the launcher | No: the address is new and derived from the private seed |
| Montra's creator field | The shared launcher, the same for every private launch |
| Fees going to a fee box, then to a receive address, then into the vault | No: the receive address belongs to the private account, not the wallet |
| The first buy at the launch address | Visible as a holder, unlinked |

### A.11 Ascend (next, not built)

From the fork proof (`test/ascend-probe.fork.ts`): Ascend's EscrowFactory lets a third party pay. Slot 1 is the fee
recipient (a contract is fine) and slot 2 receives the first buy. Its fee claims are open to anyone and pay WHYPE.
Ascend accepts WHYPE, KNTQ and USDC pairings (plus others the vault doesn't hold). The plan (umbrella spec, phase 3) is
a launcher v2 with an Ascend adapter and a fee box v2 that unwraps WHYPE, keeping the same key scheme so recovery works
the same.

---

## Part B: in plain words

### B.1 The picture

Think of **Gloam's vault** as a big shared safe used by everybody. Your **private balance** is your share of what's in
it. Nobody looking at the safe can tell whose share is whose. When money leaves the safe, nobody can tell whose
share it came out of.

Launching privately means: money comes out of the safe, does the launch, and the fees the launch earns go back into
the safe, without your wallet ever showing up.

The pieces:

- **The launcher** is a common contract that does every private launch. On Montra, it's listed as the token's
  creator. Because it's the creator of *every* private launch, the creator field tells nobody anything: like
  every parcel showing the same courier company instead of a sender's name.
- **The launch address** is a fresh, single-use address made just for this one launch, worked out from your private
  account. It's like a prepaid card bought for one purchase: it gets just enough money, does its one job, and
  keeps the change.
- **The fee box** is like a post-office box with a forwarding order you can't change by accident: whatever arrives is
  forwarded to one address of yours, and nowhere else, forever. No one owns it, so no one can steal from it.
- **Your receive address** is like a numbered deposit slot belonging to your private account. Money dropped there
  can be put into the safe under your name, and only you can do that.

### B.2 Example: Alice launches LHYP, paired with HYPE

1. Alice has 15 HYPE in her private balance. She fills in name, symbol, picture, picks a HYPE pairing, and asks for a
   0.3 HYPE first buy.
2. The app works out the cost: Montra's launch fee + 0.3 HYPE + a little gas money. One private note of that size
   leaves the vault to her brand-new launch address. Anyone watching sees "the vault paid some address", and that's
   all.
3. The launch address asks the launcher to launch. The launcher makes LHYP's fee box, tells Montra "the creator's
   fees go to that box", and launches. Montra records the launcher as creator. The 0.3 HYPE first buy lands at the
   launch address.
4. Bob and others trade LHYP. Every trade pays a fee; Alice's share piles up for her fee box.
5. Alice taps "Claim fees". The fee box pulls the fees, pays back the gas, and forwards the rest to her receive
   address, which is put into the safe. Her private balance goes up by about 0.078 HYPE (that's what it was on the
   fork). Her wallet never moved.

### B.3 Example: Alice launches LKNQ, paired with KNTQ

The same, with two differences:
- The launch is still paid in HYPE (Montra's launch fee is HYPE), but there's **no first buy at launch** on a KNTQ pair.
  If Alice wants some of her own token, she buys it privately right after with private KNTQ, using trading. It then
  shows up as one of her holdings like any other.
- Her fees come in KNTQ. Claiming sends the KNTQ from the box to her receive address, and it's put into the safe as
  private KNTQ (2.27 KNTQ on the fork).

### B.4 Example: why only HYPE, KNTQ and USDC

Montra offers dozens of pairings (stock tokens, other launch tokens, …). But if Alice launched against, say, a
stock token, her fees would arrive in that stock token. The safe doesn't hold it, so the fees could never become
private. Her only choice would be to receive them at a public address. So the launch screen only offers pairings the
safe holds. If the safe adds a new asset, the screen offers it automatically.

### B.5 Scenarios

- **The launch fails half way** (Montra refuses, the price moved, the connection dropped). The HYPE is sitting at the
  launch address. Tapping "Launch" again uses that same address and money; nothing is paid twice. Or "Bring it back"
  returns it to the private balance.
- **Someone copies Alice's launch transaction and changes it** (escrow path). The changed launch points at a different
  escrow, so the vault refuses the proof. Nothing happens.
- **Someone calls Alice's fee box "claim"** for her. Fine: the box can only pay Alice's address. They paid the gas,
  Alice got the fees.
- **Alice wants her fees to go elsewhere.** She repoints the box: to another of her receive addresses (still private),
  or outside if she chooses.
- **The fees are tiny.** A HYPE-pair claim waits until the fees are worth 1.5 times the gas, so she never loses money
  claiming.
- **The safe is full for KNTQ right now** (it has a total limit per asset). The KNTQ waits at her receive address, and
  the next claim or sweep moves it in.

---

## Part C: recovery

### C.1 Technical

Nothing about a launch lives only on the device. Everything is recomputed from the private account's seed plus the
chain:

| Lost on the device | Found again by |
|---|---|
| The private balance | The SDK re-reads the vault's sealed memos (`GloamPrivate.unlock` with no saved records). |
| Which launches exist | `recoverLaunches(launcher)`: for k = 0, 1, 2, …, derive the fee controller and look up `Launched` events with it; stop after 5 indexes in a row with none. |
| Each launch's fee box, splitter, token, pairing | From the same `Launched` event, the token and its hook (`quote` = the pairing). |
| Where fees go | The box's `destination()`; `destinationIndex` tries the original and up to 8 repoints. |
| The launch address and its key | `devAccount(core, k)`. |
| The first buy's tokens | `devBalance` at the launch address; `sellDevTokens` sells them. |
| Unclaimed fees | `claimFeeBox`, from any device. |
| Leftover gas or a failed launch's money | `reclaimLaunchAddress(k)`. |
| An escrow launch that never landed | Its refund note (kept until it lands) or `launchExit` with the one-time exit key. |

**Proved on a fork** (`npm run test:lost-device`). Alice launches LHYP (HYPE, with a first buy) and LKNQ (KNTQ), Bob
trades both, and Alice trades and has a sale cut off. Then the device is wiped. A new device with only her wallet:
finds her private balance exactly; finds both launches; claims 0.078 HYPE and 2.27 KNTQ of fees into the private
balance; sells the first buy's 4.98M LHYP for 0.34 HYPE, private; brings both launch addresses' gas home. Her wallet
sent nothing after her first deposits.

### C.2 In plain words

Your private account is like a master key. Every launch's pieces (the prepaid launch address, the fee box's signer,
the deposit slot) are cut from that master key in a fixed order: launch 0, launch 1, launch 2… A new phone can cut the
same keys again and check the chain: "was there a launch with key 0? yes. Key 1? yes. Key 2? no… no… no… done."
Then it knows every launch, its fee box, and what's waiting, and can claim, sell or bring back everything.

**What you must not lose is your wallet**: the master key is made from it. Losing the phone, the browser or the app
data is fine. Losing the wallet itself means losing the master key, as with any wallet.

---

## Part D: still to do

- Deploy the launcher after an independent review.
- Ascend: launcher v2 + Ascend adapter + fee box v2 (unwraps WHYPE).
- Serve the escrow path from our keeper, so a launch is one relayed transaction with no launch address.
- The web launch screen: show the pairings from `launchRows` (now only vault-held ones). For a KNTQ or USDC pairing,
  offer the first buy as an immediate private buy.
