# Private Pantheon: spec

Trade Pantheon's perps (pantheonperps.com, live on Elysium mainnet since late November 2026) without your wallet
appearing. Every position is opened by its own **seat**: a one-time account funded from your private balance in
Gloam's vault, the same as private Eloscape plays and private Montra holdings. Pantheon sees a fresh address trading.
Nobody can tell which wallet it belongs to.

Nothing new is deployed. It uses Pantheon's live engine, Gloam's live vault, and Cloak's live escrow for one-time
accounts (`CloakGloamBids`, `0x0334…1758`) through its owner-signed `ownerCall`, plus Cloak's relay to send every
transaction.

## How a private position works

```
Your private balance (Gloam's vault: USDC and HYPE notes)
   │ 1. two notes leave the vault, by zero-knowledge proofs, to one fresh seat:
   │      the margin in USDC, and a little HYPE for Pantheon's execution fees
   ▼
Seat ── approve, requestOpen(market, side, margin, leverage, price, limit, take-profit, stop) ──▶ Pantheon's engine
   │ 2. every call is signed by a one-time key your device derives from your private account,
   │    and sent by Cloak's relay: your wallet never sends a transaction
   │ 3. Pantheon's keeper fills it (or cancels it, and the margin comes back to the seat)
   │ 4. close: requestClose, or the take-profit or stop fires, or Pantheon liquidates;
   │    the payout goes to the seat (if it's deferred under Pantheon's daily cap: claimDeferred later)
   ▼
USDC back into Gloam's vault through a fresh receive address of yours; leftover HYPE through finish
```

- **One seat per position.** Two of your positions never share an address, so they can't be linked to each other.
- **The seat lives 180 days by default** (up to two years, your choice at open). A position must close before then.
  After that, anyone may push the seat's funds to its fallback, which is a receive address of your private account,
  never your wallet. So nothing can be stuck, and nothing can go to anyone else.
- **Found again on any device.** As with Eloscape and Montra seats, a seat is rebuilt from the chain after you sign
  in (its fallback is derived from the note).

## Calls (Pantheon's own, read from its live contracts)

- **Markets:** every market in Pantheon's feed, 335 today: 31 Elysium coins priced by Pantheon's own oracle, and
  179 crypto, 108 stocks, 5 indexes, 9 commodities and 3 FX markets priced from Hyperliquid, at up to 5× (60% of that
  outside market hours for stocks and the like). Each sampled market is enabled on the engine.
- Market id: `keccak256("elysium:" ‖ token address)` for Elysium coins (checked against the live position),
  `keccak256(name)` for the rest ("BTC", "xyz:NVDA"), as Pantheon's page computes it.
- Room per side: the engine's caps (`maxSideShareBps` and `maxMarketShareBps` of the pool's `totalAssets`) less its
  `longSize`/`shortSize` for that market, plus Pantheon's own coin caps from its feed for Elysium coins.
- `requestOpen(bytes32 market, bool isLong, uint256 collateral, uint16 leverage, uint256 price, bool limit,
  uint128 takeProfit, uint128 stopLoss)`, payable with `executionFee()` (0.0005 HYPE today). It pulls USDC from the
  caller, so the seat approves the exact margin first.
- `requestClose(positionId, acceptablePrice)` and `requestTrigger(positionId, price, stopLoss)`, both payable, and
  `cancelOrder(orderId)`.
- `claimDeferred(trader)`: anyone may call it for a trader, so the relay can sweep a seat's deferred payout.
- Prices are 18-decimal USD, from Pantheon's oracle `read(token)`. Pantheon's keeper fills with
  `executeOpen` and `executeClose(orderId, fillPrice, priceTime)`.
- **USDC goes home through a receive address.** The escrow's `finish()` sends tokens to Cloak's launch vault, which
  doesn't hold USDC, and `ownerCall` can't call Gloam's vault directly. So the seat sends its USDC to a fresh
  receive address of your private account, which deposits it into Gloam's vault as a note only you can spend. The
  SDK's own sweep only covers the tokens it lists, so the integration sweeps USDC itself (`collectUsdc`). The HYPE
  left over from fees goes back through `finish()`, last.
- The engine is read from Pantheon's pool (`engine()`) at every open, so the pending engine swap needs no change.
  Each seat remembers the engine its position lives on: closes and claims go there even after a swap.

## Privacy, stated plainly

| Hidden | Public |
| --- | --- |
| Which wallet owns a position | Each position's market, side, margin, leverage, size, take-profit and stop (Pantheon shows them for every trader) |
| That two positions belong to the same person | That a seat was funded from Gloam's vault |
| Your private balance | When the seat traded |

- **Your privacy depends on how many people use the vault.** Today Gloam's vault holds about $17 of USDC. If you
  deposit $500 of USDC and a $500 position opens a minute later, the two are easy to link. Wait, and use round sizes.
  Privacy grows as the vault fills.
- **Margin sizes in later phases.** Phase 2 splits the margin into standard sizes (500, 200, 100, 50, 20, 10 USDC),
  one position per seat, the same way Eloscape's Split Play does. Several smaller positions are harder to match to
  one deposit than a single odd-sized one.
- The page reads the chain through the public RPC, which sees your IP next to the seats it asks about. Use a VPN or
  your own RPC (`VITE_RPC_URL`) if that matters to you.

## Costs and limits

- **Gloam's fee:** the vault keeps 0.5% of each note that leaves it, so 0.5% of the margin and of the fee HYPE.
- **Pantheon's own fees** apply as for anyone: 0.2% to trade, borrowing per hour, and 0.0005 HYPE per request.
- **Pantheon is small today:** 3× leverage at most, and each side of each market is capped at 7% of the LP pool
  (about $2.5k), so most side caps are $0 to $800. Pantheon cancels an order over the cap, and the margin comes back
  to the seat. The page reads the room before you open.
- **Payouts over Pantheon's daily cap** (10% of its pool per day) are deferred. The seat collects them later with
  `claimDeferred`, then returns them to the private balance.
- **Pantheon's keeper decides what it fills.** Nothing in its contracts treats a contract address differently (no
  `tx.origin` in the bytecode), but its off-chain keeper could. The first mainnet test checks a real fill.

## Gas

The relay pays the gas for seat calls, as for Eloscape plays. The seat pays Pantheon's execution fee from its own HYPE.
That's why each position takes a little HYPE as well as its USDC margin. The default is 0.003 HYPE, enough for an
open, a close and a take-profit or stop change. Whatever is left comes back.

## Build plan

1. **Integration** (`projects/pantheon`), **done**: market ids, engine and oracle reads, opening a seat with USDC plus fee
   HYPE, open, close, triggers, deferred claims, return to the vault, and recovery on a new device.
2. **Fork test** (`test/pantheon.fork.ts`, `npm run test:pantheon`): **done, 17 checks pass.** On a fork of Elysium
   mainnet, with real proofs, Gloam's real vault and Pantheon's real engine:
   - a seat opens a position;
   - Pantheon's keeper (impersonated) fills it;
   - the seat closes it, and the keeper fills the close;
   - the payout returns to the private balance;
   - a new device finds the position again;
   - the trader's wallet never appears.
3. **Page** (`/pantheon`), **done**, matching Pantheon's own trade page: a candlestick chart (Pantheon's candles,
   relayed by `api/pantheon/candles.js`) with entry and liquidation lines; a searchable market list by class; price,
   24h, volume or market cap, room per side and the pool's money; market or limit orders, slippage, a leverage
   slider, take-profit and stop, liquidation price, fees, the most a trade can win, and the market's limits. Also: Cloak's look; markets and room from Pantheon's feed, relayed by this site
   (`api/pantheon/markets.js`, since Pantheon's API sends no CORS headers); shield and withdraw USDC and HYPE; open
   with optional take-profit and stop; close, cancel, and bring the money back; positions found again on any device.
   Browser test on a mainnet fork (`npm run test:ui:pantheon`): 14 checks pass.
4. **First live test** with small amounts: one $10 position, open, then close. It checks two things the fork can't:
   that Pantheon's real keeper fills a seat, and that Cloak's relay sends seat calls aimed at Pantheon.
5. **Phase 2:** split margins into standard sizes.
