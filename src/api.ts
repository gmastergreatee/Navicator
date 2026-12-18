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

export async function connectionsConnect(id: string): Promise<ConnectTest> {
  return invoke<ConnectTest>("connections_connect", { id });
}

/** Test a (possibly unsaved) form config without persisting it. */
export async function connectionsTestConfig(request: SaveConnectionRequest): Promise<ConnectTest> {
  return invoke<ConnectTest>("connections_test_config", { request });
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

/** DDL text for one node (its opaque id string). */
export async function objectDdl(id: string, node: string): Promise<string> {
  return invoke<string>("object_ddl", { id, node });
}