// Compiles Montra's Cloak launcher and fee box with solc 0.8.28 (the binary Hardhat keeps, or SOLC=path) into
// projects/montra/src/launcher.json (ABI + bytecode), which the app and the fork test read.
//   node scripts/build-feebox.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const DIR = join(ROOT, "projects", "montra", "contracts");
const solc = process.env.SOLC ?? join(homedir(), ".cache", "hardhat-nodejs", "compilers-v3", "linux-amd64", "solc-linux-amd64-v0.8.28+commit.7893614a");
if (!existsSync(solc)) throw new Error(`solc 0.8.28 not found at ${solc}: set SOLC`);
const files = ["CloakFeeBox.sol", "CloakLaunchEscrow.sol", "CloakMontraLauncher.sol"];
const input = {
  language: "Solidity",
  sources: Object.fromEntries(files.map((f) => [f, { content: readFileSync(join(DIR, f), "utf8") }])),
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(execFileSync(solc, ["--standard-json"], { input: JSON.stringify(input), maxBuffer: 64 << 20 }).toString());
const errs = (out.errors ?? []).filter((e) => e.severity === "error");
for (const e of out.errors ?? []) console.error(e.formattedMessage);
if (errs.length) process.exit(1);
const pick = (f, n) => ({ abi: out.contracts[f][n].abi, bytecode: `0x${out.contracts[f][n].evm.bytecode.object}` });
const json = { from: "projects/montra/contracts by scripts/build-feebox.mjs (solc 0.8.28, optimizer 200, via IR, cancun); do not edit", CloakMontraLauncher: pick("CloakMontraLauncher.sol", "CloakMontraLauncher"), CloakFeeBox: pick("CloakFeeBox.sol", "CloakFeeBox") };
writeFileSync(join(ROOT, "projects", "montra", "src", "launcher.json"), JSON.stringify(json));
console.log(`launcher ${(json.CloakMontraLauncher.bytecode.length - 2) / 2} bytes, box ${(json.CloakFeeBox.bytecode.length - 2) / 2} bytes`);
