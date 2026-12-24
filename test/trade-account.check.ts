/**
 * The trading account's fixed rules, checked offline (no fork): its key derivation (pinned for good: once money sits
 * in an account, changing it would lose the account) and how an amount splits into standard funding pieces.
 *
 *   npm run test:trade:account
 */
import { parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { HYPE, KNTQ, USDC, TRADE_ACCOUNT_DOMAIN, TRADE_HOME_BASE, TRADE_HOME_DOMAIN, TRADES_BEFORE_NEW_ACCOUNT, fundingPieces, homeIndex, suggestNewAccount, tradingKey } from "../projects/trade/src/index.js";

let failures = 0, checks = 0;
const check = (ok: boolean, what: string) => (checks++, console.log(`  ${ok ? "PASS" : "FAIL"}  ${what}`), ok || failures++);
const core = (noteSeed: bigint) => ({ keys: { noteSeed } }) as never;

console.log("Key derivation (keccak256(abi.encode(domain, noteSeed, index)) into the curve's range)");
check(TRADE_ACCOUNT_DOMAIN === "cloak-trade-account-v1", "the domain is cloak-trade-account-v1");
const VECTORS: [bigint, number, string, string][] = [
  [0x1234n, 0, "0x54b870af9b7e5549c5b7ccf3393585dbeff31ec75d1b881427a74f554b83967e", "0x19dCb984A530a49Bc45EC261E887acBC3B515De8"],
  [0x1234n, 1, "0xa01a7005bd1bd3842d7211d9aae0e15dceab915aa679c14fdd88c601a54dc11f", "0x07D01102cCACB9dEDBecC34f9A39074d47547250"],
  [2n ** 250n + 7n, 0, "0x9fc7d4d775011178c53b946048cf8978ffe39cb821d041941852ee0d09899eb6", "0x2eF7A3bC674E8BE8b49B16ae9D3FD19978697a23"],
];
for (const [seed, i, key, address] of VECTORS) {
  const k = tradingKey(core(seed), i);
  check(k === key && privateKeyToAccount(k).address === address, `seed 0x${seed.toString(16).slice(0, 8)}…, account ${i} → ${address}`);
}
check(tradingKey(core(0x1234n), 0) === tradingKey(core(0x1234n), 0), "the same seed always gives the same account (any device)");
check(tradingKey(core(0x1234n), 0) !== tradingKey(core(0x1235n), 0), "another seed gives another account");
check((() => { try { tradingKey(core(1n), -1); return false; } catch { return true; } })(), "a negative account number is refused");
console.log("\nHome receive index (hashed, so it never shows which account of how many)");
check(TRADE_HOME_DOMAIN === "cloak-trade-home-v1" && TRADE_HOME_BASE === 2 ** 42, "the domain is cloak-trade-home-v1, the base 2^42");
const homes = [0, 1, 2].map((i) => homeIndex(core(0x1234n), i));
check(homes[0] === 5396941154776 && homes[1] === 5297515439049 && homes[2] === 5464984538599, `seed 0x1234, accounts 0, 1, 2 → ${homes.join(", ")}`);
check(homes.every((h) => h >= 2 ** 42 && h < 2 ** 42 + 2 ** 40 && Number.isSafeInteger(h)), "each in [2^42, 2^42 + 2^40), clear of launch routes (2^41 to 2^41 + 2^40)");
check(Math.abs(homes[1] - homes[0]) > 1 && Math.abs(homes[2] - homes[1]) > 1, "not consecutive: the number gives nothing away");

console.log("\nWhen to suggest a new account");
check(TRADES_BEFORE_NEW_ACCOUNT === 10, "after 10 trades");
check(!suggestNewAccount(9) && suggestNewAccount(10) && suggestNewAccount(14), "not at 9, yes at 10 and after");
check(!suggestNewAccount(15, 12) && suggestNewAccount(22, 12), "dismissed at 12: quiet until 22");

console.log("\nFunding pieces (standard sizes, at most four, rounded up)");
const h = (x: string) => parseEther(x);
const same = (a: bigint[], b: bigint[]) => a.length === b.length && a.every((x, i) => x === b[i]);
check(same(fundingPieces(HYPE, h("1.3")), [h("1"), h("0.2"), h("0.1")]), "1.3 HYPE → 1 + 0.2 + 0.1");
check(same(fundingPieces(HYPE, h("9.99")), [h("10")]), "9.99 HYPE → one piece of 10 (rounded up, not nine odd pieces)");
check(same(fundingPieces(HYPE, h("3")), [h("2"), h("1")]), "3 HYPE → 2 + 1");
check(fundingPieces(HYPE, h("0.0004")).length === 1 && fundingPieces(HYPE, h("0.0004"))[0] === h("0.001"), "0.0004 HYPE → the smallest piece, 0.001");
check(fundingPieces(HYPE, h("95")).length === 10 && fundingPieces(HYPE, h("95")).every((p) => p === h("10")), "95 HYPE → ten pieces of 10");
check(same(fundingPieces(USDC, 37_000_000n), [20_000_000n, 10_000_000n, 5_000_000n, 2_000_000n]), "37 USDC → 20 + 10 + 5 + 2");
check(same(fundingPieces(USDC, 1_234_500n), [2_000_000n]), "1.2345 USDC → one piece of 2 (whole dollars, rounded up)");
check(fundingPieces(KNTQ, h("0.35")).reduce((a, b) => a + b, 0n) >= h("0.35"), "0.35 KNTQ → at least the amount");
for (const [a, amt] of [[HYPE, h("7.77")], [USDC, 777_000_000n], [KNTQ, h("12.3")]] as const) {
  const p = fundingPieces(a, amt);
  check(p.length <= 4 && p.reduce((x, y) => x + y, 0n) >= amt, `${amt} of ${a.slice(0, 6)}… → ${p.length} pieces, never less than asked`);
}
check((() => { try { fundingPieces("0x0000000000000000000000000000000000000001", 1n); return false; } catch { return true; } })(), "an asset the vault doesn't hold is refused");
check((() => { try { fundingPieces(HYPE, 0n); return false; } catch { return true; } })(), "nothing to add is refused");

console.log(`\n${checks - failures}/${checks} checks passed${failures ? `, ${failures} FAILED` : ""}`);
process.exit(failures ? 1 : 0);
