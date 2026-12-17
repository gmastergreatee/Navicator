//! SQL Server / Azure SQL driver — built on tiberius (the M0-validated path).
//!
//! This module is built around the eleven gotchas documented in
//! `docs/spike-results.md`. The load-bearing ones:
//!
//! - `Config::default()` is `EncryptionLevel::Required` + a 30 s command
//!   timeout, so [`build_config`] sets **both** explicitly — the config must
//!   mean exactly what the UI said.
//! - Ad-hoc editor SQL goes through `simple_query` (plain batch: session-
//!   scoped temp tables survive); parameterised input goes through `query`
//!   (RPC: temp tables scoped to the call).
//! - On timeout the connection is **discarded**, never reused (M0 policy).
//! - TCP + named instance + no explicit port resolves through the SQL Server
//!   Browser (SSRP/UDP, MS-SQLR) via tiberius' built-in [`SqlBrowser`].
//! - `datetime`/`date`/`time` have no `Display` impls in tiberius — the civil
//!   date/time formatters below are unit-tested against known TDS values.
//! - `ToSql` is implemented by value, not by `&T` — JSON parameters are boxed
//!   through the owned [`BoundParam`] wrapper.

use std::borrow::Cow;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::StreamExt;
use tiberius::{
    AuthMethod, Client, ColumnData, Config, EncryptionLevel, Row, SqlBrowser, ToSql,
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};

use super::types::{
    Capabilities, ColumnMeta, ConnectionConfig, MssqlAuth, NodeId, QueryRequest, RowSet, Transport,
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
            AnyStream::Tcp(s) => {
                tokio::io::AsyncWrite::poll_write(std::pin::Pin::new(s), cx, buf)
            }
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
        cfg.validate().map_err(|errs| DriverError::Config(errs.join("; ")))?;
        let config = build_config(cfg)?;
        let stream = open_stream(cfg, &config).await?;

        // The connect phase keeps its own bound (M0 note); a timeout here
        // means "discard", never "retry blindly".
        let conn = tokio::time::timeout(CONNECT_TIMEOUT, Client::connect(config, stream))
            .await
            .map_err(|_| DriverError::Timeout {
                secs: CONNECT_TIMEOUT.as_secs(),
            })?
            .map_err(|e| DriverError::engine(ENGINE, e))?;

        Ok(Box::new(MssqlSession {
            conn: Mutex::new(Some(conn)),
        }))
    }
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
            tcp.set_nodelay(true).map_err(|e| DriverError::engine(ENGINE, e))?;
            Ok(AnyStream::Tcp(tcp).compat_write())
        }
        Transport::NamedPipe => {
            #[cfg(windows)]
            {
                use tokio::net::windows::named_pipe::ClientOptions;
                let name = cfg
                    .pipe_name()
                    .unwrap_or_else(|| crate::driver::types::pipe_name_for(None));
                let pipe = ClientOptions::new()
                    .open(name.as_str())
                    .map_err(|e| DriverError::engine(ENGINE, format!("named pipe '{name}': {e}")))?;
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
    // `trust_cert` only applies while encryption is on (validation already
    // rejects a CA file without encryption; an untrusted-cert request with
    // encryption off would be meaningless).
    if tls.encrypt && tls.trust_cert {
        builder.trust_cert();
    }
    if let Some(ca) = tls.ca_file.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder.trust_cert_ca(ca);
    }

    // None = off (M0 policy: generous/off default; on timeout the pooled
    // connection is discarded, never reused).
    builder.command_timeout(query_timeout_secs.map(Duration::from_secs));
    builder.handshake_timeout(Some(HANDSHAKE_TIMEOUT));

    Ok(builder)
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/// A live SQL Server connection. `Option<Conn>` so [`Session::close`] can take
/// the client out (`Client::close` consumes self) and stay idempotent.
pub struct MssqlSession {
    conn: Mutex<Option<Conn>>,
}

#[async_trait]
impl Session for MssqlSession {
    async fn query(&self, q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
        let mut guard = self.conn.lock().await;
        let conn = guard
            .as_mut()
            .ok_or_else(|| DriverError::Config("session is closed".into()))?;

        let stream = if q.params.is_empty() {
            // Plain batch (BatchRequest): session-scoped temp tables survive,
            // which is what the ad-hoc editor path expects (M0 note).
            conn.simple_query(q.sql.as_str())
                .await
                .map_err(|e| DriverError::engine(ENGINE, e))?
        } else {
            // RPC: placeholders bind as @P1, @P2, ... tiberius implements
            // `ToSql` by value, so each JSON value is boxed through the owned
            // `BoundParam` wrapper; the borrows outlive the call (M0 note).
            let owned: Vec<BoundParam> = q.params.iter().map(BoundParam::from_json).collect();
            let params: Vec<&dyn ToSql> = owned.iter().map(|p| p as &dyn ToSql).collect();
            conn.query(q.sql.as_str(), &params)
                .await
                .map_err(|e| DriverError::engine(ENGINE, e))?
        };

        drain(stream).await
    }

    async fn browse(&self, parent: NodeId) -> DriverResult<Vec<TreeNode>> {
        let id = parent.as_str();
        if id.is_empty() {
            self.list_databases().await
        } else if let Some(db) = id.strip_prefix("db:") {
            if db.is_empty() {
                // Defensive: the frontend must not hand us a bare "db:".
                return Err(DriverError::Config("empty database name in node id".into()));
            }
            self.list_schemas(db).await
        } else {
            // Deeper levels (tables, views, ...) arrive in M2.
            Ok(Vec::new())
        }
    }

    async fn close(&self) -> DriverResult<()> {
        let mut guard = self.conn.lock().await;
        match guard.take() {
            Some(conn) => conn.close().await.map_err(|e| DriverError::engine(ENGINE, e)),
            None => Ok(()), // Idempotent (M1 spec).
        }
    }
}

impl MssqlSession {
    /// Root level: online databases. Minimal but honest (M1 plan): only
    /// `state = 0` (ONLINE) databases; deeper levels arrive in M2.
    async fn list_databases(&self) -> DriverResult<Vec<TreeNode>> {
        const SQL: &str = "SELECT name FROM sys.databases WHERE state = 0 ORDER BY name";
        let mut out = Vec::new();
        for set in self.query(&QueryRequest::sql(SQL)).await? {
            for row in set.rows {
                if let Some(name) = row.first().and_then(|v| v.as_str()).map(str::to_owned) {
                    out.push(TreeNode::new(
                        NodeId::new(format!("db:{name}")),
                        "database",
                        name,
                        true,
                    ));
                }
            }
        }
        Ok(out)
    }

    /// Database level: schemas. `]` is escaped so a database name containing
    /// it cannot break out of the bracket-quoted identifier.
    ///
    /// NOTE: schema node ids are `schema:<db>:<name>`. SQL Server allows `:`
    /// in database names, which makes that shape ambiguous for the M2 parser
    /// (split on the first two separators only, or encode). Revisit in M2 —
    /// ids we generate here are always re-fed verbatim by the frontend.
    async fn list_schemas(&self, db: &str) -> DriverResult<Vec<TreeNode>> {
        let db = db.replace(']', "]]");
        let sql = format!("SELECT name FROM [{db}].sys.schemas ORDER BY name");
        let mut out = Vec::new();
        for set in self.query(&QueryRequest::sql(sql)).await? {
            for row in set.rows {
                if let Some(name) = row.first().and_then(|v| v.as_str()).map(str::to_owned) {
                    out.push(TreeNode::new(
                        NodeId::new(format!("schema:{db}:{name}")),
                        "schema",
                        name,
                        true,
                    ));
                }
            }
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// Query result collection
// ---------------------------------------------------------------------------

/// Drain a query stream into one [`RowSet`] per result set, in order.
///
/// NOTE: `QueryItem` is not re-exported at the crate root (the `tds` module is
/// private), so items are matched through the `as_metadata()` / `as_row()`
/// accessors instead of naming the enum.
async fn drain(mut stream: tiberius::QueryStream<'_>) -> DriverResult<Vec<RowSet>> {
    let mut results: Vec<RowSet> = Vec::new();
    let mut current: Option<RowSet> = None;

    while let Some(item) = stream.next().await {
        let item = item.map_err(|e| DriverError::engine(ENGINE, e))?;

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
        ColumnData::SmallDateTime(v) => v
            .map_or(Value::Null, |d| Value::String(format_small_datetime(d))),
        ColumnData::Time(v) => v.map_or(Value::Null, |t| Value::String(format_time(t))),
        ColumnData::Date(v) => v.map_or(Value::Null, |d| Value::String(format_date(d))),
        ColumnData::DateTime2(v) => v.map_or(Value::Null, |d| Value::String(format_datetime2(d))),
        ColumnData::DateTimeOffset(v) => {
            v.map_or(Value::Null, |d| Value::String(format_datetime_offset(d)))
        }
    }
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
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
    let hms = format!("{:02}:{:02}:{:02}", secs / 3600, (secs / 60) % 60, secs % 60);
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
        let cfg = mssql("h", None, Some("SQLEXPRESS"), None, MssqlAuth::Windows, Default::default(), Transport::Tcp, None);
        assert_eq!(
            cfg.pipe_name().as_deref(),
            Some(r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query")
        );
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
        let cfg = mssql("h", None, None, None, MssqlAuth::Windows, Default::default(), Transport::Tcp, None);
        let built = build_config(&cfg).expect("valid");
        // Config::default() has a 30 s command timeout; None must override it
        // to off (M0 policy), not leave the default in place.
        assert_eq!(built.get_command_timeout(), None);
        assert_eq!(built.get_addr(), "h:1433");
    }

    #[test]
    fn build_config_instance_without_port_targets_browser() {
        let cfg = mssql("srv", None, Some("SQLEXPRESS"), None, MssqlAuth::Windows, Default::default(), Transport::Tcp, None);
        let built = build_config(&cfg).expect("valid");
        // (None, Some(instance)) -> SQL Browser's port 1434 (M0-verified
        // tiberius behaviour); open_stream then resolves via SqlBrowser.
        assert_eq!(built.get_addr(), "srv:1434");
    }

    #[test]
    fn build_config_explicit_port_beats_instance() {
        let cfg = mssql("srv", Some(14330), Some("SQLEXPRESS"), None, MssqlAuth::Windows, Default::default(), Transport::Tcp, None);
        let built = build_config(&cfg).expect("valid");
        // A user-defined port wins over Browser resolution.
        assert_eq!(built.get_addr(), "srv:14330");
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
        assert_eq!(format_datetime(tiberius::time::DateTime::new(0, 0)), "1900-01-01 00:00:00.000");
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
        assert_eq!(format_datetime_offset(offset), "1970-01-01 01:01:01.5 -05:00");
        let zero = tiberius::time::DateTimeOffset::new(dt2, 0);
        assert_eq!(format_datetime_offset(zero), "1970-01-01 01:01:01.5 +00:00");
    }

    // -- value conversion -----------------------------------------------------

    #[test]
    fn column_data_scalars() {
        assert_eq!(column_data_to_json(ColumnData::U8(Some(255))), json!(255));
        assert_eq!(column_data_to_json(ColumnData::I32(Some(-7))), json!(-7));
        assert_eq!(column_data_to_json(ColumnData::I64(None)), json!(null));
        assert_eq!(column_data_to_json(ColumnData::Bit(Some(true))), json!(true));
        assert_eq!(
            column_data_to_json(ColumnData::String(Some(Cow::Borrowed("hi")))),
            json!("hi")
        );
    }

    #[test]
    fn column_data_float_nan_inf_become_null() {
        assert_eq!(column_data_to_json(ColumnData::F64(Some(f64::NAN))), json!(null));
        assert_eq!(column_data_to_json(ColumnData::F64(Some(f64::INFINITY))), json!(null));
        assert_eq!(column_data_to_json(ColumnData::F32(Some(f64::NEG_INFINITY as f32))), json!(null));
        assert_eq!(column_data_to_json(ColumnData::F64(Some(1.5))), json!(1.5));
    }

    #[test]
    fn column_data_guid_binary_numeric_xml() {
        assert_eq!(
            column_data_to_json(ColumnData::Guid(Some(Uuid::nil()))),
            json!("00000000-0000-0000-0000-000000000000")
        );
        assert_eq!(
            column_data_to_json(ColumnData::Binary(Some(Cow::Borrowed(&[0x00, 0x0f, 0xff][..])))),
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
    }

    // -- parameter binding ----------------------------------------------------

    #[test]
    fn bound_param_from_json_scalars() {
        assert!(matches!(BoundParam::from_json(&json!(null)), BoundParam::Null));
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
        assert!(matches!(
            BoundParam::Null.to_sql(),
            ColumnData::I64(None)
        ));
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
        // Root is empty; databases are "db:<name>"; schemas are
        // "schema:<db>:<name>". Anything else yields no children (M2).
        let root = NodeId::root();
        assert!(root.is_root());
        let db = NodeId::new("db:master");
        assert_eq!(db.as_str(), "db:master");
        assert_eq!("db:master".strip_prefix("db:"), Some("master"));
        assert_eq!("schema:master:dbo".strip_prefix("db:"), None);
    }

    // -- adversarial: closed / never-opened sessions ------------------------

    #[tokio::test]
    async fn closed_session_errors_cleanly() {
        // A session whose conn was taken (or never set) must answer every
        // operation with a clean error — never a panic.
        let session = MssqlSession { conn: Mutex::new(None) };
        let err = session.query(&QueryRequest::sql("SELECT 1")).await.expect_err("closed");
        assert!(err.to_string().contains("closed"), "unexpected error: {err}");
        session.browse(NodeId::root()).await.expect_err("closed");
        // close() is idempotent: repeat calls on a closed session succeed.
        session.close().await.expect("first close");
        session.close().await.expect("second close");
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

    // -- adversarial: empty database name guard ------------------------------

    #[tokio::test]
    async fn browse_empty_db_name_errors() {
        // "db:" with no name must error, not send `FROM [].sys.schemas`.
        let session = MssqlSession { conn: Mutex::new(None) };
        let err = session.browse(NodeId::new("db:")).await.expect_err("empty db");
        assert!(err.to_string().contains("empty database"), "unexpected: {err}");
    }
}