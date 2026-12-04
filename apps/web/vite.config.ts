import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  // Gloam's SDK imports circomlibjs for Poseidon; Cloak's SDK ships a stand-in with identical outputs, far smaller.
  resolve: { alias: { circomlibjs: "@cloakely/sdk/circomlibjs-lite" } },
  build: { chunkSizeWarningLimit: 2000 },
  // in development, Pantheon's market feed is relayed the way api/pantheon/markets.js does it in production
  server: {
    proxy: {
      "/api/pantheon/markets": { target: "https://pantheonperps.com", changeOrigin: true, rewrite: () => "/api/markets" },
      "/api/pantheon/candles": { target: "https://pantheonperps.com", changeOrigin: true, rewrite: (p) => p.replace("/api/pantheon/candles", "/api/candles") },
    },
  },
});
