//! Liveness probe used to exercise the typed IPC pipeline end to end.

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::State;

use crate::state::AppState;

use super::{AppError, ErrorCode};

/// Structured result returned by [`ping`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct PingResponse {
    /// Echoes back a human-readable `pong: <name>` message.
    pub message: String,
    /// Number of pings handled since the app started.
    pub count: u32,
}

/// Returns a structured pong and increments the in-memory ping counter.
///
/// `name` defaults to `world`; a blank name is rejected with
/// [`ErrorCode::InvalidQuery`] so the unified error path can be exercised.
#[tauri::command]
pub fn ping(name: Option<String>, state: State<'_, AppState>) -> Result<PingResponse, AppError> {
    let who = name.unwrap_or_else(|| "world".to_string());
    if who.trim().is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "name must not be blank",
        ));
    }

    let count = state.record_ping();
    Ok(PingResponse {
        message: format!("pong: {who}"),
        count,
    })
}

/// Collects the `ping` command for the shared tauri-specta builder.
///
/// This lives beside the command so Tauri's generated helper macros are in
/// scope; [`crate::bindings`] only consumes the resulting
/// [`tauri_specta::Commands`].
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![ping]
}
