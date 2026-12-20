//! Synced user preferences inside the account vault snapshot
//! (`snapshot.preferences`): theme, editor timings and the AI provider config.
//!
//! Wire-compatible with the desktop `Preferences` document
//! (`znotes_core::ai::preferences` / `VaultPreferencesSnapshot`) so a browser
//! settings change reaches desktop clients through the normal snapshot
//! broadcast and a desktop change is picked up by the browser.
//!
//! `ai.api_key` is stored in the account snapshot (account-scoped) and is
//! never projected onto note documents, Markdown exports or search results.
//! RPC responses only expose a masked view (`api_key_set` / `api_key_hint`).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::config::{AiConfig, PROVIDER_DEEPSEEK};
use super::usage::today_utc;
use crate::vault::VaultSnapshot;

/// Bounds mirrored from the desktop / frontend settings store.
pub const AUTOSAVE_MIN_MS: u32 = 200;
pub const AUTOSAVE_MAX_MS: u32 = 5_000;
pub const SNAPSHOT_MIN_MS: u32 = 1_000;
pub const SNAPSHOT_MAX_MS: u32 = 60_000;
pub const DEFAULT_AUTOSAVE_MS: u32 = 500;
pub const DEFAULT_SNAPSHOT_MS: u32 = 5_000;

/// Editor preferences synced across devices (machine-level layout state is
/// deliberately excluded).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
        // A zero value means "absent" (legacy snapshots): fall back to the
        // defaults before clamping, exactly like the desktop conversion.
        if self.autosave_delay_ms == 0 {
            self.autosave_delay_ms = DEFAULT_AUTOSAVE_MS;
        }
        if self.snapshot_interval_ms == 0 {
            self.snapshot_interval_ms = DEFAULT_SNAPSHOT_MS;
        }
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
    /// ISO-8601 UTC stamp of the last change (used for sync merges).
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

/// Current UTC timestamp in the fixed-width millisecond form the vault uses
/// (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn now_iso_utc() -> String {
    crate::web::iso_from_unix_ms(super::usage::now_ms())
}

/// Current UTC date (`YYYY-MM-DD`), for the agent system prompt.
pub fn current_date_utc() -> String {
    today_utc(super::usage::now_ms())
}

/// Parse the snapshot's `preferences` field (defaults when absent or corrupt).
pub fn preferences_from_snapshot(snapshot: &VaultSnapshot) -> Preferences {
    snapshot
        .preferences
        .as_ref()
        .and_then(|value| serde_json::from_value::<Preferences>(value.clone()).ok())
        .unwrap_or_default()
        .normalized()
}

/// Serialise preferences into the snapshot `preferences` JSON value.
pub fn preferences_to_value(preferences: &Preferences) -> Value {
    serde_json::to_value(preferences.clone().normalized()).unwrap_or_else(|_| json!({}))
}

/// Masked view of the AI provider config (never includes the raw API key).
pub fn ai_config_dto(ai: &AiConfig) -> Value {
    json!({
        "provider": ai.provider,
        "base_url": ai.base_url,
        "model": ai.model,
        "context_length": ai.context_length,
        "supports_images": ai.supports_images,
        "temperature": ai.temperature,
        "api_key_set": !ai.api_key.trim().is_empty(),
        "api_key_hint": ai.api_key_hint(),
        "updated_at": ai.updated_at,
    })
}

/// Preferences as the frontend sees them (masked AI config).
pub fn preferences_dto(preferences: &Preferences) -> Value {
    let normalized = preferences.clone().normalized();
    json!({
        "theme": normalized.theme,
        "editor": {
            "autosave_delay_ms": normalized.editor.autosave_delay_ms,
            "snapshot_interval_ms": normalized.editor.snapshot_interval_ms,
            "first_line_indent": normalized.editor.first_line_indent,
        },
        "ai": ai_config_dto(&normalized.ai),
        "updated_at": normalized.updated_at,
    })
}

/// Partial update payload for theme / editor preferences (`None` keeps the
/// existing value).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PreferencesUpdate {
    pub theme: Option<String>,
    pub editor: Option<EditorPreferencesUpdate>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EditorPreferencesUpdate {
    #[serde(default = "default_autosave")]
    pub autosave_delay_ms: u32,
    #[serde(default = "default_snapshot")]
    pub snapshot_interval_ms: u32,
    #[serde(default)]
    pub first_line_indent: bool,
}

fn default_autosave() -> u32 {
    DEFAULT_AUTOSAVE_MS
}

fn default_snapshot() -> u32 {
    DEFAULT_SNAPSHOT_MS
}

impl From<EditorPreferencesUpdate> for EditorPreferences {
    fn from(value: EditorPreferencesUpdate) -> Self {
        Self {
            autosave_delay_ms: value.autosave_delay_ms,
            snapshot_interval_ms: value.snapshot_interval_ms,
            first_line_indent: value.first_line_indent,
        }
    }
}

/// Apply a `preferences_update` payload and stamp the change.
pub fn apply_preferences_update(preferences: &mut Preferences, update: &PreferencesUpdate, now: &str) {
    if let Some(theme) = update.theme.as_deref() {
        preferences.theme = Some(theme.to_string());
    }
    if let Some(editor) = &update.editor {
        preferences.editor = EditorPreferences::from(editor.clone());
    }
    preferences.normalize();
    preferences.updated_at = now.to_string();
}

/// Full AI provider config update. `api_key: None` keeps the stored key;
/// `Some("")` clears it.
#[derive(Debug, Clone, Deserialize)]
pub struct AiConfigUpdate {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub context_length: Option<u32>,
    #[serde(default)]
    pub supports_images: bool,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub api_key: Option<String>,
}

/// Apply an `ai_config_update` payload with the same provider defaults and
/// key-preservation rules as the desktop command.
pub fn apply_ai_config_update(preferences: &mut Preferences, update: &AiConfigUpdate, now: &str) {
    let provider = if update.provider.trim().eq_ignore_ascii_case("custom") {
        "custom"
    } else {
        PROVIDER_DEEPSEEK
    };
    let mut ai = preferences.ai.clone();
    let previous_provider = ai.provider.clone();
    ai.provider = provider.to_string();
    ai.base_url = update.base_url.clone();
    ai.model = update.model.clone();
    ai.context_length = update.context_length;
    ai.supports_images = update.supports_images;
    ai.temperature = update.temperature;
    if let Some(key) = update.api_key.as_deref() {
        ai.api_key = key.trim().to_string();
    }
    ai.updated_at = now.to_string();
    ai.normalize();
    // Switching provider with an empty URL falls back to that provider's
    // default; switching to DeepSeek from a custom URL keeps an explicit URL.
    if ai.base_url.is_empty() && ai.provider == PROVIDER_DEEPSEEK {
        ai.base_url = super::config::DEEPSEEK_BASE_URL.to_string();
    }
    if ai.model.is_empty() && ai.provider == PROVIDER_DEEPSEEK {
        ai.model = super::config::DEFAULT_MODEL.to_string();
    }
    if previous_provider != ai.provider && ai.provider == PROVIDER_DEEPSEEK && ai.base_url.is_empty() {
        ai.base_url = super::config::DEEPSEEK_BASE_URL.to_string();
    }
    preferences.ai = ai;
    preferences.normalize();
    preferences.updated_at = now.to_string();
}

/// Optional unsaved overrides for `ai_list_models` (the settings form can
/// fetch models before saving the config).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct AiModelsRequest {
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
}

/// Overlay the request's non-empty overrides onto the stored config.
pub fn apply_models_overrides(stored: &AiConfig, request: &AiModelsRequest) -> AiConfig {
    let mut config = stored.clone();
    if let Some(provider) = request.provider.as_deref().filter(|value| !value.trim().is_empty()) {
        config.provider = provider.trim().to_string();
    }
    if let Some(base_url) = request.base_url.as_deref().filter(|value| !value.trim().is_empty()) {
        config.base_url = base_url.trim().to_string();
    }
    if let Some(key) = request.api_key.as_deref().filter(|value| !value.trim().is_empty()) {
        config.api_key = key.trim().to_string();
    }
    config.normalize();
    config
}
