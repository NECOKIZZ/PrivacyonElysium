# Private trading (spec)

*Privacy on Elysium, 24 Dec 2026. One of two separate projects: this one trades tokens, `SPEC-LAUNCH.md` launches
them. Neither imports the other, so either can break without breaking the other. This version replaces the
per-holding seats of 19 Dec with one lasting **trading account**.*

Part A is the technical spec. Part B explains it in plain words, with examples and scenarios. Part C is recovery, in
both forms. Part D is the keeper. Part E is what's done, how it is tested, and what's still to do. Part F is
changing to a new trading account. `SPEC-LAUNCHPAD-REPO.md` is how to move this project, with
launching, to its own repository.

---

## Part A: technical spec

### A.1 What it does

A trader moves money from their **private balance** in Gloam's vault into their **trading account**, trades Montra
and Ascend tokens from it in one ordinary transaction each, and cashes out back into the private balance whenever
they like. On chain, the trader's wallet never appears.

**The trade-off, stated plainly to the trader:** the trading account's trades can be linked to each other (it is
one address), but nothing links that address to their wallet. Seats (19 Dec) hid even that, at the cost of a proof,
a relay call and a keeper tip on every trade, holdings that expired, and roll-overs. The account trades at plain
transaction cost and speed, keeps working with every relay down, and never expires.

### A.2 Code and contracts

| Piece | Where | What it is |
|---|---|---|
| Markets | `projects/trade/src/market.ts`, `pads.ts` | Finding a token's market, quotes, orders, the router's ABI and deployments. Reads the launchpads itself; does **not** import the launch code. |
| Trading account | `projects/trade/src/account.ts` | The account's key, funding, buy, sell, cash out, recovery, the send queue. |
| CloakTradeRouter | `projects/trade/contracts/CloakTradeRouter.sol` (`npm run build:trade`) | Unchanged. Exact-input swaps through Elysium's Uniswap v4 PoolManager, one or more hops, on any pool whatever its hook. |
| Screen | `apps/web/src/projects/trade/TradePage.tsx` | Trading balance, Add funds, Cash out, Buy, holdings, the warning. |

Nothing new is deployed: no escrow, no seats, no contract for the account (it is a plain address).

**CloakTradeRouter**, in full:
- `swap(Order)` with `Order = {route: Hop[], amountIn, minOut, deadline, nativeIn, nativeOut, wrapper, tipTo, tip, to}`
  and `Hop = {PoolKey key, bool zeroForOne}`.
- What a trade brings goes to `to`, or to `msg.sender` when `to` is zero (the usual: it stays in the trading
  account); native change always goes back to `msg.sender`. `to` can't be the router or the PoolManager.
- Native HYPE in or out. When a pool trades WHYPE (Ascend), it wraps on the way in and unwraps on the way out.
  Tokens in are pulled from the caller (approve first).
- Checks: deadline, non-empty route, hops that join (each hop's input is the last one's output, and later hops must
  consume exactly what the previous gave), `msg.value` exactly right, `minOut`.
- An optional tip in native HYPE to `tipTo`: out of the native output on a sale, otherwise from `msg.value`. The
  trading account sends its own trades, so it never tips (the tip stays from the seat era and costs nothing unused).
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
trade, the order is also simulated from the trading account itself. The bound is measured from the **quote the trader confirmed**
(`quoted`, scaled to the amount really traded), not only from the price at that moment: `minOut` = the higher of the
two, minus the slippage (3% by default, at most 50%). If the price has already moved past the slippage from the
confirmed quote, the trade is refused before money moves (nothing is sent). Someone who
moves the pool between the quote and the trade can't drag the bound with it.

The router refuses orders that would lose money by mistake: a tip with no recipient (it would be burned), a native
first or last pool not paid or paid out natively, and a pool that takes or gives the wrong sign (a broken hook). Its
`Swapped` event reports what the first pool really took (`paid`), which is less than the order's input when the pool
stopped at its price limit and the rest was refunded.

### A.4 The trading account

**Its key.** `tradingKey(core, index) = keccak256(abi.encode("cloak-trade-account-v1", noteSeed, uint256 index))`,
reduced into secp256k1's range (`% (n - 1) + 1`). `noteSeed` is the private account's own secret (the one its notes
come from), so the same wallet gives the same account on every device, and nothing else can. **This derivation is
fixed for good**: once money sits in an account, changing it would lose the account. `test/trade-account.check.ts`
pins three test vectors (seed `0x1234`, index 0 → `0x19dC…5De8`; index 1 → `0x07D0…7250`). Index 0 is the first
account; 1, 2, … are the ones the trader starts later (Part F).

The key exists only in memory, made on unlock. Nothing is stored; there is nothing to back up.

**Its home.** Each account has a receive address of the private account, used only for its cash-outs:
`homeIndex(core, index) = 2^42 + (keccak256(abi.encode("cloak-trade-home-v1", noteSeed, uint256 index)) % 2^40)`.
It is hashed because a receive index is public when it shields: plain numbers would show whose second or third
account a cash-out came from. The range is clear of every other in use (10M to 1.01B, 2B, 4B to 5B, 2^40, 2^41 to
2^41 + 2^40). **Fixed for good**, like the key. Vectors: seed `0x1234`, accounts 0, 1, 2 → 5396941154776,
5297515439049, 5464984538599.

### A.5 The money path: vault → account → vault

**Add funds** (`planFunding(acct, asset, amount)` then `fundTradingAccount(acct, plan)`):
- The amount is split into **standard pieces**, at most four, rounding up to the finest step that fits (HYPE: the
  vault's standard sizes; USDC 1000 down to 1; KNTQ 1000 down to 0.1). 2.9 HYPE is 2 + 0.5 + 0.2 + 0.2; 2.95 rounds
  up to 2 + 1. Past four of the largest piece it uses that many of the largest (at most 25). So a funding looks like
  everyone else's pieces, not like the exact cost of one trade.
- If the account holds less than half the gas reserve (0.02 HYPE), a 0.02 HYPE gas piece goes first.
- Each piece is one note made to exactly that size (`exactNote`), then a vault `unshield` straight to the account,
  sent by the relay. Gloam's exit fee (0.5%) is added on top, so the account receives exactly the piece.
- The plan shows the trader the pieces and what leaves the private balance before anything is sent.
- **Resumable.** The plan records the account's balances at the start; running it again sends only the pieces that
  haven't arrived. A cut-off funding is finished by running the same plan, never doubled.

**Buy** (`buyPrivately(acct, setup, market, {amount, slippageBps, quoted, to})`):
1. Checks the pairing is one the vault takes (`vaultTakes`), the quote and bound (A.3), and that the account holds
   the amount (plus gas). If not, it throws `NeedsFunds(asset, short)` before sending anything; the screen offers
   "Add funds and buy".
2. For a token pairing (KNTQ, USDC), one `approve` of **exactly** the amount to the router. No standing approvals,
   ever: the next trade approves again.
3. The order is simulated from the account, then sent: one `swap` transaction from the account. What it buys stays
   in the account (or goes to `to`).

**Sell** (`sellPrivately(acct, setup, market, {shareBps, slippageBps, quoted, to})`): `shareBps` of the account's
live balance of the token (all by default); one exact `approve`, one `swap`. What it brings stays in the account for
the next trade.

**Cash out** (`cashOut(acct, asset, {amount | all})`): the asset moves from the account to its home receive address,
which shields it into the private balance (`collectReceived` for HYPE, `collectAsset` for USDC and KNTQ). For HYPE,
the gas reserve stays behind unless the trader picks "everything". `finishCashOut` shields whatever waits at the home
address; it is safe to repeat.

**Sending.** Every transaction from the account goes through one queue per account: in the page (a promise chain)
and across tabs (`navigator.locks`). Each is signed locally with the pending nonce, so its hash is known before it is
sent. If the send fails or its answer is lost, the queue looks for that hash on chain before deciding anything; if a
transaction with that nonce went out but isn't this one, it stops with `SendUnsure` rather than guess. **A send is
never repeated**, so a dropped response can't trade twice.

**Never the wallet.** `to` (on a buy, a sale or a cash-out) can't be zero, a router, or the trader's own wallet
(`setup.owner`). The main wallet never sends to, receives from, or appears in any transaction of the account.

**Costs.** Gloam's exit fee on each funding piece. Plain gas on each trade (an approve is about 80k, a swap up to
900k). The gas reserve is the account's own HYPE, and comes back on "everything".

### A.6 What anyone can see

| Step | Others see | Hidden |
|---|---|---|
| Shield | the wallet put money into the vault | everything after |
| Add funds | standard-size pieces leaving the vault to an address | that the address is the wallet's |
| Buy, sell | one account's trades, balance and history | which wallet it belongs to |
| Cash out | the account sent money to an address, which shielded it | that the address is the trader's |

**The screen says it in those words.** The line on the page: "Your trades can be linked to each other. Your wallet is
not shown." Under Buy: "Others see: One account's trades, balance and history. Hidden: Which wallet it belongs to."
A one-time warning per wallet on each device, before the first trade: "Your trades come from one trading account.
Anyone can see that account's trades, balance and history, and link them to each other. Nobody can see that it is
yours, and nothing links it to your wallet." The Add funds hint: "Adding a round amount ahead of time is more private
than adding the exact cost of one trade."

What can still link an account to a wallet, off chain or by habit: funding right after a shield with the same amount,
or always trading right after unlocking. The node operator (RPC) sees one session read both the private account and
the trading account. Spacing things out and round amounts help; nothing on chain links them.

### A.7 Limits

- The vault's per-deposit limits (today: 12 HYPE, 1,400 KNTQ, 500 USDC per deposit) are handled by splitting into
  several notes. If the vault is full, a cash-out waits at the home address until there is room ("Finish cash out").
  Nothing is lost.
- Fee-on-transfer or rebasing tokens aren't supported (the router checks amounts exactly).
- One account trades at a time (the current one). Older accounts only sell and cash out.

---

## Part B: in plain words

### B.1 The picture

**Gloam's vault** is a big shared safe; your **private balance** is your share, and nobody can tell whose share is
whose.

Your **trading account** is a wallet that belongs to your private account, not to you by name. Think of it as a
trading desk with a number on it. Anyone walking past can see desk #7's trades and what's on it. Nobody can see whose
desk it is. Its key is made from your private account each time you connect, so you never carry it around and every
device finds the same desk.

- **Add funds** takes money from the safe to the desk, in standard-size bundles like everyone else's.
- **Buy and sell** happen at the desk, one click each, at normal speed and cost. Nobody else is involved.
- **Cash out** puts money from the desk back into the safe.

**The router** is the counter where the desk trades: it takes the payment, does the swap on Montra or Ascend, and
hands the result back to the desk.

### B.2 Example: Alice buys EQTR on Montra

1. Alice adds 3 HYPE. She sees "Adds 2 + 1 HYPE and 0.02 HYPE for gas; from your private balance 3.035 HYPE" and
   confirms. Three bundles leave the safe to her desk.
2. She opens EQTR's page, types 1 HYPE, sees "about 32,000 EQTR", taps Buy. One transaction from the desk.
3. Her holdings show "EQTR: 32,000, worth about 0.99 HYPE". There's no date: it never expires.

### B.3 Example: Alice sells half, then cashes out

1. She taps "Sell half": 16,000 EQTR sell, and the HYPE lands on her desk, ready for the next trade.
2. Later she taps Cash out, HYPE, everything. The desk sends it to its own private receive address, which puts it
   back into the safe. Her desk is empty.

### B.4 Example: a USDC token, short of funds

Alice types 50 USDC for an Ascend token, but her desk holds 20 USDC. The button reads "Add funds and buy": it adds
the 30 USDC she's short (as standard bundles, 20 + 10), then buys. The USDC approval is for those 50 exactly, and
nothing stays approved.

### B.5 Scenarios

- **Every relay is down.** A funded desk still trades: trades need nothing but the chain. Only Add funds and Cash
  out wait.
- **She clicks Buy twice, or the network drops the answer.** The desk sends one thing at a time, and checks the chain
  before deciding whether something went out. It never trades twice.
- **Someone sends her desk a token.** It sits there, but it's never listed: only tokens our router delivered count as
  holdings.
- **She closes the tab during a cash out.** The money waits at the desk's receive address. Next time, "Finish cash
  out" completes it.
- **She tries to send a buy to her own wallet.** Refused: that would link the desk to her.

---

## Part C: recovery

### C.1 Technical

Nothing about trading is stored. On connect, `recoverTrading(acct, setup)` rebuilds everything from the chain:

| What | How |
|---|---|
| The account | `tradingAccount(acct)`: derived from the private account (A.4) |
| Its balances | HYPE, USDC and KNTQ read at the account |
| Its holdings | `tokensBought`: Transfer logs **from one of our routers to the account** (in 5M-block chunks), minus the pay assets and WHYPE; each one it still holds is listed with its market (`known: false` if the market can't be read now: still held, sellable once it can) |
| An unfinished cash-out | balances waiting at the home receive address; `finishCashOut` shields them |
| Notes a lost device never announced | `recoverNotes` runs first, so the private balance is whole before anything else |

A cut-off funding is finished by running the same plan again (A.5). A cut-off trade either happened (it shows in the
balances) or didn't; there is no middle state.

### C.2 In plain words

A new phone with the same wallet finds the same desk, what's on it, and any cash out that didn't finish. There's
nothing to back up and nothing to lose: the desk's key is made from your private account, and everything else is on
the chain.

---

## Part D: our keeper

**Trading no longer needs it.** A funded trading account sends its own trades; the relay is only used to fund the
account (vault unshields) and to cash out (receive-address shields), and any relay that serves Gloam works for those:
ours or Cloak's. The keeper is unchanged and still serves Eloscape and Pantheon seats.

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

## Part E: done, tested, still to do

**Done (24 Dec 2026).** `projects/trade` split into markets and the account; the seat code removed from trading
(seats stay in `projects/eloscape` for Eloscape and Pantheon); the screen rewritten; the router unchanged.

**Tested on a fork of mainnet** (`npm run test:trade`, 60 checks; `npm run test:lost-device`, 24;
`npm run test:trade:account`, 27 offline):
- the key's test vectors; the same account on a second unlock; not the wallet;
- funding in standard pieces with the gas piece, exact arrival, a rerun sends nothing;
- buy and sell on Montra (HYPE), an Ascend WHYPE pair and an Ascend USDC pair, and a KNTQ-paired Montra token;
  two buys of one token make one holding; a buy sent to another address lands there;
- no relayed call between funding and cash-out; trading with every relay refusing;
- exact approvals only, nothing left approved after any trade;
- `NeedsFunds` and the slippage bound refuse before anything is sent; a buy to the owner's wallet is refused;
- two buys at once run one after the other; a send whose answer is lost is found, not repeated;
- a junk token sent to the account is not listed;
- cash out HYPE (reserve kept) and USDC, and "everything";
- a wiped device finds the account, its balances, its holdings and an unfinished cash-out, finishes it, sells, and
  cashes out; the launch half (launches, fee boxes, first buys, launch addresses) still holds;
- changing accounts (Part F, F.7): the trade count, the suggestion, the next account unused until funded, then
  current on any device; a wiped device finds three accounts with the right one current, an older one's holding,
  sold and cashed out there; sends to another of the owner's accounts refused; no transaction between two accounts;
- the wallet appears in no transaction after its shields: not as sender, receiver, or anywhere in the data.

**Still to do:**
- Deploy the router and record it in `DEPLOYMENTS.tradeRouters`; set `VITE_TRADE_ROUTER`.
- A live test with real money (Bob): fund, trade, cash out, then a new device.
- Check that Cloak's relay serves the two calls the account needs (vault unshields to the account, receive-address
  shields). On the fork our keeper's copy of Cloak's relay code serves both.
- Later, as traction grows (Bob, 24 Dec 2026: "we will increase the scope of private trading as we go"): more
  markets than Montra and Ascend, e.g. Kalos tokens, Eleos (eleos.fun, listed by Agora; first check whether its taxed
  tokens tax inside the transfer, which the router can't trade), or any Uniswap v4 pool paired with HYPE, USDC or KNTQ
  (the router already takes any pool; only `findMarket` would change).
- Later: stops and limits that run while the trader is offline (`ROADMAP.md`).

---

## Part F: changing the trading account

*Built 24 Dec 2026, as Bob asked (suggest a new account after 10 trades). Code: `findAccounts`, `accountUsed`,
`recoverTradingAll`, `tradeCount`, `suggestNewAccount`, `homeIndex` in `account.ts`; the screen in `TradePage.tsx`.*

### F.1 Why change accounts

Inside one account every trade is linked to every other: that is the stated trade-off (A.6). The risk isn't the
number of trades by itself. It is that the account builds up a **profile** (its history, its sizes, its habits), and
one mistake anywhere (funding right after a shield with the same amount, sending a buy to an exchange deposit
address, a public post) ties the whole profile to a person. Changing accounts limits what one mistake reveals to that
account's history.

Changing does **not** make trades inside an account less linkable, and done carelessly it links the two accounts
(F.4). So it is advice, never forced.

### F.2 Accounts are numbered, and recovery already finds them

Accounts are index 0, 1, 2, … of the same derivation (A.4). Nothing new is stored:

- **Used** means the account has sent a transaction (`nonce > 0`) or holds anything (HYPE, USDC, KNTQ, or a token from
  `tokensBought`), or money waits at its home address.
- **Current** is the highest used index. A new account becomes current when it is first funded. Until then, nothing
  has changed on chain, and every device still shows the old one.
- **Recovery** (`recoverTradingAll`) checks index 0, 1, 2, … and stops at the first unused one. Gaps can't
  happen, because a new account is always the next index after the current one and only counts once funded. To be
  safe against a funding cut off before its first piece, it checks one index past the first unused.
- **Older accounts** stay listed while they hold anything, with Sell and Cash out only. Buying is only from the
  current account. An older account that is empty drops off the screen; recovery still finds it.

### F.3 The home receive address doesn't count accounts

A receive address's index is public when it shields. With plain numbers (the first version used `6_000_000_000 +
index`), 6,000,000,001 would say "this person's second trading account", and the number of accounts per person would
show. So the home index is hashed (`homeIndex`, A.4), as the launcher's fee routes are (`SPEC-LAUNCH.md` A.5). Changed
before go-live, so no money ever used the old numbers.

### F.4 How to change without linking the two accounts

The two accounts must never touch on chain, and the money between them should not be traceable through the vault by
amount and timing. Elysium's vault has a small crowd, so this matters more here than on a busy chain.

1. **Never move anything directly** from the old account to the new one. A buy or sale's `to` is refused when it is
   any of the owner's own trading accounts (index 0 up to the sending account + 2), not only the wallet.
2. **Tokens stay where they are.** They can't go through the vault (only HYPE, KNTQ, USDC can). The old account keeps
   its holdings and sells them there when the trader wants.
3. **Money goes through the private balance.** Cash out from the old account, then later add funds to the new one in
   standard pieces. The screen suggests **not** adding the same amount right after cashing out, and says why:
   "Waiting a while, and adding a different round amount, keeps your two accounts apart."
4. **Cost.** Moving money costs Gloam's 0.5% exit fee again on what is added, plus a new 0.02 HYPE gas piece. That is
   why the advice isn't too frequent.

### F.5 When to suggest it

- **Count trades, not transactions.** Swaps by the account, from the router's `Swapped` event (its `caller` is
  indexed, so this is one log query). Approvals and cash-outs don't count.
- **Suggest after 10 trades**, as Bob proposed, as a quiet line on the trading balance: "This account has made 12
  trades. Starting a new account keeps your older trades separate from new ones." with a "Start a new account"
  button. Dismissible. It shows again after 10 more trades.
- **Best moment: when the account is empty.** Right after "Cash out everything" with no holdings left, the suggestion
  becomes the default next step, because changing then costs nothing extra and leaves no old account to look after.
- **Never in the middle of a trade or a funding.**

### F.6 The screen

- The trading balance header: "account 2" (1-based) and the trade count, with the account's address under it.
- The suggestion (F.5), with "Not now" (remembered on the device per wallet and account, at that trade count) and
  "Start a new account". The button alone also shows once an account has traded, for changing early.
- "Start a new account": a short sheet with the advice in F.4, then Add funds goes to the next index. Until that
  funding lands, nothing has changed and every other device still shows the old account.
- "Older accounts": one row each with its money and holdings, Sell all per holding, Finish cash out when something
  waits, and Cash out everything. Only accounts that still hold something are listed.
- Copy rules as the rest of the page: no em dashes, colons or semicolons on screen.

### F.7 Checks to add when built

- The next index is derived, not stored. A new device with only the wallet finds every account, the current one,
  each one's holdings, and an unfinished cash-out on any of them.
- A funded index 1 becomes current on every device. An unfunded "new account" changes nothing.
- A buy or sale `to` any of the owner's trading accounts is refused.
- No transaction ever goes between two of the owner's trading accounts.
- The trade count matches the swaps.
- Home indexes are hashed: no two accounts' home indexes are consecutive or reveal the account number.

