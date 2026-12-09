//! Shared application state managed by Tauri and injected into commands.
//!
//! Commands never reach for globals directly; anything they need across a call
//! arrives through `tauri::State<AppState>`. Keeping the surface tiny here makes
//! it obvious what the process holds on behalf of the frontend.

use std::sync::atomic::{AtomicU32, Ordering};

/// Process-wide state available to commands via `tauri::State<AppState>`.
#[derive(Debug, Default)]
pub struct AppState {
    ping_count: AtomicU32,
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
}
