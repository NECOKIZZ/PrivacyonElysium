// Whether an address is a sale one of Cloak's factories made: a launch (each launch factory answers isAuction), or a
// drop, an auction of existing NFTs or an OTC sale (those factories list them in drops(i); the lists are cached and
// re-read on an address not seen yet, so a sale made a minute ago is found). The relay pays for bids on these only
// (outside review, third pass). Shared by the keeper and the end-to-end tests, so both check the same way.
const IS_AUCTION = [{ type: "function", name: "isAuction", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] }];
const LISTED = [
  { type: "function", name: "dropsCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "drops", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
];
const uniq = (xs) => [...new Set(xs.filter(Boolean).map((x) => x.toLowerCase()))];

/**
 * @param launchFactories factories with isAuction(address)
 * @param listFactories drop, escrow drop and OTC sale factories, with drops(i) and dropsCount()
 */
export function createSaleCheck({ publicClient, launchFactories = [], listFactories = [] }) {
  const launch = uniq(launchFactories);
  const listed = uniq(listFactories);
  const cache = new Map(); // factory -> { n, set }
  return async function isCloakSale(addr) {
    const a = String(addr).toLowerCase();
    for (const f of launch) {
      if (await publicClient.readContract({ address: f, abi: IS_AUCTION, functionName: "isAuction", args: [addr] }).catch(() => false)) return true;
    }
    for (const f of listed) {
      const c = cache.get(f) ?? { n: 0n, set: new Set() };
      if (c.set.has(a)) return true;
      const n = await publicClient.readContract({ address: f, abi: LISTED, functionName: "dropsCount" }).catch(() => c.n);
      for (let i = c.n; i < n; i++) {
        const d = await publicClient.readContract({ address: f, abi: LISTED, functionName: "drops", args: [i] }).catch(() => null);
        if (!d) break;
        c.set.add(d.toLowerCase());
        c.n = i + 1n;
      }
      cache.set(f, c);
      if (c.set.has(a)) return true;
    }
    return false;
  };
}

/** The factories a deployment record names (the SDK's), for the end-to-end tests. */
export function saleFactoriesOf(D) {
  const B = D?.gloam?.baseline ?? {};
  return {
    launchFactories: [D?.factory, B.premiumLaunchFactory, B.ramsesLaunchFactory, D?.gloam?.v5?.premiumLaunchFactory, D?.gloam?.v5?.ramsesLaunchFactory],
    listFactories: [D?.dropFactory, D?.escrowDropFactory, D?.premiumDropFactory, D?.premiumEscrowDropFactory, D?.otc?.saleFactory],
  };
}
