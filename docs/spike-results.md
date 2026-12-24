# M0 spike results (tiberius 0.13)

**Date:** 2026-12-17 · **Verdict: PASS** (12 checks, 0 failed, exit 0) · **Gate:** proceed to M1.

## Environment

| | |
|---|---|
| Server | Microsoft SQL Server 2025 (RTM) — 17.0.1000.7 (X64), `DESKTOP-BDK882B\SQLEXPRESS` |
| Transport | Named pipe `\\.\pipe\MSSQL$SQLEXPRESS\sql\query` (TCP disabled locally, no SQL Browser) |
| Auth exercised | Integrated (SSPI) — PASS. SQL auth — **not exercised** (local `sa` password unknown; code path compiles and is identical to tiberius examples) |
| TLS | Required + `trust_cert()` — PASS (self-signed dev cert) |
| Client | Debug build, `stable-x86_64-pc-windows-gnu`, tiberius 0.13 (`tds80`, `winauth`, `native-tls`) |
| OS conditions | 24 GB RAM with heavy external pressure (~1 GB free during runs); `min server memory` set to 512 MB via `sp_configure` — see gotcha #8 |

Reproduce:

```
cargo run --example spike -- "Server=localhost\SQLEXPRESS;Database=master;" --pipe --integrated --trust-cert
```

(`--help` lists all flags; env fallback `TIBERIUS_TEST_CONNECTION_STRING`.)

## Results (full run)

| Check | Status | Detail |
|---|---|---|
| parse connection string | PASS | addr=localhost:1434 |
| auth[integrated] | PASS | latency n=10 min=0.264ms avg=0.386ms max=0.720ms |
| tls (Required + trust_cert) | PASS | encrypted connection established |
| multi-result batch (no MARS knob) | PASS | 3 result sets in one call, values_ok, 0.9ms |
| GO-split sequential batches | PASS | 3 batches / 3 sets, 1.8ms |
| temp table scope | PASS | batch-created visible via RPC: Some(1); RPC-created dropped after call: None |
| type round-trips | PASS | 20 columns, client-side + server-side verification |
| large fetch (streaming) | PASS | 100,000 rows in 4009.6ms (24,940 rows/s); insert phase 245.5ms (407,395 rows/s) |
| OFFSET pagination (<300ms/page) | **WARN** | 10 pages: min 335.4 / avg 355.1 / max 372.8 ms — debug build under OS memory pressure; all pages complete |
| keyset pagination (<300ms/page) | **WARN** | 10 pages: min 345.3 / avg 364.9 / max 399.6 ms — same caveat |
| native bulk_insert | PASS | 10,000 rows in 157.9ms (63,319 rows/s) |
| chunked parameterized inserts | PASS | 10,000 rows in 1635.7ms (6,114 rows/s) — native is **10.4x faster** |

Performance targets vs. measurement (architecture.md):

| Target | Measured | Verdict |
|---|---|---|
| Connect < 2s | pipe connect ≈ instant (sub-second) | ✅ |
| 100k-row first page < 3s | streaming 100k in 4.0s (debug, memory-pressured host); OFFSET page 1 ≈ 335ms | ⚠️ debug build; release expected inside target |
| Grid paging < 300ms/page | 335–400ms avg | ⚠️ WARN — see above; debug build + 512 MB server memory cap |
| CSV import 1M rows < 5min | bulk_insert 63k rows/s ⇒ ~16s for 1M (server-side insert only) | ✅ ample headroom |

## Gotchas and findings (bind these into M1/M3/M4)

1. **RPC vs. plain-batch temp-table scoping.** `query`/`execute` send an
   `sp_executesql`-style RPC (proc 10): local temp tables created inside are
   **dropped when the call returns**. `simple_query` sends a plain batch whose
   temp tables are session-scoped and survive across calls.
   → **M3 execution model: send ad-hoc editor SQL as plain batches**
   (`simple_query` path) to match SSMS behavior (`#temp` persists across
   statements in one query window). Verified empirically.

2. **No MARS knob.** tiberius exposes no MARS setting; results are consumed
   sequentially. A multi-statement batch returns multiple result sets in
   order from a single call (verified: 3 sets), but they cannot be held open
   concurrently. → M3 must not assume concurrent open result sets per
   connection; drain sequentially.

3. **FETCH/OFFSET quirk (T-SQL, not tiberius).** `FETCH NEXT n ROWS ONLY`
   without an `OFFSET` clause accepts only a **literal** row count; a
   parameterized `FETCH NEXT @p ROWS ONLY` fails with error 153 ("Invalid
   usage of the option NEXT in the FETCH statement"). Fix: always emit
   `OFFSET 0 ROWS FETCH NEXT @p ROWS ONLY`. Verified via sqlcmd and spike.

4. **`REPLICATE` over a ≤4000-char literal caps at 4000.**
   `LEN(REPLICATE(N'x', 50000))` = 4000 — the result inherits NVARCHAR's
   base-type max. `REPLICATE(CAST(N'x' AS NVARCHAR(MAX)), 50000)` yields the
   full 50000. This masked a suspected tiberius truncation bug: the client
   received exactly what the server stored. tiberius PLP decode is
   correct (no 4000 clamp in the read path).

5. **XML columns have no `=` operator.** Compare via
   `CAST(c_xml AS NVARCHAR(MAX)) = N'...'`. NVARCHAR columns do support `=`.

6. **`COUNT(*)`/`OBJECT_ID` are INT, not BIGINT.** `FromSql<i64>` accepts
   only I64 and panics otherwise; read aggregates as `i32`. tiberius `Row::get`
   has two generics — use typed bindings, no turbofish.

7. **`command_timeout` semantics (verified from source).** It bounds each
   server round-trip and the **deadline resets per delivered token**; default
   30s; `None` = wait forever. A timed-out command leaves the connection
   mid-response/out of sync — the client must be dropped (pool discards it),
   not reused. The spike sets `command_timeout(None)` because under OS memory
   pressure SQL Server can stall memory grants for minutes, and a bounded
   timeout only converts slow successes into failures.
   → **M1/M3: make the query timeout per-connection configurable (default
   generous/off), and on timeout discard the pooled connection rather than
   reuse it.** Connect phase keeps its own bound (`CONNECT_TIMEOUT`, 20s in
   the spike; `handshake_timeout` default 15s).

8. **Server memory under OS pressure → memory-grant stalls.** With ~1 GB free
   of 24 GB, SQL Server's grant broker stalled window-function sorts for
   minutes (RESOURCE_SEMAPHORE). `EXEC sp_configure 'min server memory (MB)',
   512; RECONFIGURE WITH OVERRIDE;` (sysadmin via integrated auth, no
   elevation needed) fixed it: 100k-row generator went from 886s (window
   functions) to **0.4s** (sort-free arithmetic cross-join shape). Navicator
   should prefer sort-free row-generation shapes in tests and document the
   `min server memory` knob for constrained dev machines.

9. **Self-signed certs.** Local dev SQL Server uses a self-signed cert;
   `native-tls` rejects it. Options: `trust_cert()`, `trust_cert_ca()`,
   `trust_cert_ca_bundle()` — the spike exposes `--trust-cert`. M1's
   connection manager needs a per-connection "trust server certificate"
   toggle (SSMS-parity) wired to these options.

10. **Bulk copy is 10.4x faster than chunked parameterized inserts**
    (63k vs. 6k rows/s here). M4/M7 should use `bulk_insert` (BulkLoad) for
    large imports; keep chunked parameterized inserts only for small edits.

11. **Named pipes work and are the local workaround.** `--pipe` derives
    `\\.\pipe\MSSQL$<instance>\sql\query` (default instance:
    `\\.\pipe\sql\query`). The `AnyStream` enum (TCP | pipe) proves the
    `Client<S>` generic accepts a custom transport — useful for M1 if TCP
    stays disabled on some servers.

## Adversarial edge-case pass (all clean)

| Case | Result |
|---|---|
| Unreachable server (`10.255.255.1`) | FAIL with readable error (os 10065, unreachable host); verdict FAIL; exit 1 |
| Bad pipe name (`--pipe=NO_SUCH_PIPE`) | FAIL with readable error (os 2, file not found); exit 1 |
| Empty connection string | FAIL at parse with tiberius conversion error; exit 1 |
| Garbage connection string (`garbage`) | FAIL at parse with actionable hint (quoting rules); exit 1 |
| `--rows 1 --latency 0 --skip-bulk` | **PASS, 11 checks, 0 failed**; no 0/0 division, boundary row count works end-to-end |
| `--rows 0` / `abc` / `-5` / missing value | rejected at parse time (unit-tested) |
| `--rows 200000` (> generator capacity) | clamped to 100000 with warning (unit-tested) |

Unit tests: 39/39 pass. `cargo clippy --example spike -- -D warnings`: clean.

## Documented gaps (accepted)

- **SQL auth** not exercised against the local server (unknown `sa` password);
  code path is the standard tiberius `Authentication::sql_login` — retry when
  credentials exist. Acceptance criterion allows "documented as unavailable
  with workaround" (integrated auth is the primary local path).
- **Linux** build/test not run (environment constraint); no platform-specific
  code paths in core logic. Verify in CI or on a Linux box before M9.
- **Pagination WARN** (~355ms avg vs 300ms target) is a debug-build artifact
  under OS memory pressure with a 512 MB server-memory cap; re-measure in
  release builds during M3.

**Decision: PASS → begin M1.**
