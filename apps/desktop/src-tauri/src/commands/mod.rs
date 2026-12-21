//! Tauri command handlers and the unified IPC error contract.
//!
//! Every command returns `Result<T, AppError>`. `AppError` is the single error
//! shape the frontend sees: a stable machine-readable `code`, a human `message`,
//! and an optional `detail`. The frontend branches on `code` and never parses
//! `message`.

pub mod ai;
pub mod attachment_sync;
pub mod attachments;
pub mod capture;
pub mod collab;
pub mod devices;
pub mod export;
pub mod history;
pub mod links;
pub mod list;
pub mod mcp;
pub mod notetype;
pub mod notes;
pub mod ocr;
pub mod ping;
pub mod search;
pub mod storage;
pub mod sync;
pub mod tags;
pub mod temp_share;
pub mod trash;
pub mod tree;
pub mod update;
pub mod vault;
pub mod vault_sync;
pub mod views;
pub mod whiteboard;
pub mod write;

use serde::{Deserialize, Serialize};
use specta::Type;

/// Stable, machine-readable error categories shared with the frontend.
///
/// Variants serialize to `SCREAMING_SNAKE_CASE` strings, so the wire contract
/// (`NOT_FOUND`, `CONFLICT`, `IO`, `INVALID_QUERY`, `INTERNAL`, `TOO_LARGE`)
/// stays stable even if the Rust variant names are ever refactored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    NotFound,
    Conflict,
    Io,
    InvalidQuery,
    Internal,
    TooLarge,
}

/// Unified error payload returned by every IPC command.
///
/// `detail` is omitted from the serialized payload when absent, so the frontend
/// type is `detail?: string | null`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, thiserror::Error)]
#[error("[{code:?}] {message}")]
pub struct AppError {
    /// Stable error category the frontend branches on.
    pub code: ErrorCode,
    /// Human-readable description, safe to surface in logs or UI.
    pub message: String,
    /// Optional extra context (never contains secrets).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl AppError {
    /// Builds an error with no detail.
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            detail: None,
        }
    }

    /// Builds an error carrying extra detail.
    pub fn with_detail(
        code: ErrorCode,
        message: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            detail: Some(detail.into()),
        }
    }
}
