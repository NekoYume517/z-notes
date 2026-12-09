//! Single source of truth for the commands exposed to the frontend.
//!
//! Both the running application (`lib.rs`) and the code-gen binary
//! (`bin/export_bindings.rs`) build the same [`Builder`], so the exported
//! TypeScript can never drift from what the app actually registers.

use tauri_specta::{Builder, ErrorHandlingMode};

use crate::commands::ping;

/// Builds the shared tauri-specta [`Builder`].
///
/// Commands are collected from Tauri's own command metadata. `Result` error
/// handling makes every command resolve to
/// `{ status: "ok"; data } | { status: "error"; error: AppError }`, keeping the
/// unified [`crate::commands::AppError`] shape in the generated bindings.
pub fn builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(ping::collect())
        .error_handling(ErrorHandlingMode::Result)
}
