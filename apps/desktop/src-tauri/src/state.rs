//! Shared application state managed by Tauri and injected into commands.
//!
//! Commands never reach for globals directly; anything they need across a call
//! arrives through `tauri::State<AppState>`. Keeping the surface tiny here makes
//! it obvious what the process holds on behalf of the frontend.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard};

use crate::commands::mcp::McpRuntime;

/// The layout of the vault the frontend currently has open.
///
/// Filled by [`crate::commands::vault::open_vault`]; the config-derived
/// directories are stored as the vault-relative strings `config.toml` holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultPaths {
    /// Canonical vault root directory.
    pub vault_path: PathBuf,
    /// `<vault>/.znotes/index.db`.
    pub db_path: PathBuf,
    /// Default directory for user notes (from `config.toml`).
    pub notes_dir: String,
    /// Quick-capture directory (the config's `inbox_dir`).
    pub capture_dir: String,
}

/// Process-wide state available to commands via `tauri::State<AppState>`.
#[derive(Debug, Default)]
pub struct AppState {
    ping_count: AtomicU32,
    /// The most recently opened vault, if any.
    vault: Mutex<Option<VaultPaths>>,
    /// Local MCP channel runtime (config snapshot + listener shutdown handle).
    mcp: Mutex<McpRuntime>,
}

impl AppState {
    /// Number of successful [`crate::commands::ping::ping`] calls since startup.
    pub fn ping_count(&self) -> u32 {
        self.ping_count.load(Ordering::Relaxed)
    }

    /// Records one ping and returns the new running total.
    pub fn record_ping(&self) -> u32 {
        self.ping_count.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// The currently open vault, or `None` before [`open_vault`] runs.
    ///
    /// [`open_vault`]: crate::commands::vault::open_vault
    pub fn vault(&self) -> Option<VaultPaths> {
        self.lock_vault().clone()
    }

    /// Remember `paths` as the current vault. Re-opening is idempotent: the
    /// last successful open wins.
    pub fn set_vault(&self, paths: VaultPaths) {
        *self.lock_vault() = Some(paths);
    }

    /// Take the lock, recovering the guard if a previous holder panicked: the
    /// value is a plain path snapshot, so a poisoned lock carries no invariant
    /// worth aborting over.
    fn lock_vault(&self) -> MutexGuard<'_, Option<VaultPaths>> {
        self.vault.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Lock the local MCP runtime (recovers a poisoned guard like the vault).
    pub fn mcp(&self) -> MutexGuard<'_, McpRuntime> {
        self.mcp.lock().unwrap_or_else(|error| error.into_inner())
    }
}
