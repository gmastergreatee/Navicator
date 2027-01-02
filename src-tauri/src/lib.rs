//! Navicator — free, open-source, customizable database administration tool.
//!
//! Driver layer + local storage + command layer. The frontend (React) talks
//! only through the commands below and the engine-neutral types in
//! [`driver::types`]. M2 adds the schema browser: pooled sessions
//! ([`driver::SessionPool`]), lazy catalog browse, and per-node DDL.

pub mod clientstats;
pub mod commands;
pub mod driver;
pub mod editor;
pub mod geometry;
pub mod indexes;
pub mod live;
pub mod plan;
pub mod querystore;
pub mod querylog;
pub mod sessions;
pub mod slow_queries;
pub mod stats;
pub mod storage;
pub mod tuning;

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // M9: geometry-save throttle shared by the window event handler.
    let last_geom_save = std::sync::Arc::new(std::sync::Mutex::new(None::<std::time::Instant>));
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // M3 Stage D: native save dialog for CSV export (frontend picks the
        // path; the backend writer never touches UI).
        .plugin(tauri_plugin_dialog::init())
        // M9: auto-update (latest.json feed) + relaunch after in-place install.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // M9: window geometry persistence — save on move/resize (throttled
        // to one write per 500 ms) and unconditionally on destroy. Restore
        // happens in setup(); the math lives in src/geometry.rs.
        .on_window_event({
            let last = last_geom_save.clone();
            move |window, event| {
                use tauri::{Emitter, Manager, WindowEvent};
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Audit #10: beforeunload is not reliable on the Tauri
                    // close path — defer the close, let the frontend flush
                    // pending persists, then destroy (destroy bypasses
                    // CloseRequested, so this cannot loop).
                    api.prevent_close();
                    // Fix E (E4): target THIS window only — a panel window's
                    // close must not make the main window flush-then-destroy.
                    let _ = window.emit_to(window.label(), "nv-flush-and-close", ());
                    return;
                }
                // Fix E (E4): panel windows track their own float box in the
                // frontend layout (onMoved/onResized -> dockMoveFloat) — the
                // main-window geometry setting must not be clobbered by them.
                if window.label() != "main" {
                    return;
                }
                // Issue #74: a minimized window reports a tiny outer_size;
                // persisting it would restore an unusable sliver on next
                // launch. Skip the save entirely while minimized.
                if window.is_minimized().unwrap_or(false) {
                    return;
                }
                let force = matches!(event, WindowEvent::Destroyed);
                if !force {
                    // Audit #4: a poisoned lock (a thread panicked while
                    // holding it) must not panic this handler — worst case is
                    // one missed throttle check, so fall through and save.
                    if let Ok(mut guard) = last.lock() {
                        let now = std::time::Instant::now();
                        if let Some(t) = *guard && now.duration_since(t).as_millis() < 500 {
                            return;
                        }
                        *guard = Some(now);
                    }
                }
                let Ok(scale) = window.scale_factor() else { return };
                let Ok(pos) = window.outer_position() else { return };
                let Ok(size) = window.outer_size() else { return };
                let geo = geometry::SavedGeometry {
                    x: pos.x as f64 / scale,
                    y: pos.y as f64 / scale,
                    w: size.width as f64 / scale,
                    h: size.height as f64 / scale,
                };
                if let Ok(v) = serde_json::to_value(geo) {
                    let store = window.app_handle().state::<storage::Storage>();
                    let _ = store.inner().setting_set("window.geometry", &v);
                }
            }
        })
        .setup(|app| {
            use tauri::Manager;
            // App data dir: %APPDATA%/dev.navicator.app/ (Windows) or
            // ~/.local/share/dev.navicator.app/ (Linux) — platform paths are
            // resolved by Tauri, never hand-rolled in core logic.
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let store = storage::Storage::open(&data_dir)?;
            app.manage(store);
            app.manage(driver::default_registry());
            // GUI fix #13: the query log persists to SQLite and survives
            // restarts. Best-effort — a failure leaves it in-memory as before.
            match querylog::init_persistence(&data_dir.join("navicator.db")) {
                Ok(_) => {}
                Err(e) => eprintln!("query log persistence unavailable: {e}"),
            }
            // M2: one pooled session per open connection, shared by every
            // browse/DDL command (driver/mod.rs SessionPool).
            app.manage(driver::SessionPool::new());
            // M9: window geometry — restore the last position/size, else open
            // at the top-right of the primary monitor's work area so other
            // apps behind Navicator stay visible (user decision 2026-12-23).
            if let Some(win) = app.get_webview_window("main") {
                let scale = win.scale_factor().unwrap_or(1.0);
                // Issue #74: keep the window usable — never smaller than the
                // minimum the geometry sanitizer enforces.
                let _ = win.set_min_size(Some(tauri::LogicalSize::new(geometry::MIN_WIN_W, geometry::MIN_WIN_H)));
                let cur = win.outer_position().ok();
                // Monitor nearest the window's current position (fallback:
                // first available) — its full rect stands in for the work
                // area (Monitor::work_area is unstable in tauri 2.13).
                let monitors = app.available_monitors().unwrap_or_default();
                let mon = monitors
                    .iter()
                    .min_by_key(|m| match cur {
                        Some(p) => (m.position().x - p.x).abs() as i64 + (m.position().y - p.y).abs() as i64,
                        None => 0,
                    })
                    .map(|m| geometry::Rect {
                        x: m.position().x as f64 / scale,
                        y: m.position().y as f64 / scale,
                        w: m.size().width as f64 / scale,
                        h: m.size().height as f64 / scale,
                    });
                if let Some(mon) = mon {
                    let saved: Option<geometry::SavedGeometry> = app
                        .state::<storage::Storage>()
                        .inner()
                        .setting_get("window.geometry")
                        .ok()
                        .flatten()
                        .and_then(|v| serde_json::from_value(v).ok());
                    let cur_size = win.outer_size().unwrap_or(tauri::PhysicalSize::new(1280, 800));
                    let (x, y, w, h) = geometry::sanitize(saved, mon, cur_size.width as f64 / scale, cur_size.height as f64 / scale);
                    let _ = win.set_size(tauri::LogicalSize::new(w, h));
                    let _ = win.set_position(tauri::LogicalPosition::new(x, y));
                }
            }
            // M3: SQL editor core — a DEDICATED session pool (a cancel or
            // timeout discards the editor session without breaking browsing),
            // the in-memory result store, the cancel registry, and the
            // process-wide tracing gate that lets tiberius chatter through to
            // the per-batch capture subscriber.
            editor::capture::install_global_subscriber();
            app.manage(editor::EditorPool::new());
            app.manage(editor::ResultStore::new());
            app.manage(editor::RunRegistry::new());
            // R2.2: the live-stats poll sessions (second connection per
            // connection, keyed "{id}:live" — the editor session is busy
            // mid-batch and cannot poll itself).
            app.manage(live::LivePool::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::connections_list,
            commands::connections_save,
            commands::connections_delete,
            commands::connections_reorder,
            commands::connections_connect,
            commands::connections_test_config,
            commands::groups_list,
            commands::groups_save,
            commands::groups_delete,
            commands::groups_assign,
            commands::group_credentials_get,
            commands::group_credentials_set,
            commands::group_credentials_delete,
            commands::groups_connect,
            commands::favorites_list,
            commands::favorites_save,
            commands::favorites_delete,
            commands::engines_list,
            commands::connection_open,
            commands::connection_close,
            commands::connection_ping,
            commands::catalog_browse,
            commands::catalog_search,
            commands::object_ddl,
            commands::table_open,
            commands::table_save,
            commands::diagram_graph,
            commands::editor_run,
            commands::editor_cancel,
            commands::execution_plan,
            commands::live_stats,
            commands::query_store_status,
            commands::query_store_set_enabled,
            commands::query_store_top_queries,
            commands::query_store_regressions,
            commands::query_store_plans,
            commands::query_store_force_plan,
            commands::query_store_unforce_plan,
            commands::indexes_list,
            commands::indexes_create,
            commands::indexes_edit,
            commands::indexes_rebuild,
            commands::indexes_reorganize,
            commands::indexes_drop,
            commands::stats_list,
            commands::stats_create,
            commands::stats_update,
            commands::stats_drop,
            commands::tuning_list,
            commands::tuning_apply,
            commands::sessions_list,
            commands::sessions_kill,
            commands::slow_queries_list,
            commands::slow_queries_plan,
            commands::client_statistics,
            commands::query_page,
            commands::result_sort,
            commands::result_unsort,
            commands::result_export_csv,
            commands::result_export_app_data,
            commands::import_preview,
            commands::import_execute,
            commands::import_cancel,
            commands::completion_context,
            commands::settings_get,
            commands::settings_set,
            commands::settings_delete,
            commands::settings_list,
            commands::modes_list,
            commands::modes_save,
            commands::modes_delete,
            commands::editor_tabs_list,
            commands::editor_tab_save,
            commands::editor_tab_delete,
            commands::history_list,
            commands::history_delete,
            commands::history_clear,
            commands::query_log_list,
            commands::query_log_clear,
            commands::snippets_list,
            commands::snippet_save,
            commands::snippet_delete,
            commands::snippets_export,
            commands::snippets_import,
            commands::read_text_file,
            commands::write_text_file,
            commands::file_exists,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
