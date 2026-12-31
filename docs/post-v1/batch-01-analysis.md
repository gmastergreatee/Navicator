# Roadmap batch 01 — best-practices analysis (R1.1–R1.4, R2.1)

Date: 2026-12-31. Batch rule: 5 roadmap items at a time — analysis first, then
implementation, one commit per fix, code + adversarial tests + real CDP/OS-input
GUI verification with screenshot inspection.

**Batch adjustment:** R1.5 (Ctrl+M/Ctrl+L hotkeys) is *wired to* the R2.1 plan
viewer, which does not exist yet. R2.1 is therefore pulled forward into this
batch and R1.5 lands after it (its own commit, next batch). Batch 01 =
R1.1, R1.2, R1.3, R1.4, R2.1.

## R1.1 — IntelliSense upgrade (schema-qualified completion)

**SSMS behavior:** after `FROM db.` the editor offers that database's schemas;
after `FROM db.schema.` the objects in that schema; after `db.schema.table.`
the columns. Keyword lists are static in SSMS too — the "live metadata" part
is the object/column resolution.

**Current state:** `src/editor/completion.ts` already does owner-based column
completion (`alias.`/`table.` → columns via the `owner` field) and introducer
narrowing (FROM/JOIN/EXEC → object kinds). Two documented gaps:

1. Backend does not tag objects with their schema (`owner: None` in
   `completion_for_database`), so `FROM db.` → schemas and `FROM db.schema.` →
   objects can only be narrowed by *kind*, not by prefix path.
2. Column resolution matches only the last identifier (table name); a
   `db.schema.table.` owner loses the schema qualification.

**Design (engine-agnostic):**

- Backend: set `owner` on object CompletionItems to `"{schema}.{name}"`
  (columns already do this). No new query — `completion_objects_sql` already
  selects schema; carry it into `owner`.
- Frontend `suggest()`:
  - dotted chain resolution: walk the full dotted reference before the
    cursor (`a.b.c.`) — resolve against owners longest-first (`schema.table`
    for columns; `db.schema`/`schema` for objects), falling back to the
    current single-segment behavior.
  - after `db.` in an object-introducer context: filter kind = schema AND
    owner-starts-with db; after `db.schema.`: objects whose owner matches.
- Reuse: R — everything rides the existing `CompletionItem` contract; the
  owner field is engine-neutral (already `{schema}.{table}` for columns).

**Tests:** unit (`completion.test.ts`): dotted-chain resolution, prefix-path
narrowing, no-regression for alias columns, adversarial: bracketed identifiers,
case-insensitivity, unknown db/schema (no noise), empty owner. Rust: extend the
existing driver completion tests to assert `owner` on objects.

## R1.2 — Local code analysis (squiggles + quick-fix)

**SSMS behavior:** red squiggles for syntax errors and unresolved names before
execution, with quick-fix light bulbs.

**Current state:** no diagnostics provider is registered (only completion).
Monaco supports `onDidChangeMarkers` / `setModelMarkers` and quick fixes via
completion providers' `resolve`.

**Design:** a pure `analyze(text)` in the editor module (frontend, no backend
round-trip — SSMS's code analysis is client-side):

- Balance check: parentheses/brackets/quotes → marker at the offending char.
- Statement-level checks that need no metadata: `SELECT` without `FROM` is
  legal (drop), so restrict v1 to lexical errors (unbalanced quotes/parens,
  unterminated string) — high signal, zero false positives from metadata gaps.
- Optional: `USE` of an unknown database → warning when schema items are cached.

**Reuse:** R — purely text-local; works for any engine's lexer dialect later
(per-engine keyword tables slot behind the same `analyze` interface).

**Tests:** unit: balanced input → no markers; each error class → exactly one
marker at the right offset; adversarial: quotes inside comments/strings,
escaped brackets `]`, empty input, multi-line strings.

## R1.3 — Template Explorer

**SSMS behavior:** tree of categorized SQL templates (Database, Database
Management, Security, …); double-click inserts the template text at the
cursor; users can add their own templates (persisted in a user folder).

**Current state:** Snippets panel + `snippets` storage (M8) — flat list with
tags, import/export. Template Explorer is the *browsable tree + insert*
experience over the same store, plus a built-in template set.

**Design:**

- Seed: a built-in template catalog (const array: name, category, sql) shipped
  in the frontend; on first run, imported into the existing snippets store with
  a `template` tag + category so everything is one storage model (no new table,
  export/import keeps working).
- UI: new "Template Explorer" panel (same panel system as Snippets):
  category tree → template list → double-click/Enter inserts at caret via the
  existing snippet-insert path. User-created templates appear under "My
  Templates".
- Reuse: R — storage and insert path are engine-neutral already.

**Tests:** unit: seed idempotence (no duplicates on second run), category
grouping, insert-at-caret; GUI: open panel, expand category, insert, verify
editor text changed (real CDP input).

## R1.4 — Results to Text / Results to File

**SSMS behavior:** three output targets — Grid, Text, File. Text mode prints
rows as text into the Messages pane; File writes each result set to a file and
reports messages.

**Current state:** grid tabs + Messages tab (`ResultsPane.tsx`); per-set CSV
export via save dialog (M7 Stage C). No text/file output modes.

**Design:**

- Output-mode setting per connection tab state: `grid` | `text` | `file`,
  chosen in the results toolbar (three-state toggle, SSMS-style).
- Text mode: render each result set as aligned text rows appended to the
  Messages tab content (cap at 10k rows printed, then a truncation notice —
  parity with SSMS default behavior).
- File mode: reuse the export pipeline but write directly to
  `<app data>/results/<timestamp>-set<N>.csv` (no save dialog), emit a message
  per file. Grid still updates unless suppressed — SSMS shows both; keep grid
  updates (cheap) and log the file paths.
- Reuse: R — formatting is grid-agnostic; the file path is the only platform
  concern (app data dir via existing commands).

**Tests:** unit: text formatting alignment/truncation; file mode writes N files
(tmpdir); GUI: switch mode, run, verify Messages content and files exist
(screenshot inspection).

## R2.1 — Graphical execution-plan viewer

**SSMS behavior:** Ctrl+M shows the actual plan after execution, Ctrl+L the
estimated plan before; graphical tree with cost/rows/offset per operator;
tooltip details; toolbars for saving (.sqlplan), zoom, graph/table toggle.

**Current state:** no plan support anywhere. T-SQL: `SET SHOWPLAN_XML ON` /
`SET FORCEPLAN`-style estimation via `SET SHOWPLAN_XML ON` (estimate) and
actual plans from `sys.dm_exec_query_profiles` (Live, R2.2) or by attaching to
the completed batch — v1 approach: re-run semantics.

**Design (staged, normalized model per R7.2):**

- Backend: `execution_plan(session, sql, mode: estimated|actual)` → returns
  plan XML string. Estimated: run `SET SHOWPLAN_XML ON; <sql>; SET SHOWPLAN_XML
  OFF` in a scratch session. Actual (v1): `SET STATISTICS XML`-free approach —
  execute with `sys.dm_exec_*`? No — simplest correct v1: estimated plans only
  for R2.1; actual-plan capture lands with R2.2 Live stats. Documented.
- Parse XML → normalized `PlanNode { operator, cost, rows, offsets, children }`
  in Rust (driver module, `plan` kind) — engine-specific XML parsing stays
  behind the driver interface (reuse P→R7.2 slot).
- Frontend: plan viewer panel (same docking system): vertical operator tree
  (CSS tree, no graph library — square-style consistent), each node shows
  operator + cost% + rows; click = detail side strip (properties: output list,
  predicates). Save-to-file action reuses the export path.
- Reuse: P — XML parsing is MSSQL (slot); tree renderer is R.

**Tests:** Rust: XML→model parser unit tests (nested operators, missing
attributes, malformed XML → error); frontend: tree renders from fixture model;
GUI: run a query, open plan panel, screenshot inspection.

## Sequencing within the batch

1. R1.1 (backend owner tagging + frontend resolution) — commit 1 (+ test commit
   if GUI-verified separately).
2. R1.2 lexical analyzer — commit 2.
3. R1.3 Template Explorer — commit 3 (UI) + commit 4 (seed) if needed.
4. R1.4 output modes — commit 5.
5. R2.1 backend plan fetch — commit 6; frontend viewer — commit 7; GUI verify.

Each commit: adversarial unit tests + `npm test` green; batch close: CI green ×3,
screenshot inspection, issues #R-items get closing comments with pushed hashes.