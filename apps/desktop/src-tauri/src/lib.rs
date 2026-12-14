pub mod bindings;
pub mod commands;
pub mod state;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use state::AppState;

/// Label of the primary application window declared in `tauri.conf.json`.
const MAIN_WINDOW_LABEL: &str = "main";

/// Tray menu item ids.
const TRAY_SHOW_MAIN_ID: &str = "tray-show-main";
const TRAY_CAPTURE_ID: &str = "tray-capture";
const TRAY_QUIT_ID: &str = "tray-quit";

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

/// Bring a hidden or minimized main window back into view and focus it.
///
/// The main window is only hidden on close (see `on_window_event` below), so the
/// same window instance can be shown again without recreating its webview.
fn show_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        eprintln!("main window not found");
        return;
    };
    if let Err(error) = window.unminimize() {
        eprintln!("failed to unminimize the main window: {error}");
    }
    if let Err(error) = window.show() {
        eprintln!("failed to show the main window: {error}");
    }
    if let Err(error) = window.set_focus() {
        eprintln!("failed to focus the main window: {error}");
    }
}

/// Create the system tray icon with its context menu.
///
/// A missing default window icon is not fatal: log it and skip the tray so the
/// rest of the app still starts normally.
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let Some(icon) = app.default_window_icon().cloned() else {
        eprintln!("tray icon skipped: no default window icon available");
        return Ok(());
    };

    let show_main = MenuItem::with_id(app, TRAY_SHOW_MAIN_ID, "显示主窗口", true, None::<&str>)?;
    let capture = MenuItem::with_id(app, TRAY_CAPTURE_ID, "快速捕获", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, TRAY_QUIT_ID, "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_main, &capture, &separator, &quit])?;

    TrayIconBuilder::with_id("znotes-tray")
        .icon(icon)
        .tooltip("Z-Notes")
        .menu(&menu)
        // Left click is reserved for showing the main window; right click opens
        // the context menu.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            TRAY_SHOW_MAIN_ID => show_main_window(app),
            TRAY_CAPTURE_ID => toggle_capture_window(app),
            TRAY_QUIT_ID => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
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
        // 主窗口关闭时隐藏到托盘而不是销毁：捕获窗口常驻让进程继续在后台运行，
        // 主窗口若被销毁，托盘的“显示主窗口”就无法再把它显示出来（只能重建并丢失
        // 当前 webview 状态）。因此仅拦截 main 窗口的 CloseRequested，捕获窗口行为不变。
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW_LABEL {
                    api.prevent_close();
                    if let Err(error) = window.hide() {
                        eprintln!("failed to hide the main window: {error}");
                    }
                }
            }
        })
        .setup(|app| {
            // N21/N44: the retention sweep normally runs from `open_vault`,
            // once the real database path is known. This environment-driven
            // hook remains only as a fallback for launchers that pin a
            // database up front (`ZNOTES_DB_PATH`).
            commands::trash::spawn_startup_cleanup_from_env();
            if let Err(error) = app.global_shortcut().register(capture_shortcut()) {
                eprintln!("failed to register the capture shortcut: {error}");
            }
            setup_tray(app)?;
            Ok(())
        })
        .invoke_handler(builder.invoke_handler())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
