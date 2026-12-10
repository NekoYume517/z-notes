pub mod bindings;
pub mod commands;
pub mod state;

use state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = bindings::builder();

    tauri::Builder::default()
        // N43: attachment cards hand their resolved `asset:` URL / file path to
        // the OS default program. Tauri's `OnNewWindow` is `Deny`, so a plain
        // `window.open` in the webview is silently cancelled; the opener plugin
        // is the supported path.
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(|_app| {
            // N21: sweep trash older than 30 days in the background.
            commands::trash::spawn_startup_cleanup_from_env();
            Ok(())
        })
        .invoke_handler(builder.invoke_handler())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
