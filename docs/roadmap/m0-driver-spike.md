# M0 — Driver spike (tiberius)

**Status:** ✅ complete (PASS, 12/12 checks — see [`docs/spike-results.md`](../spike-results.md)) · **Depends on:** nothing · **Blocks:** M1–M4, M6–M9

## Goal

De-risk the highest-risk dependency before any UI is built: prove `tiberius`
can do what a Navicat-class tool needs from SQL Server, and document the
answers.

## Tasks

1. Add `tiberius` (tokio + rustls features) to `src-tauri`.
2. Standalone spike example (`src-tauri/examples/spike.rs`) that takes a
   connection string argument and:
   - connects with **SQL auth** (user/password)
   - connects with **Windows integrated auth** (SSPI)
   - connects with **TLS** (trust-store mode; note cert-override options)
   - runs `SELECT @@VERSION` and reports server version + round-trip latency
   - runs a multi-result-set script and prints each set
   - fetches **100,000 rows** and times pagination-style fetches
   - tests a large `NVARCHAR(MAX)` value and `DATETIME2`/`MONEY`/`UNIQUEIDENTIFIER`
     type handling
   - checks available bulk-insert path (chunked parameterized insert timing;
     verify whether tiberius exposes bulk copy, else document TVP fallback)
3. Write results into `docs/spike-results.md` (auth matrix, timings, gotchas).

## Acceptance criteria

- All auth modes pass against a real SQL Server (or are documented as
  unavailable with a workaround).
- 100k-row fetch completes and paginates within the architecture doc's
  performance targets; any shortfall is documented with a mitigation.
- Spike is reproducible: `cargo run --example spike -- "<connstring>"`.

## Decision gate

- **Pass** → proceed to M1.
- **Partial** (e.g. integrated auth broken) → ship M1 with SQL auth only,
  flag integrated auth as M1.x.
- **Fail** → evaluate alternatives (e.g. `sqlcmd` sidecar, or a Node-sidecar
  with `mssql` npm package) before committing.

## Notes

- Tauri v2 runs on tokio, so tiberius features must be tokio-based
  (`runtime-tokio-rustls`).
- ~~MARS must be on for multi-statement batches~~ **Corrected (verified):**
  tiberius exposes no MARS knob and results are consumed sequentially. A
  multi-statement batch sent as one call returns multiple result sets in
  order (verified: 3 sets from a single call), but they cannot be interleaved
  or held open concurrently — M3 must not assume concurrent open result sets
  on one connection.
- **RPC vs. plain-batch temp-table scoping (verified):** `query`/`execute`
  send an `sp_executesql`-style RPC; local temp tables created inside are
  dropped when the call returns. `simple_query` sends a plain batch whose
  temp tables are session-scoped and survive across calls. M3's execution
  model must send ad-hoc editor SQL as plain batches to match SSMS behavior.
  Details in `docs/spike-results.md`.
