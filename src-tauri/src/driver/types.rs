//! Engine-neutral types shared by the driver layer and the command layer.
//!
//! Rule (architecture.md): **no relational vocabulary here.** The command
//! layer and the frontend speak only in `RowSet`, `TreeNode`, and
//! `Capabilities`; engine-specific concepts (table, schema, collection) are
//! encoded in `TreeNode::kind` strings, never in type names.

use serde::{Deserialize, Serialize};

/// Bumped when the shape of [`ConnectionConfig`] changes in a way older
/// builds cannot read. The storage layer persists it per connection;
/// [`ConnectionConfig::validate`] rejects configs from a future schema.
pub const CONFIG_SCHEMA_VERSION: u32 = 1;

/// What an engine can do. The UI adapts to these flags — if `sql_editor` is
/// false the editor tab hides, if `crud_grid` is false grids open read-only.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct Capabilities {
    /// Free-form query execution.
    pub sql_editor: bool,
    /// Object tree (databases / tables / ...).
    pub catalog_browser: bool,
    /// Editable data grid.
    pub crud_grid: bool,
    /// Relation graphs.
    pub er_diagrams: bool,
    /// Explicit transaction control.
    pub transactions: bool,
    /// Bulk import (large row sets).
    pub bulk_import: bool,
    /// Multi-statement scripts.
    pub batch_execution: bool,
}

// ---------------------------------------------------------------------------
// Query types
// ---------------------------------------------------------------------------

/// A request to execute something and get generic results back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct QueryRequest {
    /// The SQL (relational engines) or equivalent (other engines).
    pub sql: String,
    /// Positional parameters bound as `@P1`, `@P2`, ... Values are JSON
    /// scalars (null / bool / number / string); drivers map them to engine
    /// parameters. Empty is the common ad-hoc case.
    pub params: Vec<serde_json::Value>,
    /// Force the plain-batch path even when a counted RPC path exists
    /// (MSSQL `sp_executesql`). Session settings like `SET SHOWPLAN_XML ON`
    /// apply only within the invocation that sets them, so the SHOWPLAN
    /// wrapper must not go through the RPC path (R2.1 probe: the flag is
    /// lost between two `sp_executesql` calls). Default false.
    #[serde(default)]
    pub plain_batch: bool,
}

impl QueryRequest {
    /// Convenience for plain, parameter-less batches (the editor path).
    pub fn sql(sql: impl Into<String>) -> Self {
        Self {
            sql: sql.into(),
            params: Vec::new(),
            plain_batch: false,
        }
    }

    /// R2.1: a parameter-less batch that MUST take the plain-batch path
    /// (never wrapped in the counted RPC call) — used by the execution-plan
    /// command, whose `SET SHOWPLAN_XML ON` has to persist to the next batch.
    pub fn plain(sql: impl Into<String>) -> Self {
        Self {
            sql: sql.into(),
            params: Vec::new(),
            plain_batch: true,
        }
    }
}

/// Column metadata for one result set. `type_tag` is the engine-native type
/// name (e.g. `NVarchar`, `Intn`) and is display-only — never used for logic.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ColumnMeta {
    pub name: String,
    pub type_tag: String,
}

/// Generic result: columns + rows of JSON values. Relational engines map
/// columns 1:1; document stores synthesize columns; KV stores return pairs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RowSet {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<serde_json::Value>>,
}

// ---------------------------------------------------------------------------
// Completion types (M3 Stage B)
// ---------------------------------------------------------------------------

/// One autocomplete suggestion crossing the driver boundary. Engine-specific
/// concepts live in `kind` strings — never in type names — the same rule as
/// [`TreeNode::kind`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompletionItem {
    /// Text inserted when the suggestion is accepted.
    pub label: String,
    /// Engine-defined category for icon/ranking: `database` | `schema` |
    /// `table` | `view` | `procedure` | `function` | `column`.
    pub kind: String,
    /// For `kind == "column"` only: the schema-qualified owner
    /// (`"dbo.Users"`), so the editor can map a `table.` / `alias.` prefix
    /// to that object's columns. `None` for every other kind.
    pub owner: Option<String>,
    /// Display-only context (e.g. a column's type name). Never used for
    /// logic — same contract as [`ColumnMeta::type_tag`].
    pub detail: Option<String>,
}

// ---------------------------------------------------------------------------
// CRUD grid types (M4)
//
// Same rule as everywhere else in this file: no engine-specific concepts in
// type names. Engines map their own ideas onto these neutral slots (identity
// ~ autoincrement, computed ~ generated columns, key ~ primary/unique key).
// ---------------------------------------------------------------------------

/// Edit metadata for one column of a grid target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GridColumn {
    /// Column name exactly as the engine reports it.
    pub name: String,
    /// Engine-native type name, display only — same contract as
    /// [`ColumnMeta::type_tag`]: never used for logic here.
    pub type_tag: String,
    /// True when SQL NULL is allowed for this column.
    pub nullable: bool,
    /// True when the engine generates the value on insert (identity /
    /// autoincrement). Untouched identity cells stay out of saves; the UI
    /// marks such columns read-only by default.
    pub identity: bool,
    /// True when the value is derived from other columns and cannot be
    /// written directly.
    pub computed: bool,
    /// The engine's default expression, verbatim (already parenthesized by
    /// the engine). `None` when there is no default. A UI hint only — the
    /// app never parses it.
    pub default: Option<String>,
}

/// Everything the grid needs to know about a target before editing it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GridMeta {
    /// Columns in engine order — the same order `SELECT *` returns.
    pub columns: Vec<GridColumn>,
    /// Indices into [`GridMeta::columns`] forming the row key, in key order.
    /// Empty when the engine reports no key; callers must not assume rows are
    /// addressable by a subset of columns (see [`GridPage::warning`]).
    pub key_columns: Vec<usize>,
    /// Engine-provided reason the target cannot be edited as-is (e.g. a
    /// view). `None` when editing is allowed, subject to per-column flags.
    pub read_only_reason: Option<String>,
}

/// One page of grid rows plus what the UI needs to render it honestly.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GridPage {
    /// Column headers — same shape as a [`RowSet`] column list.
    pub columns: Vec<ColumnMeta>,
    /// Rows of JSON values, one inner vec per row, in column order.
    pub rows: Vec<Vec<serde_json::Value>>,
    /// Total row count when the engine reported one; `None` when unknown or
    /// unparseable (the UI hides the count rather than guessing).
    pub total_rows: Option<u64>,
    /// Display-only caveat about this page (e.g. no key -> row order across
    /// pages is not guaranteed). `None` when there is nothing to warn about.
    pub warning: Option<String>,
}

/// Result of [`crate::driver::Session::grid_open`]: edit metadata plus one
/// page of rows for the same target, so the grid never renders a page whose
/// metadata came from a different moment.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GridOpen {
    pub meta: GridMeta,
    pub page: GridPage,
}

/// M4 Stage F: a client-requested ORDER BY override for grid paging.
/// `column` is the raw column name, matched case-insensitively against the
/// engine's column catalog; `direction` picks the order. An engine that
/// cannot honour a request (unknown column, unsortable type) answers a
/// [`DriverError::Config`] — the UI surfaces the message verbatim.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GridSort {
    pub column: String,
    pub direction: SortDirection,
}

/// Sort direction on the wire (serde: `"asc"` / `"desc"`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    Asc,
    Desc,
}

/// One pending edit against a grid target (M4 Stage B).
///
/// Cells are `(column name, value)` PAIRS, not maps: serde_json here is built
/// without `preserve_order`, so a `Map` would lose the column order the engine
/// needs. The engine re-queries its catalog on save and validates every name;
/// values follow [`serde_json::Value`] scalars (the grid's own conventions:
/// binary as hex string, numeric as full-precision string).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum GridChange {
    /// Change an existing row. `original` is the FULL row as loaded (every
    /// column, in column order) — the engine trusts it for the conflict-check
    /// WHERE clause; `changed` holds only the cells the user edited.
    Update {
        original: Vec<(String, serde_json::Value)>,
        changed: Vec<(String, serde_json::Value)>,
    },
    /// Insert a new row carrying only the cells the user provided; untouched
    /// columns take their defaults server-side. A `Null` value on an identity
    /// cell means "not provided" — the engine omits the column entirely.
    Insert {
        cells: Vec<(String, serde_json::Value)>,
    },
    /// Delete an existing row. `original` is the FULL row as loaded; the
    /// engine slices its key columns (or every column when there is no key).
    Delete {
        original: Vec<(String, serde_json::Value)>,
    },
}

/// Result of [`crate::driver::Session::grid_save`] (M4 Stage B).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GridSaveResult {
    /// True when every change committed. False when at least one conflict
    /// rolled the WHOLE transaction back — the UI offers reload / retry /
    /// force from this flag (m4-crud-grid.md task 4).
    pub committed: bool,
    /// 0-based indices into the request's changes array whose row vanished or
    /// changed underneath us. Empty when `committed` is true. The UI renders
    /// op + row key from its own copy of the request; the engine only reports
    /// positions.
    pub conflict_indices: Vec<i64>,
    /// Identity values generated for inserted rows, paired with the 0-based
    /// index of that insert in the request's changes array. Empty when no
    /// identity was reported (no key target, or an engine without one).
    pub inserted_ids: Vec<(i64, serde_json::Value)>,
}

// ---------------------------------------------------------------------------
// M6: ER diagram wire types (m6-er-diagrams.md task 1)
// ---------------------------------------------------------------------------

/// One column row on an ER table card.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiagramColumn {
    pub name: String,
    /// Engine-native type name (display-only), e.g. `int`, `nvarchar`.
    pub type_tag: String,
    pub nullable: bool,
    /// Part of the table's primary key (first key column = key order is
    /// preserved by the engine; the diagram shows one flag per column).
    pub is_pk: bool,
}

/// One table card. `id` is schema-qualified (`schema.name`) and doubles as
/// the React Flow node id — opaque to the frontend, unique per database.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiagramTable {
    pub id: String,
    pub schema: String,
    pub name: String,
    /// Engine column order (matches `SELECT *`).
    pub columns: Vec<DiagramColumn>,
}

/// One foreign-key relation. `from`/`to` are table ids — the CHILD card and
/// the PARENT card. Column pairs stay parallel in constraint order. Actions
/// are DDL text (`CASCADE`, `SET NULL`, …); empty string = NO_ACTION.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiagramEdge {
    /// Schema-qualified constraint name (`schema.fk_name`) — unique per
    /// database and stable across re-layouts.
    pub id: String,
    pub name: String,
    pub from: String,
    pub to: String,
    pub from_cols: Vec<String>,
    pub to_cols: Vec<String>,
    pub delete_action: String,
    pub update_action: String,
}

/// A whole database's ER graph: every user table and every FK between them.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DiagramGraph {
    pub tables: Vec<DiagramTable>,
    pub edges: Vec<DiagramEdge>,
}

// ---------------------------------------------------------------------------
// Tree types
// ---------------------------------------------------------------------------

/// Opaque node identifier. Engines encode their own path structure inside the
/// string; the frontend treats it as an opaque key.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(transparent)]
pub struct NodeId(pub String);

impl NodeId {
    /// The synthetic root of every engine's tree.
    pub fn root() -> Self {
        Self(String::new())
    }

    pub fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }

    pub fn is_root(&self) -> bool {
        self.0.is_empty()
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A generic tree node. The frontend renders any tree the backend produces.
///
/// NOTE: `has_children` replaces an eager `children` list — trees load lazily
/// on expand, and the frontend draws an expander from this flag.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TreeNode {
    pub id: NodeId,
    /// Engine-defined category: `database` | `schema` | `table` | ...
    pub kind: String,
    pub label: String,
    /// Whether expanding this node should fetch children.
    pub has_children: bool,
    /// Engine-specific extras (icons, badges, counts...).
    pub meta: serde_json::Map<String, serde_json::Value>,
}

impl TreeNode {
    /// Build a leaf-less node with empty meta.
    pub fn new(
        id: NodeId,
        kind: impl Into<String>,
        label: impl Into<String>,
        has_children: bool,
    ) -> Self {
        Self {
            id,
            kind: kind.into(),
            label: label.into(),
            has_children,
            meta: serde_json::Map::new(),
        }
    }
}

/// Options controlling what [`crate::driver::Session::browse`] includes.
///
/// Default hides Microsoft-shipped system objects (Navicat-style default):
/// schemas `sys` / `information_schema` and objects with `is_ms_shipped`.
/// Set `include_system` to reveal them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct BrowseOptions {
    /// Include engine-shipped system objects. Default `false` (hidden).
    pub include_system: bool,
}

// ---------------------------------------------------------------------------
// Connection config (engine-tagged, versioned — architecture.md)
// ---------------------------------------------------------------------------

/// Engine-tagged, versioned connection configuration. Adding an engine later
/// adds a variant; existing configs keep deserializing unchanged.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "engine", rename_all = "lowercase")]
pub enum ConnectionConfig {
    /// SQL Server / Azure SQL via tiberius (M0-validated path).
    Mssql {
        /// Config schema version; must be <= [`CONFIG_SCHEMA_VERSION`].
        version: u32,
        /// Hostname or IP. Required even for named pipes (login packet).
        host: String,
        /// TCP port. None = default (1433, or SQL Browser for instances).
        port: Option<u16>,
        /// Named instance (e.g. `SQLEXPRESS`). None = default instance.
        instance: Option<String>,
        /// Initial database. None = server default.
        database: Option<String>,
        auth: MssqlAuth,
        tls: MssqlTls,
        transport: Transport,
        /// Query timeout in seconds. None = off (M0 policy: generous/off
        /// default; on timeout the connection is discarded, never reused).
        query_timeout_secs: Option<u64>,
        /// `application_name` sent in the login packet.
        application_name: String,
    },
}

impl ConnectionConfig {
    /// Engine tag, for storage columns and registry lookup.
    pub fn engine(&self) -> &'static str {
        match self {
            ConnectionConfig::Mssql { .. } => "mssql",
        }
    }

    /// Named-pipe path implied by this config (SQL Server only). Derived per
    /// M0: instances use `\\.\pipe\MSSQL$<instance>\sql\query`, the default
    /// instance `\\.\pipe\sql\query`.
    pub fn pipe_name(&self) -> Option<String> {
        match self {
            ConnectionConfig::Mssql { instance, .. } => Some(pipe_name_for(instance.as_deref())),
        }
    }

    /// Validate the config; collects ALL problems so the UI can show them at
    /// once. Pure function — no filesystem or network access (path existence
    /// is checked at connect time).
    pub fn validate(&self) -> Result<(), Vec<String>> {
        match self {
            ConnectionConfig::Mssql {
                version,
                host,
                port,
                instance,
                database,
                auth,
                tls,
                query_timeout_secs,
                ..
            } => {
                let mut errs = Vec::new();

                if *version > CONFIG_SCHEMA_VERSION {
                    errs.push(format!(
                        "config version {version} is newer than this app supports (max {CONFIG_SCHEMA_VERSION})"
                    ));
                }
                if host.trim().is_empty() {
                    errs.push("host is required".into());
                }
                if port.is_some_and(|p| p == 0) {
                    errs.push("port must be 1-65535".into());
                }
                if let Some(inst) = instance {
                    let t = inst.trim();
                    if t.is_empty() {
                        errs.push(
                            "instance must not be empty (clear it for the default instance)".into(),
                        );
                    } else if t.contains('\\') || t.contains('/') {
                        errs.push("instance must not contain '\\' or '/'".into());
                    }
                }
                if let Some(db) = database
                    && db.trim().is_empty()
                {
                    errs.push(
                        "database must not be empty (clear it for the server default)".into(),
                    );
                }
                if let MssqlAuth::SqlServer { user, .. } = auth
                    && user.trim().is_empty()
                {
                    errs.push("SQL auth requires a user name".into());
                }
                if let Some(ca) = &tls.ca_file {
                    if ca.trim().is_empty() {
                        errs.push("CA file path must not be empty".into());
                    } else if !tls.encrypt {
                        errs.push("CA file requires encryption to be enabled".into());
                    }
                }
                if query_timeout_secs.is_some_and(|t| t == 0) {
                    errs.push("query timeout must be >= 1 second or unset (None = off)".into());
                }

                if errs.is_empty() { Ok(()) } else { Err(errs) }
            }
        }
    }
}

/// SQL Server authentication mode. `Windows` = current Windows identity
/// (tiberius `AuthMethod::Integrated`). The password on `SqlServer` is filled
/// in from the secret store by the caller — the storage layer never persists
/// it in the DB (architecture.md security model).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum MssqlAuth {
    /// Wire tag `"sql"` (not `"sqlserver"`): `src/api.ts` `MssqlAuthSql` and
    /// the `auth_mode` column both use `"sql"`; the frontend never sees the
    /// variant name. Pinned by `wire_shape_matches_frontend_contract` below.
    #[serde(rename = "sql")]
    SqlServer {
        user: String,
        password: String,
    },
    Windows,
}

/// TLS settings. Defaults suit a local self-signed dev server (M0 gotcha #9):
/// encryption on, certificate trusted.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MssqlTls {
    pub encrypt: bool,
    /// Accept any server certificate (self-signed dev servers).
    pub trust_cert: bool,
    /// Optional CA file / bundle path. Requires `encrypt`.
    pub ca_file: Option<String>,
}

impl Default for MssqlTls {
    fn default() -> Self {
        Self {
            encrypt: true,
            trust_cert: true,
            ca_file: None,
        }
    }
}

/// How to reach the server. Named pipes exist for servers with TCP disabled
/// (M0 gotcha #11); the pipe name is derived from the instance.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Transport {
    #[default]
    Tcp,
    /// Wire tag `"named_pipe"` (not `"namedpipe"`): matches `src/api.ts`
    /// `Transport` and the connection form's local value. Pinned by
    /// `wire_shape_matches_frontend_contract` below.
    #[serde(rename = "named_pipe")]
    NamedPipe,
}

/// Derive the default-instance or named-instance pipe path.
pub fn pipe_name_for(instance: Option<&str>) -> String {
    match instance.map(str::trim).filter(|s| !s.is_empty()) {
        Some(inst) => format!(r"\\.\pipe\MSSQL${inst}\sql\query"),
        None => r"\\.\pipe\sql\query".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid() -> ConnectionConfig {
        ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION,
            host: "localhost".to_owned(),
            port: None,
            instance: None,
            database: None,
            auth: MssqlAuth::Windows,
            tls: MssqlTls::default(),
            transport: Transport::Tcp,
            query_timeout_secs: None,
            application_name: "Navicator".to_owned(),
        }
    }

    #[test]
    fn validate_minimal_config_passes() {
        assert_eq!(valid().validate(), Ok(()));
    }

    /// The frontend (src/api.ts) defines the wire contract; the vitest suite
    /// mocks `invoke`, so serde naming is invisible there. This test pins the
    /// exact JSON shapes at the Tauri command boundary — it caught the
    /// `"sqlserver"`/`"namedpipe"` vs `"sql"`/`"named_pipe"` mismatch.
    #[test]
    fn wire_shape_matches_frontend_contract() {
        let sql_pipe = r#"{
            "engine": "mssql",
            "version": 1,
            "host": "localhost",
            "port": null,
            "instance": "SQLEXPRESS",
            "database": null,
            "auth": { "mode": "sql", "user": "sa", "password": "s3cret" },
            "tls": { "encrypt": true, "trust_cert": true, "ca_file": null },
            "transport": { "kind": "named_pipe" },
            "query_timeout_secs": null,
            "application_name": "Navicator"
        }"#;
        let cfg: ConnectionConfig =
            serde_json::from_str(sql_pipe).expect("frontend wire shape must deserialize");
        assert_eq!(
            cfg,
            ConnectionConfig::Mssql {
                version: 1,
                host: "localhost".to_owned(),
                port: None,
                instance: Some("SQLEXPRESS".to_owned()),
                database: None,
                auth: MssqlAuth::SqlServer {
                    user: "sa".to_owned(),
                    password: "s3cret".to_owned(),
                },
                tls: MssqlTls::default(),
                transport: Transport::NamedPipe,
                query_timeout_secs: None,
                application_name: "Navicator".to_owned(),
            }
        );

        // Serialization must emit the same tag values (round trip).
        let out = serde_json::to_string(&cfg).expect("serialize");
        assert!(
            out.contains("\"mode\":\"sql\""),
            "auth tag must be \"sql\": {out}"
        );
        assert!(
            out.contains("\"kind\":\"named_pipe\""),
            "transport tag: {out}"
        );
        assert!(
            !out.contains("\"sqlserver\""),
            "no leaked variant name: {out}"
        );
        assert!(
            !out.contains("\"namedpipe\""),
            "no leaked variant name: {out}"
        );

        let win_tcp = serde_json::from_str::<ConnectionConfig>(
            r#"{
                "engine": "mssql",
                "version": 1,
                "host": "localhost",
                "port": null,
                "instance": null,
                "database": null,
                "auth": { "mode": "windows" },
                "tls": { "encrypt": true, "trust_cert": true, "ca_file": null },
                "transport": { "kind": "tcp" },
                "query_timeout_secs": null,
                "application_name": "Navicator"
            }"#,
        )
        .expect("windows/tcp wire shape must deserialize");
        assert_eq!(
            win_tcp,
            ConnectionConfig::Mssql {
                version: 1,
                host: "localhost".to_owned(),
                port: None,
                instance: None,
                database: None,
                auth: MssqlAuth::Windows,
                tls: MssqlTls::default(),
                transport: Transport::Tcp,
                query_timeout_secs: None,
                application_name: "Navicator".to_owned(),
            }
        );
    }

    #[test]
    fn validate_collects_all_errors_at_once() {
        let cfg = ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION + 1, // future schema
            host: "   ".to_owned(),             // whitespace-only
            port: Some(0),                      // out of range
            instance: Some(" ".to_owned()),     // whitespace-only
            database: Some(" ".to_owned()),     // whitespace-only
            auth: MssqlAuth::SqlServer {
                user: " ".to_owned(),
                password: String::new(),
            },
            tls: MssqlTls {
                encrypt: false,
                trust_cert: false,
                ca_file: Some("ca.pem".to_owned()), // needs encryption
            },
            transport: Transport::Tcp,
            query_timeout_secs: Some(0), // must be >= 1 or None
            application_name: "Navicator".to_owned(),
        };
        let errs = cfg.validate().expect_err("should fail");
        // Every problem is reported in one pass (UI shows them all at once).
        assert_eq!(errs.len(), 8, "expected 8 errors, got {errs:?}");
    }

    #[test]
    fn validate_instance_rejects_path_separators() {
        let mut cfg = valid();
        // Direct destructuring: the single-variant enum makes the pattern
        // irrefutable (no `if let` needed).
        let ConnectionConfig::Mssql { instance, .. } = &mut cfg;
        *instance = Some(r"srv\inst".to_owned());
        let errs = cfg.validate().expect_err("should fail");
        assert_eq!(errs.len(), 1);
        assert!(errs[0].contains('\\'));

        let ConnectionConfig::Mssql { instance, .. } = &mut cfg;
        *instance = Some("inst/name".to_owned());
        let errs = cfg.validate().expect_err("should fail");
        assert_eq!(errs.len(), 1);
        assert!(errs[0].contains('/'));
    }

    #[test]
    fn validate_ca_file_requires_encryption() {
        let mut cfg = valid();
        let ConnectionConfig::Mssql { tls, .. } = &mut cfg;
        tls.ca_file = Some("ca.pem".to_owned()); // encrypt defaults true
        assert_eq!(cfg.validate(), Ok(()));

        let ConnectionConfig::Mssql { tls, .. } = &mut cfg;
        tls.encrypt = false;
        let errs = cfg.validate().expect_err("should fail");
        assert_eq!(errs.len(), 1);
        assert!(errs[0].contains("encryption"));
    }

    #[test]
    fn serde_roundtrip_and_engine_tag() {
        let cfg = valid();
        let json = serde_json::to_string(&cfg).expect("serialize");
        // Engine-tagged discriminator, lowercase (storage column + registry).
        assert!(json.contains(r#""engine":"mssql""#), "{json}");
        let back: ConnectionConfig = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, cfg);
        assert_eq!(back.engine(), "mssql");
    }

    #[test]
    fn mssql_config_variant_is_struct_tagged() {
        // Internal tagging with struct variants: every field must survive a
        // JSON round-trip (the storage layer persists this shape).
        let cfg = ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION,
            host: "srv".to_owned(),
            port: Some(14330),
            instance: Some("SQLEXPRESS".to_owned()),
            database: Some("master".to_owned()),
            auth: MssqlAuth::SqlServer {
                user: "sa".to_owned(),
                password: "s3cret".to_owned(),
            },
            tls: MssqlTls {
                encrypt: true,
                trust_cert: true,
                ca_file: Some("ca.pem".to_owned()),
            },
            transport: Transport::NamedPipe,
            query_timeout_secs: Some(60),
            application_name: "Navicator".to_owned(),
        };
        let json = serde_json::to_string(&cfg).expect("serialize");
        let back: ConnectionConfig = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, cfg);
        assert_eq!(
            back.pipe_name().as_deref(),
            Some(r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query")
        );
    }

    #[test]
    fn node_id_basics() {
        let root = NodeId::root();
        assert!(root.is_root());
        assert_eq!(root.as_str(), "");
        let id = NodeId::new("db:master");
        assert!(!id.is_root());
        assert_eq!(id.as_str(), "db:master");
        // Transparent serde: serializes as the bare string.
        let json = serde_json::to_string(&id).expect("serialize");
        assert_eq!(json, r#""db:master""#);
    }

    #[test]
    fn grid_types_wire_shape() {
        // The exact JSON the frontend receives (snake_case, like every other
        // wire type here). Pins field names so a rename cannot slip through.
        let open = GridOpen {
            meta: GridMeta {
                columns: vec![
                    GridColumn {
                        name: "id".to_owned(),
                        type_tag: "int".to_owned(),
                        nullable: false,
                        identity: true,
                        computed: false,
                        default: None,
                    },
                    GridColumn {
                        name: "note".to_owned(),
                        type_tag: "nvarchar".to_owned(),
                        nullable: true,
                        identity: false,
                        computed: false,
                        default: Some("((N'x'))".to_owned()),
                    },
                ],
                key_columns: vec![0],
                read_only_reason: None,
            },
            page: GridPage {
                columns: vec![
                    ColumnMeta {
                        name: "id".to_owned(),
                        type_tag: "Intn".to_owned(),
                    },
                    ColumnMeta {
                        name: "note".to_owned(),
                        type_tag: "Nvarchar".to_owned(),
                    },
                ],
                rows: vec![vec![serde_json::json!(1), serde_json::Value::Null]],
                total_rows: Some(1),
                warning: None,
            },
        };
        let json = serde_json::to_string(&open).expect("serialize");
        for needle in [
            r#""key_columns":[0]"#,
            r#""read_only_reason":null"#,
            r#""total_rows":1"#,
            r#""warning":null"#,
            r#""identity":true"#,
            r#""default":"((N'x'))""#,
        ] {
            assert!(json.contains(needle), "missing {needle} in {json}");
        }
        let back: GridOpen = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, open);
    }

    #[test]
    fn grid_types_optional_fields_omit_as_null_not_absent() {
        // Option fields serialize as explicit nulls (the frontend relies on
        // the keys existing), and an empty key list survives the round trip.
        let page = GridPage {
            columns: Vec::new(),
            rows: Vec::new(),
            total_rows: None,
            warning: Some("no primary key".to_owned()),
        };
        let json = serde_json::to_string(&page).expect("serialize");
        assert!(json.contains(r#""total_rows":null"#), "{json}");
        let back: GridPage = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, page);

        let meta = GridMeta {
            columns: Vec::new(),
            key_columns: vec![],
            read_only_reason: Some("view is not editable".to_owned()),
        };
        let json = serde_json::to_string(&meta).expect("serialize");
        assert!(json.contains(r#""key_columns":[]"#), "{json}");
        let back: GridMeta = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, meta);
    }

    #[test]
    fn grid_change_wire_shape() {
        // The exact JSON the frontend sends for `table_save`: internally tagged
        // enum with a lowercase `op` key; cells are (column, value) PAIRS that
        // serialize as 2-element arrays — order-preserving, unlike a Map.
        let update = GridChange::Update {
            original: vec![("id".to_owned(), serde_json::json!(1))],
            changed: vec![("note".to_owned(), serde_json::json!("x"))],
        };
        let json = serde_json::to_string(&update).expect("serialize");
        assert_eq!(
            json,
            r#"{"op":"update","original":[["id",1]],"changed":[["note","x"]]}"#
        );

        let insert = GridChange::Insert {
            cells: vec![("note".to_owned(), serde_json::Value::Null)],
        };
        let json = serde_json::to_string(&insert).expect("serialize");
        assert_eq!(json, r#"{"op":"insert","cells":[["note",null]]}"#);

        let delete = GridChange::Delete {
            original: vec![("id".to_owned(), serde_json::json!(7))],
        };
        let json = serde_json::to_string(&delete).expect("serialize");
        assert_eq!(json, r#"{"op":"delete","original":[["id",7]]}"#);

        // Round trips preserve pair order and value types exactly.
        for change in [update, insert, delete] {
            let json = serde_json::to_string(&change).expect("serialize");
            let back: GridChange = serde_json::from_str(&json).expect("deserialize");
            assert_eq!(back, change);
        }

        // An unknown op is rejected — the frontend cannot silently drop a
        // new variant the backend has not heard of.
        let bad = r#"{"op":"upsert","original":[],"changed":[]}"#;
        assert!(serde_json::from_str::<GridChange>(bad).is_err());
    }

    #[test]
    fn grid_save_result_wire_shape() {
        // Bare conflict indices + (index, id) pairs — the UI builds op/key
        // strings from its own request copy, so the payload stays minimal.
        let result = GridSaveResult {
            committed: false,
            conflict_indices: vec![2],
            inserted_ids: vec![(0, serde_json::json!(42))],
        };
        let json = serde_json::to_string(&result).expect("serialize");
        assert_eq!(
            json,
            r#"{"committed":false,"conflict_indices":[2],"inserted_ids":[[0,42]]}"#
        );
        let back: GridSaveResult = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(back, result);

        // The success shape: everything empty but committed.
        let ok = GridSaveResult {
            committed: true,
            conflict_indices: vec![],
            inserted_ids: vec![],
        };
        let json = serde_json::to_string(&ok).expect("serialize");
        assert_eq!(
            json,
            r#"{"committed":true,"conflict_indices":[],"inserted_ids":[]}"#
        );
    }
}
