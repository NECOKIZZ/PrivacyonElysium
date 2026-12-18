// Gloam relay for the keeper (Cloak v2 on Gloam). Relays the calls GloamCore and Cloak's escrows make, so the user's
// wallet is never the sender: vault transfers and cash outs (Gloam's vault and Cloak's launch vault), memo posts, and
// calls to Cloak's escrows (launch swaps, bids, batch orders). It holds no secrets and can't change a call:
// every spend is fixed by its proof, every escrow action by its escrow key or owner signature.
//
// Gloam's proofs carry no relayer fee, so the relay pays gas from its own wallet. What keeps that from being drained:
//   - only known targets and selectors (each vault's transfer and unshield, the board's postMemo, the escrows), never
//     anything else;
//   - every call is simulated first: one that would revert is refused and costs nothing;
//   - one in-flight call per spend (by nullifier) and per escrow call (by its exact data), and a spend already used on chain, or with a proof against a tree the
//     vault doesn't know, is refused before the gas estimate. Each spend's last send is kept a day: the spend isn't sent
//     again while that send could still land, and its lock goes only when nothing was sent or the send reverted;
//   - no cash out to the zero address, the token itself, a vault, the memo board or an escrow;
//   - failed sends count against their sender, capped (10% of the hour's budget each);
//   - memos only for a payment commitment already in a vault this relay serves, at most 8 per payment from each caller, and bodies
//     capped at the board's own 8 KB;
//   - an hourly HYPE budget (GLOAM_RELAY_HOURLY_SPEND, default 1 HYPE, Gloam's own default), after which it answers 429,
//     shared the way Gloam's relay shares its own: new sends may use up to 80% of it and refunds and exits all of it,
//     so the top is always there for getting money out; one sender (an IP, as the keeper's HTTP layer passes it) gets
//     at most 60% for its sends and another 60% for its refunds and exits, so its own sends never block its refund;
//     memos have their own budget (8% of the hour's), so free memo posts can't use up what sends need;
//   - per-IP rate limits, in the keeper's HTTP layer (RELAY_PER_MIN).
//
// Staged sends (docs/POSTQUANTUM-MIGRATION.md 2b): a call too large for one transaction (a post-quantum proof is about
// 152 KB, Elysium takes 95,000 bytes) goes through Gloam's GloamProofStage. The whole call is simulated first (an
// estimate has no size limit), then its parts are written, each waited for, then forward() is estimated again and
// sent. Parts that landed stay for a retry. Their cost counts against the same budgets as the send.
//
// Paid from the launch vault's fee. When the relay's wallet is the launch vault's fee recipient, the relay collects the
// vault's HYPE fees (collectFees, anyone may call it, the destination is fixed) once they pass a threshold, and that
// income becomes extra budget for calls about Cloak's own contracts (the launch vault and Cloak's escrows). Calls to
// Gloam's vault use the base budget only. So the more Cloak's vault is used, the more relaying it pays for, and spam
// still can't spend more than what came in plus the base budget. Fees in launch tokens stay owed to the recipient.
//
//   POST /gloam/relay {kind, to, data} -> {txHash}
import { makeQueue } from "./sendQueue.mjs";
import { decodeFunctionData, keccak256, parseAbi, parseEther, toFunctionSelector, zeroAddress } from "viem";
import { PROOF_STAGE_NOT_READY_MESSAGE, cloakStagePlan, proofStageReady, remainingWrites, writtenParts } from "@cloakely/sdk";

const VAULT_ABI = parseAbi([
  "function transfer(bytes proof, bytes32 root, bytes32 nullifier, bytes32[2] newCommitments)",
  "function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)",
  "function isSpent(bytes32) view returns (bool)",
  "function isKnownRoot(bytes32) view returns (bool)",
  "function commitmentSeen(bytes32) view returns (bool)",
  "function feesOwed(address) view returns (uint256)",
  "function feeRecipient() view returns (address)",
  "function collectFees(address asset)",
]);
const MEMO_ABI = parseAbi(["function postMemo(bytes32 paymentCommitment, bytes memo)"]);
const MAX_MEMOS_REMEMBERED = 100_000;
// memos one payment may have: tickets that don't fit the board's 8,192 bytes go in several (a bid or a governance
// release returning many notes, each post-quantum ticket about 2.3 KB). 8 memos hold about 28 tickets.
const MAX_MEMOS_PER_PAYMENT = 8;
/** The largest call relayed, in bytes: three post-quantum proofs and their call. Larger is sent in parts anyway. */
const MAX_CALL_BYTES = 600_000;
/** How long a staged part's receipt is waited for before the call is refused (parts that land are kept). */
const STAGE_RECEIPT_MS = 120_000;

// Budget shares, in percent of the hour's budget (Gloam's relay uses the same split). Settable per relay (`shares`).
const SHARES = { newSends: 80n, other: 92n, sender: 60n, back: 60n, memo: 8n, reverts: 10n };
const DAY_MS = 86_400_000;
/** Escrow calls that take money out or back (refunds, exits, claims): they may use the whole budget. */
const EXIT_SELECTORS = new Set(
  [
    // CloakLaunchSwap
    "rescue((bytes32,address,uint256,bytes32,address,uint256,bytes32,address,uint256))",
    "claim(bytes32,(bytes,bytes32,address,uint256),bytes)",
    "exit(bytes32,address,bytes)",
    // CloakGloamBatcher
    "claim((bytes32,address,bool,uint128,address,address),(bytes,bytes32,address,uint256),bytes)",
    "exitAfterTimeout((bytes32,address,bool,uint128,address,address))",
    "cancel(address,uint64)",
    "claimMany((bytes32,address,bool,uint128,address,address),(bytes,bytes32,address,uint256)[],bytes)",
    "exit((bytes32,address,bool,uint128,address,address),address,bytes)",
    // CloakGloamBids
    "finish((bytes32,uint256,address,address,address,uint256),(bytes,bytes32,address,uint256)[],bytes)",
    "exit((bytes32,uint256,address,address,address,uint256),address,address[],bytes)",
    "exitAfterTimeout((bytes32,uint256,address,address,address,uint256),address[])",
    // Gloam's routers: a refund is a swap() on a spent note, so only the exit is recognised here
    "exit(address,(bytes32,uint256,bytes32,address,uint256,bytes32,uint256,bytes32,address,uint256),address,bytes)",
  ].map((sig) => toFunctionSelector(`function ${sig}`)),
);

/**
 * The only escrow functions the relay pays for (review S-1): each spends a note, carries the owner's signature or a
 * proof, or is a once-only exit of a real position. Anything that succeeds without any of those (a round's settle or
 * checkpoint, a gate's creation, governor upkeep, GloamProofStage's writes) is sent by whoever wants it, from their own
 * wallet: the relay would otherwise pay for calls that cost nothing to make up. The same signatures serve Cloak's
 * current escrows and the older ones they replace, so exits from the older ones keep working through the drain.
 */
export const ESCROW_SELECTORS = new Set(
  [
    // routers (CloakRouter, and the older CloakLaunchSwap, CloakLaunchSwapV4, CloakRouterV4 and V5)
    "swap((bytes,bytes32,bytes32,address,uint256),(bytes,bytes32,address,uint256),bytes,address,uint256)",
    "claim(bytes32,(bytes,bytes32,address,uint256),bytes)",
    "exit(bytes32,address,bytes)",
    "rescue((bytes32,address,uint256,bytes32,address,uint256,bytes32,address,uint256))",
    // batchers (CloakBatcher, CloakGloamBatcher). cancel only for a round that holds orders, checked below
    "place((bytes,bytes32,bytes32,address,uint256),(bytes32,address,bool,uint128,address,address))",
    "claim((bytes32,address,bool,uint128,address,address),(bytes,bytes32,address,uint256),bytes)",
    "claimMany((bytes32,address,bool,uint128,address,address),(bytes,bytes32,address,uint256)[],bytes)",
    "exit((bytes32,address,bool,uint128,address,address),address,bytes)",
    "exitAfterTimeout((bytes32,address,bool,uint128,address,address))",
    "cancel(address,uint64)",
    // bids (CloakBids, CloakGloamBids)
    "place((bytes,bytes32,bytes32,address,uint256),(bytes32,uint256,address,address,address,uint256),bytes,bytes)",
    "finish((bytes32,uint256,address,address,address,uint256),(bytes,bytes32,address,uint256)[],bytes)",
    "exit((bytes32,uint256,address,address,address,uint256),address,address[],bytes)",
    "exitAfterTimeout((bytes32,uint256,address,address,address,uint256),address[])",
    "ownerCall((bytes32,uint256,address,address,address,uint256),address,uint256,bytes,bytes)",
    // receive (CloakReceive, CloakGloamReceive): the owner-signed shield. Its sweep (any target, the owner's own key)
    // isn't relayed: the app never sends it, and a made-up key could point it anywhere (second pass F-21)
    "shield(address,uint256,address,address,uint256,bytes32,bytes,bytes)",
    // proof of funds: joining a gate takes a proof (creating one doesn't, so it isn't here)
    "enter(uint256,address,address,uint256[2],uint256[2][2],uint256[2],uint256[8])",
    // governor: spends and owner-signed changes
    "propose((bytes,bytes32,bytes32,uint256),(bytes32,uint256,address,address,uint256,bytes32),bytes32,string)",
    "placeDecisionDeposit((bytes,bytes32,bytes32,uint256),(bytes32,uint256,address,address,uint256,bytes32),uint256)",
    "vote((bytes,bytes32,bytes32,uint256),(bytes32,uint256,address,address,uint256,bytes32),uint256,uint8,uint8)",
    "revote((bytes32,uint256,address,address,uint256,bytes32),uint8,uint8,bytes)",
    "removeVote((bytes32,uint256,address,address,uint256,bytes32),bytes)",
    "release((bytes32,uint256,address,address,uint256,bytes32),(bytes,bytes32,uint256)[],(bytes,bytes32,uint256)[],bytes)",
    "exit((bytes32,uint256,address,address,uint256,bytes32),address,bytes)",
    "exitAfterTimeout((bytes32,uint256,address,address,uint256,bytes32))",
    // the testnet governor from before D-17, whose release takes the $CLOAK notes only (owner-signed, like the above)
    "release((bytes32,uint256,address,address,uint256,bytes32),(bytes,bytes32,uint256)[],bytes)",
    // moves out of an old vault (Gloam's GloamVaultMigrate, and Cloak's CloakVaultMove built from it)
    "migrate((bytes,bytes32,bytes32,address,uint256),(bytes,bytes32,uint256))",
  ].map((sig) => toFunctionSelector(`function ${sig}`)),
);
const CANCEL_ROUND = toFunctionSelector("function cancel(address,uint64)");
const BATCH_ABI = parseAbi([
  "function batches(address,uint64) view returns (uint128 buyHype, uint128 sellTokens, uint128 tokensForBuyers, uint128 hypeForSellers, uint256 spotStart, uint64 settledAt, bool settled, bool cancelled, uint256 cumStart, uint64 tStart, uint256 refStart)",
]);
// Calls that need a real position behind them (second pass F-21): with a made-up key they succeed on chain and move
// nothing, or run a target the caller chose. Each is checked against the escrow's own records before it's relayed.
const BID_KEY = "(bytes32 nullifier, uint256 amount, address auction, address ownerKey, address fallbackTo, uint256 exitAfter)";
const GOV_KEY = "(bytes32 nullifier, uint256 amount, address ownerKey, address fallbackTo, uint256 exitAfter, bytes32 action)";
const SPEND = "(bytes proof, bytes32 root, bytes32 nullifier, address asset, uint256 amount)";
const GUARDED_ABI = parseAbi([
  `function place(${SPEND} s, ${BID_KEY} k, bytes bidCall, bytes signature)`,
  `function exit(${BID_KEY} k, address to, address[] tokens, bytes signature)`,
  `function exitAfterTimeout(${BID_KEY} k, address[] tokens)`,
  `function ownerCall(${BID_KEY} k, address target, uint256 value, bytes data, bytes signature)`,
  `function exitAfterTimeout(${GOV_KEY} k)`,
]);
const BIDS_READ = parseAbi([
  "function hypeVault() view returns (address)",
  "function isSpent(bytes32) view returns (bool)",
  `function accountFor(${BID_KEY} k) view returns (address)`,
  "function bidIdPlus1(address) view returns (uint256)",
  "function closed(address) view returns (bool)",
]);
const GOV_READ = parseAbi([
  `function accountFor(${GOV_KEY} k) view returns (address)`,
  "function positions(address) view returns (uint8 kind, uint8 choice, uint8 conviction, bool removed, uint256 proposalId, uint256 amount)",
]);
const COLLECTION_ABI = parseAbi(["function collection() view returns (address)"]);
const sel = (sig) => toFunctionSelector(`function ${sig}`);
const BID_EXIT = sel("exitAfterTimeout((bytes32,uint256,address,address,address,uint256),address[])");
const BID_OWNER_CALL = sel("ownerCall((bytes32,uint256,address,address,address,uint256),address,uint256,bytes,bytes)");
const GOV_EXIT = sel("exitAfterTimeout((bytes32,uint256,address,address,uint256,bytes32))");
const BID_PLACE = sel("place((bytes,bytes32,bytes32,address,uint256),(bytes32,uint256,address,address,address,uint256),bytes,bytes)");
const BID_SIGNED_EXIT = sel("exit((bytes32,uint256,address,address,address,uint256),address,address[],bytes)");
/** How often one bid account's no-spend calls are relayed in a day: a real bid needs one timeout exit, and a claim
 *  plus one call per NFT it won (third pass: a made-up bid must not loop) */
const PER_ACCOUNT_DAY = new Map([
  [BID_EXIT, 3],
  [BID_OWNER_CALL, 40],
  [BID_SIGNED_EXIT, 4],
]);
// The calls above that carry no proof (owner calls and exits) are relayed only up to NO_PROOF_GAS_CAP. The biggest real
// one, a drop win claiming 20 NFTs, uses about 1.3M gas, so 3M leaves more than twice that; a call above it is one a
// sale's own contracts made costly on purpose, and its sender is told to send it themselves. place and finish carry the
// proofs, which cost what they cost, so they have no cap.
const NO_PROOF_GAS_CAP = BigInt(process.env.GLOAM_RELAY_NO_PROOF_GAS_CAP ?? 3_000_000);
const NO_PROOF = new Set([BID_EXIT, BID_OWNER_CALL, BID_SIGNED_EXIT, GOV_EXIT]);

/**
 * @param vault Gloam's vault (base budget only), or omit it
 * @param launchVault Cloak's launch vault (CloakLaunchVault), or omit it
 * @param escrows Cloak's escrow contracts (fee-backed budget). Each checks its own authorization, and the simulation
 *        keeps a failing call free, so any function on them is relayed
 * @param gloamEscrows Gloam's own routers (base budget only)
 * @param feeCollectWei collect the launch vault's HYPE fees once this much is owed (default 0.05 HYPE)
 * @param feeSpendPerHourWei the most fee income spent in one hour (default 1 HYPE), so a flood can't burn a week's income
 * @param shares percent of the hour's budget: new sends may reach (newSends, 80), one sender's sends (sender, 60), one
 *        sender's refunds and exits (back, 60), all memos (memo, 8, a budget of its own), one sender's failed sends
 *        (reverts, 10)
 * @param lockTtlMs how long a spend's lock outlives a send whose end is unknown (a day; tests shorten it)
 */
export function createGloamRelay({
  publicClient,
  walletClient,
  vault,
  launchVault,
  /** Cloak's ecosystem vault (CloakEcosystemVault): outside tokens, Cloak's like the launch vault */
  ecosystemVault,
  /** More of Cloak's vaults on the same terms (router V5's CloakLaunchVault2 and CloakEcosystemVault2) */
  extraVaults = [],
  memoBoard,
  escrows = [],
  gloamEscrows = [],
  hourlySpendWei = parseEther(process.env.GLOAM_RELAY_HOURLY_SPEND ?? "1"),
  feeCollectWei = parseEther(process.env.GLOAM_RELAY_FEE_COLLECT ?? "0.05"),
  feeSpendPerHourWei = parseEther(process.env.GLOAM_RELAY_FEE_SPEND_PER_HOUR ?? "1"),
  shares = SHARES,
  lockTtlMs = DAY_MS,
  /** Gloam's partner relay (gloamPartner.mjs): plain cash outs on the vault it serves go through it first */
  partner = null,
  /** which escrow calls are relayed (ESCROW_SELECTORS); tests of the sending path pass their own */
  allowEscrowCall = (selector) => ESCROW_SELECTORS.has(selector),
  /** whether an address is a sale made by one of Cloak's factories (a launch, a drop, an OTC sale); bids that point
   *  anywhere else aren't relayed (third pass). Omitted (tests of other paths): not checked */
  isCloakSale = null,
  /** HYPE the relay never spends below, kept for the keeper's own reveals and settles (review S-1) */
  reserveWei = parseEther(process.env.GLOAM_RELAY_RESERVE ?? "0.05"),
  log = () => {},
}) {
  const { newSends: NEW_SEND_PCT, sender: SENDER_PCT, back: BACK_PCT, memo: MEMO_PCT, reverts: REVERT_PCT } = { ...SHARES, ...shares };
  const lc = (a) => a.toLowerCase();
  const targets = new Map();
  if (vault) targets.set(lc(vault), { role: "vault", cloak: false, address: vault });
  if (launchVault) targets.set(lc(launchVault), { role: "vault", cloak: true, address: launchVault });
  if (ecosystemVault) targets.set(lc(ecosystemVault), { role: "vault", cloak: true, address: ecosystemVault });
  for (const v of extraVaults) targets.set(lc(v), { role: "vault", cloak: true, address: v });
  if (memoBoard) targets.set(lc(memoBoard), { role: "memo", cloak: false, address: memoBoard });
  for (const e of escrows) targets.set(lc(e), { role: "escrow", cloak: true, address: e });
  for (const e of gloamEscrows) targets.set(lc(e), { role: "escrow", cloak: false, address: e });
  const vaults = [...targets.values()].filter((t) => t.role === "vault");

  const inflight = new Map(); // spend -> when it was locked
  const perAccount = new Map(); // `${selector}:${account}` -> { day, n }: no-spend bid calls relayed today
  let committedWei = 0n; // cost of sends checked against the reserve and not finished yet (third pass)
  const sends = new Map(); // spend -> { hash, nonce, at }: the last send for it, kept a day
  // one send at a time from the keeper's wallet (sendQueue.mjs): two relay sends started together would pick the same
  // nonce and one would fail (the mainnet-fork stress run, Dec 4). The keeper also queues its whole wallet, so its
  // other jobs take turns with the relay too.
  const sendInTurn = makeQueue();
  let memoSpentWei = 0n; // the memo budget spent this hour
  const memoed = new Set(); // commitment:hash of each memo relayed, so the same memo never goes twice
  const memosPer = new Map(); // commitment:caller -> memos relayed for it
  let windowStart = Date.now();
  let spentWei = 0n; // from the base budget this hour
  // calls checked but not yet paid for: held against the budgets at once, so calls arriving together can't all pass
  // the same check (review O-05); settled to the real cost from the receipt
  let reservedWei = 0n;
  let reservedMemoWei = 0n;
  const lastCost = new Map(); // class -> the last real cost seen, the next reservation's guess
  let feeSpentWei = 0n; // from fee income this hour
  let feeCreditWei = 0n; // fee income not spent yet
  let feeIncomeWei = 0n; // all fee income so far
  const bySender = new Map(); // sender -> { base, fee } spent this hour
  const fail = (status, message) => Object.assign(new Error(message), { status });

  const read = (address, functionName, args = []) => publicClient.readContract({ address, abi: VAULT_ABI, functionName, args });

  function roll() {
    if (Date.now() - windowStart > 3_600_000) {
      windowStart = Date.now();
      spentWei = 0n;
      feeSpentWei = 0n;
      bySender.clear();
      memoSpentWei = 0n;
    }
  }

  const feeRoom = () => {
    const capLeft = feeSpendPerHourWei > feeSpentWei ? feeSpendPerHourWei - feeSpentWei : 0n;
    return feeCreditWei < capLeft ? feeCreditWei : capLeft;
  };

  /** Collect the launch vault's HYPE fees into the relay's wallet, when the relay is the recipient. Returns what came in. */
  async function collectLaunchFees() {
    if (!launchVault) return 0n;
    const me = walletClient.account.address;
    if (lc(await read(launchVault, "feeRecipient")) !== lc(me)) return 0n;
    const owed = await read(launchVault, "feesOwed", [zeroAddress]);
    if (owed < feeCollectWei) return 0n;
    const hash = await walletClient.writeContract({ account: walletClient.account, chain: walletClient.chain, address: launchVault, abi: VAULT_ABI, functionName: "collectFees", args: [zeroAddress] });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") return 0n;
    const gas = r.gasUsed * r.effectiveGasPrice;
    const net = owed > gas ? owed - gas : 0n;
    feeCreditWei += net;
    feeIncomeWei += net;
    log(`[gloam relay] collected ${owed} wei of launch vault fees (${net} after gas)`);
    return net;
  }

  /** new: a new send or entry; exit: money out or back; other: memos and the rest. */
  function classOf(t, decoded, data) {
    if (t.role === "vault") return decoded.functionName === "unshield" ? "exit" : "new";
    if (t.role === "memo") return "other";
    return EXIT_SELECTORS.has(data.slice(0, 10).toLowerCase()) ? "exit" : "new";
  }

  /**
   * @param body {to, data}
   * @param ctx.sender who asks (the keeper passes the caller's IP); unnamed callers share one allowance
   * @param ctx.dryRun run every check and the simulation, send nothing and spend no budget (scheduled pieces are checked
   *        this way when they're handed over, and sent for real when due)
   */
  async function relay(body, ctx = {}) {
    if (!body || typeof body !== "object" || typeof body.to !== "string" || typeof body.data !== "string" || !/^0x[0-9a-fA-F]*$/.test(body.data)) throw fail(400, "malformed request");
    const t = targets.get(lc(body.to));
    if (!t) throw fail(400, "not a contract this relay serves");
    // a post-quantum spend carries a proof of about 152 KB, and a two-note action two of them
    if (body.data.length > 2 + 2 * (t.role === "memo" ? 20_000 : MAX_CALL_BYTES)) throw fail(413, "request too large");

    let spendKey = null;
    let memoKey = null;
    let memoCommit = null;
    let cloakCall = t.cloak;
    let decoded;
    let countKey = null; // a bid account's daily allowance, taken once the call is sent
    if (t.role === "vault") {
      try {
        decoded = decodeFunctionData({ abi: VAULT_ABI, data: body.data });
      } catch {
        throw fail(400, "not a call this relay serves");
      }
      if (decoded.functionName !== "transfer" && decoded.functionName !== "unshield") throw fail(400, "not a call this relay serves");
      const [, root, nullifier] = decoded.args;
      spendKey = `${lc(t.address)}:${nullifier}`;
      // spent and root first: a spent note or an unknown root never reaches the gas estimate
      if (await read(t.address, "isSpent", [nullifier])) throw fail(409, "already spent");
      if (!(await read(t.address, "isKnownRoot", [root]))) throw fail(400, "the proof's tree isn't one this vault knows");
      if (decoded.functionName === "unshield") {
        const [, , , asset, to] = decoded.args;
        // nowhere the money would stop or be lost: the zero address, a vault, the memo board, the token itself, an escrow
        if (lc(to) === lc(zeroAddress) || lc(to) === lc(asset) || targets.has(lc(to))) throw fail(400, "a cash out can't go to that address");
      }
    } else if (t.role === "memo") {
      try {
        decoded = decodeFunctionData({ abi: MEMO_ABI, data: body.data });
      } catch {
        throw fail(400, "not a memo this relay serves");
      }
      const [commitment, memo] = decoded.args;
      if (decoded.functionName !== "postMemo" || (memo.length - 2) / 2 > 8192) throw fail(400, "not a memo this relay serves");
      memoCommit = lc(commitment);
      memoKey = `${memoCommit}:${keccak256(memo)}`;
      if (memoed.has(memoKey)) throw fail(409, "a memo for this payment was already relayed");
      // counted per payment and per caller: a stranger filling a payment's slots with junk can't lock out its payer
      // (final sweep FS-O-2); the memo budget below still bounds what anyone's posts cost
      memoCommit = `${memoCommit}:${String(ctx.sender ?? "anonymous")}`;
      if ((memosPer.get(memoCommit) ?? 0) >= MAX_MEMOS_PER_PAYMENT) throw fail(409, "you've posted all the memos this relay posts for one payment");
      let seenIn = null;
      for (const v of vaults) if (!seenIn && (await read(v.address, "commitmentSeen", [commitment]))) seenIn = v;
      if (!seenIn) throw fail(400, "no payment with this commitment in the vaults this relay serves");
      // a memo for a payment in Cloak's launch vault is Cloak's call
      cloakCall = seenIn.cloak;
    }
    // an escrow call (a swap, an order, a bid, a claim) locks on the call itself: copies of it sent together would all
    // pass the simulation, then all but one revert on chain and burn the relay's gas (review R-03)
    if (t.role === "escrow") {
      const selector = body.data.slice(0, 10).toLowerCase();
      if (!allowEscrowCall(selector)) throw fail(400, "not a call this relay serves");
      // a round with no orders "cancels" successfully and refunds nobody: refused, so it can't be used to spend gas
      if (selector === CANCEL_ROUND) {
        let b;
        try {
          const { args } = decodeFunctionData({ abi: parseAbi(["function cancel(address,uint64)"]), data: body.data });
          b = await publicClient.readContract({ address: t.address, abi: BATCH_ABI, functionName: "batches", args });
        } catch {
          throw fail(400, "not a call this relay serves");
        }
        if (b[0] === 0n && b[1] === 0n) throw fail(400, "this round has no orders to refund");
      }
      if (selector === BID_EXIT || selector === BID_OWNER_CALL || selector === BID_PLACE || selector === BID_SIGNED_EXIT) {
        let args;
        try {
          ({ args } = decodeFunctionData({ abi: GUARDED_ABI, data: body.data }));
        } catch {
          throw fail(400, "not a call this relay serves");
        }
        const k = selector === BID_PLACE ? args[1] : args[0];
        // a bid on anything but a sale Cloak's factories made isn't relayed: a made-up "auction" is how a fake bid ran
        // code of its own on the relay's gas (third pass)
        if (isCloakSale && !(await isCloakSale(k.auction).catch(() => false))) throw fail(400, "not a sale this relay serves");
        if (selector === BID_PLACE) {
          // placing must spend the note in this same call; the contract also accepts a note spent earlier, which let
          // anyone reuse a stranger's spent nullifier for free (third pass). The app always spends and bids together
          const hv = await publicClient.readContract({ address: t.address, abi: BIDS_READ, functionName: "hypeVault" }).catch(() => null);
          const spent = hv ? await publicClient.readContract({ address: hv, abi: BIDS_READ, functionName: "isSpent", args: [k.nullifier] }).catch(() => true) : true;
          if (spent) throw fail(400, "a bid is relayed only when it spends its note in the same call");
        } else {
          const account = await publicClient.readContract({ address: t.address, abi: BIDS_READ, functionName: "accountFor", args: [k] }).catch(() => null);
          const placed = account ? await publicClient.readContract({ address: t.address, abi: BIDS_READ, functionName: "bidIdPlus1", args: [account] }).catch(() => 0n) : 0n;
          const done = account ? await publicClient.readContract({ address: t.address, abi: BIDS_READ, functionName: "closed", args: [account] }).catch(() => true) : true;
          if (!placed || done) throw fail(400, "no open bid with this key");
          if (selector === BID_OWNER_CALL) {
            // only the bid's own sale: its claim, or its NFTs out of the sale's collection
            const target = lc(args[1]);
            const collection = await publicClient.readContract({ address: k.auction, abi: COLLECTION_ABI, functionName: "collection" }).catch(() => k.auction);
            if (target !== lc(k.auction) && target !== lc(collection)) throw fail(400, "a bid account's call goes only to its own sale");
          }
          const max = PER_ACCOUNT_DAY.get(selector);
          if (max !== undefined) {
            const key = `${selector}:${lc(account)}`;
            const day = Math.floor(Date.now() / DAY_MS);
            const c = perAccount.get(key);
            const n = c && c.day === day ? c.n : 0;
            if (n >= max) throw fail(429, "this bid account has had all the relayed calls it needs today, send it yourself");
            // counted when it's sent (below), so a refusal or a failed send never uses up a real bidder's allowance
            countKey = key;
          }
        }
      }
      if (selector === GOV_EXIT) {
        let args;
        try {
          ({ args } = decodeFunctionData({ abi: GUARDED_ABI, data: body.data }));
        } catch {
          throw fail(400, "not a call this relay serves");
        }
        const account = await publicClient.readContract({ address: t.address, abi: GOV_READ, functionName: "accountFor", args: [args[0]] }).catch(() => null);
        const pos = account ? await publicClient.readContract({ address: t.address, abi: GOV_READ, functionName: "positions", args: [account] }).catch(() => null) : null;
        if (!pos || pos[5] === 0n) throw fail(400, "nothing held for this key");
      }
      spendKey = `${lc(t.address)}:call:${keccak256(body.data)}`;
    }
    if (spendKey) {
      expireLocks();
      if (inflight.has(spendKey)) throw fail(409, "this spend is already being relayed");
      // taken at once, before anything awaits, so the same spend arriving twice together goes out once (review O-04)
      inflight.set(spendKey, Date.now());
    }
    let reserved = null; // { amount, memo, mine } once this call holds budget
    let cls, sender, mine, fromFees;
    try {
      if (spendKey) await assertEarlierSendSettled(spendKey);
      if (ctx.dryRun) {
        try {
          await publicClient.estimateGas({ account: walletClient.account, to: body.to, data: body.data });
        } catch (e) {
          throw fail(400, `this call would fail: ${e.shortMessage ?? e.message}`);
        }
        if (spendKey) inflight.delete(spendKey);
        return null;
      }

      // a plain cash out on the vault Gloam's partner relay serves goes through it first: counted to Cloak, gas paid
      // by Gloam. A refusal falls through to the keeper's own send below. The lock stays held while it's out.
      if (partner && t.role === "vault" && partner.takes(t.address, decoded.functionName)) {
        let viaGloam = null;
        try {
          viaGloam = await partner.unshield(decoded.args);
        } catch (e) {
          throw fail(503, e.message);
        }
        if (viaGloam) {
          sends.set(spendKey, { hash: viaGloam, nonce: undefined, at: Date.now() });
          const r = await publicClient.waitForTransactionReceipt({ hash: viaGloam }).catch(() => null);
          if (r && r.status !== "success") {
            inflight.delete(spendKey);
            throw fail(400, `reverted on chain (${viaGloam})`);
          }
          return viaGloam;
        }
      }

      // the keeper's own reveals and settles come from this wallet too: below the reserve, the relay stops, so a drained
      // relay can't leave sealed bids unopened (review S-1)
      let balance = null;
      try {
        balance = await publicClient.getBalance({ address: walletClient.account.address });
      } catch {}
      // fail closed: a balance that can't be read is treated as too low (second pass)
      if (balance === null || balance - committedWei < reserveWei) throw fail(503, "the relay is low on gas right now, try again later or send it yourself");

      roll();
    cls = classOf(t, decoded, body.data);
    sender = String(ctx.sender ?? "anonymous");
    mine = bySender.get(sender) ?? { base: 0n, back: 0n, fee: 0n, reverted: 0n, memo: 0n, held: 0n, heldMemo: 0n };
    mine.held ??= 0n;
    mine.heldMemo ??= 0n;
    bySender.set(sender, mine);
    const limit = (pct) => (hourlySpendWei * pct) / 100n;
    if (mine.reverted > 0n && mine.reverted >= limit(REVERT_PCT)) throw fail(429, "too many of your calls failed on chain this hour, try again later");
    // a call about Cloak's own contracts (a memo for a payment in the launch vault included) may use fee income first;
    // anything else only the base budget, or for memos the memo budget
    fromFees = false;
    if (cloakCall && feeRoom() === 0n) await collectLaunchFees().catch((e) => log(`[gloam relay] fee collect failed: ${e.shortMessage ?? e.message}`));
    if (cloakCall && feeRoom() > 0n && mine.fee < (feeSpendPerHourWei * SENDER_PCT) / 100n) fromFees = true;
    else if (cls === "other") {
      // memos have their own small budget, so free memo posts can never use up what sends need
      if (memoSpentWei + reservedMemoWei >= limit(MEMO_PCT)) throw fail(429, "the relay's memo budget is used up this hour, try again later or post it yourself");
      if (mine.memo + mine.heldMemo >= (limit(MEMO_PCT) * SENDER_PCT) / 100n) throw fail(429, "you've used your share of the relay's memo budget this hour");
    } else {
      if (spentWei + reservedWei >= limit(cls === "new" ? NEW_SEND_PCT : 100n)) {
        throw fail(429, cls === "exit" ? "the relay's hourly gas budget is used up, try again later or send it yourself" : "the relay is keeping its last gas for refunds and cash outs this hour, try again later or send it yourself");
      }
      // refunds and exits have their own share per sender, so a sender's own sends can never block their refund
      if ((cls === "exit" ? mine.back : mine.base) + mine.held >= limit(cls === "exit" ? BACK_PCT : SENDER_PCT)) throw fail(429, "you've used your share of the relay's gas this hour, try again later or send it yourself");
    }
    // hold a guess of this call's cost against its budget now, with no await since the checks above
    if (!fromFees) {
      const amount = lastCost.get(cls) ?? hourlySpendWei / 50n;
      if (cls === "other") {
        reservedMemoWei += amount;
        mine.heldMemo += amount;
      } else {
        reservedWei += amount;
        mine.held += amount;
      }
      reserved = { amount, memo: cls === "other", mine };
    }
    } catch (e) {
      if (spendKey) inflight.delete(spendKey);
      throw e;
    }
    const release = () => {
      if (!reserved) return;
      if (reserved.memo) {
        reservedMemoWei -= reserved.amount;
        reserved.mine.heldMemo -= reserved.amount;
      } else {
        reservedWei -= reserved.amount;
        reserved.mine.held -= reserved.amount;
      }
      reserved = null;
    };
    if (memoKey) {
      memoed.add(memoKey);
      memosPer.set(memoCommit, (memosPer.get(memoCommit) ?? 0) + 1);
    }
    let sent = false;
    let reverted = false;
    let committed = 0n; // this call's cost, counted against the reserve until it ends
    const staged = { wei: 0n, parts: 0 }; // a staged send's part writes that landed, and their cost
    try {
      // simulate: a call that would revert is refused before it costs anything
      let gas;
      try {
        gas = await publicClient.estimateGas({ account: walletClient.account, to: body.to, data: body.data });
      } catch (e) {
        throw fail(400, `this call would fail: ${e.shortMessage ?? e.message}`);
      }
      if (t.role === "escrow" && NO_PROOF.has(body.data.slice(0, 10).toLowerCase()) && gas > NO_PROOF_GAS_CAP) {
        throw fail(413, "this call needs more gas than the relay pays for this kind of call, send it yourself");
      }
      // too large for one transaction: the parts not written yet go first, then forward() (staged sends, above)
      let plan = null;
      let writes = [];
      try {
        plan = cloakStagePlan(walletClient.chain?.id ?? (await publicClient.getChainId()), body.to, body.data);
      } catch {
        throw fail(413, "this call is too large to send even in parts");
      }
      if (plan) {
        if (!(await proofStageReady(publicClient, plan.stage))) throw fail(503, PROOF_STAGE_NOT_READY_MESSAGE);
        const left = remainingWrites(plan, await writtenParts(publicClient, plan));
        writes = await Promise.all(left.map(async (w) => ({ data: w.data, gas: await publicClient.estimateGas({ account: walletClient.account, to: plan.stage, data: w.data }) })));
      }
      const writeGas = writes.reduce((a, w) => a + (w.gas * 12n) / 10n, 0n);
      // the reserve counts this call's own cost: one call can't take the wallet under it (second pass)
      {
        const price = await publicClient.getGasPrice().catch(() => null);
        const bal = await publicClient.getBalance({ address: walletClient.account.address }).catch(() => null);
        const cost = price === null ? 0n : ((gas * 12n) / 10n + writeGas) * price;
        // sends already checked and still going out count too, so calls arriving together can't all pass (third pass)
        if (price === null || bal === null || bal - committedWei - cost < reserveWei) throw fail(503, "the relay is low on gas right now, try again later or send it yourself");
        committedWei += cost;
        committed = cost;
      }
      // now that the cost is known, hold it all and check again (no await between the two): calls arriving together
      // can't all pass on a guess
      if (reserved) {
        const price = await publicClient.getGasPrice().catch(() => 0n);
        const est = ((gas * 12n) / 10n + writeGas) * price;
        if (est > reserved.amount) {
          const extra = est - reserved.amount;
          const limitPct = (pct) => (hourlySpendWei * pct) / 100n;
          if (reserved.memo) {
            reservedMemoWei += extra;
            reserved.mine.heldMemo += extra;
            reserved.amount = est;
            if (memoSpentWei + reservedMemoWei - reserved.amount >= limitPct(MEMO_PCT)) throw fail(429, "the relay's memo budget is used up this hour, try again later or post it yourself");
          } else {
            reservedWei += extra;
            reserved.mine.held += extra;
            reserved.amount = est;
            if (spentWei + reservedWei - reserved.amount >= limitPct(cls === "new" ? NEW_SEND_PCT : 100n)) throw fail(429, "the relay's hourly gas budget is used up, try again later or send it yourself");
            if ((cls === "exit" ? mine.back : mine.base) + mine.held - reserved.amount >= limitPct(cls === "exit" ? BACK_PCT : SENDER_PCT)) throw fail(429, "you've used your share of the relay's gas this hour, try again later or send it yourself");
          }
        }
      }
      // no nonce of our own: the keeper's wallet sends one transaction at a time, in turn, and picks it (review O-06)
      // checked again once it's this call's turn: calls queued ahead of it (other people's trades in the same pool) can
      // move a price past what it allows, and a call that would now revert is refused here instead of paid for on chain
      const hash = await sendInTurn(async () => {
        try {
          await publicClient.estimateGas({ account: walletClient.account, to: body.to, data: body.data });
        } catch (e) {
          throw fail(409, `this call would fail now (a price may have moved while it waited): ${e.shortMessage ?? e.message}`);
        }
        if (!plan) return walletClient.sendTransaction({ account: walletClient.account, chain: walletClient.chain, to: body.to, data: body.data, gas: (gas * 12n) / 10n });
        // the parts first, each waited for (forward() reads them); what landed is paid for and kept for a retry
        for (const w of writes) {
          const h = await walletClient.sendTransaction({ account: walletClient.account, chain: walletClient.chain, to: plan.stage, data: w.data, gas: (w.gas * 12n) / 10n });
          const wr = await publicClient.waitForTransactionReceipt({ hash: h, timeout: STAGE_RECEIPT_MS }).catch(() => null);
          if (wr) staged.wei += wr.gasUsed * wr.effectiveGasPrice;
          if (!wr) throw fail(504, "writing this call's parts is taking longer than usual, try again in a minute");
          if (wr.status !== "success") throw fail(502, `writing this call's parts failed (${h}), try again`);
          staged.parts++;
        }
        let fgas;
        try {
          fgas = await publicClient.estimateGas({ account: walletClient.account, to: plan.stage, data: plan.forward });
        } catch (e) {
          throw fail(409, `this call would fail now: ${e.shortMessage ?? e.message}`);
        }
        return walletClient.sendTransaction({ account: walletClient.account, chain: walletClient.chain, to: plan.stage, data: plan.forward, gas: (fgas * 12n) / 10n });
      });
      sent = true;
      // what was sent for this spend, kept a day: a later request for it waits until this send can no longer land
      const nonce = (await publicClient.getTransaction({ hash }).catch(() => null))?.nonce;
      if (spendKey) sends.set(spendKey, { hash, nonce, at: Date.now() });
      const r = await publicClient.waitForTransactionReceipt({ hash });
      reverted = r.status !== "success";
      const cost = r.gasUsed * r.effectiveGasPrice + staged.wei;
      staged.wei = 0n; // counted here, not again below
      lastCost.set(cls, cost);
      release();
      if (fromFees) {
        const use = cost < feeCreditWei ? cost : feeCreditWei;
        feeCreditWei -= use;
        feeSpentWei += use;
        mine.fee += use;
        if (cls === "other") {
          memoSpentWei += cost - use;
          mine.memo += cost - use;
        } else {
          spentWei += cost - use;
          if (cls === "exit") mine.back += cost - use;
          else mine.base += cost - use;
        }
      } else if (cls === "other") {
        memoSpentWei += cost;
        mine.memo += cost;
      } else {
        spentWei += cost;
        if (cls === "exit") mine.back += cost;
        else mine.base += cost;
      }
      if (reverted) mine.reverted += cost;
      bySender.set(sender, mine);
      log(`[gloam relay] ${t.role}${cloakCall ? " (cloak)" : ""} ${hash} gas ${r.gasUsed}${staged.parts ? ` after ${staged.parts} staged part writes` : ""}${fromFees ? " paid from fees" : ""}`);
      if (countKey) {
        const day = Math.floor(Date.now() / DAY_MS);
        const c = perAccount.get(countKey);
        perAccount.set(countKey, { day, n: (c && c.day === day ? c.n : 0) + 1 });
        if (perAccount.size > 100_000) perAccount.clear();
      }
      if (reverted) throw fail(400, `reverted on chain (${hash})`);
      return hash;
    } catch (e) {
      // parts written for a send that never went out were still paid for: they count, against the sender's failures too
      if (staged.wei > 0n) {
        roll();
        spentWei += staged.wei;
        if (mine) {
          mine.base += staged.wei;
          mine.reverted += staged.wei;
          bySender.set(sender, mine);
        }
      }
      // a memo that never went out may be tried again
      if (memoKey && !sent) {
        memoed.delete(memoKey);
        memosPer.set(memoCommit, memosPer.get(memoCommit) - 1);
      }
      throw e;
    } finally {
      release();
      committedWei -= committed;
      // the lock goes only when nothing was sent, or the send provably reverted: never on a timeout or an unknown end
      if (spendKey && (!sent || reverted)) inflight.delete(spendKey);
      if (memoed.size > MAX_MEMOS_REMEMBERED) {
        memoed.clear();
        memosPer.clear();
      }
    }
  }

  /** Locks for spends whose send landed or was lost long ago (a day by default); send records go after a day. */
  function expireLocks() {
    for (const [k, at] of inflight) if (at < Date.now() - lockTtlMs) inflight.delete(k);
    for (const [k, x] of sends) if (x.at < Date.now() - DAY_MS) sends.delete(k);
  }

  /**
   * Refuses a spend while an earlier send for it could still land: no receipt yet and the relay account hasn't used that
   * nonce for anything else. A send that reverted, or whose nonce went to another transaction, is settled.
   */
  async function assertEarlierSendSettled(spendKey) {
    const prev = sends.get(spendKey);
    if (!prev) return;
    const rc = await publicClient.getTransactionReceipt({ hash: prev.hash }).catch(() => null);
    if (rc) {
      if (rc.status === "success") throw fail(409, "this spend already went through");
      return; // it reverted: free to try again
    }
    if (prev.nonce === undefined) throw fail(409, "an earlier send of this spend could still land, try again in a few minutes");
    const used = await publicClient.getTransactionCount({ address: walletClient.account.address, blockTag: "latest" });
    if (used <= prev.nonce) throw fail(409, "an earlier send of this spend could still land, try again in a few minutes");
  }

  relay.collectLaunchFees = collectLaunchFees;
  relay.stats = () => {
    roll();
    return { partner: partner?.stats() ?? null, baseSpentWei: spentWei, baseBudgetWei: hourlySpendWei, memoSpentWei, feeCreditWei, feeSpentWei, feeIncomeWei, feeRoomWei: feeRoom() };
  };
  return relay;
}
