# M0 — Driver spike (tiberius)

**Status:** 🚧 in progress · **Depends on:** nothing · **Blocks:** M1–M8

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
- MARS (multiple active result sets) must be on for multi-statement batches.