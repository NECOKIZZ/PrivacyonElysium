/**
 * Pay for AI without your wallet or your name on it: HyperFlow HI credits (hi.hyperflow.fun), bought from the private
 * balance in Gloam's vault.
 *
 * HyperFlow sells one OpenAI-compatible API key for many labs. Credits are bought with Elysium's USDC through its
 * payment contract (`buyWithPermit`), and HyperFlow credits the account named in the call (`accountId`). Its sign-in
 * is Privy (email or wallet) on its own site.
 *
 * Phase 0, no new contracts:
 *  1. An **AI identity**: a normal address whose key is derived on the device from the private account, one per
 *     purpose (`aiIdentity(core, i)`). The same account and `i` rebuild it on any device. It's never the user's wallet.
 *  2. **Fund it privately**: USDC comes out of the private balance in standard pieces ($50, $25, $10, $5), each its own
 *     note, plus a little HYPE for gas. The chain sees "some private balance paid this address", not who.
 *  3. **Sign in on HyperFlow's own site with it** (import the identity's key into a separate wallet, or WalletConnect),
 *     make an API key there, and buy the first credits in HyperFlow's own page. This page never signs in to HyperFlow
 *     for the user: HyperFlow's sign-in belongs to its own site.
 *  4. **Later top-ups from here**: the identity's `accountId` is read from its first purchase on chain (`accountIdOf`),
 *     and `topUp` signs the USDC permit and calls `buyWithPermit` with the identity's key, on the device.
 *  5. **Leftovers go back**: unspent USDC and HYPE at the identity return to the private balance through a fresh receive
 *     address (`sweepBack`).
 *
 * What it hides: which wallet paid, and who owns the HyperFlow account. What it doesn't: HyperFlow and the AI model see
 * the prompts and answers, and the visitor's IP. Every top-up to one account is linked by its accountId.
 *
 * Validated on Elysium mainnet, Dec 12 2026: the payment proxy's implementation has `buy` and `buyWithPermit`; all 7
 * purchases ever used `buyWithPermit` from the paying wallet; the smallest was $1; USDC's permit domain is
 * ("USDC", "1", 99901). The proxy is upgradeable by one plain wallet with no timelock, and credits can't be withdrawn,
 * so the page caps a top-up at $50.
 */
import { createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseAbi, parseAbiItem, parseEther, toHex, hexToString, type Address, type Chain, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { GloamCore } from "@cloakely/sdk";
import { HYPE, PRIVACY, grossFor, type ReceiveRoute, type Status } from "@privacy-for-elysium/eloscape";

/** HyperFlow's public config: the live payment contract and tokens. Read it, don't hardcode (`hyperflowConfig`). */
export const HYPERFLOW_API = "https://api-hi.hyperflow.fun";
export const HYPERFLOW_SITE = "https://hi.hyperflow.fun";
/** Elysium's USDC (6 decimals), the only token HyperFlow takes, and the one Gloam's vault holds privately. */
export const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address;
/** As read from /public/config on Dec 12 2026: the fallback if the config can't be reached. */
export const PAYMENT_FALLBACK = "0x9398D5B93Bb6B87D7acED339343978e7bf5bAbff" as Address;

/** The most a single top-up may be: credits stay with HyperFlow and can't be withdrawn yet. */
export const MAX_TOP_UP = 50_000_000n;
/** USDC pieces, largest first: each arrives at the identity as its own round amount, so the amount isn't a fingerprint. */
export const USDC_PIECES = [50_000_000n, 25_000_000n, 10_000_000n, 5_000_000n];
/** HYPE an identity gets for gas: a permit purchase costs well under 0.0001 HYPE on Elysium; this covers many, and a sweep. */
export const GAS_HYPE = parseEther("0.002");

/** Shown next to the button, word for word. */
export const DISCLOSURE = "Cloak hides who paid. HyperFlow and the AI model still see your prompts.";
/** Shown before the user confirms a top-up. */
export const NO_WITHDRAW = "Credits stay with HyperFlow and can't be withdrawn yet.";

export const ABI = {
  payment: parseAbi([
    "function buy(address token, uint256 amount, bytes32 accountId)",
    "function buyWithPermit(address token, uint256 amount, bytes32 accountId, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
    "function paused() view returns (bool)",
    "event Bought(bytes32 indexed accountId, address indexed payer, address indexed token, uint256 amount, uint256 credit)",
  ]),
  erc20: parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function nonces(address) view returns (uint256)",
    "function transfer(address to, uint256 amount) returns (bool)",
  ]),
};
const BOUGHT = parseAbiItem("event Bought(bytes32 indexed accountId, address indexed payer, address indexed token, uint256 amount, uint256 credit)");
const VAULT_UNSHIELD = parseAbi(["function unshield(bytes proof, bytes32 root, bytes32 nullifier, address asset, address to, uint256 amount)"]);

export interface HyperflowConfig {
  payment: Address;
  usdc: Address;
  chainId: number;
}

/** The live payment contract from HyperFlow's public config (it allows any site), checked against what we expect. */
export async function hyperflowConfig(api: string = HYPERFLOW_API): Promise<HyperflowConfig> {
  try {
    const c = (await fetch(`${api}/public/config`).then((r) => r.json())) as { chainId: number; payment: Address; paymentTokens: { symbol: string; address: Address }[] };
    const usdc = c.paymentTokens.find((t) => t.symbol === "USDC")?.address;
    if (c.chainId !== 99901 || !usdc || usdc.toLowerCase() !== USDC.toLowerCase()) throw new Error("HyperFlow's config names a chain or token this page doesn't expect.");
    return { payment: c.payment, usdc: USDC, chainId: c.chainId };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("HyperFlow's config")) throw e;
    return { payment: PAYMENT_FALLBACK, usdc: USDC, chainId: 99901 };
  }
}

// ── the AI identity ──────────────────────────────────────────────────────────────────────────────────────────────

export interface AiIdentity {
  index: number;
  address: Address;
  /** The identity's private key. Stays on the device; shown only when the user asks to sign in on HyperFlow with it. */
  key: Hex;
}

const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * Identity `i` for HyperFlow: a key made from the private account's seed, domain-separated, as the SDK makes its
 * one-time escrow keys. It says nothing about the account, and no other identity or site can be derived from it.
 */
export function aiIdentity(core: GloamCore, index: number, purpose = "hyperflow"): AiIdentity {
  const k = BigInt(
    keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "string" }, { type: "uint256" }], ["cloak-ai-identity-v1", core.keys.noteSeed, purpose, BigInt(index)])),
  );
  const key = toHex((k % (SECP_N - 1n)) + 1n, { size: 32 });
  return { index, key, address: privateKeyToAccount(key).address };
}

/** The key the API key is kept under in this browser (AES-GCM), from the same seed: never sent anywhere. */
async function vaultKey(core: GloamCore, id: AiIdentity): Promise<CryptoKey> {
  const raw = keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }], ["cloak-ai-apikey-v1", core.keys.noteSeed, id.address]));
  return crypto.subtle.importKey("raw", hexBytes(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}
const hexBytes = (h: Hex) => Uint8Array.from(h.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Encrypt the HyperFlow API key for this identity, to keep in local storage. */
export async function sealApiKey(core: GloamCore, id: AiIdentity, apiKey: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await vaultKey(core, id), new TextEncoder().encode(apiKey)));
  return `${b64(iv)}.${b64(ct)}`;
}

export async function openApiKey(core: GloamCore, id: AiIdentity, sealed: string): Promise<string> {
  const [iv, ct] = sealed.split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv!) }, await vaultKey(core, id), unb64(ct!));
  return new TextDecoder().decode(pt);
}

// ── reading the chain ────────────────────────────────────────────────────────────────────────────────────────────

/** HyperFlow's payment contract was deployed after this block; purchases are looked for from here. */
export const PAYMENT_FROM_BLOCK = 10_800_000n;

export interface Purchase {
  accountId: Hex;
  /** accountId as HyperFlow shows it: the account's UUID without dashes. */
  account: string;
  amount: bigint;
  credit: bigint;
  block: bigint;
  tx: Hex;
}

/** Every purchase this identity has paid for, oldest first. */
export async function purchasesOf(pub: PublicClient, payment: Address, payer: Address, fromBlock = PAYMENT_FROM_BLOCK): Promise<Purchase[]> {
  const head = await pub.getBlockNumber();
  const out: Purchase[] = [];
  for (let from = fromBlock; from <= head; from += 500_000n) {
    const to = from + 499_999n > head ? head : from + 499_999n;
    const logs = await pub.getLogs({ address: payment, event: BOUGHT, args: { payer }, fromBlock: from, toBlock: to });
    for (const l of logs) {
      const id = l.args.accountId as Hex;
      out.push({ accountId: id, account: accountLabel(id), amount: l.args.amount!, credit: l.args.credit!, block: l.blockNumber, tx: l.transactionHash });
    }
  }
  return out;
}

/** HyperFlow's accountId as 32 ASCII bytes (its UUID without dashes) → the text. */
export function accountLabel(id: Hex): string {
  return hexToString(id, { size: 32 }).replace(/\0+$/, "");
}

/** The text form (a UUID, with or without dashes) → accountId. */
export function accountIdFrom(text: string): Hex {
  const t = text.trim().toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(t)) throw new Error("That isn't a HyperFlow account id (32 hex characters, a UUID without dashes).");
  return toHex(t, { size: 32 });
}

/** The account this identity buys for: the one its first purchase (made on HyperFlow's own page) named. */
export async function accountIdOf(pub: PublicClient, payment: Address, identity: Address): Promise<Hex | null> {
  const p = await purchasesOf(pub, payment, identity);
  return p.length ? p[0]!.accountId : null;
}

export interface IdentityView {
  usdc: bigint;
  hype: bigint;
  accountId: Hex | null;
  purchases: Purchase[];
  /** Credits bought by this identity, in USDC units (1 credit = $1). What's left is on HyperFlow's console. */
  credited: bigint;
}

export async function identityView(pub: PublicClient, payment: Address, identity: Address): Promise<IdentityView> {
  const [usdc, hype, purchases] = await Promise.all([
    pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [identity] }),
    pub.getBalance({ address: identity }),
    purchasesOf(pub, payment, identity),
  ]);
  return { usdc, hype, accountId: purchases[0]?.accountId ?? null, purchases, credited: purchases.reduce((a, p) => a + p.credit, 0n) };
}

// ── funding from the private balance ─────────────────────────────────────────────────────────────────────────────

/** A top-up amount as standard pieces. Whole multiples of $5, at most MAX_TOP_UP. */
export function piecesOf(amount: bigint): bigint[] {
  if (amount <= 0n || amount > MAX_TOP_UP) throw new Error(`A top-up is between $5 and $${Number(MAX_TOP_UP) / 1e6}.`);
  if (amount % 5_000_000n !== 0n) throw new Error("Top up in steps of $5, so every piece is a standard size.");
  const out: bigint[] = [];
  let left = amount;
  for (const p of USDC_PIECES) while (left >= p) (out.push(p), (left -= p));
  return out;
}

async function unshieldTo(core: GloamCore, asset: Address, net: bigint, to: Address, exclude: Set<bigint>, onStatus: Status): Promise<void> {
  const note = await core.exactNote(asset, grossFor(net), onStatus, exclude);
  exclude.add(note.commitment);
  const s = await core.spendProof(note, to, onStatus);
  await core.config.submit({
    kind: "unshield",
    to: PRIVACY.gloamVault,
    data: encodeFunctionData({ abi: VAULT_UNSHIELD, functionName: "unshield", args: [s.proof, s.root, s.nullifier, s.asset, to, s.amount] }),
  });
}

/**
 * Send `amount` USDC (in standard pieces, each its own note) and, when the identity is low, a little HYPE for gas from
 * the private balance to the identity. Cloak's relay sends every transaction; the user's wallet never appears.
 * Waiting `spacingMs` between pieces spreads them out in time.
 */
export async function fundIdentity(
  core: GloamCore,
  id: AiIdentity,
  amount: bigint,
  opts: { spacingMs?: number } = {},
  onStatus: Status = () => {},
): Promise<{ pieces: bigint[]; gas: bigint }> {
  const pub = core.config.publicClient as PublicClient;
  const pieces = piecesOf(amount);
  const exclude = new Set<bigint>();
  let gas = 0n;
  if ((await pub.getBalance({ address: id.address })) < GAS_HYPE / 2n) {
    onStatus("Sending a little HYPE for gas to your AI identity");
    await unshieldTo(core, HYPE, GAS_HYPE, id.address, exclude, onStatus);
    gas = GAS_HYPE;
  }
  for (const [i, p] of pieces.entries()) {
    if (i > 0 && opts.spacingMs) await new Promise((r) => setTimeout(r, opts.spacingMs));
    onStatus(`Sending $${Number(p) / 1e6} of USDC to your AI identity (${i + 1} of ${pieces.length})`);
    await unshieldTo(core, USDC, p, id.address, exclude, onStatus);
  }
  return { pieces, gas };
}

// ── buying credits as the identity ───────────────────────────────────────────────────────────────────────────────

/**
 * Buy `amount` of credits for `accountId`, paid by the identity: it signs USDC's permit for HyperFlow's payment
 * contract and sends `buyWithPermit` itself, as HyperFlow's own page does. The key never leaves the device.
 */
export async function topUp(
  pub: PublicClient,
  chain: Chain,
  rpcUrl: string,
  id: AiIdentity,
  cfg: HyperflowConfig,
  accountId: Hex,
  amount: bigint,
  onStatus: Status = () => {},
): Promise<{ tx: Hex; credit: bigint }> {
  if (amount <= 0n || amount > MAX_TOP_UP) throw new Error(`A top-up is at most $${Number(MAX_TOP_UP) / 1e6}.`);
  if (await pub.readContract({ address: cfg.payment, abi: ABI.payment, functionName: "paused" })) throw new Error("HyperFlow's payments are paused right now.");
  const have = await pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [id.address] });
  if (have < amount) throw new Error(`Your AI identity holds $${Number(have) / 1e6} of USDC; fund it first.`);
  const account = privateKeyToAccount(id.key);
  const wallet = createWalletClient({ chain, account, transport: http(rpcUrl) });
  const nonce = await pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "nonces", args: [id.address] });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);
  onStatus("Signing the USDC permit with your AI identity");
  const sig = await account.signTypedData({
    domain: { name: "USDC", version: "1", chainId: cfg.chainId, verifyingContract: USDC },
    types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Permit",
    message: { owner: id.address, spender: cfg.payment, value: amount, nonce, deadline },
  });
  const r = `0x${sig.slice(2, 66)}` as Hex, s = `0x${sig.slice(66, 130)}` as Hex, v = parseInt(sig.slice(130, 132), 16);
  onStatus("Buying credits on HyperFlow");
  const tx = await wallet.writeContract({ address: cfg.payment, abi: ABI.payment, functionName: "buyWithPermit", args: [USDC, amount, accountId, deadline, v, r, s], chain });
  const rc = await pub.waitForTransactionReceipt({ hash: tx });
  if (rc.status !== "success") throw new Error(`The purchase reverted (${tx}).`);
  const bought = rc.logs.find((l) => l.address.toLowerCase() === cfg.payment.toLowerCase());
  const credit = bought ? BigInt(`0x${bought.data.slice(66, 130)}`) : 0n;
  return { tx, credit };
}

// ── leftovers back to the private balance ────────────────────────────────────────────────────────────────────────

/**
 * Return what the identity still holds to the private balance: its USDC, then its HYPE less the last transfer's gas,
 * both to a fresh receive address of the private account, which is then swept into Gloam's vault.
 */
export async function sweepBack(
  pub: PublicClient,
  chain: Chain,
  rpcUrl: string,
  id: AiIdentity,
  viaReceive: () => Promise<ReceiveRoute>,
  onStatus: Status = () => {},
): Promise<{ usdc: bigint; hype: bigint }> {
  const wallet = createWalletClient({ chain, account: privateKeyToAccount(id.key), transport: http(rpcUrl) });
  const route = await viaReceive();
  const usdc = await pub.readContract({ address: USDC, abi: ABI.erc20, functionName: "balanceOf", args: [id.address] });
  if (usdc > 0n) {
    onStatus("Moving the identity's USDC to a fresh receive address of your private account");
    const h = await wallet.writeContract({ address: USDC, abi: ABI.erc20, functionName: "transfer", args: [route.address, usdc], chain });
    await pub.waitForTransactionReceipt({ hash: h });
  }
  const bal = await pub.getBalance({ address: id.address });
  const gasPrice = await pub.getGasPrice();
  const fee = 21_000n * gasPrice * 2n;
  let hype = 0n;
  if (bal > fee) {
    hype = bal - fee;
    onStatus("Moving the identity's HYPE there too");
    const h = await wallet.sendTransaction({ to: route.address, value: hype, gas: 21_000n, maxFeePerGas: gasPrice * 2n, maxPriorityFeePerGas: 0n, chain });
    await pub.waitForTransactionReceipt({ hash: h });
  }
  if (usdc > 0n || hype > 0n) {
    onStatus("Sweeping it into your private balance");
    await route.collect();
  }
  return { usdc, hype };
}
