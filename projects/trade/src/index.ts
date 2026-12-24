/**
 * Private trading on Elysium's launchpads (Montra and Ascend for now), from a trading account the private account
 * controls.
 *
 * Each private account has one lasting trading account (account.ts): an ordinary address whose key is made on the
 * device from the private account's seed. Money goes private balance → trading account → trades → private balance:
 *   1. fund:     private notes leave Gloam's vault straight to the account, in standard pieces, by the relay.
 *   2. trade:    the account signs and sends CloakTradeRouter.swap itself (ours: exact-input swaps on Elysium's
 *                Uniswap v4 PoolManager, any hook). One transaction, no proof, no keeper; proceeds stay for the next.
 *   3. cash out: the account pays its own receive address, which shields it back into the private balance.
 * Only pairs Gloam's vault holds can be traded (HYPE, KNTQ, USDC): what a sale brings must be able to go home.
 *
 * The account's trades are visibly linked to each other; which wallet it belongs to is not. The trader is told so.
 * Nothing is kept only on the device: a new device derives the same account and finds its holdings from the chain.
 *
 * Markets, orders and price bounds are in market.ts; the account, funding, trading and recovery in account.ts.
 * Checked on a fork of Elysium mainnet: test/trade.fork.ts and test/lost-device.fork.ts.
 */
export * from "./market.js";
export * from "./account.js";
export * from "./pads.js";
export { HYPE } from "@privacy-for-elysium/eloscape";
