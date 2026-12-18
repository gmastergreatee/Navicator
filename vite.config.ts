import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  test: {
    // jsdom gaps (scrollIntoView, AnimationEvent) must be patched before any
    // test module evaluates — react-dom feature-detects AnimationEvent at
    // module load. See src/test/shims.ts.
    setupFiles: ["./src/test/shims.ts"],
    // Vitest's css stubs match ANY `.css?...` id (their regex allows a
    // trailing query), so a `?raw` import of a stylesheet is blanked before
    // vite:asset's raw load can return it. Including `?raw` here flips
    // shouldProcessCSS() to true for those ids, both stubs stand down, and
    // App.css.test.ts receives the real stylesheet text. Everything else
    // keeps the default empty stub.
    css: { include: [/\?raw$/] },
  },
}));
