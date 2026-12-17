# Internet retry log

Failed internet operations are appended here as `status: PENDING` (UTC
timestamp, tool + URL/command, error). When connectivity returns, retry each
PENDING entry and flip it to `DONE`.

| # | UTC timestamp | Tool | URL / command | Error | Status |
|---|---------------|------|---------------|-------|--------|
| 1 | 2026-12-17T00:00Z | webfetch | https://docs.rs/tauri-plugin-sql/latest/tauri_plugin_sql/ | Transport error (GET) | PENDING |
| 2 | 2026-12-17T00:00Z | webfetch | https://docs.rs/tauri-plugin-sql/2.0.0/tauri_plugin_sql/ | Transport error (GET) | PENDING |
| 3 | 2026-12-17T00:00Z | websearch | tauri-plugin-sql v2 rust-side API query | tool.execution error | PENDING |
| 4 | 2026-12-17T00:00Z | fetch (code mode) | https://crates.io/api/v1/crates/tauri-plugin-sql | getaddrinfo ENOTFOUND crates.io | PENDING |
| 5 | 2026-12-17T00:00Z | cargo | `cargo search keyring --limit 1` | Could not resolve hostname (crates.io) | PENDING |
| 6 | 2026-12-17T00:00Z | nslookup | crates.io (local DNS 127.0.0.1 and 8.8.8.8) | No response from server / NXDOMAIN | PENDING |
| 7 | 2026-12-17T00:00Z | ping | 1.1.1.1 | transmit failed. General failure. | PENDING |
| 8 | 2026-12-17T00:00Z | cargo | `libgssapi` (unix `integrated-auth-gssapi` tiberius feature) | crate not in offline cargo cache; Cargo resolves the full graph even for cfg(unix)-only deps | PENDING |

**Entry #8 detail:** `src-tauri/Cargo.toml` carries a commented-out
`[target.'cfg(unix)'.dependencies] tiberius = { features =
["integrated-auth-gssapi"] }` entry. Until `libgssapi` is cached, unix
integrated (Windows) auth is unavailable; SQL auth works on all platforms and
the Windows path is unaffected (`winauth` is a default feature). On restore:
uncomment the entry, verify `cargo build` on both targets if a unix host is
available, flip this to `DONE`.

## Diagnosis (2026-12-17)

Network is fully down: DNS resolution fails against both the configured local
server (127.0.0.1) and 8.8.8.8, and ICMP to 1.1.1.1 fails. Consequences for
the build:

- `tauri-plugin-sql` and `keyring` crates are **not** in the local cargo cache
  and cannot be resolved offline.
- `eslint`, `prettier`, `vitest`, `jsdom` npm tarballs are **not** cached.
- Cached and therefore usable offline: `async-trait` 0.1.92, `uuid` 1.29.3,
  `rusqlite` 0.32.1 (+ bundled `libsqlite3-sys` 0.30.1), `thiserror` 2.0.21,
  and the whole existing tauri/tiberius/tokio tree.

**Mitigations adopted:** storage layer uses `rusqlite` (bundled) directly in
the Rust backend instead of `tauri-plugin-sql` (same SQLite decision; the
plugin is frontend-oriented and not required for backend-owned storage —
revisit when connectivity returns). Passwords use a `SecretStore` trait with
a tested file-based fallback now; the `keyring` crate plugs in as the OS
backend when available. Frontend lint/test tooling (ESLint/Prettier/Vitest)
is added when connectivity returns; `tsc` typecheck and Vite build run
offline.
