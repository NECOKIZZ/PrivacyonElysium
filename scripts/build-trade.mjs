// Compiles the private trading contracts (projects/trade/contracts) with solc 0.8.28 into projects/trade/src/router.json.
//   node scripts/build-trade.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const DIR = join(ROOT, "projects", "trade", "contracts");
const solc = process.env.SOLC ?? join(homedir(), ".cache", "hardhat-nodejs", "compilers-v3", "linux-amd64", "solc-linux-amd64-v0.8.28+commit.7893614a");
if (!existsSync(solc)) throw new Error(`solc 0.8.28 not found at ${solc}: set SOLC`);
const files = ["CloakTradeRouter.sol"];
const input = {
  language: "Solidity",
  sources: Object.fromEntries(files.map((f) => [f, { content: readFileSync(join(DIR, f), "utf8") }])),
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(execFileSync(solc, ["--standard-json"], { input: JSON.stringify(input), maxBuffer: 64 << 20 }).toString());
for (const e of out.errors ?? []) console.error(e.formattedMessage);
if ((out.errors ?? []).some((e) => e.severity === "error")) process.exit(1);
const c = out.contracts["CloakTradeRouter.sol"].CloakTradeRouter;
const json = { from: "projects/trade/contracts by scripts/build-trade.mjs (solc 0.8.28, optimizer 200, via IR, cancun); do not edit", CloakTradeRouter: { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` } };
writeFileSync(join(ROOT, "projects", "trade", "src", "router.json"), JSON.stringify(json));
console.log(`router ${(json.CloakTradeRouter.bytecode.length - 2) / 2} bytes`);
