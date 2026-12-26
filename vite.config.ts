import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** `vite build` makes the app that talks to a server. `--mode demo` makes a static page with the server inside. */
export default defineConfig(({ mode }) => ({
  base: "./",
  plugins: [react()],
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@electric-sql/pglite"] },
  publicDir: mode === "demo" ? false : "public",
  build: mode === "demo" ? { outDir: "dist-demo", rollupOptions: { input: "demo.html" } } : { outDir: "dist" },
  server: { proxy: { "/api": "http://localhost:8787", "/sync": { target: "ws://localhost:8787", ws: true } } },
}));
