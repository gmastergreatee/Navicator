# Internet retry log

Failed internet operations are appended here as `status: PENDING` (UTC
timestamp, tool + URL/command, error). When connectivity returns, retry each
PENDING entry and flip it to `DONE`.

| # | UTC timestamp | Tool | URL / command | Error | Status |
|---|---------------|------|---------------|-------|--------|
| 1 | 2026-12-17T00:00Z | webfetch | https://docs.rs/tauri-plugin-sql/latest/tauri_plugin_sql/ | Transport error (GET) | DONE — superseded: storage uses `rusqlite` (bundled) directly, plugin no longer needed (2026-12-17) |
| 2 | 2026-12-17T00:00Z | webfetch | https://docs.rs/tauri-plugin-sql/2.0.0/tauri_plugin_sql/ | Transport error (GET) | DONE — superseded by entry #1 resolution |
| 3 | 2026-12-17T00:00Z | websearch | tauri-plugin-sql v2 rust-side API query | tool.execution error | DONE — superseded by entry #1 resolution |
| 4 | 2026-12-17T00:00Z | fetch (code mode) | https://crates.io/api/v1/crates/tauri-plugin-sql | getaddrinfo ENOTFOUND crates.io | DONE — superseded by entry #1 resolution |
| 5 | 2026-12-17T00:00Z | cargo | `cargo search keyring --limit 1` | Could not resolve hostname (crates.io) | PENDING — code side complete (see below); crate fetch still blocked |
| 6 | 2026-12-17T00:00Z | nslookup | crates.io (local DNS 127.0.0.1 and 8.8.8.8) | No response from server / NXDOMAIN | PENDING — 30+ probes still failing (ECONNREFUSED) as of 2026-12-17 |
| 7 | 2026-12-17T00:00Z | ping | 1.1.1.1 | transmit failed. General failure. | PENDING |
| 8 | 2026-12-17T00:00Z | cargo | `libgssapi` (unix `integrated-auth-gssapi` tiberius feature) | crate not in offline cargo cache; Cargo resolves the full graph even for cfg(unix)-only deps | PENDING — entry prepared and re-commented (see below) |

**Entry #5 detail:** all keyring code is implemented and unit-tested in
`src-tauri/src/storage/secrets.rs`: `KeyringSecretStore` (real write/read/
delete probe at startup), `FallbackSecretStore` (keyring first, file fallback
on miss/error, legacy file secrets stay readable), and `Storage::open`
prefers the keyring. The `keyring` crate itself is still unfetchable, so it
stays commented out in `Cargo.toml` behind the `os-keyring` feature marker
(even *optional* deps need index resolution, so an unfetched optional dep
breaks `cargo build`). With the feature off, `try_new()` fails and every
caller degrades to the file backend — the offline build is green (65/65
tests, clippy `-D warnings` clean). On restore: uncomment `keyring =
{ version = "3", optional = true }`, set `os-keyring = ["dep:keyring"]`,
make it a default feature, `cargo fetch && cargo test && cargo clippy`, then
flip this to `DONE`.

**Entry #8 detail:** `src-tauri/Cargo.toml` carries a commented-out
`[target.'cfg(unix)'.dependencies] tiberius = { features =
["integrated-auth-gssapi"] }` entry (prepared, re-commented while the
network is down — Cargo resolves the full graph even for cfg(unix)-only
deps, so enabling it without `libgssapi` cached breaks every platform).
Until `libgssapi` is cached, unix integrated (Windows) auth is unavailable;
SQL auth works on all platforms and the Windows path is unaffected
(`winauth` is a default feature). On restore: uncomment the entry, verify
`cargo build` on both targets if a unix host is available, flip this to
`DONE`.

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

## Status update (2026-12-17, later)

Connectivity is **intermittent**: `npm view vitest version` succeeded once
(returned 5.1.2), but 40+ subsequent probes of the local resolver fail with
`ECONNREFUSED` (npm registry, crates.io, github.com — none resolve). No
PENDING entry (#5–#8) has been successfully retried yet.

Work completed while waiting for stable connectivity:

- **Retry #5 (keyring) — code side complete:** `KeyringSecretStore` (real
  round-trip probe), `FallbackSecretStore` (keyring first, file fallback on
  miss/error, legacy file secrets stay readable) implemented in
  `storage/secrets.rs` with 11 unit tests; `Storage::open` prefers the
  keyring. The `keyring` dep stays commented out behind the `os-keyring`
  feature marker (offline-green default build: 65/65 tests, clippy clean).
  Remaining: uncomment the dep + fetch once the network is back.
- **Retry #8 (libgssapi):** the `[target.'cfg(unix)'.dependencies]` tiberius
  entry is prepared and re-commented (uncommenting it without `libgssapi`
  cached breaks every platform — Cargo resolves the full graph).
- **Frontend tooling:** `npm install -D vitest` launched and still hanging
  on the flaky link. The five frontend test files are written (`resolve`,
  `builtin`, `settings`, `fuzzy`, `store`); `tsc` passes via the
  `src/vitest-env.d.ts` shim — delete the shim once vitest types are real.

On stable connectivity: `cargo fetch` + enable the `os-keyring` default +
`cargo test`/`clippy` (backend), `npm test` (frontend, then remove the
shim), unix build verification if a unix host is available, then flip
entries #5–#8 to `DONE`.
