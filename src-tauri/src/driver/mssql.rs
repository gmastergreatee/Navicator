//! SQL Server / Azure SQL driver — built on tiberius (the M0-validated path).
//!
//! This module is built around the eleven gotchas documented in
//! `docs/spike-results.md`. The load-bearing ones:
//!
//! - `Config::default()` is `EncryptionLevel::Required` + a 30 s command
//!   timeout, so [`build_config`] sets **both** explicitly — the config must
//!   mean exactly what the UI said.
//! - Ad-hoc editor SQL goes through `sp_executesql` + `CommandStream` so
//!   Done counts surface as "(N rows affected)" (post-v1 F1); batches that
//!   mention `#` (temp tables) stay on `simple_query` — plain batch keeps
//!   session-scoped temp tables alive across calls, the nested path does
//!   not — and parameterised input goes through `query` (RPC: temp tables
//!   scoped to the call).
//! - On timeout the connection is **discarded**, never reused (M0 policy).
//! - TCP + named instance + no explicit port resolves through the SQL Server
//!   Browser (SSRP/UDP, MS-SQLR) via tiberius' built-in [`SqlBrowser`].
//! - `datetime`/`date`/`time` have no `Display` impls in tiberius — the civil
//!   date/time formatters below are unit-tested against known TDS values.
//! - `ToSql` is implemented by value, not by `&T` — JSON parameters are boxed
//!   through the owned [`BoundParam`] wrapper.

use std::borrow::Cow;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::StreamExt;
use tiberius::{
    AuthMethod, Client, ColumnData, Command, Config, EncryptionLevel, Row, SqlBrowser, ToSql,
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use super::types::{
    BrowseOptions, Capabilities, ColumnMeta, CompletionItem, ConnectionConfig, DiagramColumn,
    DiagramEdge, DiagramGraph, DiagramTable, GridChange, GridColumn, GridMeta, GridOpen, GridPage,
    GridSaveResult, GridSort, MssqlAuth, NodeId, QueryRequest, RowSet, SortDirection, Transport,
    TreeNode,
};
use super::{Driver, DriverError, DriverResult, Session};

/// Engine tag: config discriminator, registry key, error attribution.
pub const ENGINE: &str = "mssql";

/// Bound on the whole connect phase (TCP + TDS login). Generous: M0 observed
/// the server stalling under memory pressure (RESOURCE_SEMAPHORE).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Bound on the TDS login/handshake alone (config-level; complements the
/// outer connect timeout).
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

/// Session ANSI settings, run once per connection at connect time (M2).
/// Persisted computed columns fail with Msg 1934 unless all three are ON;
/// DDL generation and catalog queries assume them too.
const SESSION_ANSI_SQL: &str = "SET ANSI_NULLS ON; SET QUOTED_IDENTIFIER ON; SET ANSI_PADDING ON;";

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

/// Either transport behind one concrete stream type. Tiberius only needs
/// `AsyncRead + AsyncWrite + Unpin + Send`, so the pipe path exercises the
/// exact same TDS/auth code as TCP (M0-validated, gotcha #11).
enum AnyStream {
    Tcp(TcpStream),
    #[cfg(windows)]
    Pipe(tokio::net::windows::named_pipe::NamedPipeClient),
}

impl AsyncRead for AnyStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        // NOTE: tokio's poll_* methods take `self: Pin<&mut Self>` (ARSC);
        // a plain `&mut TcpStream` receiver does not auto-adjust, so wrap
        // explicitly with `Pin::new` (UFCS) instead of method-call syntax.
        match self.get_mut() {
            AnyStream::Tcp(s) => tokio::io::AsyncRead::poll_read(std::pin::Pin::new(s), cx, buf),
            #[cfg(windows)]
            AnyStream::Pipe(p) => tokio::io::AsyncRead::poll_read(std::pin::Pin::new(p), cx, buf),
        }
    }
}

impl AsyncWrite for AnyStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            AnyStream::Tcp(s) => tokio::io::AsyncWrite::poll_write(std::pin::Pin::new(s), cx, buf),
            #[cfg(windows)]
            AnyStream::Pipe(p) => tokio::io::AsyncWrite::poll_write(std::pin::Pin::new(p), cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            AnyStream::Tcp(s) => tokio::io::AsyncWrite::poll_flush(std::pin::Pin::new(s), cx),
            #[cfg(windows)]
            AnyStream::Pipe(p) => tokio::io::AsyncWrite::poll_flush(std::pin::Pin::new(p), cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            AnyStream::Tcp(s) => tokio::io::AsyncWrite::poll_shutdown(std::pin::Pin::new(s), cx),
            #[cfg(windows)]
            AnyStream::Pipe(p) => tokio::io::AsyncWrite::poll_shutdown(std::pin::Pin::new(p), cx),
        }
    }
}

type Conn = Client<Compat<AnyStream>>;

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/// SQL Server driver. Stateless; all per-connection state lives in the
/// session returned by [`Driver::connect`].
#[derive(Default)]
pub struct MssqlDriver;

#[async_trait]
impl Driver for MssqlDriver {
    fn id(&self) -> &'static str {
        ENGINE
    }

    fn display_name(&self) -> &'static str {
        "SQL Server"
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities {
            sql_editor: true,
            catalog_browser: true,
            crud_grid: true,
            er_diagrams: true,
            transactions: true,
            bulk_import: true, // tiberius BulkLoad (M0: 10k rows in 158 ms)
            batch_execution: true,
        }
    }

    async fn connect(&self, cfg: &ConnectionConfig) -> DriverResult<Box<dyn Session>> {
        cfg.validate()
            .map_err(|errs| DriverError::Config(errs.join("; ")))?;
        let timeout_secs = cfg_query_timeout_secs(cfg);
        let config = build_config(cfg)?;
        let stream = open_stream(cfg, &config).await?;

        // The connect phase keeps its own bound (M0 note); a timeout here
        // means "discard", never "retry blindly".
        let mut conn = tokio::time::timeout(CONNECT_TIMEOUT, Client::connect(config, stream))
            .await
            .map_err(|_| DriverError::Timeout {
                secs: CONNECT_TIMEOUT.as_secs(),
            })?
            .map_err(|e| DriverError::engine(ENGINE, e))?;

        // M2: ANSI settings run once per connection at connect time. Without
        // all three ON the server rejects filtered indexes, indexes on
        // computed columns, and persisted-computed NOT NULL columns
        // (Msg 1934 — probes 12d-12g). A failed setup fails the connect.
        if let Err(e) = run_ansi_setup(&mut conn, timeout_secs).await {
            let _ = conn.close().await;
            return Err(e);
        }

        // R2.2: capture the server spid once, while the connection is idle
        // (no mutex contention yet). Best effort: a failure leaves 0 =
        // unknown, and the live-stats overlay hides itself. @@SPID always
        // reads — no permission involved.
        let spid = match conn.simple_query("SELECT @@SPID").await {
            Ok(stream) => match drain(stream, timeout_secs).await {
                Ok(sets) => sets
                    .first()
                    .and_then(|s| s.rows.first())
                    .and_then(|row| row.first())
                    .and_then(|v| v.as_i64())
                    .filter(|v| *v > 0)
                    .map(|v| v as u32)
                    .unwrap_or(0),
                Err(_) => 0,
            },
            Err(_) => 0,
        };

        Ok(Box::new(MssqlSession {
            conn: Mutex::new(Some(conn)),
            query_timeout_secs: timeout_secs,
            spid: AtomicU32::new(spid),
        }))
    }
}

/// Run [`SESSION_ANSI_SQL`] and drain the (empty) result stream.
async fn run_ansi_setup(conn: &mut Conn, timeout_secs: Option<u64>) -> DriverResult<()> {
    let mut stream = conn
        .simple_query(SESSION_ANSI_SQL)
        .await
        .map_err(|e| map_tiberius_error(e, timeout_secs))?;
    while let Some(item) = stream.next().await {
        item.map_err(|e| map_tiberius_error(e, timeout_secs))?;
    }
    Ok(())
}

/// Open the transport implied by the config. TCP may need SQL Browser
/// resolution (named instance, no explicit port); pipes are Windows-only.
async fn open_stream(cfg: &ConnectionConfig, config: &Config) -> DriverResult<Compat<AnyStream>> {
    let (transport, instance, port) = match cfg {
        ConnectionConfig::Mssql {
            transport,
            instance,
            port,
            ..
        } => (*transport, instance.as_deref(), *port),
    };

    match transport {
        Transport::Tcp => {
            let named_instance = instance.is_some_and(|s| !s.trim().is_empty());
            let tcp = if named_instance && port.is_none() {
                // SQL Server Browser (SSRP/UDP 1434, MS-SQLR) resolves the
                // named instance's port. Best-effort: if the Browser service
                // is not running this surfaces a connect error — the user
                // should enable TCP or switch to a named pipe (M0 gotcha #11).
                TcpStream::connect_named(config)
                    .await
                    .map_err(|e| DriverError::engine(ENGINE, e))?
            } else {
                TcpStream::connect(config.get_addr())
                    .await
                    .map_err(|e| DriverError::engine(ENGINE, e))?
            };
            tcp.set_nodelay(true)
                .map_err(|e| DriverError::engine(ENGINE, e))?;
            Ok(AnyStream::Tcp(tcp).compat_write())
        }
        Transport::NamedPipe => {
            #[cfg(windows)]
            {
                use tokio::net::windows::named_pipe::ClientOptions;
                let name = cfg
                    .pipe_name()
                    .unwrap_or_else(|| crate::driver::types::pipe_name_for(None));
                let pipe = ClientOptions::new().open(name.as_str()).map_err(|e| {
                    DriverError::engine(ENGINE, format!("named pipe '{name}': {e}"))
                })?;
                Ok(AnyStream::Pipe(pipe).compat_write())
            }
            #[cfg(not(windows))]
            {
                let _ = (cfg, config);
                Err(DriverError::Config(
                    "named pipes are Windows-only; use TCP transport".into(),
                ))
            }
        }
    }
}

/// Build the tiberius [`Config`] directly from structured fields (no ADO
/// round-trip). `Config::default()` = `EncryptionLevel::Required` + 30 s
/// command timeout, so encryption and the command timeout are both set
/// explicitly — the built config must mean exactly what the UI said.
// The `let ... else` is irrefutable while `ConnectionConfig` has a single
// engine variant; keep it so adding a second engine only touches this match.
#[allow(irrefutable_let_patterns)]
fn build_config(cfg: &ConnectionConfig) -> Result<Config, DriverError> {
    let ConnectionConfig::Mssql {
        host,
        port,
        instance,
        database,
        auth,
        tls,
        query_timeout_secs,
        application_name,
        ..
    } = cfg
    else {
        return Err(DriverError::Config(format!(
            "expected a `{ENGINE}` config, got `{}`",
            cfg.engine()
        )));
    };

    let mut builder = Config::default();
    builder.host(host.as_str());
    if let Some(port) = port {
        builder.port(*port);
    }
    if let Some(name) = instance.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder.instance_name(name);
    }
    if let Some(db) = database.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder.database(db);
    }
    builder.application_name(application_name.as_str());

    match auth {
        MssqlAuth::SqlServer { user, password } => {
            builder.authentication(AuthMethod::sql_server(user.as_str(), password.as_str()));
        }
        MssqlAuth::Windows => builder.authentication(AuthMethod::Integrated),
    }

    builder.encryption(if tls.encrypt {
        EncryptionLevel::Required
    } else {
        EncryptionLevel::Off
    });
    // `trust_cert` applies independently of the encryption request: a client
    // `Off` can still negotiate TLS up when the server forces it
    // (tiberius `negotiated_encryption`: (Off, On/Req) => On), and the
    // self-signed certificate must then be trusted — field-verified against
    // SQL 2012 RTM over named pipes (audit finding F-08). CA files keep the
    // encrypt-gated validation rule in `ConnectionConfig::validate`.
    if tls.trust_cert {
        builder.trust_cert();
    }
    if let Some(ca) = tls
        .ca_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        builder.trust_cert_ca(ca);
    }

    // None = off (M0 policy: generous/off default; on timeout the pooled
    // connection is discarded, never reused).
    builder.command_timeout(query_timeout_secs.map(Duration::from_secs));
    builder.handshake_timeout(Some(HANDSHAKE_TIMEOUT));

    Ok(builder)
}

/// The per-query command bound configured for a connection (None = off).
/// Single-variant match mirrors [`build_config`]'s irrefutable destructure.
fn cfg_query_timeout_secs(cfg: &ConnectionConfig) -> Option<u64> {
    match cfg {
        ConnectionConfig::Mssql {
            query_timeout_secs, ..
        } => *query_timeout_secs,
    }
}

/// Map a tiberius error to a [`DriverError`].
///
/// A per-round-trip `command_timeout` surfaces as [`tiberius::error::Error::Io`]
/// with kind [`std::io::ErrorKind::TimedOut`] (tiberius 0.13 raises it
/// mid-response from the token stream). That becomes [`DriverError::Timeout`]
/// carrying the configured bound, so callers discard the connection instead of
/// reusing it (M0 timeout policy). Everything else becomes an engine error.
/// With no bound configured the seconds are unknown; 0 is reported, which is
/// unreachable in practice since only a configured bound can time out.
fn map_tiberius_error(e: tiberius::error::Error, timeout_secs: Option<u64>) -> DriverError {
    match e {
        tiberius::error::Error::Io {
            kind: std::io::ErrorKind::TimedOut,
            ..
        } => DriverError::Timeout {
            secs: timeout_secs.unwrap_or(0),
        },
        other => DriverError::engine(ENGINE, other),
    }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/// A live SQL Server connection. `Option<Conn>` so [`Session::close`] can take
/// the client out (`Client::close` consumes self) and stay idempotent.
pub struct MssqlSession {
    conn: Mutex<Option<Conn>>,
    /// The per-round-trip command bound in effect for this session (from
    /// `ConnectionConfig::query_timeout_secs`; None = off). Kept so a
    /// `TimedOut` tiberius error can be reported as [`DriverError::Timeout`]
    /// with the configured seconds (M0 timeout policy).
    query_timeout_secs: Option<u64>,
    /// R2.2: the server-side spid, captured ONCE at connect time (the mutex
    /// is free then). The live-stats poller correlates
    /// `sys.dm_exec_query_profiles` rows by it without touching the busy
    /// session later. 0 = unknown (capture failed) -> [`Session::server_spid`]
    /// answers `None` and the overlay hides itself.
    spid: AtomicU32,
}

// ---------------------------------------------------------------------------
// M2: node-id codec.
//
// Ids are opaque to the frontend and regenerated on every expand. Each
// segment is percent-encoded: `%` first (so `%` -> `%25`), then `:` -> `%3A`.
// Decoding reverses the order (`%3A` -> `:` FIRST, then `%25` -> `%`), so a
// segment containing the literal text "%3A" survives the round trip.
// ---------------------------------------------------------------------------

/// Percent-encode one identifier segment: `%` first, then `:`.
fn encode_segment(seg: &str) -> String {
    seg.replace('%', "%25").replace(':', "%3A")
}

/// Percent-decode one segment: `%3A` -> `:` first, then `%25` -> `%`.
/// Order matters: decoding `%25` first would turn an encoded `%253A` into
/// `%3A` and then mis-decode it as a colon.
fn decode_segment(seg: &str) -> String {
    seg.replace("%3A", ":").replace("%25", "%")
}

fn encode_id(parts: &[&str]) -> String {
    parts
        .iter()
        .map(|s| encode_segment(s))
        .collect::<Vec<String>>()
        .join(":")
}

/// Split an id into raw encoded segments; empty string -> no segments.
fn split_id(id: &str) -> Vec<&str> {
    if id.is_empty() {
        Vec::new()
    } else {
        id.split(':').collect()
    }
}

/// Decode segments and validate the count. Returns decoded segments.
fn validate_segments(raw: &[&str], expected: usize, kind: &str) -> DriverResult<Vec<String>> {
    if raw.len() != expected {
        return Err(DriverError::Config(format!(
            "malformed {kind} node id: expected {expected} segment(s), got {}",
            raw.len()
        )));
    }
    Ok(raw.iter().map(|s| decode_segment(s)).collect())
}

/// SQL identifier literal: bracket-quote with `]` doubled. Crate-visible so
/// the editor runner's `USE [db]` preamble reuses the exact same escaping.
pub(crate) fn quote_ident(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

/// R3.3 #23: escape LIKE metacharacters so the user's search text matches
/// literally as a substring. `%`, `_`, and `[` are special in T-SQL LIKE;
/// the backslash is the ESCAPE character, so a literal backslash in the
/// input is doubled too (`a\b` must not collapse to `ab`).
fn escape_like(pattern: &str) -> String {
    let mut out = String::with_capacity(pattern.len() + 4);
    for ch in pattern.chars() {
        if matches!(ch, '%' | '_' | '[' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// M2: node-id kinds recognized by the browser.
const KIND_DB: &str = "db";
const KIND_SCHEMA: &str = "schema";
const KIND_TABLE: &str = "table";
const KIND_VIEW: &str = "view";
const KIND_PROCEDURE: &str = "procedure";
const KIND_FUNCTION: &str = "function";
const KIND_COLUMN: &str = "column";
const KIND_INDEX: &str = "index";
const KIND_FK: &str = "fk";

/// R3.3 #23: hard cap on catalog-search results, so a broad pattern (e.g.
/// `id`) across a large catalog stays bounded. Each per-database query also
/// carries `TOP (cap)` so a single database cannot dominate the result.
const SEARCH_RESULT_CAP: i64 = 500;

#[async_trait]
impl Session for MssqlSession {
    async fn query(&self, q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
        let (sets, _) = self.query_with_rows_affected(q).await?;
        Ok(sets)
    }

    /// Post-v1 F1: run the batch and report the DML rows-affected total.
    ///
    /// Only tiberius' `CommandStream` surfaces Done counts — `QueryStream`
    /// drops them — and the sole raw-SQL CommandStream entry point is
    /// `sp_executesql` (raw SQL as an RPC name fails with 2812). Bind only
    /// `@stmt`: an empty `@params` puts sp_executesql in prepare mode, which
    /// rejects batch-first DDL (CREATE PROC/VIEW/TRIGGER) with 156 (probe 9).
    /// Nested batches do NOT keep `#temp` tables alive across calls (probe 5),
    /// so any batch mentioning `#` stays on the count-blind `simple_query`
    /// path: temp-table scripts keep their M0 semantics, everything else
    /// gains SSMS-style "(N rows affected)" counts. `SET NOCOUNT ON`
    /// suppresses the Done tokens server-side, so the count stays 0 exactly
    /// when the user asked for silence (probe 8).
    async fn query_with_rows_affected(&self, q: &QueryRequest) -> DriverResult<(Vec<RowSet>, u64)> {
        // Copy the bound out before locking: the error-mapping closures below
        // then capture an owned value instead of borrowing through the guard.
        let timeout_secs = self.query_timeout_secs;
        let mut guard = self.conn.lock().await;
        let conn = guard
            .as_mut()
            .ok_or_else(|| DriverError::Config("session is closed".into()))?;

        if q.params.is_empty() && !q.sql.contains('#') && !q.plain_batch {
            // Counted path: one sp_executesql pass yields Metadata + Rows +
            // RowsAffected per statement (probe: execute() counts [0,1,1]).
            // `plain_batch` bypasses it (R2.1): session settings set inside
            // one sp_executesql call do NOT survive to the next call, so
            // SHOWPLAN batches must take the plain path below.
            // Bind ONLY @stmt: a provided @params — even an empty string —
            // switches sp_executesql to prepare mode, where batch-first DDL
            // (CREATE PROC/VIEW/TRIGGER) fails with 156/111 (probe 9). The
            // stmt-only direct mode counts DML identically (probe 9k).
            let mut cmd = Command::new("sp_executesql");
            cmd.bind_param("@stmt", q.sql.as_str());
            let stream = cmd
                .exec(conn)
                .await
                .map_err(|e| map_tiberius_error(e, timeout_secs))?;
            drain_command(stream, timeout_secs).await
        } else if q.params.is_empty() {
            // Plain batch (BatchRequest): session-scoped temp tables survive,
            // which is what the ad-hoc editor path expects (M0 note).
            let stream = conn
                .simple_query(q.sql.as_str())
                .await
                .map_err(|e| map_tiberius_error(e, timeout_secs))?;
            Ok((drain(stream, timeout_secs).await?, 0))
        } else {
            // RPC: placeholders bind as @P1, @P2, ... tiberius implements
            // `ToSql` by value, so each JSON value is boxed through the owned
            // `BoundParam` wrapper; the borrows outlive the call (M0 note).
            let owned: Vec<BoundParam> = q.params.iter().map(BoundParam::from_json).collect();
            let params: Vec<&dyn ToSql> = owned.iter().map(|p| p as &dyn ToSql).collect();
            let stream = conn
                .query(q.sql.as_str(), &params)
                .await
                .map_err(|e| map_tiberius_error(e, timeout_secs))?;
            Ok((drain(stream, timeout_secs).await?, 0))
        }
    }

    /// M2: browse dispatch on the node id.
    ///
    /// - `""`            -> online databases
    /// - `db:<db>`       -> schemas
    /// - `schema:<db>:<schema>` -> objects (tables/views/procedures/functions)
    /// - `table|view:<db>:<schema>:<name>` -> columns + indexes + FKs
    /// - `procedure|function|column|index|fk:...` -> empty (leaves)
    /// - unknown kind    -> Config error
    async fn browse(&self, parent: NodeId, opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
        let raw = split_id(parent.as_str());
        if raw.is_empty() {
            return self.list_databases(opts).await;
        }
        let kind = raw[0];
        match kind {
            KIND_DB => {
                let segs = validate_segments(&raw[1..], 1, "database")?;
                self.list_schemas(&segs[0], opts).await
            }
            KIND_SCHEMA => {
                let segs = validate_segments(&raw[1..], 2, "schema")?;
                self.list_objects(&segs[0], &segs[1], opts).await
            }
            KIND_TABLE | KIND_VIEW => {
                let segs = validate_segments(&raw[1..], 3, "table/view")?;
                let type_filter = if kind == KIND_TABLE { 'U' } else { 'V' };
                self.list_object_children(&segs[0], &segs[1], &segs[2], type_filter, opts)
                    .await
            }
            // Leaves: procedures, functions, and the leaf metadata kinds.
            KIND_PROCEDURE | KIND_FUNCTION | KIND_COLUMN | KIND_INDEX | KIND_FK => Ok(Vec::new()),
            other => Err(DriverError::Config(format!(
                "unknown node kind '{}' in node id",
                other
            ))),
        }
    }

    /// M2: DDL dispatch on the node kind.
    ///
    /// - `table`    -> composed `CREATE TABLE` from introspection.
    /// - `view` / `procedure` / `function` -> stored definition, verbatim.
    /// - `database` / `schema` / `column` / `index` / `fk` -> no DDL.
    ///
    /// A `USE [db]; GO` prefix is prepended uniformly: `CREATE VIEW` must be
    /// the first statement in a batch, and the prefix keeps the session's
    /// default database (often `master`) from leaking into the result.
    async fn ddl(&self, node: NodeId) -> DriverResult<String> {
        let raw = split_id(node.as_str());
        if raw.is_empty() {
            return Err(DriverError::Config("no DDL for the tree root".into()));
        }
        match raw[0] {
            KIND_TABLE => {
                let segs = validate_segments(&raw[1..], 3, "table")?;
                let ddl = self.compose_table_ddl(&segs[0], &segs[1], &segs[2]).await?;
                Ok(format!("{}{}", ddl_batch_prefix(&segs[0]), ddl))
            }
            KIND_VIEW | KIND_PROCEDURE | KIND_FUNCTION => {
                let segs = validate_segments(&raw[1..], 3, "module")?;
                let type_filter = match raw[0] {
                    KIND_VIEW => "'V'",
                    KIND_PROCEDURE => "'P'",
                    // FN / IF / TF: scalar and table-valued functions.
                    _ => "'FN', 'IF', 'TF'",
                };
                let definition = self
                    .module_definition(&segs[0], &segs[1], &segs[2], type_filter)
                    .await?;
                Ok(format!("{}{}", ddl_batch_prefix(&segs[0]), definition))
            }
            KIND_DB | KIND_SCHEMA => Err(DriverError::Config(format!(
                "no DDL for '{}' nodes",
                raw[0]
            ))),
            KIND_COLUMN | KIND_INDEX | KIND_FK => Err(DriverError::Config(format!(
                "no DDL for '{}' nodes",
                raw[0]
            ))),
            other => Err(DriverError::Config(format!(
                "unknown node kind '{}' in node id",
                other
            ))),
        }
    }

    /// R3.3 #23: catalog search across the tree (SSMS "Find in Object
    /// Explorer" parity). Delegates to [`MssqlSession::search_catalog`].
    async fn catalog_search(
        &self,
        pattern: &str,
        opts: &BrowseOptions,
    ) -> DriverResult<Vec<TreeNode>> {
        self.search_catalog(pattern, opts).await
    }

    /// M3 Stage B: autocomplete metadata. `None` -> online databases;
    /// `Some(db)` -> that database's schemas, objects, and table/view
    /// columns. System objects stay hidden (tree-consistent default).
    async fn completion_context(
        &self,
        database: Option<&str>,
    ) -> DriverResult<Vec<CompletionItem>> {
        match database {
            None => self.completion_databases().await,
            Some("") => Err(DriverError::Config(
                "empty database name for completion".into(),
            )),
            Some(db) => self.completion_for_database(db).await,
        }
    }

    /// M4 Stage A: open a table or view for editing — edit metadata plus one
    /// page of rows. `offset`/`limit` are clamped to >= 0 (a negative is a
    /// caller mistake, not an error). Any other node kind is a Config error.
    /// `sort` (M4 Stage F) overrides the ORDER BY for the row query; an
    /// unknown/unsortable column is a Config error resolved against the
    /// engine's own catalog.
    async fn grid_open(
        &self,
        node: NodeId,
        offset: i64,
        limit: i64,
        sort: Option<GridSort>,
    ) -> DriverResult<GridOpen> {
        let raw = split_id(node.as_str());
        if raw.is_empty() {
            return Err(DriverError::Config(
                "no grid target for the tree root".into(),
            ));
        }
        match raw[0] {
            KIND_TABLE | KIND_VIEW => {
                let segs = validate_segments(&raw[1..], 3, "table/view")?;
                self.grid_open_for(
                    &segs[0],
                    &segs[1],
                    &segs[2],
                    raw[0] == KIND_VIEW,
                    offset.max(0),
                    limit.max(0),
                    sort,
                )
                .await
            }
            other => Err(DriverError::Config(format!(
                "no grid for '{other}' nodes — open a table or view"
            ))),
        }
    }

    /// M4 Stage B: apply pending edits to a table node in one transaction.
    /// Views are read-only (Config error, mirroring the `read_only_reason`
    /// the grid open reports). `force` relaxes the conflict check — for SQL
    /// Server it keeps key-only WHERE conditions (a no-op without keys). Any
    /// other node kind is a Config error, same as [`Session::grid_open`].
    async fn grid_save(
        &self,
        node: NodeId,
        changes: Vec<GridChange>,
        force: bool,
    ) -> DriverResult<GridSaveResult> {
        let raw = split_id(node.as_str());
        if raw.is_empty() {
            return Err(DriverError::Config(
                "no grid target for the tree root".into(),
            ));
        }
        match raw[0] {
            KIND_TABLE => {
                let segs = validate_segments(&raw[1..], 3, "table")?;
                self.grid_save_for(&segs[0], &segs[1], &segs[2], changes, force)
                    .await
            }
            KIND_VIEW => Err(DriverError::Config("views are read-only".into())),
            other => Err(DriverError::Config(format!(
                "no grid for '{other}' nodes — open a table or view"
            ))),
        }
    }

    /// M6: the whole database's ER graph — three catalog round-trips (all
    /// user-table columns, all PK columns, all database-wide FKs), grouped so
    /// edges stay in engine order. Column/PK/FK SQL shapes are pinned by
    /// `diagram_sql_pins_catalog_shapes`; FK row grouping by
    /// `group_diagram_edges_pairs_columns_and_maps_actions`.
    async fn diagram_graph(&self, database: &str) -> DriverResult<DiagramGraph> {
        if database.is_empty() {
            return Err(DriverError::Config("empty database name".into()));
        }

        // -- table cards (engine column order; is_pk stamped below) ----------
        let mut tables: Vec<DiagramTable> = Vec::new();
        let mut positions: std::collections::HashMap<(String, String), usize> =
            std::collections::HashMap::new();
        for set in self
            .query(&QueryRequest::sql(Self::diagram_columns_sql(database)))
            .await?
        {
            for row in set.rows {
                let get_str = |i: usize| {
                    row.get(i).and_then(|v| v.as_str()).map(str::to_owned)
                };
                let (Some(schema), Some(table)) = (get_str(0), get_str(1)) else {
                    continue;
                };
                let idx = match positions.get(&(schema.clone(), table.clone())) {
                    Some(i) => *i,
                    None => {
                        tables.push(DiagramTable {
                            id: format!("{schema}.{table}"),
                            schema,
                            name: table,
                            columns: Vec::new(),
                        });
                        let i = tables.len() - 1;
                        positions.insert((tables[i].schema.clone(), tables[i].name.clone()), i);
                        i
                    }
                };
                tables[idx].columns.push(DiagramColumn {
                    name: get_str(2).unwrap_or_default(),
                    type_tag: get_str(3).unwrap_or_default(),
                    // Missing is_nullable (malformed row) defaults to NULLABLE,
                    // same policy as the grid catalog rows.
                    nullable: row.get(4).and_then(|v| v.as_bool()).unwrap_or(true),
                    is_pk: false,
                });
            }
        }

        // -- primary keys: stamp is_pk onto the matching card columns ---------
        for set in self
            .query(&QueryRequest::sql(Self::diagram_pk_sql(database)))
            .await?
        {
            for row in set.rows {
                let get_str = |i: usize| {
                    row.get(i).and_then(|v| v.as_str()).map(str::to_owned)
                };
                let (Some(schema), Some(table), Some(col)) =
                    (get_str(0), get_str(1), get_str(2))
                else {
                    continue;
                };
                if let Some(c) = positions
                    .get(&(schema, table))
                    .and_then(|i| tables[*i].columns.iter_mut().find(|c| c.name == col))
                {
                    c.is_pk = true;
                }
            }
        }

        // -- FK edges ---------------------------------------------------------
        let mut fk_rows: Vec<Vec<serde_json::Value>> = Vec::new();
        for set in self
            .query(&QueryRequest::sql(Self::diagram_fks_sql(database)))
            .await?
        {
            fk_rows.extend(set.rows);
        }

        Ok(DiagramGraph {
            tables,
            edges: group_diagram_edges(&fk_rows),
        })
    }

    /// R2.2: the spid captured at connect time. Atomic read — never blocks
    /// on the session mutex (the whole point: the session is mid-batch).
    fn server_spid(&self) -> Option<u32> {
        match self.spid.load(Ordering::Relaxed) {
            0 => None,
            v => Some(v),
        }
    }

    async fn close(&self) -> DriverResult<()> {
        let mut guard = self.conn.lock().await;
        match guard.take() {
            Some(conn) => conn
                .close()
                .await
                .map_err(|e| DriverError::engine(ENGINE, e)),
            None => Ok(()), // Idempotent (M1 spec).
        }
    }
}

/// Fix #7: Microsoft-shipped databases hidden by the default (Navicat-style)
/// `!include_system` browse. Case-insensitive name match; the `ms_`/`msda_`
/// prefixes catch shipped helper databases on all editions.
fn is_system_database(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(n.as_str(), "master" | "model" | "msdb" | "tempdb" | "resource")
        || n.starts_with("ms_")
        || n.starts_with("reportserver")
        || n.starts_with("msda_")
}

impl MssqlSession {
    /// Root level: online databases. Only `state = 0` (ONLINE). Fix #7:
    /// honours `include_system` — Microsoft-shipped databases are hidden
    /// unless the caller asks for system objects, matching the
    /// schema/object-level filtering semantics.
    async fn list_databases(&self, opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
        const SQL: &str = "SELECT name FROM sys.databases WHERE state = 0 ORDER BY name";
        let mut out = Vec::new();
        for set in self.query(&QueryRequest::sql(SQL)).await? {
            for row in set.rows {
                if let Some(name) = row.first().and_then(|v| v.as_str()).map(str::to_owned) {
                    if !opts.include_system && is_system_database(&name) {
                        continue;
                    }
                    let mut node = TreeNode::new(
                        NodeId::new(encode_id(&[KIND_DB, &name])),
                        "database",
                        name.clone(),
                        true,
                    );
                    node.meta
                        .insert("qualified_name".into(), serde_json::Value::String(name));
                    out.push(node);
                }
            }
        }
        Ok(out)
    }

    /// Ancestor chain entry for a search hit's `meta.ancestors`: enough for
    /// the frontend to expand + select the path leading to the hit without
    /// parsing the opaque id codec. `has_children` is always true (every
    /// ancestor in a chain is an expandable container).
    fn search_ancestor_db(db: &str) -> serde_json::Value {
        serde_json::json!({
            "id": encode_id(&[KIND_DB, db]),
            "kind": "database",
            "label": db,
            "has_children": true,
        })
    }

    fn search_ancestor_schema(db: &str, schema: &str) -> serde_json::Value {
        serde_json::json!({
            "id": encode_id(&[KIND_SCHEMA, db, schema]),
            "kind": "schema",
            "label": schema,
            "has_children": true,
        })
    }

    fn search_ancestor_object(db: &str, schema: &str, table: &str, kind: &str) -> serde_json::Value {
        serde_json::json!({
            "id": encode_id(&[kind, db, schema, table]),
            "kind": kind,
            "label": table,
            "has_children": true,
        })
    }

    /// R3.3 #23: catalog search across every online database the tree shows
    /// (system databases hidden unless `include_system`, mirroring
    /// [`Self::list_databases`]).
    ///
    /// Matches at four tree levels: database name, schema name, object name
    /// (table/view/procedure/function), and column name (tables/views only).
    /// Node ids use the same [`encode_id`] codec `browse` produces, so the
    /// frontend can select a hit and expand its ancestors without a second
    /// request. Every hit carries `meta.ancestors` — the chain of expandable
    /// containers from the root down to (excluding) the hit — so reveal-and-
    /// select works for databases, schemas, objects, and columns alike. LIKE
    /// metacharacters are escaped (see [`escape_like`]) so the user's text
    /// matches literally as a substring; results are capped at
    /// [`SEARCH_RESULT_CAP`] (and each per-database query carries `TOP`), so
    /// a broad pattern stays bounded.
    async fn search_catalog(
        &self,
        pattern: &str,
        opts: &BrowseOptions,
    ) -> DriverResult<Vec<TreeNode>> {
        let pattern = pattern.trim();
        if pattern.is_empty() {
            return Err(DriverError::Config("empty search pattern".into()));
        }
        let needle = pattern.to_lowercase();
        let like = format!("%{}%", escape_like(pattern));
        let mut out: Vec<TreeNode> = Vec::new();

        // Level 1: database names (the tree root). Matched client-side from
        // the same listing browse uses — no extra query, and the same
        // system-database filter applies.
        let dbs = self.list_databases(opts).await?;
        for db_node in &dbs {
            if db_node.label.to_lowercase().contains(&needle) {
                out.push(db_node.clone());
            }
        }

        for db_node in &dbs {
            if out.len() >= SEARCH_RESULT_CAP as usize {
                break;
            }
            let db = db_node.label.as_str();

            // Level 2: schema names — one cheap query per database (schemas
            // are few), filtered client-side; the SQL is browse's verbatim.
            let schema_sql = MssqlSession::schemas_sql(db, opts.include_system);
            for set in self.query(&QueryRequest::sql(schema_sql)).await? {
                for row in set.rows {
                    if let Some(name) = row.first().and_then(|v| v.as_str()) {
                        if name.to_lowercase().contains(&needle) {
                            let id = encode_id(&[KIND_SCHEMA, db, name]);
                            let mut node = TreeNode::new(
                                NodeId::new(id),
                                "schema",
                                name.to_owned(),
                                true,
                            );
                            node.meta.insert(
                                "ancestors".into(),
                                serde_json::json!([Self::search_ancestor_db(db)]),
                            );
                            out.push(node);
                        }
                    }
                    if out.len() >= SEARCH_RESULT_CAP as usize {
                        break;
                    }
                }
            }

            // Level 3: object names (tables, views, procedures, functions).
            let obj_req = QueryRequest {
                sql: MssqlSession::search_objects_sql(db, opts.include_system),
                params: vec![serde_json::Value::String(like.clone())],
                plain_batch: false,
            };
            for set in self.query(&obj_req).await? {
                for row in set.rows {
                    let (Some(name), Some(schema), Some(kind)) = (
                        row.first().and_then(|v| v.as_str()),
                        row.get(1).and_then(|v| v.as_str()),
                        row.get(2).and_then(|v| v.as_str()),
                    ) else {
                        continue;
                    };
                    let container = kind == "table" || kind == "view";
                    let id = encode_id(&[kind, db, schema, name]);
                    let mut node = TreeNode::new(NodeId::new(id), kind, name.to_owned(), container);
                    if container {
                        node.meta.insert(
                            "qualified_name".into(),
                            serde_json::Value::String(format!("{schema}.{name}")),
                        );
                    }
                    node.meta.insert(
                        "ancestors".into(),
                        serde_json::json!([
                            Self::search_ancestor_db(db),
                            Self::search_ancestor_schema(db, schema),
                        ]),
                    );
                    out.push(node);
                    if out.len() >= SEARCH_RESULT_CAP as usize {
                        break;
                    }
                }
                if out.len() >= SEARCH_RESULT_CAP as usize {
                    break;
                }
            }

            // Level 4: column names inside tables/views — same id shape as
            // [`Self::list_object_children`]'s column nodes.
            let col_req = QueryRequest {
                sql: MssqlSession::search_columns_sql(db, opts.include_system),
                params: vec![serde_json::Value::String(like.clone())],
                plain_batch: false,
            };
            for set in self.query(&col_req).await? {
                for row in set.rows {
                    let (Some(col), Some(schema), Some(table)) = (
                        row.first().and_then(|v| v.as_str()),
                        row.get(1).and_then(|v| v.as_str()),
                        row.get(2).and_then(|v| v.as_str()),
                    ) else {
                        continue;
                    };
                    let id = encode_id(&[KIND_COLUMN, db, schema, table, col]);
                    let mut node = TreeNode::new(NodeId::new(id), "column", col.to_owned(), false);
                    // R3.3: the parent object's kind — the frontend derives the
                    // object-level ancestor id (`table:...` vs `view:...`) when
                    // revealing a column hit.
                    let parent_kind = row.get(3).and_then(|v| v.as_str()).unwrap_or("table");
                    node.meta.insert(
                        "parent_kind".into(),
                        serde_json::Value::String(parent_kind.to_owned()),
                    );
                    node.meta.insert(
                        "ancestors".into(),
                        serde_json::json!([
                            Self::search_ancestor_db(db),
                            Self::search_ancestor_schema(db, schema),
                            Self::search_ancestor_object(db, schema, table, parent_kind),
                        ]),
                    );
                    out.push(node);
                    if out.len() >= SEARCH_RESULT_CAP as usize {
                        break;
                    }
                }
                if out.len() >= SEARCH_RESULT_CAP as usize {
                    break;
                }
            }
        }
        Ok(out)
    }

    /// M3 Stage B: database-level completions — online databases only
    /// (`state = 0`, the same filter as [`Self::list_databases`]).
    async fn completion_databases(&self) -> DriverResult<Vec<CompletionItem>> {
        const SQL: &str = "SELECT name FROM sys.databases WHERE state = 0 ORDER BY name";
        let mut out = Vec::new();
        for set in self.query(&QueryRequest::sql(SQL)).await? {
            for row in set.rows {
                if let Some(name) = row.first().and_then(|v| v.as_str()) {
                    out.push(CompletionItem {
                        label: name.to_owned(),
                        kind: "database".into(),
                        owner: None,
                        detail: None,
                    });
                }
            }
        }
        Ok(out)
    }

    /// M3 Stage B: database-scoped completions — schemas + objects + columns
    /// of tables/views. Three small catalog queries, each carrying the `USE`
    /// prefix (single-`USE` contract, see [`Self::schemas_sql`]). System
    /// objects stay hidden (`is_ms_shipped = 0`; sys/information_schema
    /// schemas excluded) — the tree-consistent default.
    async fn completion_for_database(&self, db: &str) -> DriverResult<Vec<CompletionItem>> {
        let mut out = Vec::new();

        // Schemas (browse SQL reused verbatim). Owner = the database the
        // schema belongs to, so `FROM db.` can narrow to its schemas (R1.1).
        for set in self
            .query(&QueryRequest::sql(Self::schemas_sql(db, false)))
            .await?
        {
            for row in set.rows {
                if let Some(name) = row.first().and_then(|v| v.as_str()) {
                    out.push(CompletionItem {
                        label: name.to_owned(),
                        kind: "schema".into(),
                        owner: Some(db.to_owned()),
                        detail: None,
                    });
                }
            }
        }

        // Objects: tables, views, procedures, functions. Owner =
        // "schema.name" so `FROM db.schema.` resolves objects by path (R1.1).
        for set in self
            .query(&QueryRequest::sql(Self::completion_objects_sql(db)))
            .await?
        {
            for row in set.rows {
                let name = row.first().and_then(|v| v.as_str()).map(str::to_owned);
                let kind = row.get(1).and_then(|v| v.as_str()).map(str::to_owned);
                let schema = row.get(2).and_then(|v| v.as_str()).map(str::to_owned);
                if let (Some(name), Some(kind)) = (name, kind) {
                    out.push(CompletionItem {
                        owner: schema.map(|s| format!("{s}.{name}")),
                        label: name,
                        kind,
                        detail: None,
                    });
                }
            }
        }

        // Columns of every user table/view, with the schema-qualified owner
        // and type name so the editor can map `table.` / `alias.` prefixes.
        for set in self
            .query(&QueryRequest::sql(Self::completion_columns_sql(db)))
            .await?
        {
            for row in set.rows {
                let schema = row.first().and_then(|v| v.as_str()).map(str::to_owned);
                let table = row.get(1).and_then(|v| v.as_str()).map(str::to_owned);
                let column = row.get(2).and_then(|v| v.as_str()).map(str::to_owned);
                let type_name = row.get(3).and_then(|v| v.as_str()).map(str::to_owned);
                if let (Some(schema), Some(table), Some(column)) = (schema, table, column) {
                    out.push(CompletionItem {
                        label: column,
                        kind: "column".into(),
                        owner: Some(format!("{schema}.{table}")),
                        detail: type_name,
                    });
                }
            }
        }

        Ok(out)
    }

    /// Schema-listing SQL for `db`. Pure: the `USE` prefix comes from
    /// [`use_target`], which already carries the keyword — call sites must
    /// interpolate it directly and never prepend another `USE` (that yields
    /// `USE USE [db];` and Msg 156). Pinned by `schemas_sql_has_single_use`.
    fn schemas_sql(db: &str, include_system: bool) -> String {
        let mut sql = format!("{} SELECT name FROM sys.schemas", use_target(db));
        if !include_system {
            sql.push_str(" WHERE name NOT IN ('sys', 'information_schema')");
        }
        sql.push_str(" ORDER BY name");
        sql
    }

    /// R3.3 #23: object-search SQL for `db` — pure builder. Single `USE`
    /// (see [`Self::schemas_sql`]); same type set and shipped-filter as
    /// [`Self::list_objects`]; `TOP (cap)` + LIKE-on-name with escaped
    /// metacharacters; deterministic order (type rank, schema, name).
    /// Pinned by `search_sql_builders_carry_use_prefix_and_filters`.
    fn search_objects_sql(db: &str, include_system: bool) -> String {
        let mut sql = format!(
            "{} SELECT TOP ({SEARCH_RESULT_CAP}) o.name, \
                 SCHEMA_NAME(o.schema_id) AS schema_name, \
                 CASE o.type WHEN 'U' THEN 'table' WHEN 'V' THEN 'view' \
                      WHEN 'P' THEN 'procedure' ELSE 'function' END AS kind \
             FROM sys.objects o \
             WHERE o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF') \
               AND o.name LIKE @P1 ESCAPE '\\'",
            use_target(db)
        );
        if !include_system {
            sql.push_str(" AND o.is_ms_shipped = 0");
        }
        sql.push_str(
            " ORDER BY CASE o.type WHEN 'U' THEN 0 WHEN 'V' THEN 1 \
                  WHEN 'P' THEN 2 ELSE 3 END, SCHEMA_NAME(o.schema_id), o.name",
        );
        sql
    }

    /// R3.3 #23: column-search SQL for `db` — pure builder. Single `USE`;
    /// tables/views only; shipped objects hidden unless `include_system`;
    /// deterministic order (schema, table, column position).
    fn search_columns_sql(db: &str, include_system: bool) -> String {
        let mut sql = format!(
            "{} SELECT TOP ({SEARCH_RESULT_CAP}) c.name, \
                 SCHEMA_NAME(o.schema_id) AS schema_name, o.name AS table_name, \
                 CASE o.type WHEN 'U' THEN 'table' ELSE 'view' END AS parent_kind \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             WHERE o.type IN ('U', 'V') AND c.name LIKE @P1 ESCAPE '\\'",
            use_target(db)
        );
        if !include_system {
            sql.push_str(" AND o.is_ms_shipped = 0");
        }
        sql.push_str(" ORDER BY SCHEMA_NAME(o.schema_id), o.name, c.column_id");
        sql
    }

    /// Completion object-listing SQL for `db` — every user table/view/
    /// procedure/function across all schemas. Pure: the `USE` prefix comes
    /// from [`use_target`] (single-`USE` contract). System objects hidden;
    /// deterministic order pinned by the trailing ORDER BY (type rank, then
    /// schema, then name). Pinned by
    /// `completion_sql_builders_carry_use_prefix_and_filters`.
    fn completion_objects_sql(db: &str) -> String {
        // Column order is load-bearing: the parser reads name from column 0,
        // kind from column 1 and owner schema from column 2 (a live test
        // caught SCHEMA_NAME sitting in column 0, which made every object's
        // label its schema).
        format!(
            "{} SELECT o.name, \
             CASE o.type WHEN 'U' THEN 'table' WHEN 'V' THEN 'view' \
                  WHEN 'P' THEN 'procedure' ELSE 'function' END, \
             SCHEMA_NAME(o.schema_id) \
             FROM sys.objects o \
             WHERE o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF') \
               AND o.is_ms_shipped = 0 \
             ORDER BY CASE o.type WHEN 'U' THEN 0 WHEN 'V' THEN 1 WHEN 'P' THEN 2 ELSE 3 END, \
               SCHEMA_NAME(o.schema_id), o.name",
            use_target(db)
        )
    }

    /// Completion column-listing SQL for `db` — every column of every user
    /// table or view, with owner schema/table and type name. Pure: see
    /// [`Self::completion_objects_sql`]. Table/view only (`U`, `V`): module
    /// parameters live in `sys.parameters`, out of v1 scope.
    fn completion_columns_sql(db: &str) -> String {
        format!(
            "{} SELECT SCHEMA_NAME(o.schema_id), o.name, c.name, tp.name \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             JOIN sys.types tp ON tp.user_type_id = c.user_type_id \
             WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 \
             ORDER BY SCHEMA_NAME(o.schema_id), o.name, c.column_id",
            use_target(db)
        )
    }

    /// Foreign-key introspection SQL for `db` — identical in child browsing
    /// and DDL composition, so it lives here once. Pure: the `USE` prefix
    /// comes from `use_target` (single-`USE` contract, see `schemas_sql`).
    /// The referential-action descriptors on `sys.foreign_keys` are
    /// `delete_referential_action_desc` / `update_referential_action_desc`
    /// — NOT `delete_desc`/`update_desc` (Msg 207 otherwise). Column order
    /// is pinned by `group_fks`; the exact names by
    /// `fk_sql_matches_catalog_columns`.
    fn fk_sql(db: &str) -> String {
        format!(
            "{} \
             SELECT fk.name, rs.name, rt.name, pc.name, rc.name, \
                    fk.delete_referential_action_desc, \
                    fk.update_referential_action_desc \
             FROM sys.foreign_keys fk \
             JOIN sys.objects po ON po.object_id = fk.parent_object_id \
             JOIN sys.objects rt ON rt.object_id = fk.referenced_object_id \
             JOIN sys.schemas rs ON rs.schema_id = rt.schema_id \
             JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id \
             JOIN sys.columns pc ON pc.object_id = fk.parent_object_id \
               AND pc.column_id = fkc.parent_column_id \
             JOIN sys.columns rc ON rc.object_id = fk.referenced_object_id \
               AND rc.column_id = fkc.referenced_column_id \
             WHERE po.name = @P1 AND SCHEMA_NAME(po.schema_id) = @P2 \
             ORDER BY fk.name, fkc.constraint_column_id",
            use_target(db)
        )
    }

    /// M6: whole-database ER columns — every user table (`type = 'U'`, not
    /// Microsoft-shipped), engine column order. Fixed column order:
    /// 0 schema, 1 table, 2 column, 3 type, 4 is_nullable. Pure: the `USE`
    /// prefix comes from `use_target` (single-`USE` contract).
    fn diagram_columns_sql(db: &str) -> String {
        format!(
            "{} \
             SELECT SCHEMA_NAME(o.schema_id), o.name, c.name, tp.name, c.is_nullable \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             JOIN sys.types tp ON tp.user_type_id = c.user_type_id \
             WHERE o.type = 'U' AND o.is_ms_shipped = 0 \
             ORDER BY SCHEMA_NAME(o.schema_id), o.name, c.column_id",
            use_target(db)
        )
    }

    /// M6: primary-key columns for every user table. Fixed column order:
    /// 0 schema, 1 table, 2 column. Pure.
    fn diagram_pk_sql(db: &str) -> String {
        format!(
            "{} \
             SELECT SCHEMA_NAME(o.schema_id), o.name, col.name \
             FROM sys.indexes i \
             JOIN sys.objects o ON o.object_id = i.object_id \
             JOIN sys.index_columns ic \
               ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
             JOIN sys.columns col \
               ON col.object_id = ic.object_id AND col.column_id = ic.column_id \
             WHERE o.type = 'U' AND o.is_ms_shipped = 0 \
               AND i.is_primary_key = 1 AND ic.is_included_column = 0",
            use_target(db)
        )
    }

    /// M6: database-wide FK introspection — the same catalog facts as `fk_sql`
    /// (the shared gotcha: `*_referential_action_desc`, NOT `*_desc`), plus
    /// parent schema/table so edges wire the whole graph. Fixed column order:
    /// 0 parent schema, 1 parent table, 2 fk name, 3 ref schema, 4 ref table,
    /// 5 parent col, 6 ref col, 7 delete desc, 8 update desc; ordered by
    /// (fk name, constraint column id) — `group_diagram_edges` keeps the
    /// column pairs parallel. Pure.
    fn diagram_fks_sql(db: &str) -> String {
        format!(
            "{} \
             SELECT ps.name, po.name, fk.name, rs.name, rt.name, pc.name, rc.name, \
                    fk.delete_referential_action_desc, \
                    fk.update_referential_action_desc \
             FROM sys.foreign_keys fk \
             JOIN sys.objects po ON po.object_id = fk.parent_object_id \
             JOIN sys.schemas ps ON ps.schema_id = po.schema_id \
             JOIN sys.objects rt ON rt.object_id = fk.referenced_object_id \
             JOIN sys.schemas rs ON rs.schema_id = rt.schema_id \
             JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id \
             JOIN sys.columns pc ON pc.object_id = fk.parent_object_id \
               AND pc.column_id = fkc.parent_column_id \
             JOIN sys.columns rc ON rc.object_id = fk.referenced_object_id \
               AND rc.column_id = fkc.referenced_column_id \
             WHERE po.is_ms_shipped = 0 AND rt.is_ms_shipped = 0 \
             ORDER BY fk.name, fkc.constraint_column_id",
            use_target(db)
        )
    }

    /// Database level: schemas. `]` is escaped so a database name containing
    /// it cannot break out of the bracket-quoted identifier. When
    /// `!include_system`, `sys` and `information_schema` are hidden
    /// (server-side filtering — no client-side post-filtering of large
    /// catalogs).
    async fn list_schemas(&self, db: &str, opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
        if db.is_empty() {
            return Err(DriverError::Config("empty database name in node id".into()));
        }
        let sql = Self::schemas_sql(db, opts.include_system);

        let mut out = Vec::new();
        for set in self.query(&QueryRequest::sql(sql)).await? {
            for row in set.rows {
                if let Some(name) = row.first().and_then(|v| v.as_str()).map(str::to_owned) {
                    let id = encode_id(&[KIND_SCHEMA, db, &name]);
                    out.push(TreeNode::new(NodeId::new(id), "schema", name, true));
                }
            }
        }
        Ok(out)
    }

    /// Schema level: tables, views, procedures, and functions. Grouped
    /// U/V/P/other by type, then by name. `is_ms_shipped = 0` filters
    /// Microsoft-shipped objects when `!include_system`.
    async fn list_objects(
        &self,
        db: &str,
        schema: &str,
        opts: &BrowseOptions,
    ) -> DriverResult<Vec<TreeNode>> {
        if db.is_empty() || schema.is_empty() {
            return Err(DriverError::Config(
                "empty database or schema name in node id".into(),
            ));
        }
        let mut sql = format!(
            "{} SELECT o.name, \
             CASE o.type WHEN 'U' THEN 'table' WHEN 'V' THEN 'view' \
                  WHEN 'P' THEN 'procedure' ELSE 'function' END AS kind \
             FROM sys.objects o \
             WHERE SCHEMA_NAME(o.schema_id) = @P1 \
               AND o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF')",
            use_target(db)
        );
        if !opts.include_system {
            sql.push_str(" AND o.is_ms_shipped = 0");
        }
        sql.push_str(
            " ORDER BY CASE o.type WHEN 'U' THEN 0 WHEN 'V' THEN 1 WHEN 'P' THEN 2 ELSE 3 END, o.name",
        );

        let req = QueryRequest {
            sql,
            params: vec![serde_json::Value::String(schema.to_owned())],
            plain_batch: false,
        };
        let mut out = Vec::new();
        for set in self.query(&req).await? {
            for row in set.rows {
                let name = row.first().and_then(|v| v.as_str()).map(str::to_owned);
                let kind = row.get(1).and_then(|v| v.as_str()).map(str::to_owned);
                let (Some(name), Some(kind)) = (name, kind) else {
                    continue;
                };
                let container = kind == "table" || kind == "view";
                // The kind segment is what browse dispatches on: the CASE
                // expression yields exactly the KIND_* strings.
                let id = encode_id(&[&kind, db, schema, &name]);
                let mut node = TreeNode::new(NodeId::new(id), kind, name.clone(), container);
                if container {
                    node.meta.insert(
                        "qualified_name".into(),
                        serde_json::Value::String(format!("{schema}.{name}")),
                    );
                }
                out.push(node);
            }
        }
        Ok(out)
    }

    /// Object level: columns, indexes, and FKs of one table or view.
    /// `type_filter` is `'U'` (table) or `'V'` (view). All three queries are
    /// parameterized (@P1 = name, @P2 = schema, @P3 = type) and carry the
    /// `USE` prefix (validated by probe 6).
    async fn list_object_children(
        &self,
        db: &str,
        schema: &str,
        name: &str,
        type_filter: char,
        _opts: &BrowseOptions,
    ) -> DriverResult<Vec<TreeNode>> {
        if db.is_empty() || schema.is_empty() || name.is_empty() {
            return Err(DriverError::Config("empty name segment in node id".into()));
        }
        let type_str = type_filter.to_string();
        let params: Vec<serde_json::Value> = vec![
            serde_json::Value::String(name.to_owned()),
            serde_json::Value::String(schema.to_owned()),
            serde_json::Value::String(type_str),
        ];

        // -- columns ---------------------------------------------------------
        let col_sql = format!(
            "{} \
             SELECT c.name, tp.name, c.max_length, c.precision, c.scale, \
                    c.is_nullable, c.is_identity, c.is_computed, \
                    cc.definition, cc.is_persisted, dc.definition, \
                    CASE WHEN c.is_identity = 1 \
                      THEN IDENT_SEED(QUOTENAME(@P2) + N'.' + QUOTENAME(@P1)) END, \
                    CASE WHEN c.is_identity = 1 \
                      THEN IDENT_INCR(QUOTENAME(@P2) + N'.' + QUOTENAME(@P1)) END \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             JOIN sys.types tp ON tp.user_type_id = c.user_type_id \
             LEFT JOIN sys.computed_columns cc \
               ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
             LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 AND o.type = @P3 \
             ORDER BY c.column_id",
            use_target(db)
        );
        let col_req = QueryRequest {
            sql: col_sql,
            params: params.clone(),
            plain_batch: false,
        };

        // -- indexes + their parts (grouped client-side by index name) -------
        let ix_sql = format!(
            "{} \
             SELECT i.name, i.type_desc, i.is_unique, i.is_primary_key, \
                    i.is_unique_constraint, i.filter_definition, kc.is_enforced, \
                    col.name, ic.key_ordinal, ic.is_included_column \
             FROM sys.indexes i \
             JOIN sys.objects o ON o.object_id = i.object_id \
             JOIN sys.index_columns ic \
               ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
             JOIN sys.columns col \
               ON col.object_id = ic.object_id AND col.column_id = ic.column_id \
             LEFT JOIN sys.key_constraints kc \
               ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 AND o.type = @P3 \
               AND i.name IS NOT NULL AND i.is_hypothetical = 0 \
             ORDER BY i.name, ic.key_ordinal, ic.is_included_column",
            use_target(db)
        );
        let ix_req = QueryRequest {
            sql: ix_sql,
            params: params.clone(),
            plain_batch: false,
        };

        // -- foreign keys (column pairs grouped client-side by FK name) ------
        let fk_req = QueryRequest {
            sql: Self::fk_sql(db),
            params,
            plain_batch: false,
        };

        // Columns.
        let mut out = Vec::new();
        for set in self.query(&col_req).await? {
            for row in set.rows {
                let col = column_info_from_row(&row);
                let id = encode_id(&[KIND_COLUMN, db, schema, name, &col.name]);
                let mut node = TreeNode::new(NodeId::new(id), "column", col.name.clone(), false);
                attach_column_meta(&mut node, &col);
                out.push(node);
            }
        }

        // Indexes (grouped parts -> one node per index).
        let mut ix_rows: Vec<Vec<serde_json::Value>> = Vec::new();
        for set in self.query(&ix_req).await? {
            for row in set.rows {
                ix_rows.push(row);
            }
        }
        for index in group_index_parts(&ix_rows) {
            let id = encode_id(&[KIND_INDEX, db, schema, name, &index.name]);
            let mut node = TreeNode::new(NodeId::new(id), "index", index.name.clone(), false);
            attach_index_meta(&mut node, &index);
            out.push(node);
        }

        // Foreign keys.
        let mut fk_rows: Vec<Vec<serde_json::Value>> = Vec::new();
        for set in self.query(&fk_req).await? {
            for row in set.rows {
                fk_rows.push(row);
            }
        }
        for fk in group_fks(&fk_rows) {
            let id = encode_id(&[KIND_FK, db, schema, name, &fk.name]);
            let mut node = TreeNode::new(NodeId::new(id), "fk", fk.name.clone(), false);
            attach_fk_meta(&mut node, &fk);
            out.push(node);
        }

        Ok(out)
    }

    /// Compose `CREATE TABLE` DDL for one table (three introspection queries,
    /// then the pure composer). 0 columns = the table does not exist.
    async fn compose_table_ddl(&self, db: &str, schema: &str, table: &str) -> DriverResult<String> {
        let params: Vec<serde_json::Value> = vec![
            serde_json::Value::String(table.to_owned()),
            serde_json::Value::String(schema.to_owned()),
            serde_json::Value::String("U".to_owned()),
        ];

        let col_sql = format!(
            "{} \
             SELECT c.name, tp.name, c.max_length, c.precision, c.scale, \
                    c.is_nullable, c.is_identity, c.is_computed, \
                    cc.definition, cc.is_persisted, dc.definition, \
                    CASE WHEN c.is_identity = 1 \
                      THEN IDENT_SEED(QUOTENAME(@P2) + N'.' + QUOTENAME(@P1)) END, \
                    CASE WHEN c.is_identity = 1 \
                      THEN IDENT_INCR(QUOTENAME(@P2) + N'.' + QUOTENAME(@P1)) END \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             JOIN sys.types tp ON tp.user_type_id = c.user_type_id \
             LEFT JOIN sys.computed_columns cc \
               ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
             LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 AND o.type = @P3 \
             ORDER BY c.column_id",
            use_target(db)
        );
        let mut cols: Vec<DdlColumn> = Vec::new();
        for set in self
            .query(&QueryRequest {
                sql: col_sql,
                params: params.clone(),
                plain_batch: false,
            })
            .await?
        {
            for row in set.rows {
                cols.push(column_info_from_row(&row));
            }
        }
        if cols.is_empty() {
            return Err(DriverError::Config(format!(
                "table '{schema}.{table}' not found in database '{db}'"
            )));
        }

        let ix_sql = format!(
            "{} \
             SELECT i.name, i.type_desc, i.is_unique, i.is_primary_key, \
                    i.is_unique_constraint, i.filter_definition, kc.is_enforced, \
                    col.name, ic.key_ordinal, ic.is_included_column \
             FROM sys.indexes i \
             JOIN sys.objects o ON o.object_id = i.object_id \
             JOIN sys.index_columns ic \
               ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
             JOIN sys.columns col \
               ON col.object_id = ic.object_id AND col.column_id = ic.column_id \
             LEFT JOIN sys.key_constraints kc \
               ON kc.parent_object_id = i.object_id AND kc.unique_index_id = i.index_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 AND o.type = @P3 \
               AND i.name IS NOT NULL AND i.is_hypothetical = 0 \
             ORDER BY i.name, ic.key_ordinal, ic.is_included_column",
            use_target(db)
        );
        let mut ix_rows: Vec<Vec<serde_json::Value>> = Vec::new();
        for set in self
            .query(&QueryRequest {
                sql: ix_sql,
                params: params.clone(),
                plain_batch: false,
            })
            .await?
        {
            for row in set.rows {
                ix_rows.push(row);
            }
        }
        let indexes = group_index_parts(&ix_rows);

        let fk_sql = Self::fk_sql(db);
        let mut fk_rows: Vec<Vec<serde_json::Value>> = Vec::new();
        for set in self
            .query(&QueryRequest {
                sql: fk_sql,
                params,
                plain_batch: false,
            })
            .await?
        {
            for row in set.rows {
                fk_rows.push(row);
            }
        }
        let fks = group_fks(&fk_rows);

        Ok(compose_table_ddl(schema, table, &cols, &indexes, &fks))
    }

    /// Stored module definition (view / procedure / function), verbatim.
    async fn module_definition(
        &self,
        db: &str,
        schema: &str,
        name: &str,
        type_filter: &str,
    ) -> DriverResult<String> {
        let sql = format!(
            "{} \
             SELECT m.definition \
             FROM sys.sql_modules m \
             JOIN sys.objects o ON o.object_id = m.object_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 \
               AND o.type IN ({type_filter})",
            use_target(db)
        );
        let req = QueryRequest {
            sql,
            params: vec![
                serde_json::Value::String(name.to_owned()),
                serde_json::Value::String(schema.to_owned()),
            ],
            plain_batch: false,
        };
        for set in self.query(&req).await? {
            if let Some(def) = set
                .rows
                .first()
                .and_then(|r| r.first().and_then(|v| v.as_str()))
            {
                return Ok(def.to_owned());
            }
        }
        Err(DriverError::Config(format!(
            "no definition found for '{schema}.{name}' in database '{db}'"
        )))
    }

    /// M4 Stage A: the work behind [`Session::grid_open`] for one table or
    /// view. Four catalog queries plus the row query, all carrying the
    /// `USE [db]` prefix (single-`USE` contract). The ROW QUERY's result
    /// columns define the final column order; catalog metadata is merged by
    /// name onto that order so meta and page can never disagree positionally.
    /// A missing catalog match degrades to conservative defaults (nullable,
    /// not identity, not computed, no default) — honest over guessing.
    #[allow(clippy::too_many_arguments)]
    async fn grid_open_for(
        &self,
        db: &str,
        schema: &str,
        name: &str,
        is_view: bool,
        offset: i64,
        limit: i64,
        sort: Option<GridSort>,
    ) -> DriverResult<GridOpen> {
        if db.is_empty() || schema.is_empty() || name.is_empty() {
            return Err(DriverError::Config("empty name segment in node id".into()));
        }
        // Catalog + key columns come from the shared helper so the save path
        // (Stage B) re-queries exactly the same metadata shape.
        let (catalog, key_names) = self.grid_catalog_and_key_for(db, schema, name).await?;

        // -- row count ----------------------------------------------------------
        // A hint only: a non-timeout failure (e.g. missing VIEW DATABASE STATE)
        // degrades to None — the UI hides the count rather than guessing. A
        // timeout still discards per the M0 policy, so it propagates.
        let count_sql = format!(
            "{} \
             SELECT SUM(p.row_count) \
             FROM sys.dm_db_partition_stats p \
             JOIN sys.objects o ON o.object_id = p.object_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 \
               AND p.index_id IN (0, 1)",
            use_target(db)
        );
        let total_rows = match self
            .query(&QueryRequest {
                sql: count_sql,
                params: vec![
                    serde_json::Value::String(name.to_owned()),
                    serde_json::Value::String(schema.to_owned()),
                ],
                plain_batch: false,
            })
            .await
        {
            Ok(sets) => grid_total_from_sets(&sets),
            Err(e) if matches!(e, DriverError::Timeout { .. }) => return Err(e),
            Err(_) => None,
        };

        // -- the row page --------------------------------------------------------
        // M4 Stage F: a client-requested sort wins; otherwise key columns win
        // verbatim (deterministic), else every sortable column, else the
        // unordered-scan fallback. All branches still paginate.
        let order_clause = match &sort {
            Some(s) => format!("ORDER BY {}", resolve_grid_sort(s, &catalog)?),
            None => {
                let order_cols = grid_order_columns(&key_names, &catalog);
                if order_cols.is_empty() {
                    // Every column unsortable (or no columns at all): paginate.
                    "ORDER BY (SELECT NULL)".to_owned()
                } else {
                    format!("ORDER BY {}", quote_ident_list(&order_cols))
                }
            }
        };
        let row_sql = format!(
            "{} SELECT * FROM {}.{} {} OFFSET @P1 ROWS FETCH NEXT @P2 ROWS ONLY",
            use_target(db),
            quote_ident(schema),
            quote_ident(name),
            order_clause
        );
        // SQL Server rejects `FETCH NEXT 0 ROWS ONLY` (Msg 10744, probed
        // live): fetch at least one row and trim below, so a limit of 0 — or
        // a negative clamped to it — yields an empty page, not an error.
        let page_params: Vec<serde_json::Value> = vec![
            serde_json::Value::from(offset),
            serde_json::Value::from(limit.max(1)),
        ];
        let sets = self
            .query(&QueryRequest {
                sql: row_sql,
                params: page_params,
                plain_batch: false,
            })
            .await?;
        // `USE` produces no result set; the SELECT always does.
        let mut set = sets
            .into_iter()
            .next()
            .ok_or_else(|| DriverError::engine(ENGINE, "grid row query returned no result set"))?;
        if limit <= 0 {
            set.rows.clear();
        }

        // -- assemble -----------------------------------------------------------
        let catalog_by_name: std::collections::HashMap<&str, &GridCatalogColumn> =
            catalog.iter().map(|c| (c.name.as_str(), c)).collect();
        let columns: Vec<GridColumn> = set
            .columns
            .iter()
            .map(|cm| match catalog_by_name.get(cm.name.as_str()) {
                Some(cat) => GridColumn {
                    name: cm.name.clone(),
                    type_tag: grid_type_tag(
                        &cat.type_name,
                        cat.max_length,
                        cat.precision,
                        cat.scale,
                    ),
                    nullable: cat.nullable,
                    identity: cat.identity,
                    computed: cat.computed,
                    default: cat.default_def.clone(),
                },
                // Defensive: catalog miss keeps the engine's own display tag.
                None => GridColumn {
                    name: cm.name.clone(),
                    type_tag: cm.type_tag.clone(),
                    nullable: true,
                    identity: false,
                    computed: false,
                    default: None,
                },
            })
            .collect();

        Ok(GridOpen {
            meta: GridMeta {
                columns,
                key_columns: key_column_indices(&key_names, &set.columns),
                read_only_reason: if is_view {
                    Some("views are read-only".to_owned())
                } else {
                    None
                },
            },
            page: GridPage {
                columns: set.columns,
                rows: set.rows,
                total_rows,
                warning: if key_names.is_empty() {
                    Some("no primary key - row order across pages is not guaranteed".to_owned())
                } else {
                    None
                },
            },
        })
    }

    /// Column catalog + primary-key names for one target — the two metadata
    /// queries [`MssqlSession::grid_open_for`] runs first. Shared by open and
    /// save so both paths see exactly the same metadata shape (Stage B re-
    /// queries strictly on every save; drift surfaces as a clear Config error
    /// instead of Msg 207). Both queries carry the `USE [db]` prefix and bind
    /// name/schema as parameters.
    async fn grid_catalog_and_key_for(
        &self,
        db: &str,
        schema: &str,
        name: &str,
    ) -> DriverResult<(Vec<GridCatalogColumn>, Vec<String>)> {
        let target_params: Vec<serde_json::Value> = vec![
            serde_json::Value::String(name.to_owned()),
            serde_json::Value::String(schema.to_owned()),
        ];

        // -- column catalog (edit metadata) ----------------------------------
        let col_sql = format!(
            "{} \
             SELECT c.name, tp.name, c.max_length, c.precision, c.scale, \
                    c.is_nullable, c.is_identity, c.is_computed, \
                    cc.definition, dc.definition \
             FROM sys.columns c \
             JOIN sys.objects o ON o.object_id = c.object_id \
             JOIN sys.types tp ON tp.user_type_id = c.user_type_id \
             LEFT JOIN sys.computed_columns cc \
               ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
             LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 \
             ORDER BY c.column_id",
            use_target(db)
        );
        let mut catalog: Vec<GridCatalogColumn> = Vec::new();
        for set in self
            .query(&QueryRequest {
                sql: col_sql,
                params: target_params.clone(),
                plain_batch: false,
            })
            .await?
        {
            for row in set.rows {
                catalog.push(grid_catalog_from_row(&row));
            }
        }

        // -- primary key columns (key order) ----------------------------------
        let pk_sql = format!(
            "{} \
             SELECT col.name \
             FROM sys.indexes i \
             JOIN sys.objects o ON o.object_id = i.object_id \
             JOIN sys.index_columns ic \
               ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
             JOIN sys.columns col \
               ON col.object_id = ic.object_id AND col.column_id = ic.column_id \
             WHERE o.name = @P1 AND SCHEMA_NAME(o.schema_id) = @P2 \
               AND i.is_primary_key = 1 AND ic.is_included_column = 0 \
             ORDER BY ic.key_ordinal",
            use_target(db)
        );
        let mut key_names: Vec<String> = Vec::new();
        for set in self
            .query(&QueryRequest {
                sql: pk_sql,
                params: target_params,
                plain_batch: false,
            })
            .await?
        {
            for row in set.rows {
                if let Some(n) = row.first().and_then(|v| v.as_str()) {
                    key_names.push(n.to_owned());
                }
            }
        }

        Ok((catalog, key_names))
    }

    /// M4 Stage B: transactional diff-save for one table target (m4-crud-grid.md
    /// task 4). One dispatch = one mega-batch — fully serialized against every
    /// other command on this shared session (the pool hands out cloned `Arc`s;
    /// statement-at-a-time would interleave inside the open transaction) and
    /// exactly one round-trip. The batch shape is probe-verified end-to-end
    /// (probes 1–7): TRY/CATCH + table-variable capture is trigger-proof, so
    /// the client parses the LAST three row sets regardless of what a mid-
    /// batch trigger injects. Any conflict rolls back EVERY change; server
    /// errors surface verbatim via THROW.
    async fn grid_save_for(
        &self,
        db: &str,
        schema: &str,
        name: &str,
        changes: Vec<GridChange>,
        force: bool,
    ) -> DriverResult<GridSaveResult> {
        if db.is_empty() || schema.is_empty() || name.is_empty() {
            return Err(DriverError::Config("empty name segment in node id".into()));
        }
        // Empty changes: success no-op short-circuit — nothing to validate,
        // nothing to dispatch.
        if changes.is_empty() {
            return Ok(GridSaveResult {
                committed: true,
                conflict_indices: Vec::new(),
                inserted_ids: Vec::new(),
            });
        }

        // Strict catalog re-query (same queries the grid open runs). Every
        // name in every change is validated against it below.
        let (catalog, key_names) = self.grid_catalog_and_key_for(db, schema, name).await?;
        if catalog.is_empty() {
            return Err(DriverError::Config(format!(
                "table [{schema}].[{name}] was not found or has no columns"
            )));
        }

        let (sql, params) =
            grid_save_batch(db, schema, name, &catalog, &key_names, &changes, force)?;
        let sets = self.query(&QueryRequest { sql, params, plain_batch: false }).await?;
        parse_save_sets(sets)
    }
}

/// `USE [db];` batch prefix with `]` doubled. Every catalog/DDL query carries
/// it so the session's default database (often `master`) cannot leak in.
/// The keyword is part of the prefix: call sites interpolate it directly
/// (`format!("{} SELECT ...", use_target(db))`), never `format!("USE {}; ...")`.
fn use_target(db: &str) -> String {
    format!("USE [{}];", db.replace(']', "]]"))
}

/// DDL batch prefix: `USE [db];` then `GO`, so the DDL itself is the first
/// statement of its batch (`CREATE VIEW` must be first in a batch) and the
/// session's default database cannot leak in.
fn ddl_batch_prefix(db: &str) -> String {
    format!("USE [{}];\nGO\n", db.replace(']', "]]"))
}

// ---------------------------------------------------------------------------
// M4 CRUD grid (Stage A) — pure helpers, unit-tested offline
// ---------------------------------------------------------------------------

/// System types that cannot appear in ORDER BY. Probed live on SQL Server
/// 2025 Express: text/ntext/image Msg 306, geometry/geography Msg 249, xml
/// Msg 305, json Msg 13636, vector Msg 42213. Every one of them is ALSO
/// invalid as an index key column (Msg 1919), so a primary key never contains
/// an unsortable type — the grid's ORDER BY fallback stays deterministic.
const GRID_UNSORTABLE_TYPES: &[&str] = &[
    "text",
    "ntext",
    "image",
    "geometry",
    "geography",
    "xml",
    "json",
    "vector",
];

/// M4 Stage F: resolve a client-requested sort against the engine's column
/// catalog. Matching is case-insensitive (the catalog is authoritative — the
/// client may send any casing); an unknown column or an unsortable type
/// (`GRID_UNSORTABLE_TYPES`, probed Msg 306/305/13636/…) is a Config error the
/// UI surfaces verbatim. Returns the full ORDER BY expression, e.g. `[Id] ASC`.
fn resolve_grid_sort(
    sort: &GridSort,
    catalog: &[GridCatalogColumn],
) -> Result<String, DriverError> {
    let col = catalog
        .iter()
        .find(|c| !c.name.is_empty() && c.name.eq_ignore_ascii_case(&sort.column));
    let col = match col {
        Some(c) => c,
        None => {
            return Err(DriverError::Config(format!(
                "cannot sort by '{}': no such column",
                sort.column
            )))
        }
    };
    if GRID_UNSORTABLE_TYPES.contains(&col.type_name.to_ascii_lowercase().as_str()) {
        return Err(DriverError::Config(format!(
            "cannot sort by '{}': type {} is not sortable",
            col.name, col.type_name
        )));
    }
    let dir = match sort.direction {
        SortDirection::Asc => "ASC",
        SortDirection::Desc => "DESC",
    };
    Ok(format!("{} {}", quote_ident(&col.name), dir))
}

/// One row of the grid column-catalog query (see [`MssqlSession::grid_open_for`]).
struct GridCatalogColumn {
    name: String,
    /// System type name as `sys.types.name` reports it.
    type_name: String,
    max_length: i64,
    precision: i64,
    scale: i64,
    nullable: bool,
    identity: bool,
    computed: bool,
    default_def: Option<String>,
}

/// Parse one catalog row. Defensive: missing/odd cells degrade to the
/// conservative defaults (empty name, `"unknown"` type, zeros) — a grid must
/// open even when metadata is thin. Column order matches the query:
/// 0 name, 1 type, 2 max_length, 3 precision, 4 scale, 5 is_nullable,
/// 6 is_identity, 7 is_computed, 8 computed_def (unused), 9 default_def.
fn grid_catalog_from_row(row: &[serde_json::Value]) -> GridCatalogColumn {
    let get_str = |i: usize| row.get(i).and_then(|v| v.as_str()).map(str::to_owned);
    let get_bool = |i: usize| row.get(i).and_then(|v| v.as_bool()).unwrap_or(false);
    let get_i64 = |i: usize| row.get(i).and_then(|v| v.as_i64()).unwrap_or(0);
    GridCatalogColumn {
        name: get_str(0).unwrap_or_default(),
        type_name: get_str(1).unwrap_or_else(|| "unknown".to_owned()),
        max_length: get_i64(2),
        precision: get_i64(3),
        scale: get_i64(4),
        nullable: get_bool(5),
        identity: get_bool(6),
        computed: get_bool(7),
        default_def: get_str(9),
    }
}

/// Display type tag for a grid column: SQL-style name with length/precision
/// where the engine parameterizes it (`nvarchar(50)`, `decimal(18,2)`). Pure
/// and display-only — never used for logic (same contract as
/// [`ColumnMeta::type_tag`]). `max_length` is sys.columns.max_length in BYTES;
/// n-char types report bytes, so chars are half. -1 means MAX/unbounded.
fn grid_type_tag(type_name: &str, max_length: i64, precision: i64, scale: i64) -> String {
    match type_name {
        "varchar" | "char" | "varbinary" | "binary" => {
            if max_length < 0 {
                format!("{type_name}(max)")
            } else {
                format!("{type_name}({max_length})")
            }
        }
        "nvarchar" | "nchar" => {
            if max_length < 0 {
                format!("{type_name}(max)")
            } else {
                format!("{type_name}({})", max_length / 2)
            }
        }
        "decimal" | "numeric" => format!("{type_name}({precision},{scale})"),
        _ => type_name.to_owned(),
    }
}

/// ORDER BY column names for grid paging. Key columns win verbatim when
/// present — every keyable type is sortable (probed: the unsortable denylist
/// cannot be an index key column, Msg 1919). Otherwise: all columns minus the
/// denylist. An empty result means the caller paginates with
/// `ORDER BY (SELECT NULL)` (probed valid with OFFSET/FETCH). Pure.
fn grid_order_columns(key: &[String], catalog: &[GridCatalogColumn]) -> Vec<String> {
    if !key.is_empty() {
        return key.to_vec();
    }
    catalog
        .iter()
        .filter(|c| !GRID_UNSORTABLE_TYPES.contains(&c.type_name.as_str()))
        .map(|c| c.name.clone())
        .collect()
}

/// Bracket-quote each name and join into an ORDER BY body.
fn quote_ident_list(names: &[String]) -> String {
    names
        .iter()
        .map(|n| quote_ident(n))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Row count from the count query: first cell of the first row, `None` when
/// NULL/missing (views and empty metadata yield NULL — the UI hides it).
fn grid_total_from_sets(sets: &[RowSet]) -> Option<u64> {
    sets.first()
        .and_then(|s| s.rows.first())
        .and_then(|r| r.first())
        .and_then(|v| v.as_u64())
}

/// Indices of the key columns within the page's column order, in key order.
/// A key name absent from the page is skipped (defensive; `SELECT *` of a
/// table/view always includes every catalog column).
fn key_column_indices(key: &[String], page_columns: &[ColumnMeta]) -> Vec<usize> {
    key.iter()
        .filter_map(|k| page_columns.iter().position(|c| c.name == *k))
        .collect()
}

// ---------------------------------------------------------------------------
// M4 CRUD grid (Stage B) — save mega-batch, pure helpers, unit-tested offline
// ---------------------------------------------------------------------------

/// System types whose values must travel as inline `0x…` literals instead of
/// bound parameters. Probed live: an nvarchar-bound parameter NEVER matches a
/// varbinary column (P4 — type precedence sends the other way), so binary-
/// family cells are validated hex strings emitted as literals in INSERT
/// VALUES, UPDATE SET and WHERE alike. `image` also sits in
/// [`GRID_UNSORTABLE_TYPES`], so it never reaches a conflict WHERE at all;
/// `timestamp` IS comparable with `=` (P27) and joins the WHERE as a literal.
const GRID_BINARY_TYPES: &[&str] = &["binary", "varbinary", "image", "timestamp"];

/// Validate one grid cell destined for a binary column: the grid renders
/// binary as a lowercase hex string, so anything else is drift. Returns the
/// `0x…` literal text (an empty string is `0x`, probed valid per P19) or the
/// `NULL` literal for a null cell. Pure.
fn grid_hex_literal(col: &str, value: &serde_json::Value) -> DriverResult<String> {
    match value {
        serde_json::Value::Null => Ok("NULL".to_owned()),
        serde_json::Value::String(s) => {
            let bytes = s.as_bytes();
            if bytes.len() % 2 != 0 || !bytes.iter().all(u8::is_ascii_hexdigit) {
                return Err(DriverError::Config(format!(
                    "column '{col}': binary value must be an even-length hex string"
                )));
            }
            Ok(format!("0x{s}"))
        }
        _ => Err(DriverError::Config(format!(
            "column '{col}': expected a hex string for a binary column"
        ))),
    }
}

/// Every key column must be present in an update/delete `original` row — the
/// conflict WHERE cannot address the row without it. Pure.
fn require_key_cells(
    key_names: &[String],
    original: &[(String, serde_json::Value)],
    index: usize,
) -> DriverResult<()> {
    for key in key_names {
        if !original.iter().any(|(col, _)| col == key) {
            return Err(DriverError::Config(format!(
                "change #{index}: key column '{key}' missing from the original row"
            )));
        }
    }
    Ok(())
}

/// Look one change cell's column up in the catalog. A miss is schema drift —
/// a clear Config message beats Msg 207. Pure.
fn grid_lookup<'a>(
    by_name: &std::collections::HashMap<&'a str, &'a GridCatalogColumn>,
    index: usize,
    col: &str,
    schema: &str,
    name: &str,
) -> DriverResult<&'a GridCatalogColumn> {
    by_name.get(col).copied().ok_or_else(|| {
        DriverError::Config(format!(
            "change #{index}: column '{col}' is not in [{schema}].[{name}] (schema drift — reload the grid)"
        ))
    })
}

/// Emit one value into SQL text. A JSON null NEVER binds a parameter: it
/// emits the untyped `NULL` literal for every column type (probe N1/N2 — a
/// typed bigint NULL param on the RPC path raises Msg 8114 "Error converting
/// data type nvarchar to bigint" against nvarchar columns holding
/// non-convertible rows, while the inline literal converts to anything).
/// Binary-family columns get a validated inline `0x…` literal (never a bound
/// param — P4); every other non-null value binds as the next `@Pn` parameter
/// and the returned fragment references it. Pure apart from pushing the bound
/// value onto `params`.
fn grid_save_value(
    col: &GridCatalogColumn,
    value: &serde_json::Value,
    params: &mut Vec<serde_json::Value>,
) -> DriverResult<String> {
    if value.is_null() {
        return Ok("NULL".to_owned());
    }
    if GRID_BINARY_TYPES.contains(&col.type_name.as_str()) {
        return grid_hex_literal(&col.name, value);
    }
    params.push(value.clone());
    Ok(format!("@P{}", params.len()))
}

/// NULL-safe equality fragment for one original column: plain `=` fails on
/// NULL originals, so every condition is `(col = v OR (col IS NULL AND v IS
/// NULL))`. The value fragment appears three times but binds ONE parameter
/// (reused) or is an inline literal. Pure.
fn grid_null_safe_eq(quoted_col: &str, value_sql: &str) -> String {
    format!(
        "({c} = {v} OR ({c} IS NULL AND {v} IS NULL))",
        c = quoted_col,
        v = value_sql
    )
}

/// Build one save mega-batch for `changes` against `[schema].[name]`. Pure:
/// catalog + key columns + changes in, SQL text + bound parameters out.
///
/// Shape (probe-verified end-to-end — probes 1–7, including the parameterized
/// sp_executesql simulation P25/P26 that mirrors the tiberius RPC path):
///
/// ```text
/// USE [db];
/// BEGIN TRY
///   BEGIN TRAN;
///   DECLARE @navicator_conflicts TABLE(change_index int PRIMARY KEY);
///   DECLARE @navicator_ids TABLE(change_index int, id numeric(38,0));
///   DECLARE @navicator_committed bit = 0;
///   [SET IDENTITY_INSERT t ON;    <- before the first explicit-identity insert]
///   <DML per change>
///     UPDATE/DELETE each followed by: IF @@ROWCOUNT = 0 INSERT INTO @navicator_conflicts VALUES (i);
///     every INSERT into an identity table followed by: INSERT INTO @navicator_ids SELECT i, SCOPE_IDENTITY();
///   [SET IDENTITY_INSERT t OFF;   <- after the last DML when ON was emitted]
///   IF EXISTS (SELECT 1 FROM @navicator_conflicts) BEGIN ROLLBACK TRAN; END
///   ELSE BEGIN COMMIT TRAN; SET @navicator_committed = 1; END;
///   SELECT @navicator_committed AS navicator_committed;
///   SELECT change_index FROM @navicator_conflicts ORDER BY change_index;
///   SELECT change_index, id FROM @navicator_ids ORDER BY change_index;
/// END TRY
/// BEGIN CATCH
///   IF @@TRANCOUNT > 0 ROLLBACK TRAN;
///   [SET IDENTITY_INSERT t OFF;   <- defensive, only when ON was emitted]
///   THROW;
/// END CATCH;
/// ```
///
/// Rules baked in (all probe-backed): any 0-row UPDATE/DELETE records a
/// conflict and the WHOLE batch rolls back (P15/P23/P26); explicit identity
/// values open the IDENTITY_INSERT window (P3/P16), NULL identity cells are
/// omitted entirely (P22 — Msg 339 without ON); computed columns are skipped
/// in SET and INSERT lists; unsortable types stay out of conflict WHEREs;
/// `force` keeps key-only WHERE conditions (no-op without keys).
fn grid_save_batch(
    db: &str,
    schema: &str,
    name: &str,
    catalog: &[GridCatalogColumn],
    key_names: &[String],
    changes: &[GridChange],
    force: bool,
) -> DriverResult<(String, Vec<serde_json::Value>)> {
    let by_name: std::collections::HashMap<&str, &GridCatalogColumn> =
        catalog.iter().map(|c| (c.name.as_str(), c)).collect();

    // -- validation pass ------------------------------------------------------
    for (i, ch) in changes.iter().enumerate() {
        match ch {
            GridChange::Update { original, changed } => {
                if original.is_empty() {
                    return Err(DriverError::Config(format!(
                        "change #{i}: empty original row — cannot build a conflict check"
                    )));
                }
                require_key_cells(key_names, original, i)?;
                for (col, _) in original.iter().chain(changed.iter()) {
                    grid_lookup(&by_name, i, col, schema, name)?;
                }
            }
            GridChange::Insert { cells } => {
                for (col, _) in cells.iter() {
                    grid_lookup(&by_name, i, col, schema, name)?;
                }
            }
            GridChange::Delete { original } => {
                if original.is_empty() {
                    return Err(DriverError::Config(format!(
                        "change #{i}: empty original row — cannot address the row"
                    )));
                }
                require_key_cells(key_names, original, i)?;
                for (col, _) in original.iter() {
                    grid_lookup(&by_name, i, col, schema, name)?;
                }
            }
        }
    }

    // -- DML section ----------------------------------------------------------
    let table = format!("{}.{}", quote_ident(schema), quote_ident(name));
    let has_identity = catalog.iter().any(|c| c.identity);
    let mut body = String::new();
    let mut params: Vec<serde_json::Value> = Vec::new();
    let mut identity_on = false;

    for (i, ch) in changes.iter().enumerate() {
        match ch {
            GridChange::Update { original, changed } => {
                // SET list: the changed cells minus computed columns. A
                // duplicate cell is superseded by its last occurrence so a
                // pathological payload can never raise Msg 174. An empty (or
                // fully computed) result skips the statement entirely — the
                // table-variable design keeps change indices aligned.
                let mut last: std::collections::HashMap<&str, usize> =
                    std::collections::HashMap::new();
                for (pos, (col, _)) in changed.iter().enumerate() {
                    last.insert(col.as_str(), pos);
                }
                let mut set_frags: Vec<String> = Vec::new();
                for (pos, (col_name, value)) in changed.iter().enumerate() {
                    if last.get(col_name.as_str()) != Some(&pos) {
                        continue;
                    }
                    let col = grid_lookup(&by_name, i, col_name, schema, name)?;
                    if col.computed {
                        continue; // computed columns are never written.
                    }
                    set_frags.push(format!(
                        "{} = {}",
                        quote_ident(col_name),
                        grid_save_value(col, value, &mut params)?
                    ));
                }
                if set_frags.is_empty() {
                    continue; // nothing to write — skip the statement.
                }

                // Conflict WHERE: NULL-safe equality on every comparable
                // original column (keys included — they are part of the full
                // row), minus unsortable types. `force` drops the non-key
                // conditions and keeps key-only; a no-op without keys (there
                // is no key-only fallback).
                let mut all_frags: Vec<String> = Vec::new();
                let mut key_frags: Vec<String> = Vec::new();
                for (col_name, value) in original.iter() {
                    let col = grid_lookup(&by_name, i, col_name, schema, name)?;
                    if GRID_UNSORTABLE_TYPES.contains(&col.type_name.as_str()) {
                        continue; // cannot be compared with `=` reliably.
                    }
                    let frag = grid_null_safe_eq(
                        &quote_ident(col_name),
                        &grid_save_value(col, value, &mut params)?,
                    );
                    all_frags.push(frag.clone());
                    if key_names.iter().any(|k| k == col_name) {
                        key_frags.push(frag);
                    }
                }
                let where_frags: &[String] = if force && !key_frags.is_empty() {
                    &key_frags
                } else {
                    &all_frags
                };
                if where_frags.is_empty() {
                    return Err(DriverError::Config(format!(
                        "change #{i}: no comparable columns in the original row — cannot address it safely"
                    )));
                }
                body.push_str(&format!(
                    "UPDATE {table} SET {} WHERE {};\nIF @@ROWCOUNT = 0 INSERT INTO @navicator_conflicts VALUES ({i});\n",
                    set_frags.join(", "),
                    where_frags.join(" AND ")
                ));
            }
            GridChange::Delete { original } => {
                // Key columns when present, else every comparable column (heap
                // safety). `force` is a no-op here: the key-only WHERE is
                // already what a delete uses.
                let mut where_frags: Vec<String> = Vec::new();
                if !key_names.is_empty() {
                    for key in key_names {
                        let value = original
                            .iter()
                            .find(|(col, _)| col == key)
                            .map(|(_, v)| v)
                            .expect("validated above");
                        let col = grid_lookup(&by_name, i, key, schema, name)?;
                        where_frags.push(grid_null_safe_eq(
                            &quote_ident(key),
                            &grid_save_value(col, value, &mut params)?,
                        ));
                    }
                } else {
                    for (col_name, value) in original.iter() {
                        let col = grid_lookup(&by_name, i, col_name, schema, name)?;
                        if GRID_UNSORTABLE_TYPES.contains(&col.type_name.as_str()) {
                            continue;
                        }
                        where_frags.push(grid_null_safe_eq(
                            &quote_ident(col_name),
                            &grid_save_value(col, value, &mut params)?,
                        ));
                    }
                }
                if where_frags.is_empty() {
                    return Err(DriverError::Config(format!(
                        "change #{i}: no comparable columns in the original row — cannot address it safely"
                    )));
                }
                body.push_str(&format!(
                    "DELETE FROM {table} WHERE {};\nIF @@ROWCOUNT = 0 INSERT INTO @navicator_conflicts VALUES ({i});\n",
                    where_frags.join(" AND ")
                ));
            }
            GridChange::Insert { cells } => {
                // Column list: user-provided cells minus computed columns. A
                // NULL identity cell is OMITTED entirely (P22: an explicit
                // NULL without IDENTITY_INSERT ON raises Msg 339). An explicit
                // non-null identity value opens the SET IDENTITY_INSERT window
                // (ON before the first such insert, OFF after the last DML;
                // P16 verified the error path under ON). Duplicate cells are
                // superseded by their last occurrence.
                let mut last: std::collections::HashMap<&str, usize> =
                    std::collections::HashMap::new();
                for (pos, (col, _)) in cells.iter().enumerate() {
                    last.insert(col.as_str(), pos);
                }
                let mut col_frags: Vec<String> = Vec::new();
                let mut val_frags: Vec<String> = Vec::new();
                let mut explicit_identity = false;
                for (pos, (col_name, value)) in cells.iter().enumerate() {
                    if last.get(col_name.as_str()) != Some(&pos) {
                        continue;
                    }
                    let col = grid_lookup(&by_name, i, col_name, schema, name)?;
                    if col.computed {
                        continue; // computed columns are never written.
                    }
                    if col.identity && matches!(value, serde_json::Value::Null) {
                        continue; // omit: the identity generates (P22).
                    }
                    if col.identity {
                        explicit_identity = true;
                    }
                    col_frags.push(quote_ident(col_name));
                    val_frags.push(grid_save_value(col, value, &mut params)?);
                }
                if explicit_identity && !identity_on {
                    body.push_str(&format!("SET IDENTITY_INSERT {table} ON;\n"));
                    identity_on = true;
                }
                if col_frags.is_empty() {
                    // Nothing user-provided (or all computed): every column
                    // takes its default (P18b verified DEFAULT VALUES).
                    body.push_str(&format!("INSERT INTO {table} DEFAULT VALUES;\n"));
                } else {
                    body.push_str(&format!(
                        "INSERT INTO {table} ({}) VALUES ({});\n",
                        col_frags.join(", "),
                        val_frags.join(", ")
                    ));
                }
                if has_identity {
                    // Uniform capture path: every insert into an identity table
                    // records its generated value (SCOPE_IDENTITY under ON
                    // returns the explicit value, P3). Only when the target
                    // HAS an identity column — a stale session value must not
                    // leak in otherwise.
                    body.push_str(&format!(
                        "INSERT INTO @navicator_ids SELECT {i}, SCOPE_IDENTITY();\n"
                    ));
                }
            }
        }
    }

    if identity_on {
        body.push_str(&format!("SET IDENTITY_INSERT {table} OFF;\n"));
    }

    // -- transaction envelope + summary row sets ------------------------------
    let mut sql = String::new();
    sql.push_str(&use_target(db));
    sql.push_str("\nBEGIN TRY\nBEGIN TRAN;\n");
    sql.push_str("DECLARE @navicator_conflicts TABLE(change_index int PRIMARY KEY);\n");
    sql.push_str("DECLARE @navicator_ids TABLE(change_index int, id numeric(38,0));\n");
    sql.push_str("DECLARE @navicator_committed bit = 0;\n");
    sql.push_str(&body);
    sql.push_str("IF EXISTS (SELECT 1 FROM @navicator_conflicts)\nBEGIN ROLLBACK TRAN;\nEND\nELSE\nBEGIN COMMIT TRAN;\nSET @navicator_committed = 1;\nEND;\n");
    sql.push_str("SELECT @navicator_committed AS navicator_committed;\n");
    sql.push_str("SELECT change_index FROM @navicator_conflicts ORDER BY change_index;\n");
    sql.push_str("SELECT change_index, id FROM @navicator_ids ORDER BY change_index;\n");
    sql.push_str("END TRY\nBEGIN CATCH\nIF @@TRANCOUNT > 0 ROLLBACK TRAN;\n");
    if identity_on {
        sql.push_str(&format!("SET IDENTITY_INSERT {table} OFF;\n"));
    }
    sql.push_str("THROW;\nEND CATCH;");

    Ok((sql, params))
}

/// Parse the mega-batch response. The LAST three row sets are committed /
/// conflicts / ids in that emission order; trailing alignment is trigger-
/// proof because a mid-batch trigger can inject extra sets before them. The
/// committed flag parses defensively (Bit arrives as bool; any nonzero int
/// counts). A malformed shape is an engine error, never a silent guess.
fn parse_save_sets(sets: Vec<RowSet>) -> DriverResult<GridSaveResult> {
    let mut owned = sets;
    if owned.len() < 3 {
        return Err(DriverError::engine(ENGINE, "malformed save response"));
    }
    // Length checked above — the three pops cannot fail.
    let ids_set = owned.pop().expect("length checked");
    let conflicts_set = owned.pop().expect("length checked");
    let committed_set = owned.pop().expect("length checked");

    let committed = committed_set
        .rows
        .first()
        .and_then(|r| r.first())
        .map(|v| match v {
            serde_json::Value::Bool(b) => *b,
            other => {
                other.as_i64().is_some_and(|n| n != 0) || other.as_u64().is_some_and(|n| n != 0)
            }
        })
        .unwrap_or(false);

    let conflict_indices: Vec<i64> = conflicts_set
        .rows
        .iter()
        .filter_map(|r| r.first().and_then(serde_json::Value::as_i64))
        .collect();

    let inserted_ids: Vec<(i64, serde_json::Value)> = ids_set
        .rows
        .iter()
        .filter_map(|r| {
            let index = r.first()?.as_i64()?;
            let id = r.get(1)?.clone();
            Some((index, id))
        })
        .collect();

    Ok(GridSaveResult {
        committed,
        conflict_indices,
        inserted_ids,
    })
}

// ---------------------------------------------------------------------------
// Row parsers (pure — unit-tested offline)
// ---------------------------------------------------------------------------

/// Fixed column order of the column introspection query:
/// 0 name, 1 type, 2 max_length, 3 precision, 4 scale, 5 is_nullable,
/// 6 is_identity, 7 is_computed, 8 computed_def, 9 is_persisted,
/// 10 default_def, 11 identity_seed, 12 identity_incr.
fn column_info_from_row(row: &[serde_json::Value]) -> DdlColumn {
    let get_str = |i: usize| row.get(i).and_then(|v| v.as_str()).map(str::to_owned);
    let get_bool = |i: usize| row.get(i).and_then(|v| v.as_bool()).unwrap_or(false);
    let get_opt_bool = |i: usize| row.get(i).and_then(|v| v.as_bool());
    // tiberius maps identity seed/increment through sql_variant: either a
    // JSON number or a full-precision numeric string. Accept both.
    let get_i64 = |i: usize| {
        row.get(i).and_then(|v| {
            v.as_i64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
        })
    };
    let get_i16 = |i: usize| {
        row.get(i)
            .and_then(|v| v.as_i64())
            .map(|n| n as i16)
            .unwrap_or(0)
    };
    let get_u8 = |i: usize| {
        row.get(i)
            .and_then(|v| v.as_i64())
            .map(|n| n.clamp(0, u8::MAX as i64) as u8)
            .unwrap_or(0)
    };

    let name = get_str(0).unwrap_or_default();
    let type_name = get_str(1).unwrap_or_default();
    let max_length = get_i16(2) as i64;
    let precision = get_u8(3) as i64;
    let scale = get_u8(4) as i64;
    // Missing is_nullable (malformed row) defaults to NULLABLE: for
    // display/copy DDL a spurious NOT NULL is worse than a dropped one.
    let not_null = get_opt_bool(5).map(|b| !b).unwrap_or(false);
    let is_identity = get_bool(6);
    let is_computed = get_bool(7);

    let seed = get_i64(11);
    let incr = get_i64(12);
    let (identity, identity_unknown) = if is_identity {
        match (seed, incr) {
            (Some(s), Some(i)) => (Some((s, i)), false),
            _ => (None, true), // bare IDENTITY fallback (M2 rule)
        }
    } else {
        (None, false)
    };

    DdlColumn {
        name,
        type_sql: render_type(&type_name, max_length, precision, scale),
        identity,
        identity_unknown,
        default: get_str(10),
        not_null,
        is_computed,
        computed_def: get_str(8),
        persisted: get_opt_bool(9),
    }
}

/// Fixed column order of the index introspection query:
/// 0 name, 1 type_desc, 2 is_unique, 3 is_primary_key, 4 is_unique_constraint,
/// 5 filter_definition, 6 is_enforced, 7 col_name, 8 key_ordinal,
/// 9 is_included. Rows arrive ordered by (index name, key_ordinal, included);
/// INCLUDE columns carry key_ordinal = 0 (probe 12i J4).
fn index_info_from_first_row(row: &[serde_json::Value]) -> IndexInfo {
    let get_str = |i: usize| row.get(i).and_then(|v| v.as_str()).map(str::to_owned);
    let get_bool = |i: usize| row.get(i).and_then(|v| v.as_bool()).unwrap_or(false);
    IndexInfo {
        name: get_str(0).unwrap_or_default(),
        type_desc: get_str(1).unwrap_or_default(),
        is_unique: get_bool(2),
        is_primary_key: get_bool(3),
        is_unique_constraint: get_bool(4),
        filter_definition: get_str(5),
        is_enforced: row.get(6).and_then(|v| v.as_bool()),
        key_columns: Vec::new(),
        included_columns: Vec::new(),
    }
}

/// Group index part rows into one [`IndexInfo`] per index name. Key columns
/// keep their `key_ordinal` order; included columns keep row order.
fn group_index_parts(rows: &[Vec<serde_json::Value>]) -> Vec<IndexInfo> {
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, (IndexInfo, Vec<(i64, String)>)> =
        std::collections::HashMap::new();

    for row in rows {
        let name = row
            .first()
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_owned();
        if !map.contains_key(&name) {
            map.insert(name.clone(), (index_info_from_first_row(row), Vec::new()));
            order.push(name.clone());
        }
        let col = row.get(7).and_then(|v| v.as_str()).map(str::to_owned);
        let Some(col) = col else { continue };
        let key_ord = row.get(8).and_then(|v| v.as_i64()).unwrap_or(0);
        let included = row.get(9).and_then(|v| v.as_bool()).unwrap_or(false);
        let (index, keys) = map.get_mut(&name).expect("inserted above");
        if included {
            index.included_columns.push(col);
        } else {
            keys.push((key_ord, col));
        }
    }

    order
        .into_iter()
        .filter_map(|name| map.remove(&name))
        .map(|(mut index, mut keys)| {
            // Sort key columns by key_ordinal (INCLUDE rows carry 0 and are
            // already separated into included_columns).
            keys.sort_by_key(|(ord, _)| *ord);
            index.key_columns = keys.into_iter().map(|(_, col)| col).collect();
            index
        })
        .collect()
}

/// Fixed column order of the FK introspection query (see `fk_sql`):
/// 0 fk_name, 1 ref_schema, 2 ref_table, 3 parent_col, 4 ref_col,
/// 5 delete_referential_action_desc, 6 update_referential_action_desc.
/// Rows ordered by (fk name, constraint column id); column pairs stay
/// parallel.
fn group_fks(rows: &[Vec<serde_json::Value>]) -> Vec<FkInfo> {
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, FkInfo> = std::collections::HashMap::new();

    for row in rows {
        let get_str = |i: usize| row.get(i).and_then(|v| v.as_str()).map(str::to_owned);
        let name = get_str(0).unwrap_or_default();
        if !map.contains_key(&name) {
            map.insert(
                name.clone(),
                FkInfo {
                    name: name.clone(),
                    ref_schema: get_str(1).unwrap_or_default(),
                    ref_table: get_str(2).unwrap_or_default(),
                    parent_cols: Vec::new(),
                    ref_cols: Vec::new(),
                    delete_action: map_action(get_str(5).as_deref().unwrap_or("")),
                    update_action: map_action(get_str(6).as_deref().unwrap_or("")),
                },
            );
            order.push(name.clone());
        }
        let index = map.get_mut(&name).expect("inserted above");
        if let Some(pc) = get_str(3) {
            index.parent_cols.push(pc);
        }
        if let Some(rc) = get_str(4) {
            index.ref_cols.push(rc);
        }
    }

    order
        .into_iter()
        .filter_map(|name| map.remove(&name))
        .collect()
}

/// Group the database-wide FK rows (see `diagram_fks_sql`) into [`DiagramEdge`]
/// values, one per constraint. The edge id is the schema-qualified constraint
/// name (unique per database, stable across re-layouts); `from` is the child
/// card, `to` the parent card; column pairs stay parallel in constraint order.
fn group_diagram_edges(rows: &[Vec<serde_json::Value>]) -> Vec<DiagramEdge> {
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, DiagramEdge> = std::collections::HashMap::new();

    for row in rows {
        let get_str = |i: usize| row.get(i).and_then(|v| v.as_str()).map(str::to_owned);
        let p_schema = get_str(0).unwrap_or_default();
        let name = get_str(2).unwrap_or_default();
        let id = format!("{p_schema}.{name}");
        if !map.contains_key(&id) {
            map.insert(
                id.clone(),
                DiagramEdge {
                    id: id.clone(),
                    name,
                    from: format!("{p_schema}.{}", get_str(1).unwrap_or_default()),
                    to: format!(
                        "{}.{}",
                        get_str(3).unwrap_or_default(),
                        get_str(4).unwrap_or_default()
                    ),
                    from_cols: Vec::new(),
                    to_cols: Vec::new(),
                    delete_action: map_action(get_str(7).as_deref().unwrap_or("")),
                    update_action: map_action(get_str(8).as_deref().unwrap_or("")),
                },
            );
            order.push(id.clone());
        }
        let edge = map.get_mut(&id).expect("inserted above");
        if let Some(pc) = get_str(5) {
            edge.from_cols.push(pc);
        }
        if let Some(rc) = get_str(6) {
            edge.to_cols.push(rc);
        }
    }

    order
        .into_iter()
        .filter_map(|id| map.remove(&id))
        .collect()
}

// ---------------------------------------------------------------------------
// M2: node metadata for the frontend node-detail pane (src/components/
// NodeDetail.tsx). Column/index/fk nodes carry their catalog metadata in
// `meta` so the pane is data-driven off the wire — no second introspection
// round-trip. Keys are snake_case like the rest of the wire shapes.
// ---------------------------------------------------------------------------

fn opt_str(v: Option<&str>) -> serde_json::Value {
    match v {
        Some(s) => serde_json::Value::String(s.to_owned()),
        None => serde_json::Value::Null,
    }
}

fn opt_bool(v: Option<bool>) -> serde_json::Value {
    match v {
        Some(b) => serde_json::Value::Bool(b),
        None => serde_json::Value::Null,
    }
}

fn str_array(v: &[String]) -> serde_json::Value {
    serde_json::Value::Array(
        v.iter()
            .map(|s| serde_json::Value::String(s.clone()))
            .collect(),
    )
}

/// Attach the parsed column metadata (type, nullability, identity, computed,
/// default) to a column node. Identity seed/increment are null when unknown
/// (`identity_unknown`); `nullable` is the inverse of `not_null` so the
/// frontend never has to double-negate.
fn attach_column_meta(node: &mut TreeNode, col: &DdlColumn) {
    node.meta.insert(
        "type".into(),
        serde_json::Value::String(col.type_sql.clone()),
    );
    node.meta
        .insert("nullable".into(), serde_json::Value::Bool(!col.not_null));
    node.meta.insert(
        "identity".into(),
        serde_json::Value::Bool(col.identity.is_some() || col.identity_unknown),
    );
    match &col.identity {
        Some((seed, incr)) => {
            node.meta
                .insert("identity_seed".into(), serde_json::json!(seed));
            node.meta
                .insert("identity_incr".into(), serde_json::json!(incr));
        }
        None => {
            node.meta
                .insert("identity_seed".into(), serde_json::Value::Null);
            node.meta
                .insert("identity_incr".into(), serde_json::Value::Null);
        }
    }
    node.meta
        .insert("computed".into(), serde_json::Value::Bool(col.is_computed));
    node.meta.insert(
        "computed_definition".into(),
        opt_str(col.computed_def.as_deref()),
    );
    node.meta
        .insert("persisted".into(), opt_bool(col.persisted));
    node.meta
        .insert("default".into(), opt_str(col.default.as_deref()));
}

/// Attach index metadata (type, uniqueness, enforcement, key/include
/// columns, filter) to an index node.
fn attach_index_meta(node: &mut TreeNode, ix: &IndexInfo) {
    node.meta.insert(
        "type_desc".into(),
        serde_json::Value::String(ix.type_desc.clone()),
    );
    node.meta
        .insert("is_unique".into(), serde_json::Value::Bool(ix.is_unique));
    node.meta.insert(
        "is_primary_key".into(),
        serde_json::Value::Bool(ix.is_primary_key),
    );
    node.meta.insert(
        "is_unique_constraint".into(),
        serde_json::Value::Bool(ix.is_unique_constraint),
    );
    node.meta.insert(
        "filter_definition".into(),
        opt_str(ix.filter_definition.as_deref()),
    );
    node.meta
        .insert("is_enforced".into(), opt_bool(ix.is_enforced));
    node.meta
        .insert("key_columns".into(), str_array(&ix.key_columns));
    node.meta
        .insert("included_columns".into(), str_array(&ix.included_columns));
}

/// Attach FK metadata (referencing schema/table, parallel column vectors,
/// mapped delete/update actions) to an FK node. Actions are already mapped
/// by [`map_action`]; empty string = NO_ACTION (no clause).
fn attach_fk_meta(node: &mut TreeNode, fk: &FkInfo) {
    node.meta.insert(
        "ref_schema".into(),
        serde_json::Value::String(fk.ref_schema.clone()),
    );
    node.meta.insert(
        "ref_table".into(),
        serde_json::Value::String(fk.ref_table.clone()),
    );
    node.meta
        .insert("parent_cols".into(), str_array(&fk.parent_cols));
    node.meta.insert("ref_cols".into(), str_array(&fk.ref_cols));
    node.meta.insert(
        "delete_action".into(),
        serde_json::Value::String(fk.delete_action.clone()),
    );
    node.meta.insert(
        "update_action".into(),
        serde_json::Value::String(fk.update_action.clone()),
    );
}

// ---------------------------------------------------------------------------
// DDL composer (pure — unit-tested offline)
// ---------------------------------------------------------------------------

/// One column, ready to render. Built by [`column_info_from_row`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DdlColumn {
    pub name: String,
    pub type_sql: String,
    /// `IDENTITY(seed, incr)` when both are known from the catalog.
    pub identity: Option<(i64, i64)>,
    /// Identity column whose seed/incr are unknown -> bare `IDENTITY`.
    pub identity_unknown: bool,
    /// Verbatim catalog default definition (already parenthesized).
    pub default: Option<String>,
    pub not_null: bool,
    pub is_computed: bool,
    /// Verbatim catalog computed definition (already parenthesized).
    pub computed_def: Option<String>,
    pub persisted: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexInfo {
    pub name: String,
    pub type_desc: String,
    pub is_unique: bool,
    pub is_primary_key: bool,
    pub is_unique_constraint: bool,
    pub filter_definition: Option<String>,
    pub is_enforced: Option<bool>,
    pub key_columns: Vec<String>,
    pub included_columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FkInfo {
    pub name: String,
    pub ref_schema: String,
    pub ref_table: String,
    pub parent_cols: Vec<String>,
    pub ref_cols: Vec<String>,
    /// Mapped action text; empty = NO_ACTION (omit the clause).
    pub delete_action: String,
    pub update_action: String,
}

/// Map a catalog action descriptor (`CASCADE`, `SET_NULL`, `SET_DEFAULT`,
/// `NO_ACTION`, ...) to DDL text. Empty string = omit the clause. Unknown
/// descriptors pass through verbatim (probe 12i J5).
fn map_action(desc: &str) -> String {
    match desc {
        "NO_ACTION" => String::new(),
        "CASCADE" => "CASCADE".to_owned(),
        "SET_NULL" => "SET NULL".to_owned(),
        "SET_DEFAULT" => "SET DEFAULT".to_owned(),
        other => other.to_owned(),
    }
}

fn action_clause(word: &str, mapped: &str) -> String {
    if mapped.is_empty() {
        String::new()
    } else {
        format!(" ON {word} {mapped}")
    }
}

/// Bracket-quoting for a column list: `[a], [b]`.
fn ident_list(cols: &[String]) -> String {
    cols.iter()
        .map(|c| quote_ident(c))
        .collect::<Vec<String>>()
        .join(", ")
}

/// `CLUSTERED` / `NONCLUSTERED` from `sys.indexes.type_desc`; `None` for
/// non-indexed kinds (XML, SPATIAL) — the keyword is omitted there.
fn clustered_keyword(type_desc: &str) -> Option<&'static str> {
    if type_desc.starts_with("NONCLUSTERED") {
        Some("NONCLUSTERED")
    } else if type_desc.starts_with("CLUSTERED") {
        Some("CLUSTERED")
    } else {
        None
    }
}

/// Render one column's type with its length/precision parameters.
///
/// Rules (probe 12j K6 + M2 findings):
/// - `nchar`/`nvarchar`: `max_length` is BYTES -> divide by 2, floor, min 1.
/// - `char`/`varchar`/`binary`/`varbinary`: `max_length` as-is; -1 -> MAX.
/// - `decimal`/`numeric`: `DECIMAL(p, s)`; bare `DECIMAL` when p <= 0.
/// - `datetime2`/`time`/`datetimeoffset`: `(p)` from `scale` only when p != 7.
/// - `datetime`: NEVER a width (Msg 2716).
/// - everything else: bare.
fn render_type(type_name: &str, max_length: i64, precision: i64, scale: i64) -> String {
    let upper = type_name.to_uppercase();
    match type_name.to_lowercase().as_str() {
        "nchar" | "nvarchar" => {
            if max_length == -1 {
                format!("{upper}(MAX)")
            } else {
                // Bytes -> characters: floor division, never below 1.
                let chars = (max_length / 2).max(1);
                format!("{upper}({chars})")
            }
        }
        "char" | "varchar" | "binary" | "varbinary" => {
            if max_length == -1 {
                format!("{upper}(MAX)")
            } else {
                format!("{upper}({max_length})")
            }
        }
        "decimal" | "numeric" => {
            if precision <= 0 {
                "DECIMAL".to_owned()
            } else {
                format!("DECIMAL({precision}, {scale})")
            }
        }
        "datetime2" | "time" | "datetimeoffset" => {
            if scale != 7 {
                format!("{upper}({scale})")
            } else {
                upper
            }
        }
        // datetime: no width ever (Msg 2716). float/real/bit/xml/date/
        // smalldatetime/uniqueidentifier/money/tinyint/smallint/int/bigint/
        // timestamp/rowversion/geography/geometry/sql_variant: bare.
        _ => upper,
    }
}

/// Render one column clause. Canonical form:
/// `[name] type [IDENTITY(s,i)] [DEFAULT d] [NOT NULL]`.
///
/// Computed columns are TYPELESS (`col AS (def)` — typed form rejected,
/// Msg 156) and NEVER carry an explicit `NULL` (Msg 8183). PERSISTED comes
/// before NOT NULL; a computed NOT NULL column without catalog-persisted
/// gets a defensive PERSISTED (Msg 8183 requires it — probe 12i J2).
fn render_column(col: &DdlColumn) -> String {
    let name = quote_ident(&col.name);
    if col.is_computed {
        let def = col.computed_def.as_deref().unwrap_or("NULL");
        let mut out = format!("{name} AS ({def})");
        // PERSISTED when the catalog says so, or defensively whenever the
        // column is NOT NULL (Msg 8183 requires persisted for computed NOT NULL).
        if col.persisted == Some(true) || col.not_null {
            out.push_str(" PERSISTED");
        }
        if col.not_null {
            out.push_str(" NOT NULL");
        }
        return out;
    }

    let mut out = format!("{name} {}", col.type_sql);
    if let Some((seed, incr)) = col.identity {
        out.push_str(&format!(" IDENTITY({seed}, {incr})"));
    } else if col.identity_unknown {
        out.push_str(" IDENTITY");
    }
    if let Some(default) = &col.default {
        out.push_str(&format!(" DEFAULT {default}"));
    }
    if col.not_null {
        out.push_str(" NOT NULL");
    }
    out
}

/// Table-level PK constraint. `NOT ENFORCED` only when the catalog reports
/// `is_enforced = Some(false)` (probe: rejected on this server, but the DDL
/// is for display/copy).
fn render_pk(ix: &IndexInfo) -> String {
    let kw = clustered_keyword(&ix.type_desc);
    let mut out = format!(
        "CONSTRAINT {} PRIMARY KEY{} ({})",
        quote_ident(&ix.name),
        kw.map(|k| format!(" {k}")).unwrap_or_default(),
        ident_list(&ix.key_columns)
    );
    if ix.is_enforced == Some(false) {
        out.push_str(" NOT ENFORCED");
    }
    out
}

/// Table-level UNIQUE constraint.
fn render_uq(ix: &IndexInfo) -> String {
    let kw = clustered_keyword(&ix.type_desc);
    let mut out = format!(
        "CONSTRAINT {} UNIQUE{} ({})",
        quote_ident(&ix.name),
        kw.map(|k| format!(" {k}")).unwrap_or_default(),
        ident_list(&ix.key_columns)
    );
    if ix.is_enforced == Some(false) {
        out.push_str(" NOT ENFORCED");
    }
    out
}

/// Table-level FK constraint. Action clauses are emitted only when mapped
/// non-empty (NO_ACTION omits).
fn render_fk(fk: &FkInfo) -> String {
    let mut out = format!(
        "CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {}.{} ({})",
        quote_ident(&fk.name),
        ident_list(&fk.parent_cols),
        quote_ident(&fk.ref_schema),
        quote_ident(&fk.ref_table),
        ident_list(&fk.ref_cols)
    );
    out.push_str(&action_clause("DELETE", &fk.delete_action));
    out.push_str(&action_clause("UPDATE", &fk.update_action));
    out
}

/// Standalone `CREATE ... INDEX` statement. Columnstore indexes carry no
/// column list; `filter_definition` is emitted verbatim (catalog form is
/// already parenthesized + whitespace-normalized, probe 12i J3).
fn render_create_index(ix: &IndexInfo, schema: &str, table: &str) -> String {
    let mut out = String::from("CREATE ");
    if ix.is_unique {
        out.push_str("UNIQUE ");
    }
    if let Some(kw) = clustered_keyword(&ix.type_desc) {
        out.push_str(kw);
        out.push(' ');
    }
    if ix.type_desc.contains("COLUMNSTORE") {
        out.push_str("COLUMNSTORE INDEX ");
    } else {
        out.push_str("INDEX ");
    }
    out.push_str(&quote_ident(&ix.name));
    out.push_str(&format!(
        " ON {}.{}",
        quote_ident(schema),
        quote_ident(table)
    ));
    if !ix.type_desc.contains("COLUMNSTORE") && !ix.key_columns.is_empty() {
        out.push_str(&format!(" ({})", ident_list(&ix.key_columns)));
    }
    if !ix.included_columns.is_empty() {
        out.push_str(&format!(" INCLUDE ({})", ident_list(&ix.included_columns)));
    }
    if let Some(filter) = &ix.filter_definition {
        out.push_str(&format!(" WHERE {filter}"));
    }
    out.push(';');
    out
}

/// Compose the full `CREATE TABLE` script. Table-level constraints render
/// inside the column list (PK, then UNIQUE constraints, then FKs);
/// non-constraint indexes render as standalone statements after the closing
/// paren, in catalog order. FK auto-support indexes (name + columns equal to
/// an FK's) are omitted: the FOREIGN KEY clause recreates them.
fn compose_table_ddl(
    schema: &str,
    table: &str,
    columns: &[DdlColumn],
    indexes: &[IndexInfo],
    fks: &[FkInfo],
) -> String {
    let mut body: Vec<String> = columns.iter().map(render_column).collect();

    let mut pk: Option<&IndexInfo> = None;
    let mut uqs: Vec<&IndexInfo> = Vec::new();
    let mut standalone: Vec<&IndexInfo> = Vec::new();
    for ix in indexes {
        if ix.is_primary_key {
            pk = Some(ix);
        } else if ix.is_unique_constraint {
            uqs.push(ix);
        } else if fks
            .iter()
            .any(|fk| fk.name == ix.name && fk.parent_cols == ix.key_columns)
        {
            // FK auto-support index: when a FOREIGN KEY is created without a
            // covering index, SQL Server creates one named after the
            // constraint. The FK clause below recreates it, so a standalone
            // CREATE INDEX here would collide on the name when the script is
            // re-run (probe 12l L3 verified the omit form on the server).
            // Name AND column-pair must both match, so a genuine index that
            // merely shares a constraint name still renders.
            continue;
        } else {
            standalone.push(ix);
        }
    }

    if let Some(pk) = pk {
        body.push(render_pk(pk));
    }
    for uq in &uqs {
        body.push(render_uq(uq));
    }
    for fk in fks {
        body.push(render_fk(fk));
    }

    let mut out = format!(
        "CREATE TABLE {}.{} (\n",
        quote_ident(schema),
        quote_ident(table)
    );
    for (i, clause) in body.iter().enumerate() {
        out.push_str("    ");
        out.push_str(clause);
        if i + 1 < body.len() {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str(");\n");

    for ix in standalone {
        out.push_str(&render_create_index(ix, schema, table));
        out.push('\n');
    }
    out
}

// ---------------------------------------------------------------------------
// Query result collection
// ---------------------------------------------------------------------------

/// Drain a query stream into one [`RowSet`] per result set, in order.
///
/// NOTE: `QueryItem` is not re-exported at the crate root (the `tds` module is
/// private), so items are matched through the `as_metadata()` / `as_row()`
/// accessors instead of naming the enum.
async fn drain(
    mut stream: tiberius::QueryStream<'_>,
    timeout_secs: Option<u64>,
) -> DriverResult<Vec<RowSet>> {
    let mut results: Vec<RowSet> = Vec::new();
    let mut current: Option<RowSet> = None;

    while let Some(item) = stream.next().await {
        let item = item.map_err(|e| map_tiberius_error(e, timeout_secs))?;

        if let Some(meta) = item.as_metadata() {
            // A new result set starts here; push the previous one.
            if let Some(prev) = current.take() {
                results.push(prev);
            }
            let columns = meta
                .columns()
                .iter()
                .map(|c| ColumnMeta {
                    name: c.name().to_owned(),
                    // Display-only engine tag. `ColumnType` has no Display
                    // impl; its Debug output ("NVarchar", "Intn", ...) is what
                    // the UI shows — never used for logic (architecture.md).
                    type_tag: format!("{:?}", c.column_type()),
                })
                .collect();
            current = Some(RowSet {
                columns,
                rows: Vec::new(),
            });
        } else if let Some(row) = item.as_row() {
            let set = current.get_or_insert_with(|| RowSet {
                columns: Vec::new(),
                rows: Vec::new(),
            });
            set.rows.push(row_to_values(row));
        }
    }

    if let Some(last) = current {
        results.push(last);
    }
    Ok(results)
}

/// Drain a `CommandStream` (the F1 `sp_executesql` path): result sets are
/// assembled exactly like `drain`, PLUS the sum of Done counts from
/// statements that produced NO result set (DML/DDL). A RowsAffected that
/// lands while a result set is open is that SELECT's own row count —
/// skipped, since `row_count` already reports it. `SET NOCOUNT ON`
/// suppresses the tokens server-side, so the total stays 0 exactly when the
/// user asked for silence.
async fn drain_command(
    mut stream: tiberius::CommandStream<'_>,
    timeout_secs: Option<u64>,
) -> DriverResult<(Vec<RowSet>, u64)> {
    let mut results: Vec<RowSet> = Vec::new();
    let mut current: Option<RowSet> = None;
    let mut in_result_set = false;
    let mut rows_affected: u64 = 0;

    while let Some(item) = stream.next().await {
        let item = item.map_err(|e| map_tiberius_error(e, timeout_secs))?;

        if let Some(meta) = item.as_metadata() {
            // A new result set starts here; push the previous one.
            if let Some(prev) = current.take() {
                results.push(prev);
            }
            let columns = meta
                .columns()
                .iter()
                .map(|c| ColumnMeta {
                    name: c.name().to_owned(),
                    // Display-only engine tag — same contract as `drain`.
                    type_tag: format!("{:?}", c.column_type()),
                })
                .collect();
            current = Some(RowSet {
                columns,
                rows: Vec::new(),
            });
            in_result_set = true;
        } else if let Some(row) = item.as_row() {
            let set = current.get_or_insert_with(|| RowSet {
                columns: Vec::new(),
                rows: Vec::new(),
            });
            set.rows.push(row_to_values(row));
        } else if let tiberius::CommandItem::RowsAffected(n) = item {
            if !in_result_set {
                rows_affected = rows_affected.saturating_add(n);
            }
            in_result_set = false;
        }
    }

    if let Some(last) = current {
        results.push(last);
    }
    Ok((results, rows_affected))
}

// ---------------------------------------------------------------------------
// Value conversion (ColumnData -> JSON)
// ---------------------------------------------------------------------------

fn row_to_values(row: &Row) -> Vec<serde_json::Value> {
    (0..row.len()).map(|i| cell_to_json(row, i)).collect()
}

fn cell_to_json(row: &Row, idx: usize) -> serde_json::Value {
    match row.try_get::<ColumnData, _>(idx) {
        // NULL, or a value tiberius cannot hand back as ColumnData -> NULL
        // cell. A bad cell must never kill an entire result set.
        Ok(Some(data)) => column_data_to_json(data),
        Ok(None) | Err(_) => serde_json::Value::Null,
    }
}

fn column_data_to_json(data: ColumnData<'_>) -> serde_json::Value {
    use serde_json::Value;
    match data {
        ColumnData::U8(v) => v.map_or(Value::Null, Value::from),
        ColumnData::I16(v) => v.map_or(Value::Null, Value::from),
        ColumnData::I32(v) => v.map_or(Value::Null, Value::from),
        ColumnData::I64(v) => v.map_or(Value::Null, Value::from),
        // NaN/Inf have no JSON representation -> Null (never a string "NaN").
        ColumnData::F32(v) => v
            .and_then(|f| serde_json::Number::from_f64(f64::from(f)))
            .map_or(Value::Null, Value::from),
        ColumnData::F64(v) => v
            .and_then(serde_json::Number::from_f64)
            .map_or(Value::Null, Value::from),
        ColumnData::Bit(v) => v.map_or(Value::Null, Value::from),
        ColumnData::String(v) => v.map_or(Value::Null, |s| Value::String(s.into_owned())),
        ColumnData::Guid(v) => v.map_or(Value::Null, |g| Value::String(g.to_string())),
        // Binary -> lowercase hex (architecture: grids render hex, CRUD edits
        // round-trip through it).
        ColumnData::Binary(v) => v.map_or(Value::Null, |b| Value::String(hex(&b))),
        // Numeric -> string at full precision: no float round-trip loss in
        // the grid (M0 note; the CRUD layer re-parses on save).
        ColumnData::Numeric(v) => v.map_or(Value::Null, |n| Value::String(n.to_string())),
        ColumnData::Xml(v) => v.map_or(Value::Null, |x| Value::String(x.to_string())),
        ColumnData::DateTime(v) => v.map_or(Value::Null, |d| Value::String(format_datetime(d))),
        ColumnData::SmallDateTime(v) => {
            v.map_or(Value::Null, |d| Value::String(format_small_datetime(d)))
        }
        ColumnData::Time(v) => v.map_or(Value::Null, |t| Value::String(format_time(t))),
        ColumnData::Date(v) => v.map_or(Value::Null, |d| Value::String(format_date(d))),
        ColumnData::DateTime2(v) => v.map_or(Value::Null, |d| Value::String(format_datetime2(d))),
        ColumnData::DateTimeOffset(v) => {
            v.map_or(Value::Null, |d| Value::String(format_datetime_offset(d)))
        }
    }
}

/// Lowercase hex encoding for binary cells (grids render hex, CRUD edits
/// round-trip through it). Perf pass §6: a static lookup table pushes two
/// chars per byte — the previous per-byte `format!("{b:02x}")` allocated a
/// String per byte, which dominates large BLOB columns.
pub fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(char::from(HEX[(b >> 4) as usize]));
        s.push(char::from(HEX[(b & 0x0f) as usize]));
    }
    s
}

// ---------------------------------------------------------------------------
// Civil date / time formatting
//
// tiberius has no Display impls for its date/time types (M0 finding), so the
// TDS wire representations are formatted here. Pure functions, unit-tested.
// ---------------------------------------------------------------------------

/// Days between SQL Server's 0001-01-01 epoch and the unix epoch.
const UNIX_EPOCH_DAY_0001: i64 = -719162;
/// Days between SQL Server's 1900-01-01 epoch and the unix epoch.
const UNIX_EPOCH_DAY_1900: i64 = -25567;

/// Howard Hinnant's `civil_from_days`: days since 1970-01-01 -> (year, month,
/// day), proleptic Gregorian (matches SQL Server's datetime/date semantics).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (y + i64::from(m <= 2), m, d)
}

fn format_civil_date(days_since_unix: i64) -> String {
    let (y, m, d) = civil_from_days(days_since_unix);
    format!("{y:04}-{m:02}-{d:02}")
}

/// T-SQL `datetime`: days since 1900-01-01 + 1/300-second fragments since
/// midnight. The fractional part is rounded to whole milliseconds (matches
/// T-SQL display, e.g. 2 fragments -> `.007`).
fn format_datetime(dt: tiberius::time::DateTime) -> String {
    let date = format_civil_date(i64::from(dt.days()) + UNIX_EPOCH_DAY_1900);
    let frags = dt.seconds_fragments();
    let secs = frags / 300;
    let ms = (frags % 300).saturating_mul(10).saturating_add(1) / 3;
    format!(
        "{date} {:02}:{:02}:{:02}.{ms:03}",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60
    )
}

/// T-SQL `smalldatetime`: days since 1900-01-01 + whole minutes. (The field
/// is named `seconds_fragments` but holds minutes — the doc comment in
/// tiberius' time.rs is a copy-paste error; M0 verified against the wire.)
fn format_small_datetime(dt: tiberius::time::SmallDateTime) -> String {
    let date = format_civil_date(i64::from(dt.days()) + UNIX_EPOCH_DAY_1900);
    let minutes = dt.seconds_fragments();
    format!("{date} {:02}:{:02}:00", minutes / 60, minutes % 60)
}

/// T-SQL `date` (TDS 7.3): days since 0001-01-01.
fn format_date(d: tiberius::time::Date) -> String {
    format_civil_date(i64::from(d.days()) + UNIX_EPOCH_DAY_0001)
}

/// T-SQL `time`: increments of 10^-scale seconds since midnight.
fn format_time(t: tiberius::time::Time) -> String {
    let scale = u32::from(t.scale()).min(9);
    let nanos = t.increments().saturating_mul(10u64.pow(9 - scale));
    format_time_of_day(nanos)
}

/// Format nanoseconds since midnight as `HH:MM:SS` with a trimmed fractional
/// part (trailing zeros removed; midnight renders as `HH:MM:SS`).
fn format_time_of_day(nanos: u64) -> String {
    let secs = nanos / 1_000_000_000;
    let frac = nanos % 1_000_000_000;
    let hms = format!(
        "{:02}:{:02}:{:02}",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60
    );
    if frac == 0 {
        return hms;
    }
    let frac_str = format!("{frac:09}");
    let trimmed = frac_str.trim_end_matches('0');
    format!("{hms}.{trimmed}")
}

/// T-SQL `datetime2`: a date + a time.
fn format_datetime2(dt: tiberius::time::DateTime2) -> String {
    format!("{} {}", format_date(dt.date()), format_time(dt.time()))
}

/// T-SQL `datetimeoffset`: a datetime2 plus a UTC offset in minutes.
fn format_datetime_offset(dt: tiberius::time::DateTimeOffset) -> String {
    let offset = dt.offset();
    let sign = if offset < 0 { '-' } else { '+' };
    let abs = offset.unsigned_abs();
    format!(
        "{} {}{:02}:{:02}",
        format_datetime2(dt.datetime2()),
        sign,
        abs / 60,
        abs % 60
    )
}

// ---------------------------------------------------------------------------
// Parameter binding
// ---------------------------------------------------------------------------

/// Owned parameter wrapper: a JSON scalar -> tiberius [`ToSql`].
///
/// tiberius generates `impl ToSql for T` (by value), not for `&T`, and
/// `Client::query` takes `&[&dyn ToSql]` — this enum owns each value so the
/// borrows outlive the call (M0 spike note, E0597 otherwise).
#[derive(Debug)]
pub enum BoundParam {
    Null,
    Bool(bool),
    Int(i64),
    Real(f64),
    Text(String),
    Bytes(Vec<u8>),
}

impl BoundParam {
    fn from_json(value: &serde_json::Value) -> Self {
        match value {
            serde_json::Value::Null => BoundParam::Null,
            serde_json::Value::Bool(b) => BoundParam::Bool(*b),
            serde_json::Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    BoundParam::Int(i)
                } else if let Some(u) = n.as_u64() {
                    // A u64 above i64::MAX is astronomically rare in SQL
                    // parameters; f64 covers it with a precision caveat.
                    BoundParam::Real(u as f64)
                } else {
                    BoundParam::Real(n.as_f64().unwrap_or_default())
                }
            }
            serde_json::Value::String(s) => BoundParam::Text(s.clone()),
            // Arrays/objects are not scalar SQL values; bind their JSON text
            // so engines can CAST/JSON-parse server-side if the user wants.
            other => BoundParam::Text(other.to_string()),
        }
    }
}

impl ToSql for BoundParam {
    fn to_sql(&self) -> ColumnData<'_> {
        match self {
            // NULL as an untyped bigint — the same convention tiberius' own
            // `ToSql for Option<T>` uses for `None`.
            BoundParam::Null => ColumnData::I64(None),
            BoundParam::Bool(b) => ColumnData::Bit(Some(*b)),
            BoundParam::Int(i) => ColumnData::I64(Some(*i)),
            BoundParam::Real(f) => ColumnData::F64(Some(*f)),
            BoundParam::Text(s) => ColumnData::String(Some(Cow::Borrowed(s))),
            BoundParam::Bytes(b) => ColumnData::Binary(Some(Cow::Borrowed(b.as_slice()))),
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write as _;
    use tiberius::{Uuid, numeric::Numeric, xml::XmlData};

    // Test helper: positional construction of a full Mssql config. Eight
    // args is the honest shape of a ConnectionConfig::Mssql literal.
    #[allow(clippy::too_many_arguments)]
    fn mssql(
        host: &str,
        port: Option<u16>,
        instance: Option<&str>,
        database: Option<&str>,
        auth: MssqlAuth,
        tls: crate::driver::types::MssqlTls,
        transport: Transport,
        query_timeout_secs: Option<u64>,
    ) -> ConnectionConfig {
        ConnectionConfig::Mssql {
            version: crate::driver::types::CONFIG_SCHEMA_VERSION,
            host: host.to_owned(),
            port,
            instance: instance.map(str::to_owned),
            database: database.map(str::to_owned),
            auth,
            tls,
            transport,
            query_timeout_secs,
            application_name: "Navicator".to_owned(),
        }
    }

    // -- pipe names ----------------------------------------------------------

    #[test]
    fn pipe_name_default_and_instance() {
        assert_eq!(
            crate::driver::types::pipe_name_for(None),
            r"\\.\pipe\sql\query"
        );
        assert_eq!(
            crate::driver::types::pipe_name_for(Some("SQLEXPRESS")),
            r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query"
        );
        // Whitespace-only instance -> default pipe (trimmed away).
        assert_eq!(
            crate::driver::types::pipe_name_for(Some("   ")),
            r"\\.\pipe\sql\query"
        );
        // Instance with surrounding whitespace is trimmed.
        assert_eq!(
            crate::driver::types::pipe_name_for(Some(" SQLEXPRESS ")),
            r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query"
        );
        // Config-level derivation agrees.
        let cfg = mssql(
            "h",
            None,
            Some("SQLEXPRESS"),
            None,
            MssqlAuth::Windows,
            Default::default(),
            Transport::Tcp,
            None,
        );
        assert_eq!(
            cfg.pipe_name().as_deref(),
            Some(r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query")
        );
    }

    // -- system database filter (fix #7) --------------------------------------

    #[test]
    fn system_database_names_are_hidden_by_default() {
        for name in ["master", "Master", "MODEL", "msdb", "tempdb", "RESOURCE"] {
            assert!(is_system_database(name), "{name} should be system");
        }
        assert!(is_system_database("ms_merge_publication"));
        assert!(is_system_database("ReportServer"));
        assert!(is_system_database("msda_archive"));
        // User databases stay visible.
        for name in ["TestDb", "sales", "mydb", "MsdbBackup", "masterdata"] {
            assert!(!is_system_database(name), "{name} should be user-visible");
        }
    }

    // -- config building -----------------------------------------------------

    #[test]
    fn build_config_host_port_and_timeouts() {
        let cfg = mssql(
            "db.example.com",
            Some(1433),
            None,
            Some("master"),
            MssqlAuth::Windows,
            Default::default(),
            Transport::Tcp,
            Some(30),
        );
        let built = build_config(&cfg).expect("valid");
        assert_eq!(built.get_addr(), "db.example.com:1433");
        assert_eq!(built.get_command_timeout(), Some(Duration::from_secs(30)));
        assert_eq!(built.get_handshake_timeout(), Some(HANDSHAKE_TIMEOUT));
    }

    #[test]
    fn build_config_timeout_none_means_off() {
        let cfg = mssql(
            "h",
            None,
            None,
            None,
            MssqlAuth::Windows,
            Default::default(),
            Transport::Tcp,
            None,
        );
        let built = build_config(&cfg).expect("valid");
        // Config::default() has a 30 s command timeout; None must override it
        // to off (M0 policy), not leave the default in place.
        assert_eq!(built.get_command_timeout(), None);
        assert_eq!(built.get_addr(), "h:1433");
    }

    // -- tiberius error mapping ----------------------------------------------

    #[test]
    fn map_tiberius_error_timeout_becomes_driver_timeout() {
        let timed_out = tiberius::error::Error::Io {
            kind: std::io::ErrorKind::TimedOut,
            message: "command timed out".into(),
        };
        // Configured bound -> Timeout carries those seconds.
        assert_eq!(
            map_tiberius_error(timed_out.clone(), Some(30)),
            DriverError::Timeout { secs: 30 }
        );
        // No bound configured -> 0 s reported (unreachable in practice: only
        // a configured bound can time a command out).
        assert_eq!(
            map_tiberius_error(timed_out, None),
            DriverError::Timeout { secs: 0 }
        );
    }

    #[test]
    fn map_tiberius_error_non_timeout_becomes_engine_error() {
        let other_io = tiberius::error::Error::Io {
            kind: std::io::ErrorKind::ConnectionRefused,
            message: "refused".into(),
        };
        assert!(matches!(
            map_tiberius_error(other_io, Some(30)),
            DriverError::Engine {
                engine: "mssql",
                ..
            }
        ));
        // Non-Io variants take the same engine path.
        assert!(matches!(
            map_tiberius_error(tiberius::error::Error::Protocol("bad token".into()), None),
            DriverError::Engine {
                engine: "mssql",
                ..
            }
        ));
    }

    #[test]
    fn build_config_instance_without_port_targets_browser() {
        let cfg = mssql(
            "srv",
            None,
            Some("SQLEXPRESS"),
            None,
            MssqlAuth::Windows,
            Default::default(),
            Transport::Tcp,
            None,
        );
        let built = build_config(&cfg).expect("valid");
        // (None, Some(instance)) -> SQL Browser's port 1434 (M0-verified
        // tiberius behaviour); open_stream then resolves via SqlBrowser.
        assert_eq!(built.get_addr(), "srv:1434");
    }

    #[test]
    fn build_config_explicit_port_beats_instance() {
        let cfg = mssql(
            "srv",
            Some(14330),
            Some("SQLEXPRESS"),
            None,
            MssqlAuth::Windows,
            Default::default(),
            Transport::Tcp,
            None,
        );
        let built = build_config(&cfg).expect("valid");
        // A user-defined port wins over Browser resolution.
        assert_eq!(built.get_addr(), "srv:14330");
    }

    /// F-08: `trust_cert` must apply even when the client requests encryption
    /// OFF — SQL Server can force TLS server-side (tiberius negotiates
    /// (Off, On/Req) => On), and the self-signed certificate of a dev instance
    /// (SQL 2012 RTM) then fails validation unless the bypass is set.
    #[test]
    fn build_config_trust_cert_applies_without_encryption() {
        let tls_off_trusted = crate::driver::types::MssqlTls {
            encrypt: false,
            trust_cert: true,
            ca_file: None,
        };
        let cfg = mssql(
            "srv",
            None,
            Some("SQLEXPRESS"),
            None,
            MssqlAuth::Windows,
            tls_off_trusted,
            Transport::NamedPipe,
            None,
        );
        let built = build_config(&cfg).expect("valid");
        assert!(
            format!("{built:?}").contains("bypass: true"),
            "trust_cert must set the validation bypass regardless of encrypt"
        );

        // Counter-case: trust_cert off means no bypass (default posture kept).
        let cfg = mssql(
            "srv",
            None,
            Some("SQLEXPRESS"),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls {
                encrypt: false,
                trust_cert: false,
                ca_file: None,
            },
            Transport::NamedPipe,
            None,
        );
        let built = build_config(&cfg).expect("valid");
        assert!(
            !format!("{built:?}").contains("bypass: true"),
            "trust_cert=false must not bypass validation"
        );
    }

    // -- civil date formatter --------------------------------------------------

    #[test]
    fn civil_from_days_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(-1), (1969, 12, 31));
        assert_eq!(civil_from_days(-25567), (1900, 1, 1));
        assert_eq!(civil_from_days(10957), (2000, 1, 1));
        // 2024 is a leap year: 2024-01-01 = 19723, +31 (Jan) +29 (Feb).
        assert_eq!(civil_from_days(19783), (2024, 3, 1));
        assert_eq!(civil_from_days(-719162), (1, 1, 1));
    }

    #[test]
    fn format_datetime_epoch_and_time() {
        // 1900-01-01 00:00:00.000
        assert_eq!(
            format_datetime(tiberius::time::DateTime::new(0, 0)),
            "1900-01-01 00:00:00.000"
        );
        // 1970-01-01 (25567 days after 1900-01-01) 01:01:01.500
        assert_eq!(
            format_datetime(tiberius::time::DateTime::new(25567, 300 * 3661 + 150)),
            "1970-01-01 01:01:01.500"
        );
        // Rounding matches T-SQL display: 1 fragment -> .003, 2 -> .007.
        assert_eq!(
            format_datetime(tiberius::time::DateTime::new(0, 300 + 1)),
            "1900-01-01 00:00:01.003"
        );
        assert_eq!(
            format_datetime(tiberius::time::DateTime::new(0, 300 + 2)),
            "1900-01-01 00:00:01.007"
        );
    }

    #[test]
    fn format_small_datetime_is_minutes() {
        assert_eq!(
            format_small_datetime(tiberius::time::SmallDateTime::new(0, 0)),
            "1900-01-01 00:00:00"
        );
        assert_eq!(
            format_small_datetime(tiberius::time::SmallDateTime::new(25567, 13 * 60)),
            "1970-01-01 13:00:00"
        );
    }

    #[test]
    fn format_date_uses_0001_epoch() {
        assert_eq!(format_date(tiberius::time::Date::new(719162)), "1970-01-01");
        assert_eq!(format_date(tiberius::time::Date::new(0)), "0001-01-01");
    }

    #[test]
    fn format_time_scales_and_trims() {
        // Midnight at scale 7.
        assert_eq!(format_time(tiberius::time::Time::new(0, 7)), "00:00:00");
        // 01:01:01.1234567 at scale 7 -> trailing zeros trimmed.
        // increments = seconds * 10^scale = 3661.1234567 * 10^7.
        assert_eq!(
            format_time(tiberius::time::Time::new(36611234567, 7)),
            "01:01:01.1234567"
        );
        // Whole seconds at scale 0.
        assert_eq!(format_time(tiberius::time::Time::new(3661, 0)), "01:01:01");
    }

    #[test]
    fn format_time_of_day_edges() {
        assert_eq!(format_time_of_day(0), "00:00:00");
        assert_eq!(format_time_of_day(86_399_999_999_999), "23:59:59.999999999");
        assert_eq!(format_time_of_day(1_500_000_000), "00:00:01.5");
    }

    #[test]
    fn format_datetime2_and_offset() {
        // 01:01:01.5 -> increments = 3661.5 * 10^7.
        let dt2 = tiberius::time::DateTime2::new(
            tiberius::time::Date::new(719162),
            tiberius::time::Time::new(36615000000, 7),
        );
        assert_eq!(format_datetime2(dt2), "1970-01-01 01:01:01.5");

        let offset = tiberius::time::DateTimeOffset::new(dt2, -5 * 60);
        assert_eq!(
            format_datetime_offset(offset),
            "1970-01-01 01:01:01.5 -05:00"
        );
        let zero = tiberius::time::DateTimeOffset::new(dt2, 0);
        assert_eq!(format_datetime_offset(zero), "1970-01-01 01:01:01.5 +00:00");
    }

    // -- value conversion -----------------------------------------------------

    #[test]
    fn column_data_scalars() {
        assert_eq!(column_data_to_json(ColumnData::U8(Some(255))), json!(255));
        assert_eq!(column_data_to_json(ColumnData::I32(Some(-7))), json!(-7));
        assert_eq!(column_data_to_json(ColumnData::I64(None)), json!(null));
        assert_eq!(
            column_data_to_json(ColumnData::Bit(Some(true))),
            json!(true)
        );
        assert_eq!(
            column_data_to_json(ColumnData::String(Some(Cow::Borrowed("hi")))),
            json!("hi")
        );
    }

    #[test]
    fn column_data_float_nan_inf_become_null() {
        assert_eq!(
            column_data_to_json(ColumnData::F64(Some(f64::NAN))),
            json!(null)
        );
        assert_eq!(
            column_data_to_json(ColumnData::F64(Some(f64::INFINITY))),
            json!(null)
        );
        assert_eq!(
            column_data_to_json(ColumnData::F32(Some(f64::NEG_INFINITY as f32))),
            json!(null)
        );
        assert_eq!(column_data_to_json(ColumnData::F64(Some(1.5))), json!(1.5));
    }

    #[test]
    fn column_data_guid_binary_numeric_xml() {
        assert_eq!(
            column_data_to_json(ColumnData::Guid(Some(Uuid::nil()))),
            json!("00000000-0000-0000-0000-000000000000")
        );
        assert_eq!(
            column_data_to_json(ColumnData::Binary(Some(Cow::Borrowed(
                &[0x00, 0x0f, 0xff][..]
            )))),
            json!("000fff")
        );
        // Numeric keeps full precision as a string.
        assert_eq!(
            column_data_to_json(ColumnData::Numeric(Some(Numeric::new_with_scale(12345, 2)))),
            json!("123.45")
        );
        assert_eq!(
            column_data_to_json(ColumnData::Xml(Some(Cow::Borrowed(&XmlData::new("<x/>"))))),
            json!("<x/>")
        );
    }

    #[test]
    fn hex_encoding() {
        assert_eq!(hex(&[]), "");
        assert_eq!(hex(&[0xde, 0xad, 0xbe, 0xef]), "deadbeef");
        // Adversarial (perf pass §6): every byte value, checked against a
        // format!-based reference so the lookup table cannot drift.
        let all: Vec<u8> = (0..=u8::MAX).collect();
        let expected: String = all.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex(&all), expected);
        // High/nibble boundaries individually (0x0f/0x10/0xf0/0xff).
        assert_eq!(hex(&[0x0f, 0x10, 0xf0, 0xff]), "0f10f0ff");
    }

    // -- parameter binding ----------------------------------------------------

    #[test]
    fn bound_param_from_json_scalars() {
        assert!(matches!(
            BoundParam::from_json(&json!(null)),
            BoundParam::Null
        ));
        assert!(matches!(
            BoundParam::from_json(&json!(true)),
            BoundParam::Bool(true)
        ));
        assert!(matches!(
            BoundParam::from_json(&json!(-42)),
            BoundParam::Int(-42)
        ));
        assert!(matches!(
            BoundParam::from_json(&json!(1.5)),
            BoundParam::Real(f) if f == 1.5
        ));
        match BoundParam::from_json(&json!("text")) {
            BoundParam::Text(s) => assert_eq!(s, "text"),
            other => panic!("expected Text, got {other:?}"),
        }
    }

    #[test]
    fn bound_param_from_json_non_scalars_become_text() {
        // Arrays/objects bind as JSON text (engines can CAST server-side).
        match BoundParam::from_json(&json!([1, 2])) {
            BoundParam::Text(s) => assert_eq!(s, "[1,2]"),
            other => panic!("expected Text, got {other:?}"),
        }
        match BoundParam::from_json(&json!({"a": 1})) {
            BoundParam::Text(s) => assert_eq!(s, r#"{"a":1}"#),
            other => panic!("expected Text, got {other:?}"),
        }
    }

    #[test]
    fn bound_param_to_sql_variants() {
        assert!(matches!(BoundParam::Null.to_sql(), ColumnData::I64(None)));
        assert!(matches!(
            BoundParam::Bool(true).to_sql(),
            ColumnData::Bit(Some(true))
        ));
        assert!(matches!(
            BoundParam::Int(7).to_sql(),
            ColumnData::I64(Some(7))
        ));
        assert!(matches!(
            BoundParam::Real(2.5).to_sql(),
            ColumnData::F64(Some(f)) if f == 2.5
        ));
        match BoundParam::Text("x".into()).to_sql() {
            ColumnData::String(Some(s)) => assert_eq!(s, "x"),
            other => panic!("expected String, got {other:?}"),
        }
        match BoundParam::Bytes(vec![1, 2]).to_sql() {
            ColumnData::Binary(Some(b)) => assert_eq!(b.as_ref(), &[1, 2]),
            other => panic!("expected Binary, got {other:?}"),
        }
    }

    // -- browse id conventions ------------------------------------------------

    #[test]
    fn browse_id_prefixes() {
        // Root is empty; ids are "<kind>:<encoded seg>:...". Encoding is
        // percent-based so `:` and `%` inside identifiers survive.
        let root = NodeId::root();
        assert!(root.is_root());
        let db = NodeId::new(encode_id(&[KIND_DB, "master"]));
        assert_eq!(db.as_str(), "db:master");
        // A database name containing ':' is encoded, never split.
        let odd = NodeId::new(encode_id(&[KIND_DB, "my:db"]));
        assert_eq!(odd.as_str(), "db:my%3Adb");
        // Full-shape ids used by the other levels.
        assert_eq!(
            encode_id(&[KIND_SCHEMA, "master", "dbo"]),
            "schema:master:dbo"
        );
        assert_eq!(
            encode_id(&[KIND_TABLE, "master", "dbo", "t"]),
            "table:master:dbo:t"
        );
        // Malformed shapes are rejected by validate_segments (browse dispatch).
        assert_eq!(split_id("").len(), 0);
        assert_eq!(split_id("db:x").len(), 2);
    }

    // -- M2: id codec ---------------------------------------------------------

    #[test]
    fn codec_round_trip_simple() {
        assert_eq!(encode_segment("dbo"), "dbo");
        assert_eq!(decode_segment("dbo"), "dbo");
        assert_eq!(encode_id(&["master", "dbo"]), "master:dbo");
        assert_eq!(
            encode_id(&["db", "master", "dbo", "tbl"]),
            "db:master:dbo:tbl"
        );
    }

    #[test]
    fn codec_round_trip_colon_and_percent() {
        // ':' inside a segment must survive the round trip.
        assert_eq!(encode_segment("my:db"), "my%3Adb");
        assert_eq!(decode_segment("my%3Adb"), "my:db");
        // '%' must survive: encoding maps % -> %25 FIRST.
        assert_eq!(encode_segment("50%"), "50%25");
        assert_eq!(decode_segment("50%25"), "50%");
        // The adversarial pair: literal "%3A" in an identifier must NOT be
        // mis-decoded as a colon. Decoding reverses the order (%3A first,
        // then %25), so "%253A" -> "%3A" -> ... stays "%3A".
        assert_eq!(encode_segment("%3A"), "%253A");
        assert_eq!(decode_segment("%253A"), "%3A");
        // Full id round trip with both characters in every segment.
        let parts = ["we:ird", "50%:off", "%3A%25", ""];
        let id = encode_id(&parts);
        let raw = split_id(&id);
        assert_eq!(raw.len(), parts.len());
        for (seg, decoded) in raw.iter().zip(parts) {
            assert_eq!(decode_segment(seg), decoded);
        }
        // Empty segment encodes to "" and decodes back.
        assert_eq!(encode_segment(""), "");
        assert_eq!(decode_segment(""), "");
    }

    #[test]
    fn codec_validate_segment_counts() {
        let ok = validate_segments(&["master", "dbo"], 2, "schema").expect("ok");
        assert_eq!(ok, vec!["master".to_owned(), "dbo".to_owned()]);
        // Too few / too many segments are Config errors, not panics.
        let err = validate_segments(&["master"], 2, "schema").expect_err("too few");
        assert!(err.to_string().contains("expected 2 segment"));
        let err = validate_segments(&["a", "b", "c"], 2, "schema").expect_err("too many");
        assert!(err.to_string().contains("got 3"));
    }

    #[test]
    fn quote_ident_doubles_closing_bracket() {
        assert_eq!(quote_ident("dbo"), "[dbo]");
        assert_eq!(quote_ident("we]ird"), "[we]]ird]");
        // Every `]` doubles: one `]` -> open + `]]` + close; two -> `]]]]`.
        assert_eq!(quote_ident("]"), "[]]]");
        assert_eq!(quote_ident("]]"), "[]]]]]");
        assert_eq!(quote_ident(""), "[]");
    }

    #[test]
    fn escape_like_escapes_metacharacters_and_backslash() {
        // R3.3 #23: LIKE metacharacters escaped so user text matches
        // literally; the backslash (the ESCAPE char) is doubled too, so
        // `a\b` does not collapse to `ab`.
        assert_eq!(escape_like("Attendance"), "Attendance");
        assert_eq!(escape_like(""), "");
        assert_eq!(escape_like("50%"), "50\\%");
        assert_eq!(escape_like("a_b"), "a\\_b");
        // `[` opens a character set; `]` alone is literal (only paired).
        assert_eq!(escape_like("[abc]"), "\\[abc]");
        assert_eq!(escape_like("a\\b"), "a\\\\b");
        assert_eq!(escape_like("%_[]\\"), "\\%\\_\\[]\\\\");
    }

    #[test]
    fn search_sql_builders_carry_use_prefix_and_filters() {
        // R3.3 #23: pure builders pinned offline — single USE, shipped
        // objects hidden, TOP cap, escaped LIKE, deterministic order (the
        // live-regression class `schemas_sql_has_single_use` exists for).
        let obj = MssqlSession::search_objects_sql("we]db", false);
        assert!(obj.starts_with("USE [we]]db]; SELECT TOP (500) o.name"), "{obj}");
        assert_eq!(obj.matches("USE ").count(), 1, "{obj}");
        assert!(obj.contains("o.name LIKE @P1 ESCAPE '\\'"), "{obj}");
        assert!(obj.contains("AND o.is_ms_shipped = 0"), "{obj}");
        assert!(obj.contains("SCHEMA_NAME(o.schema_id)"), "{obj}");
        assert!(obj.ends_with("SCHEMA_NAME(o.schema_id), o.name"), "{obj}");

        let obj_all = MssqlSession::search_objects_sql("TestDb", true);
        assert!(!obj_all.contains("is_ms_shipped"), "{obj_all}");

        let col = MssqlSession::search_columns_sql("TestDb", false);
        assert!(col.starts_with("USE [TestDb]; SELECT TOP (500) c.name"), "{col}");
        assert_eq!(col.matches("USE ").count(), 1, "{col}");
        assert!(col.contains("o.type IN ('U', 'V')"), "{col}");
        assert!(col.contains("c.name LIKE @P1 ESCAPE '\\'"), "{col}");
        assert!(col.contains("AND o.is_ms_shipped = 0"), "{col}");
        // R3.3: the parent-kind column lets the frontend reveal a column hit
        // under the right object ancestor (table vs view).
        assert!(col.contains("CASE o.type WHEN 'U' THEN 'table' ELSE 'view' END AS parent_kind"), "{col}");
        assert!(col.ends_with("o.name, c.column_id"), "{col}");
    }

    #[test]
    fn use_target_and_ddl_batch_prefix() {
        assert_eq!(use_target("master"), "USE [master];");
        assert_eq!(use_target("we]db"), "USE [we]]db];");
        assert_eq!(ddl_batch_prefix("master"), "USE [master];\nGO\n");
        assert_eq!(ddl_batch_prefix("we]db"), "USE [we]]db];\nGO\n");
    }

    #[test]
    fn schemas_sql_has_single_use() {
        // Regression (live Msg 156): the catalog format strings used to
        // prepend a second `USE` in front of `use_target`, which already
        // yields `USE [db];` — the batch became `USE USE [db]; ...` and the
        // server rejected it at line 1.
        let sql = MssqlSession::schemas_sql("TestDb", false);
        assert!(
            sql.starts_with("USE [TestDb]; SELECT name FROM sys.schemas"),
            "{sql}"
        );
        assert_eq!(sql.matches("USE ").count(), 1, "{sql}");
        assert!(sql.contains("WHERE name NOT IN ('sys', 'information_schema')"));
        assert!(sql.ends_with("ORDER BY name"));
        // include_system drops the WHERE clause; `]` still doubles.
        let all = MssqlSession::schemas_sql("we]db", true);
        assert!(
            all.starts_with("USE [we]]db]; SELECT name FROM sys.schemas"),
            "{all}"
        );
        assert!(!all.contains("WHERE name NOT IN"), "{all}");
        assert_eq!(all.matches("USE ").count(), 1, "{all}");
    }

    #[test]
    fn completion_sql_builders_carry_use_prefix_and_filters() {
        // M3 Stage B: pure builders pinned offline — single USE, system
        // objects hidden, deterministic order (the live-regression class
        // `schemas_sql_has_single_use` exists for).
        let obj = MssqlSession::completion_objects_sql("we]db");
        assert!(obj.starts_with("USE [we]]db]; SELECT"), "{obj}");
        assert_eq!(obj.matches("USE ").count(), 1, "{obj}");
        assert!(
            obj.contains("o.type IN ('U', 'V', 'P', 'FN', 'IF', 'TF')"),
            "{obj}"
        );
        assert!(obj.contains("is_ms_shipped = 0"), "{obj}");
        assert!(obj.contains("ORDER BY CASE o.type"), "{obj}");
        // R1.1: owner schema in column 2 (name=0, kind=1 — order pinned).
        // The select list holds exactly two commas (3 columns); the CASE
        // expression for kind contains no commas itself.
        let select_list = obj
            .split_once("SELECT")
            .map(|(_, rest)| rest.split_once("FROM").map(|(s, _)| s).unwrap_or(""))
            .unwrap_or("");
        assert_eq!(select_list.matches(',').count(), 2, "{obj}");
        assert!(select_list.contains("SCHEMA_NAME(o.schema_id)"), "{obj}");

        let col = MssqlSession::completion_columns_sql("we]db");
        assert!(col.starts_with("USE [we]]db]; SELECT"), "{col}");
        assert_eq!(col.matches("USE ").count(), 1, "{col}");
        assert!(col.contains("o.type IN ('U', 'V')"), "{col}");
        assert!(col.contains("is_ms_shipped = 0"), "{col}");
        // Deterministic order ends at column_id (duplicate-name safe).
        assert!(
            col.ends_with("ORDER BY SCHEMA_NAME(o.schema_id), o.name, c.column_id"),
            "{col}"
        );
    }

    #[test]
    fn fk_sql_matches_catalog_columns() {
        // Regression (live Msg 207): the FK introspection selected
        // `fk.delete_desc` / `fk.update_desc`, but sys.foreign_keys exposes
        // the descriptors as delete_referential_action_desc /
        // update_referential_action_desc. Both child-browse and DDL run this
        // SQL, so EVERY table expansion failed on any server — pin the exact
        // names so a rename can never silently regress again.
        let sql = MssqlSession::fk_sql("TestDb");
        assert!(sql.contains("fk.delete_referential_action_desc"), "{sql}");
        assert!(sql.contains("fk.update_referential_action_desc"), "{sql}");
        assert!(!sql.contains("fk.delete_desc"), "{sql}");
        assert!(!sql.contains("fk.update_desc"), "{sql}");
        assert!(sql.starts_with("USE [TestDb]; SELECT fk.name"), "{sql}");
        assert_eq!(sql.matches("USE ").count(), 1, "{sql}");
        // `]` in the database name still doubles (use_target contract).
        let weird = MssqlSession::fk_sql("we]db");
        assert!(weird.starts_with("USE [we]]db]; SELECT fk.name"), "{weird}");
    }

    #[test]
    fn diagram_sql_pins_catalog_shapes() {
        // M6 Stage A: the three diagram catalog queries share fk_sql's
        // gotchas — the `USE` prefix contract (single `USE`, `]` doubled),
        // the `*_referential_action_desc` names (NOT `*_desc`, live Msg 207
        // class), and the user-table-only filters. Pin all of them.
        let cols = MssqlSession::diagram_columns_sql("TestDb");
        assert!(cols.starts_with("USE [TestDb]; SELECT SCHEMA_NAME"), "{cols}");
        assert!(cols.contains("o.type = 'U'"), "{cols}");
        assert!(cols.contains("o.is_ms_shipped = 0"), "{cols}");
        assert_eq!(cols.matches("USE ").count(), 1, "{cols}");

        let pk = MssqlSession::diagram_pk_sql("TestDb");
        assert!(pk.contains("i.is_primary_key = 1"), "{pk}");
        assert!(pk.contains("ic.is_included_column = 0"), "{pk}");
        assert_eq!(pk.matches("USE ").count(), 1, "{pk}");

        let fks = MssqlSession::diagram_fks_sql("TestDb");
        assert!(fks.contains("fk.delete_referential_action_desc"), "{fks}");
        assert!(fks.contains("fk.update_referential_action_desc"), "{fks}");
        assert!(!fks.contains("fk.delete_desc"), "{fks}");
        assert!(!fks.contains("fk.update_desc"), "{fks}");
        assert!(fks.contains("sys.foreign_key_columns"), "{fks}");
        assert!(fks.contains("rt.is_ms_shipped = 0"), "{fks}");
        assert_eq!(fks.matches("USE ").count(), 1, "{fks}");

        // `]` in the database name still doubles (use_target contract).
        let weird = MssqlSession::diagram_columns_sql("we]db");
        assert!(weird.starts_with("USE [we]]db]; SELECT SCHEMA_NAME"), "{weird}");
    }

    // -- M2: render_type ------------------------------------------------------

    #[test]
    fn render_type_lengths_and_params() {
        // nchar/nvarchar: max_length is BYTES -> /2 floor, min 1.
        assert_eq!(render_type("nvarchar", 40, 0, 0), "NVARCHAR(20)");
        assert_eq!(render_type("nchar", 3, 0, 0), "NCHAR(1)"); // floor to 1
        assert_eq!(render_type("nvarchar", -1, 0, 0), "NVARCHAR(MAX)");
        // char/varchar/binary/varbinary: as-is; -1 -> MAX.
        assert_eq!(render_type("varchar", 50, 0, 0), "VARCHAR(50)");
        assert_eq!(render_type("char", 10, 0, 0), "CHAR(10)");
        assert_eq!(render_type("varbinary", -1, 0, 0), "VARBINARY(MAX)");
        // decimal/numeric.
        assert_eq!(render_type("decimal", 0, 10, 2), "DECIMAL(10, 2)");
        assert_eq!(render_type("numeric", 0, 0, 0), "DECIMAL"); // p <= 0 -> bare
        // datetime2/time/datetimeoffset: width only when scale != 7.
        assert_eq!(render_type("datetime2", 0, 0, 7), "DATETIME2");
        assert_eq!(render_type("datetime2", 0, 0, 3), "DATETIME2(3)");
        assert_eq!(render_type("time", 0, 0, 0), "TIME(0)");
        assert_eq!(render_type("datetimeoffset", 0, 0, 3), "DATETIMEOFFSET(3)");
        // datetime NEVER gets a width (Msg 2716).
        assert_eq!(render_type("datetime", 0, 0, 3), "DATETIME");
        // Bare types.
        for t in [
            "int",
            "bigint",
            "tinyint",
            "smallint",
            "bit",
            "float",
            "real",
            "date",
            "smalldatetime",
            "uniqueidentifier",
            "xml",
            "money",
            "smallmoney",
            "timestamp",
            "rowversion",
            "geography",
            "geometry",
            "sql_variant",
            "image",
            "text",
            "ntext",
        ] {
            assert_eq!(render_type(t, 4, 10, 2), t.to_uppercase(), "bare: {t}");
        }
    }

    // -- M2: column rendering -------------------------------------------------

    fn col(name: &str, type_sql: &str) -> DdlColumn {
        DdlColumn {
            name: name.into(),
            type_sql: type_sql.into(),
            identity: None,
            identity_unknown: false,
            default: None,
            not_null: false,
            is_computed: false,
            computed_def: None,
            persisted: None,
        }
    }

    #[test]
    fn render_column_canonical_order() {
        // [name] type [IDENTITY(s,i)] [DEFAULT d] [NOT NULL]
        let mut c = col("id", "INT");
        c.identity = Some((7, 3));
        c.not_null = true;
        assert_eq!(render_column(&c), "[id] INT IDENTITY(7, 3) NOT NULL");

        let mut d = col("note", "NVARCHAR(20)");
        d.default = Some("(N'x')".into());
        assert_eq!(render_column(&d), "[note] NVARCHAR(20) DEFAULT (N'x')");

        // Identity with unknown seed/incr -> bare IDENTITY.
        let mut b = col("id", "INT");
        b.identity_unknown = true;
        assert_eq!(render_column(&b), "[id] INT IDENTITY");
    }

    #[test]
    fn render_column_computed_rules() {
        // TYPELESS + defensive wrapping; never an explicit NULL.
        let mut c = col("lit", "INT");
        c.is_computed = true;
        c.computed_def = Some("((2))".into());
        // Nullable literal: no NOT NULL, no PERSISTED, no explicit NULL.
        assert_eq!(render_column(&c), "[lit] AS (((2)))");

        // Literal computed as reported by the catalog (not_null, persisted
        // missing): defensive PERSISTED before NOT NULL (Msg 8183).
        let mut l = col("lit", "INT");
        l.is_computed = true;
        l.computed_def = Some("((2))".into());
        l.not_null = true;
        assert_eq!(render_column(&l), "[lit] AS (((2))) PERSISTED NOT NULL");

        // PERSISTED column: faithful emission.
        let mut p = col("tot", "INT");
        p.is_computed = true;
        p.computed_def = Some("([amt])".into());
        p.persisted = Some(true);
        assert_eq!(render_column(&p), "[tot] AS (([amt])) PERSISTED");

        // PERSISTED NOT NULL (order: PERSISTED before NOT NULL, probe 12i).
        let mut q = col("tot", "INT");
        q.is_computed = true;
        q.computed_def = Some("([amt])".into());
        q.persisted = Some(true);
        q.not_null = true;
        assert_eq!(render_column(&q), "[tot] AS (([amt])) PERSISTED NOT NULL");

        // Defensive: computed NOT NULL but catalog persisted is Some(false).
        let mut d = col("tot", "INT");
        d.is_computed = true;
        d.computed_def = Some("([amt])".into());
        d.persisted = Some(false);
        d.not_null = true;
        assert_eq!(render_column(&d), "[tot] AS (([amt])) PERSISTED NOT NULL");

        // Missing definition: defensive "AS (NULL)".
        let mut m = col("x", "INT");
        m.is_computed = true;
        assert_eq!(render_column(&m), "[x] AS (NULL)");
    }

    // -- M2: FK action mapping -------------------------------------------------

    #[test]
    fn fk_action_mapping() {
        assert_eq!(map_action("CASCADE"), "CASCADE");
        assert_eq!(map_action("SET_NULL"), "SET NULL");
        assert_eq!(map_action("SET_DEFAULT"), "SET DEFAULT");
        assert_eq!(map_action("NO_ACTION"), "");
        // Unknown descriptors pass through verbatim.
        assert_eq!(map_action("SOME_FUTURE_ACTION"), "SOME_FUTURE_ACTION");
        assert_eq!(action_clause("DELETE", ""), "");
        assert_eq!(action_clause("UPDATE", "SET NULL"), " ON UPDATE SET NULL");
    }

    fn fk() -> FkInfo {
        FkInfo {
            name: "FK_x".into(),
            ref_schema: "dbo".into(),
            ref_table: "ref".into(),
            parent_cols: vec!["ref".into()],
            ref_cols: vec!["r".into()],
            delete_action: String::new(),
            update_action: String::new(),
        }
    }

    #[test]
    fn render_fk_action_clauses() {
        let mut f = fk();
        assert_eq!(
            render_fk(&f),
            "CONSTRAINT [FK_x] FOREIGN KEY ([ref]) REFERENCES [dbo].[ref] ([r])"
        );
        f.delete_action = "CASCADE".into();
        f.update_action = "SET NULL".into();
        assert_eq!(
            render_fk(&f),
            "CONSTRAINT [FK_x] FOREIGN KEY ([ref]) REFERENCES [dbo].[ref] ([r]) \
             ON DELETE CASCADE ON UPDATE SET NULL"
        );
        // Multi-column pairs stay parallel.
        let mut m = fk();
        m.parent_cols = vec!["a".into(), "b".into()];
        m.ref_cols = vec!["x".into(), "y".into()];
        assert!(render_fk(&m).contains("FOREIGN KEY ([a], [b]) REFERENCES [dbo].[ref] ([x], [y])"));
    }

    // -- M2: index rendering ----------------------------------------------------

    fn ix(name: &str, type_desc: &str) -> IndexInfo {
        IndexInfo {
            name: name.into(),
            type_desc: type_desc.into(),
            is_unique: false,
            is_primary_key: false,
            is_unique_constraint: false,
            filter_definition: None,
            is_enforced: None,
            key_columns: Vec::new(),
            included_columns: Vec::new(),
        }
    }

    #[test]
    fn render_pk_uq_and_not_enforced_gating() {
        let mut pk = ix("PK_t", "CLUSTERED");
        pk.is_primary_key = true;
        pk.key_columns = vec!["id".into()];
        assert_eq!(
            render_pk(&pk),
            "CONSTRAINT [PK_t] PRIMARY KEY CLUSTERED ([id])"
        );
        // NOT ENFORCED only when the catalog says Some(false).
        pk.is_enforced = Some(false);
        assert_eq!(
            render_pk(&pk),
            "CONSTRAINT [PK_t] PRIMARY KEY CLUSTERED ([id]) NOT ENFORCED"
        );
        pk.is_enforced = Some(true);
        assert_eq!(
            render_pk(&pk),
            "CONSTRAINT [PK_t] PRIMARY KEY CLUSTERED ([id])"
        );
        // UNKNOWN (None) -> no NOT ENFORCED.
        pk.is_enforced = None;
        assert_eq!(
            render_pk(&pk),
            "CONSTRAINT [PK_t] PRIMARY KEY CLUSTERED ([id])"
        );

        let mut uq = ix("UQ_t", "NONCLUSTERED");
        uq.is_unique_constraint = true;
        uq.key_columns = vec!["email".into()];
        assert_eq!(
            render_uq(&uq),
            "CONSTRAINT [UQ_t] UNIQUE NONCLUSTERED ([email])"
        );
    }

    #[test]
    fn render_create_index_shapes() {
        // Plain nonclustered index.
        let mut plain = ix("IX_t", "NONCLUSTERED");
        plain.key_columns = vec!["amt".into()];
        assert_eq!(
            render_create_index(&plain, "dbo", "t"),
            "CREATE NONCLUSTERED INDEX [IX_t] ON [dbo].[t] ([amt]);"
        );

        // Filtered index: filter_definition emitted verbatim.
        let mut filtered = ix("IX_t", "NONCLUSTERED");
        filtered.key_columns = vec!["amt".into()];
        filtered.filter_definition = Some("([amt]>(0))".into());
        assert_eq!(
            render_create_index(&filtered, "dbo", "t"),
            "CREATE NONCLUSTERED INDEX [IX_t] ON [dbo].[t] ([amt]) WHERE ([amt]>(0));"
        );

        // INCLUDE columns.
        let mut incl = ix("IX_t", "NONCLUSTERED");
        incl.key_columns = vec!["amt".into()];
        incl.included_columns = vec!["note".into()];
        assert_eq!(
            render_create_index(&incl, "dbo", "t"),
            "CREATE NONCLUSTERED INDEX [IX_t] ON [dbo].[t] ([amt]) INCLUDE ([note]);"
        );

        // Unique clustered.
        let mut uniq = ix("IX_u", "CLUSTERED");
        uniq.is_unique = true;
        uniq.key_columns = vec!["k".into()];
        assert_eq!(
            render_create_index(&uniq, "dbo", "t"),
            "CREATE UNIQUE CLUSTERED INDEX [IX_u] ON [dbo].[t] ([k]);"
        );

        // Columnstore: no column list.
        let mut cs = ix("CX_t", "NONCLUSTERED COLUMNSTORE");
        cs.key_columns = vec!["ignored".into()];
        assert_eq!(
            render_create_index(&cs, "dbo", "t"),
            "CREATE NONCLUSTERED COLUMNSTORE INDEX [CX_t] ON [dbo].[t];"
        );

        // Keyword mapping.
        assert_eq!(clustered_keyword("CLUSTERED"), Some("CLUSTERED"));
        assert_eq!(clustered_keyword("NONCLUSTERED"), Some("NONCLUSTERED"));
        assert_eq!(
            clustered_keyword("CLUSTERED COLUMNSTORE"),
            Some("CLUSTERED")
        );
        assert_eq!(clustered_keyword("XML"), None);
    }

    // -- M2: full composer -----------------------------------------------------

    #[test]
    fn compose_table_ddl_full_shape() {
        // Mirror of probe 12l L3: identity, default, decimal, computed
        // (literal + persisted), PK, UQ, FK, filtered index with INCLUDE.
        let mut id = col("id", "INT");
        id.identity = Some((7, 3));
        id.not_null = true;
        let mut note = col("note", "NVARCHAR(20)");
        note.default = Some("(N'x')".into());
        let mut amt = col("amt", "DECIMAL(10, 2)");
        amt.not_null = true;
        let mut lit = col("lit", "INT");
        lit.is_computed = true;
        lit.computed_def = Some("((2))".into());
        lit.not_null = true; // catalog: is_nullable=0, is_persisted=0
        let cols = vec![id, note, amt, lit];

        let mut pk = ix("PK_m2l3_tbl", "CLUSTERED");
        pk.is_primary_key = true;
        pk.key_columns = vec!["id".into()];
        let mut uq = ix("UQ_m2l3_tbl", "NONCLUSTERED");
        uq.is_unique_constraint = true;
        uq.key_columns = vec!["note".into()];
        let mut fki = ix("FK_m2l3_tbl", "NONCLUSTERED");
        fki.key_columns = vec!["ref".into()];
        let mut standalone = ix("IX_m2l3_tbl", "NONCLUSTERED");
        standalone.key_columns = vec!["amt".into()];
        standalone.included_columns = vec!["note".into()];
        standalone.filter_definition = Some("([amt]>(0))".into());
        let indexes = vec![pk, uq, fki, standalone];

        let f = FkInfo {
            name: "FK_m2l3_tbl".into(),
            ref_schema: "dbo".into(),
            ref_table: "m2l3_ref".into(),
            parent_cols: vec!["ref".into()],
            ref_cols: vec!["r".into()],
            delete_action: "CASCADE".into(),
            update_action: "SET NULL".into(),
        };

        let out = compose_table_ddl("dbo", "m2l3_tbl", &cols, &indexes, &[f]);
        assert_eq!(
            out,
            "CREATE TABLE [dbo].[m2l3_tbl] (\n\
             \x20   [id] INT IDENTITY(7, 3) NOT NULL,\n\
             \x20   [note] NVARCHAR(20) DEFAULT (N'x'),\n\
             \x20   [amt] DECIMAL(10, 2) NOT NULL,\n\
             \x20   [lit] AS (((2))) PERSISTED NOT NULL,\n\
             \x20   CONSTRAINT [PK_m2l3_tbl] PRIMARY KEY CLUSTERED ([id]),\n\
             \x20   CONSTRAINT [UQ_m2l3_tbl] UNIQUE NONCLUSTERED ([note]),\n\
             \x20   CONSTRAINT [FK_m2l3_tbl] FOREIGN KEY ([ref]) REFERENCES [dbo].[m2l3_ref] ([r]) ON DELETE CASCADE ON UPDATE SET NULL\n\
             );\n\
             CREATE NONCLUSTERED INDEX [IX_m2l3_tbl] ON [dbo].[m2l3_tbl] ([amt]) INCLUDE ([note]) WHERE ([amt]>(0));\n"
        );
    }

    #[test]
    fn compose_table_ddl_empty_indexes_and_no_constraints() {
        let a = col("a", "INT");
        let out = compose_table_ddl("dbo", "t", &[a], &[], &[]);
        assert_eq!(out, "CREATE TABLE [dbo].[t] (\n    [a] INT\n);\n");
    }

    #[test]
    fn compose_table_ddl_fk_auto_index_requires_name_and_columns_match() {
        let a = col("a", "INT");
        let b = col("b", "INT");
        let fk = FkInfo {
            name: "FK_x".into(),
            ref_schema: "dbo".into(),
            ref_table: "r".into(),
            parent_cols: vec!["a".into()],
            ref_cols: vec!["v".into()],
            delete_action: String::new(),
            update_action: String::new(),
        };

        // Same name as the FK but DIFFERENT key columns: a genuine standalone
        // index (indexes and constraints have separate name namespaces) —
        // must still render.
        let mut same_name = ix("FK_x", "NONCLUSTERED");
        same_name.key_columns = vec!["b".into()];
        let out = compose_table_ddl(
            "dbo",
            "t",
            &[a.clone(), b.clone()],
            &[same_name],
            std::slice::from_ref(&fk),
        );
        assert!(
            out.contains("CREATE NONCLUSTERED INDEX [FK_x] ON [dbo].[t] ([b]);"),
            "{out}"
        );
        assert!(
            out.contains("FOREIGN KEY ([a]) REFERENCES [dbo].[r] ([v])"),
            "{out}"
        );

        // Same name AND same columns: the FK auto-support index — must be
        // omitted because the FOREIGN KEY clause recreates it (probe 12l L3).
        let mut auto = ix("FK_x", "NONCLUSTERED");
        auto.key_columns = vec!["a".into()];
        let out2 = compose_table_ddl(
            "dbo",
            "t",
            &[a.clone(), b.clone()],
            &[auto],
            std::slice::from_ref(&fk),
        );
        assert!(!out2.contains("CREATE NONCLUSTERED INDEX"), "{out2}");
        assert!(
            out2.contains("FOREIGN KEY ([a]) REFERENCES [dbo].[r] ([v])"),
            "{out2}"
        );

        // Multi-column FK: columns must match IN ORDER. A reversed column
        // list is not the auto-support index and must render.
        let c = col("c", "INT");
        let fk2 = FkInfo {
            name: "FK_m".into(),
            ref_schema: "dbo".into(),
            ref_table: "r".into(),
            parent_cols: vec!["a".into(), "b".into()],
            ref_cols: vec!["v1".into(), "v2".into()],
            delete_action: String::new(),
            update_action: String::new(),
        };
        let mut rev = ix("FK_m", "NONCLUSTERED");
        rev.key_columns = vec!["b".into(), "a".into()];
        let out3 = compose_table_ddl("dbo", "t", &[a.clone(), b.clone(), c], &[rev], &[fk2]);
        assert!(
            out3.contains("CREATE NONCLUSTERED INDEX [FK_m] ON [dbo].[t] ([b], [a]);"),
            "{out3}"
        );
    }

    // -- M2: row parsers -------------------------------------------------------

    #[test]
    fn column_info_from_row_parses_catalog_shape() {
        // Full row as the introspection query returns it.
        let row = vec![
            serde_json::json!("id"),
            serde_json::json!("int"),
            serde_json::json!(4),     // max_length
            serde_json::json!(10),    // precision
            serde_json::json!(0),     // scale
            serde_json::json!(false), // is_nullable
            serde_json::json!(true),  // is_identity
            serde_json::json!(false), // is_computed
            serde_json::json!(null),  // computed_def
            serde_json::json!(null),  // is_persisted
            serde_json::json!(null),  // default_def
            serde_json::json!(7),     // identity_seed (number)
            serde_json::json!(3),     // identity_incr (number)
        ];
        let c = column_info_from_row(&row);
        assert_eq!(c.name, "id");
        assert_eq!(c.type_sql, "INT");
        assert_eq!(c.identity, Some((7, 3)));
        assert!(!c.identity_unknown);
        assert!(c.not_null);
        assert!(!c.is_computed);

        // Identity seed/increment arriving as numeric STRINGS (sql_variant
        // through tiberius renders Numeric as a string).
        let row_str = vec![
            serde_json::json!("id"),
            serde_json::json!("bigint"),
            serde_json::json!(8),
            serde_json::json!(0),
            serde_json::json!(0),
            serde_json::json!(false),
            serde_json::json!(true),
            serde_json::json!(false),
            serde_json::json!(null),
            serde_json::json!(null),
            serde_json::json!(null),
            serde_json::json!("1000"),
            serde_json::json!("1"),
        ];
        let c2 = column_info_from_row(&row_str);
        assert_eq!(c2.identity, Some((1000, 1)));

        // Identity with NULL seed (bare IDENTITY fallback).
        let row_bare = vec![
            serde_json::json!("id"),
            serde_json::json!("int"),
            serde_json::json!(4),
            serde_json::json!(0),
            serde_json::json!(0),
            serde_json::json!(false),
            serde_json::json!(true),
            serde_json::json!(false),
            serde_json::json!(null),
            serde_json::json!(null),
            serde_json::json!(null),
            serde_json::json!(null),
            serde_json::json!(null),
        ];
        let c3 = column_info_from_row(&row_bare);
        assert_eq!(c3.identity, None);
        assert!(c3.identity_unknown);

        // Computed literal column: not_null + persisted absent -> the
        // composer's defensive path (tested in render_column_computed_rules).
        let row_comp = vec![
            serde_json::json!("lit"),
            serde_json::json!("int"),
            serde_json::json!(4),
            serde_json::json!(0),
            serde_json::json!(0),
            serde_json::json!(false), // is_nullable = 0
            serde_json::json!(false), // is_identity
            serde_json::json!(true),  // is_computed
            serde_json::json!("((2))"),
            serde_json::json!(false), // is_persisted = 0
            serde_json::json!(null),
            serde_json::json!(null),
            serde_json::json!(null),
        ];
        let c4 = column_info_from_row(&row_comp);
        assert!(c4.is_computed);
        assert!(c4.not_null);
        assert_eq!(c4.persisted, Some(false));
        assert_eq!(c4.computed_def.as_deref(), Some("((2))"));

        // Malformed/short row: everything defaults, never panics.
        let c5 = column_info_from_row(&[]);
        assert_eq!(c5.name, "");
        assert_eq!(c5.type_sql, "");
        assert!(!c5.not_null);
        let c6 = column_info_from_row(&[serde_json::json!("x")]);
        assert_eq!(c6.name, "x");
        assert_eq!(c6.type_sql, "");
    }

    // -- M2: node metadata (node-detail pane wire) ---------------------------

    #[test]
    fn attach_column_meta_full_shape() {
        let mut c = col("id", "INT");
        c.identity = Some((7, 3));
        c.not_null = true;
        c.default = Some("((5))".into());
        let mut node = TreeNode::new(NodeId::new("column:db:dbo:t:id"), "column", "id", false);
        attach_column_meta(&mut node, &c);
        assert_eq!(node.meta["type"], serde_json::json!("INT"));
        // nullable is the inverse of not_null — the pane never double-negates.
        assert_eq!(node.meta["nullable"], serde_json::json!(false));
        assert_eq!(node.meta["identity"], serde_json::json!(true));
        assert_eq!(node.meta["identity_seed"], serde_json::json!(7));
        assert_eq!(node.meta["identity_incr"], serde_json::json!(3));
        assert_eq!(node.meta["computed"], serde_json::json!(false));
        assert!(node.meta["computed_definition"].is_null());
        assert!(node.meta["persisted"].is_null());
        assert_eq!(node.meta["default"], serde_json::json!("((5))"));
    }

    #[test]
    fn attach_column_meta_identity_unknown_and_defaults() {
        // identity_unknown -> identity true, seed/incr null (bare IDENTITY).
        let mut c = col("id", "INT");
        c.identity_unknown = true;
        // not_null defaults false -> nullable true (malformed-row policy).
        let mut node = TreeNode::new(NodeId::new("column:db:dbo:t:id"), "column", "id", false);
        attach_column_meta(&mut node, &c);
        assert_eq!(node.meta["identity"], serde_json::json!(true));
        assert!(node.meta["identity_seed"].is_null());
        assert!(node.meta["identity_incr"].is_null());
        assert_eq!(node.meta["nullable"], serde_json::json!(true));

        // Non-identity column: identity false with null seed/incr.
        let plain = col("x", "INT");
        let mut node2 = TreeNode::new(NodeId::new("column:db:dbo:t:x"), "column", "x", false);
        attach_column_meta(&mut node2, &plain);
        assert_eq!(node2.meta["identity"], serde_json::json!(false));
        assert!(node2.meta["identity_seed"].is_null());
        assert!(node2.meta["identity_incr"].is_null());
    }

    #[test]
    fn attach_column_meta_computed_and_persisted() {
        let mut c = col("tot", "INT");
        c.is_computed = true;
        c.computed_def = Some("([amt])".into());
        c.persisted = Some(true);
        c.not_null = true;
        let mut node = TreeNode::new(NodeId::new("column:db:dbo:t:tot"), "column", "tot", false);
        attach_column_meta(&mut node, &c);
        assert_eq!(node.meta["computed"], serde_json::json!(true));
        assert_eq!(
            node.meta["computed_definition"],
            serde_json::json!("([amt])")
        );
        assert_eq!(node.meta["persisted"], serde_json::json!(true));
        assert_eq!(node.meta["nullable"], serde_json::json!(false));

        // persisted absent -> JSON null, never false: the pane must not
        // confuse "unknown" with "not persisted".
        let mut q = col("q", "INT");
        q.is_computed = true;
        q.persisted = None;
        let mut node3 = TreeNode::new(NodeId::new("column:db:dbo:t:q"), "column", "q", false);
        attach_column_meta(&mut node3, &q);
        assert!(node3.meta["persisted"].is_null());
    }

    #[test]
    fn attach_index_meta_covers_all_fields() {
        let mut i = ix("PK_t", "CLUSTERED");
        i.is_unique = true;
        i.is_primary_key = true;
        i.is_enforced = Some(true);
        i.key_columns = vec!["id".into()];
        let mut node = TreeNode::new(NodeId::new("index:db:dbo:t:PK_t"), "index", "PK_t", false);
        attach_index_meta(&mut node, &i);
        assert_eq!(node.meta["type_desc"], serde_json::json!("CLUSTERED"));
        assert_eq!(node.meta["is_unique"], serde_json::json!(true));
        assert_eq!(node.meta["is_primary_key"], serde_json::json!(true));
        assert_eq!(node.meta["is_unique_constraint"], serde_json::json!(false));
        assert_eq!(node.meta["is_enforced"], serde_json::json!(true));
        assert_eq!(node.meta["key_columns"], serde_json::json!(["id"]));
        assert_eq!(node.meta["included_columns"], serde_json::json!([]));
        assert!(node.meta["filter_definition"].is_null());

        // Filter + include columns + unenforced (NOT ENFORCED) path.
        let mut f = ix("IX_t", "NONCLUSTERED");
        f.filter_definition = Some("([amt]>(0))".into());
        f.is_enforced = Some(false);
        f.included_columns = vec!["note".into()];
        f.key_columns = vec!["amt".into()];
        let mut node2 = TreeNode::new(NodeId::new("index:db:dbo:t:IX_t"), "index", "IX_t", false);
        attach_index_meta(&mut node2, &f);
        assert_eq!(
            node2.meta["filter_definition"],
            serde_json::json!("([amt]>(0))")
        );
        assert_eq!(node2.meta["is_enforced"], serde_json::json!(false));
        assert_eq!(node2.meta["included_columns"], serde_json::json!(["note"]));

        // is_enforced absent -> null, never false.
        let plain = ix("IX_n", "NONCLUSTERED");
        let mut node3 = TreeNode::new(NodeId::new("index:db:dbo:t:IX_n"), "index", "IX_n", false);
        attach_index_meta(&mut node3, &plain);
        assert!(node3.meta["is_enforced"].is_null());
    }

    #[test]
    fn attach_fk_meta_covers_all_fields() {
        let mut f = fk();
        f.delete_action = "CASCADE".into();
        f.update_action = "SET NULL".into();
        f.parent_cols = vec!["a".into(), "b".into()];
        f.ref_cols = vec!["x".into(), "y".into()];
        let mut node = TreeNode::new(NodeId::new("fk:db:dbo:t:FK_x"), "fk", "FK_x", false);
        attach_fk_meta(&mut node, &f);
        assert_eq!(node.meta["ref_schema"], serde_json::json!("dbo"));
        assert_eq!(node.meta["ref_table"], serde_json::json!("ref"));
        // Parallel column vectors keep their declared order.
        assert_eq!(node.meta["parent_cols"], serde_json::json!(["a", "b"]));
        assert_eq!(node.meta["ref_cols"], serde_json::json!(["x", "y"]));
        assert_eq!(node.meta["delete_action"], serde_json::json!("CASCADE"));
        assert_eq!(node.meta["update_action"], serde_json::json!("SET NULL"));

        // NO_ACTION maps to empty strings; the pane renders them as absent.
        let mut node2 = TreeNode::new(NodeId::new("fk:db:dbo:t:FK_x"), "fk", "FK_x", false);
        attach_fk_meta(&mut node2, &fk());
        assert_eq!(node2.meta["delete_action"], serde_json::json!(""));
        assert_eq!(node2.meta["update_action"], serde_json::json!(""));
    }

    #[test]
    fn group_index_parts_splits_key_and_include_columns() {
        // Two indexes; the second has an INCLUDE column (key_ordinal = 0,
        // probe 12i J4) and rows arrive out of key order.
        let rows = vec![
            vec![
                serde_json::json!("IX_b"),
                serde_json::json!("NONCLUSTERED"),
                serde_json::json!(false),
                serde_json::json!(false),
                serde_json::json!(false),
                serde_json::json!(null),
                serde_json::json!(null),
                serde_json::json!("note"),
                serde_json::json!(0),
                serde_json::json!(true),
            ],
            vec![
                serde_json::json!("IX_b"),
                serde_json::json!("NONCLUSTERED"),
                serde_json::json!(false),
                serde_json::json!(false),
                serde_json::json!(false),
                serde_json::json!(null),
                serde_json::json!(null),
                serde_json::json!("amt"),
                serde_json::json!(2),
                serde_json::json!(false),
            ],
            vec![
                serde_json::json!("IX_b"),
                serde_json::json!("NONCLUSTERED"),
                serde_json::json!(false),
                serde_json::json!(false),
                serde_json::json!(false),
                serde_json::json!(null),
                serde_json::json!(null),
                serde_json::json!("other"),
                serde_json::json!(1),
                serde_json::json!(false),
            ],
            vec![
                serde_json::json!("PK_a"),
                serde_json::json!("CLUSTERED"),
                serde_json::json!(true),
                serde_json::json!(true),
                serde_json::json!(false),
                serde_json::json!(null),
                serde_json::json!(null),
                serde_json::json!("id"),
                serde_json::json!(1),
                serde_json::json!(false),
            ],
        ];
        let out = group_index_parts(&rows);
        assert_eq!(out.len(), 2);
        // First-appearance order is preserved.
        assert_eq!(out[0].name, "IX_b");
        assert_eq!(
            out[0].key_columns,
            vec!["other".to_owned(), "amt".to_owned()]
        );
        assert_eq!(out[0].included_columns, vec!["note".to_owned()]);
        assert_eq!(out[1].name, "PK_a");
        assert!(out[1].is_primary_key);
        assert_eq!(out[1].key_columns, vec!["id".to_owned()]);
        // Empty input.
        assert!(group_index_parts(&[]).is_empty());
    }

    #[test]
    fn group_fks_pairs_columns_and_maps_actions() {
        let rows = vec![
            vec![
                serde_json::json!("FK_1"),
                serde_json::json!("dbo"),
                serde_json::json!("parent_tbl"),
                serde_json::json!("a"),
                serde_json::json!("x"),
                serde_json::json!("CASCADE"),
                serde_json::json!("SET_NULL"),
            ],
            vec![
                serde_json::json!("FK_1"),
                serde_json::json!("dbo"),
                serde_json::json!("parent_tbl"),
                serde_json::json!("b"),
                serde_json::json!("y"),
                serde_json::json!("CASCADE"),
                serde_json::json!("SET_NULL"),
            ],
        ];
        let out = group_fks(&rows);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].parent_cols, vec!["a".to_owned(), "b".to_owned()]);
        assert_eq!(out[0].ref_cols, vec!["x".to_owned(), "y".to_owned()]);
        assert_eq!(out[0].delete_action, "CASCADE");
        assert_eq!(out[0].update_action, "SET NULL");
        assert!(group_fks(&[]).is_empty());
    }

    #[test]
    fn group_diagram_edges_pairs_columns_and_maps_actions() {
        // M6 Stage A: database-wide FK rows group into ONE edge per
        // constraint, columns stay parallel in constraint order, ids are
        // schema-qualified, actions map through map_action.
        let row = |ps: &str, pt: &str, fk: &str, rs: &str, rt: &str, pc: &str, rc: &str,
                   d: &str, u: &str| {
            vec![
                serde_json::json!(ps),
                serde_json::json!(pt),
                serde_json::json!(fk),
                serde_json::json!(rs),
                serde_json::json!(rt),
                serde_json::json!(pc),
                serde_json::json!(rc),
                serde_json::json!(d),
                serde_json::json!(u),
            ]
        };
        let rows = vec![
            row("dbo", "orders", "FK_orders_customers", "dbo", "customers",
                "customer_id", "id", "CASCADE", "SET_NULL"),
            row("dbo", "orders", "FK_orders_customers", "dbo", "customers",
                "cust_no", "serial", "CASCADE", "SET_NULL"),
            row("sales", "invoices", "FK_invoices_customers", "dbo", "customers",
                "cust", "id", "NO_ACTION", "NO_ACTION"),
        ];
        let out = group_diagram_edges(&rows);
        assert_eq!(out.len(), 2, "{out:?}");
        let e = out
            .iter()
            .find(|e| e.name == "FK_orders_customers")
            .expect("orders edge");
        assert_eq!(e.id, "dbo.FK_orders_customers");
        assert_eq!(e.from, "dbo.orders");
        assert_eq!(e.to, "dbo.customers");
        assert_eq!(e.from_cols, vec!["customer_id", "cust_no"]);
        assert_eq!(e.to_cols, vec!["id", "serial"]);
        assert_eq!(e.delete_action, "CASCADE");
        assert_eq!(e.update_action, "SET NULL");
        // Same constraint name in a different schema = distinct edge.
        let other = out
            .iter()
            .find(|e| e.name == "FK_invoices_customers")
            .expect("invoices edge");
        assert_eq!(other.id, "sales.FK_invoices_customers");
        assert_eq!(other.from, "sales.invoices");
        assert_eq!(other.delete_action, ""); // NO_ACTION -> empty (omit clause)
        assert!(group_diagram_edges(&[]).is_empty());
    }

    // -- browse id conventions ------------------------------------------------

    /// Serializes the live tests against each other: both connect to the same
    /// Express instance over named pipes, and concurrent connects have hit
    /// "All pipe instances are busy" (os error 231). Cross-runtime safe —
    /// `tokio::sync::Mutex` is not bound to a single runtime.
    fn live_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    /// M6: the diagram graph matches the catalog exactly — every edge
    /// resolves to two cards, the edge count equals `sys.foreign_keys`
    /// (acceptance criterion), and PK columns carry `is_pk` (m6-er-diagrams.md).
    /// Same env gating as the other live tests.
    #[tokio::test]
    async fn live_diagram_graph_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        let graph = session.diagram_graph(&db).await.expect("diagram graph");
        assert!(!graph.tables.is_empty(), "no tables in '{db}'");
        // Ids are schema-qualified and unique.
        let mut ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for t in &graph.tables {
            assert!(ids.insert(t.id.as_str()), "duplicate table id {}", t.id);
        }
        // Every edge resolves to two cards in the graph.
        for edge in &graph.edges {
            assert!(
                graph.tables.iter().any(|t| t.id == edge.from),
                "edge '{}' from '{}' missing",
                edge.name,
                edge.from
            );
            assert!(
                graph.tables.iter().any(|t| t.id == edge.to),
                "edge '{}' to '{}' missing",
                edge.name,
                edge.to
            );
        }
        // Edge count matches the catalog exactly (same filter shape as
        // diagram_fks_sql: both endpoints non-shipped user tables).
        let count_sql = format!(
            "{} SELECT COUNT(DISTINCT ps.name + '|' + fk.name) \
             FROM sys.foreign_keys fk \
             JOIN sys.objects po ON po.object_id = fk.parent_object_id \
             JOIN sys.schemas ps ON ps.schema_id = po.schema_id \
             JOIN sys.objects rt ON rt.object_id = fk.referenced_object_id \
             WHERE po.is_ms_shipped = 0 AND rt.is_ms_shipped = 0",
            use_target(&db)
        );
        let mut expected: Option<i64> = None;
        for set in session
            .query(&QueryRequest::sql(count_sql))
            .await
            .expect("count query")
        {
            for row in set.rows {
                expected = row.first().and_then(|v| v.as_i64());
            }
        }
        assert_eq!(
            graph.edges.len() as i64,
            expected.unwrap_or(-1),
            "edge count vs sys.foreign_keys for '{db}'"
        );
        // Every table with a primary key stamps is_pk on its key columns.
        assert!(
            graph.tables.iter().any(|t| t.columns.iter().any(|c| c.is_pk)),
            "no PK flags stamped in '{db}'"
        );
    }

    /// R2.2: the connect-time spid is the key `sys.dm_exec_query_profiles`
    /// uses — polling the DMV from a SECOND session while a heavy query runs
    /// on the first (the exact `live_stats` pattern: the busy session cannot
    /// poll itself) observes live in-flight operator rows with growing
    /// counts. Same env gating as the other live tests.
    #[tokio::test]
    async fn live_profiles_mid_run_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let editor = std::sync::Arc::new(MssqlDriver.connect(&cfg).await.expect("editor connect"));
        let poller = MssqlDriver.connect(&cfg).await.expect("poller connect");
        let spid = editor.server_spid().expect("spid captured at connect");
        assert!(spid > 0, "spid must be positive");

        // Heavy recursive-join CTE — long enough to poll mid-run (the probe
        // measured ~20 s at x < 30000; 15000 keeps it to a few seconds and
        // still yields many 250 ms polls).
        let heavy = {
            let e = editor.clone();
            tokio::spawn(async move {
                e.query(&QueryRequest::sql(
                    "WITH n AS (SELECT 1 AS x UNION ALL SELECT x + 1 FROM n WHERE x < 15000) \
                     SELECT COUNT(*) AS c FROM n a JOIN n b ON a.x < b.x \
                     OPTION (MAXRECURSION 32767)",
                ))
                .await
            })
        };

        // Poll from the second session at the frontend's live cadence until
        // rows appear or the run finishes (bounded: 80 x 250 ms = 20 s).
        let mut saw_rows = false;
        let mut best_count = 0u64;
        for _ in 0..80 {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
            let sets = poller
                .query(&QueryRequest::sql(crate::live::profiles_sql(spid)))
                .await
                .expect("profiles poll");
            let stats = crate::live::parse_profiles(&sets).expect("parse profiles");
            if !stats.is_empty() {
                saw_rows = true;
                for s in &stats {
                    best_count = best_count.max(s.row_count);
                }
            }
            if heavy.is_finished() {
                break;
            }
        }
        heavy.await.expect("heavy task").expect("heavy query");

        assert!(saw_rows, "no dm_exec_query_profiles rows observed mid-run");
        assert!(best_count > 0, "observed row counts stayed at zero");
    }

    /// F1: the sp_executesql path reports DML Done counts; SELECTs report 0
    /// (their rows are counted separately) and `SET NOCOUNT ON` stays silent.
    /// Same env gating as the other live tests.
    #[tokio::test]
    async fn live_rows_affected_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        // Unique scratch table (no '#': the counted path is the one under
        // test, and temp tables would route to the count-blind simple path).
        let table = format!("navicator_f1_{}", uuid::Uuid::new_v4().as_simple());
        let q = |sql: String| QueryRequest::sql(format!("{} {}", use_target(&db), sql));

        // Setup: create + insert 3 rows.
        let (sets, n) = session
            .query_with_rows_affected(&q(format!(
                "CREATE TABLE [{table}] (id INT NOT NULL, v INT NOT NULL); \
                 INSERT INTO [{table}] (id, v) VALUES (1, 10), (2, 20), (3, 30);"
            )))
            .await
            .expect("create+insert");
        assert_eq!(n, 3, "3 inserted rows must be counted");
        assert!(sets.is_empty(), "DDL+DML produce no result sets");

        // UPDATE 2 rows.
        let (_, n) = session
            .query_with_rows_affected(&q(format!("UPDATE [{table}] SET v = v + 1 WHERE id <= 2;")))
            .await
            .expect("update");
        assert_eq!(n, 2, "2 updated rows must be counted");

        // DELETE 1 row.
        let (_, n) = session
            .query_with_rows_affected(&q(format!("DELETE FROM [{table}] WHERE id = 3;")))
            .await
            .expect("delete");
        assert_eq!(n, 1, "1 deleted row must be counted");

        // SELECT: rows come back as a set; the Done count is the SELECT's own
        // row count and must NOT be double-reported.
        let (sets, n) = session
            .query_with_rows_affected(&q(format!("SELECT id FROM [{table}] ORDER BY id;")))
            .await
            .expect("select");
        assert_eq!(n, 0, "SELECTs report no DML count");
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].rows.len(), 2, "2 surviving rows");

        // Mixed batch: DML count reported, SELECT rows still returned.
        let (sets, n) = session
            .query_with_rows_affected(&q(format!(
                "INSERT INTO [{table}] (id, v) VALUES (9, 90); SELECT id FROM [{table}] ORDER BY id;"
            )))
            .await
            .expect("mixed batch");
        assert_eq!(n, 1, "only the INSERT's count is reported");
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].rows.len(), 3, "3 rows after the insert");

        // SET NOCOUNT ON: the user asked for silence — count stays 0.
        let (_, n) = session
            .query_with_rows_affected(&q(format!(
                "SET NOCOUNT ON; INSERT INTO [{table}] (id, v) VALUES (10, 100);"
            )))
            .await
            .expect("nocount insert");
        assert_eq!(n, 0, "NOCOUNT ON must suppress the count");

        // Batch-head DDL regression (probe 9): binding an empty `@params`
        // put sp_executesql in prepare mode, where CREATE PROC/VIEW fails
        // with 156. The stmt-only path must accept it. No USE prefix — the
        // editor never adds one, and `USE [db]; CREATE PROC` in a single
        // batch is error 111 in SSMS too (probe 9m).
        let proc = format!("navicator_f1_proc_{}", uuid::Uuid::new_v4().as_simple());
        let (_, n) = session
            .query_with_rows_affected(&QueryRequest::sql(format!(
                "CREATE PROC [{proc}] AS SELECT 7 AS seven;"
            )))
            .await
            .expect("create proc via counted path");
        assert_eq!(n, 0, "DDL reports no DML count");
        let (sets, _) = session
            .query_with_rows_affected(&QueryRequest::sql(format!("EXEC [{proc}];")))
            .await
            .expect("exec proc");
        assert_eq!(sets.len(), 1, "EXEC returns one result set");
        assert_eq!(sets[0].rows.len(), 1, "the proc returns one row");

        // Teardown (best effort — the names are unique either way).
        let _ = session
            .query_with_rows_affected(&q(format!("DROP TABLE [{table}];")))
            .await;
        let _ = session
            .query_with_rows_affected(&QueryRequest::sql(format!("DROP PROC [{proc}];")))
            .await;
    }

    // -- adversarial: closed / never-opened sessions ------------------------

    /// End-to-end browse/DDL over a real server. Set `NAVIGATOR_LIVE_HOST`
    /// (optionally `NAVIGATOR_LIVE_INSTANCE`, `NAVIGATOR_LIVE_DB`) to run;
    /// otherwise the test returns immediately so the suite stays green on
    /// machines without SQL Server. Pins the whole catalog path against a
    /// real engine — the `USE`-prefix regression above was invisible offline.
    #[tokio::test]
    async fn live_browse_and_ddl_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        let roots = session
            .browse(NodeId::root(), &BrowseOptions::default())
            .await
            .expect("root browse");
        assert!(
            roots.iter().any(|n| n.kind == "database"),
            "roots: {roots:?}"
        );

        let schemas = session
            .browse(NodeId::new(format!("db:{db}")), &BrowseOptions::default())
            .await
            .expect("schema browse");
        assert!(!schemas.is_empty(), "no schemas listed for '{db}'");

        let objs = session
            .browse(
                NodeId::new(format!("schema:{db}:dbo")),
                &BrowseOptions {
                    include_system: true,
                },
            )
            .await
            .expect("object browse");
        if let Some(table) = objs.iter().find(|n| n.kind == "table") {
            let kids = session
                .browse(NodeId::new(table.id.as_str()), &BrowseOptions::default())
                .await
                .expect("children browse");
            assert!(
                kids.iter().any(|n| n.kind == "column"),
                "children of '{}': {kids:?}",
                table.label
            );
            let ddl = session
                .ddl(NodeId::new(table.id.as_str()))
                .await
                .expect("table ddl");
            assert!(ddl.contains("CREATE TABLE"), "{ddl}");
        }

        session.close().await.expect("close");
    }

    /// M3 Stage B live check: completion metadata against a real server.
    /// Gated like [`live_browse_and_ddl_round_trip`].
    #[tokio::test]
    async fn live_completion_context() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        // Database scope: online databases only, every item kind "database".
        let dbs = session
            .completion_context(None)
            .await
            .expect("db completions");
        assert!(
            dbs.iter()
                .all(|i| i.kind == "database" && i.owner.is_none()),
            "{dbs:?}"
        );
        assert!(
            dbs.iter().any(|i| i.label == db),
            "'{db}' missing from {dbs:?}"
        );

        // Database-scoped: schemas + objects (+ columns where the db has any).
        let items = session
            .completion_context(Some(&db))
            .await
            .expect("scoped completions");
        assert!(
            items.iter().any(|i| i.kind == "schema" && i.label == "dbo"),
            "{items:?}"
        );
        for i in &items {
            assert!(
                matches!(
                    i.kind.as_str(),
                    "database" | "schema" | "table" | "view" | "procedure" | "function" | "column"
                ),
                "unexpected kind '{}': {i:?}",
                i.kind
            );
            match i.kind.as_str() {
                "column" => {
                    // Columns carry owner + type detail; nothing else does.
                    assert!(i.owner.is_some(), "column without owner: {i:?}");
                    assert!(i.detail.is_some(), "column without type detail: {i:?}");
                }
                // R1.1: schemas carry their database as owner; objects carry
                // "schema.name". Detail stays column-only.
                "schema" | "table" | "view" | "procedure" | "function" => {
                    assert!(i.owner.is_some(), "{} without owner: {i:?}", i.kind);
                    assert!(i.detail.is_none(), "{i:?}");
                }
                _ => assert!(i.owner.is_none() && i.detail.is_none(), "{i:?}"),
            }
        }

        session.close().await.expect("close");
    }

    /// M4 Stage A live check: `grid_open` against a real server. Pins the
    /// catalog/count/row queries through tiberius parameter binding (the
    /// sqlcmd probes validated SQL text, not this path), the ORDER BY
    /// denylist (a `text` column must stay out of it or Msg 306 fires),
    /// heap counting, view NULL counts, and the negative offset/limit clamp.
    /// Gated like [`live_browse_and_ddl_round_trip`]. Fixtures are cleaned up
    /// at the end; the setup re-cleans first so a failed run stays idempotent.
    #[tokio::test]
    async fn live_grid_open_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        // -- fixtures ---------------------------------------------------------
        // Establish the database context once, exactly like the editor runner's
        // USE preamble: it persists on the connection, so every later call runs
        // against `db` — and CREATE VIEW stays the first statement of its own
        // batch (an inline `USE` prefix would trip Msg 111).
        session
            .query(&QueryRequest::sql(format!("USE {};", quote_ident(&db))))
            .await
            .expect("select fixture database");
        for sql in [
            "IF OBJECT_ID('dbo.vGLive') IS NOT NULL DROP VIEW dbo.vGLive;",
            "IF OBJECT_ID('dbo.GLivePk') IS NOT NULL DROP TABLE dbo.GLivePk;",
            "IF OBJECT_ID('dbo.GLiveHeap') IS NOT NULL DROP TABLE dbo.GLiveHeap;",
            "IF OBJECT_ID('dbo.GLiveEmpty') IS NOT NULL DROP TABLE dbo.GLiveEmpty;",
            "IF OBJECT_ID('dbo.GLiveLob') IS NOT NULL DROP TABLE dbo.GLiveLob;",
            // PK + identity + column default + computed: pins the metadata flags.
            "CREATE TABLE dbo.GLivePk (id int NOT NULL IDENTITY CONSTRAINT PK_GLivePk PRIMARY KEY, v nvarchar(50) NOT NULL CONSTRAINT DF_GLiveV DEFAULT (N'x'), w AS (id * 2));",
            "INSERT INTO dbo.GLivePk (v) VALUES (N'a'), (N'b'), (N'c');",
            // Heap with a `text` column: unsortable, must be filtered out of
            // the ORDER BY fallback (else Msg 306 aborts the row query).
            "CREATE TABLE dbo.GLiveHeap (a int NOT NULL, b nvarchar(50) NULL, t text NULL);",
            "INSERT INTO dbo.GLiveHeap (a, b, t) VALUES (10, N'x', N't1'), (20, NULL, NULL);",
            "CREATE VIEW dbo.vGLive AS SELECT a, b FROM dbo.GLiveHeap;",
            // Empty heap: the count is Some(0), not None, and paging past the
            // end is an empty page — never an error.
            "CREATE TABLE dbo.GLiveEmpty (id int NOT NULL CONSTRAINT PK_GLiveEmpty PRIMARY KEY);",
            // No PK and nothing sortable: the row query must fall back to
            // ORDER BY (SELECT NULL) and still page without error.
            "CREATE TABLE dbo.GLiveLob (t text NULL, x image NULL);",
        ] {
            session
                .query(&QueryRequest::sql(sql))
                .await
                .expect("fixture setup");
        }

        // -- PK table: metadata alignment, key indices, types, defaults -------
        let pk = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLivePk")), 0, 2, None)
            .await
            .expect("grid open pk");
        assert_eq!(pk.meta.columns.len(), pk.page.columns.len());
        assert_eq!(pk.meta.key_columns, vec![0]);
        assert!(pk.meta.read_only_reason.is_none());
        assert!(pk.page.warning.is_none());
        assert_eq!(pk.page.total_rows, Some(3));
        assert_eq!(pk.page.rows.len(), 2);
        // ORDER BY the PK: deterministic first page.
        assert_eq!(pk.page.rows[0][0].as_i64(), Some(1));
        assert_eq!(pk.page.rows[0][1].as_str(), Some("a"));
        let id_col = pk
            .meta
            .columns
            .iter()
            .find(|c| c.name == "id")
            .expect("id column");
        assert_eq!(id_col.type_tag, "int");
        assert!(id_col.identity);
        assert!(!id_col.nullable);
        let v_col = pk
            .meta
            .columns
            .iter()
            .find(|c| c.name == "v")
            .expect("v column");
        assert_eq!(v_col.type_tag, "nvarchar(50)");
        assert!(!v_col.nullable);
        assert!(
            v_col.default.as_deref().is_some_and(|d| d.contains("N'x'")),
            "default missing: {v_col:?}"
        );
        let w_col = pk
            .meta
            .columns
            .iter()
            .find(|c| c.name == "w")
            .expect("w column");
        assert!(w_col.computed);
        assert_eq!(w_col.type_tag, "int");

        // -- pagination past the first page ------------------------------------
        let page2 = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLivePk")), 2, 5, None)
            .await
            .expect("grid open pk page 2");
        assert_eq!(page2.page.rows.len(), 1);
        assert_eq!(page2.page.rows[0][0].as_i64(), Some(3));

        // -- M4 Stage F: server-side sort override -----------------------------
        // Case-insensitive column match, DESC order: "c" sorts first.
        let sorted = session
            .grid_open(
                NodeId::new(format!("table:{db}:dbo:GLivePk")),
                0,
                10,
                Some(GridSort {
                    column: "V".to_owned(),
                    direction: SortDirection::Desc,
                }),
            )
            .await
            .expect("grid open sorted");
        assert_eq!(sorted.page.rows[0][1].as_str(), Some("c"));
        // Unsortable type (the heap's `text` column): Config error.
        let bad = session
            .grid_open(
                NodeId::new(format!("table:{db}:dbo:GLiveHeap")),
                0,
                10,
                Some(GridSort {
                    column: "t".to_owned(),
                    direction: SortDirection::Asc,
                }),
            )
            .await
            .expect_err("text column unsortable");
        assert!(bad.to_string().contains("cannot sort"), "{bad}");
        // Unknown column: Config error naming it.
        let bad2 = session
            .grid_open(
                NodeId::new(format!("table:{db}:dbo:GLivePk")),
                0,
                10,
                Some(GridSort {
                    column: "zz".to_owned(),
                    direction: SortDirection::Asc,
                }),
            )
            .await
            .expect_err("unknown sort column");
        assert!(bad2.to_string().contains("zz"), "{bad2}");

        // -- negative offset/limit clamp to 0, never an error ------------------
        let clamped = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLivePk")), -5, -5, None)
            .await
            .expect("negative offset/limit");
        assert!(clamped.page.rows.is_empty());
        assert_eq!(clamped.page.total_rows, Some(3));

        // -- empty table: Some(0) count; past-the-end is an empty page --------
        let empty = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLiveEmpty")), 0, 10, None)
            .await
            .expect("grid open empty");
        assert_eq!(empty.page.total_rows, Some(0));
        assert!(empty.page.rows.is_empty());
        let past_end = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLiveEmpty")), 50, 10, None)
            .await
            .expect("grid open past end");
        assert!(past_end.page.rows.is_empty());

        // -- all-unsortable table: ORDER BY (SELECT NULL) fallback pages ------
        let lob = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLiveLob")), 0, 10, None)
            .await
            .expect("grid open lob-only");
        assert!(lob.meta.key_columns.is_empty());
        assert!(lob.page.warning.is_some());
        assert!(lob.page.rows.is_empty());

        // -- heap: no PK -> warning; text column stays out of ORDER BY ---------
        let heap = session
            .grid_open(NodeId::new(format!("table:{db}:dbo:GLiveHeap")), 0, 10, None)
            .await
            .expect("grid open heap");
        assert!(heap.meta.key_columns.is_empty());
        assert!(
            heap.page
                .warning
                .as_deref()
                .is_some_and(|w| w.contains("no primary key")),
            "{:?}",
            heap.page.warning
        );
        assert!(heap.meta.read_only_reason.is_none());
        assert_eq!(heap.page.total_rows, Some(2));
        assert_eq!(heap.page.rows.len(), 2);
        assert!(
            heap.meta
                .columns
                .iter()
                .any(|c| c.name == "t" && c.type_tag == "text"),
            "{:?}",
            heap.meta.columns
        );

        // -- view: read-only, NULL count ---------------------------------------
        let view = session
            .grid_open(NodeId::new(format!("view:{db}:dbo:vGLive")), 0, 10, None)
            .await
            .expect("grid open view");
        assert!(view.meta.read_only_reason.is_some());
        assert!(view.page.warning.is_some());
        assert!(view.page.total_rows.is_none());
        assert_eq!(view.page.rows.len(), 2);

        // -- cleanup (view first: it depends on the heap) ----------------------
        for sql in [
            "DROP VIEW dbo.vGLive;",
            "DROP TABLE dbo.GLiveHeap;",
            "DROP TABLE dbo.GLivePk;",
            "DROP TABLE dbo.GLiveEmpty;",
            "DROP TABLE dbo.GLiveLob;",
        ] {
            session
                .query(&QueryRequest::sql(sql))
                .await
                .expect("cleanup");
        }

        session.close().await.expect("close");
    }

    /// M4 Stage B live check: `grid_save` against a real server. Pins the
    /// whole mega-batch path through tiberius RPC binding — probes validated
    /// the SQL text, not this path. Covers: happy-path update + insert +
    /// delete in one transaction (SCOPE_IDENTITY capture), explicit-identity
    /// insert through the IDENTITY_INSERT window, all-or-nothing rollback on
    /// conflict, force retry with key-only WHERE, the heap NULL-safe WHERE
    /// (the Msg 8114 regression scenario: inline untyped NULL against an
    /// nvarchar column whose sibling row holds non-convertible text), and the
    /// negative paths — view read-only, schema drift, identity-cell update
    /// surfacing server Msg 8102 verbatim. Gated like
    /// [`live_grid_open_round_trip`]; fixtures are cleaned up at the end and
    /// re-cleaned first so a failed run stays idempotent.
    #[tokio::test]
    async fn live_grid_save_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        // -- fixtures ---------------------------------------------------------
        // Same USE preamble as the other live tests. The save mega-batches
        // carry their own USE prefix internally, so nothing below depends on
        // what context state they leave behind.
        session
            .query(&QueryRequest::sql(format!("USE {};", quote_ident(&db))))
            .await
            .expect("select fixture database");
        for sql in [
            "IF OBJECT_ID('dbo.vGLiveSave') IS NOT NULL DROP VIEW dbo.vGLiveSave;",
            "IF OBJECT_ID('dbo.GLiveSavePk') IS NOT NULL DROP TABLE dbo.GLiveSavePk;",
            "IF OBJECT_ID('dbo.GLiveSaveHeap') IS NOT NULL DROP TABLE dbo.GLiveSaveHeap;",
            // PK + identity: drop/recreate makes ids 1-3 deterministic.
            "CREATE TABLE dbo.GLiveSavePk (id int NOT NULL IDENTITY CONSTRAINT PK_GLiveSave PRIMARY KEY, v nvarchar(50) NOT NULL);",
            "INSERT INTO dbo.GLiveSavePk (v) VALUES (N'a'), (N'b'), (N'c');",
            // Heap: no key -> full-column WHERE safety. The nvarchar column
            // holding N'x' in one row is what a typed NULL param would trip
            // (Msg 8114); the save path emits an inline untyped NULL instead.
            "CREATE TABLE dbo.GLiveSaveHeap (a int NOT NULL, b nvarchar(50) NULL);",
            "INSERT INTO dbo.GLiveSaveHeap (a, b) VALUES (10, N'x'), (20, NULL);",
            // View over the heap: read-only target for the negative path.
            "CREATE VIEW dbo.vGLiveSave AS SELECT a, b FROM dbo.GLiveSaveHeap;",
        ] {
            session
                .query(&QueryRequest::sql(sql))
                .await
                .expect("fixture setup");
        }

        let pk_node = || NodeId::new(format!("table:{db}:dbo:GLiveSavePk"));
        let heap_node = || NodeId::new(format!("table:{db}:dbo:GLiveSaveHeap"));

        // Readbacks go through the real UI path (grid_open) so save and read
        // are pinned together. The PK table orders by its key; the heap falls
        // back to catalog-column order — both deterministic.
        async fn pk_rows(session: &dyn Session, node: NodeId) -> Vec<(i64, String)> {
            let open = session.grid_open(node, 0, 100, None).await.expect("pk readback");
            open.page
                .rows
                .iter()
                .map(|r| {
                    (
                        r[0].as_i64().expect("id"),
                        r[1].as_str().expect("v").to_owned(),
                    )
                })
                .collect()
        }
        async fn heap_rows(session: &dyn Session, node: NodeId) -> Vec<(i64, Option<String>)> {
            let open = session
                .grid_open(node, 0, 100, None)
                .await
                .expect("heap readback");
            open.page
                .rows
                .iter()
                .map(|r| (r[0].as_i64().expect("a"), r[1].as_str().map(str::to_owned)))
                .collect()
        }

        // SCOPE_IDENTITY() arrives as numeric(38,0): tiberius' Numeric Display
        // always carries a decimal point ("4.0"), so parse the integer part
        // leniently instead of pinning exact formatting.
        fn generated_id(v: &serde_json::Value) -> i64 {
            match v {
                serde_json::Value::String(s) => s
                    .split('.')
                    .next()
                    .and_then(|p| p.parse::<i64>().ok())
                    .expect("integer id string"),
                other => other.as_i64().expect("numeric id"),
            }
        }

        // -- S1: happy path — update + insert + delete in ONE transaction ----
        let s1 = session
            .grid_save(
                pk_node(),
                vec![
                    GridChange::Update {
                        original: vec![("id".into(), json!(1)), ("v".into(), json!("a"))],
                        changed: vec![("v".into(), json!("A-updated"))],
                    },
                    GridChange::Insert {
                        cells: vec![("v".into(), json!("d-new"))],
                    },
                    GridChange::Delete {
                        original: vec![("id".into(), json!(3)), ("v".into(), json!("c"))],
                    },
                ],
                false,
            )
            .await
            .expect("happy-path save");
        assert!(s1.committed, "{s1:?}");
        assert!(s1.conflict_indices.is_empty(), "{s1:?}");
        // Generated identity captured via SCOPE_IDENTITY(): drop/recreate made
        // ids 1-3, so the insert lands on id 4. The value arrives as a
        // numeric(38,0) string — parsed leniently by `generated_id`.
        assert_eq!(s1.inserted_ids.len(), 1, "{s1:?}");
        assert_eq!(s1.inserted_ids[0].0, 1, "insert was change #1: {s1:?}");
        assert_eq!(generated_id(&s1.inserted_ids[0].1), 4);
        assert_eq!(
            pk_rows(&*session, pk_node()).await,
            vec![
                (1, "A-updated".to_string()),
                (2, "b".to_string()),
                (4, "d-new".to_string())
            ]
        );

        // -- S2: explicit identity through the IDENTITY_INSERT window --------
        let s2 = session
            .grid_save(
                pk_node(),
                vec![GridChange::Insert {
                    cells: vec![("id".into(), json!(99)), ("v".into(), json!("explicit"))],
                }],
                false,
            )
            .await
            .expect("identity-insert save");
        assert!(s2.committed, "{s2:?}");
        // Under IDENTITY_INSERT ON, SCOPE_IDENTITY() reports the explicit
        // value verbatim — the whole capture path pinned end-to-end.
        assert_eq!(s2.inserted_ids.len(), 1, "{s2:?}");
        assert_eq!(generated_id(&s2.inserted_ids[0].1), 99);
        assert_eq!(
            pk_rows(&*session, pk_node()).await,
            vec![
                (1, "A-updated".to_string()),
                (2, "b".to_string()),
                (4, "d-new".to_string()),
                (99, "explicit".to_string())
            ]
        );

        // -- S3: stale original -> conflict; EVERYTHING rolls back -----------
        let s3 = session
            .grid_save(
                pk_node(),
                vec![
                    // #0 valid delete — must roll back with the rest.
                    GridChange::Delete {
                        original: vec![("id".into(), json!(4)), ("v".into(), json!("d-new"))],
                    },
                    // #1 stale original (row 2 still holds N'b') -> conflict.
                    GridChange::Update {
                        original: vec![("id".into(), json!(2)), ("v".into(), json!("WRONG"))],
                        changed: vec![("v".into(), json!("B-updated"))],
                    },
                    // #2 valid insert — rolled back too.
                    GridChange::Insert {
                        cells: vec![("v".into(), json!("rolled-back"))],
                    },
                ],
                false,
            )
            .await
            .expect("conflict save");
        assert!(!s3.committed, "{s3:?}");
        // Bare indices into the REQUEST array — #1 is the stale change.
        assert_eq!(s3.conflict_indices, vec![1i64], "{s3:?}");
        // Probe 8 quirk: table variables are minimally logged and do NOT roll
        // back, so #2's captured id survives even though its row was rolled
        // back. The UI ignores this on conflict (it reloads from the server);
        // the wire shape stays honest about it instead of hiding the quirk.
        assert_eq!(s3.inserted_ids.len(), 1, "{s3:?}");
        assert_eq!(s3.inserted_ids[0].0, 2, "{s3:?}");
        // Full-rollback proof: none of #0/#1/#2 landed on the table.
        assert_eq!(
            pk_rows(&*session, pk_node()).await,
            vec![
                (1, "A-updated".to_string()),
                (2, "b".to_string()),
                (4, "d-new".to_string()),
                (99, "explicit".to_string())
            ]
        );

        // -- S4: force retry on the same stale change -> key-only WHERE ------
        // Same stale original as S3 #1; `force` drops the non-key conditions,
        // so WHERE keeps only id = 2 and the update lands.
        let s4 = session
            .grid_save(
                pk_node(),
                vec![GridChange::Update {
                    original: vec![("id".into(), json!(2)), ("v".into(), json!("WRONG"))],
                    changed: vec![("v".into(), json!("B-updated"))],
                }],
                true,
            )
            .await
            .expect("force save");
        assert!(s4.committed, "{s4:?}");
        assert!(s4.conflict_indices.is_empty(), "{s4:?}");
        assert_eq!(
            pk_rows(&*session, pk_node()).await,
            vec![
                (1, "A-updated".to_string()),
                (2, "B-updated".to_string()),
                (4, "d-new".to_string()),
                (99, "explicit".to_string())
            ]
        );

        // -- S5: heap NULL-safe WHERE — the Msg 8114 regression scenario -----
        // Row (20, NULL): the original carries a NULL on an nvarchar column
        // whose sibling row holds N'x'. A typed NULL param would raise
        // Msg 8114 converting nvarchar -> bigint during the comparison; the
        // save path emits an inline untyped NULL instead (probes N1/N2).
        let s5 = session
            .grid_save(
                heap_node(),
                vec![GridChange::Update {
                    original: vec![("a".into(), json!(20)), ("b".into(), json!(null))],
                    changed: vec![("b".into(), json!("now-set"))],
                }],
                false,
            )
            .await
            .expect("heap null-safe save");
        assert!(s5.committed, "{s5:?}");
        assert_eq!(
            heap_rows(&*session, heap_node()).await,
            vec![
                (10, Some("x".to_string())),
                (20, Some("now-set".to_string()))
            ]
        );

        // -- S6: empty changes -> success no-op, nothing dispatched ----------
        let s6 = session
            .grid_save(pk_node(), vec![], false)
            .await
            .expect("empty save");
        assert!(s6.committed);
        assert!(s6.conflict_indices.is_empty());
        assert!(s6.inserted_ids.is_empty());

        // -- S7: view node -> Config "views are read-only" -------------------
        let view_err = session
            .grid_save(
                NodeId::new(format!("view:{db}:dbo:vGLiveSave")),
                vec![GridChange::Delete {
                    original: vec![("a".into(), json!(10))],
                }],
                false,
            )
            .await
            .expect_err("views are read-only");
        assert!(
            view_err.to_string().contains("views are read-only"),
            "{view_err}"
        );

        // -- S8: unknown column -> schema-drift Config error -----------------
        let drift_err = session
            .grid_save(
                pk_node(),
                vec![GridChange::Update {
                    original: vec![("id".into(), json!(1)), ("v".into(), json!("A-updated"))],
                    changed: vec![("no_such_col".into(), json!(1))],
                }],
                false,
            )
            .await
            .expect_err("schema drift");
        let msg = drift_err.to_string();
        assert!(msg.contains("schema drift"), "{msg}");
        assert!(msg.contains("'no_such_col'"), "{msg}");

        // -- S9: identity cell in SET -> server Msg 8102 surfaces verbatim ---
        // The backend never special-cases identity on UPDATE: the value goes
        // into SET verbatim and the server rejects it (Msg 8102 regardless of
        // WHERE or IDENTITY_INSERT state — probed live).
        let id_err = session
            .grid_save(
                pk_node(),
                vec![GridChange::Update {
                    original: vec![("id".into(), json!(1)), ("v".into(), json!("A-updated"))],
                    changed: vec![("id".into(), json!(42))],
                }],
                false,
            )
            .await
            .expect_err("identity update rejected");
        assert!(id_err.to_string().contains("8102"), "{id_err}");

        // -- cleanup ----------------------------------------------------------
        for sql in [
            "IF OBJECT_ID('dbo.vGLiveSave') IS NOT NULL DROP VIEW dbo.vGLiveSave;",
            "IF OBJECT_ID('dbo.GLiveSavePk') IS NOT NULL DROP TABLE dbo.GLiveSavePk;",
            "IF OBJECT_ID('dbo.GLiveSaveHeap') IS NOT NULL DROP TABLE dbo.GLiveSaveHeap;",
        ] {
            session
                .query(&QueryRequest::sql(sql))
                .await
                .expect("fixture cleanup");
        }
        session.close().await.expect("close");
    }

    /// M7 live check: the CSV export -> import round trip against a real
    /// server. Exports a real table's rows through the same [`write_csv`] the
    /// export dialog uses, then re-imports through the import engine's real
    /// pipeline (decode -> sniff -> records_iter -> field_to_value ->
    /// grid_save inserts). Cell-level equality, with the one documented
    /// collapse: an exported empty string round trips as NULL (unquoted empty
    /// field = NULL; quoted "" is the only way to carry an empty string).
    /// Pins delimiter sniffing and the implicit-conversion insert path
    /// (m7-import-export.md acceptance). Gated on `NAVIGATOR_LIVE_HOST`
    /// like the other live tests; `NAVIGATOR_LIVE_DB` selects the database.
    #[tokio::test]
    async fn live_csv_export_import_round_trip() {
        let Ok(host) = std::env::var("NAVIGATOR_LIVE_HOST") else {
            return;
        };
        let _live = live_lock().lock().await;
        let instance = std::env::var("NAVIGATOR_LIVE_INSTANCE").ok();
        let db = std::env::var("NAVIGATOR_LIVE_DB").unwrap_or_else(|_| "master".to_string());
        let cfg = mssql(
            &host,
            None,
            instance.as_deref(),
            None,
            MssqlAuth::Windows,
            crate::driver::types::MssqlTls::default(),
            Transport::NamedPipe,
            None,
        );
        let session = MssqlDriver.connect(&cfg).await.expect("live connect");

        // Pick a real source table (prefer the known big table for realistic
        // values), and cap the export so the test stays quick.
        let src: String = {
            let sets = session
                .query(&QueryRequest::sql(format!(
                    "{} SELECT name FROM sys.objects WHERE type = 'U' AND is_ms_shipped = 0 \
                     ORDER BY CASE WHEN name = 'FeeInvoice' THEN 0 ELSE 1 END, name",
                    use_target(&db)
                )))
                .await
                .expect("source table list");
            let names: Vec<String> = sets
                .first()
                .map(|s| {
                    s.rows
                        .iter()
                        .filter_map(|r| r.first().and_then(|v| v.as_str().map(str::to_owned)))
                        .collect()
                })
                .unwrap_or_default();
            names.first().expect("no user tables in '{db}'").clone()
        };
        let quoted_src = format!("[{db}].[dbo].[{src}]");

        // Export: the exact writer the results grid uses, RFC-4180 defaults.
        let export = session
            .query(&QueryRequest::sql(format!(
                "{} SELECT TOP 500 * FROM {quoted_src}",
                use_target(&db)
            )))
            .await
            .expect("source export");
        let export = export.first().expect("no result set");
        assert!(!export.rows.is_empty(), "'{src}' exported zero rows");
        let path = std::env::temp_dir().join("navicator-live-csv-roundtrip.csv");
        {
            let file = std::fs::File::create(&path).expect("create csv");
            let mut w = std::io::BufWriter::new(file);
            crate::editor::write_csv(&mut w, &export.columns, &export.rows, &Default::default())
                .expect("write csv");
            w.flush().expect("flush csv");
        }

        // Scratch table: same schema via SELECT INTO, minus computed columns
        // (SELECT INTO copies them; they take no insert values).
        let scratch = format!("[{db}].[dbo].[GLiveCsvRoundTrip]");
        for sql in [
            format!("IF OBJECT_ID('{db}.dbo.GLiveCsvRoundTrip') IS NOT NULL DROP TABLE dbo.GLiveCsvRoundTrip;"),
            format!("SELECT TOP 0 * INTO dbo.GLiveCsvRoundTrip FROM {quoted_src};"),
        ] {
            session
                .query(&QueryRequest::sql(sql))
                .await
                .expect("scratch setup");
        }
        // Which columns are computed? (catalog metadata, not the row values.)
        let computed: Vec<String> = session
            .browse(
                NodeId::new(format!("table:{db}:dbo:GLiveCsvRoundTrip")),
                &BrowseOptions::default(),
            )
            .await
            .expect("scratch columns")
            .iter()
            .filter(|n| n.meta.get("computed").and_then(|v| v.as_bool()) == Some(true))
            .map(|n| n.label.clone())
            .collect();
        let insert_cols: Vec<String> = export
            .columns
            .iter()
            .map(|c| c.name.clone())
            .filter(|name| !computed.contains(name))
            .collect();
        // CSV column index -> table column, skipping computed columns (which
        // occupy CSV fields but take no insert values).
        let mapped: Vec<Option<String>> = export
            .columns
            .iter()
            .map(|c| {
                if computed.contains(&c.name) {
                    None
                } else {
                    Some(c.name.clone())
                }
            })
            .collect();

        // Import: the engine's real pipeline. All CSV columns map to the
        // identically-named table columns (the wizard's auto-map outcome).
        let opts = crate::editor::ImportOptions::default();
        let bytes = std::fs::read(&path).expect("read csv");
        let text = crate::editor::decode_input(&bytes, opts.encoding);
        let quote = opts.quote.chars().next().unwrap_or('"');
        let delim = match opts.delimiter.as_deref().and_then(|d| d.chars().next()) {
            Some(d) => d,
            None => crate::editor::importcsv::sniff_delimiter(&text, quote),
        };
        // Chunk exactly like the real executor: user batch size capped by the
        // TDS 2100-parameter limit (this test hit Msg 8003 with a naive
        // fixed batch — the engine's own chunk_rows is the proven answer).
        let mapped_cols = mapped.iter().filter(|c| c.is_some()).count();
        let batch_size = crate::editor::chunk_rows(opts.batch_size, mapped_cols);
        let mut inserted = 0usize;
        let mut chunk: Vec<GridChange> = Vec::new();
        // Identity present? (SELECT INTO copies it; only then does the
        // IDENTITY_INSERT window apply.)
        let has_identity = session
            .browse(
                NodeId::new(format!("table:{db}:dbo:GLiveCsvRoundTrip")),
                &BrowseOptions::default(),
            )
            .await
            .expect("scratch columns")
            .iter()
            .any(|n| n.meta.get("identity").and_then(|v| v.as_bool()) == Some(true));
        if has_identity {
            session
                .query(&QueryRequest::sql(
                    "SET IDENTITY_INSERT dbo.GLiveCsvRoundTrip ON;",
                ))
                .await
                .expect("identity insert on");
        }
        for record in crate::editor::importcsv::records_iter(&text, delim, quote).skip(1) {
            if record.iter().all(Option::is_none) {
                continue;
            }
            let cells: Vec<(String, serde_json::Value)> = record
                .iter()
                .enumerate()
                .filter_map(|(i, field)| {
                    mapped.get(i).and_then(|c| c.as_ref()).map(|column| {
                        (column.clone(), crate::editor::field_to_value(field, &opts.null_repr))
                    })
                })
                .collect();
            chunk.push(GridChange::Insert { cells });
            if chunk.len() >= batch_size {
                let res = session
                    .grid_save(
                        NodeId::new(format!("table:{db}:dbo:GLiveCsvRoundTrip")),
                        std::mem::take(&mut chunk),
                        false,
                    )
                    .await
                    .expect("import batch");
                assert!(res.committed, "{res:?}");
                inserted += batch_size;
            }
        }
        if !chunk.is_empty() {
            let n = chunk.len();
            let res = session
                .grid_save(
                    NodeId::new(format!("table:{db}:dbo:GLiveCsvRoundTrip")),
                    chunk,
                    false,
                )
                .await
                .expect("import tail batch");
            assert!(res.committed, "{res:?}");
            inserted += n;
        }
        if has_identity {
            session
                .query(&QueryRequest::sql(
                    "SET IDENTITY_INSERT dbo.GLiveCsvRoundTrip OFF;",
                ))
                .await
                .expect("identity insert off");
        }
        assert_eq!(inserted, export.rows.len(), "row count mismatch");

        // Readback through the same query path: every cell must match.
        let cols_sql = insert_cols
            .iter()
            .map(|c| format!("[{c}]"))
            .collect::<Vec<_>>()
            .join(", ");
        let back = session
            .query(&QueryRequest::sql(format!(
                "{} SELECT {cols_sql} FROM {scratch}",
                use_target(&db)
            )))
            .await
            .expect("readback");
        let back = back.first().expect("readback set");
        assert_eq!(back.rows.len(), export.rows.len(), "readback row count");
        // No ORDER BY guarantee (heap + TOP): sort both sides by their JSON
        // rendering before comparing — the set of rows must be identical.
        // Only the mapped (non-computed) CSV columns exist on both sides —
        // sort keys and comparisons use exactly those.
        let keep: Vec<usize> = export
            .columns
            .iter()
            .enumerate()
            .filter(|(_, c)| !computed.contains(&c.name))
            .map(|(i, _)| i)
            .collect();
        let mut src_rows: Vec<Vec<serde_json::Value>> = export.rows.clone();
        let mut back_rows: Vec<Vec<serde_json::Value>> = back.rows.clone();
        src_rows.sort_by_key(|r| format!("{:?}", keep.iter().map(|&i| &r[i]).collect::<Vec<_>>()));
        back_rows.sort_by_key(|r| format!("{r:?}"));
        for (i, (a, b)) in src_rows.iter().zip(back_rows.iter()).enumerate() {
            for (j, &col) in keep.iter().enumerate() {
                let av = &a[col];
                let bv = &b[j];
                if av == bv {
                    continue;
                }
                // Documented CSV semantics: an UNQUOTED empty field imports
                // as NULL, so an exported empty string is indistinguishable
                // from NULL on round trip (quoted "" is the only way to carry
                // an empty string). Everything else must match exactly.
                let empty_vs_null =
                    (av.is_null() && bv.as_str() == Some(""))
                        || (av.as_str() == Some("") && bv.is_null());
                if !empty_vs_null {
                    panic!(
                        "row {i} column '{}' ({}) mismatch: export {av:?} vs import {bv:?}",
                        export.columns[col].name, export.columns[col].type_tag
                    );
                }
            }
        }

        // Cleanup.
        session
            .query(&QueryRequest::sql(
                "DROP TABLE dbo.GLiveCsvRoundTrip;",
            ))
            .await
            .expect("cleanup");
        session.close().await.expect("close");
        let _ = std::fs::remove_file(&path);
    }

    #[tokio::test]
    async fn closed_session_errors_cleanly() {
        // A session whose conn was taken (or never set) must answer every
        // operation with a clean error — never a panic.
        let session = MssqlSession {
            conn: Mutex::new(None),
            query_timeout_secs: None,
            spid: AtomicU32::new(0),
        };
        let opts = BrowseOptions::default();
        let err = session
            .query(&QueryRequest::sql("SELECT 1"))
            .await
            .expect_err("closed");
        assert!(
            err.to_string().contains("closed"),
            "unexpected error: {err}"
        );
        session
            .browse(NodeId::root(), &opts)
            .await
            .expect_err("closed");
        session
            .browse(NodeId::new("db:master"), &opts)
            .await
            .expect_err("closed");
        session
            .browse(NodeId::new("table:master:dbo:t"), &opts)
            .await
            .expect_err("closed");
        session
            .ddl(NodeId::new("table:master:dbo:t"))
            .await
            .expect_err("closed");
        // close() is idempotent: repeat calls on a closed session succeed.
        session.close().await.expect("first close");
        session.close().await.expect("second close");
    }

    // -- adversarial: empty database name guard ------------------------------

    #[tokio::test]
    async fn browse_empty_db_name_errors() {
        // "db:" with no name must error, not send `USE [];`. The guard fires
        // before any query, so a never-opened session (conn: None) still
        // returns this Config error rather than "session is closed".
        let session = MssqlSession {
            conn: Mutex::new(None),
            query_timeout_secs: None,
            spid: AtomicU32::new(0),
        };
        let opts = BrowseOptions::default();
        let err = session
            .browse(NodeId::new("db:"), &opts)
            .await
            .expect_err("empty db");
        assert!(
            err.to_string().contains("empty database"),
            "unexpected: {err}"
        );
        // Same for schema level with an empty db segment.
        let err = session
            .browse(NodeId::new("schema::dbo"), &opts)
            .await
            .expect_err("empty db segment");
        assert!(
            err.to_string().contains("empty database"),
            "unexpected: {err}"
        );
    }

    // -- adversarial: malformed node ids in browse/ddl -------------------------

    #[tokio::test]
    async fn malformed_node_ids_error_cleanly() {
        let session = MssqlSession {
            conn: Mutex::new(None),
            query_timeout_secs: None,
            spid: AtomicU32::new(0),
        };
        let opts = BrowseOptions::default();
        // Unknown kind -> Config error (fires before any query).
        let err = session
            .browse(NodeId::new("bogus:master:dbo"), &opts)
            .await
            .expect_err("unknown kind");
        assert!(
            err.to_string().contains("unknown node kind"),
            "unexpected: {err}"
        );
        // Wrong segment count -> Config error.
        let err = session
            .browse(NodeId::new("db:only:one:extra"), &opts)
            .await
            .expect_err("too many segments");
        assert!(
            err.to_string().contains("expected 1 segment"),
            "unexpected: {err}"
        );
        let err = session
            .browse(NodeId::new("schema:only-one"), &opts)
            .await
            .expect_err("too few segments");
        assert!(
            err.to_string().contains("expected 2 segment"),
            "unexpected: {err}"
        );
        // DDL dispatch mirrors the same guards.
        let err = session.ddl(NodeId::root()).await.expect_err("root");
        assert!(err.to_string().contains("tree root"), "unexpected: {err}");
        let err = session
            .ddl(NodeId::new("bogus:x"))
            .await
            .expect_err("unknown");
        assert!(
            err.to_string().contains("unknown node kind"),
            "unexpected: {err}"
        );
        let err = session
            .ddl(NodeId::new("db:master"))
            .await
            .expect_err("db kind");
        assert!(err.to_string().contains("no DDL"), "unexpected: {err}");
        let err = session
            .ddl(NodeId::new("table:short"))
            .await
            .expect_err("short");
        assert!(
            err.to_string().contains("expected 3 segment"),
            "unexpected: {err}"
        );
    }

    #[tokio::test]
    async fn completion_empty_db_and_closed_session_error_cleanly() {
        // Same guard class as browse_empty_db_name_errors: `Some("")` must
        // error before any query, so a closed session still yields the
        // Config error rather than "session is closed".
        let session = MssqlSession {
            conn: Mutex::new(None),
            query_timeout_secs: None,
            spid: AtomicU32::new(0),
        };
        let err = session
            .completion_context(Some(""))
            .await
            .expect_err("empty db");
        assert!(
            err.to_string().contains("empty database"),
            "unexpected: {err}"
        );
        // The live path on a closed session errors cleanly too.
        let err = session.completion_context(None).await.expect_err("closed");
        assert!(err.to_string().contains("closed"), "unexpected: {err}");
    }

    // -- M4 Stage A: grid helpers (pure) --------------------------------------

    fn cat_col(name: &str, ty: &str) -> GridCatalogColumn {
        GridCatalogColumn {
            name: name.to_owned(),
            type_name: ty.to_owned(),
            max_length: 0,
            precision: 0,
            scale: 0,
            nullable: true,
            identity: false,
            computed: false,
            default_def: None,
        }
    }

    #[test]
    fn grid_type_tag_shapes() {
        // n-char types report BYTES in sys.columns.max_length -> halve.
        assert_eq!(grid_type_tag("nvarchar", 100, 0, 0), "nvarchar(50)");
        assert_eq!(grid_type_tag("nvarchar", -1, 0, 0), "nvarchar(max)");
        assert_eq!(grid_type_tag("nchar", 4, 0, 0), "nchar(2)");
        // Byte-length types: verbatim length.
        assert_eq!(grid_type_tag("varchar", 50, 0, 0), "varchar(50)");
        assert_eq!(grid_type_tag("char", 10, 0, 0), "char(10)");
        assert_eq!(grid_type_tag("varbinary", -1, 0, 0), "varbinary(max)");
        assert_eq!(grid_type_tag("binary", 16, 0, 0), "binary(16)");
        // Precision families.
        assert_eq!(grid_type_tag("decimal", 0, 18, 2), "decimal(18,2)");
        assert_eq!(grid_type_tag("numeric", 0, 10, 0), "numeric(10,0)");
        // Everything else: bare name, no suffix.
        assert_eq!(grid_type_tag("int", 4, 0, 0), "int");
        assert_eq!(
            grid_type_tag("uniqueidentifier", 16, 0, 0),
            "uniqueidentifier"
        );
        assert_eq!(grid_type_tag("datetime2", 8, 0, 0), "datetime2");
        // Unknown/user-defined type: verbatim.
        assert_eq!(grid_type_tag("my_domain", 0, 0, 0), "my_domain");
    }

    #[test]
    fn grid_order_columns_rules() {
        let catalog = vec![
            cat_col("id", "int"),
            cat_col("blob", "text"),
            cat_col("doc", "xml"),
            cat_col("v", "nvarchar"),
        ];
        // Key columns win verbatim — even when other columns are unsortable.
        assert_eq!(
            grid_order_columns(&["id".to_owned()], &catalog),
            vec!["id".to_owned()]
        );
        // No key: all columns minus the denylist, catalog order kept.
        assert_eq!(
            grid_order_columns(&[], &catalog),
            vec!["id".to_owned(), "v".to_owned()]
        );
        // Every column unsortable -> empty (caller uses ORDER BY (SELECT NULL)).
        let lobs = vec![cat_col("a", "image"), cat_col("b", "ntext")];
        assert!(grid_order_columns(&[], &lobs).is_empty());
        // Empty catalog -> empty.
        assert!(grid_order_columns(&[], &[]).is_empty());
    }

    #[test]
    fn quote_ident_list_quotes_and_joins() {
        let names = vec!["a".to_owned(), "b]c".to_owned()];
        assert_eq!(quote_ident_list(&names), "[a], [b]]c]");
        assert_eq!(quote_ident_list(&[]), "");
    }

    #[test]
    fn grid_catalog_from_row_parses_and_degrades() {
        // Full row: name, type, max_length, precision, scale, is_nullable,
        // is_identity, is_computed, computed_def (unused), default_def.
        let full = vec![
            json!("v"),
            json!("nvarchar"),
            json!(100),
            json!(0),
            json!(0),
            json!(true),
            json!(false),
            json!(false),
            serde_json::Value::Null,
            json!("(('x'))"),
        ];
        let c = grid_catalog_from_row(&full);
        assert_eq!(c.name, "v");
        assert_eq!(c.type_name, "nvarchar");
        assert_eq!(c.max_length, 100);
        assert!(c.nullable);
        assert!(!c.identity);
        assert!(!c.computed);
        assert_eq!(c.default_def.as_deref(), Some("(('x'))"));

        // Identity + NOT NULL shape.
        let id_row = vec![
            json!("id"),
            json!("int"),
            json!(4),
            json!(10),
            json!(0),
            json!(false),
            json!(true),
            json!(false),
            serde_json::Value::Null,
            serde_json::Value::Null,
        ];
        let c2 = grid_catalog_from_row(&id_row);
        assert!(c2.identity);
        assert!(!c2.nullable);
        assert_eq!(c2.default_def, None);

        // Degraded: empty row -> conservative defaults, never a panic.
        let empty: Vec<serde_json::Value> = Vec::new();
        let c3 = grid_catalog_from_row(&empty);
        assert_eq!(c3.name, "");
        assert_eq!(c3.type_name, "unknown");
        assert_eq!(c3.max_length, 0);
        assert!(!c3.nullable);
        assert!(!c3.identity);
        assert_eq!(c3.default_def, None);
    }

    #[test]
    fn grid_total_from_sets_extracts_or_none() {
        let mk = |v: serde_json::Value| RowSet {
            columns: Vec::new(),
            rows: vec![vec![v]],
        };
        assert_eq!(grid_total_from_sets(&[mk(json!(42))]), Some(42));
        // NULL (views, empty metadata) -> None, not a guess.
        assert_eq!(grid_total_from_sets(&[mk(serde_json::Value::Null)]), None);
        // No sets / no rows at all -> None.
        assert_eq!(grid_total_from_sets(&[]), None);
        let empty_rows = RowSet {
            columns: Vec::new(),
            rows: Vec::new(),
        };
        assert_eq!(grid_total_from_sets(&[empty_rows]), None);
    }

    #[test]
    fn key_column_indices_maps_order_and_skips() {
        let cols = vec![
            ColumnMeta {
                name: "a".to_owned(),
                type_tag: "Intn".to_owned(),
            },
            ColumnMeta {
                name: "b".to_owned(),
                type_tag: "NVarChar".to_owned(),
            },
        ];
        // Key order is preserved, indices point into the page order.
        assert_eq!(
            key_column_indices(&["b".to_owned(), "a".to_owned()], &cols),
            vec![1, 0]
        );
        // Unknown key name skipped (defensive).
        assert_eq!(
            key_column_indices(&["z".to_owned(), "a".to_owned()], &cols),
            vec![0]
        );
        // No keys -> empty.
        assert!(key_column_indices(&[], &cols).is_empty());
    }

    // -- adversarial: grid_open dispatch on a closed session -------------------

    #[tokio::test]
    async fn grid_open_closed_session_errors_cleanly() {
        // Every guard below fires BEFORE any query, so a never-opened session
        // (conn: None) yields the Config error rather than "session is closed".
        let session = MssqlSession {
            conn: Mutex::new(None),
            query_timeout_secs: None,
            spid: AtomicU32::new(0),
        };
        // Root node.
        let err = session
            .grid_open(NodeId::root(), 0, 10, None)
            .await
            .expect_err("root");
        assert!(err.to_string().contains("tree root"), "unexpected: {err}");
        // Non-table/view kind.
        let err = session
            .grid_open(NodeId::new("db:master"), 0, 10, None)
            .await
            .expect_err("db kind");
        assert!(err.to_string().contains("no grid"), "unexpected: {err}");
        // Wrong segment count.
        let err = session
            .grid_open(NodeId::new("table:short"), 0, 10, None)
            .await
            .expect_err("short");
        assert!(
            err.to_string().contains("expected 3 segment"),
            "unexpected: {err}"
        );
        // Empty db segment (fires before `USE [];`).
        let err = session
            .grid_open(NodeId::new("table::dbo:t"), 0, 10, None)
            .await
            .expect_err("empty segment");
        assert!(
            err.to_string().contains("empty name segment"),
            "unexpected: {err}"
        );
    }

    // -- M4 Stage F: sort resolution (pure, adversarial) -------------------------

    #[test]
    fn grid_sort_resolution() {
        let catalog = vec![
            cat_col("Id", "int"),
            cat_col("Note", "nvarchar"),
            cat_col("Blob", "image"),
        ];
        // Case-insensitive match resolves to the catalog's exact casing.
        let s = GridSort {
            column: "id".to_owned(),
            direction: SortDirection::Asc,
        };
        assert_eq!(resolve_grid_sort(&s, &catalog).unwrap(), "[Id] ASC");
        let s = GridSort {
            column: "NOTE".to_owned(),
            direction: SortDirection::Desc,
        };
        assert_eq!(resolve_grid_sort(&s, &catalog).unwrap(), "[Note] DESC");
        // Unknown column: Config error naming the requested column.
        let s = GridSort {
            column: "nope".to_owned(),
            direction: SortDirection::Asc,
        };
        let err = resolve_grid_sort(&s, &catalog).expect_err("unknown");
        assert!(err.to_string().contains("nope"), "{err}");
        // Unsortable type: Config error naming the column and its type.
        let s = GridSort {
            column: "blob".to_owned(),
            direction: SortDirection::Asc,
        };
        let err = resolve_grid_sort(&s, &catalog).expect_err("image");
        assert!(err.to_string().contains("Blob"), "{err}");
        // Bracket in the name is escaped for the identifier.
        let weird = vec![cat_col("a]b", "int")];
        let s = GridSort {
            column: "a]b".to_owned(),
            direction: SortDirection::Asc,
        };
        assert_eq!(resolve_grid_sort(&s, &weird).unwrap(), "[a]]b] ASC");
        // Empty catalog: everything is unknown.
        let s = GridSort {
            column: "x".to_owned(),
            direction: SortDirection::Asc,
        };
        assert!(resolve_grid_sort(&s, &[]).is_err());
    }

    // -- adversarial: numeric extremes in parameters ------------------------

    #[test]
    fn bound_param_numeric_extremes() {
        // u64 above i64::MAX binds as f64 (documented precision caveat).
        match BoundParam::from_json(&json!(u64::MAX)) {
            BoundParam::Real(f) => {
                let expected = u64::MAX as f64;
                assert!((f - expected).abs() <= expected * f64::EPSILON * 2.0);
            }
            other => panic!("expected Real, got {other:?}"),
        }
        // i64 boundary values stay exact integers.
        assert!(matches!(
            BoundParam::from_json(&json!(i64::MAX)),
            BoundParam::Int(i) if i == i64::MAX
        ));
        assert!(matches!(
            BoundParam::from_json(&json!(i64::MIN)),
            BoundParam::Int(i) if i == i64::MIN
        ));
        // Pure float literals bind as Real.
        match BoundParam::from_json(&json!(1e30)) {
            BoundParam::Real(f) => assert_eq!(f, 1e30),
            other => panic!("expected Real, got {other:?}"),
        }
    }

    // -- M4 Stage B: save helpers (pure, adversarial) -------------------------

    /// Catalog column with identity/computed flags set explicitly.
    fn cat_col_flagged(name: &str, ty: &str, identity: bool, computed: bool) -> GridCatalogColumn {
        GridCatalogColumn {
            identity,
            computed,
            ..cat_col(name, ty)
        }
    }

    /// The shared save catalog: id int IDENTITY PK, note nvarchar, blob varbinary.
    fn save_catalog() -> Vec<GridCatalogColumn> {
        vec![
            cat_col_flagged("id", "int", true, false),
            cat_col("note", "nvarchar"),
            cat_col("blob", "varbinary"),
        ]
    }

    #[test]
    fn grid_hex_literal_shapes() {
        // Grid renders binary as BARE lowercase hex (the `hex` encoder's own
        // convention — no prefix); anything else is drift.
        assert_eq!(
            grid_hex_literal("b", &json!("deadbeef")).expect("valid"),
            "0xdeadbeef"
        );
        // Uppercase hex digits are valid (the server is case-insensitive).
        assert_eq!(
            grid_hex_literal("b", &json!("DEADBEEF")).expect("upper"),
            "0xDEADBEEF"
        );
        // Empty string is the valid empty binary (P19).
        assert_eq!(grid_hex_literal("b", &json!("")).expect("empty"), "0x");
        // Null cell -> NULL literal.
        assert_eq!(grid_hex_literal("b", &json!(null)).expect("null"), "NULL");
        // Odd length rejected, naming the column.
        let err = grid_hex_literal("blob", &json!("abc")).expect_err("odd");
        assert!(err.to_string().contains("even-length hex"), "{err}");
        assert!(err.to_string().contains("blob"), "{err}");
        // Non-hex characters rejected — including a pasted "0x" prefix, which
        // the encoder never emits (the 'x' is not a hex digit).
        assert!(grid_hex_literal("b", &json!("0xgg")).is_err());
        assert!(grid_hex_literal("b", &json!("0xdeadbeef")).is_err());
        assert!(grid_hex_literal("b", &json!("zz")).is_err());
        // Non-string values rejected — no silent coercion.
        assert!(grid_hex_literal("b", &json!(42)).is_err());
        assert!(grid_hex_literal("b", &json!(true)).is_err());
    }

    #[test]
    fn require_key_cells_rules() {
        let key = vec!["id".to_owned()];
        let ok = vec![("id".to_owned(), json!(1)), ("note".to_owned(), json!("x"))];
        require_key_cells(&key, &ok, 0).expect("present");
        // Missing key -> names the column AND the change index.
        let missing = vec![("note".to_owned(), json!("x"))];
        let err = require_key_cells(&key, &missing, 3).expect_err("missing");
        assert!(err.to_string().contains("change #3"), "{err}");
        assert!(err.to_string().contains("'id'"), "{err}");
        // No keys -> nothing required (heap targets validate elsewhere).
        require_key_cells(&[], &missing, 0).expect("no key");
    }

    #[test]
    fn grid_save_batch_update_shape() {
        let catalog = save_catalog();
        let key = vec!["id".to_owned()];
        let changes = vec![GridChange::Update {
            original: vec![
                ("id".to_owned(), json!(1)),
                ("note".to_owned(), json!("old")),
            ],
            changed: vec![("note".to_owned(), json!("new"))],
        }];
        let (sql, params) =
            grid_save_batch("TestDb", "dbo", "t", &catalog, &key, &changes, false).expect("batch");

        // SET binds the changed value; WHERE is NULL-safe on EVERY original
        // column (keys included — they are part of the full row).
        assert!(sql.contains("UPDATE [dbo].[t] SET [note] = @P1"), "{sql}");
        assert!(
            sql.contains("([id] = @P2 OR ([id] IS NULL AND @P2 IS NULL))"),
            "{sql}"
        );
        assert!(
            sql.contains("([note] = @P3 OR ([note] IS NULL AND @P3 IS NULL))"),
            "{sql}"
        );
        // Conflict capture references the change's position in the request.
        assert!(
            sql.contains("IF @@ROWCOUNT = 0 INSERT INTO @navicator_conflicts VALUES (0);"),
            "{sql}"
        );
        // Transaction envelope: USE prefix, TRY/TRAN, table vars, summary sets,
        // CATCH with defensive rollback + THROW.
        assert!(sql.starts_with("USE [TestDb];"), "{sql}");
        assert!(sql.contains("BEGIN TRY\nBEGIN TRAN;"), "{sql}");
        assert!(
            sql.contains("DECLARE @navicator_conflicts TABLE(change_index int PRIMARY KEY);"),
            "{sql}"
        );
        assert!(
            sql.contains("DECLARE @navicator_ids TABLE(change_index int, id numeric(38,0));"),
            "{sql}"
        );
        assert!(
            sql.contains("SELECT @navicator_committed AS navicator_committed;"),
            "{sql}"
        );
        assert!(
            sql.contains("SELECT change_index FROM @navicator_conflicts ORDER BY change_index;"),
            "{sql}"
        );
        assert!(
            sql.contains("SELECT change_index, id FROM @navicator_ids ORDER BY change_index;"),
            "{sql}"
        );
        assert!(
            sql.contains("END TRY\nBEGIN CATCH\nIF @@TRANCOUNT > 0 ROLLBACK TRAN;"),
            "{sql}"
        );
        assert!(sql.ends_with("THROW;\nEND CATCH;"), "{sql}");
        // No IDENTITY_INSERT window for a plain update.
        assert!(!sql.contains("IDENTITY_INSERT"), "{sql}");
        // Parameters in binding order: SET value first, then original row values.
        assert_eq!(params, vec![json!("new"), json!(1), json!("old")]);
    }

    #[test]
    fn grid_save_batch_null_literals() {
        let catalog = save_catalog();
        let key = vec!["id".to_owned()];
        // An update with a NULL original AND a NULL changed value, plus an
        // insert with a NULL binary cell. Every null must emit the untyped
        // NULL literal and NEVER bind a parameter (probe N1/N2 — a typed
        // bigint NULL param on the RPC path raises Msg 8114 against nvarchar
        // columns holding non-convertible rows).
        let changes = vec![
            GridChange::Update {
                original: vec![
                    ("id".to_owned(), json!(7)),
                    ("note".to_owned(), json!(null)),
                ],
                changed: vec![("note".to_owned(), json!(null))],
            },
            GridChange::Insert {
                cells: vec![
                    ("note".to_owned(), json!("n")),
                    ("blob".to_owned(), json!(null)),
                ],
            },
        ];
        let (sql, params) =
            grid_save_batch("TestDb", "dbo", "t", &catalog, &key, &changes, false).expect("batch");

        // NULL changed value -> SET [col] = NULL, not a bound param.
        assert!(sql.contains("SET [note] = NULL"), "{sql}");
        // NULL original -> untyped literal in the NULL-safe WHERE: the first
        // branch is always UNKNOWN and the second handles it — correct.
        assert!(
            sql.contains("([note] = NULL OR ([note] IS NULL AND NULL IS NULL))"),
            "{sql}"
        );
        // The non-null key still binds normally, first (SET consumed nothing).
        assert!(
            sql.contains("([id] = @P1 OR ([id] IS NULL AND @P1 IS NULL))"),
            "{sql}"
        );
        // Insert VALUES carries the NULL literal for the binary column; the
        // non-null cell binds as the next contiguous param.
        assert!(
            sql.contains("INSERT INTO [dbo].[t] ([note], [blob]) VALUES (@P2, NULL);"),
            "{sql}"
        );
        // Params exclude every null: id=7 then "n", in emission order.
        assert_eq!(params, vec![json!(7), json!("n")]);
        // Nothing binds beyond the two non-null values.
        assert!(!sql.contains("@P3"), "{sql}");
    }

    #[test]
    fn grid_save_batch_force_and_heap_paths() {
        let catalog = save_catalog();
        let key = vec!["id".to_owned()];
        let changes = vec![GridChange::Update {
            original: vec![
                ("id".to_owned(), json!(1)),
                ("note".to_owned(), json!("old")),
            ],
            changed: vec![("note".to_owned(), json!("new"))],
        }];

        // force keeps key-only WHERE — the non-key original condition is gone.
        let (sql, params) =
            grid_save_batch("TestDb", "dbo", "t", &catalog, &key, &changes, true).expect("batch");
        assert!(
            sql.contains("WHERE ([id] = @P2 OR ([id] IS NULL AND @P2 IS NULL))"),
            "{sql}"
        );
        assert!(!sql.contains("[note] = @P3"), "{sql}");
        // The non-key original value is still bound (declared, unused) — the
        // server tolerates surplus sp_executesql parameters.
        assert_eq!(params, vec![json!("new"), json!(1), json!("old")]);

        // Heap (no key): delete uses EVERY comparable column, force is a no-op.
        let heap_changes = vec![GridChange::Delete {
            original: vec![("note".to_owned(), json!("x"))],
        }];
        let (sql, params) = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &save_catalog(),
            &[],
            &heap_changes,
            true,
        )
        .expect("batch");
        assert!(
            sql.contains(
                "DELETE FROM [dbo].[t] WHERE ([note] = @P1 OR ([note] IS NULL AND @P1 IS NULL))"
            ),
            "{sql}"
        );
        assert_eq!(params, vec![json!("x")]);

        // Heap WITH a key: delete uses the key columns only.
        let keyed_delete = vec![GridChange::Delete {
            original: vec![("id".to_owned(), json!(5)), ("note".to_owned(), json!("x"))],
        }];
        let (sql, params) = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &save_catalog(),
            &["id".to_owned()],
            &keyed_delete,
            false,
        )
        .expect("batch");
        assert!(
            sql.contains("DELETE FROM [dbo].[t] WHERE ([id] = @P1 OR"),
            "{sql}"
        );
        assert!(!sql.contains("[note] = @P2"), "{sql}");
        assert_eq!(params, vec![json!(5)]);
    }

    #[test]
    fn grid_save_batch_insert_identity_window() {
        let catalog = save_catalog();
        let key = vec!["id".to_owned()];
        // Insert 1: explicit identity -> opens the IDENTITY_INSERT window.
        // Insert 2: NULL identity cell -> column OMITTED entirely (P22: an
        // explicit NULL without ON raises Msg 339), window stays open.
        let changes = vec![
            GridChange::Insert {
                cells: vec![
                    ("id".to_owned(), json!(99)),
                    ("note".to_owned(), json!("a")),
                ],
            },
            GridChange::Insert {
                cells: vec![
                    ("id".to_owned(), json!(null)),
                    ("note".to_owned(), json!("b")),
                ],
            },
        ];
        let (sql, params) =
            grid_save_batch("TestDb", "dbo", "t", &catalog, &key, &changes, false).expect("batch");

        // One ON before the first explicit-identity insert; OFF after the last
        // DML in the body AND defensively in the CATCH (idempotent either way).
        assert_eq!(
            sql.matches("SET IDENTITY_INSERT [dbo].[t] ON;").count(),
            1,
            "{sql}"
        );
        assert_eq!(
            sql.matches("SET IDENTITY_INSERT [dbo].[t] OFF;").count(),
            2,
            "{sql}"
        );
        let on_pos = sql
            .find("SET IDENTITY_INSERT [dbo].[t] ON;")
            .expect("ON emitted");
        let first_insert = sql.find("INSERT INTO [dbo].[t]").expect("insert emitted");
        assert!(on_pos < first_insert, "ON must precede the insert: {sql}");

        // The NULL identity cell is absent from the second insert's column list.
        assert!(
            sql.contains("INSERT INTO [dbo].[t] ([note]) VALUES (@P3);"),
            "{sql}"
        );
        // Uniform SCOPE_IDENTITY capture after every insert (identity table).
        assert_eq!(
            sql.matches("INSERT INTO @navicator_ids SELECT").count(),
            2,
            "{sql}"
        );
        assert!(
            sql.contains("INSERT INTO @navicator_ids SELECT 0, SCOPE_IDENTITY();"),
            "{sql}"
        );
        assert!(
            sql.contains("INSERT INTO @navicator_ids SELECT 1, SCOPE_IDENTITY();"),
            "{sql}"
        );
        // Only the provided values bind — the omitted NULL cell binds nothing.
        assert_eq!(params, vec![json!(99), json!("a"), json!("b")]);

        // Non-identity target: NO SCOPE_IDENTITY capture (a stale session value
        // must not leak into inserted_ids).
        let plain = vec![cat_col("note", "nvarchar")];
        let plain_changes = vec![GridChange::Insert {
            cells: vec![("note".to_owned(), json!("x"))],
        }];
        let (sql, _) = grid_save_batch("TestDb", "dbo", "t", &plain, &[], &plain_changes, false)
            .expect("batch");
        assert!(!sql.contains("SCOPE_IDENTITY"), "{sql}");

        // Empty cells -> DEFAULT VALUES (P18b verified with sid capture).
        let empty_cells = vec![GridChange::Insert { cells: vec![] }];
        let (sql, params) = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &save_catalog(),
            &key,
            &empty_cells,
            false,
        )
        .expect("batch");
        assert!(
            sql.contains("INSERT INTO [dbo].[t] DEFAULT VALUES;"),
            "{sql}"
        );
        // Identity table -> capture still emitted for the generated value.
        assert!(
            sql.contains("INSERT INTO @navicator_ids SELECT 0, SCOPE_IDENTITY();"),
            "{sql}"
        );
        assert!(params.is_empty(), "{params:?}");
    }

    #[test]
    fn grid_save_batch_binary_literals() {
        // Binary-family cells travel as inline 0x… literals in SET and WHERE
        // alike — never bound params (P4: nvarchar param vs varbinary = no match).
        let catalog = vec![cat_col("blob", "varbinary")];
        let changes = vec![GridChange::Update {
            original: vec![("blob".to_owned(), json!("deadbeef"))],
            changed: vec![("blob".to_owned(), json!("cafe"))],
        }];
        let (sql, params) =
            grid_save_batch("TestDb", "dbo", "t", &catalog, &[], &changes, false).expect("batch");
        assert!(sql.contains("SET [blob] = 0xcafe"), "{sql}");
        assert!(
            sql.contains("([blob] = 0xdeadbeef OR ([blob] IS NULL AND 0xdeadbeef IS NULL))"),
            "{sql}"
        );
        assert!(params.is_empty(), "binary values must not bind: {params:?}");

        // A non-string value on a binary column is drift, not silent coercion.
        let bad = vec![GridChange::Update {
            original: vec![("blob".to_owned(), json!("deadbeef"))],
            changed: vec![("blob".to_owned(), json!(42))],
        }];
        let err = grid_save_batch("TestDb", "dbo", "t", &catalog, &[], &bad, false)
            .expect_err("non-string binary");
        assert!(err.to_string().contains("hex string"), "{err}");
    }

    #[test]
    fn grid_save_batch_validation_errors() {
        let catalog = save_catalog();
        let key = vec!["id".to_owned()];

        // Unknown column in `changed` -> drift message, not Msg 207.
        let err = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &catalog,
            &key,
            &[GridChange::Update {
                original: vec![("id".to_owned(), json!(1))],
                changed: vec![("ghost".to_owned(), json!(1))],
            }],
            false,
        )
        .expect_err("ghost");
        assert!(err.to_string().contains("schema drift"), "{err}");
        assert!(err.to_string().contains("'ghost'"), "{err}");

        // Empty original on update -> cannot build a conflict check.
        let err = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &catalog,
            &key,
            &[GridChange::Update {
                original: vec![],
                changed: vec![("note".to_owned(), json!("x"))],
            }],
            false,
        )
        .expect_err("empty original");
        assert!(err.to_string().contains("empty original row"), "{err}");

        // Missing key in a delete's original -> named error.
        let err = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &catalog,
            &key,
            &[GridChange::Delete {
                original: vec![("note".to_owned(), json!("x"))],
            }],
            false,
        )
        .expect_err("missing key");
        assert!(err.to_string().contains("'id'"), "{err}");

        // All-unsortable original -> cannot address the row safely. (`text` is
        // on the denylist; with changed non-empty we reach the WHERE build.)
        let text_catalog = vec![cat_col("doc", "text")];
        let err = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &text_catalog,
            &[],
            &[GridChange::Update {
                original: vec![("doc".to_owned(), json!("x"))],
                changed: vec![("doc".to_owned(), json!("y"))],
            }],
            false,
        )
        .expect_err("unsortable");
        assert!(err.to_string().contains("no comparable columns"), "{err}");
    }

    #[test]
    fn grid_save_batch_duplicate_cells_last_wins() {
        // Two cells for the same column in one update: only the LAST occurrence
        // binds and emits, so Msg 174 ("column specified twice") can never fire.
        let changes = vec![GridChange::Update {
            original: vec![("id".to_owned(), json!(1))],
            changed: vec![
                ("note".to_owned(), json!("first")),
                ("note".to_owned(), json!("second")),
            ],
        }];
        let (sql, params) = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &save_catalog(),
            &["id".to_owned()],
            &changes,
            false,
        )
        .expect("batch");
        assert!(sql.contains("SET [note] = @P1"), "{sql}");
        // The superseded value never reaches the wire at all.
        assert_eq!(params, vec![json!("second"), json!(1)]);
    }

    #[test]
    fn grid_save_batch_computed_columns_skipped() {
        let catalog = vec![
            cat_col_flagged("id", "int", false, false),
            cat_col_flagged("total", "int", false, true), // computed
        ];
        // Update whose only changed cell is computed -> statement skipped
        // entirely (table-var design keeps indices aligned regardless).
        let changes = vec![GridChange::Update {
            original: vec![("id".to_owned(), json!(1)), ("total".to_owned(), json!(5))],
            changed: vec![("total".to_owned(), json!(9))],
        }];
        let (sql, params) = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &catalog,
            &["id".to_owned()],
            &changes,
            false,
        )
        .expect("batch");
        assert!(!sql.contains("UPDATE"), "{sql}");
        assert!(params.is_empty(), "{params:?}");

        // Insert with a computed cell mixed in: the computed column is omitted
        // from the column list; the real cell binds.
        let inserts = vec![GridChange::Insert {
            cells: vec![("total".to_owned(), json!(9)), ("id".to_owned(), json!(3))],
        }];
        let (sql, params) = grid_save_batch(
            "TestDb",
            "dbo",
            "t",
            &catalog,
            &["id".to_owned()],
            &inserts,
            false,
        )
        .expect("batch");
        assert!(
            sql.contains("INSERT INTO [dbo].[t] ([id]) VALUES (@P1);"),
            "{sql}"
        );
        assert_eq!(params, vec![json!(3)]);
    }

    #[test]
    fn parse_save_sets_shapes() {
        let set = |rows: Vec<Vec<serde_json::Value>>| RowSet {
            columns: Vec::new(),
            rows,
        };

        // Happy path: committed, no conflicts, no ids.
        let ok = parse_save_sets(vec![set(vec![vec![json!(true)]]), set(vec![]), set(vec![])])
            .expect("ok");
        assert_eq!(
            ok,
            GridSaveResult {
                committed: true,
                conflict_indices: vec![],
                inserted_ids: vec![],
            }
        );

        // Trigger noise: extra sets BEFORE the last three are ignored — the
        // trailing alignment is what makes the parse trigger-proof.
        let noisy = parse_save_sets(vec![
            set(vec![vec![json!("junk")]]),
            set(vec![vec![json!(1)]]),
            set(vec![vec![json!(false)]]),
            set(vec![vec![json!(4)]]),
            set(vec![]),
        ])
        .expect("noisy");
        assert_eq!(
            noisy,
            GridSaveResult {
                committed: false,
                conflict_indices: vec![4],
                inserted_ids: vec![],
            }
        );

        // Committed flag parses defensively: nonzero ints count as true.
        let inty = parse_save_sets(vec![set(vec![vec![json!(1)]]), set(vec![]), set(vec![])])
            .expect("int");
        assert!(inty.committed);

        // Inserted ids pair the change index with the generated value.
        let with_ids = parse_save_sets(vec![
            set(vec![vec![json!(true)]]),
            set(vec![]),
            set(vec![vec![json!(0), json!(42)], vec![json!(1), json!(43)]]),
        ])
        .expect("ids");
        assert_eq!(with_ids.inserted_ids, vec![(0, json!(42)), (1, json!(43))]);

        // Malformed shape is an engine error, never a silent guess.
        let err = parse_save_sets(vec![set(vec![]), set(vec![])]).expect_err("malformed");
        assert!(err.to_string().contains("malformed save response"), "{err}");
    }
}
