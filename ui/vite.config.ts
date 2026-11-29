import { defineConfig } from "vite";

// The daemon listens on 18020 and serves ui/dist at "/". In dev, Vite proxies the API and the WebSocket to it.
const DAEMON = "http://localhost:18020";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: DAEMON, changeOrigin: false },
      "/ws": { target: DAEMON.replace("http", "ws"), ws: true, changeOrigin: false },
    },
    // The UI imports the shared contract from ../src/shared; allow Vite to serve it.
    fs: { allow: [".", "../src/shared"] },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
