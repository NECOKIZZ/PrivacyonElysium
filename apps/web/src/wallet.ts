import { createPublicClient, createWalletClient, custom, http, type PublicClient, type WalletClient } from "viem";
import { elysium } from "@cloakely/sdk";

export const RPC_URL = (import.meta.env.VITE_RPC_URL as string | undefined) ?? "https://rpc.elysium.kinetiq.xyz";
export const RELAY_URL = (import.meta.env.VITE_RELAY_URL as string | undefined) ?? "https://cloak-mainnet-keeper.onrender.com";
/**
 * Our own keeper (services/keeper): it relays seat calls for this site's apps (Cloak's relay serves only Cloak's own
 * sales) and every other private call the same way Cloak's does. Private trading needs it; until it's set, it's off.
 */
export const KEEPER_URL = import.meta.env.VITE_KEEPER_URL as string | undefined;
/** The keeper's seat wallet and the tip each seat call pays it, when tips are on. */
export const KEEPER_TIP_TO = import.meta.env.VITE_KEEPER_TIP_TO as `0x${string}` | undefined;
export const KEEPER_TIP = (import.meta.env.VITE_KEEPER_TIP as string | undefined) ?? "0.0005";
export const CHAIN = { ...elysium, rpcUrls: { default: { http: [RPC_URL] } } };

/**
 * Gentle on the public RPC, which rate-limits (429): reads made together go out as one HTTP request (JSON-RPC batch)
 * and contract reads as one multicall; a 429 is retried with growing waits instead of straight away.
 */
export const publicClient = createPublicClient({
  chain: CHAIN,
  transport: http(RPC_URL, { batch: { batchSize: 40, wait: 25 }, retryCount: 6, retryDelay: 1500 }),
  batch: { multicall: { wait: 25 } },
  pollingInterval: 2000,
}) as PublicClient;

/** True while the page is on screen: background tabs don't poll. */
export const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<unknown> };
const injected = () => (globalThis as unknown as { ethereum?: Eip1193 }).ethereum;

export async function connectWallet(): Promise<WalletClient> {
  const eth = injected();
  if (!eth) throw new Error("No browser wallet found. Open this page in a wallet's browser, or install one.");
  const [address] = (await eth.request({ method: "eth_requestAccounts" })) as `0x${string}`[];
  const hex = `0x${CHAIN.id.toString(16)}`;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch {
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: hex, chainName: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: [RPC_URL], blockExplorerUrls: ["https://elysium.kinetiq.xyz/explorer"] }],
    });
  }
  return createWalletClient({ account: address, chain: CHAIN, transport: custom(eth) });
}
