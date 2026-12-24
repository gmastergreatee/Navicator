import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

/** Test files that never call vi.mock — safe to run de-isolated (audit #14). */
const PURE_TEST_FILES = [
  "src/App.css.test.ts",
  "src/components/ColResizeHandle.test.tsx",
  "src/components/diagramLayout.test.ts",
  "src/components/overlay-motion.test.tsx",
  "src/components/SplitHandle.test.tsx",
  "src/dock/dragStore.test.ts",
  "src/dock/layout.test.ts",
  "src/editor/activeEditor.test.ts",
  "src/editor/ExportDialog.test.tsx",
  "src/editor/formatScope.test.ts",
  "src/editor/monaco-theme.test.ts",
  "src/editor/shortcuts.test.ts",
  "src/editor/signatures.test.ts",
  "src/editor/tsql.test.ts",
  "src/state/settings.test.ts",
  "src/theme/builtin.test.ts",
  "src/theme/modes.test.ts",
  "src/theme/resolve.test.ts",
  "src/util/clipboard.test.ts",
  "src/util/color.test.ts",
  "src/util/colWidths.test.ts",
  "src/util/connstring.test.ts",
  "src/util/fuzzy.test.ts",
  "src/util/platform.test.ts",
  "src/util/recents.test.ts",
  "src/util/rowCopy.test.ts",
  "src/util/split.test.ts",
];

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
    // Audit #14: de-isolate for speed, but ONLY the files that never call
    // vi.mock. Vitest <=5.1.x shares the module cache across files in one
    // worker when isolate:false, and mocks leak through it: a file that does
    // not declare vi.mock for a module another file mocks receives the first
    // cached factory (partial → undefined exports → timeouts). The upstream
    // fix (vitest-dev/vitest#12282) is still open, so the mocking files stay
    // isolated and only these pure-logic files run de-isolated (~5s faster).
    projects: [
      {
        extends: true,
        test: {
          name: "pure",
          isolate: false,
          include: PURE_TEST_FILES,
        },
      },
      {
        extends: true,
        test: {
          name: "mocked",
          isolate: true,
          include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
          exclude: PURE_TEST_FILES,
        },
      },
    ],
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
