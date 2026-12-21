pub mod bindings;
pub mod commands;
pub mod mcp;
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
/// The main window is hidden on close (see the close guard in the frontend and
/// `on_window_event` below), so the same window instance can be shown again
/// without recreating its webview. If the window is missing for any reason
/// (for example an earlier abnormal destroy), rebuild it from the
/// `tauri.conf.json` main-window definition so tray / single-instance recall
/// never silently does nothing.
fn show_main_window(app: &tauri::AppHandle) {
    let window = match app.get_webview_window(MAIN_WINDOW_LABEL) {
        Some(window) => window,
        None => match recreate_main_window(app) {
            Some(window) => window,
            None => {
                eprintln!("main window not found and could not be recreated");
                return;
            }
        },
    };
    present_main_window(&window);
}

/// Recreate the main window from its `tauri.conf.json` configuration.
fn recreate_main_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == MAIN_WINDOW_LABEL)?
        .clone();
    match tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|builder| builder.build())
    {
        Ok(window) => Some(window),
        Err(error) => {
            eprintln!("failed to recreate the main window: {error}");
            None
        }
    }
}

/// Unminimize, show and focus a main window instance.
fn present_main_window(window: &tauri::WebviewWindow) {
    if let Err(error) = window.unminimize() {
        eprintln!("failed to unminimize the main window: {error}");
    }
    if let Err(error) = window.show() {
        eprintln!("failed to show the main window: {error}");
    }
    if let Err(error) = window.set_focus() {
        eprintln!("failed to focus the main window: {error}");
    }
    // On Windows `show` + `set_focus` alone can stay behind the foreground
    // window because of the system foreground lock.
    #[cfg(target_os = "windows")]
    force_foreground(window);
}

/// Force the window to the foreground on Windows.
///
/// `SetForegroundWindow` is refused for background processes unless they own
/// the foreground or are granted permission. Tray clicks and the
/// single-instance callback can both arrive while another app is active, so
/// after showing/restoring the window we attach to the current foreground
/// thread's input queue to issue the focus request, then detach again.
#[cfg(target_os = "windows")]
fn force_foreground(window: &tauri::WebviewWindow) {
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, IsIconic,
        SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    unsafe {
        let command = if IsIconic(hwnd).as_bool() {
            SW_RESTORE
        } else {
            SW_SHOW
        };
        let _ = ShowWindow(hwnd, command);
        if SetForegroundWindow(hwnd).as_bool() {
            return;
        }

        let foreground = GetForegroundWindow();
        let foreground_thread = if foreground.0.is_null() {
            0
        } else {
            GetWindowThreadProcessId(foreground, None)
        };
        let current_thread = GetCurrentThreadId();
        let attached = foreground_thread != 0
            && foreground_thread != current_thread
            && AttachThreadInput(current_thread, foreground_thread, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(current_thread, foreground_thread, false);
        }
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
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => show_main_window(tray.app_handle()),
            _ => {}
        })
        .build(app)?;

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // `--apply-update <target_exe> <new_exe>`: portable self-update helper.
    // Must run before Tauri (and its single-instance guard): the helper is a
    // copy of this executable launched from the updates folder to replace the
    // running build once it has exited.
    if let Some(code) = commands::update::run_update_helper_from_args() {
        std::process::exit(code);
    }

    // `--mcp-stdio` / `--mcp-proxy`: act as a stdio bridge to the running
    // desktop app's loopback MCP server. This must run before Tauri (and its
    // single-instance guard) so a client can spawn the same executable as a
    // child process without being mistaken for a second app launch.
    if mcp::stdio::is_stdio_mode() {
        std::process::exit(mcp::stdio::run_stdio_bridge());
    }

    let builder = bindings::builder();

    tauri::Builder::default()
        // Single instance must be registered first (per plugin docs) so a
        // second launch is intercepted before any plugin/window work runs:
        // the new process exits and the running instance is summoned.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        // N43: attachment cards open web/mail links with the OS default
        // program. Tauri's `OnNewWindow` is `Deny`, so a plain `window.open`
        // in the webview is silently cancelled; the opener plugin is the
        // supported path for URLs. Local files do not go through the plugin's
        // path command: they use the app-owned `open_external`, which checks
        // the path against the vault opened at runtime (the plugin's static
        // scope could not follow a custom vault).
        .plugin(tauri_plugin_opener::init())
        // Native save-file picker for exporting a single attachment.
        .plugin(tauri_plugin_dialog::init())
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
        // 当前 webview 状态）。这里只做 prevent_close 兜底，真正的隐藏由前端 N77
        // 关闭守卫在保存检查/冲突对话框结束后调用 `window.hide()` 完成——
        // 这样关闭时遇到保存冲突，对话框不会被后端在守卫完成前就提前隐藏。
        // 仅拦截 main 窗口的 CloseRequested，捕获窗口行为不变。
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW_LABEL {
                    api.prevent_close();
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
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                commands::mcp::stop_for_exit(app_handle);
            }
        });
}
