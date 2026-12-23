//! Navicator — free, open-source, customizable database administration tool.
//!
//! Driver layer + local storage + command layer. The frontend (React) talks
//! only through the commands below and the engine-neutral types in
//! [`driver::types`]. M2 adds the schema browser: pooled sessions
//! ([`driver::SessionPool`]), lazy catalog browse, and per-node DDL.

pub mod commands;
pub mod driver;
pub mod editor;
pub mod querylog;
pub mod storage;

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        // M3 Stage D: native save dialog for CSV export (frontend picks the
        // path; the backend writer never touches UI).
        .plugin(tauri_plugin_dialog::init())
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
            // M2: one pooled session per open connection, shared by every
            // browse/DDL command (driver/mod.rs SessionPool).
            app.manage(driver::SessionPool::new());
            // M3: SQL editor core — a DEDICATED session pool (a cancel or
            // timeout discards the editor session without breaking browsing),
            // the in-memory result store, the cancel registry, and the
            // process-wide tracing gate that lets tiberius chatter through to
            // the per-batch capture subscriber.
            editor::capture::install_global_subscriber();
            app.manage(editor::EditorPool::new());
            app.manage(editor::ResultStore::new());
            app.manage(editor::RunRegistry::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            commands::connections_list,
            commands::connections_save,
            commands::connections_delete,
            commands::connections_connect,
            commands::connections_test_config,
            commands::engines_list,
            commands::connection_open,
            commands::connection_close,
            commands::catalog_browse,
            commands::object_ddl,
            commands::table_open,
            commands::table_save,
            commands::diagram_graph,
            commands::editor_run,
            commands::editor_cancel,
            commands::query_page,
            commands::result_export_csv,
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
