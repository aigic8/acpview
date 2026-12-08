import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { spawn } from "node:child_process";

const SIDECAR_PORT = Number(process.env.ACPVIEW_PORT ?? 5199);

// Starts the sidecar (proxy + local ACP bridge) during `pnpm dev`.
function sidecarPlugin() {
  let child: ReturnType<typeof spawn> | undefined;
  return {
    name: "acpview-sidecar",
    configureServer() {
      child = spawn("node", ["server/index.mjs"], {
        stdio: "inherit",
        env: process.env,
      });
      child.on("exit", (code) => {
        console.log(`[acpview] sidecar exited (${code})`);
      });
      process.on("exit", () => child?.kill());
    },
  };
}

export default defineConfig({
  plugins: [solid(), sidecarPlugin()],
  server: {
    port: 5173,
    proxy: {
      // open-terminal REST + WS (token injected by the sidecar)
      "/ot": { target: `http://localhost:${SIDECAR_PORT}`, ws: true },
      // local stdio ACP agent bridge (spawns `maki acp`)
      "/local": { target: `http://localhost:${SIDECAR_PORT}`, ws: true },
    },
  },
  build: { target: "es2022" },
});
