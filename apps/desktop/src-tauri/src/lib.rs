pub mod bindings;
pub mod commands;
pub mod state;

use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use state::AppState;

/// The global shortcut that summons the quick-capture window.
///
/// **Why this binding.** `Ctrl+Alt+N` is the primary choice on Windows/Linux: it
/// is mnemonic for "new note", uses only non-reserved modifiers (unlike
/// `Win+…`), and does not collide with the browser/app shortcuts a text field
/// already owns. Because it never reaches a focused application's own key
/// handling, it can fire while the user is working anywhere else. On macOS the
/// equivalent habit is a Spotlight-style chord, so `Cmd+Shift+Space` is used
/// there instead — `Ctrl+Alt+N` is not a natural mac shortcut and `Cmd+N` is
/// reserved for "new window" by most apps.
#[cfg(target_os = "macos")]
fn capture_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::Space)
}

#[cfg(not(target_os = "macos"))]
fn capture_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyN)
}

/// Show and focus the capture window, or hide it when already visible.
///
/// The window itself is declared `visible: false` in `tauri.conf.json`, so its
/// webview loads at startup (the input is ready the instant it is shown) while
/// nothing is drawn until the shortcut fires.
fn toggle_capture_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(commands::capture::CAPTURE_WINDOW_LABEL) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    if visible {
        let _ = window.hide();
    } else {
        let _ = window.center();
        if let Err(error) = window.show() {
            eprintln!("failed to show the capture window: {error}");
        }
        if let Err(error) = window.set_focus() {
            eprintln!("failed to focus the capture window: {error}");
        }
        // Tell the page it was just summoned so it clears the previous capture
        // and focuses its input (the window is hidden, not destroyed).
        let _ = window.emit("capture-shown", ());
    }
}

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
        // N26: the global capture shortcut. The handler toggles the mini
        // window; the shortcut is registered in `setup` once the app handle
        // exists. A registration failure (the chord already taken by another
        // program) only logs — the app itself stays usable.
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_capture_window(app);
                    }
                })
                .build(),
        )
        .manage(AppState::default())
        .setup(|app| {
            // N21/N44: the retention sweep normally runs from `open_vault`,
            // once the real database path is known. This environment-driven
            // hook remains only as a fallback for launchers that pin a
            // database up front (`ZNOTES_DB_PATH`).
            commands::trash::spawn_startup_cleanup_from_env();
            if let Err(error) = app.global_shortcut().register(capture_shortcut()) {
                eprintln!("failed to register the capture shortcut: {error}");
            }
            Ok(())
        })
        .invoke_handler(builder.invoke_handler())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
