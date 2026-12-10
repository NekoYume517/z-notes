pub mod bindings;
pub mod commands;
pub mod state;

use state::AppState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = bindings::builder();

    tauri::Builder::default()
        // N43: attachment cards open web/mail links with the OS default
        // program. Tauri's `OnNewWindow` is `Deny`, so a plain `window.open`
        // in the webview is silently cancelled; the opener plugin is the
        // supported path for URLs. Local files do not go through the plugin's
        // path command: they use the app-owned `open_external`, which checks
        // the path against the vault opened at runtime (the plugin's static
        // scope could not follow a custom vault).
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(|_app| {
            // N21/N44: the retention sweep normally runs from `open_vault`,
            // once the real database path is known. This environment-driven
            // hook remains only as a fallback for launchers that pin a
            // database up front (`ZNOTES_DB_PATH`).
            commands::trash::spawn_startup_cleanup_from_env();
            Ok(())
        })
        .invoke_handler(builder.invoke_handler())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
