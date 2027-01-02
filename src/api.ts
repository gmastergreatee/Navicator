/**
 * Typed wrapper over the Tauri command layer (docs/architecture.md,
 * "Command layer"). Wire shapes mirror the Rust structs exactly — field
 * names are snake_case because serde keeps Rust field names by default.
 */

import { invoke } from "@tauri-apps/api/core";

// --- Engine-tagged connection config (mirrors driver/types.rs) ------------

export interface MssqlAuthSql {
  mode: "sql";
  user: string;
  password: string;
}

export interface MssqlAuthWindows {
  mode: "windows";
}

export type MssqlAuth = MssqlAuthSql | MssqlAuthWindows;

export interface MssqlTls {
  encrypt: boolean;
  trust_cert: boolean;
  ca_file: string | null;
}

export type Transport = { kind: "tcp" } | { kind: "named_pipe" };

export interface MssqlConfig {
  engine: "mssql";
  version: number;
  host: string;
  port: number | null;
  instance: string | null;
  database: string | null;
  auth: MssqlAuth;
  tls: MssqlTls;
  transport: Transport;
  query_timeout_secs: number | null;
  application_name: string;
}

export type ConnectionConfig = MssqlConfig;

export const CONFIG_SCHEMA_VERSION = 1;

// --- Storage wire types (mirrors storage/db.rs) ---------------------------

export interface ConnectionSummary {
  id: string;
  name: string;
  engine: string;
  host: string | null;
  port: number | null;
  database: string | null;
  user: string | null;
  auth_mode: string;
  tls: boolean;
  color: string | null;
  note: string | null;
  has_password: boolean;
  created_at: number;
  updated_at: number;
  /** Registered-server group membership (R3.1 #21); null = ungrouped. */
  group_id: string | null;
  config: ConnectionConfig;
}

export interface SaveConnectionRequest {
  /** null = create; otherwise update that id. */
  id: string | null;
  name: string;
  config: ConnectionConfig;
  /** null = keep the stored secret (SQL auth only). */
  password: string | null;
  color: string | null;
  note: string | null;
  /** Registered-server group membership (R3.1 #21); omitted/null = ungrouped
   *  (the backend defaults it, so callers may leave it out). */
  group_id?: string | null;
}

// --- R3.1 (#21): registered server groups -----------------------------------

export interface GroupSummary {
  id: string;
  name: string;
  sort_order: number;
  member_count: number;
  has_credentials: boolean;
  created_at: number;
  updated_at: number;
}

export interface SaveGroupRequest {
  /** null = create. */
  id: string | null;
  name: string;
}

/** The group's shared credential set (applied to SQL-auth members on
 *  batch connect). */
export interface GroupCredentials {
  user: string;
  password: string;
}

/** One member's outcome inside a batch connect. */
export interface GroupConnectOutcome {
  connection_id: string;
  name: string;
  ok: boolean;
  server_version: string | null;
  latency_ms: number | null;
  error: string | null;
}

export interface ConnectTest {
  server_version: string;
  latency_ms: number;
}

export interface Capabilities {
  sql_editor: boolean;
  catalog_browser: boolean;
  crud_grid: boolean;
  er_diagrams: boolean;
  transactions: boolean;
  bulk_import: boolean;
  batch_execution: boolean;
}

export interface EngineInfo {
  id: string;
  display_name: string;
  capabilities: Capabilities;
}

export interface UiMode {
  id: string;
  name: string;
  mode: unknown;
  version: number;
  created_at: number;
}

export interface SaveModeRequest {
  id: string | null;
  name: string;
  mode: unknown;
  version: number | null;
}

export interface SettingEntry {
  key: string;
  value: unknown;
}

// --- M2: schema browser wire types (mirrors driver/types.rs) ---------------

/** A generic tree node. `id` is opaque to the frontend (percent-encoded
 *  segments, regenerated on every expand); `kind` drives icon + dispatch. */
export interface TreeNode {
  id: string;
  /** Engine-defined category: database | schema | table | view |
   *  procedure | function | column | index | fk. */
  kind: string;
  label: string;
  /** Whether expanding this node should fetch children. */
  has_children: boolean;
  /** Engine-specific extras. For mssql column nodes: type, nullable,
   *  identity, identity_seed, identity_incr, computed, computed_definition,
   *  persisted, default. Index nodes: type_desc, is_unique, is_primary_key,
   *  is_unique_constraint, filter_definition, is_enforced, key_columns,
   *  included_columns. FK nodes: ref_schema, ref_table, parent_cols,
   *  ref_cols, delete_action, update_action. Table/view nodes:
   *  qualified_name. */
  meta: Record<string, unknown>;
}

// --- Commands --------------------------------------------------------------

export async function connectionsList(): Promise<ConnectionSummary[]> {
  return invoke<ConnectionSummary[]>("connections_list");
}

export async function connectionsSave(request: SaveConnectionRequest): Promise<ConnectionSummary> {
  return invoke<ConnectionSummary>("connections_save", { request });
}

export async function connectionsDelete(id: string): Promise<void> {
  await invoke<void>("connections_delete", { id });
}

/** GUI fix #40: persist the sidebar drag order; returns the reordered list. */
export async function connectionsReorder(ids: string[]): Promise<ConnectionSummary[]> {
  return invoke<ConnectionSummary[]>("connections_reorder", { ids });
}

export async function connectionsConnect(id: string): Promise<ConnectTest> {
  return invoke<ConnectTest>("connections_connect", { id });
}

/** Test a (possibly unsaved) form config without persisting it. */
export async function connectionsTestConfig(request: SaveConnectionRequest): Promise<ConnectTest> {
  return invoke<ConnectTest>("connections_test_config", { request });
}

// --- R3.1 (#21): registered server groups -----------------------------------

export async function groupsList(): Promise<GroupSummary[]> {
  return invoke<GroupSummary[]>("groups_list");
}

export async function groupsSave(request: SaveGroupRequest): Promise<GroupSummary> {
  return invoke<GroupSummary>("groups_save", { request });
}

export async function groupsDelete(id: string): Promise<void> {
  await invoke<void>("groups_delete", { id });
}

/** Move a connection into a group (id) or out of it (null). */
export async function groupsAssign(connectionId: string, groupId: string | null): Promise<void> {
  await invoke<void>("groups_assign", { connectionId, groupId });
}

export async function groupCredentialsGet(groupId: string): Promise<GroupCredentials | null> {
  return invoke<GroupCredentials | null>("group_credentials_get", { groupId });
}

export async function groupCredentialsSet(
  groupId: string,
  user: string,
  password: string,
): Promise<void> {
  await invoke<void>("group_credentials_set", { groupId, user, password });
}

export async function groupCredentialsDelete(groupId: string): Promise<void> {
  await invoke<void>("group_credentials_delete", { groupId });
}

/** Batch connect: test every member of the group sequentially. */
export async function groupsConnect(groupId: string): Promise<GroupConnectOutcome[]> {
  return invoke<GroupConnectOutcome[]>("groups_connect", { groupId });
}

// --- R3.3 (#23): tree search & favorites -------------------------------------

/** A pinned tree node (SSMS "Favorite"). Keyed by connection, not node label
 *  (two servers can share a database name); `label`/`kind` are denormalized
 *  copies so the favorites list renders without a tree load. */
export interface FavoriteEntry {
  id: string;
  connection_id: string;
  node_id: string;
  label: string;
  kind: string;
  /** Node extras (R3.3: `ancestors` for reveal-and-select); null when saved
   *  without any. Mirrors the Rust `serde_json::Value` (object or null). */
  meta: Record<string, unknown> | null;
  sort_order: number;
  created_at: number;
  updated_at: number;
}

/** Pin a node. An existing pin for the same (connection, node) is updated
 *  in place — re-pinning never duplicates. */
export interface SaveFavoriteRequest {
  id: string | null;
  connection_id: string;
  node_id: string;
  label: string;
  kind: string;
  /** Node extras; null stores SQL NULL. */
  meta: Record<string, unknown> | null;
}

export async function favoritesList(connectionId: string): Promise<FavoriteEntry[]> {
  return invoke<FavoriteEntry[]>("favorites_list", { connectionId });
}

export async function favoritesSave(request: SaveFavoriteRequest): Promise<FavoriteEntry> {
  return invoke<FavoriteEntry>("favorites_save", { request });
}

export async function favoritesDelete(id: string): Promise<void> {
  await invoke<void>("favorites_delete", { id });
}

export async function enginesList(): Promise<EngineInfo[]> {
  return invoke<EngineInfo[]>("engines_list");
}

export async function settingsGet(key: string): Promise<unknown | null> {
  return invoke<unknown | null>("settings_get", { key });
}

export async function settingsSet(key: string, value: unknown): Promise<void> {
  await invoke<void>("settings_set", { key, value });
}

export async function settingsDelete(key: string): Promise<void> {
  await invoke<void>("settings_delete", { key });
}

export async function settingsList(): Promise<SettingEntry[]> {
  return invoke<SettingEntry[]>("settings_list");
}

export async function modesList(): Promise<UiMode[]> {
  return invoke<UiMode[]>("modes_list");
}

export async function modesSave(request: SaveModeRequest): Promise<UiMode> {
  return invoke<UiMode>("modes_save", { request });
}

export async function modesDelete(id: string): Promise<void> {
  await invoke<void>("modes_delete", { id });
}

// --- M2: schema browser commands -------------------------------------------

/** Open (or reuse) the pooled session for a saved connection. One session
 *  per connection is shared by every browse/DDL command until closed. */
export async function openConnection(id: string): Promise<void> {
  await invoke<void>("connection_open", { id });
}

/** #169 liveness probe for the pooled session `id`. `Ok` iff the session
 *  answers a ping; a dead (or unknown) session is discarded backend-side, so
 *  the next `openConnection` builds a replacement. */
export async function pingConnection(id: string): Promise<void> {
  await invoke<void>("connection_ping", { id });
}

/** Close the pooled session for `id`. Idempotent — closing an unknown or
 *  already-closed id is a no-op. */
export async function closeConnection(id: string): Promise<void> {
  await invoke<void>("connection_close", { id });
}

/** Children of `parent` on connection `id`'s pooled session. An empty
 *  `parent` is the tree root (online databases). Tauri v2 converts the Rust
 *  `include_system` arg to camelCase on the JS side. */
export async function browseCatalog(
  id: string,
  parent: string,
  includeSystem: boolean,
): Promise<TreeNode[]> {
  return invoke<TreeNode[]>("catalog_browse", { id, parent, includeSystem });
}

/** R3.3 (#23): search connection `id`'s catalog for nodes whose name
 *  contains `pattern` (case-insensitive substring). Hits carry the same
 *  deterministic node ids `catalog_browse` produces, so the tree can reveal
 *  and select them. Column hits carry `meta.parent_kind` (`table`/`view`). */
export async function catalogSearch(
  id: string,
  pattern: string,
  includeSystem: boolean,
): Promise<TreeNode[]> {
  return invoke<TreeNode[]>("catalog_search", { id, pattern, includeSystem });
}

/** DDL text for one node (its opaque id string). */
export async function objectDdl(id: string, node: string): Promise<string> {
  return invoke<string>("object_ddl", { id, node });
}

// --- M6: ER diagram wire types (mirrors driver/types.rs Diagram*) ----------

export interface DiagramColumn {
  name: string;
  /** Engine-native type name (display-only), e.g. `int`, `nvarchar`. */
  type_tag: string;
  nullable: boolean;
  /** Part of the table's primary key. */
  is_pk: boolean;
}

/** One table card. `id` is schema-qualified (`schema.name`) and doubles as
 *  the React Flow node id — opaque, unique per database. */
export interface DiagramTable {
  id: string;
  schema: string;
  name: string;
  /** Engine column order (matches `SELECT *`). */
  columns: DiagramColumn[];
}

/** One foreign-key relation. `from`/`to` are table ids — the CHILD card and
 *  the PARENT card. Column pairs stay parallel in constraint order. Actions
 *  are DDL text (`CASCADE`, `SET NULL`, …); empty string = NO_ACTION. */
export interface DiagramEdge {
  /** Schema-qualified constraint name (`schema.fk_name`). */
  id: string;
  name: string;
  from: string;
  to: string;
  from_cols: string[];
  to_cols: string[];
  delete_action: string;
  update_action: string;
}

/** A whole database's ER graph: every user table and every FK between them. */
export interface DiagramGraph {
  tables: DiagramTable[];
  edges: DiagramEdge[];
}

/** M6 Stage B: the whole database's ER graph on connection `id`'s pooled
 *  session. Engines without graph support reject with a Config error. */
export async function diagramGraph(id: string, database: string): Promise<DiagramGraph> {
  return invoke<DiagramGraph>("diagram_graph", { id, database });
}

// --- M3: SQL editor wire types (mirrors editor/*.rs + driver/types.rs) -----

export interface ColumnMeta {
  name: string;
  /** Engine-native type name (e.g. `NVarchar`, `Intn`). Display-only. */
  type_tag: string;
}

/** Autocomplete suggestion. `kind` is an engine-defined category string
 *  (`database` | `schema` | `table` | `view` | `procedure` | `function` |
 *  `column`); `owner` (schema-qualified) exists ONLY for columns. */
export interface CompletionItem {
  label: string;
  kind: string;
  owner: string | null;
  detail: string | null;
}

export type BatchStatus = "ok" | "error" | "cancelled";

/** One execution slot's outcome (`GO n` repeats each get their own slot). */
export interface BatchOutcome {
  index: number;
  sql: string;
  status: BatchStatus;
  error: string | null;
  duration_ms: number;
  row_count: number;
  result_ids: string[];
  message: string | null;
  /** R2.9: parsed SET STATISTICS IO/TIME for this batch when the run was
   *  launched with capture on; null otherwise. */
  stats: ClientStats | null;
}

export interface RunOutcome {
  outcomes: BatchOutcome[];
  /** True when a cancel/timeout discarded the editor session mid-run. */
  connection_discarded: boolean;
}

/** Progress event ("editor-progress") — emitted before each batch starts.
 *  The run id arrives with the FIRST event and enables `editorCancel`. */
export interface RunProgress {
  connection_id: string;
  run_id: string;
  batch_index: number;
  batch_count: number;
  elapsed_ms: number;
}

/** One virtualization window of a stored result set. */
export interface ResultPage {
  columns: ColumnMeta[];
  rows: unknown[][];
  offset: number;
  limit: number;
  total_rows: number;
}

// --- M4: CRUD grid wire types (mirrors driver/types.rs) ----------------------

/** Edit metadata for one column of a grid target. */
export interface GridColumn {
  name: string;
  /** Engine-native type name, display only. */
  type_tag: string;
  nullable: boolean;
  /** Engine generates the value on insert (identity/autoincrement). */
  identity: boolean;
  /** Derived from other columns — cannot be written directly. */
  computed: boolean;
  /** Engine default expression verbatim, or null when none. UI hint only. */
  default: string | null;
}

/** Sort direction (wire mirror of driver::SortDirection). */
export type SortDirection = "asc" | "desc";

/** M4 Stage F: a client-requested server-side sort. `column` is matched
 *  case-insensitively against the engine catalog; an unknown column or an
 *  unsortable type is a Config error surfaced verbatim by `tableOpen`. */
export interface GridSort {
  column: string;
  direction: SortDirection;
}

export interface GridMeta {
  /** Columns in engine order — the same order SELECT * returns. */
  columns: GridColumn[];
  /** Indices into `columns` forming the row key, in key order. Empty when no
   *  key exists (rows are not addressable by a subset of columns). */
  key_columns: number[];
  /** Engine-provided reason the target cannot be edited as-is; null when
   *  editing is allowed subject to per-column flags. */
  read_only_reason: string | null;
}

/** One page of grid rows plus what the UI needs to render it honestly. */
export interface GridPageData {
  columns: ColumnMeta[];
  /** Rows of JSON values, one inner array per row, in column order. */
  rows: unknown[][];
  /** Total row count when known; null = unknown (UI hides the count). */
  total_rows: number | null;
  /** Display-only caveat for this page; null when nothing to warn about. */
  warning: string | null;
}

export interface GridOpenResult {
  meta: GridMeta;
  page: GridPageData;
}

/** Cell pairs are `[name, value]` arrays (serde_json has no preserve_order —
 *  order lives in the array). Values follow serde_json scalars: binary as hex
 *  string, numeric as full-precision string. */
export type GridChange =
  | { op: "update"; original: [string, unknown][]; changed: [string, unknown][] }
  | { op: "insert"; cells: [string, unknown][] }
  | { op: "delete"; original: [string, unknown][] };

export interface GridSaveResult {
  /** True when every change committed; false = a conflict rolled back ALL. */
  committed: boolean;
  /** 0-based indices into the request's changes array that conflicted. */
  conflict_indices: number[];
  /** Identity values for inserted rows, paired with their change index. */
  inserted_ids: [number, unknown][];
}

// --- M3 Stage C: editor tab persistence (mirrors storage/db.rs) ------------

/** Monaco cursor position. Lines/columns are 1-based; stored verbatim. */
export interface EditorCursor {
  line: number;
  col: number;
}

/** Persisted selection, both ends inclusive (as Monaco reports them). */
export interface EditorSelection {
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
}

export interface EditorTab {
  id: string;
  connection_id: string;
  name: string;
  sql_text: string;
  cursor: EditorCursor;
  /** null = no selection was persisted. */
  selection: EditorSelection | null;
  /** scrollTop in pixels; null = never persisted. */
  scroll_top: number | null;
  created_at: number;
  updated_at: number;
}

export interface SaveEditorTabRequest {
  /** null = create (backend generates a uuid v4); otherwise update that id. */
  id: string | null;
  connection_id: string;
  name: string;
  sql_text: string;
  /** Omitted cursor defaults to (0,0). */
  cursor: EditorCursor | null;
  selection: EditorSelection | null;
  scroll_top: number | null;
}

// --- M3 commands -------------------------------------------------------------

/** Run a T-SQL script as GO-separated batches on the connection's DEDICATED
 *  editor session. Awaits the full run; progress arrives via the
 *  "editor-progress" event (listen with `onProgress` from @tauri-apps/api).
 *
 *  `statementLine` (M3 Stage F, optional): a 1-based editor line for
 *  statement-at-caret runs — only the batch whose recorded span contains it
 *  executes; null/omitted runs every batch.
 *
 *  `captureStatistics` (R2.9): when true every executed batch runs wrapped in
 *  SET STATISTICS IO/TIME and the captured counters land on each outcome's
 *  `stats` (Messages renders them). */
export async function editorRun(
  connectionId: string,
  sql: string,
  database: string | null,
  statementLine: number | null = null,
  captureStatistics = false,
): Promise<RunOutcome> {
  return invoke<RunOutcome>("editor_run", {
    connectionId,
    sql,
    database,
    statementLine,
    captureStatistics,
  });
}

/** Signal one in-flight run to cancel. Unknown/finished ids reject — treat a
 *  rejection as "already done". */
export async function editorCancel(runId: string): Promise<void> {
  await invoke<void>("editor_cancel", { runId });
}

/** R2.1: one operator of an estimated execution plan (mirrors the Rust
 *  `PlanNode` in src-tauri/src/plan.rs — snake_case wire names). `cost`/
 *  `rows` are optimizer estimates; null when the engine reported nothing. */
export interface PlanNode {
  operator: string;
  logical_op: string | null;
  cost: number | null;
  rows: number | null;
  node_id: string | null;
  parallel: boolean | null;
  children: PlanNode[];
}

/** R2.1: the ESTIMATED plan for a T-SQL script — runs SET SHOWPLAN_XML on
 *  the connection's editor session and returns the parsed operator forest
 *  (one root per statement plan). Rejects with the backend's error string
 *  (malformed plan XML, no plan for the script, …). */
export async function executionPlan(
  connectionId: string,
  sql: string,
  database: string | null,
): Promise<PlanNode[]> {
  return invoke<PlanNode[]>("execution_plan", { connectionId, sql, database });
}

/** R2.2: one operator's live rows-in-flight from sys.dm_exec_query_profiles
 *  (mirrors the Rust `LiveNodeStat` in src-tauri/src/live.rs — snake_case wire
 *  names). `node_id` correlates with the estimated plan's `PlanNode.node_id`;
 *  rows exist only while the query executes. */
export interface LiveNodeStat {
  node_id: number;
  operator: string;
  row_count: number;
}

/** R2.2: poll the live rows-in-flight of the connection's in-flight editor
 *  batch. Stateless request/response; resolves to [] when no editor session
 *  is open or its spid is unknown. Rejects with the backend's error string
 *  (e.g. missing VIEW SERVER STATE) — callers hide the overlay. */
export async function liveStats(connectionId: string): Promise<LiveNodeStat[]> {
  return invoke<LiveNodeStat[]>("live_stats", { connectionId });
}

/** R1.6: one parsed SET STATISTICS IO line (Ctrl+Alt+Z "Client Statistics"). */
export interface TableIo {
  table: string;
  scan_count: number;
  logical_reads: number;
  physical_reads: number;
}

/** R1.6: client-statistics output for one script run. `messages` always
 *  carries the raw captured server lines; `io`/`times` are best-effort
 *  structured extracts (empty when the wording doesn't match). */
export interface ClientStats {
  messages: string[];
  io: TableIo[];
  times: string[];
}

/** R1.6: SET STATISTICS IO/TIME output for an editor script — the backend
 *  wraps each GO batch in the flag pair and captures the server messages. */
export async function clientStatistics(
  connectionId: string,
  sql: string,
  database: string | null,
): Promise<ClientStats> {
  return invoke<ClientStats>("client_statistics", { connectionId, sql, database });
}

/** One page of a stored result set (the grid's virtualized window). */
export async function queryPage(
  resultId: string,
  offset: number,
  limit: number,
): Promise<ResultPage> {
  return invoke<ResultPage>("query_page", { resultId, offset, limit });
}

/** Fix #15: sort a stored result set in memory by `column` (header click).
 *  `direction` picks the order; NULLs sort first on asc, last on desc. */
export async function sortResult(
  resultId: string,
  column: string,
  direction: SortDirection,
): Promise<number> {
  return invoke<number>("result_sort", { resultId, column, direction });
}

/** Fix #15: restore a sorted result set's original row order (idempotent). */
export async function unsortResult(resultId: string): Promise<number> {
  return invoke<number>("result_unsort", { resultId });
}

// --- M7: CSV export options (mirrors editor/csv.rs CsvOptions) --------------

/** Output encoding for the CSV writer (wire mirror of `CsvEncoding`). */
export type CsvEncoding = "utf8" | "win1252";

/** Line terminator style (wire mirror of `LineEnding`). */
export type CsvLineEnding = "crlf" | "lf";

/** Date re-shaping for temporal-looking strings (wire mirror of `DateFormat`). */
export type CsvDateFormat = "iso" | "dmy_slash" | "dmy_dash";

/** Full CSV export configuration. Every field has a backend default, so the
 *  dialog always sends a complete object — never rely on serde defaults. */
export interface CsvOptions {
  /** Single-character field delimiter, `,` by default. */
  delimiter: string;
  /** Single-character quote character, `"` by default. */
  quote: string;
  /** Write the header row from column metadata. */
  header: boolean;
  /** Text written for NULL cells (empty string by default). */
  null_repr: string;
  /** Output encoding. */
  encoding: CsvEncoding;
  /** Line terminator. */
  line_ending: CsvLineEnding;
  /** Date layout for temporal-looking fields. */
  date_format: CsvDateFormat;
}

/** RFC 4180 defaults — what the backend writes when opts is omitted. */
export function defaultCsvOptions(): CsvOptions {
  return {
    delimiter: ",",
    quote: '"',
    header: true,
    null_repr: "",
    encoding: "utf8",
    line_ending: "crlf",
    date_format: "iso",
  };
}

/** Export one stored result set as CSV to `path` under `opts`; returns rows
 *  written. The path comes from the frontend save dialog (M3 Stage D). */
export async function resultExportCsv(
  resultId: string,
  path: string,
  opts: CsvOptions,
): Promise<number> {
  return invoke<number>("result_export_csv", { resultId, path, opts });
}

/** R1.4 file output mode: one stored result set written straight into
 *  `<app data>/results/<timestamp>-set<N>.csv` (no save dialog). */
export interface AppDataExport {
  path: string;
  rows: number;
}

export async function resultExportAppData(
  resultId: string,
  setNumber: number,
): Promise<AppDataExport> {
  return invoke<AppDataExport>("result_export_app_data", { resultId, setNumber });
}

// --- M7 Stage D: CSV import wire types (mirrors editor/importcsv.rs +
//     commands.rs ImportColumnMap/ImportReport/ImportProgress) ---------------

/** Import configuration. `delimiter: null` means "sniff"; every other field
 *  mirrors the Rust `ImportOptions` defaults (see defaultImportOptions). */
export interface ImportOptions {
  /** Explicit field delimiter; null/omitted = auto-detect. */
  delimiter: string | null;
  /** Quote character (default `"`). */
  quote: string;
  /** File encoding. */
  encoding: CsvEncoding;
  /** Unquoted field text that means NULL (default empty string). */
  null_repr: string;
  /** Leading records consumed as header (default 1; 0 = no header). */
  header_rows: number;
  /** Rows per database chunk (default 5000). */
  batch_size: number;
  /** Stop at the first failing chunk (true) vs skip and continue (false). */
  rollback_on_error: boolean;
}

/** RFC-default import configuration — mirrors `ImportOptions::default`. */
export function defaultImportOptions(): ImportOptions {
  return {
    delimiter: null,
    quote: '"',
    encoding: "utf8",
    null_repr: "",
    header_rows: 1,
    batch_size: 5000,
    rollback_on_error: true,
  };
}

/** One CSV column in the preview: 0-based file index, display name and the
 *  guessed type (`int` | `decimal` | `float` | `bool` | `datetime` | `guid` |
 *  `string`). */
export interface PreviewColumn {
  index: number;
  name: string;
  guess: string;
}

/** Step-1 payload: detected layout plus a sample of data rows. */
export interface ImportPreview {
  /** Delimiter actually used (sniffed when the request left it open). */
  delimiter: string;
  /** Header row texts, or null when `header_rows` is 0. */
  header: string[] | null;
  columns: PreviewColumn[];
  /** Up to 50 data rows (post-header), JSON values. */
  rows: unknown[][];
  /** Total data-row count (records minus header rows). */
  data_rows: number;
}

/** One CSV-column -> table-column mapping decision. Unmapped CSV columns are
 *  simply absent; duplicate `csv_index` entries are superseded by their last
 *  occurrence (backend rule). */
export interface ImportColumnMap {
  /** 0-based index of the CSV column in the file. */
  csv_index: number;
  /** Target table column name (validated by the engine on save). */
  column: string;
}

/** Final report of one import run. */
export interface ImportReport {
  inserted: number;
  failed: number;
  batches_committed: number;
  batches_failed: number;
  /** True when a cancel stopped the run mid-file. */
  cancelled: boolean;
  elapsed_ms: number;
  /** First few batch error texts (capped at 5). */
  errors: string[];
}

/** Progress event ("import-progress"), emitted after each committed/failed
 *  batch. The import id arrives with the FIRST event and enables
 *  `importCancel`. */
export interface ImportProgress {
  import_id: string;
  connection_id: string;
  rows_done: number;
  total_rows: number;
  batch: number;
  elapsed_ms: number;
  eta_ms: number;
}

/** Read + decode + sniff + preview one CSV file. `opts.delimiter: null`
 *  sniffs. Pure filesystem + parse: no database, no state. */
export async function importPreview(path: string, opts: ImportOptions): Promise<ImportPreview> {
  return invoke<ImportPreview>("import_preview", { path, opts });
}

/** Signal one in-flight import to cancel. Unknown/finished ids reject — treat
 *  a rejection as "already done". */
export async function importCancel(importId: string): Promise<void> {
  await invoke<void>("import_cancel", { importId });
}

/** Execute the import: map every row onto the target node through `mapping`
 *  and insert in chunks (one transaction per batch). Progress arrives via the
 *  "import-progress" event; returns the final report. */
export async function importExecute(
  connectionId: string,
  node: string,
  path: string,
  opts: ImportOptions,
  mapping: ImportColumnMap[],
): Promise<ImportReport> {
  return invoke<ImportReport>("import_execute", { id: connectionId, node, path, opts, mapping });
}

/** Autocomplete metadata: databases when `database` is null, otherwise that
 *  database's schemas + objects + table/view columns. Runs on the pooled
 *  BROWSE session so completions never stall behind a long editor run. */
export async function completionContext(
  id: string,
  database: string | null,
): Promise<CompletionItem[]> {
  return invoke<CompletionItem[]>("completion_context", { id, database });
}

// --- M3 Stage C: editor tab commands -----------------------------------------

/** All persisted tabs for a connection, oldest first. */
export async function editorTabsList(connectionId: string): Promise<EditorTab[]> {
  return invoke<EditorTab[]>("editor_tabs_list", { connectionId });
}

/** Create-or-update one tab; returns the stored row (authoritative ids and
 *  timestamps). */
export async function editorTabSave(request: SaveEditorTabRequest): Promise<EditorTab> {
  return invoke<EditorTab>("editor_tab_save", { request });
}

/** Delete one tab. Idempotent — unknown ids are a no-op. */
export async function editorTabDelete(id: string): Promise<void> {
  await invoke<void>("editor_tab_delete", { id });
}

// --- M8 Stage B: history & snippets -------------------------------------------

/** One recorded statement execution (mirrors storage/db.rs HistoryRecord).
 *  `started_at` is unix seconds; `status` is "ok" | "error" | "cancelled". */
export interface HistoryRecord {
  id: number;
  connection_id: string;
  database: string | null;
  sql: string;
  started_at: number;
  duration_ms: number;
  row_count: number;
  status: string;
}

/** A saved SQL snippet; `tags` round-trip as a JSON array string in SQLite. */
export interface Snippet {
  id: string;
  title: string;
  sql: string;
  tags: string[];
  created_at: number;
}

/** Create-or-update request. `id: null` = create (backend assigns a uuid);
 *  `tags: null` resets to empty on update. */
export interface SaveSnippetRequest {
  id: string | null;
  title: string;
  sql: string;
  tags: string[] | null;
}

/** Newest-first history page. Blank connection/search filters are ignored;
 *  `limit` defaults to 200 server-side and is capped at 5000. */
export async function historyList(opts: {
  connectionId?: string | null;
  search?: string | null;
  limit?: number;
}): Promise<HistoryRecord[]> {
  return invoke<HistoryRecord[]>("history_list", {
    connectionId: opts.connectionId ?? null,
    search: opts.search ?? null,
    limit: opts.limit ?? null,
  });
}

/** Delete one history row. Idempotent — unknown ids are a no-op. */
export async function historyDelete(id: number): Promise<void> {
  await invoke<void>("history_delete", { id });
}

/** Delete history; `connectionId` scopes the wipe, null = everything.
 *  Returns the number of deleted rows. */
export async function historyClear(connectionId?: string | null): Promise<number> {
  return invoke<number>("history_clear", { connectionId: connectionId ?? null });
}

/** All snippets, oldest first. */
export async function snippetsList(): Promise<Snippet[]> {
  return invoke<Snippet[]>("snippets_list");
}

/** Create-or-update one snippet; returns the stored row (authoritative id
 *  and created_at). Empty titles are rejected by the backend. */
export async function snippetSave(request: SaveSnippetRequest): Promise<Snippet> {
  return invoke<Snippet>("snippet_save", { request });
}

/** Delete one snippet. Idempotent — unknown ids are a no-op. */
export async function snippetDelete(id: string): Promise<void> {
  await invoke<void>("snippet_delete", { id });
}

/** M8 Stage B: write all snippets as JSON to `path`; returns the count. */
export async function snippetsExport(path: string): Promise<number> {
  return invoke<number>("snippets_export", { path });
}

/** M8 Stage B: create snippets from a JSON file at `path`; returns the count. */
export async function snippetsImport(path: string): Promise<number> {
  return invoke<number>("snippets_import", { path });
}

// --- SSMS parity: File > Open / Save file (.sql round-trip) -------------------

/** Read a text file (SQL script) from disk; errors carry the path. */
export async function readTextFile(path: string): Promise<string> {
  return invoke<string>("read_text_file", { path });
}

/** Write a text file (SQL script) to disk, creating or overwriting it. */
export async function writeTextFile(path: string, contents: string): Promise<void> {
  await invoke<void>("write_text_file", { path, contents });
}

/** Fix #34: whether a path exists on disk — backs the overwrite confirm. */
export async function fileExists(path: string): Promise<boolean> {
  return invoke<boolean>("file_exists", { path });
}

// --- M8 Stage C: in-memory query log ------------------------------------------

/** Column metadata for a snapshot's first result set (mirrors ColumnMeta). */
export interface LogColumn {
  name: string;
  type_tag: string;
}

/** Size-capped snapshot of the first result set of one logged statement.
 *  `rows` is capped (first 10 rows / 64KB whichever bites first); `total_rows`
 *  always preserves the full count. */
export interface LogSnapshot {
  columns: LogColumn[];
  rows: (string | number | null)[][];
  total_rows: number;
  truncated: boolean;
}

/** One entry of the process-wide query log (GUI fix #13: persisted to the
 *  app's SQLite store, survives restarts). `status` is "ok" | "error";
 *  `category` is "editor" | "grid" | "internal". */
export interface QueryLogEntry {
  seq: number;
  at_ms: number;
  connection_id: string;
  database: string | null;
  category: string;
  sql: string;
  duration_ms: number;
  status: string;
  error: string | null;
  snapshot: LogSnapshot | null;
}

/** Newest-first page of the query log. `category` filters by wire tag;
 *  `search` is a case-insensitive substring over statement text; `limit`
 *  defaults to 200 server-side, 0 = everything held. */
export async function queryLogList(opts: {
  category?: string | null;
  search?: string | null;
  limit?: number;
}): Promise<QueryLogEntry[]> {
  return invoke<QueryLogEntry[]>("query_log_list", {
    category: opts.category ?? null,
    search: opts.search ?? null,
    limit: opts.limit ?? null,
  });
}

/** Drop every query-log entry; returns how many were removed. */
export async function queryLogClear(): Promise<number> {
  return invoke<number>("query_log_clear");
}

// --- R2.4: Query Store ------------------------------------------------------

/** Query Store state for one database (mirrors querystore.rs QsStatus). */
export interface QsStatus {
  enabled: boolean;
  state: string;
  capture_mode: string;
  storage_used_mb: number;
  storage_max_mb: number;
  interval_minutes: number;
}

/** One aggregated top-resource-query row (mirrors QsQueryStat). */
export interface QsQueryStat {
  query_id: number;
  query_text: string;
  executions: number;
  avg_duration_us: number;
  total_duration_us: number;
  avg_cpu_us: number;
  avg_logical_reads: number;
  last_execution: string | null;
}

/** Latest-interval-vs-baseline regression (mirrors QsRegression). */
export interface QsRegression {
  query_id: number;
  query_text: string;
  baseline_avg_us: number;
  latest_avg_us: number;
  ratio: number;
  interval: string;
}

/** One plan row (mirrors QsPlan). */
export interface QsPlan {
  plan_id: number;
  query_id: number;
  query_text: string;
  forced: boolean;
  forcing_type: string;
  force_failure_count: number;
  force_failure_reason: string;
  plan_hash: string;
  executions: number;
  avg_duration_us: number;
}

export async function queryStoreStatus(
  connectionId: string,
  database: string | null,
): Promise<QsStatus> {
  return invoke<QsStatus>("query_store_status", { connectionId, database });
}

export async function queryStoreSetEnabled(
  connectionId: string,
  database: string | null,
  enabled: boolean,
): Promise<QsStatus> {
  return invoke<QsStatus>("query_store_set_enabled", { connectionId, database, enabled });
}

export async function queryStoreTopQueries(
  connectionId: string,
  database: string | null,
  top?: number,
): Promise<QsQueryStat[]> {
  return invoke<QsQueryStat[]>("query_store_top_queries", {
    connectionId,
    database,
    top: top ?? null,
  });
}

export async function queryStoreRegressions(
  connectionId: string,
  database: string | null,
  threshold?: number,
): Promise<QsRegression[]> {
  return invoke<QsRegression[]>("query_store_regressions", {
    connectionId,
    database,
    threshold: threshold ?? null,
  });
}

export async function queryStorePlans(
  connectionId: string,
  database: string | null,
  queryId?: number | null,
  forcedOnly?: boolean,
): Promise<QsPlan[]> {
  return invoke<QsPlan[]>("query_store_plans", {
    connectionId,
    database,
    queryId: queryId ?? null,
    forcedOnly: forcedOnly ?? null,
  });
}

export async function queryStoreForcePlan(
  connectionId: string,
  database: string | null,
  queryId: number,
  planId: number,
): Promise<void> {
  return invoke<void>("query_store_force_plan", { connectionId, database, queryId, planId });
}

export async function queryStoreUnforcePlan(
  connectionId: string,
  database: string | null,
  queryId: number,
  planId: number,
): Promise<void> {
  return invoke<void>("query_store_unforce_plan", { connectionId, database, queryId, planId });
}

/** One index row (mirrors src-tauri `IxInfo`): metadata + definition + usage. */
export interface IxInfo {
  table: string;
  name: string;
  /** `type_desc` — HEAP / CLUSTERED / NONCLUSTERED / … */
  type_desc: string;
  unique: boolean;
  is_primary_key: boolean;
  is_unique_constraint: boolean;
  /** 0 = the server default (no explicit fill factor). */
  fill_factor: number;
  has_filter: boolean;
  filter_definition: string;
  /** Key columns, comma-joined in key_ordinal order. */
  key_columns: string;
  /** Include columns, comma-joined. */
  include_columns: string;
  /** `sys.dm_db_index_usage_stats` counters (0 when never used / after reset). */
  seeks: number;
  scans: number;
  lookups: number;
  updates: number;
  /** Style-121 string of the latest user seek/scan/lookup/update; null = never used. */
  last_usage: string | null;
}

/** One index creation request (mirrors src-tauri `IxCreateReq`). `key_columns`
 *  entries may carry a trailing ASC/DESC; `filter` is the raw WHERE predicate. */
export interface IxCreateReq {
  table: string;
  name: string;
  unique: boolean;
  key_columns: string[];
  include_columns: string[];
  filter: string | null;
  fill_factor: number | null;
}

export async function indexesList(
  connectionId: string,
  database: string | null,
): Promise<IxInfo[]> {
  return invoke<IxInfo[]>("indexes_list", { connectionId, database });
}

export async function indexesCreate(
  connectionId: string,
  database: string | null,
  req: IxCreateReq,
): Promise<void> {
  return invoke<void>("indexes_create", { connectionId, database, req });
}

/** Edit = drop `oldName` and recreate as `req` (one batch). */
export async function indexesEdit(
  connectionId: string,
  database: string | null,
  oldName: string,
  req: IxCreateReq,
): Promise<void> {
  return invoke<void>("indexes_edit", { connectionId, database, oldName, req });
}

export async function indexesRebuild(
  connectionId: string,
  database: string | null,
  table: string,
  index: string,
  fillFactor?: number | null,
): Promise<void> {
  return invoke<void>("indexes_rebuild", {
    connectionId,
    database,
    table,
    index,
    fillFactor: fillFactor ?? null,
  });
}

export async function indexesReorganize(
  connectionId: string,
  database: string | null,
  table: string,
  index: string,
): Promise<void> {
  return invoke<void>("indexes_reorganize", { connectionId, database, table, index });
}

export async function indexesDrop(
  connectionId: string,
  database: string | null,
  table: string,
  index: string,
): Promise<void> {
  return invoke<void>("indexes_drop", { connectionId, database, table, index });
}

/** One statistics row (mirrors src-tauri `StatsInfo`): metadata, statistic
 *  columns and the `sys.dm_db_stats_properties` history counters. */
export interface StatsInfo {
  table: string;
  name: string;
  auto_created: boolean;
  user_created: boolean;
  /** Auto-update disabled for this statistic (`sys.stats.no_recompute`). */
  no_recompute: boolean;
  has_filter: boolean;
  /** `filter_definition` (empty when unfiltered). */
  filter_definition: string;
  /** Statistic columns, comma-joined in `stats_column_id` order. */
  columns: string;
  /** Style-121 string of the last update; null = never updated. */
  last_updated: string | null;
  rows: number;
  rows_sampled: number;
  steps: number;
  modification_counter: number;
}

/** One statistics creation request (mirrors src-tauri `StatsCreateReq`).
 *  `filter` is the raw WHERE predicate; sampling is `fullscan` OR
 *  `sample_percent` (1-100), never both. */
export interface StatsCreateReq {
  table: string;
  name: string;
  columns: string[];
  filter: string | null;
  fullscan: boolean;
  sample_percent: number | null;
}

/** One statistics update request. `no_recompute` toggles the auto-update flag
 *  (set via `WITH NORECOMPUTE`; cleared by a plain update). */
export interface StatsUpdateReq {
  fullscan: boolean;
  sample_percent: number | null;
  no_recompute: boolean;
}

export async function statsList(
  connectionId: string,
  database: string | null,
): Promise<StatsInfo[]> {
  return invoke<StatsInfo[]>("stats_list", { connectionId, database });
}

export async function statsCreate(
  connectionId: string,
  database: string | null,
  req: StatsCreateReq,
): Promise<void> {
  return invoke<void>("stats_create", { connectionId, database, req });
}

/** Refresh one statistic: fullscan / sample sampling, plus the NORECOMPUTE
 *  flag toggle (set with `WITH NORECOMPUTE`; cleared by a plain update). */
export async function statsUpdate(
  connectionId: string,
  database: string | null,
  table: string,
  stats: string,
  req: StatsUpdateReq,
): Promise<void> {
  return invoke<void>("stats_update", { connectionId, database, table, stats, req });
}

/** Drop one (standalone) statistic. Statistics named after an index fail
 *  server-side with Msg 3739 and surface as-is. */
export async function statsDrop(
  connectionId: string,
  database: string | null,
  table: string,
  stats: string,
): Promise<void> {
  return invoke<void>("stats_drop", { connectionId, database, table, stats });
}

// --- R2.7: Database tuning advisor (issue #17) --------------------------------

/** One missing-index suggestion (mirrors src-tauri `TuningSuggestion`): the
 *  table, the DMV-observed key columns (equality leads, inequality follows),
 *  the included (covering) columns and the usage stats that justify it. */
export interface TuningSuggestion {
  table: string;
  equality: string[];
  inequality: string[];
  included: string[];
  /** `avg_user_impact` percent — the expected improvement of applying it. */
  impact: number;
  user_seeks: number;
  user_scans: number;
  /** The statement text that produced the suggestion. */
  statement: string;
}

/** Apply request (mirrors src-tauri `TuningApplyReq`): create the index the
 *  DMV suggests — equality columns lead the key, inequality follows,
 *  `included` becomes the INCLUDE list. The DMV carries no uniqueness flag,
 *  so applied indexes are always non-unique. */
export interface TuningApplyReq {
  table: string;
  equality: string[];
  inequality: string[];
  included: string[];
}

/** Every missing-index suggestion in the target database, ranked by expected
 *  impact (avg_user_impact desc) — the SSMS Database Optimization ranking. */
export async function tuningList(
  connectionId: string,
  database: string | null,
): Promise<TuningSuggestion[]> {
  return invoke<TuningSuggestion[]>("tuning_list", { connectionId, database });
}

/** Apply one suggestion: create the index it recommends. */
export async function tuningApply(
  connectionId: string,
  database: string | null,
  req: TuningApplyReq,
): Promise<void> {
  return invoke<void>("tuning_apply", { connectionId, database, req });
}

// --- R2.8: Active session monitor (issue #18) --------------------------------

/** One active session (mirrors src-tauri `SessionRow`): identity columns from
 *  the sessions DMV plus request metrics (null when the session is sleeping —
 *  no request row). */
export interface SessionRow {
  session_id: number;
  login_name: string;
  host_name: string;
  program_name: string;
  /** Database name resolved by the server (DB_NAME(database_id)). */
  database: string;
  status: string;
  /** Blocker session id; null = not blocked. */
  blocker: number | null;
  wait_type: string | null;
  wait_time_ms: number | null;
  cpu_ms: number | null;
  logical_reads: number | null;
  physical_reads: number | null;
  writes: number | null;
}

/** Every user session on the server with its request metrics (blocker, wait,
 *  CPU/IO) — the sp_whoisactive list. Needs VIEW SERVER STATE on the login. */
export async function sessionsList(connectionId: string): Promise<SessionRow[]> {
  return invoke<SessionRow[]>("sessions_list", { connectionId });
}

/** KILL one session; server errors (e.g. self-kill) surface as-is. */
export async function sessionsKill(connectionId: string, sessionId: number): Promise<void> {
  return invoke<void>("sessions_kill", { connectionId, sessionId });
}

// --- R2.10: Slow queries from the plan cache (issue #20) --------------------

/** One cached statement (mirrors src-tauri `SlowQueryRow`): aggregate metrics
 *  over all cached executions in milliseconds (the DMV reports microseconds;
 *  the backend converts) plus the batch's SQL text. The DMV carries no
 *  database attribution, so rows are server-scoped. `query_hash` is the
 *  varbinary(8) identity as a lowercase 16-char hex string — an integer would
 *  lose its low bits crossing the JS float64 boundary (issue #71). */
export interface SlowQueryRow {
  query_hash: string;
  execution_count: number;
  total_elapsed_ms: number;
  min_elapsed_ms: number;
  max_elapsed_ms: number;
  total_cpu_ms: number;
  logical_reads: number;
  rows: number;
  sql_text: string;
}

/** The top-N cached statements ranked by total elapsed time (topN clamped
 *  server-side to 1..=500). Needs VIEW SERVER STATE on the login. */
export async function slowQueriesList(
  connectionId: string,
  topN: number,
): Promise<SlowQueryRow[]> {
  return invoke<SlowQueryRow[]>("slow_queries_list", { connectionId, topN });
}

/** The cached plan XML for one query hash (lowercase hex string, optional
 *  `0x` prefix), parsed into the plan forest the plan viewer renders (several
 *  plans may share a hash — they all come back). */
export async function slowQueriesPlan(
  connectionId: string,
  queryHash: string,
): Promise<PlanNode[]> {
  return invoke<PlanNode[]>("slow_queries_plan", { connectionId, queryHash });
}

// --- M4 commands -------------------------------------------------------------

/** Open (or reuse) the pooled session for `id` and return edit metadata plus
 *  one page of rows for a table/view node. Runs on the BROWSE pool. */
export async function tableOpen(
  id: string,
  node: string,
  offset: number,
  limit: number,
  sort?: GridSort,
): Promise<GridOpenResult> {
  return invoke<GridOpenResult>("table_open", { id, node, offset, limit, sort });
}

/** Apply pending grid edits in ONE transaction. Any conflict rolls back every
 *  change; the result reports bare change indices (UI offers reload/retry/
 *  force). `force` relaxes the conflict check to key-only WHERE conditions. */
export async function tableSave(
  id: string,
  node: string,
  changes: GridChange[],
  force?: boolean,
): Promise<GridSaveResult> {
  return invoke<GridSaveResult>("table_save", { id, node, changes, force });
}
