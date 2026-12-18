// Compiles the private launch contracts (projects/launch/contracts) with solc 0.8.28 into projects/launch/src/contracts.json.
//   node scripts/build-launch.mjs
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const DIR = join(ROOT, "projects", "launch", "contracts");
const solc = process.env.SOLC ?? join(homedir(), ".cache", "hardhat-nodejs", "compilers-v3", "linux-amd64", "solc-linux-amd64-v0.8.28+commit.7893614a");
if (!existsSync(solc)) throw new Error(`solc 0.8.28 not found at ${solc}: set SOLC`);
const files = readdirSync(DIR, { recursive: true }).filter((f) => String(f).endsWith(".sol")).map(String);
const input = {
  language: "Solidity",
  sources: Object.fromEntries(files.map((f) => [f, { content: readFileSync(join(DIR, f), "utf8") }])),
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
};
const out = JSON.parse(execFileSync(solc, ["--standard-json", "--base-path", DIR], { input: JSON.stringify(input), maxBuffer: 64 << 20 }).toString());
for (const e of out.errors ?? []) if (e.severity === "error" || !/SPDX|unreachable/.test(e.message)) console.error(e.formattedMessage);
if ((out.errors ?? []).some((e) => e.severity === "error")) process.exit(1);
const want = { "CloakLauncher.sol": "CloakLauncher", "CloakLaunchBox.sol": "CloakLaunchBox", "pads/MontraPad.sol": "MontraPad", "pads/AscendPad.sol": "AscendPad", "pads/KalosPad.sol": "KalosPad" };
const json = { from: "projects/launch/contracts by scripts/build-launch.mjs (solc 0.8.28, optimizer 200, via IR, cancun); do not edit" };
for (const [file, name] of Object.entries(want)) {
  const c = out.contracts[file][name];
  json[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}` };
  console.log(`${name} ${(json[name].bytecode.length - 2) / 2} bytes`);
}
writeFileSync(join(ROOT, "projects", "launch", "src", "contracts.json"), JSON.stringify(json));
