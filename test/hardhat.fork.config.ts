// Hardhat's node as a fork of Elysium mainnet, for the fork tests when anvil isn't installed.
import { defineConfig } from "hardhat/config";

export default defineConfig({
  chainDescriptors: { 99901: { name: "Elysium", chainType: "generic", hardforkHistory: { cancun: { blockNumber: 0 } } } },
  networks: {
    node: { type: "edr-simulated", chainId: 99901, hardfork: "cancun", blockGasLimit: 60_000_000, forking: { url: process.env.FORK_URL ?? "https://rpc.elysium.kinetiq.xyz" } },
  },
});
