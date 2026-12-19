//! M0 driver spike — de-risk `tiberius` against a real SQL Server before any
//! UI is built on top of it. See `docs/roadmap/m0-driver-spike.md`.
//!
//! # Usage
//!
//! ```text
//! cargo run --example spike -- "<ADO connection string>" [OPTIONS]
//! ```
//!
//! Options:
//!   --integrated            Force Windows integrated auth (SSPI), ignoring
//!                           any credentials in the connection string.
//!   --sql-auth USER PASS    Force SQL Server auth with the given credentials.
//!   --skip-bulk             Skip the bulk-insert benchmark.
//!   --rows N                Row count for the large-fetch test (1..=100000,
//!                           default 100000). The generator caps at 100k.
//!   --latency N             Round-trip latency samples (default 10; 0 skips).
//!   --pipe                  Use a Windows named pipe instead of TCP.
//!   --pipe=NAME             Use the named pipe NAME instead of TCP. With a
//!                           bare `--pipe`, the pipe name is derived from the
//!                           instance name in the connection string
//!                           (`\\.\pipe\MSSQL$<instance>\sql\query`, or
//!                           `\\.\pipe\sql\query` for the default instance).
//!
//! The connection string may also be provided via the
//! `TIBERIUS_TEST_CONNECTION_STRING` environment variable.
//!
//! Exit code: 0 = all mandatory checks passed (a failing *optional* auth
//! variant is reported in the summary); 1 = a mandatory check failed or the
//! spike could not run.

use std::borrow::Cow;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use tiberius::{AuthMethod, Client, ColumnData, Config, EncryptionLevel, ToSql, TokenRow, Uuid};
use tokio::net::TcpStream;
use tokio_util::compat::TokioAsyncWriteCompatExt;

#[cfg(windows)]
use tokio::net::windows::named_pipe::ClientOptions;

/// Transport used to reach the server. Tiberius itself is transport-agnostic
/// (it only needs an `AsyncRead + AsyncWrite` stream), so the named-pipe path
/// exercises exactly the same TDS/auth code as TCP.
#[derive(Clone, Debug, PartialEq)]
enum Transport {
    Tcp,
    /// `None` means "derive the pipe name from the connection string".
    Pipe {
        name: Option<String>,
    },
}

/// Either transport, unified behind one concrete stream type so every test
/// function can share a single `Conn` alias.
enum AnyStream {
    Tcp(TcpStream),
    #[cfg(windows)]
    Pipe(tokio::net::windows::named_pipe::NamedPipeClient),
}

impl tokio::io::AsyncRead for AnyStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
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

impl tokio::io::AsyncWrite for AnyStream {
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

type Conn = Client<tokio_util::compat::Compat<AnyStream>>;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// The row generator uses a 5-way `VALUES` cross join (10^5 rows), so the
/// large-fetch test can generate at most this many rows.
const MAX_GENERATED_ROWS: usize = 100_000;
const DEFAULT_PIPE: &str = r"\\.\pipe\sql\query";

#[derive(Clone, Copy, PartialEq)]
enum Status {
    Pass,
    Fail,
    Warn,
    Skip,
}

impl Status {
    fn label(&self) -> &'static str {
        match self {
            Status::Pass => "PASS",
            Status::Fail => "FAIL",
            Status::Warn => "WARN",
            Status::Skip => "SKIP",
        }
    }
}

/// One recorded check; rendered into the markdown summary at the end.
struct Check {
    name: String,
    status: Status,
    detail: String,
}

#[derive(Debug, PartialEq)]
struct Options {
    connstring: String,
    force_integrated: bool,
    sql_auth: Option<(String, String)>,
    trust_cert: bool,
    skip_bulk: bool,
    rows: usize,
    latency_samples: usize,
    transport: Transport,
}

fn usage() -> String {
    "usage: cargo run --example spike -- \"<ADO connstring>\" [OPTIONS]\n\n\
     options:\n\
       --integrated            try only Windows integrated auth (SSPI);\n\
                               mutually exclusive with --sql-auth\n\
       --sql-auth USER PASS    force SQL Server auth with these credentials\n\
       --trust-cert            accept the server certificate without validation\n\
                               (needed for self-signed certs, e.g. local Express)\n\
       --skip-bulk             skip the bulk-insert benchmark\n\
       --rows N                rows for the large-fetch test (1..=100000)\n\
       --latency N             latency samples (default 10, 0 skips)\n\
       --pipe                  named pipe instead of TCP (name derived from\n\
                               the connection string's instance)\n\
       --pipe=NAME             named pipe instead of TCP, using NAME\n\n\
     env fallback: TIBERIUS_TEST_CONNECTION_STRING"
        .to_string()
}

/// Extract a value for `key` from an ADO connection string (case-insensitive).
/// Naive split on `;` and the first `=` — good enough for display and pipe
/// derivation; the authoritative parse is done by tiberius itself.
fn ado_value(connstring: &str, key: &str) -> Option<String> {
    connstring.split(';').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        if k.trim().eq_ignore_ascii_case(key) {
            Some(v.trim().to_string())
        } else {
            None
        }
    })
}

/// Derive the named-pipe endpoint for the instance named in the connection
/// string. Named instances use `\\.\pipe\MSSQL$<instance>\sql\query`; the
/// default instance uses `\\.\pipe\sql\query`.
fn derive_pipe_name(connstring: &str) -> String {
    let instance = ado_value(connstring, "instance name")
        .or_else(|| ado_value(connstring, "instance"))
        .or_else(|| {
            // `server=HOST\INSTANCE` form.
            ado_value(connstring, "server")
                .and_then(|s| s.rsplit_once('\\').map(|(_, inst)| inst.trim().to_string()))
        })
        // NOTE: `ado_value` yields `Some("")` for an empty value, so the
        // empty/whitespace check must apply to the whole chain — not just
        // the `server=` branch — otherwise `instance name=` produces
        // `\\.\pipe\MSSQL$\sql\query` instead of the default pipe.
        .filter(|i| !i.trim().is_empty());
    match instance {
        Some(i) => format!(r"\\.\pipe\MSSQL${}\sql\query", i),
        None => DEFAULT_PIPE.to_string(),
    }
}

fn parse_args_from(
    args: impl IntoIterator<Item = String>,
    env_conn: Option<String>,
) -> Result<Options, String> {
    let mut args = args.into_iter();
    let mut connstring: Option<String> = None;
    let mut force_integrated = false;
    let mut sql_auth: Option<(String, String)> = None;
    let mut trust_cert = false;
    let mut skip_bulk = false;
    let mut rows: usize = MAX_GENERATED_ROWS;
    let mut latency_samples: usize = 10;
    let mut transport = Transport::Tcp;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!("{}", usage());
                std::process::exit(0);
            }
            "--integrated" => force_integrated = true,
            "--skip-bulk" => skip_bulk = true,
            "--sql-auth" => {
                let user = args
                    .next()
                    .ok_or_else(|| "--sql-auth requires USER".to_string())?;
                let pass = args
                    .next()
                    .ok_or_else(|| "--sql-auth requires PASS".to_string())?;
                sql_auth = Some((user, pass));
            }
            "--trust-cert" => trust_cert = true,
            "--rows" => {
                let raw = args.next().ok_or_else(|| "--rows requires N".to_string())?;
                let v = raw
                    .parse::<usize>()
                    .map_err(|_| format!("--rows expects an integer, got '{raw}'"))?;
                if v == 0 {
                    return Err("--rows must be >= 1".to_string());
                }
                if v > MAX_GENERATED_ROWS {
                    eprintln!(
                        "warning: --rows {v} exceeds generator capacity; clamping to {MAX_GENERATED_ROWS}"
                    );
                    rows = MAX_GENERATED_ROWS;
                } else {
                    rows = v;
                }
            }
            "--latency" => {
                latency_samples = args
                    .next()
                    .ok_or_else(|| "--latency requires N".to_string())?
                    .parse::<usize>()
                    .map_err(|_| "--latency expects an integer".to_string())?;
            }
            "--pipe" => {
                #[cfg(windows)]
                {
                    transport = Transport::Pipe { name: None };
                }
                #[cfg(not(windows))]
                return Err("--pipe (named pipes) is Windows-only".to_string());
            }
            other => {
                if let Some(name) = other.strip_prefix("--pipe=") {
                    #[cfg(windows)]
                    {
                        transport = Transport::Pipe {
                            name: Some(name.to_string()),
                        };
                    }
                    #[cfg(not(windows))]
                    {
                        let _ = name;
                        return Err("--pipe=NAME (named pipes) is Windows-only".to_string());
                    }
                } else if other.starts_with('-') {
                    return Err(format!("unknown option: {other}"));
                } else if connstring.is_some() {
                    return Err("more than one connection string given".to_string());
                } else {
                    connstring = Some(other.to_string());
                }
            }
        }
    }

    let connstring = match connstring {
        Some(c) => c,
        None => env_conn.ok_or(
            "no connection string given (set TIBERIUS_TEST_CONNECTION_STRING or pass one)",
        )?,
    };

    if connstring.trim().is_empty() {
        return Err("connection string is empty".to_string());
    }

    if force_integrated && sql_auth.is_some() {
        return Err("--integrated and --sql-auth are mutually exclusive".to_string());
    }

    // Resolve an unnamed pipe request now, while the connection string is
    // at hand.
    let transport = match transport {
        Transport::Pipe { name: None } => Transport::Pipe {
            name: Some(derive_pipe_name(&connstring)),
        },
        t => t,
    };

    Ok(Options {
        connstring,
        force_integrated,
        sql_auth,
        trust_cert,
        skip_bulk,
        rows,
        latency_samples,
        transport,
    })
}

fn parse_args() -> Result<Options, String> {
    parse_args_from(
        std::env::args().skip(1),
        std::env::var("TIBERIUS_TEST_CONNECTION_STRING").ok(),
    )
}

// ---------------------------------------------------------------------------
// Connection helpers
// ---------------------------------------------------------------------------

async fn connect_any(config: Config, transport: &Transport) -> tiberius::Result<Conn> {
    match transport {
        Transport::Tcp => {
            let tcp = TcpStream::connect(config.get_addr()).await?;
            tcp.set_nodelay(true)?;
            Client::connect(config, AnyStream::Tcp(tcp).compat_write()).await
        }
        #[cfg(windows)]
        Transport::Pipe { name } => {
            let name = name.as_deref().unwrap_or(DEFAULT_PIPE);
            let pipe = ClientOptions::new().open(name)?;
            Client::connect(config, AnyStream::Pipe(pipe).compat_write()).await
        }
        #[cfg(not(windows))]
        Transport::Pipe { .. } => {
            unreachable!("--pipe is rejected at parse time on non-Windows")
        }
    }
}

fn transport_desc(transport: &Transport, addr: &str) -> String {
    match transport {
        Transport::Tcp => format!("tcp://{addr}"),
        Transport::Pipe { name } => format!("pipe://{}", name.as_deref().unwrap_or("?")),
    }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

#[tokio::main]
async fn main() {
    let options = match parse_args() {
        Ok(o) => o,
        Err(msg) => {
            eprintln!("{msg}\n\n{}", usage());
            std::process::exit(1);
        }
    };

    match run(options).await {
        Ok(all_passed) => std::process::exit(if all_passed { 0 } else { 1 }),
        Err(e) => {
            eprintln!("spike aborted: {e}");
            std::process::exit(1);
        }
    }
}

async fn run(options: Options) -> tiberius::Result<bool> {
    let mut checks: Vec<Check> = Vec::new();
    let mut server_version = String::new();

    println!("# M0 driver spike\n");

    // ---- 1. Parse the connection string ----------------------------------
    let base = match Config::from_ado_string(&options.connstring) {
        Ok(c) => c,
        Err(e) => {
            checks.push(Check {
                name: "parse connection string".into(),
                status: Status::Fail,
                detail: e.to_string(),
            });
            print_summary(&checks, &server_version);
            return Ok(false);
        }
    };
    let db = ado_value(&options.connstring, "database").unwrap_or_else(|| "?".into());
    let target = format!(
        "{} (db: {db}) via {}",
        base.get_addr(),
        transport_desc(&options.transport, &base.get_addr())
    );
    println!("target: {target}");
    checks.push(Check {
        name: "parse connection string".into(),
        status: Status::Pass,
        detail: format!("addr={}", base.get_addr()),
    });

    // ---- 2. Auth matrix ---------------------------------------------------
    enum Variant {
        AsProvided,
        Sql(String, String),
        Integrated,
    }
    let mut variants: Vec<Variant> = Vec::new();
    if options.force_integrated {
        // `--integrated` forces SSPI only — no fallback variants.
        variants.push(Variant::Integrated);
    } else {
        match &options.sql_auth {
            Some((u, p)) => variants.push(Variant::Sql(u.clone(), p.clone())),
            None => variants.push(Variant::AsProvided),
        }
        // Always also try integrated auth, to validate both paths locally.
        variants.push(Variant::Integrated);
    }

    let mut working: Option<Conn> = None;
    let mut auth_any_ok = false;

    for variant in &variants {
        let name = match variant {
            Variant::AsProvided => "as-provided",
            Variant::Sql(_, _) => "sql-auth",
            Variant::Integrated => "integrated",
        };

        let mut config = Config::from_ado_string(&options.connstring)?;
        // Wait indefinitely for command responses. Under OS memory pressure,
        // SQL Server can stall memory grants for minutes (see
        // docs/spike-results.md), and once a command times out the connection
        // is left mid-response and out of sync anyway (tiberius 0.13 doc for
        // `Config::command_timeout`), so a bounded timeout here would only
        // turn slow successes into failures. The connect phase keeps its own
        // `CONNECT_TIMEOUT` bound. Make this per-connection configurable in
        // M1/M3 (with pool-level connection discard on timeout).
        config.command_timeout(None);
        match variant {
            Variant::AsProvided => {}
            Variant::Sql(u, p) => config.authentication(AuthMethod::sql_server(u, p)),
            Variant::Integrated => config.authentication(AuthMethod::Integrated),
        }
        if options.trust_cert {
            // Self-signed certificates (local Express installs) fail strict
            // validation; this flag accepts them for the whole run.
            config.trust_cert();
        }

        println!("\n## auth: {name}");
        let mut client =
            match tokio::time::timeout(CONNECT_TIMEOUT, connect_any(config, &options.transport))
                .await
            {
                Err(_) => {
                    checks.push(Check {
                        name: format!("auth[{name}] connect"),
                        status: Status::Fail,
                        detail: format!("timed out after {}s", CONNECT_TIMEOUT.as_secs()),
                    });
                    continue;
                }
                Ok(Err(e)) => {
                    checks.push(Check {
                        name: format!("auth[{name}] connect"),
                        status: Status::Fail,
                        detail: e.to_string(),
                    });
                    continue;
                }
                Ok(Ok(c)) => c,
            };

        // Server version + latency on this connection.
        let version_rows = client
            .query("SELECT @@VERSION", &[])
            .await?
            .into_first_result()
            .await?;
        let version_str: Option<&str> = version_rows.first().and_then(|r| r.get(0));
        let version = version_str.unwrap_or("?").to_string();
        if server_version.is_empty() {
            server_version = version.lines().next().unwrap_or("?").to_string();
        }

        let mut latencies: Vec<Duration> = Vec::new();
        if options.latency_samples > 0 {
            for _ in 0..options.latency_samples {
                let t0 = Instant::now();
                let _ = client
                    .query("SELECT 1", &[])
                    .await?
                    .into_first_result()
                    .await?;
                latencies.push(t0.elapsed());
            }
        }
        let lat_detail = if latencies.is_empty() {
            format!("version={server_version}")
        } else {
            let min = latencies.iter().min().copied().unwrap_or_default();
            let max = latencies.iter().max().copied().unwrap_or_default();
            let avg = latencies.iter().sum::<Duration>() / latencies.len() as u32;
            format!(
                "version={server_version} | latency n={} min={:.3}ms avg={:.3}ms max={:.3}ms",
                latencies.len(),
                ms(min),
                ms(avg),
                ms(max)
            )
        };
        println!("{lat_detail}");

        if working.is_none() {
            working = Some(client);
        } else {
            drop(client);
        }
        auth_any_ok = true;
        checks.push(Check {
            name: format!("auth[{name}]"),
            status: Status::Pass,
            detail: lat_detail,
        });
    }

    // ---- 3. TLS check ------------------------------------------------------
    tls_check(&options, &mut checks).await?;

    // ---- 4. Functional tests on the working connection ---------------------
    let Some(mut client) = working.take() else {
        checks.push(Check {
            name: "functional tests".into(),
            status: Status::Fail,
            detail: "no auth variant succeeded; skipped all functional tests".into(),
        });
        print_summary(&checks, &server_version);
        return Ok(false);
    };

    multi_result_batch(&mut client, &mut checks).await?;
    go_split_script(&mut client, &mut checks).await?;
    temp_table_scope(&mut client, &mut checks).await?;
    type_roundtrip(&mut client, &mut checks).await?;
    large_fetch(&mut client, &mut checks, options.rows).await?;
    if options.skip_bulk {
        checks.push(Check {
            name: "bulk insert".into(),
            status: Status::Skip,
            detail: "--skip-bulk".into(),
        });
    } else {
        bulk_insert_benchmark(&mut client, &mut checks).await?;
    }

    print_summary(&checks, &server_version);

    // Mandatory: at least one auth variant works AND every non-auth check
    // passed (Warn/Skip do not fail the gate; failing auth variants are
    // reported but do not block).
    let all_functional_ok = checks
        .iter()
        .filter(|c| !c.name.starts_with("auth["))
        .all(|c| !matches!(c.status, Status::Fail));
    Ok(auth_any_ok && all_functional_ok)
}

// ---------------------------------------------------------------------------
// TLS
// ---------------------------------------------------------------------------

async fn tls_check(options: &Options, checks: &mut Vec<Check>) -> tiberius::Result<()> {
    println!("\n## tls");
    let mut config = Config::from_ado_string(&options.connstring)?;
    config.encryption(EncryptionLevel::Required);
    config.trust_cert();
    // Indefinite command responses for the same reason as the auth matrix.
    config.command_timeout(None);

    match tokio::time::timeout(CONNECT_TIMEOUT, connect_any(config, &options.transport)).await {
        Err(_) => checks.push(Check {
            name: "tls (Required + trust_cert)".into(),
            status: Status::Warn,
            detail: "timed out".into(),
        }),
        Ok(Err(e)) => checks.push(Check {
            name: "tls (Required + trust_cert)".into(),
            status: Status::Warn,
            detail: format!("connect failed: {e} — server may not support encryption"),
        }),
        Ok(Ok(_)) => checks.push(Check {
            name: "tls (Required + trust_cert)".into(),
            status: Status::Pass,
            detail: "encrypted connection established; cert-override options: \
                     trust_cert / trust_cert_ca / trust_cert_ca_bundle"
                .into(),
        }),
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Multi-result-set batch (sequential; tiberius has no MARS config knob)
// ---------------------------------------------------------------------------

async fn multi_result_batch(client: &mut Conn, checks: &mut Vec<Check>) -> tiberius::Result<()> {
    println!("\n## multi-result batch");
    let sql = "SELECT 1 AS one; SELECT 2 AS two, 3 AS three; SELECT N'four' AS four;";
    let t0 = Instant::now();
    let sets = client.query(sql, &[]).await?.into_results().await?;
    let elapsed = t0.elapsed();

    // NOTE: tiberius 0.13 `Row::get` takes two generic args (`R`, `I`), so
    // partial turbofish like `get::<i32>(0)` does not compile; use typed
    // bindings and let inference pick `I: QueryIdx` (usize/&str).
    let ok = if sets.len() == 3 && sets.iter().all(|s| s.len() == 1) {
        let v0: Option<i32> = sets[0][0].get(0);
        let v1: Option<i32> = sets[1][0].get(0);
        let v2: Option<&str> = sets[2][0].get(0);
        v0 == Some(1) && v1 == Some(2) && v2 == Some("four")
    } else {
        false
    };

    let detail = format!(
        "result_sets={} rows_per_set={:?} values_ok={} elapsed={:.1}ms",
        sets.len(),
        sets.iter().map(|s| s.len()).collect::<Vec<_>>(),
        ok,
        ms(elapsed)
    );
    println!("{detail}");
    checks.push(Check {
        name: "multi-result batch (no MARS knob)".into(),
        status: if ok { Status::Pass } else { Status::Fail },
        detail,
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// GO-split script (the M3 execution model: client-side split, sequential run)
// ---------------------------------------------------------------------------

/// Naive SSMS-style `GO` splitter: a line whose trimmed content equals `go`
/// (case-insensitive) ends the current batch. Limitation (documented): `GO`
/// inside a multi-line string literal or after a comment marker on the same
/// line is not detected — the M3 editor will use a real tokenizer for that.
///
/// EOL contract: every emitted batch is newline-terminated. CRLF is preserved
/// verbatim; a final line with no terminator gets `\n` appended so all
/// batches share one shape.
fn split_go(script: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    // NOTE: `str::lines()` strips a trailing `\r`, which would silently
    // normalize CRLF scripts to LF. Split on `\n` and handle the `\r`
    // explicitly so the original EOL is preserved in each batch.
    // A script ending in '\n' yields a trailing "" artifact from split;
    // it is not a real line, so skip it (otherwise it appends a stray
    // newline to the final batch).
    let mut lines = script.split('\n').peekable();
    while let Some(line) = lines.next() {
        if line.is_empty() && lines.peek().is_none() {
            break;
        }
        let (content, eol) = match line.strip_suffix('\r') {
            Some(c) => (c, "\r\n"),
            None => (line, "\n"),
        };
        if content.trim().eq_ignore_ascii_case("go") {
            if !cur.trim().is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push_str(content);
            cur.push_str(eol);
        }
    }
    if !cur.trim().is_empty() {
        out.push(cur);
    }
    out
}

async fn go_split_script(client: &mut Conn, checks: &mut Vec<Check>) -> tiberius::Result<()> {
    println!("\n## GO-split script");
    let script = "SELECT 1 AS batch_one\nGO\nSELECT 2 AS batch_two\nGO\nSELECT 3 AS batch_three\n";
    let batches = split_go(script);

    let t0 = Instant::now();
    let mut total_sets = 0usize;
    let mut ok = batches.len() == 3;
    for (i, batch) in batches.iter().enumerate() {
        let sets = client
            .query(batch.as_str(), &[])
            .await?
            .into_results()
            .await?;
        total_sets += sets.len();
        if sets.len() != 1 || sets[0].is_empty() {
            ok = false;
        } else {
            let v: Option<i32> = sets[0][0].get(0);
            if v != Some(i as i32 + 1) {
                ok = false;
            }
        }
    }
    let elapsed = t0.elapsed();
    let detail = format!(
        "batches={} total_result_sets={} values_ok={} elapsed={:.1}ms",
        batches.len(),
        total_sets,
        ok,
        ms(elapsed)
    );
    println!("{detail}");
    checks.push(Check {
        name: "GO-split sequential batches".into(),
        status: if ok && total_sets == 3 {
            Status::Pass
        } else {
            Status::Fail
        },
        detail,
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Temp table scope (RPC vs plain batch)
// ---------------------------------------------------------------------------

/// Pins down the SQL Server scoping rule that shapes Navicator's execution
/// model: local temp tables created inside dynamic SQL (sp_executesql-style
/// RPC — what tiberius `query`/`execute` send) are dropped when that call
/// returns, while tables created in a plain batch (`simple_query`) are
/// session-scoped and survive across calls.
async fn temp_table_scope(client: &mut Conn, checks: &mut Vec<Check>) -> tiberius::Result<()> {
    println!("\n## temp table scope");

    // 1. Plain batch: session-scoped, visible to later RPC queries.
    client
        .simple_query("CREATE TABLE #scope_batch (x INT); INSERT INTO #scope_batch VALUES (1);")
        .await?
        .into_results()
        .await?;
    let visible: Option<i32> = client
        .query("SELECT COUNT(*) FROM #scope_batch", &[])
        .await?
        .into_first_result()
        .await?
        .first()
        .and_then(|r| r.get(0));

    // 2. RPC: scoped to the call — gone by the next statement.
    client
        .execute("CREATE TABLE #scope_rpc (x INT);", &[])
        .await?;
    let rpc_oid: Option<i32> = client
        .query("SELECT OBJECT_ID('tempdb..#scope_rpc') AS oid", &[])
        .await?
        .into_first_result()
        .await?
        .first()
        .and_then(|r| r.get(0));

    // Cleanup (the session-scoped table would die with the connection anyway).
    client
        .simple_query("DROP TABLE #scope_batch;")
        .await?
        .into_results()
        .await?;

    let ok = visible == Some(1) && rpc_oid.is_none();
    let detail = format!(
        "batch-created visible via RPC: {:?} | rpc-created oid after call: {:?} (None = dropped)",
        visible, rpc_oid
    );
    println!("{detail}");
    checks.push(Check {
        name: "temp table scope".into(),
        status: if ok { Status::Pass } else { Status::Fail },
        detail,
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Type round-trips
// ---------------------------------------------------------------------------

async fn type_roundtrip(client: &mut Conn, checks: &mut Vec<Check>) -> tiberius::Result<()> {
    println!("\n## type round-trips");

    // NOTE: create+insert go through `simple_query` (a plain SQL batch), NOT
    // `execute`/`query` (RPC). tiberius routes query/execute through an
    // sp_executesql-style RPC, and SQL Server scopes local temp tables
    // created inside dynamic SQL to that call — the table is dropped when
    // sp_executesql returns. Plain batches keep the table session-scoped, so
    // subsequent RPC queries can still see it (verified below).
    client
        .simple_query(
            r#"
            CREATE TABLE #types (
                c_bit          BIT,
                c_tinyint      TINYINT,
                c_smallint     SMALLINT,
                c_int          INT,
                c_bigint       BIGINT,
                c_smallmoney   SMALLMONEY,
                c_money        MONEY,
                c_decimal      DECIMAL(18, 4),
                c_float        FLOAT,
                c_real         REAL,
                c_datetime     DATETIME,
                c_datetime2    DATETIME2(3),
                c_date         DATE,
                c_time         TIME(3),
                c_guid         UNIQUEIDENTIFIER,
                c_varchar      VARCHAR(100),
                c_nvarchar     NVARCHAR(4000),
                c_nvarchar_max NVARCHAR(MAX),
                c_varbinary    VARBINARY(100),
                c_xml          XML
            );
            INSERT INTO #types VALUES (
                1, 255, 32767, 2147483647, 9223372036854775807,
                123.45, 123456.78, 123456789.8765,
                3.14159, 1.5,
                '2024-01-15T10:30:00', '2024-01-15T10:30:00.123', '2024-01-15', '10:30:00.123',
                'f47ac10b-58cc-4372-a567-0e02b2c3d479',
                'varchar-test', N'unicode-äöü-テスト',
                -- REPLICATE over a <=4000-char literal caps the result at
                -- 4000 chars (nvarchar's max non-MAX length); the CAST to
                -- NVARCHAR(MAX) is required to actually store 50000. Verified:
                -- LEN(REPLICATE(N'x', 50000)) = 4000, but
                -- LEN(REPLICATE(CAST(N'x' AS NVARCHAR(MAX)), 50000)) = 50000.
                REPLICATE(CAST(N'x' AS NVARCHAR(MAX)), 50000),
                0xDEADBEEF,
                N'<root><item>42</item></root>'
            );
            "#,
        )
        .await?
        .into_results()
        .await?;

    let rows = client
        .query("SELECT * FROM #types", &[])
        .await?
        .into_first_result()
        .await?;
    let Some(row) = rows.first() else {
        checks.push(Check {
            name: "type round-trips".into(),
            status: Status::Fail,
            detail: "no row returned".into(),
        });
        return Ok(());
    };

    // Build a name -> index map for assertions.
    let mut idx: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for (i, (col, _)) in row.cells().enumerate() {
        idx.insert(col.name(), i);
    }

    // Print every column: name -> ColumnData variant -> truncated value.
    for (i, (col, data)) in row.cells().enumerate() {
        let rendered = format!("{:?}", data);
        let truncated: String = rendered.chars().take(90).collect();
        let ellipsis = if rendered.chars().count() > 90 {
            "…"
        } else {
            ""
        };
        println!("  [{i}] {}: {}{}", col.name(), truncated, ellipsis);
    }

    // Client-side assertions.
    let mut client_ok = true;
    let mut client_notes: Vec<&str> = Vec::new();

    let v_bit: Option<bool> = row.get(idx["c_bit"]);
    let v_int: Option<i32> = row.get(idx["c_int"]);
    let v_bigint: Option<i64> = row.get(idx["c_bigint"]);
    let expected_guid: Uuid = "f47ac10b-58cc-4372-a567-0e02b2c3d479".parse().unwrap();
    let v_guid: Option<Uuid> = row.get(idx["c_guid"]);
    let v_varchar: Option<&str> = row.get(idx["c_varchar"]);
    let v_nvarchar: Option<&str> = row.get(idx["c_nvarchar"]);
    let v_nvarchar_max: Option<&str> = row.get(idx["c_nvarchar_max"]);

    if v_bit != Some(true) {
        client_ok = false;
        client_notes.push("bit");
    }
    if v_int != Some(2147483647) {
        client_ok = false;
        client_notes.push("int");
    }
    if v_bigint != Some(9223372036854775807) {
        client_ok = false;
        client_notes.push("bigint");
    }
    if v_guid != Some(expected_guid) {
        client_ok = false;
        client_notes.push("guid");
    }
    if v_varchar != Some("varchar-test") {
        client_ok = false;
        client_notes.push("varchar");
    }
    if v_nvarchar != Some("unicode-äöü-テスト") {
        client_ok = false;
        client_notes.push("nvarchar");
    }
    // NVARCHAR(MAX): verify length and content. On mismatch, print the
    // received length so truncation vs. corruption is distinguishable.
    match v_nvarchar_max {
        Some(s) if s.len() == 50000 && s.chars().all(|c| c == 'x') => {}
        _ => {
            client_ok = false;
            client_notes.push("nvarchar_max");
            match v_nvarchar_max {
                Some(s) => println!(
                    "  [diag] c_nvarchar_max received len={} expected=50000 all_x={}",
                    s.len(),
                    s.chars().all(|c| c == 'x')
                ),
                None => println!("  [diag] c_nvarchar_max received None"),
            }
        }
    }

    // Server-side equality check (the single row must satisfy every predicate).
    let verify = client
        .query(
            r#"
            SELECT COUNT(*) FROM #types
            WHERE c_bit = 1 AND c_tinyint = 255 AND c_smallint = 32767
              AND c_int = 2147483647 AND c_bigint = 9223372036854775807
              AND c_smallmoney = 123.45 AND c_money = 123456.78
              AND c_decimal = 123456789.8765 AND c_float = 3.14159 AND c_real = 1.5
              AND c_datetime = '2024-01-15T10:30:00'
              AND c_datetime2 = '2024-01-15T10:30:00.123'
              AND c_date = '2024-01-15' AND c_time = '10:30:00.123'
              AND c_guid = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
              AND c_varchar = 'varchar-test' AND c_nvarchar = N'unicode-äöü-テスト'
              -- Same CAST as the insert: without it both sides truncate to
              -- 4000 chars and the comparison passes even if the column is
              -- wrong, masking the truncation.
              AND c_nvarchar_max = REPLICATE(CAST(N'x' AS NVARCHAR(MAX)), 50000)
              AND c_varbinary = 0xDEADBEEF
              AND CAST(c_xml AS NVARCHAR(MAX)) = N'<root><item>42</item></root>'
            "#,
            &[],
        )
        .await?
        .into_first_result()
        .await?;
    // COUNT(*) returns INT (I32 token); reading it as i64 panics because
    // FromSql<i64> only accepts I64.
    let server_count: Option<i32> = verify.first().and_then(|r| r.get(0));
    let server_ok = server_count == Some(1);

    let detail = format!(
        "client_side_ok={} ({}) server_side_ok={} columns={}",
        client_ok,
        if client_notes.is_empty() {
            "all matched".to_string()
        } else {
            client_notes.join(", ")
        },
        server_ok,
        idx.len()
    );
    println!("{detail}");
    checks.push(Check {
        name: "type round-trips".into(),
        status: if client_ok && server_ok {
            Status::Pass
        } else {
            Status::Fail
        },
        detail,
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Large fetch + pagination timing
// ---------------------------------------------------------------------------

async fn large_fetch(
    client: &mut Conn,
    checks: &mut Vec<Check>,
    rows: usize,
) -> tiberius::Result<()> {
    println!("\n## large fetch ({rows} rows)");

    let t_create = Instant::now();
    // NOTE: plain batch (`simple_query`), not `execute` — see the type
    // round-trip note: RPC-created local temp tables do not survive across
    // calls, and the INSERT below is a separate call.
    client
        .simple_query(
            r#"
            CREATE TABLE #big (
                id     BIGINT PRIMARY KEY,
                name   NVARCHAR(100),
                amount MONEY,
                note   NVARCHAR(200)
            );
            "#,
        )
        .await?
        .into_results()
        .await?;
    println!("  create #big: {:.1}ms", ms(t_create.elapsed()));

    // The row count is inlined instead of bound via @P1: simple_query takes
    // no parameters. `rows` is a parsed usize (1..=100000), so formatting
    // it directly is injection-safe.
    // Sort-free generator: id is a base-10 digit combination over five 10-row
    // VALUES CROSS JOINs, so every row is unique without a sort or window
    // function. Measured on the dev box, the ROW_NUMBER() shape stalled for
    // 380s+ on RESOURCE_SEMAPHORE memory grants under OS memory pressure,
    // while this shape inserts 100k rows in ~0.4s (server was on SQL Server
    // 2025 Express; see docs/spike-results.md for the full finding).
    let insert_sql = format!(
        r#"
        INSERT INTO #big (id, name, amount, note)
        SELECT TOP ({rows})
               a.i + b.i * 10 + c.i * 100 + d.i * 1000 + e.i * 10000,
               CONCAT(N'row-', a.i + b.i * 10 + c.i * 100 + d.i * 1000 + e.i * 10000),
               CAST((a.i + b.i * 10 + c.i * 100 + d.i * 1000 + e.i * 10000) % 997 AS MONEY),
               REPLICATE(N'y', 120)
        FROM (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) AS a(i)
        CROSS JOIN (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) AS b(i)
        CROSS JOIN (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) AS c(i)
        CROSS JOIN (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) AS d(i)
        CROSS JOIN (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) AS e(i)
        "#
    );
    let t_insert = Instant::now();
    client
        .simple_query(insert_sql)
        .await?
        .into_results()
        .await?;
    let insert_elapsed = t_insert.elapsed();
    println!(
        "  insert {rows} rows: {:.1}ms ({:.0} rows/s)",
        ms(insert_elapsed),
        rows as f64 / insert_elapsed.as_secs_f64().max(1e-9)
    );

    // -- full streaming fetch ------------------------------------------------
    let t0 = Instant::now();
    let mut stream = client
        .query("SELECT id, name, amount, note FROM #big ORDER BY id", &[])
        .await?
        .into_row_stream();
    let mut count = 0u64;
    while let Some(row) = stream.next().await {
        let row = row?;
        // Touch every column so FromSql cost is included.
        let v0: Option<i64> = row.get(0);
        let v1: Option<&str> = row.get(1);
        let v2: Option<f64> = row.get(2);
        let v3: Option<&str> = row.get(3);
        let _ = (v0, v1, v2, v3);
        count += 1;
    }
    drop(stream);
    let full_elapsed = t0.elapsed();
    let full_detail = format!(
        "full streaming fetch: rows={count} elapsed={:.1}ms ({:.0} rows/s)",
        ms(full_elapsed),
        count as f64 / full_elapsed.as_secs_f64().max(1e-9)
    );
    println!("{full_detail}");
    checks.push(Check {
        name: "large fetch (streaming)".into(),
        status: if count == rows as u64 {
            Status::Pass
        } else {
            Status::Fail
        },
        detail: full_detail,
    });

    // -- OFFSET pagination ----------------------------------------------------
    const PAGE: i64 = 10_000;
    // NOTE: `i64::div_ceil` is still unstable (`int_roundings`); compute
    // the ceiling manually. `rows >= 1` and `PAGE > 0`, so no overflow.
    let total = rows as i64;
    let pages = (total + PAGE - 1) / PAGE;
    let mut offset_times: Vec<Duration> = Vec::new();
    for page in 0..pages {
        let offset = page * PAGE;
        let size = PAGE;
        let t0 = Instant::now();
        let fetched = client
            .query(
                "SELECT id, name, amount, note FROM #big ORDER BY id \
                 OFFSET @P1 ROWS FETCH NEXT @P2 ROWS ONLY",
                &[&offset, &size],
            )
            .await?
            .into_first_result()
            .await?;
        offset_times.push(t0.elapsed());
        let expected = PAGE.min(total - offset);
        debug_assert_eq!(fetched.len() as i64, expected);
    }
    let offset_detail = format!(
        "OFFSET pagination: pages={} min={:.1}ms avg={:.1}ms max={:.1}ms",
        offset_times.len(),
        ms(min_dur(&offset_times)),
        ms(avg_dur(&offset_times)),
        ms(max_dur(&offset_times))
    );
    println!("{offset_detail}");
    checks.push(Check {
        name: "OFFSET pagination (<300ms/page)".into(),
        status: if offset_times.iter().all(|d| *d < Duration::from_millis(300)) {
            Status::Pass
        } else {
            Status::Warn
        },
        detail: offset_detail,
    });

    // -- keyset pagination ----------------------------------------------------
    let mut keyset_times: Vec<Duration> = Vec::new();
    let mut last_id: i64 = -1;
    for _ in 0..pages {
        let size = PAGE;
        let t0 = Instant::now();
        let fetched = client
            .query(
                // NOTE: `OFFSET 0 ROWS` is required before a parameterized
                // `FETCH NEXT`: T-SQL only accepts a literal row count without
                // an OFFSET clause — `FETCH NEXT @P ROWS ONLY` alone fails with
                // error 153 ("Invalid usage of the option NEXT in the FETCH
                // statement"), verified against SQL Server 2025.
                "SELECT id, name, amount, note FROM #big \
                 WHERE id > @P1 ORDER BY id OFFSET 0 ROWS \
                 FETCH NEXT @P2 ROWS ONLY",
                &[&last_id, &size],
            )
            .await?
            .into_first_result()
            .await?;
        keyset_times.push(t0.elapsed());
        if let Some(last) = fetched.last() {
            let v: Option<i64> = last.get(0);
            last_id = v.unwrap_or(last_id);
        }
    }
    let keyset_detail = format!(
        "keyset pagination: pages={} min={:.1}ms avg={:.1}ms max={:.1}ms",
        keyset_times.len(),
        ms(min_dur(&keyset_times)),
        ms(avg_dur(&keyset_times)),
        ms(max_dur(&keyset_times))
    );
    println!("{keyset_detail}");
    checks.push(Check {
        name: "keyset pagination (<300ms/page)".into(),
        status: if keyset_times.iter().all(|d| *d < Duration::from_millis(300)) {
            Status::Pass
        } else {
            Status::Warn
        },
        detail: keyset_detail,
    });

    Ok(())
}

// ---------------------------------------------------------------------------
// Bulk insert benchmark: native bulk copy vs chunked parameterized inserts
// ---------------------------------------------------------------------------

async fn bulk_insert_benchmark(client: &mut Conn, checks: &mut Vec<Check>) -> tiberius::Result<()> {
    println!("\n## bulk insert");
    const N: i64 = 10_000;

    // NOTE: plain batch (`simple_query`), not `execute` — RPC-created local
    // temp tables are dropped when the call returns (see temp_table_scope),
    // and every subsequent call below references #bulk.
    client
        .simple_query(
            r#"
            CREATE TABLE #bulk (
                id     BIGINT PRIMARY KEY,
                name   NVARCHAR(100),
                amount MONEY,
                note   NVARCHAR(200)
            );
            "#,
        )
        .await?
        .into_results()
        .await?;

    // -- native bulk copy ----------------------------------------------------
    let t0 = Instant::now();
    {
        let mut req = client.bulk_insert("#bulk").await?;
        for i in 0..N {
            let mut row = TokenRow::with_capacity(4);
            row.push(ColumnData::I64(Some(i)));
            row.push(ColumnData::String(Some(Cow::Borrowed("bulk-row"))));
            row.push(ColumnData::F64(Some(i as f64 * 1.5)));
            row.push(ColumnData::String(Some(Cow::Borrowed("n"))));
            req.send(row).await?;
        }
        let res = req.finalize().await?;
        debug_assert_eq!(res.total(), N as u64);
    }
    let native_elapsed = t0.elapsed();
    let native_detail = format!(
        "native bulk_insert: rows={N} elapsed={:.1}ms ({:.0} rows/s)",
        ms(native_elapsed),
        N as f64 / native_elapsed.as_secs_f64().max(1e-9)
    );
    println!("{native_detail}");

    let count = client
        .query("SELECT COUNT(*) FROM #bulk", &[])
        .await?
        .into_first_result()
        .await?;
    // COUNT(*) returns INT (I32); see the note in type_roundtrip.
    let native_count: Option<i32> = count.first().and_then(|r| r.get(0));
    let native_count_ok = native_count == Some(N as i32);
    checks.push(Check {
        name: "native bulk_insert".into(),
        status: if native_count_ok {
            Status::Pass
        } else {
            Status::Fail
        },
        detail: format!("{native_detail} | count_ok={native_count_ok}"),
    });

    // -- chunked parameterized inserts (fallback path) -----------------------
    client.execute("TRUNCATE TABLE #bulk", &[]).await?;

    // NOTE: tiberius generates `impl ToSql for T` (by value) — NOT for `&T` —
    // so parameters are references to by-value locals (`&i64` coerces to
    // `&dyn ToSql` via unsizing because `i64: ToSql`). The value vectors
    // outlive `params` so the borrows stay valid (E0597 otherwise).
    const CHUNK: usize = 500;
    let t0 = Instant::now();
    let mut inserted = 0i64;
    for chunk_start in (0..N).step_by(CHUNK) {
        let chunk_end = (chunk_start + CHUNK as i64).min(N);
        let n = (chunk_end - chunk_start) as usize;
        let ids: Vec<i64> = (chunk_start..chunk_end).collect();
        let names: Vec<Cow<'static, str>> = vec![Cow::Borrowed("bulk-row"); n];
        let amounts: Vec<f64> = (chunk_start..chunk_end).map(|i| i as f64 * 1.5).collect();
        let notes: Vec<Cow<'static, str>> = vec![Cow::Borrowed("n"); n];
        let mut params: Vec<&dyn ToSql> = Vec::with_capacity(n * 4);
        for r in 0..n {
            params.push(&ids[r]);
            params.push(&names[r]);
            params.push(&amounts[r]);
            params.push(&notes[r]);
        }
        let mut sql = String::from("INSERT INTO #bulk (id, name, amount, note) VALUES ");
        for r in 0..n {
            if r > 0 {
                sql.push(',');
            }
            let base = r * 4;
            sql.push_str(&format!(
                "(@P{}, @P{}, @P{}, @P{})",
                base + 1,
                base + 2,
                base + 3,
                base + 4
            ));
        }
        let res = client.execute(sql.as_str(), &params).await?;
        inserted += res.total() as i64;
    }
    let chunked_elapsed = t0.elapsed();
    let chunked_detail = format!(
        "chunked parameterized ({CHUNK} rows/stmt): rows={inserted} elapsed={:.1}ms ({:.0} rows/s)",
        ms(chunked_elapsed),
        inserted as f64 / chunked_elapsed.as_secs_f64().max(1e-9)
    );
    println!("{chunked_detail}");

    let speedup = chunked_elapsed.as_secs_f64() / native_elapsed.as_secs_f64().max(1e-9);
    checks.push(Check {
        name: "chunked parameterized inserts".into(),
        status: Status::Pass,
        detail: format!(
            "{chunked_detail} | native is {speedup:.1}x faster — recommend native bulk copy for M4/M6"
        ),
    });

    Ok(())
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

fn print_summary(checks: &[Check], server_version: &str) {
    println!("\n---");
    println!("# Summary");
    if !server_version.is_empty() {
        println!("\nserver: {server_version}");
    }
    println!("\n| check | status | detail |");
    println!("|---|---|---|");
    for c in checks {
        println!(
            "| {} | {} | {} |",
            c.name,
            c.status.label(),
            c.detail.replace('|', "\\|")
        );
    }
    let fails = checks.iter().filter(|c| c.status == Status::Fail).count();
    println!(
        "\n**Verdict: {}** ({} checks, {fails} failed)",
        if fails == 0 { "PASS" } else { "FAIL" },
        checks.len()
    );
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn min_dur(v: &[Duration]) -> Duration {
    v.iter().copied().min().unwrap_or_default()
}

fn max_dur(v: &[Duration]) -> Duration {
    v.iter().copied().max().unwrap_or_default()
}

fn avg_dur(v: &[Duration]) -> Duration {
    if v.is_empty() {
        return Duration::ZERO;
    }
    v.iter().sum::<Duration>() / v.len() as u32
}

// ---------------------------------------------------------------------------
// Unit tests (adversarial edge cases; no server required)
//
// Run with:  cargo test --example spike
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    // -- ado_value -----------------------------------------------------------

    #[test]
    fn ado_value_basic() {
        assert_eq!(
            ado_value("database=master", "database"),
            Some("master".into())
        );
    }

    #[test]
    fn ado_value_case_insensitive_and_trimmed() {
        assert_eq!(
            ado_value(" DATABASE = master ", "database"),
            Some("master".into())
        );
        assert_eq!(
            ado_value("Server=LOC;Database=Db", "database"),
            Some("Db".into())
        );
    }

    #[test]
    fn ado_value_value_containing_equals() {
        // split_once takes the first '=' only.
        assert_eq!(ado_value("password=a=b", "password"), Some("a=b".into()));
    }

    #[test]
    fn ado_value_missing_key_and_empty_string() {
        assert_eq!(ado_value("database=master", "user"), None);
        assert_eq!(ado_value("", "database"), None);
        assert_eq!(ado_value(";;;", "database"), None);
    }

    #[test]
    fn ado_value_instance_key_no_false_positive() {
        // "instance name" must not be matched by the "instance" key.
        assert_eq!(ado_value("instance name=SQLEXPRESS", "instance"), None);
        assert_eq!(ado_value("instance=SQLEXPRESS", "instance name"), None);
        assert_eq!(
            ado_value("instance name=SQLEXPRESS", "instance name"),
            Some("SQLEXPRESS".into())
        );
    }

    #[test]
    fn ado_value_known_limitation_quoted_value() {
        // Documented limitation: naive `;` split does not honour ADO quoting.
        // Only used for display + pipe derivation; tiberius parses authoritatively.
        assert_eq!(
            ado_value(r#"password="a;b""#, "password"),
            Some("\"a".into())
        );
    }

    // -- derive_pipe_name ------------------------------------------------------

    #[test]
    fn pipe_name_default_instance() {
        assert_eq!(derive_pipe_name(""), DEFAULT_PIPE);
        assert_eq!(derive_pipe_name("server=localhost"), DEFAULT_PIPE);
        assert_eq!(derive_pipe_name("server=tcp:localhost,1433"), DEFAULT_PIPE);
    }

    #[test]
    fn pipe_name_named_instance_forms() {
        let expected = r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query".to_string();
        assert_eq!(derive_pipe_name("instance name=SQLEXPRESS"), expected);
        assert_eq!(derive_pipe_name("instance=SQLEXPRESS"), expected);
        assert_eq!(derive_pipe_name("Instance Name=SQLEXPRESS"), expected);
        assert_eq!(derive_pipe_name("server=localhost\\SQLEXPRESS"), expected);
        assert_eq!(
            derive_pipe_name("server=localhost;database=master;instance=SQLEXPRESS"),
            expected
        );
    }

    #[test]
    fn pipe_name_edge_cases() {
        // Trailing backslash with empty instance falls back to the default pipe.
        assert_eq!(derive_pipe_name("server=localhost\\"), DEFAULT_PIPE);
        // Empty instance value.
        assert_eq!(derive_pipe_name("instance name="), DEFAULT_PIPE);
        // Whitespace-only instance.
        assert_eq!(derive_pipe_name("instance name=   "), DEFAULT_PIPE);
        // Backslash followed by whitespace-only instance in server form.
        assert_eq!(derive_pipe_name("server=localhost\\   "), DEFAULT_PIPE);
    }

    #[test]
    fn pipe_name_server_form_instance_is_trimmed() {
        // `server=HOST\ INSTANCE` — the instance segment is trimmed before
        // being embedded in the pipe name.
        let expected = r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query".to_string();
        assert_eq!(derive_pipe_name("server=localhost\\ SQLEXPRESS"), expected);
        assert_eq!(derive_pipe_name("server=localhost\\SQLEXPRESS "), expected);
    }

    // -- split_go -------------------------------------------------------------

    #[test]
    fn split_go_empty_and_no_go() {
        assert_eq!(split_go(""), Vec::<String>::new());
        assert_eq!(split_go("SELECT 1"), vec!["SELECT 1\n".to_string()]);
    }

    #[test]
    fn split_go_basic_and_trailing() {
        assert_eq!(
            split_go("SELECT 1\nGO\nSELECT 2\nGO\n"),
            vec!["SELECT 1\n".to_string(), "SELECT 2\n".to_string()]
        );
        // Trailing batch without a final GO is still emitted. All batches
        // are newline-terminated (EOL contract of `split_go`), so the
        // unterminated final line gets `\n` appended.
        assert_eq!(
            split_go("SELECT 1\nGO\nSELECT 2"),
            vec!["SELECT 1\n".to_string(), "SELECT 2\n".to_string()]
        );
    }

    #[test]
    fn split_go_case_and_whitespace() {
        assert_eq!(
            split_go("SELECT 1\n  go  \nSELECT 2\n"),
            vec!["SELECT 1\n".to_string(), "SELECT 2\n".to_string()]
        );
        assert_eq!(
            split_go("SELECT 1\nGo\nSELECT 2\n"),
            vec!["SELECT 1\n".to_string(), "SELECT 2\n".to_string()]
        );
    }

    #[test]
    fn split_go_consecutive_and_lone_go() {
        // Consecutive GOs collapse; a lone GO produces nothing.
        assert_eq!(
            split_go("SELECT 1\nGO\nGO\nSELECT 2\n"),
            vec!["SELECT 1\n".to_string(), "SELECT 2\n".to_string()]
        );
        assert_eq!(split_go("GO\n"), Vec::<String>::new());
        assert_eq!(split_go("GO\nGO\n"), Vec::<String>::new());
    }

    #[test]
    fn split_go_go_inside_line_is_not_a_batch_end() {
        // Documented limitation: only whole-line GO splits.
        let out = split_go("SELECT 'GO' AS x\nGO\nSELECT 2\n");
        assert_eq!(
            out,
            vec!["SELECT 'GO' AS x\n".to_string(), "SELECT 2\n".to_string()]
        );
    }

    #[test]
    fn split_go_crlf_line_endings() {
        assert_eq!(
            split_go("SELECT 1\r\nGO\r\nSELECT 2\r\n"),
            vec!["SELECT 1\r\n".to_string(), "SELECT 2\r\n".to_string()]
        );
    }

    #[test]
    fn split_go_crlf_trailing_artifact_is_not_a_line() {
        // The "" produced by split('\n') on a CRLF-terminated script must
        // not append a stray newline to the final batch.
        assert_eq!(
            split_go("SELECT 1\r\nGO\r\nSELECT 2\r\nGO\r\n"),
            vec!["SELECT 1\r\n".to_string(), "SELECT 2\r\n".to_string()]
        );
    }

    #[test]
    fn split_go_crlf_only_and_empty() {
        // A script of nothing but CRLF yields no batches.
        assert_eq!(split_go("\r\n"), Vec::<String>::new());
        assert_eq!(split_go("\r\n\r\n"), Vec::<String>::new());
        // Empty string: split yields [""] which is the trailing artifact.
        assert_eq!(split_go(""), Vec::<String>::new());
    }

    #[test]
    fn split_go_trailing_blank_line_is_preserved() {
        // A genuinely blank line at the end of the script belongs to the
        // batch (faithful replay), so the batch keeps its trailing newline.
        assert_eq!(split_go("SELECT 1\n\n"), vec!["SELECT 1\n\n".to_string()]);
    }

    #[test]
    fn split_go_mixed_line_endings() {
        // Each line's own EOL is preserved in the batch.
        assert_eq!(
            split_go("SELECT 1\r\nGO\r\nSELECT 2\n"),
            vec!["SELECT 1\r\n".to_string(), "SELECT 2\n".to_string()]
        );
    }

    #[test]
    fn split_go_unterminated_final_line_gets_lf() {
        // Contract: batches are always newline-terminated; a final line
        // with no EOL gets `\n` appended (not `\r\n`).
        assert_eq!(
            split_go("SELECT 1\r\nGO\nSELECT 2"),
            vec!["SELECT 1\r\n".to_string(), "SELECT 2\n".to_string()]
        );
    }

    // -- stats helpers ----------------------------------------------------------

    #[test]
    fn stats_empty_slice_is_zero() {
        let empty: Vec<Duration> = Vec::new();
        assert_eq!(min_dur(&empty), Duration::ZERO);
        assert_eq!(max_dur(&empty), Duration::ZERO);
        assert_eq!(avg_dur(&empty), Duration::ZERO);
    }

    #[test]
    fn stats_single_and_multiple() {
        let one = vec![Duration::from_millis(5)];
        assert_eq!(min_dur(&one), Duration::from_millis(5));
        assert_eq!(max_dur(&one), Duration::from_millis(5));
        assert_eq!(avg_dur(&one), Duration::from_millis(5));

        let many = vec![
            Duration::from_millis(1),
            Duration::from_millis(2),
            Duration::from_millis(3),
        ];
        assert_eq!(min_dur(&many), Duration::from_millis(1));
        assert_eq!(max_dur(&many), Duration::from_millis(3));
        assert_eq!(avg_dur(&many), Duration::from_millis(2));
    }

    // -- parse_args_from --------------------------------------------------------

    #[test]
    fn parse_defaults_from_positional() {
        let o = parse_args_from(vec!["server=localhost".into()], None).unwrap();
        assert_eq!(o.connstring, "server=localhost");
        assert_eq!(o.rows, MAX_GENERATED_ROWS);
        assert_eq!(o.latency_samples, 10);
        assert_eq!(o.transport, Transport::Tcp);
        assert!(!o.force_integrated);
        assert_eq!(o.sql_auth, None);
        assert!(!o.skip_bulk);
    }

    #[test]
    fn parse_env_fallback() {
        let o = parse_args_from(Vec::<String>::new(), Some("server=localhost".into())).unwrap();
        assert_eq!(o.connstring, "server=localhost");
    }

    #[test]
    fn parse_no_connection_string_anywhere_is_error() {
        assert!(parse_args_from(Vec::<String>::new(), None).is_err());
    }

    #[test]
    fn parse_empty_connection_string_is_error() {
        assert!(parse_args_from(vec!["".into()], None).is_err());
        assert!(parse_args_from(vec!["   ".into()], None).is_err());
        assert!(parse_args_from(Vec::<String>::new(), Some("".into())).is_err());
    }

    #[test]
    fn parse_positional_after_flags() {
        let o = parse_args_from(
            vec![
                "--integrated".into(),
                "--skip-bulk".into(),
                "--rows".into(),
                "5".into(),
                "server=localhost".into(),
            ],
            None,
        )
        .unwrap();
        assert_eq!(o.connstring, "server=localhost");
        assert!(o.force_integrated);
        assert!(o.skip_bulk);
        assert_eq!(o.rows, 5);
    }

    #[test]
    fn parse_duplicate_positionals_is_error() {
        assert!(parse_args_from(vec!["a".into(), "b".into()], None).is_err());
    }

    #[test]
    fn parse_rows_boundaries() {
        let o = parse_args_from(vec!["--rows".into(), "1".into(), "cs".into()], None).unwrap();
        assert_eq!(o.rows, 1);

        // Clamped to the generator capacity, not an error.
        let o = parse_args_from(vec!["--rows".into(), "200000".into(), "cs".into()], None).unwrap();
        assert_eq!(o.rows, MAX_GENERATED_ROWS);
    }

    #[test]
    fn parse_rows_errors() {
        assert!(parse_args_from(vec!["--rows".into(), "0".into(), "cs".into()], None).is_err());
        assert!(parse_args_from(vec!["--rows".into(), "abc".into(), "cs".into()], None).is_err());
        assert!(parse_args_from(vec!["--rows".into(), "-5".into(), "cs".into()], None).is_err());
        assert!(parse_args_from(vec!["--rows".into()], None).is_err()); // missing value
    }

    #[test]
    fn parse_sql_auth() {
        let o = parse_args_from(
            vec!["--sql-auth".into(), "u".into(), "p".into(), "cs".into()],
            None,
        )
        .unwrap();
        assert_eq!(o.sql_auth, Some(("u".into(), "p".into())));

        assert!(parse_args_from(vec!["--sql-auth".into(), "u".into()], None).is_err());
        assert!(parse_args_from(vec!["--sql-auth".into()], None).is_err());
    }

    #[test]
    fn parse_trust_cert_flag() {
        let o = parse_args_from(vec!["--trust-cert".into(), "cs".into()], None).unwrap();
        assert!(o.trust_cert);

        let o = parse_args_from(vec!["cs".into()], None).unwrap();
        assert!(!o.trust_cert);
    }

    #[test]
    fn parse_integrated_and_sql_auth_conflict() {
        // `--integrated` forces SSPI only; combining it with `--sql-auth`
        // is a parse error rather than a silent preference.
        let err = parse_args_from(
            vec![
                "--integrated".into(),
                "--sql-auth".into(),
                "u".into(),
                "p".into(),
                "cs".into(),
            ],
            None,
        )
        .unwrap_err();
        assert!(err.contains("mutually exclusive"), "got: {err}");
    }

    #[test]
    fn parse_latency() {
        let o = parse_args_from(vec!["--latency".into(), "0".into(), "cs".into()], None).unwrap();
        assert_eq!(o.latency_samples, 0);

        assert!(parse_args_from(vec!["--latency".into(), "x".into(), "cs".into()], None).is_err());
        assert!(parse_args_from(vec!["--latency".into()], None).is_err());
    }

    #[test]
    fn parse_unknown_option_is_error() {
        assert!(parse_args_from(vec!["--nope".into(), "cs".into()], None).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn parse_pipe_forms() {
        // Bare --pipe derives the name from the instance in the connstring.
        let o = parse_args_from(
            vec![
                "--pipe".into(),
                "server=localhost;instance name=SQLEXPRESS".into(),
            ],
            None,
        )
        .unwrap();
        assert_eq!(
            o.transport,
            Transport::Pipe {
                name: Some(r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query".into())
            }
        );

        // Bare --pipe with a default-instance connstring.
        let o = parse_args_from(vec!["--pipe".into(), "server=localhost".into()], None).unwrap();
        assert_eq!(
            o.transport,
            Transport::Pipe {
                name: Some(DEFAULT_PIPE.to_string())
            }
        );

        // --pipe=NAME is taken verbatim, even when it looks flag-like.
        let o =
            parse_args_from(vec!["--pipe=\\\\.\\pipe\\custom".into(), "cs".into()], None).unwrap();
        assert_eq!(
            o.transport,
            Transport::Pipe {
                name: Some("\\\\.\\pipe\\custom".into())
            }
        );
    }

    #[cfg(windows)]
    #[test]
    fn parse_pipe_with_trailing_flags() {
        let o = parse_args_from(
            vec!["--pipe".into(), "--skip-bulk".into(), "cs".into()],
            None,
        )
        .unwrap();
        assert!(o.skip_bulk);
        assert_eq!(
            o.transport,
            Transport::Pipe {
                name: Some(DEFAULT_PIPE.to_string())
            }
        );
    }

    // -- status labels ----------------------------------------------------------

    #[test]
    fn status_labels() {
        assert_eq!(Status::Pass.label(), "PASS");
        assert_eq!(Status::Fail.label(), "FAIL");
        assert_eq!(Status::Warn.label(), "WARN");
        assert_eq!(Status::Skip.label(), "SKIP");
    }
}
