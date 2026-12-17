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