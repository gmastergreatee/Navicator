/**
 * ESLint flat config (audit item: no lint gate existed). Baseline:
 * - js.configs.recommended + typescript-eslint recommended (catches unused
 *   vars, explicit any, unreachable code, etc. on top of tsc).
 * - eslint-plugin-react-hooks flat recommended (rules-of-hooks,
 *   exhaustive-deps — the palette already relies on its disable comment).
 * Tests get the same rules; `vi`/`expect` etc. are imported explicitly, so
 * no test globals are needed. Node globals only for the config/build files.
 */
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "node_modules", "src-tauri/target"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  reactHooks.configs.flat.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser,
    },
  },
  {
    files: ["eslint.config.js", "vite.config.ts"],
    languageOptions: { globals: globals.node },
  },
  {
    // Dev/verification tools (CDP drivers, probes): plain Node ESM scripts.
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: globals.node,
    },
  },
  {
    rules: {
      // The codebase intentionally uses `!` after store lookups it just
      // checked (and `as` casts in tests); tsc already guards the real risks.
      "@typescript-eslint/no-non-null-assertion": "off",
      // `_`-prefixed params/vars are the established "intentionally unused"
      // convention (fake implementations, test stubs).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      // react-hooks v7 compiler rules flag established patterns in this codebase
      // (latest-ref writes during render, setState-to-sync-in-effect on prop/
      // store changes). Keep them visible as warnings; revisit when refactoring.
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/refs": "warn",
      "react-hooks/purity": "warn",
    },
  },
);
