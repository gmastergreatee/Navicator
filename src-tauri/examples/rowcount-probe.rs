//! F1 probe — does `Command::new(raw_sql).exec()` work, i.e. does SQL Server
//! accept raw SQL text as an RPC name? And does the resulting `CommandStream`
//! surface per-statement rows-affected (Done counts) alongside rows?
//!
//! Usage: cargo run --example rowcount-probe -- "Server=localhost\\SQLEXPRESS;Database=master;" --pipe --integrated
//!
//! Same connection logic as the spike example (pipe + integrated + trust cert).

use std::time::Duration;

use futures_util::StreamExt;
use tiberius::{Command, Config, ToSql};
use tokio::net::windows::named_pipe::ClientOptions;
use tokio_util::compat::TokioAsyncWriteCompatExt;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let connstring = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "Server=localhost\\SQLEXPRESS;Database=master;".to_string());

    let mut config = Config::from_ado_string(&connstring)?;
    config.authentication(tiberius::AuthMethod::Integrated);
    config.trust_cert();
    config.command_timeout(None);

    let pipe = ClientOptions::new().open(r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query")?;
    let mut client = tiberius::Client::connect(config, pipe.compat_write()).await?;

    // Baseline: what does `execute` report for the same DML?
    let res = client
        .execute("CREATE TABLE #p1 (x INT); INSERT INTO #p1 VALUES (1); INSERT INTO #p1 VALUES (2);", &[])
        .await?;
    println!("execute() rows_affected per statement: {:?}", res.rows_affected());

    // Probe 1: raw SQL text as RPC name via Command::exec.
    match Command::new("SELECT 1 AS x").exec(&mut client).await {
        Ok(stream) => {
            let out = stream.collect::<Vec<_>>().await;
            println!("Command::new(\"SELECT 1 AS x\").exec() -> {} items", out.len());
            for item in out.iter().take(6) {
                match item {
                    Ok(tiberius::CommandItem::Row(_)) => println!("  Row"),
                    Ok(tiberius::CommandItem::Metadata(_)) => println!("  Metadata"),
                    Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                    Ok(tiberius::CommandItem::ReturnStatus(n)) => println!("  ReturnStatus({n})"),
                    Ok(other) => println!("  {other:?}"),
                    Err(e) => println!("  Err: {e}"),
                }
            }
        }
        Err(e) => println!("Command::new(\"SELECT 1 AS x\").exec() -> ERROR: {e}"),
    }

    // Probe 2: raw SQL with DML + rows-affected.
    match Command::new("CREATE TABLE #p2 (x INT); INSERT INTO #p2 VALUES (1); SELECT * FROM #p2;")
        .exec(&mut client)
        .await
    {
        Ok(stream) => {
            let out = stream.collect::<Vec<_>>().await;
            println!("Command::new(\"CREATE+INSERT+SELECT\").exec() -> {} items", out.len());
            for item in out.iter() {
                match item {
                    Ok(tiberius::CommandItem::Row(_)) => println!("  Row"),
                    Ok(tiberius::CommandItem::Metadata(_)) => println!("  Metadata"),
                    Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                    Ok(other) => println!("  {other:?}"),
                    Err(e) => println!("  Err: {e}"),
                }
            }
        }
        Err(e) => println!("Command::new(\"CREATE+INSERT+SELECT\").exec() -> ERROR: {e}"),
    }

    // Probe 3: does a proc name still work (sanity check on exec)?
    match Command::new("sp_executesql").exec(&mut client).await {
        Ok(stream) => {
            let out = stream.collect::<Vec<_>>().await;
            println!("Command::new(\"sp_executesql\").exec() -> {} items", out.len());
        }
        Err(e) => println!("Command::new(\"sp_executesql\").exec() -> ERROR: {e}"),
    }

    // Probe 4: THE F1 CANDIDATE — call sp_executesql by name with @stmt bound,
    // so rows AND per-statement RowsAffected come back in one pass.
    for (label, sql) in [
        ("select", "SELECT 1 AS x; SELECT 2 AS y;"),
        ("dml", "CREATE TABLE #p4 (x INT); INSERT INTO #p4 VALUES (1); INSERT INTO #p4 VALUES (2);"),
    ] {
        let mut cmd = Command::new("sp_executesql");
        cmd.bind_param("@stmt", sql);
        cmd.bind_param("@params", "");
        match cmd.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("sp_executesql @stmt ({label}) -> {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::Row(r)) => println!("  Row({:?})", r.get::<i32, _>(0)),
                        Ok(tiberius::CommandItem::Metadata(_)) => println!("  Metadata"),
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(tiberius::CommandItem::ReturnStatus(n)) => println!("  ReturnStatus({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("sp_executesql @stmt ({label}) -> ERROR: {e}"),
        }
    }

    // Probe 5: does a #temp created inside sp_executesql survive the nested
    // batch (visible to the next call on the same connection)?
    {
        let mut mk = Command::new("sp_executesql");
        mk.bind_param("@stmt", "CREATE TABLE #p5 (x INT); INSERT INTO #p5 VALUES (1);");
        mk.bind_param("@params", "");
        let out = mk.exec(&mut client).await?.collect::<Vec<_>>().await;
        println!("probe5 create-in-nested -> {} items", out.len());
        let mut rd = Command::new("sp_executesql");
        rd.bind_param("@stmt", "SELECT COUNT(*) FROM #p5;");
        rd.bind_param("@params", "");
        match rd.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::Row(r)) => println!("  probe5 read Row({:?})", r.get::<i32, _>(0)),
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  probe5 RowsAffected({n})"),
                        Ok(other) => println!("  probe5 {other:?}"),
                        Err(e) => println!("  probe5 Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe5 read -> ERROR: {e}"),
        }
    }

    // Probe 6: does `USE <db>` inside sp_executesql persist for later calls?
    {
        let before = db_name(&mut client).await;
        let mut us = Command::new("sp_executesql");
        us.bind_param("@stmt", "USE master;");
        us.bind_param("@params", "");
        let _ = us.exec(&mut client).await?.collect::<Vec<_>>().await;
        let after = db_name(&mut client).await;
        println!("probe6 USE persistence: before={before} after={after}");
    }

    // Probe 7: syntax error inside the nested batch — does it surface as Err
    // with a useful message (the app must show it, not silently succeed)?
    {
        let mut bad = Command::new("sp_executesql");
        bad.bind_param("@stmt", "SELCT 1 FROM;");
        bad.bind_param("@params", "");
        match bad.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe7 syntax error -> {} items (stream)", out.len());
                for item in out.iter() {
                    match item {
                        Err(e) => println!("  probe7 Err: {e}"),
                        Ok(other) => println!("  probe7 {other:?}"),
                    }
                }
            }
            Err(e) => println!("probe7 syntax error -> EXEC ERROR: {e}"),
        }
    }

    // Probe 8: SET NOCOUNT ON — does the nested batch still emit RowsAffected
    // (the app must NOT show "rows affected" when the user suppressed it)?
    {
        let mut nc = Command::new("sp_executesql");
        nc.bind_param("@stmt", "SET NOCOUNT ON; CREATE TABLE #nc (x INT); INSERT INTO #nc VALUES (1);");
        nc.bind_param("@params", "");
        match nc.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe8 NOCOUNT -> {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  probe8 RowsAffected({n})"),
                        Ok(other) => println!("  probe8 {other:?}"),
                        Err(e) => println!("  probe8 Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe8 -> EXEC ERROR: {e}"),
        }
    }

    let _ = &[&0i32 as &dyn ToSql] as &[&dyn ToSql]; // keep ToSql import meaningful
    let _ = Duration::from_millis(0);

    client.close().await?;
    Ok(())
}

/// DB_NAME() on the connection, as a plain query (probe 6 helper).
async fn db_name<C>(client: &mut tiberius::Client<C>) -> String
where
  C: futures_util::AsyncRead + futures_util::AsyncWrite + Unpin + Send,
{
    let mut stream = match client.query("SELECT DB_NAME()", &[]).await {
        Ok(s) => s,
        Err(e) => return format!("err:{e}"),
    };
    let row = stream.into_row().await;
    match row {
        Ok(Some(r)) => r.get::<&str, _>(0).unwrap_or("?").to_string(),
        Ok(None) => "(none)".to_string(),
        Err(e) => format!("err:{e}"),
    }
}
