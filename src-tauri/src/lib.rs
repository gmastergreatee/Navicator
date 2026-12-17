//! Navicator — free, open-source, customizable database administration tool.
//!
//! M1: driver layer + local storage + command layer. The frontend (React)
//! talks only through the commands below and the engine-neutral types in
//! [`driver::types`].

pub mod commands;
pub mod driver;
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
            commands::settings_get,
            commands::settings_set,
            commands::settings_delete,
            commands::settings_list,
            commands::modes_list,
            commands::modes_save,
            commands::modes_delete,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}