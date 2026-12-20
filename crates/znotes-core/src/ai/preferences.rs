//! Synced user preferences: theme, editor timings and the AI provider config.
//!
//! Stored at `<vault>/.znotes/preferences.json` and carried inside the
//! account's whole-vault snapshot (`preferences` field). It never enters the
//! note tree, Markdown exports or `note-<id>` projection documents.
//!
//! ## Secret handling
//!
//! `ai.api_key` is plaintext in this JSON file and in the account snapshot on
//! the self-hosted server (account-scoped; other accounts cannot read it).
//! The frontend never receives the raw key: command DTOs expose only
//! `api_key_set` / a masked hint. The file lives outside the notes directory
//! and outside the local database, so neither Markdown export nor vault search
//! can leak it. This matches the existing plaintext-snapshot trust model; an
//! end-to-end encrypted preference channel is out of scope for Phase 1.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::agent::civil_from_days;
use super::config::{AiConfig, PROVIDER_DEEPSEEK};
use crate::write_atomic;

/// File name under `<vault>/.znotes/`.
pub const PREFERENCES_FILE: &str = "preferences.json";
/// Bounds mirrored from the frontend settings store.
pub const AUTOSAVE_MIN_MS: u32 = 200;
pub const AUTOSAVE_MAX_MS: u32 = 5_000;
pub const SNAPSHOT_MIN_MS: u32 = 1_000;
pub const SNAPSHOT_MAX_MS: u32 = 60_000;
pub const DEFAULT_AUTOSAVE_MS: u32 = 500;
pub const DEFAULT_SNAPSHOT_MS: u32 = 5_000;

/// Editor preferences synced across devices (machine-level layout state such
/// as sidebar width, window size and device ids is deliberately excluded).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct EditorPreferences {
    pub autosave_delay_ms: u32,
    pub snapshot_interval_ms: u32,
    pub first_line_indent: bool,
}

impl Default for EditorPreferences {
    fn default() -> Self {
        Self {
            autosave_delay_ms: DEFAULT_AUTOSAVE_MS,
            snapshot_interval_ms: DEFAULT_SNAPSHOT_MS,
            first_line_indent: false,
        }
    }
}

impl EditorPreferences {
    pub fn normalize(&mut self) {
        self.autosave_delay_ms = self
            .autosave_delay_ms
            .clamp(AUTOSAVE_MIN_MS, AUTOSAVE_MAX_MS);
        self.snapshot_interval_ms = self
            .snapshot_interval_ms
            .clamp(SNAPSHOT_MIN_MS, SNAPSHOT_MAX_MS);
    }
}

/// The synced preference document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Preferences {
    /// `light` | `dark` | `system`; `None` means "not set yet".
    pub theme: Option<String>,
    pub editor: EditorPreferences,
    pub ai: AiConfig,
    /// ISO-8601 UTC stamp of the last local change (used for sync merges).
    pub updated_at: String,
}

impl Preferences {
    /// Normalise every field in place.
    pub fn normalize(&mut self) {
        self.theme = match self.theme.as_deref().map(str::trim) {
            Some("light") => Some("light".to_string()),
            Some("dark") => Some("dark".to_string()),
            Some("system") => Some("system".to_string()),
            _ => None,
        };
        self.editor.normalize();
        self.ai.normalize();
        self.updated_at = self.updated_at.trim().to_string();
    }

    /// A normalised copy.
    pub fn normalized(mut self) -> Self {
        self.normalize();
        self
    }
}

/// Current UTC timestamp in the same fixed-width millisecond form the rest of
/// the vault uses (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn now_iso_utc() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);
    iso_from_unix_ms(millis)
}

/// Convert Unix milliseconds to `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn iso_from_unix_ms(millis: i64) -> String {
    let days = millis.div_euclid(86_400_000);
    let rem = millis.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1000;
    let ms = rem % 1000;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

/// Compare two ISO stamps (fixed-width UTC strings compare lexicographically;
/// empty sorts first).
fn stamp_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.trim().cmp(b.trim())
}

/// Merge two preference documents by `updated_at` (newest wins).
///
/// Special case: if the winning side has no API key but the other side does,
/// the key is kept — a device that never configured AI must not erase the
/// account's shared key just because its preferences document is newer. When
/// stamps are equal the cloud copy wins (mirrors notes merging).
pub fn merge_preferences(
    cloud: Option<&Preferences>,
    local: Option<&Preferences>,
) -> Option<Preferences> {
    match (cloud, local) {
        (None, None) => None,
        (Some(cloud), None) => Some(cloud.clone().normalized()),
        (None, Some(local)) => Some(local.clone().normalized()),
        (Some(cloud), Some(local)) => {
            let local_wins = stamp_cmp(&local.updated_at, &cloud.updated_at).is_gt();
            let (mut winner, loser) = if local_wins {
                (local.clone(), cloud.clone())
            } else {
                (cloud.clone(), local.clone())
            };
            if winner.ai.api_key.trim().is_empty() && !loser.ai.api_key.trim().is_empty() {
                winner.ai.api_key = loser.ai.api_key;
            }
            Some(winner.normalized())
        }
    }
}

/// `<vault>/.znotes/preferences.json`.
pub fn preferences_path(vault_root: impl AsRef<Path>) -> PathBuf {
    vault_root.as_ref().join(".znotes").join(PREFERENCES_FILE)
}

/// Load the vault's preferences (defaults when the file is missing or
/// unreadable/corrupt — preferences must never block opening a vault).
pub fn load_preferences(vault_root: impl AsRef<Path>) -> Preferences {
    let path = preferences_path(vault_root);
    match std::fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<Preferences>(&text) {
            Ok(prefs) => prefs.normalized(),
            Err(_) => Preferences::default(),
        },
        Err(_) => Preferences::default(),
    }
}

/// Atomically write the preferences file.
pub fn save_preferences(
    vault_root: impl AsRef<Path>,
    preferences: &Preferences,
) -> Result<(), std::io::Error> {
    let path = preferences_path(vault_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let normalized = preferences.clone().normalized();
    let bytes = serde_json::to_vec_pretty(&normalized)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    write_atomic(&path, &bytes)
}

/// Ensure the provider/base URL defaults match the selected provider (used
/// when the user switches between DeepSeek and a custom endpoint). Keeps the
/// existing values when they are already non-empty.
pub fn apply_provider_defaults(config: &mut AiConfig) {
    config.normalize();
    if config.provider == PROVIDER_DEEPSEEK && config.base_url.trim().is_empty() {
        config.base_url = super::config::DEEPSEEK_BASE_URL.to_string();
    }
}
