//! Probe 9 — why does CREATE PROC fail inside the F1 sp_executesql path?
//! Tests: 9a plain CREATE PROC via sp_executesql; 9b with a USE prefix;
//! 9c baseline via simple_query. Usage: cargo run --example probe9 -- "Server=DESKTOP-BDK882B\SQLEXPRESS;Database=TestDb;"

use futures_util::StreamExt;
use tiberius::{Command, Config};
use tokio::net::windows::named_pipe::ClientOptions;
use tokio_util::compat::TokioAsyncWriteCompatExt;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let connstring = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "Server=DESKTOP-BDK882B\\SQLEXPRESS;Database=TestDb;".to_string());

    let mut config = Config::from_ado_string(&connstring)?;
    config.authentication(tiberius::AuthMethod::Integrated);
    config.trust_cert();
    config.command_timeout(None);

    let pipe = ClientOptions::new().open(r"\\.\pipe\MSSQL$SQLEXPRESS\sql\query")?;
    let mut client = tiberius::Client::connect(config, pipe.compat_write()).await?;
    println!("connected");

    // 9a: plain CREATE PROC via sp_executesql.
    {
        let mut c = Command::new("sp_executesql");
        c.bind_param("@stmt", "CREATE PROC probe9_a AS SELECT 7 AS seven;");
        c.bind_param("@params", "");
        match c.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe9a: {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe9a -> EXEC ERROR: {e}"),
        }
    }

    // 9a2: same without the trailing semicolon — is the ';' the culprit?
    {
        let mut c = Command::new("sp_executesql");
        c.bind_param("@stmt", "CREATE PROC probe9_a2 AS SELECT 7 AS seven");
        c.bind_param("@params", "");
        match c.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe9a2 (no trailing ;): {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe9a2 -> EXEC ERROR: {e}"),
        }
    }

    // 9a3: trailing semicolon + trailing newline.
    {
        let mut c = Command::new("sp_executesql");
        c.bind_param("@stmt", "CREATE PROC probe9_a3 AS SELECT 7 AS seven;\n");
        c.bind_param("@params", "");
        match c.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe9a3 (;+newline): {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe9a3 -> EXEC ERROR: {e}"),
        }
    }

    // 9b: USE prefix inside the same sp_executesql string.
    {
        let mut c = Command::new("sp_executesql");
        c.bind_param("@stmt", "USE [TestDb]; CREATE PROC probe9_b AS SELECT 8 AS eight;");
        c.bind_param("@params", "");
        match c.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe9b: {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe9b -> EXEC ERROR: {e}"),
        }
    }

    // 9h/9i: does the ExecuteSQL RPC path (client.execute) accept CREATE
    // VIEW / CREATE PROC where sp_executesql rejected them with 156?
    for (name, sql) in [
        ("9h execute CREATE VIEW", "CREATE VIEW probe9_h AS SELECT 7 AS seven;"),
        ("9i execute CREATE PROC", "CREATE PROC probe9_i AS SELECT 7 AS seven;"),
    ] {
        match client.execute(sql, &[]).await {
            Ok(res) => println!("probe{name}: rows_affected={:?}", res.rows_affected()),
            Err(e) => println!("probe{name} -> ERROR: {e}"),
        }
    }

    // 9c: baseline — plain simple_query CREATE PROC.
    match client
        .simple_query("CREATE PROC probe9_c AS SELECT 9 AS nine;")
        .await
    {
        Ok(stream) => {
            let out = stream.collect::<Vec<_>>().await;
            println!("probe9c: {} items", out.len());
            for item in out.iter() {
                match item {
                    Ok(q) => println!("  {:?}", q),
                    Err(e) => println!("  Err: {e}"),
                }
            }
        }
        Err(e) => println!("probe9c -> ERROR: {e}"),
    }

    // 9d/9e/9f: isolate what sp_executesql rejects.
    for (name, sql) in [
        ("9d full PROCEDURE", "CREATE PROCEDURE probe9_d AS SELECT 7 AS seven;"),
        ("9e CREATE VIEW", "CREATE VIEW probe9_v AS SELECT 7 AS seven;"),
        ("9f RETURN body", "CREATE PROC probe9_f AS RETURN 1;"),
    ] {
        let mut c = Command::new("sp_executesql");
        c.bind_param("@stmt", sql);
        c.bind_param("@params", "");
        match c.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe{name}: {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe{name} -> EXEC ERROR: {e}"),
        }
    }

    // 9j/9k/9l: the fix hypothesis — bind ONLY @stmt (omit @params entirely,
    // per the SO answer on sp_executesql + CREATE VIEW). Expected: CREATE VIEW
    // succeeds (no 156), DML still reports RowsAffected, SELECT still works.
    {
        let mut s = client
            .simple_query("CREATE TABLE probe9_t (col INT); INSERT INTO probe9_t VALUES (1), (2);")
            .await?;
        while let Some(item) = s.next().await {
            let _ = item;
        }
    }
    for (name, sql) in [
        ("9j view no @params", "CREATE VIEW probe9_j AS SELECT 7 AS seven;"),
        ("9k update no @params", "UPDATE probe9_t SET col = 3 WHERE col = 1;"),
        ("9l select no @params", "SELECT 1 AS one;"),
        ("9m use+create proc no @params", "USE [TestDb]; CREATE PROC probe9_m AS SELECT 7 AS seven;"),
    ] {
        let mut c = Command::new("sp_executesql");
        c.bind_param("@stmt", sql);
        match c.exec(&mut client).await {
            Ok(stream) => {
                let out = stream.collect::<Vec<_>>().await;
                println!("probe{name}: {} items", out.len());
                for item in out.iter() {
                    match item {
                        Ok(tiberius::CommandItem::RowsAffected(n)) => println!("  RowsAffected({n})"),
                        Ok(other) => println!("  {other:?}"),
                        Err(e) => println!("  Err: {e}"),
                    }
                }
            }
            Err(e) => println!("probe{name} -> EXEC ERROR: {e}"),
        }
    }

    // Cleanup (tolerant: missing objects error by design).
    for p in ["probe9_a", "probe9_a2", "probe9_a3", "probe9_b", "probe9_c", "probe9_d", "probe9_f", "probe9_g", "probe9_h", "probe9_i", "probe9_m"] {
        match client.simple_query(&format!("DROP PROC {p};")).await {
            Ok(mut stream) => {
                while let Some(item) = stream.next().await {
                    let _ = item;
                }
            }
            Err(e) => println!("cleanup {p}: {e}"),
        }
    }
    for obj in ["VIEW probe9_v", "VIEW probe9_j", "TABLE probe9_t"] {
        match client.simple_query(&format!("DROP {obj};")).await {
            Ok(mut stream) => {
                while let Some(item) = stream.next().await {
                    let _ = item;
                }
            }
            Err(e) => println!("cleanup {obj}: {e}"),
        }
    }
    Ok(())
}
