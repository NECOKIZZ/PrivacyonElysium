/**
 * What trading reads from each launchpad, on its own: nothing here comes from our launch code (projects/montra), so
 * trading keeps working whatever changes there, and the other way round.
 *
 * Only pairs Gloam's vault holds can be traded: what a sale brings must go back into the private balance. Today that
 * is HYPE (Montra's native pools, Ascend's WHYPE pools, unwrapped on the way out) and USDC (Ascend's USDC pools).
 */
import { parseAbi, stringToHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";

/** Montra's registry on Elysium mainnet, the one address an integration hard-codes (Montra's docs). */
export const MONTRA_REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7" as Address;

const KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
export const PAD_ABI = {
  registry: parseAbi(["function get(bytes32) view returns (address)"]),
  montraToken: parseAbi(["function poolId() view returns (bytes32)", "function hook() view returns (address)", "function symbol() view returns (string)"]),
  montraHook: parseAbi([`function poolKey(bytes32) view returns (${KEY})`]),
  montraRouter: parseAbi([`function quoteExactIn(${KEY} key, bool zeroForOne, uint128 amountIn) returns (uint256)`]),
};

export interface MontraPool {
  token: Address;
  symbol: string;
  key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
  /** What it pairs with (HYPE is address zero). */
  quote: Address;
  buyZeroForOne: boolean;
}

const routerCache = new Map<PublicClient, Promise<Address>>();
/** Montra's router, read from its registry: used only to quote (quoteExactIn), never to trade. */
export function montraRouter(pub: PublicClient): Promise<Address> {
  let p = routerCache.get(pub);
  if (!p) {
    p = (pub.readContract({ address: MONTRA_REGISTRY, abi: PAD_ABI.registry, functionName: "get", args: [stringToHex("router", { size: 32 })] }) as Promise<Address>).then((a) => {
      if (!a || a === zeroAddress) throw new Error("Montra's registry didn't name its router.");
      return a;
    });
    p.catch(() => routerCache.delete(pub));
    routerCache.set(pub, p);
  }
  return p;
}

/** A Montra token's pool, read from the token and its hook. Throws for a token Montra didn't launch. */
export async function montraPool(pub: PublicClient, token: Address): Promise<MontraPool> {
  const [poolId, hook, symbol] = await Promise.all([
    pub.readContract({ address: token, abi: PAD_ABI.montraToken, functionName: "poolId" }) as Promise<Hex>,
    pub.readContract({ address: token, abi: PAD_ABI.montraToken, functionName: "hook" }) as Promise<Address>,
    pub.readContract({ address: token, abi: PAD_ABI.montraToken, functionName: "symbol" }) as Promise<string>,
  ]);
  const key = (await pub.readContract({ address: hook, abi: PAD_ABI.montraHook, functionName: "poolKey", args: [poolId] })) as MontraPool["key"];
  const quote = key.currency0.toLowerCase() === token.toLowerCase() ? key.currency1 : key.currency0;
  return { token, symbol, key, quote, buyZeroForOne: key.currency0.toLowerCase() === quote.toLowerCase() };
}

/**
 * The pools that buy a Montra token with HYPE: one for a HYPE pair, two for a token paired with a HYPE-paired Montra
 * token. Any other pairing can't be paid for from the private balance, so it isn't tradable here.
 */
export async function montraHypePath(pub: PublicClient, token: Address): Promise<MontraPool[]> {
  const pool = await montraPool(pub, token);
  if (pool.quote === zeroAddress) return [pool];
  const via = await montraPool(pub, pool.quote).catch(() => null);
  if (via && via.quote === zeroAddress) return [via, pool];
  throw new Error(`${pool.symbol} isn't paired with HYPE, so it can't be traded from the private balance.`);
}

/** Can Gloam's vault take this asset back (a per-deposit limit above zero)? */
export async function vaultTakes(pub: PublicClient, vault: Address, asset: Address): Promise<boolean> {
  const LIMIT = parseAbi(["function depositLimit(address) view returns (uint128 perDeposit, uint128 total)"]);
  const [per] = await pub.readContract({ address: vault, abi: LIMIT, functionName: "depositLimit", args: [asset] }).catch(() => [0n, 0n] as const);
  return per > 0n;
}
