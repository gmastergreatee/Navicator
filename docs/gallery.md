# Screenshot Gallery

All Navicator screenshots in one place, captured live on Windows against a
real SQL Server instance. The [README](../README.md) keeps only the hero
shots; everything else lives here. **Living policy:** every completed feature
gets its screenshot here under its milestone section as it lands, and each
milestone close-out adds/refreshes its section — so a new user can see exactly
what Navicator does from these pages alone. See the [roadmap](roadmap.md) for
what each milestone adds.

## Shell & theming

<img src="screenshots/main-window.png" alt="Navicator main window" width="720">

**Main window** — Advanced mode: the connection list lives in the sidebar,
selecting a connection shows its details, and the status bar is always
visible — the connection chip in the status bar copies its connection string
on click. Borderless titlebar with window controls.

<img src="screenshots/connection-manager.png" alt="Connection manager" width="720">

**Connection manager** — one form for every connection setting: engine,
host/instance/database, SQL or Windows authentication, encryption, transport
(TCP / named pipe), query timeout and application name — plus a
*Test before saving* checkbox that gates the save on a live connection test.

<img src="screenshots/command-palette.png" alt="Command palette" width="720">

**Command palette** (`Ctrl+K`) — connections, modes, themes and actions are
all searchable from one place; recently used commands surface under *Recent*
and typed queries highlight their fuzzy match.

<img src="screenshots/settings.png" alt="Settings panel" width="720">

**Settings** — base themes, dark/light/system variant, density, motion level
(Off / Normal / Extra Cool / Party time), saved layouts and per-window color
overrides.

<img src="screenshots/theme-preview.png" alt="Theme hover preview" width="720">

**Theme hover preview** — hovering a base-theme card live-applies that theme
here the window behind the dialog switches to Obsidian's near-black background)
without committing it; moving away restores the committed theme and clicking
the card commits it.

<img src="screenshots/light-theme.png" alt="Light theme variant" width="720">

**Light variant** — the same layout rendered with the light theme variant.

<img src="screenshots/minimal-mode.png" alt="Minimal mode" width="720">

**Minimal mode** — the sidebar collapses by default while the connection list
stays one click away and the status bar remains visible.

<img src="screenshots/sidebar-edge-strip.png" alt="Collapsed sidebar edge strip" width="720">

**Collapsed sidebar strip** — when the connection list is collapsed, the edge
rail becomes a labelled vertical strip (chevron plus the panel name written
vertically), so the hidden panel is never an orphan button; clicking the strip
pins the panel open again.

## Schema browser (M2)

<img src="screenshots/m2-schema-tree.png" alt="Schema browser tree" width="720">

**Schema browser** — lazy-loaded tree: databases, schemas, tables, views,
procedures, columns, keys and foreign keys, with per-node refresh and copy
actions. System objects are hidden by default (Settings → Schema).

<img src="screenshots/m2-node-detail.png" alt="Node detail pane" width="720">

**Node detail** — selecting a table shows its catalog metadata (qualified
name and columns with type, nullability, identity flags) and a lazy DDL
viewer.

<img src="screenshots/m2-ddl.png" alt="Generated DDL" width="720">

**Generated DDL** — `CREATE TABLE` composed in the driver from live
introspection: exact types, defaults and PK/unique/FK constraints; copyable
with one click.

## SQL editor (M3)

<img src="screenshots/m3-sql-editor.png" alt="SQL editor with results" width="720">

**SQL editor & results** — multi-batch T-SQL execution: per-statement result
tabs, a messages transcript with per-batch outcomes, live progress and cancel,
keyset-paged result grid with a row-count footer and CSV export.

## CRUD data grid (M4)

<img src="screenshots/m4-grid.png" alt="CRUD data grid" width="720">

**Data grid** — double-click any table to open an editable grid tab: key and
identity column glyphs, dirty-cell tinting, no-primary-key warning banner and
type-aware editors (checkboxes, date pickers, long-text dialogs, NULL buttons).

<img src="screenshots/m4-review-dialog.png" alt="Diff review dialog" width="720">

**Diff review dialog** — Save opens structured diff cards: an op pill per
change (UPDATE / INSERT / DELETE), the row-key chip, and old value struck
through → new value as a chip. Per-change checkboxes dim unchecked rows; the
footer counts the selection and the commit button pluralizes ("Save 2
changes"). Committing saves only the checked subset and leaves unchecked edits
in the buffer. Conflicts surface Retry / Force in the banner instead of a
modal storm.

<img src="screenshots/m4-grid-sort.png" alt="Grid sort, filter and paging" width="720">

**Sort, filter & paging** — clicking a column header cycles
none → ascending → descending with a server-side reload (the active sort shows
an amber header tint and ▲/▼ glyph); the filter box narrows the loaded rows
client-side, case-insensitive; the pager shows "Rows 1–5 of 5" with prev/next
and a jump-to-row field. View → Go to Row… / Filter Grid… (or the command
palette) focus those controls directly.

## Panel docking (M5)

<img src="screenshots/m5-docking.png" alt="Docked panels" width="720">

**Blender-style docking** — every surface is a panel: Connections, Query
Editor and Node Inspector are docked side by side, each with its own type
dropdown (top-left), float, mirror-split and close controls. Only the menu bar
and status bar are fixed chrome. Drag a tab to any edge or the centre to
re-dock; drag a panel's handle outward to split it into a mirror with
independent view state.

<img src="screenshots/dock-split.gif" alt="Splitting a panel into a mirror" width="720">

**Split into a mirror** - dragging the Connections panel's mirror handle to
the right creates a mirror panel beside it (independent view state, shared
document); dragging the splitter bar then resizes the two halves. The capture
shows the handle drag producing the mirror, followed by the splitter resize.
The white arrow is a simulated cursor (screen captures never include the OS
cursor) and the dashed outline marks the grab target before each gesture.

<img src="screenshots/dock-combine.gif" alt="Combining panels by dragging a tab" width="720">

**Combine by dropping** - dragging a dock tab over another panel lights up a
nine-zone drop overlay: edge zones split beside the target, corner zones
quadrant-split, and the centre zone merges the panels into one tab group. The
capture ends with the centre drop: the two panels are combined into a single
tab group (see the merged tab strip). The white arrow is a simulated cursor
with a press ring while the button is held; the dashed outline marks the tab
to grab.

<img src="screenshots/m5-save-arrangement.png" alt="Save arrangement to mode" width="720">

**Modes = arrangements** — View → Save arrangement to mode persists the live
layout into the selected mode (Minimal / Normal / Advanced and any custom
mode); selecting a mode rebuilds exactly that arrangement. Unsaved edits stay
as a custom session and are restored exactly on the next launch.

## ER diagrams (M6)

<img src="screenshots/m6-er-diagram.png" alt="ER diagram of TestDb" width="720">

**Live schema diagram** — the ER Diagram panel renders every table of the
selected database as a card (PK/FK/NULL flags per column) with FK relations
as labeled edges, auto-laid out by elkjs and re-fitted to the viewport; the
Fit button re-fits on demand and hovering a table card accent-highlights its
FK edges. Switching the database picker re-queries `sys` catalog views and
re-fits; dragged positions persist per connection+database and Reset layout
restores the auto-layout.

<img src="screenshots/m6-diagram-to-grid.png" alt="Diagram card opens grid tab" width="720">

**Diagram → grid** — double-click any table card to open it in a CRUD grid
tab (M4); search dims non-matching tables, edge clicks highlight the two
endpoint tables, and focus mode reduces a 188-table schema to a table's
1/2/3-hop neighborhood.

## CSV import (M7)

<img src="screenshots/m7-import-wizard.png" alt="CSV import wizard mapping step" width="720">

**Import wizard, mapping step** — Tools → Import CSV… (or the palette) opens
a three-step wizard: pick the target table and file (delimiter, encoding,
quote character, NULL representation and header rows all configurable), then
map columns with name-based auto-mapping and a live type-guess per column,
then run. The run imports in parameterized batches inside a transaction
envelope with live progress and cancel.

## History, snippets & query log (M8)

<img src="screenshots/query-history.png" alt="Query History panel" width="720">

**Query History** — View → Query History opens the persistent history panel:
every editor run is recorded with timing and status (errors in red), searched
on Enter, filtered by connection, and re-run into a new tab with one click;
copy, per-row delete and a two-step Clear all keep it tidy.

<img src="screenshots/snippets.png" alt="Snippets library" width="720">

**Snippets library** — View → Snippets opens a personal snippet library:
save title + SQL + tags, insert any snippet at the editor caret, and move a
whole library between machines with JSON import/export.

<img src="screenshots/query-log.png" alt="Query Log panel with entries" width="720">

**Query Log** — View → Query Log opens the in-memory log of every statement
Navicator sends: editor runs (with timing and row counts), grid open/save,
and internal catalog/DDL operations as labeled descriptors. Failed statements
stay red with the server error inline; category and connection filters plus
search-on-Enter narrow a busy session down.

<img src="screenshots/query-log-snapshot.png" alt="Query Log snapshot expanded" width="720">

**Captured results** — each editor entry carries a size-capped snapshot of
its first result set (first 10 rows / 64 KB); the disclosure above expands it
inline so a past query can be inspected without re-running it.

## Query optimization (R2.1–R2.7)

<img src="screenshots/r2-1-plan.png" alt="Graphical execution plan viewer" width="720">

**Plan viewer (R2.1)** — graphical and tree views of the execution plan from
plan XML, with cost / row / offset metrics per operator and tooltips on hover.

<img src="screenshots/r2-1-details.png" alt="Plan node details" width="720">

**Node details** — selecting a plan node shows its properties in the details
pane; the empty state explains what the viewer needs before a run.

<img src="screenshots/r2-1-empty.png" alt="Plan viewer empty state" width="720">

**Empty state** — the viewer before any run: run a query with a plan hotkey
(Ctrl+M / Ctrl+L) and the plan appears here.

<img src="screenshots/r2-2-live.png" alt="Live query statistics overlay" width="720">

**Live query statistics (R2.2)** — during a run, actual rows-in-flight stream
onto the plan operators (Live Query Statistics); the overlay clears on stop.

<img src="screenshots/r2-2-plan.png" alt="Plan with live overlay" width="720">

**Overlay on the plan** — the live numbers sit on the same plan tree/graph, so
skews between estimated and actual rows are visible per operator.

<img src="screenshots/r2-2-details.png" alt="Node details with live rows" width="720">

**Details with live rows** — the node details pane carries the streamed
row counts alongside the estimated metrics.

<img src="screenshots/r2-2-cleared.png" alt="Live overlay cleared" width="720">

**Cleared overlay** — stopping the run clears the streamed numbers; the plan
keeps its estimated metrics.

<img src="screenshots/r2-3-saved.png" alt="Saved plan baselines" width="720">

**Plan baselines (R2.3)** — save the current plan as a named baseline and keep
a list of them per query shape.

<img src="screenshots/r2-3-diff.png" alt="Baseline comparison with regression flags" width="720">

**Comparison & regression flags** — diffing two plans highlights added /
removed operators and flags regressions (row/logical-read growth).

<img src="screenshots/r2-4-top.png" alt="Query Store top resource queries" width="720">

**Query Store top queries (R2.4)** — top resource-consuming queries with
duration, executions and logical reads, straight from Query Store.

<img src="screenshots/r2-4-regressions.png" alt="Query Store regressions" width="720">

**Regressions** — queries whose duration degraded between captured plans,
with the before/after numbers.

<img src="screenshots/r2-4-plans.png" alt="Query Store per-query plans" width="720">

**Per-query plans** — every captured plan of a query with its force option.

<img src="screenshots/r2-4-enable.png" alt="Query Store enabled state" width="720">

**Enable / disable** — turning Query Store on (or off) for the database from
the panel, with the server state reflected.

<img src="screenshots/r2-4-disable-confirm.png" alt="Disable Query Store confirm" width="720">

**Disable confirm** — disabling asks for confirmation first (the data capture
stops), mirroring SSMS's guard.

<img src="screenshots/r2-5-list.png" alt="Index management list" width="720">

**Index management (R2.5)** — per-table index list with usage stats from
`sys.dm_db_index_usage_stats`; create, edit, drop and rebuild/reorganize.

<img src="screenshots/r2-5-create.png" alt="Index create form" width="720">

**Create index** — form for columns, unique/filtered flags and fillfactor;
filtered indexes carry their WHERE clause.

<img src="screenshots/r2-5-edit.png" alt="Index edit" width="720">

**Edit** — change an index's definition in place (drop + recreate under the
hood, surfaced as one action).

<img src="screenshots/r2-5-rebuild.png" alt="Index rebuild/reorganize" width="720">

**Rebuild / reorganize** — on-demand maintenance with fillfactor; usage stats
reset visibly after the operation.

<img src="screenshots/r2-5-drop.png" alt="Index drop confirm" width="720">

**Drop** — two-step inline confirm; the row leaves the list on confirm.

<img src="screenshots/r2-6-list.png" alt="Statistics management list" width="720">

**Statistics management (R2.6)** — per-table statistics with DMV history
(rows sampled, steps, modifications, last updated) and a table picker that
narrows the list.

<img src="screenshots/r2-6-create.png" alt="Statistics create form" width="720">

**Create statistics** — standalone statistics on chosen columns, with optional
filter (WHERE) and FULLSCAN / SAMPLE sampling.

<img src="screenshots/r2-6-update.png" alt="Statistics update (fullscan)" width="720">

**Update** — refresh a statistic with FULLSCAN; last-updated moves, the row
persists.

<img src="screenshots/r2-6-norecompute.png" alt="No-recompute toggle" width="720">

**No-recompute toggle** — flip the `no_recompute` flag per statistic (the
server stops auto-refreshing it); the flag column shows yes/no.

<img src="screenshots/r2-6-drop.png" alt="Statistics drop confirm" width="720">

**Drop** — two-step inline confirm removes the standalone statistic; the row
disappears on confirm.

<img src="screenshots/r2-7-list.png" alt="Tuning advisor missing-index suggestions" width="720">

**Tuning advisor (R2.7)** — the database's missing-index suggestions ranked by
expected impact (the SSMS Database Optimization ordering), with the DMV-observed
key columns, included columns and the usage stats (seeks/scans) that justify
each one.

<img src="screenshots/r2-7-ddl.png" alt="Tuning advisor DDL preview" width="720">

**DDL preview** — selecting a suggestion shows the `CREATE INDEX` Apply would
run: equality columns lead the key, inequality columns follow, included columns
become `INCLUDE`.

<img src="screenshots/r2-7-apply.png" alt="Tuning advisor after applying a suggestion" width="720">

**Apply** — creating the suggested index consumes the DMV suggestion; the row
leaves the list and the panel reloads the remaining suggestions.

## Post-R2.7 milestone audit

<img src="screenshots/audit-plan.png" alt="Plan viewer opened from the command palette" width="720">

**Plan viewer via palette** — the audit's first find (#64): the palette had no
execution-plan entry; after the fix, Ctrl+K → "execution plan" opens the viewer
with the pre-combined tab strip and a sane tree/editor split.

<img src="screenshots/audit-qs.png" alt="Query Store panel before the serialization fix" width="720">

**Query Store before #62** — four concurrent catalog queries exhausted the
Express named-pipe pool: raw driver error 233 ("All pipe instances are busy")
and the banner stuck on "status unknown". Fixed by serializing `loadAll`.

<img src="screenshots/audit-indexes.png" alt="Index management panel with 189 rows" width="720">

**Index management** — 189 index rows render fully; columns align with their
headers, usage stats populated.

<img src="screenshots/audit-stats.png" alt="Statistics panel with 583 rows" width="720">

**Statistics management** — 583 statistics rows scroll naturally at natural row
height (the #63 fix keeps this behaviour for long lists too).

<img src="screenshots/audit-tuning.png" alt="Tuning advisor before the row-stretch and label fixes" width="720">

**Tuning advisor before #63/#66** — three suggestions stretched into tall empty
bands (`flex:1` table inside the scrollable panel) and the "Statement" column
showed the qualified object name `[TestDb].[dbo].[Attendance]`. Both fixed:
rows keep natural height, the column is labelled "Object".

<img src="screenshots/audit-fix-qs.png" alt="Query Store panel after the serialization fix" width="720">

**Query Store after #62** — on Express the panel loads cleanly: the banner reads
"Query Store is ON — READ_WRITE, capture ALL, 3 / 1,000 MB, interval 1 min" and no
driver error surfaces.

<img src="screenshots/audit-fix-tuning.png" alt="Tuning advisor after the row and label fixes" width="720">

**Tuning advisor after #63/#66** — rows are compact (28–29px, no empty bands) and the
header reads "Object".

<img src="screenshots/audit-fix-stats.png" alt="Statistics panel after the row fix" width="720">

**Statistics after #63** — the 583-row list keeps natural row height and scrolls
naturally.

## R2.8–R2.9 session monitor & statistics capture

<img src="screenshots/r2-8-sessions.png" alt="Active Sessions panel with a blocked reader" width="720">

**Active Sessions (R2.8)** — the server-scoped session monitor lists every
user session with login, host, program, database, status, blocker chain, wait
type, CPU, and reads/writes. Here a seeded `WAITFOR` holder (sid 55) blocks a
reader (sid 72) on `LCK_M_S`; the Blocked-only toggle narrows the list to the
chain, and KILL (with confirm) removes the reader.

<img src="screenshots/r2-9-capture.png" alt="Captured SET STATISTICS IO/TIME in the Messages pane" width="720">

**Captured statistics (R2.9)** — with the "Capture stats" toggle on (persisted
per connection), running `SELECT * FROM Attendance` wraps the batch in
`SET STATISTICS IO/TIME`: the Messages pane shows the raw server output, the
execution times, and the parsed summary line — `Attendance: scan 1, logical
reads 6091, physical reads 0` — alongside the grid result.

## R2.10 slow queries from the plan cache

<img src="screenshots/r2-10-slow-queries.png" alt="Slow Queries panel" width="720">

**Slow Queries (R2.10)** — the server-scoped plan-cache view ranks the top-N
statements by total elapsed time (`sys.dm_exec_query_stats` CROSS APPLY
`dm_exec_sql_text`): hash, executions, total/min/max elapsed and CPU in ms,
logical reads, rows, and the statement. The per-row Plan button fetches the
cached plan (`dm_exec_query_plan`) and opens the plan viewer. The hash column
shows the varbinary(8) identity as `0x…` hex — all 8 bytes survive the wire
(#71: the i64 rendering lost its low bits through the JS float64 boundary).

## Batch-04 GUI hunt on the 1.1.1 build

The consolidated hunt (`scripts/r2-hunt.mjs`) drives real CDP/OS input against
the shipped 1.1.1 build: 37 of 38 checks pass; the single failure is an
Express plan-cache eviction race on the first drill-down attempt (the cached
plan was gone within ~1 s — the viewer's empty state, now #75, is what the
user sees; the same-row retry renders the tree).

<img src="screenshots/hunt-sessions.png" alt="Active Sessions panel after the hunt: filter, blocked-only toggle, Kill column" width="720">

**Active Sessions under hunt input** — the text filter narrows to one sid,
whitespace restores all rows, Blocked-only shows the seeded chain
(85 blocked by 84 on `LCK_M_S`), a nonsense filter shows the empty state.
Confirm CANCEL keeps the session (DMV-verified), ACCEPT kills it.

<img src="screenshots/hunt-slowqueries-0xfilter.png" alt="Slow Queries panel with a 0x-prefixed hash filter chip" width="720">

**Slow Queries hash filter** — typing the DMV's hex form `0x802A818352575F51`
into the filter keeps exactly the seeded row (cc37a23: leading `0x` stripped
before matching).

<img src="screenshots/hunt-plan-drilldown.png" alt="Execution Plan panel opened by the slow-queries Plan button" width="720">

**Plan drill-down** — the row's Plan button opens the Execution Plan panel
with the operator tree (`Table Insert` → `Table Scan`, 383,805 rows) and the
baseline toolbar.

<img src="screenshots/hunt-capture-io.png" alt="Messages pane with captured SET STATISTICS IO/TIME lines" width="720">

**Statistics capture (R2.9)** — with the toolbar toggle on, the Messages pane
shows the server's IO/TIME output (`Attendance: scan 1, logical reads 6091,
physical reads 0`); toggling off removes it, and the choice persists per
connection.

## #74: the sliver-on-launch fix

User report on 1.1.1: a fresh launch rendered the whole UI as a 176×37 sliver
because the minimized window's tiny outer size had been persisted and restored
verbatim on the next start.

<img src="screenshots/sliver-111.png" alt="User screenshot: 1.1.1 launched as a 176x37 sliver" width="720">

**Before** — the saved geometry (`176×37`) was applied unconditionally.

<img src="screenshots/hunt-74-restored.png" alt="Fresh launch after the fix: window restored at default size at the saved position" width="720">

**After `85cc8d0`** — with the same tiny geometry seeded into the store, the
window restores at the default size at the saved position (OS rect 1312×818 at
300,100); `geometry::sanitize` rejects sub-minimum saved sizes, the geometry
handler skips persisting while minimized, and setup enforces a 320×200 minimum.

## R3.2 Object Explorer Details (F7)

The F7-style panel lists the selected tree node's children as a sortable,
filterable table (server root → databases, database → schemas, schema →
objects, table/view → columns), opened from the View menu or the command
palette. Double-clicking a row navigates the tree to that node.

<img src="screenshots/r3-2-details-root.png" alt="Object Details panel at the server root listing databases" width="720">

**Server root** — with no node selected the panel lists the online databases
(`TestDb`, `TestDb2`, `TestDb3`) with Name / Kind / Qualified name columns, a
client-side filter box, and Refresh.

<img src="screenshots/r3-2-details-filtered.png" alt="Object Details filtered to Attendance tables inside dbo" width="720">

**Filtered children** — inside `dbo` (193 objects) the filter `Attendance`
narrows to the four Attendance tables; the Name header shows the active sort
indicator.

<img src="screenshots/r3-2-details-table-children.png" alt="Object Details showing AttendanceTiming columns after double-click navigation" width="720">

**Navigation resets the filter (#77)** — double-clicking `AttendanceTiming`
clears the stale filter and lists its 17 columns (Name / Kind / Computed /
Definition / Default / Identity … / Type); the tree follows the selection
(`TestDb ▸ dbo ▸ AttendanceTiming` breadcrumb, row highlighted).

## R3.3 tree search & favorites

The tree search box (SSMS "Find in Object Explorer") filters every object in
the selected subtree at once and can pin objects to a per-connection Favorites
list that survives restarts.

<img src="screenshots/r3-3-search.png" alt="Tree search for Atten across the TestDb subtree" width="720">

**Tree search (R3.3)** — typing `Atten` in the search box lists every matching
object across the whole subtree with its qualified name (`dbo.Attendance`,
`dbo.AttendanceLog`, `dbo.AttendanceTiming`, …); clicking a result reveals and
selects it in the tree, and the star on each row pins it to Favorites.

<img src="screenshots/r3-3-favorites.png" alt="Tree with a pinned Favorites section" width="720">

**Favorites** — pinning a search hit adds a `FAVORITES` section to the tree
(here `Attendance`, starred); it is stored per connection, so it reloads on the
next launch, and unpinning removes it. The search box and results behave the
same whether or not Favorites are present.
