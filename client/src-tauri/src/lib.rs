mod input;
mod storage;
mod tray;
mod ws;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Global hotkeys: on Windows a low-level hook (input.rs); the
        // global-shortcut plugin is the keyboard-only fallback elsewhere.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Links in chat open in the system browser.
        .plugin(tauri_plugin_opener::init())
        // Self-update from GitHub releases (signed; see tauri.conf.json).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Settings and layout (squadvoice-settings.json in the app data dir).
        .plugin(tauri_plugin_store::Builder::default().build())
        .manage(ws::WsState::default())
        .setup(|app| {
            tray::create(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ws::tls_probe,
            ws::ws_connect,
            ws::ws_send,
            ws::ws_close,
            storage::app_file_read,
            storage::app_file_write,
            tray::tray_set_labels,
            tray::app_show_window,
            input::input_set_bindings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running SquadVoice");
}
