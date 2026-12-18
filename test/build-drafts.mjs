// Compiles the fork proof's draft contracts (test/contracts) into test/contracts/drafts.json. Drafts, not product.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const DIR = join(import.meta.dirname, "contracts");
const solc = process.env.SOLC ?? join(homedir(), ".cache", "hardhat-nodejs", "compilers-v3", "linux-amd64", "solc-linux-amd64-v0.8.28+commit.7893614a");
if (!existsSync(solc)) throw new Error(`solc 0.8.28 not found at ${solc}: set SOLC`);
const files = ["DraftTradeRouter.sol"];
const input = {
  language: "Solidity",
  sources: Object.fromEntries(files.map((f) => [f, { content: readFileSync(join(DIR, f), "utf8") }])),
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(execFileSync(solc, ["--standard-json"], { input: JSON.stringify(input), maxBuffer: 64 << 20 }).toString());
for (const e of out.errors ?? []) console.error(e.formattedMessage);
if ((out.errors ?? []).some((e) => e.severity === "error")) process.exit(1);
const json = {};
for (const [f, cs] of Object.entries(out.contracts)) for (const [n, c] of Object.entries(cs)) if (c.evm.bytecode.object) json[n] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
writeFileSync(join(DIR, "drafts.json"), JSON.stringify(json));
console.log(Object.keys(json).map((n) => `${n} ${(json[n].bytecode.length - 2) / 2} bytes`).join(", "));
