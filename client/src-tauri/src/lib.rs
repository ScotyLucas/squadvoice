mod storage;
mod tray;
mod ws;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Global push-to-talk: the hotkey is registered from JS, which also
        // receives the press/release events.
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Links in chat open in the system browser.
        .plugin(tauri_plugin_opener::init())
        // Self-update from GitHub releases (signed; see tauri.conf.json).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running SquadVoice");
}
