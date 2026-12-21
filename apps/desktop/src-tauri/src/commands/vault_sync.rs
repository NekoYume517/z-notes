//! Whole-vault synchronisation for a signed-in account.
//!
//! The desktop keeps the note tree in one SQLite database
//! (`<vault>/.znotes/index.db`). Signing in on a new machine therefore has to
//! reconcile a whole vault rather than a single note. This module owns that
//! path:
//!
//! * `export_vault_snapshot` / `applied_vault_snapshot` convert between the
//!   local database and the server's JSON snapshot shape (folders + notes with
//!   markdown, tags and custom attributes, keyed by the stable node `uid`);
//! * [`vault_sync_status`] compares local and cloud so the first login can
//!   decide: upload the local vault (cloud is empty), pull the cloud vault
//!   (local only holds the seeded notes) or ask the user to choose;
//! * [`vault_sync_upload`] / [`vault_sync_pull`] / [`vault_sync_merge_preview`] /
//!   [`vault_sync_merge_apply`] perform the three explicit choices;
//! * [`vault_sync_start`] / [`vault_sync_stop`] / [`vault_sync_push_local`] run
//!   the live WebSocket channel (`/api/web/vault`): remote snapshots are
//!   applied locally (or merged through the server when both sides changed),
//!   local saves are pushed with a base version and conflicts converge through
//!   `POST /api/vault/merge`.
//!
//! Every DTO is plain JSON without any desktop file-path concept, so the same
//! frontend code runs in the browser build.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Emitter, State};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, MaybeTlsStream, WebSocketStream};

use znotes_core::db;
use znotes_core::db::block::blocks_for_node;
use znotes_core::db::node_type::NoteType;
use znotes_core::default_folder::DEFAULT_FOLDER_TITLE;
use znotes_core::recovery::now_iso8601;
use znotes_core::seed::{TUTORIAL_BODY, TUTORIAL_TITLE, WELCOME_BODY, WELCOME_TITLE};
use znotes_core::tags::{self, TagRegistry, TAGS_ATTRIBUTE, INLINE_TAGS_ATTRIBUTE};
use znotes_core::transport::ServerEndpoint;
use znotes_core::write_atomic;
use znotes_sync::block_sync::{
    apply_ack_results, apply_remote_ops, diff_blocks, BlockDoc, BlockOp, BlockOpResult,
};
use znotes_sync::text_patch::{apply_text_patch, diff_text_patch, text_fingerprint, TextPatch};

use super::devices::{
    self, endpoint_of, http_error, http_request, network_failure, parse_json, ready_account_for,
    ready_account_for_refreshed, LocalAccount, HttpResponse,
};
use super::{AppError, ErrorCode};
use crate::state::{AppState, VaultPaths};

/// Event emitted when a remote snapshot changed the local vault.
pub const VAULT_CHANGED_EVENT: &str = "vault:changed";
/// Event emitted whenever the live channel's connection state changes.
pub const VAULT_SYNC_STATUS_EVENT: &str = "vault:sync-status";
/// File name of the local sync bookkeeping under `<vault>/.znotes/sync/`.
const RECORD_FILE: &str = "vault-sync.json";
/// Format version of that file.
const RECORD_VERSION: u32 = 1;
/// How many rolling database backups live apply keeps under `sync/`.
const MAX_BACKUPS: usize = 5;
/// WebSocket connect / first-frame timeout.
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Interval between client keepalive pings.
const WS_PING_INTERVAL: Duration = Duration::from_secs(25);
/// Maximum reconnect backoff.
const WS_MAX_BACKOFF_SECS: u64 = 15;
/// How long a connection must have stayed up before the reconnect backoff
/// starts over. A connection revoked right after opening keeps doubling the
/// backoff, so a server that rejects every fresh token cannot be hammered.
const LIVE_HEALTHY_CONNECTION_SECS: u64 = 5;
/// How often the worker compares the local fingerprint with the synced one.
const PUSH_POLL_INTERVAL_MS: u64 = 2000;
/// How long a `save` may wait for `ack` / `conflict` before reconnecting.
const SAVE_RESPONSE_TIMEOUT: Duration = Duration::from_secs(20);
/// How often an idle live session asks the server for a fresh full snapshot
/// (`{"type":"pull"}`). Realtime `note-text` frames keep edits fast; this
/// periodic whole-vault reconcile keeps them accurate (a missed frame, a
/// failed reconnect or another device's structural change is caught here).
const RECONCILE_INTERVAL_MS: u64 = 15_000;
/// Poll interval of the live socket while no realtime note edit is pending.
const LIVE_POLL_IDLE_MS: u64 = 120;
/// Poll interval while a note edit is queued or awaiting its `note-ack`
/// (about one frame per 30–50 ms so typing reaches the server promptly).
const LIVE_POLL_ACTIVE_MS: u64 = 35;
/// How long a `note-text` frame may wait for `note-ack` / `note-conflict` /
/// `note-error` before the worker reconnects and resends it.
const NOTE_ACK_TIMEOUT: Duration = Duration::from_secs(5);

/* -------------------------------------------------------------------------- */
/* DTOs                                                                        */
/* -------------------------------------------------------------------------- */

/// One folder in a vault snapshot (server wire shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct VaultFolderSnapshot {
    /// Stable node uid shared with the local database and the server.
    pub uid: String,
    /// Parent folder uid; `None` for a root folder.
    #[serde(default)]
    pub parent_uid: Option<String>,
    #[serde(default)]
    pub title: String,
    #[specta(type = f64)]
    #[serde(default)]
    pub sort: i64,
    #[serde(default)]
    pub created_at: String,
}

/// One note in a vault snapshot (server wire shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct VaultNoteSnapshot {
    pub uid: String,
    /// Parent folder uid; always a folder (orphans are re-homed to `默认`).
    #[serde(default)]
    pub parent_uid: String,
    #[serde(default)]
    pub title: String,
    #[serde(default = "default_note_type")]
    pub note_type: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[specta(type = f64)]
    #[serde(default)]
    pub sort: i64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    /// Full Markdown body (the editor stores it as one paragraph block).
    #[serde(default)]
    pub markdown: String,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Custom attributes keyed by attribute name (system tag attributes are
    /// carried in [`Self::tags`] instead).
    #[serde(default)]
    pub attributes: BTreeMap<String, String>,
}

fn default_note_type() -> String {
    "text".to_string()
}

/// Editor preferences inside a synced snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct VaultEditorPreferencesSnapshot {
    #[serde(default = "default_autosave_delay_ms")]
    pub autosave_delay_ms: u32,
    #[serde(default = "default_snapshot_interval_ms")]
    pub snapshot_interval_ms: u32,
    #[serde(default)]
    pub first_line_indent: bool,
}

fn default_autosave_delay_ms() -> u32 {
    znotes_core::ai::EditorPreferences::default().autosave_delay_ms
}

fn default_snapshot_interval_ms() -> u32 {
    znotes_core::ai::EditorPreferences::default().snapshot_interval_ms
}

impl Default for VaultEditorPreferencesSnapshot {
    fn default() -> Self {
        let defaults = znotes_core::ai::EditorPreferences::default();
        Self {
            autosave_delay_ms: defaults.autosave_delay_ms,
            snapshot_interval_ms: defaults.snapshot_interval_ms,
            first_line_indent: defaults.first_line_indent,
        }
    }
}

/// AI provider config inside a synced snapshot. Includes the API key so the
/// same account's devices share one configuration; the key never enters
/// Markdown exports or `note-<id>` documents.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Default)]
pub struct VaultAiConfigSnapshot {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub context_length: Option<u32>,
    #[serde(default)]
    pub supports_images: bool,
    #[serde(default)]
    pub temperature: Option<f64>,
    #[serde(default)]
    pub updated_at: String,
}

/// Synced preferences carried in the vault snapshot (`preferences` field).
/// Machine-level state (device id, window layout, MCP ports) is excluded.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Default)]
pub struct VaultPreferencesSnapshot {
    #[serde(default)]
    pub theme: Option<String>,
    #[serde(default)]
    pub editor: VaultEditorPreferencesSnapshot,
    #[serde(default)]
    pub ai: VaultAiConfigSnapshot,
    #[serde(default)]
    pub updated_at: String,
}

impl From<&znotes_core::ai::Preferences> for VaultPreferencesSnapshot {
    fn from(value: &znotes_core::ai::Preferences) -> Self {
        let normalized = value.clone().normalized();
        Self {
            theme: normalized.theme,
            editor: VaultEditorPreferencesSnapshot {
                autosave_delay_ms: normalized.editor.autosave_delay_ms,
                snapshot_interval_ms: normalized.editor.snapshot_interval_ms,
                first_line_indent: normalized.editor.first_line_indent,
            },
            ai: VaultAiConfigSnapshot {
                provider: normalized.ai.provider,
                base_url: normalized.ai.base_url,
                api_key: normalized.ai.api_key,
                model: normalized.ai.model,
                context_length: normalized.ai.context_length,
                supports_images: normalized.ai.supports_images,
                temperature: normalized.ai.temperature,
                updated_at: normalized.ai.updated_at,
            },
            updated_at: normalized.updated_at,
        }
    }
}

impl From<&VaultPreferencesSnapshot> for znotes_core::ai::Preferences {
    fn from(value: &VaultPreferencesSnapshot) -> Self {
        let editor_defaults = znotes_core::ai::EditorPreferences::default();
        let autosave = if value.editor.autosave_delay_ms == 0 {
            editor_defaults.autosave_delay_ms
        } else {
            value.editor.autosave_delay_ms
        };
        let snapshot_ms = if value.editor.snapshot_interval_ms == 0 {
            editor_defaults.snapshot_interval_ms
        } else {
            value.editor.snapshot_interval_ms
        };
        znotes_core::ai::Preferences {
            theme: value.theme.clone(),
            editor: znotes_core::ai::EditorPreferences {
                autosave_delay_ms: autosave,
                snapshot_interval_ms: snapshot_ms,
                first_line_indent: value.editor.first_line_indent,
            },
            ai: znotes_core::ai::AiConfig {
                provider: value.ai.provider.clone(),
                base_url: value.ai.base_url.clone(),
                api_key: value.ai.api_key.clone(),
                model: value.ai.model.clone(),
                context_length: value.ai.context_length,
                supports_images: value.ai.supports_images,
                temperature: value.ai.temperature,
                updated_at: value.ai.updated_at.clone(),
            },
            updated_at: value.updated_at.clone(),
        }
        .normalized()
    }
}

/// A complete vault snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Default)]
pub struct VaultSnapshotDto {
    #[specta(type = f64)]
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub folders: Vec<VaultFolderSnapshot>,
    #[serde(default)]
    pub notes: Vec<VaultNoteSnapshot>,
    /// Synced preferences (theme, editor timings, AI provider config).
    /// Absent on legacy snapshots and on vaults that never saved preferences.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferences: Option<VaultPreferencesSnapshot>,
}

/// Folder / note totals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct VaultCountsDto {
    pub folders: u32,
    pub notes: u32,
}

/// What applying a snapshot wrote to the local database.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct ApplyReportDto {
    pub nodes: u32,
    pub folders: u32,
    pub notes: u32,
}

/// Recommended first-sync action.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum VaultSyncRecommendation {
    /// Cloud is empty (or missing): overwrite it with the local vault.
    UploadLocal,
    /// Local only has the seeded notes: overwrite it with the cloud vault.
    PullCloud,
    /// Both sides hold real data: let the user pick.
    Choose,
}

/// Result of comparing the local and cloud state before a sync.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct VaultSyncStateDto {
    /// Local holds only the `默认` folder and the two untouched seeded notes.
    pub local_is_pristine: bool,
    pub local_counts: VaultCountsDto,
    /// `GET /api/vault` answered `exists: true`.
    pub cloud_exists: bool,
    #[specta(type = f64)]
    pub cloud_version: Option<i64>,
    pub cloud_counts: VaultCountsDto,
    pub recommendation: VaultSyncRecommendation,
    /// This account + server already completed a first sync on this machine and
    /// both sides still match the recorded version.
    pub already_synced: bool,
    /// This account + server completed a first sync on this machine at least once.
    pub initialized: bool,
    pub email: Option<String>,
    #[specta(type = f64)]
    pub last_synced_at: Option<i64>,
    pub server_url: String,
    /// Live channel state (`offline` / `connecting` / `connected` / `error`).
    pub live_phase: String,
    pub live_connected: bool,
    /// Local directory tree (folders + notes) for the sync dialog.
    #[serde(default)]
    pub local_tree: VaultTreeDto,
    /// Cloud directory tree (folders + notes) when the server answered.
    #[serde(default)]
    pub cloud_tree: VaultTreeDto,
}

/// Outcome of upload / pull / merge-apply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct VaultSyncResultDto {
    #[specta(type = f64)]
    pub version: i64,
    pub counts: VaultCountsDto,
    pub applied: ApplyReportDto,
    pub initialized: bool,
    #[specta(type = f64)]
    pub last_synced_at: i64,
    pub action: String,
}

/// One row of a directory tree rendered from a snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct VaultTreeItemDto {
    pub uid: String,
    pub parent_uid: Option<String>,
    pub title: String,
    /// `folder` or `note`.
    pub kind: String,
    pub depth: u32,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// A flattened directory tree plus its totals.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
pub struct VaultTreeDto {
    pub items: Vec<VaultTreeItemDto>,
    pub counts: VaultCountsDto,
    #[serde(default)]
    pub latest_updated_at: Option<String>,
}

/// One changed (or unchanged) item in the merge preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct VaultSyncChangeDto {
    /// `added`, `updated`, `unchanged`, `local-only` or `remote-only`.
    pub kind: String,
    /// `folder` or `note`.
    pub item_kind: String,
    pub uid: String,
    pub title: String,
    /// `local`, `cloud`, `both` or `none` — where the surviving copy comes from.
    pub source: String,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Three-way preview returned before a merge is applied.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct VaultMergePreviewDto {
    pub local: VaultTreeDto,
    pub cloud: VaultTreeDto,
    pub merged: VaultTreeDto,
    pub merged_snapshot: VaultSnapshotDto,
    pub changes: Vec<VaultSyncChangeDto>,
    pub counts: VaultCountsDto,
    #[specta(type = f64)]
    pub cloud_version: i64,
    pub local_count: u32,
    pub cloud_count: u32,
}

/// Live channel connection state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct VaultLiveStatusDto {
    /// `offline` / `connecting` / `connected` / `syncing` / `error`.
    pub phase: String,
    pub connected: bool,
    pub server_url: Option<String>,
    pub last_error: Option<String>,
    #[specta(type = f64)]
    pub last_synced_at: Option<i64>,
    #[specta(type = f64)]
    pub last_version: Option<i64>,
}

/// Payload of the `vault:changed` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultChangedPayload {
    /// `remote`, `merge` or `pull`.
    pub reason: String,
    /// Note uids that were added or whose content changed.
    pub note_uids: Vec<String>,
    /// Local numeric ids of those notes (when still present locally), so the
    /// shell can refresh the open note without a second lookup.
    #[serde(default)]
    pub changed_note_ids: Vec<i32>,
    /// Node uids that no longer exist locally (deleted on another device).
    pub removed_uids: Vec<String>,
    pub version: i64,
    /// Realtime `note-text` edits carry the new body and its server revision
    /// stamp so the shell can fold the change in place without asking the
    /// backend for the note again (`get_note` + attachment materialization).
    /// Older listeners ignore the extra fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/* -------------------------------------------------------------------------- */
/* Local sync record                                                           */
/* -------------------------------------------------------------------------- */

/// Bookkeeping persisted at `<vault>/.znotes/sync/vault-sync.json`.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct VaultSyncRecord {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    server_url: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    last_version: Option<i64>,
    #[serde(default)]
    fingerprint: Option<String>,
    #[serde(default)]
    initialized_for: Option<String>,
    #[serde(default)]
    last_synced_at: Option<i64>,
    #[serde(default)]
    last_action: Option<String>,
}

impl VaultSyncRecord {
    /// Identity key scoping the record to one server + account pair.
    fn identity_key(server_url: &str, user_id: &str) -> String {
        format!("{}|{}", server_url.trim(), user_id.trim())
    }

    fn initialized(&self, identity: &str) -> bool {
        self.initialized_for.as_deref() == Some(identity)
    }
}

fn vault_root_of(db_path: &str) -> PathBuf {
    znotes_core::recovery::vault_root_for_db(db_path)
}

fn sync_dir_for_db(db_path: &str) -> PathBuf {
    vault_root_of(db_path).join(".znotes").join("sync")
}

fn read_record(db_path: &str) -> VaultSyncRecord {
    let path = sync_dir_for_db(db_path).join(RECORD_FILE);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<VaultSyncRecord>(&text).ok())
        .filter(|record| record.version <= RECORD_VERSION)
        .unwrap_or_default()
}

fn write_record(db_path: &str, mut record: VaultSyncRecord) -> Result<(), AppError> {
    record.version = RECORD_VERSION;
    let dir = sync_dir_for_db(db_path);
    std::fs::create_dir_all(&dir).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法保存同步记录", error.to_string())
    })?;
    let text = serde_json::to_vec_pretty(&record).map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "无法序列化同步记录", error.to_string())
    })?;
    write_atomic(&dir.join(RECORD_FILE), &text).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法保存同步记录", error.to_string())
    })
}

/// Whether the currently open vault + signed-in account has completed a
/// whole-vault first sync on this machine (`initialized_for` matches).
///
/// Once true, whole-vault sync (snapshot + `/api/web/vault` WebSocket) is the
/// only channel: the legacy per-document `/sync` pipeline must become a no-op
/// so it neither writes `note-<id>` documents the server does not map nor
/// replays stale queued bodies.
pub(crate) fn vault_sync_initialized(state: &AppState) -> bool {
    let Some(vault) = state.vault() else {
        return false;
    };
    let db_path = vault.db_path.to_string_lossy().into_owned();
    let account = LocalAccount::load(&vault);
    let Some(user_id) = account
        .tokens
        .as_ref()
        .map(|tokens| tokens.user_id.clone())
        .filter(|id| !id.is_empty())
    else {
        return false;
    };
    let server = account.profile.server_url.clone().unwrap_or_default();
    let identity = VaultSyncRecord::identity_key(&server, &user_id);
    read_record(&db_path).initialized(&identity)
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0)
}

fn open_conn(db_path: &str) -> Result<Connection, AppError> {
    db::open_db(db_path).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法打开本地笔记库", error.to_string())
    })
}

fn map_db_err(context: &str, error: impl std::fmt::Display) -> AppError {
    AppError::with_detail(ErrorCode::Internal, context, error.to_string())
}

/* -------------------------------------------------------------------------- */
/* Snapshot helpers                                                            */
/* -------------------------------------------------------------------------- */

/// Note markdown from its blocks: a single paragraph is the whole body; several
/// blocks are joined with blank lines in document order.
fn markdown_from_blocks(blocks: &[znotes_core::db::Block]) -> String {
    if blocks.len() == 1 {
        return blocks[0].content.clone();
    }
    let mut parts: Vec<&str> = Vec::new();
    for block in blocks {
        let content = block.content.trim_end_matches('\n');
        if !content.trim().is_empty() {
            parts.push(content);
        }
    }
    parts.join("\n\n")
}

fn read_note_markdown(conn: &Connection, node_id: i64) -> String {
    blocks_for_node(conn, node_id)
        .map(|blocks| markdown_from_blocks(&blocks))
        .unwrap_or_default()
}

fn valid_note_type(raw: &str) -> String {
    NoteType::parse(raw)
        .map(|kind| kind.as_str().to_string())
        .unwrap_or_else(|_| "text".to_string())
}

/// Canonical content hash used to detect real changes (independent of one
/// side's ordering and of tag-list order).
///
/// Tags are sorted (and deduplicated) before hashing: the local database keeps
/// tag assignments in insertion order, and an apply/re-export round trip may
/// legitimately reorder them (snapshot tags first, inline `#tag`s appended).
/// Order-only differences must never look like a content change, or the live
/// worker would keep pushing an unchanged vault.
fn snapshot_fingerprint(snapshot: &VaultSnapshotDto) -> String {
    snapshot_fingerprint_with(snapshot, false)
}

/// Whole-vault fingerprint that ignores each note's `updated_at` stamp.
///
/// A realtime `note-text` ack stamps a new server revision on the note while
/// the local cache keeps the autosave stamp; the content is identical but the
/// full fingerprint differs. Comparing this content fingerprint tells the live
/// worker when the only difference is that revision stamp, so it can adopt the
/// server stamp instead of pushing a redundant whole-vault save or merge.
fn snapshot_content_fingerprint(snapshot: &VaultSnapshotDto) -> String {
    snapshot_fingerprint_with(snapshot, true)
}

fn snapshot_fingerprint_with(snapshot: &VaultSnapshotDto, ignore_note_updated: bool) -> String {
    let mut folders = snapshot.folders.clone();
    folders.sort_by(|a, b| a.uid.cmp(&b.uid));
    let mut notes = snapshot.notes.clone();
    notes.sort_by(|a, b| a.uid.cmp(&b.uid));
    for note in &mut notes {
        note.tags.sort();
        note.tags.dedup();
        if ignore_note_updated {
            note.updated_at.clear();
        }
    }
    let preferences = snapshot.preferences.as_ref().map(|prefs| {
        znotes_core::ai::Preferences::from(prefs).normalized()
    });
    let canonical = serde_json::json!({
        "folders": folders,
        "notes": notes,
        "preferences": preferences,
    });
    let bytes = serde_json::to_vec(&canonical).unwrap_or_default();
    blake3::hash(&bytes).to_hex().to_string()
}

fn snapshot_counts(snapshot: &VaultSnapshotDto) -> VaultCountsDto {
    VaultCountsDto {
        folders: snapshot.folders.len() as u32,
        notes: snapshot.notes.len() as u32,
    }
}

/* -------------------------------------------------------------------------- */
/* Line-level three-way merge for realtime note bodies                        */
/* -------------------------------------------------------------------------- */

/// A line with its own terminator kept (`\n`, `\r\n`, `\r`, or empty for a
/// final line without a newline).
#[derive(Debug, Clone, PartialEq, Eq)]
struct MergeLine {
    text: String,
    eol: String,
}

/// A change block turning `base` into one side, in base-line coordinates.
/// An empty base range (`start == end`) is an insertion.
#[derive(Debug, Clone, PartialEq, Eq)]
struct MergeHunk {
    base_start: usize,
    base_end: usize,
    lines: Vec<MergeLine>,
}

const MAX_MERGE_LCS_CELLS: usize = 4_000_000;

fn parse_merge_lines(text: &str) -> Vec<MergeLine> {
    let mut lines = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            lines.push(MergeLine { text: text[start..i].to_string(), eol: "\n".to_string() });
            start = i + 1;
        } else if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                lines.push(MergeLine { text: text[start..i].to_string(), eol: "\r\n".to_string() });
                i += 1;
                start = i + 1;
            } else {
                lines.push(MergeLine { text: text[start..i].to_string(), eol: "\r".to_string() });
                start = i + 1;
            }
        }
        i += 1;
    }
    if start < bytes.len() {
        lines.push(MergeLine { text: text[start..].to_string(), eol: String::new() });
    }
    lines
}

/// LCS alignment of two line lists compared by content. Returns `None` when
/// the table would be too large (the caller treats the middle as one block).
fn lcs_matches(a: &[MergeLine], b: &[MergeLine]) -> Option<Vec<(usize, usize)>> {
    let n = a.len();
    let m = b.len();
    if n == 0 || m == 0 {
        return Some(Vec::new());
    }
    if n.saturating_mul(m) > MAX_MERGE_LCS_CELLS {
        return None;
    }
    let w = m + 1;
    let mut dp = vec![0u32; (n + 1) * w];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * w + j] = if a[i].text == b[j].text {
                dp[(i + 1) * w + j + 1] + 1
            } else {
                dp[(i + 1) * w + j].max(dp[i * w + j + 1])
            };
        }
    }
    let mut out = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if a[i].text == b[j].text {
            out.push((i, j));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * w + j] >= dp[i * w + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    Some(out)
}

/// Change blocks turning `base` into `side`.
fn diff_merge_hunks(base: &[MergeLine], side: &[MergeLine]) -> Vec<MergeHunk> {
    let n = base.len();
    let m = side.len();
    let mut prefix = 0usize;
    while prefix < n && prefix < m && base[prefix].text == side[prefix].text {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < n - prefix
        && suffix < m - prefix
        && base[n - 1 - suffix].text == side[m - 1 - suffix].text
    {
        suffix += 1;
    }
    let base_middle = n - prefix - suffix;
    let side_middle = m - prefix - suffix;
    if base_middle == 0 && side_middle == 0 {
        return Vec::new();
    }
    let base_mid = &base[prefix..prefix + base_middle];
    let side_mid = &side[prefix..prefix + side_middle];
    let Some(matches) = lcs_matches(base_mid, side_mid) else {
        return vec![MergeHunk {
            base_start: prefix,
            base_end: prefix + base_middle,
            lines: side_mid.to_vec(),
        }];
    };
    let mut hunks = Vec::new();
    let (mut base_pos, mut side_pos) = (0usize, 0usize);
    for (mi, mj) in matches.into_iter().chain(std::iter::once((base_middle, side_middle))) {
        if mi > base_pos || mj > side_pos {
            hunks.push(MergeHunk {
                base_start: prefix + base_pos,
                base_end: prefix + mi,
                lines: side_mid[side_pos..mj].to_vec(),
            });
        }
        base_pos = mi + 1;
        side_pos = mj + 1;
    }
    hunks
}

/// Whether two change blocks touch the same base content. Two insertions never
/// conflict (both survive); an insertion strictly inside a replacement does.
fn merge_hunks_overlap(a: &MergeHunk, b: &MergeHunk) -> bool {
    let a_insert = a.base_start == a.base_end;
    let b_insert = b.base_start == b.base_end;
    if a_insert && b_insert {
        return false;
    }
    if a_insert {
        return b.base_start < a.base_start && a.base_start < b.base_end;
    }
    if b_insert {
        return a.base_start < b.base_start && b.base_start < a.base_end;
    }
    a.base_start < b.base_end && b.base_start < a.base_end
}

fn first_merge_eol(lines: &[MergeLine]) -> String {
    lines
        .iter()
        .find(|line| !line.eol.is_empty())
        .map(|line| line.eol.clone())
        .unwrap_or_default()
}

fn join_merge_lines(lines: &[MergeLine], fallback_eol: &str) -> String {
    let mut out = String::new();
    for (index, line) in lines.iter().enumerate() {
        out.push_str(&line.text);
        if !line.eol.is_empty() {
            out.push_str(&line.eol);
        } else if index + 1 < lines.len() {
            out.push_str(fallback_eol);
        }
    }
    out
}

/// Line-level three-way merge of note Markdown bodies.
///
/// * `local == remote` → local;
/// * no base → the newer `updated_at` side wins (ties keep remote);
/// * `remote == base` → local; `local == base` → remote;
/// * otherwise both sides' edits against `base` are diffed by line (LCS) into
///   change blocks; non-overlapping blocks from both sides are applied; when
///   blocks overlap on the same base lines the side with the newer
///   `updated_at` wins (ties keep remote).
///
/// Lines keep their own endings (LF, CRLF or a lone CR) and a missing final
/// newline is preserved, so lines neither side touched are never reformatted.
pub(crate) fn merge_note_text(
    base: Option<&str>,
    local: &str,
    remote: &str,
    local_updated_at: &str,
    remote_updated_at: &str,
) -> String {
    if local == remote {
        return local.to_string();
    }
    let Some(base) = base else {
        // ISO-8601 UTC strings sort chronologically as plain text; ties keep
        // the remote (server-authoritative) copy.
        return if local_updated_at > remote_updated_at {
            local.to_string()
        } else {
            remote.to_string()
        };
    };
    if remote == base {
        return local.to_string();
    }
    if local == base {
        return remote.to_string();
    }
    let local_newer = local_updated_at > remote_updated_at;
    let base_lines = parse_merge_lines(base);
    let local_lines = parse_merge_lines(local);
    let remote_lines = parse_merge_lines(remote);
    let local_hunks = diff_merge_hunks(&base_lines, &local_lines);
    let remote_hunks = diff_merge_hunks(&base_lines, &remote_lines);
    let kept_local: Vec<MergeHunk> = if local_newer {
        local_hunks.clone()
    } else {
        local_hunks
            .iter()
            .filter(|hunk| !remote_hunks.iter().any(|other| merge_hunks_overlap(hunk, other)))
            .cloned()
            .collect()
    };
    let kept_remote: Vec<MergeHunk> = if local_newer {
        remote_hunks
            .iter()
            .filter(|hunk| !local_hunks.iter().any(|other| merge_hunks_overlap(hunk, other)))
            .cloned()
            .collect()
    } else {
        remote_hunks.clone()
    };

    let mut local_inserts: BTreeMap<usize, Vec<MergeLine>> = BTreeMap::new();
    let mut remote_inserts: BTreeMap<usize, Vec<MergeLine>> = BTreeMap::new();
    let mut replace_at: BTreeMap<usize, MergeHunk> = BTreeMap::new();
    for hunk in &kept_local {
        if hunk.base_start == hunk.base_end {
            local_inserts
                .entry(hunk.base_start)
                .or_default()
                .extend(hunk.lines.iter().cloned());
        } else {
            replace_at.insert(hunk.base_start, hunk.clone());
        }
    }
    for hunk in &kept_remote {
        if hunk.base_start == hunk.base_end {
            remote_inserts
                .entry(hunk.base_start)
                .or_default()
                .extend(hunk.lines.iter().cloned());
        } else {
            replace_at.entry(hunk.base_start).or_insert_with(|| hunk.clone());
        }
    }

    let mut merged: Vec<MergeLine> = Vec::new();
    let mut cursor = 0usize;
    while cursor <= base_lines.len() {
        if let Some(insert) = local_inserts.get(&cursor) {
            merged.extend(insert.iter().cloned());
        }
        if let Some(insert) = remote_inserts.get(&cursor) {
            merged.extend(insert.iter().cloned());
        }
        if cursor == base_lines.len() {
            break;
        }
        if let Some(replacement) = replace_at.get(&cursor) {
            merged.extend(replacement.lines.iter().cloned());
            cursor = (cursor + 1).max(replacement.base_end);
            continue;
        }
        merged.push(base_lines[cursor].clone());
        cursor += 1;
    }
    let fallback = {
        let base_eol = first_merge_eol(&base_lines);
        if !base_eol.is_empty() {
            base_eol
        } else {
            let local_eol = first_merge_eol(&local_lines);
            if !local_eol.is_empty() {
                local_eol
            } else {
                let remote_eol = first_merge_eol(&remote_lines);
                if !remote_eol.is_empty() {
                    remote_eol
                } else {
                    "\n".to_string()
                }
            }
        }
    };
    join_merge_lines(&merged, &fallback)
}

/// Repair a snapshot so it always satisfies the vault's structural rules:
///
/// * folder uids are unique and non-empty; parent links only point at folders,
///   cycles / missing parents are lifted to the root;
/// * exactly one root folder titled `默认` is kept (duplicate `默认` roots from
///   two devices are unified, their children re-parented to the first one);
/// * every note sits in a folder (orphans fall back to `默认`);
/// * note uids are unique; timestamps and `note_type` are filled in.
///
/// Returns the repaired snapshot plus the uid of the default folder.
pub(crate) fn normalize_snapshot(snapshot: &VaultSnapshotDto) -> (VaultSnapshotDto, String) {
    let now = now_iso8601();
    // 1. Folders: dedupe by uid, fill missing uids/timestamps.
    let mut folders: Vec<VaultFolderSnapshot> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for folder in &snapshot.folders {
        let mut folder = folder.clone();
        if folder.uid.trim().is_empty() || !seen.insert(folder.uid.clone()) {
            if folder.uid.trim().is_empty() {
                folder.uid = db::new_uid();
                seen.insert(folder.uid.clone());
            } else {
                continue;
            }
        }
        if folder.created_at.trim().is_empty() {
            folder.created_at = now.clone();
        }
        folders.push(folder);
    }

    // 2. Parent links must name a folder and cannot loop.
    let folder_uids: HashSet<String> = folders.iter().map(|f| f.uid.clone()).collect();
    let parent_of: HashMap<String, Option<String>> = folders
        .iter()
        .map(|f| (f.uid.clone(), f.parent_uid.clone()))
        .collect();
    let folder_count = folders.len();
    for folder in &mut folders {
        let mut parent = folder
            .parent_uid
            .clone()
            .filter(|uid| uid != &folder.uid && folder_uids.contains(uid));
        if let Some(pid) = parent.clone() {
            // Walk up; a cycle or dangling link lifts the folder to the root.
            let mut cursor = Some(pid.clone());
            let mut steps = 0usize;
            while let Some(current) = cursor {
                if current == folder.uid || steps > folder_count + 1 {
                    parent = None;
                    break;
                }
                steps += 1;
                cursor = parent_of.get(&current).cloned().flatten();
            }
        }
        folder.parent_uid = parent;
    }

    // 3. Unify root folders titled `默认`: keep the first, re-home the rest.
    let mut canonical_default: Option<String> = None;
    let mut renamed: HashMap<String, String> = HashMap::new();
    for folder in &folders {
        if folder.parent_uid.is_none() && folder.title.trim() == DEFAULT_FOLDER_TITLE {
            match &canonical_default {
                None => canonical_default = Some(folder.uid.clone()),
                Some(first) => {
                    renamed.insert(folder.uid.clone(), first.clone());
                }
            }
        }
    }
    if !renamed.is_empty() {
        folders.retain(|folder| !renamed.contains_key(&folder.uid));
        for folder in &mut folders {
            if let Some(parent) = folder.parent_uid.as_mut() {
                if let Some(mapped) = renamed.get(parent) {
                    *parent = mapped.clone();
                }
            }
        }
    }
    let default_uid = canonical_default.unwrap_or_else(|| {
        let uid = db::new_uid();
        folders.push(VaultFolderSnapshot {
            uid: uid.clone(),
            parent_uid: None,
            title: DEFAULT_FOLDER_TITLE.to_string(),
            sort: 0,
            created_at: now.clone(),
        });
        uid
    });
    let folder_uids: HashSet<String> = folders.iter().map(|f| f.uid.clone()).collect();

    // 4. Notes: unique uids, parent must be a folder (orphans -> 默认).
    let mut notes: Vec<VaultNoteSnapshot> = Vec::new();
    let mut seen_notes: HashSet<String> = HashSet::new();
    for note in &snapshot.notes {
        let mut note = note.clone();
        if note.uid.trim().is_empty() || !seen_notes.insert(note.uid.clone()) {
            if note.uid.trim().is_empty() {
                note.uid = db::new_uid();
                seen_notes.insert(note.uid.clone());
            } else {
                continue;
            }
        }
        let mapped_parent = renamed.get(&note.parent_uid).cloned();
        note.parent_uid = mapped_parent.unwrap_or_else(|| {
            if folder_uids.contains(&note.parent_uid) {
                note.parent_uid.clone()
            } else {
                default_uid.clone()
            }
        });
        note.note_type = valid_note_type(&note.note_type);
        if note.created_at.trim().is_empty() {
            note.created_at = now.clone();
        }
        if note.updated_at.trim().is_empty() {
            note.updated_at = note.created_at.clone();
        }
        note.tags = note
            .tags
            .into_iter()
            .filter_map(|tag| {
                let trimmed = tag.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    // Canonical path form, mirroring `assign_tag`'s normalisation
                    // so an apply/export round trip never changes a tag's spelling.
                    Some(tags::normalize_tag(trimmed).unwrap_or_else(|_| trimmed.to_string()))
                }
            })
            .collect();
        note.attributes.retain(|name, _| {
            let name = name.trim();
            !name.is_empty() && name != TAGS_ATTRIBUTE && name != INLINE_TAGS_ATTRIBUTE
        });
        notes.push(note);
    }

    // Deterministic ordering: folders by (sort, uid); notes by parent + sort.
    folders.sort_by(|a, b| a.sort.cmp(&b.sort).then_with(|| a.uid.cmp(&b.uid)));
    notes.sort_by(|a, b| {
        a.parent_uid
            .cmp(&b.parent_uid)
            .then_with(|| a.sort.cmp(&b.sort))
            .then_with(|| a.uid.cmp(&b.uid))
    });

    (
        VaultSnapshotDto {
            version: snapshot.version,
            folders,
            notes,
            preferences: snapshot.preferences.clone().map(|prefs| {
                VaultPreferencesSnapshot::from(&znotes_core::ai::Preferences::from(&prefs))
            }),
        },
        default_uid,
    )
}

/* -------------------------------------------------------------------------- */
/* Export: local database -> snapshot                                          */
/* -------------------------------------------------------------------------- */

/// Preferences to embed in a snapshot exported from `conn`, or `None` when
/// the vault has no preferences file yet (legacy snapshots keep their shape).
fn snapshot_preferences_for_conn(conn: &Connection) -> Option<VaultPreferencesSnapshot> {
    let path = conn.path()?;
    if path.is_empty() || path == ":memory:" {
        return None;
    }
    let root = znotes_core::recovery::vault_root_for_db(path);
    if !znotes_core::ai::preferences_path(&root).exists() {
        return None;
    }
    Some(VaultPreferencesSnapshot::from(&super::ai::preferences_for_export(path)))
}

/// Build the local vault snapshot from an open database.
pub(crate) fn export_snapshot_core(
    conn: &Connection,
    version: i64,
) -> Result<VaultSnapshotDto, AppError> {
    let entries = znotes_core::tree::list_tree(conn).map_err(|error| map_db_err("读取目录树失败", error))?;
    let attributes = db::attr::list_attributes(conn).map_err(|error| map_db_err("读取属性失败", error))?;
    let custom_attribute_ids: HashSet<i64> = attributes
        .iter()
        .filter(|attribute| {
            attribute.name != TAGS_ATTRIBUTE && attribute.name != INLINE_TAGS_ATTRIBUTE
        })
        .collect::<Vec<_>>()
        .iter()
        .map(|attribute| attribute.id)
        .collect();
    let attribute_names: HashMap<i64, String> = attributes
        .iter()
        .map(|attribute| (attribute.id, attribute.name.clone()))
        .collect();

    // Live nodes in a stable order; parent uids only ever name folders.
    let uid_by_id: HashMap<i64, String> = entries
        .iter()
        .map(|entry| (entry.node.id, entry.node.uid.clone()))
        .collect();
    let folder_uids: HashSet<String> = entries
        .iter()
        .filter(|entry| entry.node.node_type == "folder")
        .map(|entry| entry.node.uid.clone())
        .collect();

    let mut folders = Vec::new();
    let mut notes = Vec::new();
    for entry in &entries {
        let node = &entry.node;
        if node.node_type == "folder" {
            let parent_uid = node
                .parent_id
                .and_then(|parent| uid_by_id.get(&parent).cloned())
                .filter(|uid| folder_uids.contains(uid));
            folders.push(VaultFolderSnapshot {
                uid: node.uid.clone(),
                parent_uid,
                title: node.title.clone(),
                sort: node.sort,
                created_at: node.created_at.clone(),
            });
        } else if node.node_type == "note" {
            let parent_uid = node
                .parent_id
                .and_then(|parent| uid_by_id.get(&parent).cloned())
                .filter(|uid| folder_uids.contains(uid))
                .unwrap_or_default();
            let markdown = read_note_markdown(conn, node.id);
            let tags = tags::note_tags(conn, node.id).unwrap_or_default();
            let mut attributes_map: BTreeMap<String, String> = BTreeMap::new();
            if let Ok(values) = db::attr::attribute_values(conn, node.id) {
                for value in values {
                    if !custom_attribute_ids.contains(&value.attribute_id) {
                        continue;
                    }
                    if let (Some(name), Some(raw)) =
                        (attribute_names.get(&value.attribute_id), value.value)
                    {
                        attributes_map.insert(name.clone(), raw);
                    }
                }
            }
            let note_type: String = conn
                .query_row(
                    "SELECT note_type FROM nodes WHERE id = ?1",
                    [node.id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .ok()
                .flatten()
                .flatten()
                .map(|raw: String| valid_note_type(&raw))
                .unwrap_or_else(|| "text".to_string());
            notes.push(VaultNoteSnapshot {
                uid: node.uid.clone(),
                parent_uid,
                title: node.title.clone(),
                note_type,
                icon: node.icon.clone(),
                sort: node.sort,
                created_at: node.created_at.clone(),
                updated_at: node.updated_at.clone(),
                markdown,
                tags,
                attributes: attributes_map,
            });
        }
    }
    let preferences = snapshot_preferences_for_conn(conn);
    let raw = VaultSnapshotDto {
        version,
        folders,
        notes,
        preferences,
    };
    let (normalized, _) = normalize_snapshot(&raw);
    Ok(normalized)
}

/// Export the local vault as a server-shaped snapshot.
///
/// Before a first sync completes this also records the snapshot fingerprint in
/// `vault-sync.json` so the status check can tell whether local edits happened
/// since. During a live session the worker manages the record itself.
#[tauri::command]
pub fn export_vault_snapshot(state: State<'_, AppState>) -> Result<VaultSnapshotDto, AppError> {
    let db_path = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法导出笔记"))?
        .db_path;
    export_vault_snapshot_at(db_path.to_string_lossy().as_ref())
}

fn export_vault_snapshot_at(db_path: &str) -> Result<VaultSnapshotDto, AppError> {
    let conn = open_conn(db_path)?;
    let snapshot = export_snapshot_core(&conn, 0)?;
    let mut record = read_record(db_path);
    if record.last_version.is_none() {
        record.fingerprint = Some(snapshot_fingerprint(&snapshot));
        let _ = write_record(db_path, record);
    }
    Ok(snapshot)
}

/* -------------------------------------------------------------------------- */
/* Apply: snapshot -> local database                                           */
/* -------------------------------------------------------------------------- */

/// Copy the index database into `<vault>/.znotes/sync/backups/` with SQLite's
/// `VACUUM INTO` (a consistent copy even while WAL pages are pending), keeping
/// the most recent [`MAX_BACKUPS`] copies.
fn backup_database(conn: &Connection, db_path: &str) -> Result<(), AppError> {
    let dir = sync_dir_for_db(db_path).join("backups");
    std::fs::create_dir_all(&dir).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法创建本地备份目录", error.to_string())
    })?;
    let stamp = now_millis();
    let target = dir.join(format!("index-{stamp}.db"));
    let target_text = target.to_string_lossy().into_owned();
    if let Err(error) = conn.execute("VACUUM INTO ?1", [&target_text]) {
        // A failed backup must not block the sync, but try a plain copy too.
        let _ = std::fs::copy(db_path, &target);
        let _ = error;
    }
    let mut files: Vec<(u128, PathBuf)> = std::fs::read_dir(&dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let stamp = name
                        .strip_prefix("index-")
                        .and_then(|rest| rest.strip_suffix(".db"))
                        .and_then(|digits| digits.parse::<u128>().ok())?;
                    Some((stamp, entry.path()))
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by_key(|item| std::cmp::Reverse(item.0));
    for (_, stale) in files.into_iter().skip(MAX_BACKUPS) {
        let _ = std::fs::remove_file(stale);
    }
    Ok(())
}

/// Ensure a global attribute named `name` exists (creating it as `text` when
/// absent) and return its id.
fn ensure_attribute_id(conn: &Connection, name: &str) -> Result<i64, AppError> {
    if let Some(existing) = db::attr::get_attribute_by_name(conn, name)
        .map_err(|error| map_db_err("读取属性定义失败", error))?
    {
        return Ok(existing.id);
    }
    let uid = db::new_uid();
    conn.execute(
        "INSERT INTO attributes (uid, name, type, options) VALUES (?1, ?2, 'text', '[]')",
        params![uid, name],
    )
    .map_err(|error| map_db_err("创建属性定义失败", error))?;
    Ok(conn.last_insert_rowid())
}

/// Register tag definitions in `<vault>.znotes/tags.json` (best effort, mirrors
/// what an inline `#tag` save does).
fn register_tag_definitions(db_path: &str, tags: &[String]) {
    if tags.is_empty() {
        return;
    }
    let registry_path = tags::tags_path_for_db(db_path);
    let Ok(mut registry) = TagRegistry::load(&registry_path) else {
        return;
    };
    let mut changed = false;
    for tag in tags {
        if !registry.contains(tag) && registry.create(tag, None).is_ok() {
            changed = true;
        }
    }
    if changed {
        let _ = registry.save(&registry_path);
    }
}

/// Overwrite the local vault with `snapshot`, preserving the database row ids
/// of nodes whose uid already exists (so an open editor's note id stays valid).
///
/// Runs in one transaction; the database is copied into `sync/backups/` first.
/// Stale legacy `/sync` queues and crash drafts are dropped afterwards so the
/// old per-document pipeline can never push replaced content back.
pub(crate) fn apply_snapshot_core(
    db_path: &str,
    snapshot: &VaultSnapshotDto,
) -> Result<ApplyReportDto, AppError> {
    let (normalized, _default_uid) = normalize_snapshot(snapshot);
    let mut conn = open_conn(db_path)?;
    backup_database(&conn, db_path)?;
    // The FTS trigger rewrite runs in its own transaction and must precede ours.
    znotes_core::index::body::ensure_index_truncation(&conn)
        .map_err(|error| map_db_err("无法准备搜索索引", error))?;

    // Existing uid -> rowid (including trashed rows, so a revive keeps the id).
    let mut existing: HashMap<String, i64> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT uid, id FROM nodes")
            .map_err(|error| map_db_err("读取本地节点失败", error))?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))
            .map_err(|error| map_db_err("读取本地节点失败", error))?;
        for row in rows.flatten() {
            existing.insert(row.0, row.1);
        }
    }

    let tx = db::begin_immediate(&mut conn).map_err(|error| map_db_err("无法开始写入事务", error))?;
    let mut uid_to_id: HashMap<String, i64> = HashMap::new();
    let mut incoming_uids: HashSet<String> = HashSet::new();

    // Folders first: parents are inserted before children (normalize removed
    // cycles, so a few passes always terminate).
    let mut pending_folders = normalized.folders.clone();
    let mut passes = 0usize;
    while !pending_folders.is_empty() && passes <= normalized.folders.len() + 1 {
        passes += 1;
        let mut deferred = Vec::new();
        for folder in pending_folders {
            let parent_missing = folder
                .parent_uid
                .as_ref()
                .is_some_and(|parent| !uid_to_id.contains_key(parent));
            if parent_missing {
                deferred.push(folder);
                continue;
            }
            let parent_id = folder
                .parent_uid
                .as_ref()
                .and_then(|parent| uid_to_id.get(parent).copied());
            let id = match existing.get(&folder.uid).copied() {
                Some(id) => {
                    tx.execute(
                        "UPDATE nodes SET parent_id = ?1, type = 'folder', title = ?2, icon = NULL, \
                         sort = ?3, created_at = ?4, updated_at = ?4, deleted = 0, note_type = 'text' \
                         WHERE id = ?5",
                        params![parent_id, folder.title, folder.sort, folder.created_at, id],
                    )
                    .map_err(|error| map_db_err("写入文件夹失败", error))?;
                    id
                }
                None => {
                    tx.execute(
                        "INSERT INTO nodes (uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted, note_type) \
                         VALUES (?1, ?2, 'folder', ?3, NULL, ?4, ?5, ?5, 0, 'text')",
                        params![folder.uid, parent_id, folder.title, folder.sort, folder.created_at],
                    )
                    .map_err(|error| map_db_err("写入文件夹失败", error))?;
                    tx.last_insert_rowid()
                }
            };
            uid_to_id.insert(folder.uid.clone(), id);
            incoming_uids.insert(folder.uid.clone());
        }
        pending_folders = deferred;
    }
    // Anything still pending (defensive: normalize guarantees a parent exists)
    // becomes a root folder.
    for folder in pending_folders {
        let id = tx
            .execute(
                "INSERT INTO nodes (uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted, note_type) \
                 VALUES (?1, NULL, 'folder', ?2, NULL, ?3, ?4, ?4, 0, 'text')",
                params![folder.uid, folder.title, folder.sort, folder.created_at],
            )
            .map(|_| tx.last_insert_rowid())
            .map_err(|error| map_db_err("写入文件夹失败", error))?;
        uid_to_id.insert(folder.uid.clone(), id);
        incoming_uids.insert(folder.uid.clone());
    }

    // Notes and their single paragraph block.
    struct WrittenNote {
        node_id: i64,
        tags: Vec<String>,
    }
    let mut written_notes: Vec<WrittenNote> = Vec::new();
    for note in &normalized.notes {
        let parent_id = uid_to_id.get(&note.parent_uid).copied();
        let node_type = valid_note_type(&note.note_type);
        let id = match existing.get(&note.uid).copied() {
            Some(id) => {
                tx.execute(
                    "UPDATE nodes SET parent_id = ?1, type = 'note', title = ?2, icon = ?3, sort = ?4, \
                     created_at = ?5, updated_at = ?6, deleted = 0, note_type = ?7 WHERE id = ?8",
                    params![
                        parent_id,
                        note.title,
                        note.icon,
                        note.sort,
                        note.created_at,
                        note.updated_at,
                        node_type,
                        id
                    ],
                )
                .map_err(|error| map_db_err("写入笔记失败", error))?;
                id
            }
            None => {
                tx.execute(
                    "INSERT INTO nodes (uid, parent_id, type, title, icon, sort, created_at, updated_at, deleted, note_type) \
                     VALUES (?1, ?2, 'note', ?3, ?4, ?5, ?6, ?7, 0, ?8)",
                    params![
                        note.uid,
                        parent_id,
                        note.title,
                        note.icon,
                        note.sort,
                        note.created_at,
                        note.updated_at,
                        node_type
                    ],
                )
                .map_err(|error| map_db_err("写入笔记失败", error))?;
                tx.last_insert_rowid()
            }
        };
        uid_to_id.insert(note.uid.clone(), id);
        incoming_uids.insert(note.uid.clone());
        // Attachment rows are keyed by note, not by block: remember them so
        // rows whose stored file is still referenced by the synced body can be
        // kept (the cache files and `blobs` rows stay local either way).
        let previous_attachments = db::attachments_for_node(&tx, id)
            .map_err(|error| map_db_err("读取附件引用失败", error))?;
        // Replace the note's blocks with one paragraph holding the whole body.
        tx.execute("DELETE FROM blocks WHERE node_id = ?1", [id])
            .map_err(|error| map_db_err("替换笔记正文失败", error))?;
        tx.execute(
            "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
             VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
            params![db::new_uid(), id, note.markdown],
        )
        .map_err(|error| map_db_err("写入笔记正文失败", error))?;
        // Keep attachment rows still referenced by the new body; drop rows for
        // files the note no longer references (the shared blob rows are kept).
        // New notes have no previous rows, so nothing is inserted here — the
        // server-to-desktop download pass fills them in.
        let referenced: HashSet<String> =
            super::attachment_sync::extract_asset_references(&note.markdown)
                .into_iter()
                .collect();
        for row in previous_attachments {
            let name = row
                .path
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("")
                .trim();
            if !referenced.contains(name) {
                tx.execute("DELETE FROM attachments WHERE id = ?1", [row.id])
                    .map_err(|error| map_db_err("清理附件引用失败", error))?;
            }
        }
        // Custom attribute values are replaced wholesale for this note.
        tx.execute("DELETE FROM node_attr_values WHERE node_id = ?1", [id])
            .map_err(|error| map_db_err("清理属性值失败", error))?;
        for (name, value) in &note.attributes {
            let name = name.trim();
            if name.is_empty() || name == TAGS_ATTRIBUTE || name == INLINE_TAGS_ATTRIBUTE {
                continue;
            }
            let attribute_id = ensure_attribute_id(&tx, name)?;
            tx.execute(
                "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
                params![id, attribute_id, value],
            )
            .map_err(|error| map_db_err("写入属性值失败", error))?;
        }
        written_notes.push(WrittenNote {
            node_id: id,
            tags: note.tags.clone(),
        });
    }

    // Drop everything the snapshot does not contain (cascades to blocks, attr
    // values, attachments, links, whiteboards and relations).
    let stale: Vec<i64> = existing
        .iter()
        .filter(|(uid, _)| !incoming_uids.contains(*uid))
        .map(|(_, id)| *id)
        .collect();
    for id in stale {
        tx.execute("DELETE FROM nodes WHERE id = ?1", [id])
            .map_err(|error| map_db_err("移除旧节点失败", error))?;
    }
    // Folder attribute values are not part of a snapshot either.
    for folder in &normalized.folders {
        if let Some(id) = uid_to_id.get(&folder.uid) {
            tx.execute("DELETE FROM node_attr_values WHERE node_id = ?1", [id])
                .map_err(|error| map_db_err("清理文件夹属性失败", error))?;
        }
    }
    tx.commit().map_err(|error| map_db_err("提交同步事务失败", error))?;

    // Post-commit indexing: the snapshot's own tags (in their snapshot order)
    // and wiki links.
    //
    // Inline `#tag` extraction (`sync_inline_tags`) is deliberately NOT run
    // here: the snapshot's `tags` list is authoritative, and inventing extra
    // tags from the body would make `export(apply(snap))` differ from `snap`
    // for notes edited elsewhere (e.g. the browser RPC never fills `tags`).
    // A later local save still runs `sync_inline_tags` as usual.
    for written in &written_notes {
        let mut assigned: Vec<String> = Vec::new();
        for tag in &written.tags {
            let Ok(normalized) = tags::normalize_tag(tag) else {
                continue;
            };
            if assigned.iter().any(|existing| existing == &normalized) {
                continue;
            }
            match tags::assign_tag(&conn, written.node_id, &normalized) {
                Ok(next) => assigned = next,
                Err(_) => assigned.push(normalized),
            }
        }
        register_tag_definitions(db_path, &written.tags);
        if let Ok(blocks) = blocks_for_node(&conn, written.node_id) {
            for block in blocks {
                let _ = znotes_core::index::backlinks::reindex_block(&conn, block.id, &block.content);
            }
        }
    }
    // Snapshot tags may belong to inline-only notes too; make sure every tag is
    // represented in the tag catalogue.
    let all_tags: Vec<String> = normalized
        .notes
        .iter()
        .flat_map(|note| note.tags.iter().cloned())
        .collect();
    register_tag_definitions(db_path, &all_tags);
    // Preferences ride inside the snapshot; merge them into the local
    // preferences file (newest updated_at wins, API key preserved).
    if let Some(prefs) = normalized.preferences.as_ref() {
        let incoming = znotes_core::ai::Preferences::from(prefs);
        super::ai::apply_snapshot_preferences(db_path, Some(&incoming));
    }
    drop(conn);

    // The old per-document sync pipeline must not replay replaced content.
    let sync_dir = sync_dir_for_db(db_path);
    super::sync::reset_sync_cache(&sync_dir);
    // Crash drafts refer to old note ids and old bodies.
    let _ = std::fs::remove_dir_all(znotes_core::recovery::drafts_dir(vault_root_of(db_path)));

    Ok(ApplyReportDto {
        nodes: (normalized.folders.len() + normalized.notes.len()) as u32,
        folders: normalized.folders.len() as u32,
        notes: normalized.notes.len() as u32,
    })
}

/// Overwrite the local vault with a cloud snapshot (IPCs for tests/scripts).
#[tauri::command]
pub fn applied_vault_snapshot(
    state: State<'_, AppState>,
    snapshot: VaultSnapshotDto,
) -> Result<ApplyReportDto, AppError> {
    let db_path = state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法写入笔记"))?
        .db_path;
    apply_snapshot_core(db_path.to_string_lossy().as_ref(), &snapshot)
}

/* -------------------------------------------------------------------------- */
/* Realtime note-text local cache write                                        */
/* -------------------------------------------------------------------------- */

/// Result of writing one note's body into the local (offline cache) database.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NoteTextLocalWrite {
    /// Local rowid of the note (unchanged across the write).
    pub note_id: i64,
    /// Whitelist of the whole-vault fingerprint after the write (for the sync
    /// record when the local vault was clean beforehand).
    pub fingerprint: String,
}

/// Existing local (non-deleted) rowid for a note uid.
fn local_note_id_for_uid(conn: &Connection, note_uid: &str) -> Option<i64> {
    conn.query_row(
        "SELECT id FROM nodes WHERE uid = ?1 AND type = 'note' AND deleted = 0",
        [note_uid],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .ok()
    .flatten()
}

/// Local cached body of a note by uid (empty string when missing).
fn local_note_markdown(db_path: &str, note_uid: &str) -> Option<String> {
    let conn = open_conn(db_path).ok()?;
    let id = local_note_id_for_uid(&conn, note_uid)?;
    Some(read_note_markdown(&conn, id))
}

/// Write a note's server-provided Markdown into the local vault cache.
///
/// The body lives in one paragraph block (the same shape `apply_snapshot_core`
/// writes and autosave expects); `nodes.updated_at` becomes the server's
/// revision stamp, the title is left untouched (titles are user-owned), and
/// the block's wiki links are re-indexed. Returns the local note id and the
/// post-write whole-vault fingerprint, or `None` when the uid does not exist
/// locally (unknown notes are ignored).
#[cfg(test)]
pub(crate) fn apply_note_text_local(
    db_path: &str,
    note_uid: &str,
    markdown: &str,
    updated_at: &str,
) -> Result<Option<NoteTextLocalWrite>, AppError> {
    apply_note_text_local_with(db_path, note_uid, markdown, updated_at, true)
}

/// Write a note's server-provided Markdown into the local vault cache,
/// optionally skipping the whole-vault fingerprint export. The live loop can
/// derive the post-write fingerprint from the snapshot it exported before the
/// write (or does not need one when the local vault was not clean), so the
/// common remote-keystroke path does not re-export every note from SQLite.
fn apply_note_text_local_with(
    db_path: &str,
    note_uid: &str,
    markdown: &str,
    updated_at: &str,
    compute_fingerprint: bool,
) -> Result<Option<NoteTextLocalWrite>, AppError> {
    let mut conn = open_conn(db_path)?;
    let Some(note_id) = local_note_id_for_uid(&conn, note_uid) else {
        return Ok(None);
    };
    // The FTS trigger rewrite runs in its own transaction and must precede ours.
    znotes_core::index::body::ensure_index_truncation(&conn)
        .map_err(|error| map_db_err("无法准备搜索索引", error))?;
    let tx = db::begin_immediate(&mut conn).map_err(|error| map_db_err("无法开始写入事务", error))?;
    tx.execute(
        "UPDATE nodes SET updated_at = ?1 WHERE id = ?2",
        params![updated_at, note_id],
    )
    .map_err(|error| map_db_err("写入笔记时间失败", error))?;
    tx.execute("DELETE FROM blocks WHERE node_id = ?1", [note_id])
        .map_err(|error| map_db_err("替换笔记正文失败", error))?;
    tx.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
        params![db::new_uid(), note_id, markdown],
    )
    .map_err(|error| map_db_err("写入笔记正文失败", error))?;
    tx.commit().map_err(|error| map_db_err("提交笔记缓存失败", error))?;
    if let Ok(blocks) = blocks_for_node(&conn, note_id) {
        for block in blocks {
            let _ = znotes_core::index::backlinks::reindex_block(&conn, block.id, &block.content);
        }
    }
    let fingerprint = if compute_fingerprint {
        export_snapshot_core(&conn, 0)
            .map(|snapshot| snapshot_fingerprint(&snapshot))
            .unwrap_or_default()
    } else {
        String::new()
    };
    Ok(Some(NoteTextLocalWrite { note_id, fingerprint }))
}

/// Local `nodes.updated_at` of a note uid, when present.
fn local_note_updated_at(db_path: &str, note_uid: &str) -> Option<String> {
    let conn = open_conn(db_path).ok()?;
    local_note_id_for_uid(&conn, note_uid).and_then(|id| {
        conn.query_row("SELECT updated_at FROM nodes WHERE id = ?1", [id], |row| row.get::<_, String>(0))
            .optional()
            .ok()
            .flatten()
    })
}

/* -------------------------------------------------------------------------- */
/* Trees and merge diff                                                        */
/* -------------------------------------------------------------------------- */

/// Build the flattened directory tree of a snapshot (same depth-first order the
/// explorer uses: siblings by `(sort, uid)`).
pub(crate) fn tree_of_snapshot(snapshot: &VaultSnapshotDto) -> VaultTreeDto {
    let (normalized, _) = normalize_snapshot(snapshot);
    let mut children_folders: HashMap<Option<String>, Vec<&VaultFolderSnapshot>> = HashMap::new();
    for folder in &normalized.folders {
        children_folders
            .entry(folder.parent_uid.clone())
            .or_default()
            .push(folder);
    }
    for list in children_folders.values_mut() {
        list.sort_by(|a, b| a.sort.cmp(&b.sort).then_with(|| a.uid.cmp(&b.uid)));
    }
    let mut children_notes: HashMap<String, Vec<&VaultNoteSnapshot>> = HashMap::new();
    for note in &normalized.notes {
        children_notes
            .entry(note.parent_uid.clone())
            .or_default()
            .push(note);
    }
    for list in children_notes.values_mut() {
        list.sort_by(|a, b| a.sort.cmp(&b.sort).then_with(|| a.uid.cmp(&b.uid)));
    }

    let mut items = Vec::new();
    fn walk(
        parent: Option<&str>,
        depth: u32,
        folders: &HashMap<Option<String>, Vec<&VaultFolderSnapshot>>,
        notes: &HashMap<String, Vec<&VaultNoteSnapshot>>,
        out: &mut Vec<VaultTreeItemDto>,
    ) {
        if let Some(list) = folders.get(&parent.map(str::to_string)) {
            for folder in list {
                out.push(VaultTreeItemDto {
                    uid: folder.uid.clone(),
                    parent_uid: folder.parent_uid.clone(),
                    title: folder.title.clone(),
                    kind: "folder".to_string(),
                    depth,
                    updated_at: None,
                    tags: Vec::new(),
                });
                walk(Some(&folder.uid), depth + 1, folders, notes, out);
                if let Some(note_list) = notes.get(&folder.uid) {
                    push_notes(note_list, depth + 1, out);
                }
            }
        }
    }
    fn push_notes(list: &[&VaultNoteSnapshot], depth: u32, out: &mut Vec<VaultTreeItemDto>) {
        for note in list {
            out.push(VaultTreeItemDto {
                uid: note.uid.clone(),
                parent_uid: Some(note.parent_uid.clone()),
                title: note.title.clone(),
                kind: "note".to_string(),
                depth,
                updated_at: Some(note.updated_at.clone()),
                tags: note.tags.clone(),
            });
        }
    }
    walk(None, 0, &children_folders, &children_notes, &mut items);
    let latest_updated_at = normalized
        .notes
        .iter()
        .map(|note| note.updated_at.clone())
        .filter(|value| !value.trim().is_empty())
        .max();
    VaultTreeDto {
        items,
        counts: snapshot_counts(&normalized),
        latest_updated_at,
    }
}

/// Canonical per-item content used to decide whether two snapshots carry the
/// same folder/note (timestamps are compared separately for notes).
fn item_canonical(snapshot: &VaultSnapshotDto, uid: &str) -> Option<String> {
    if let Some(folder) = snapshot.folders.iter().find(|folder| folder.uid == uid) {
        return Some(
            serde_json::to_string(&serde_json::json!({
                "kind": "folder",
                "title": folder.title,
                "parent": folder.parent_uid,
                "sort": folder.sort,
            }))
            .unwrap_or_default(),
        );
    }
    snapshot.notes.iter().find(|note| note.uid == uid).map(|note| {
        serde_json::to_string(&serde_json::json!({
            "kind": "note",
            "title": note.title,
            "parent": note.parent_uid,
            "sort": note.sort,
            "note_type": note.note_type,
            "icon": note.icon,
            "markdown": note.markdown,
            "tags": note.tags,
            "attributes": note.attributes,
        }))
        .unwrap_or_default()
    })
}

/// Describe what the merge did to every item so the preview can badge each row.
pub(crate) fn diff_vault_snapshots(
    local: &VaultSnapshotDto,
    cloud: &VaultSnapshotDto,
    merged: &VaultSnapshotDto,
) -> Vec<VaultSyncChangeDto> {
    let mut out = Vec::new();
    let folders_by_uid: HashMap<&str, &VaultFolderSnapshot> =
        merged.folders.iter().map(|f| (f.uid.as_str(), f)).collect();
    let notes_by_uid: HashMap<&str, &VaultNoteSnapshot> =
        merged.notes.iter().map(|n| (n.uid.as_str(), n)).collect();
    let mut seen: HashSet<String> = HashSet::new();

    for folder in &merged.folders {
        let uid = folder.uid.as_str();
        seen.insert(uid.to_string());
        let in_local = local.folders.iter().any(|f| f.uid == uid);
        let in_cloud = cloud.folders.iter().any(|f| f.uid == uid);
        let (kind, source) = match (in_local, in_cloud) {
            (true, false) => ("local-only", "local"),
            (false, true) => ("remote-only", "cloud"),
            (true, true) => {
                let same = item_canonical(local, uid) == item_canonical(cloud, uid);
                if same {
                    ("unchanged", "both")
                } else {
                    let merged_text = item_canonical(merged, uid);
                    if merged_text == item_canonical(local, uid) {
                        ("updated", "local")
                    } else {
                        ("updated", "cloud")
                    }
                }
            }
            (false, false) => ("added", "both"),
        };
        let _ = &folders_by_uid;
        out.push(VaultSyncChangeDto {
            kind: kind.to_string(),
            item_kind: "folder".to_string(),
            uid: uid.to_string(),
            title: folder.title.clone(),
            source: source.to_string(),
            updated_at: None,
        });
    }
    for note in &merged.notes {
        let uid = note.uid.as_str();
        seen.insert(uid.to_string());
        let in_local = local.notes.iter().any(|n| n.uid == uid);
        let in_cloud = cloud.notes.iter().any(|n| n.uid == uid);
        let (kind, source) = match (in_local, in_cloud) {
            (true, false) => ("local-only", "local"),
            (false, true) => ("remote-only", "cloud"),
            (true, true) => {
                let same = item_canonical(local, uid) == item_canonical(cloud, uid);
                if same {
                    ("unchanged", "both")
                } else {
                    let merged_text = item_canonical(merged, uid);
                    if merged_text == item_canonical(local, uid) {
                        ("updated", "local")
                    } else {
                        ("updated", "cloud")
                    }
                }
            }
            (false, false) => ("added", "both"),
        };
        let _ = &notes_by_uid;
        out.push(VaultSyncChangeDto {
            kind: kind.to_string(),
            item_kind: "note".to_string(),
            uid: uid.to_string(),
            title: note.title.clone(),
            source: source.to_string(),
            updated_at: Some(note.updated_at.clone()),
        });
    }
    out
}

/* -------------------------------------------------------------------------- */
/* Pristine detection                                                          */
/* -------------------------------------------------------------------------- */

/// Whether the local database holds only the `默认` folder plus the two seeded
/// notes with their original bodies — i.e. the user has not created or edited
/// anything on this machine yet.
pub(crate) fn local_is_pristine(conn: &Connection) -> bool {
    let Ok(entries) = znotes_core::tree::list_tree(conn) else {
        return false;
    };
    let mut folders = 0usize;
    let mut notes: Vec<(String, i64)> = Vec::new();
    for entry in &entries {
        match entry.node.node_type.as_str() {
            "folder" => {
                folders += 1;
                if folders > 1 {
                    return false;
                }
            }
            "note" => notes.push((entry.node.title.clone(), entry.node.id)),
            _ => return false,
        }
    }
    if folders != 1 || notes.len() != 2 {
        return false;
    }
    let folder = entries
        .iter()
        .find(|entry| entry.node.node_type == "folder")
        .map(|entry| &entry.node);
    let Some(folder) = folder else {
        return false;
    };
    if folder.title != DEFAULT_FOLDER_TITLE || folder.parent_id.is_some() {
        return false;
    }
    for (title, body) in [(TUTORIAL_TITLE, TUTORIAL_BODY), (WELCOME_TITLE, WELCOME_BODY)] {
        let Some((_, id)) = notes.iter().find(|(note_title, _)| note_title == title) else {
            return false;
        };
        if read_note_markdown(conn, *id) != body {
            return false;
        }
    }
    true
}

/* -------------------------------------------------------------------------- */
/* HTTP calls                                                                  */
/* -------------------------------------------------------------------------- */

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct CloudVaultInfo {
    #[serde(default)]
    exists: bool,
    #[serde(default)]
    version: i64,
    #[serde(default)]
    folders: Vec<CloudFolderSummary>,
    #[serde(default)]
    notes: Vec<CloudNoteSummary>,
    #[serde(default)]
    counts: Option<VaultCountsDto>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct CloudFolderSummary {
    uid: String,
    #[serde(default)]
    parent_uid: Option<String>,
    #[serde(default)]
    title: String,
    #[serde(default)]
    sort: i64,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct CloudNoteSummary {
    uid: String,
    #[serde(default)]
    parent_uid: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    note_type: String,
    #[serde(default)]
    sort: i64,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    tags: Vec<String>,
}

#[allow(dead_code)]
impl CloudVaultInfo {
    fn counts(&self) -> VaultCountsDto {
        self.counts.unwrap_or(VaultCountsDto {
            folders: self.folders.len() as u32,
            notes: self.notes.len() as u32,
        })
    }

    /// Lightweight snapshot (no bodies) used for the cloud directory tree.
    fn tree(&self) -> VaultTreeDto {
        let snapshot = VaultSnapshotDto {
            version: self.version,
            folders: self
                .folders
                .iter()
                .map(|folder| VaultFolderSnapshot {
                    uid: folder.uid.clone(),
                    parent_uid: folder.parent_uid.clone(),
                    title: folder.title.clone(),
                    sort: folder.sort,
                    created_at: String::new(),
                })
                .collect(),
            notes: self
                .notes
                .iter()
                .map(|note| VaultNoteSnapshot {
                    uid: note.uid.clone(),
                    parent_uid: note.parent_uid.clone(),
                    title: note.title.clone(),
                    note_type: note.note_type.clone(),
                    icon: None,
                    sort: note.sort,
                    created_at: note.created_at.clone(),
                    updated_at: note.updated_at.clone(),
                    markdown: String::new(),
                    tags: note.tags.clone(),
                    attributes: BTreeMap::new(),
                })
                .collect(),
            preferences: None,
        };
        tree_of_snapshot(&snapshot)
    }
}

#[derive(Debug, Deserialize)]
struct CloudPutResponse {
    #[serde(default)]
    version: i64,
    #[serde(default)]
    counts: Option<VaultCountsDto>,
}

#[derive(Debug, Deserialize)]
struct CloudMergeResponse {
    #[serde(default)]
    version: i64,
    #[serde(default)]
    folders: Vec<VaultFolderSnapshot>,
    #[serde(default)]
    notes: Vec<VaultNoteSnapshot>,
    #[serde(default)]
    counts: Option<VaultCountsDto>,
    #[serde(default)]
    snapshot: Option<VaultSnapshotDto>,
    #[serde(default)]
    preferences: Option<VaultPreferencesSnapshot>,
}

impl CloudMergeResponse {
    fn into_snapshot(self) -> VaultSnapshotDto {
        if let Some(snapshot) = self.snapshot {
            return VaultSnapshotDto {
                version: if snapshot.version != 0 { snapshot.version } else { self.version },
                folders: snapshot.folders,
                notes: snapshot.notes,
                preferences: snapshot.preferences,
            };
        }
        VaultSnapshotDto {
            version: self.version,
            folders: self.folders,
            notes: self.notes,
            preferences: self.preferences,
        }
    }
}

/// Perform one authenticated JSON request against the sync server. Network
/// errors become the shared user-readable failure message; non-2xx statuses map
/// through [`http_error`].
fn api_request(
    endpoint: &ServerEndpoint,
    method: &str,
    path: &str,
    bearer: &str,
    body: Option<&serde_json::Value>,
) -> Result<HttpResponse, AppError> {
    let response = http_request(endpoint, method, path, Some(bearer), body)
        .map_err(|error| network_failure(endpoint, error))?;
    match response.status {
        200..=299 => Ok(response),
        401 => Err(AppError::with_detail(
            ErrorCode::InvalidQuery,
            "登录状态已失效，请重新登录",
            "http_401",
        )),
        413 => Err(AppError::with_detail(
            ErrorCode::InvalidQuery,
            "笔记库内容过大，服务器拒绝接收",
            "http_413",
        )),
        status => Err(http_error(status, &response.body)),
    }
}

fn fetch_vault_info(endpoint: &ServerEndpoint, bearer: &str) -> Result<CloudVaultInfo, AppError> {
    let response = api_request(endpoint, "GET", "/api/vault", bearer, None)?;
    parse_json(&response)
}

fn fetch_snapshot(endpoint: &ServerEndpoint, bearer: &str) -> Result<VaultSnapshotDto, AppError> {
    let response = api_request(endpoint, "GET", "/api/vault/snapshot", bearer, None)?;
    let mut snapshot: VaultSnapshotDto = parse_json(&response)?;
    let (normalized, _) = normalize_snapshot(&snapshot);
    snapshot = normalized;
    Ok(snapshot)
}

fn put_snapshot(
    endpoint: &ServerEndpoint,
    bearer: &str,
    snapshot: &VaultSnapshotDto,
    version: i64,
) -> Result<(i64, VaultCountsDto), AppError> {
    let mut body_snapshot = snapshot.clone();
    body_snapshot.version = version;
    let body = serde_json::to_value(&body_snapshot).map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "无法序列化本地快照", error.to_string())
    })?;
    let response = api_request(endpoint, "PUT", "/api/vault/snapshot", bearer, Some(&body))?;
    let parsed: CloudPutResponse = parse_json(&response)?;
    let counts = parsed.counts.unwrap_or_else(|| snapshot_counts(snapshot));
    Ok((parsed.version, counts))
}

fn post_merge(
    endpoint: &ServerEndpoint,
    bearer: &str,
    snapshot: &VaultSnapshotDto,
    preview: bool,
) -> Result<(VaultSnapshotDto, VaultCountsDto), AppError> {
    let body = serde_json::json!({
        "snapshot": snapshot,
        "preview": preview,
    });
    let response = api_request(endpoint, "POST", "/api/vault/merge", bearer, Some(&body))?;
    let parsed: CloudMergeResponse = parse_json(&response)?;
    let counts = parsed.counts.unwrap_or_default();
    let merged = parsed.into_snapshot();
    let (normalized, _) = normalize_snapshot(&merged);
    Ok((normalized, counts))
}

/// Which side's exclusive items survive a merge (`all` keeps both sides).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MergeKeepStrategy {
    All,
    Server,
    Client,
}

impl MergeKeepStrategy {
    /// Parse the wire spelling (`all` / `server` / `client`).
    pub(crate) fn parse(raw: &str) -> Result<Self, AppError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "all" | "both" => Ok(MergeKeepStrategy::All),
            "server" | "cloud" => Ok(MergeKeepStrategy::Server),
            "client" | "local" => Ok(MergeKeepStrategy::Client),
            other => Err(AppError::new(
                ErrorCode::InvalidQuery,
                format!("不支持的合并保留策略：{other}"),
            )),
        }
    }
}

/// Precomputed change list for the merge of `local` and `cloud`.
///
/// Used by the later steps so a test can exercise the filtering without HTTP.
pub(crate) fn compute_merge_changes(
    local: &VaultSnapshotDto,
    cloud: &VaultSnapshotDto,
    merged: &VaultSnapshotDto,
) -> Vec<VaultSyncChangeDto> {
    diff_vault_snapshots(local, cloud, merged)
}

/// Narrow a merge result to one side: `Server` drops every item that only the
/// client had (`local-only` changes and their descendants); `Client` drops
/// items only the server had (`remote-only` changes and their descendants).
/// `All` returns the snapshot unchanged.
pub(crate) fn filter_merge_keep(
    merged: &VaultSnapshotDto,
    changes: &[VaultSyncChangeDto],
    strategy: MergeKeepStrategy,
) -> VaultSnapshotDto {
    let mut removed: HashSet<String> = HashSet::new();
    for change in changes {
        match strategy {
            MergeKeepStrategy::Server if change.kind == "local-only" => {
                removed.insert(change.uid.clone());
            }
            MergeKeepStrategy::Client if change.kind == "remote-only" => {
                removed.insert(change.uid.clone());
            }
            _ => {}
        }
    }
    if removed.is_empty() {
        return merged.clone();
    }
    // Descendants of a dropped folder/parent go with it (folders + notes).
    let mut changed = true;
    while changed {
        changed = false;
        for folder in &merged.folders {
            if let Some(parent) = folder.parent_uid.as_ref() {
                if removed.contains(parent) && removed.insert(folder.uid.clone()) {
                    changed = true;
                }
            }
        }
        for note in &merged.notes {
            if removed.contains(&note.parent_uid) && removed.insert(note.uid.clone()) {
                changed = true;
            }
        }
    }
    let folders: Vec<VaultFolderSnapshot> = merged
        .folders
        .iter()
        .filter(|folder| !removed.contains(&folder.uid))
        .cloned()
        .collect();
    let notes: Vec<VaultNoteSnapshot> = merged
        .notes
        .iter()
        .filter(|note| !removed.contains(&note.uid) && !removed.contains(&note.parent_uid))
        .cloned()
        .collect();
    VaultSnapshotDto {
        version: merged.version,
        folders,
        notes,
        preferences: merged.preferences.clone(),
    }
}

fn vault_paths_of(state: &AppState) -> Result<VaultPaths, AppError> {
    state
        .vault()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库"))
}


/* -------------------------------------------------------------------------- */
/* Live WebSocket worker                                                       */
/* -------------------------------------------------------------------------- */

struct LiveWorker {
    stop: Arc<AtomicBool>,
    /// Set once the worker thread has actually exited (used to wait before a
    /// paused merge so no in-flight `save`/poll frame can race the PUT).
    done: Arc<AtomicBool>,
}

#[derive(Default)]
struct VaultLiveRuntime {
    worker: Option<LiveWorker>,
    generation: u64,
    phase: String,
    connected: bool,
    server_url: Option<String>,
    last_error: Option<String>,
    last_synced_at: Option<i64>,
    last_version: Option<i64>,
    push_wanted: bool,
    /// Most recent note edit waiting to go out on the realtime `note-text`
    /// channel: `(note_uid, markdown)`. A newer edit for the same note simply
    /// replaces the older one (full-text frames are idempotent).
    pending_note: Option<(String, String)>,
    /// When the connection last entered the "connected" phase. The worker loop
    /// uses it to reset its reconnect backoff after a healthy session.
    connected_since: Option<Instant>,
    /// Set when a local attachment import happened; the live session uploads
    /// local attachments missing on the server on its next idle loop.
    attachments_wanted: bool,
}

fn live_runtime() -> &'static Mutex<VaultLiveRuntime> {
    static RUNTIME: OnceLock<Mutex<VaultLiveRuntime>> = OnceLock::new();
    RUNTIME.get_or_init(|| Mutex::new(VaultLiveRuntime::default()))
}

/// Wakes the live WebSocket thread out of its idle poll as soon as an edit is
/// queued from the UI thread (or a stop/push/attachment request arrives).
///
/// Without this the worker could sit in `ws_poll_text` for up to
/// [`LIVE_POLL_IDLE_MS`] before it notices `pending_note`, adding that wait to
/// every first keystroke after a pause. A stored permit also covers a wake
/// signalled while the worker is busy elsewhere in the loop.
fn live_wake() -> &'static tokio::sync::Notify {
    static WAKE: OnceLock<tokio::sync::Notify> = OnceLock::new();
    WAKE.get_or_init(tokio::sync::Notify::new)
}

/// Mark the live channel as needing an attachment upload pass.
fn mark_attachments_wanted(rt: &mut VaultLiveRuntime) {
    // Only a running worker can upload; a stopped/offline channel catches up
    // on its next connection because the first idle pass uploads every
    // attachment missing from the server manifest.
    if rt.worker.is_some() {
        rt.attachments_wanted = true;
    }
}

/// Called after a local attachment import so a running live worker uploads it
/// immediately (best-effort; no worker means the next sync start catches up).
pub(crate) fn notify_attachments_changed() {
    let mut rt = lock_live();
    mark_attachments_wanted(&mut rt);
    live_wake().notify_one();
}

fn lock_live() -> MutexGuard<'static, VaultLiveRuntime> {
    live_runtime()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn live_status_of(rt: &VaultLiveRuntime) -> VaultLiveStatusDto {
    VaultLiveStatusDto {
        phase: if rt.phase.is_empty() {
            "offline".to_string()
        } else {
            rt.phase.clone()
        },
        connected: rt.connected,
        server_url: rt.server_url.clone(),
        last_error: rt.last_error.clone(),
        last_synced_at: rt.last_synced_at,
        last_version: rt.last_version,
    }
}

fn emit_live_status(app: &AppHandle) {
    let status = {
        let rt = lock_live();
        live_status_of(&rt)
    };
    let _ = app.emit(VAULT_SYNC_STATUS_EVENT, status);
}

fn set_live_phase(
    app: Option<&AppHandle>,
    phase: &str,
    connected: bool,
    last_error: Option<String>,
) {
    // One short lock scope: update the state and snapshot the status, then
    // emit outside the lock. `lock_live()` is a plain (non-reentrant)
    // `std::sync::Mutex`, so no caller may hold it while calling this.
    //
    // Only emit when a UI-relevant field changed: `mark_live_connected` runs
    // on every realtime `note-text` ack, and re-emitting identical status
    // frames would wake the whole frontend on every peer keystroke.
    let (status, changed) = {
        let mut rt = lock_live();
        let changed =
            rt.phase != phase || rt.connected != connected || rt.last_error != last_error;
        if phase == "connected" && !rt.connected {
            rt.connected_since = Some(Instant::now());
        }
        rt.phase = phase.to_string();
        rt.connected = connected;
        rt.last_error = last_error;
        (live_status_of(&rt), changed)
    };
    if changed {
        if let Some(app) = app {
            let _ = app.emit(VAULT_SYNC_STATUS_EVENT, status);
        }
    }
}

/// Record a confirmed/applied vault version and return the live channel to
/// "connected" (`syncing` → `connected` after an ack, remote apply or merge).
///
/// The version update and the phase change each take the runtime lock in
/// their own short scope: callers must never hold a `lock_live()` guard across
/// this call (the mutex is not reentrant — doing so deadlocked the worker and
/// every IPC that reads the live status).
fn mark_live_connected(app: Option<&AppHandle>, version: i64) {
    {
        let mut rt = lock_live();
        rt.last_version = Some(version);
        rt.last_synced_at = Some(now_unix());
    }
    set_live_phase(app, "connected", true, None);
}

/// Record only the synced version/timestamp (same short-lock rule as
/// [`mark_live_connected`]).
fn record_live_version(version: i64) {
    let mut rt = lock_live();
    rt.last_version = Some(version);
    rt.last_synced_at = Some(now_unix());
}

/// Store one pending note edit for the realtime `note-text` channel.
///
/// Only one edit is kept at a time and a newer edit replaces the previous
/// one (the frame carries the whole note body, so it is idempotent). While no
/// live worker is running the edit is not queued: local autosave still writes
/// it to the cache, and the next connection converges with a full save/merge.
fn queue_note_edit(rt: &mut VaultLiveRuntime, note_uid: &str, markdown: &str) {
    // Only queue while a live session is actually alive; a stopped, offline or
    // errored worker would otherwise hold an edit nobody ever sends. Local
    // autosave keeps the body in the offline cache and the next connection
    // converges with a full save/merge.
    if rt.worker.is_none() || !rt.connected {
        return;
    }
    rt.pending_note = Some((note_uid.to_string(), markdown.to_string()));
    // Wake the worker out of `ws_poll_text` right away so the frame leaves
    // within milliseconds instead of waiting for the next idle poll timeout.
    // `notify_one` is non-blocking and stores a permit if the worker is not
    // waiting yet.
    live_wake().notify_one();
}

/// Build the `note-text` frame.
///
/// When both the server revision (`base_updated_at`) and the body that
/// revision holds (`base_markdown`) are known, the frame carries only a compact
/// single-replacement `patch` instead of the whole note. `base_updated_at` and
/// the full `markdown` remain the fallback whenever the base is unknown or the
/// two texts are identical.
fn note_text_payload(
    note_uid: &str,
    markdown: &str,
    base_updated_at: Option<&str>,
    base_markdown: Option<&str>,
) -> serde_json::Value {
    let base = base_updated_at.filter(|base| !base.is_empty());
    if let (Some(base), Some(base_text)) = (base, base_markdown) {
        if let Some(patch) = diff_text_patch(base_text, markdown) {
            return serde_json::json!({
                "type": "note-text",
                "note_uid": note_uid,
                "patch": patch,
                "base_updated_at": base,
            });
        }
    }
    let mut payload = serde_json::json!({
        "type": "note-text",
        "note_uid": note_uid,
        "markdown": markdown,
    });
    if let Some(base) = base {
        payload["base_updated_at"] = serde_json::Value::String(base.to_string());
    }
    payload
}

/// Take the pending note edit out of the runtime for sending (short lock).
fn take_pending_note() -> Option<(String, String)> {
    let mut rt = lock_live();
    rt.pending_note.take()
}

/// Queue the merged body to resend after a merge (`note-text` or
/// `note-conflict`). Never drops newer keystrokes: if an edit newer than the
/// one this loop processed is already queued, it is folded with `merged` (the
/// newer local typing is the base-to-result delta on top of the merge).
fn queue_note_resend_after_merge(
    uid: &str,
    local_markdown: &str,
    merged: Option<&str>,
    local_updated_at: &str,
    remote_updated_at: &str,
) {
    let mut rt = lock_live();
    let Some(merged) = merged else {
        // Nothing to resend: drop the pending copy this merge consumed. A
        // newer edit queued meanwhile (different text) is kept for sending.
        if rt
            .pending_note
            .as_ref()
            .is_some_and(|(pending_uid, pending_md)| pending_uid == uid && pending_md == local_markdown)
        {
            rt.pending_note = None;
        }
        return;
    };
    let next = match rt.pending_note.take() {
        Some((pending_uid, pending_md)) if pending_uid == uid && pending_md != local_markdown => {
            // Base = the text this loop merged, local = the newer keystrokes,
            // remote = the merge result. The keystrokes arrived after the
            // remote revision, so on overlapping lines they win: when the
            // stamps would let the remote side win, pass a local stamp that
            // sorts after any ISO timestamp.
            let local_stamp = if local_updated_at > remote_updated_at {
                local_updated_at
            } else {
                "~"
            };
            merge_note_text(Some(local_markdown), &pending_md, merged, local_stamp, remote_updated_at)
        }
        Some((pending_uid, pending_md)) if pending_uid != uid => {
            // A different note is queued: put it back, then queue this resend
            // (only one pending slot exists; the other note's edit stays in
            // the local cache and is converged by the next full save/merge).
            let _ = (pending_uid, pending_md);
            merged.to_string()
        }
        _ => merged.to_string(),
    };
    rt.pending_note = Some((uid.to_string(), next));
}

/// Drop any pending edit for `uid`.
fn clear_pending_note_for(uid: &str) {
    let mut rt = lock_live();
    if rt.pending_note.as_ref().is_some_and(|(pending_uid, _)| pending_uid == uid) {
        rt.pending_note = None;
    }
}

/// Put an unsent in-flight note edit back into the runtime pending slot (unless
/// an even newer edit is already queued, or no live session is alive anymore).
fn restore_in_flight_note(flight: Option<(String, String)>) {
    let Some(flight) = flight else { return };
    let mut rt = lock_live();
    if rt.pending_note.is_none() && rt.worker.is_some() && rt.connected {
        rt.pending_note = Some(flight);
    }
}

/// Current pending edit for `uid`, if any.
fn pending_note_for(uid: &str) -> Option<String> {
    let rt = lock_live();
    rt.pending_note
        .as_ref()
        .filter(|(pending_uid, _)| pending_uid == uid)
        .map(|(_, markdown)| markdown.clone())
}

fn emit_vault_changed(app: &AppHandle, payload: VaultChangedPayload) {
    let _ = app.emit(VAULT_CHANGED_EVENT, payload);
}

fn sleep_interruptible(stop: &AtomicBool, millis: u64) {
    let mut left = millis;
    while left > 0 && !stop.load(Ordering::Relaxed) {
        let step = left.min(100);
        std::thread::sleep(Duration::from_millis(step));
        left -= step;
    }
}

fn stop_live_worker() {
    let worker = {
        let mut rt = lock_live();
        rt.generation += 1;
        rt.pending_note = None;
        rt.worker.take()
    };
    if let Some(worker) = worker {
        worker.stop.store(true, Ordering::Relaxed);
        live_wake().notify_one();
    }
}

/// Stop the live worker and wait (bounded) until its thread has exited.
///
/// Used right before a narrowed merge so the worker's 2-second fingerprint
/// poll or an in-flight `save` cannot race the snapshot replace. The worker
/// polls the stop flag every 120 ms, so the wait is normally a few hundred ms.
fn stop_live_worker_and_wait(timeout: Duration) -> bool {
    let worker = {
        let mut rt = lock_live();
        rt.generation += 1;
        rt.pending_note = None;
        rt.worker.take()
    };
    let Some(worker) = worker else {
        return true;
    };
    worker.stop.store(true, Ordering::Relaxed);
    live_wake().notify_one();
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if worker.done.load(Ordering::Relaxed) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    worker.done.load(Ordering::Relaxed)
}

/// Pause the live channel for an explicit, atomic sync step: wait for the
/// worker to exit and present the channel as offline. Returns the server URL
/// spelling to restart afterwards (when initialized).
fn pause_live_channel() -> Option<String> {
    // The worker polls the stop flag every 120 ms, but it may be finishing an
    // in-flight HTTP request (`post_merge`/`save`, up to ~10–20 s). Give it
    // enough headroom so it really exits before we touch the vault.
    let exited = stop_live_worker_and_wait(Duration::from_secs(20));
    if !exited {
        // The thread is still alive; mark the generation anyway so it stops
        // at the next loop check and cannot write to the vault after this
        // point unless its current HTTP call returns.
        eprintln!("vault live worker did not stop within the pause window");
    }
    let mut rt = lock_live();
    let previous = rt.server_url.clone();
    rt.phase = "offline".to_string();
    rt.connected = false;
    rt.last_error = None;
    rt.push_wanted = false;
    rt.pending_note = None;
    previous
}

/// Compare two local snapshots and list what a remote apply changed.
fn changed_uids(before: &VaultSnapshotDto, after: &VaultSnapshotDto) -> (Vec<String>, Vec<String>) {
    let before_nodes: HashSet<&str> = before
        .folders
        .iter()
        .map(|f| f.uid.as_str())
        .chain(before.notes.iter().map(|n| n.uid.as_str()))
        .collect();
    let after_nodes: HashSet<&str> = after
        .folders
        .iter()
        .map(|f| f.uid.as_str())
        .chain(after.notes.iter().map(|n| n.uid.as_str()))
        .collect();
    let mut changed = Vec::new();
    for note in &after.notes {
        let existed = before.notes.iter().any(|old| old.uid == note.uid);
        if !existed || item_canonical(before, &note.uid) != item_canonical(after, &note.uid) {
            changed.push(note.uid.clone());
        }
    }
    let removed = before_nodes
        .iter()
        .filter(|uid| !after_nodes.contains(*uid))
        .map(|uid| uid.to_string())
        .collect();
    (changed, removed)
}

/// Resolve a fresh bearer token for the live worker (rotating the refresh token
/// when the access token is near expiry).
fn live_bearer(vault: &VaultPaths, server_override: Option<&str>) -> Result<(String, String, String), AppError> {
    live_bearer_with(vault, server_override, false)
}

/// [`live_bearer`] with an option to force a refresh-token rotation even when
/// the cached access token has not reached its local expiry yet (used after the
/// server rejected the token as expired — the server's view wins).
fn live_bearer_with(
    vault: &VaultPaths,
    server_override: Option<&str>,
    force_refresh: bool,
) -> Result<(String, String, String), AppError> {
    let (account, endpoint, bearer) = if force_refresh {
        ready_account_for_refreshed(vault, server_override, "同步笔记")?
    } else {
        ready_account_for(vault, server_override, "同步笔记")?
    };
    let user_id = account
        .tokens
        .as_ref()
        .map(|tokens| tokens.user_id.clone())
        .unwrap_or_default();
    let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
    Ok((bearer, user_id, display))
}

/// Whether the local account still holds a usable session after a `live_bearer`
/// failure. Signed out means the refresh token was definitively rejected (the
/// session was cleared), so retrying cannot recover and the worker must stop;
/// still signed in means a transient failure (network / 5xx / rate limit) worth
/// retrying with the loop's backoff.
fn live_account_signed_in(vault: &VaultPaths) -> bool {
    LocalAccount::load(vault).signed_in()
}

/// Take the verdict "the last connection stayed up long enough to count as
/// healthy" and clear it for the next attempt. A healthy session lets the
/// worker loop reset its reconnect backoff; a connection that was revoked or
/// dropped right after opening keeps doubling it, so a server that rejects
/// every fresh token cannot be hammered.
fn take_live_connection_healthy() -> bool {
    let mut rt = lock_live();
    let healthy = rt.connected_since.is_some_and(|since| {
        since.elapsed() >= Duration::from_secs(LIVE_HEALTHY_CONNECTION_SECS)
    });
    rt.connected_since = None;
    healthy
}

fn ws_url(endpoint: &ServerEndpoint, bearer: &str) -> String {
    format!(
        "{}://{}/api/web/vault?token={}",
        endpoint.scheme.as_str(),
        endpoint.authority(),
        bearer
    )
}

type VaultSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

fn ws_connect(rt: &tokio::runtime::Runtime, url: &str) -> Result<VaultSocket, String> {
    // Always pass an explicit rustls connector: `ws://` ignores it and stays
    // plain TCP, while `wss://` performs the TLS handshake with the shared
    // ring + webpki-roots client config.
    let connector = devices::websocket_connector()?;
    let upgraded = rt.block_on(async {
        tokio::time::timeout(
            WS_CONNECT_TIMEOUT,
            connect_async_tls_with_config(url, None, false, Some(connector)),
        )
        .await
    });
    match upgraded {
        Ok(Ok((stream, _response))) => Ok(stream),
        // Never format the URL: it carries the access token.
        Ok(Err(_)) => Err("无法连接实时同步服务器".to_string()),
        Err(_) => Err("连接实时同步服务器超时".to_string()),
    }
}

fn ws_send_json(rt: &tokio::runtime::Runtime, stream: &mut VaultSocket, value: &serde_json::Value) -> bool {
    let text = match serde_json::to_string(value) {
        Ok(text) => text,
        Err(_) => return false,
    };
    let sent = rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(8), stream.send(Message::Text(text.into()))).await
    });
    matches!(sent, Ok(Ok(())))
}

/// Wait up to `millis` for one text frame; returns `Some(text)` on a text /
/// binary frame, handles ping/pong internally, and `None` on timeout **or**
/// when [`live_wake`] fires. Both `None` cases mean the same thing to the
/// caller: run the outbound section and loop again.
/// `Err(())` means the socket closed or failed.
fn ws_poll_text(
    rt: &tokio::runtime::Runtime,
    stream: &mut VaultSocket,
    millis: u64,
    wake: &tokio::sync::Notify,
) -> Result<Option<String>, ()> {
    rt.block_on(async {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(millis);
        loop {
            let notified = wake.notified();
            tokio::pin!(notified);
            tokio::select! {
                // A local edit was queued from another thread (or the worker
                // was asked to stop/push): hand control back so the loop sends
                // it immediately instead of waiting out the poll timeout.
                _ = &mut notified => return Ok(None),
                next = tokio::time::timeout_at(deadline, stream.next()) => {
                    match next {
                        Err(_) => return Ok(None),
                        Ok(Some(Ok(Message::Text(text)))) => return Ok(Some(text.to_string())),
                        Ok(Some(Ok(Message::Binary(data)))) => {
                            return Ok(Some(String::from_utf8_lossy(&data).into_owned()));
                        }
                        Ok(Some(Ok(Message::Ping(payload)))) => {
                            let _ = stream.send(Message::Pong(payload)).await;
                        }
                        Ok(Some(Ok(Message::Pong(_)))) | Ok(Some(Ok(Message::Frame(_)))) => {}
                        Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
                            return Err(());
                        }
                    }
                }
            }
        }
    })
}

fn ws_close(rt: &tokio::runtime::Runtime, mut stream: VaultSocket) {
    rt.block_on(async {
        let _ = tokio::time::timeout(Duration::from_secs(2), stream.close(None)).await;
    });
}

/// Apply a remote snapshot to the local vault and announce the change.
fn apply_remote_snapshot(
    app: &AppHandle,
    db_path: &str,
    version: i64,
    snapshot: &VaultSnapshotDto,
    reason: &str,
) -> Result<String, AppError> {
    let before = {
        let conn = open_conn(db_path)?;
        export_snapshot_core(&conn, 0)?
    };
    apply_snapshot_core(db_path, snapshot)?;
    let after = {
        let conn = open_conn(db_path)?;
        export_snapshot_core(&conn, 0)?
    };
    let fingerprint = snapshot_fingerprint(&after);
    let (note_uids, removed_uids) = changed_uids(&before, &after);
    let changed_note_ids = local_note_ids_for(db_path, &note_uids);
    emit_vault_changed(
        app,
        VaultChangedPayload {
            reason: reason.to_string(),
            note_uids,
            changed_note_ids,
            removed_uids,
            version,
            markdown: None,
            updated_at: None,
        },
    );
    // A remote snapshot may reference attachments we do not have locally yet:
    // ask the live loop to run an attachment sync pass as soon as it is idle.
    {
        let mut runtime = lock_live();
        mark_attachments_wanted(&mut runtime);
    }
    Ok(fingerprint)
}

/// Current local note ids for a list of uids (non-deleted notes only).
fn local_note_ids_for(db_path: &str, uids: &[String]) -> Vec<i32> {
    if uids.is_empty() {
        return Vec::new();
    }
    let Ok(conn) = open_conn(db_path) else {
        return Vec::new();
    };
    let wanted: HashSet<&str> = uids.iter().map(String::as_str).collect();
    let mut ids = Vec::new();
    if let Ok(mut stmt) = conn.prepare("SELECT uid, id FROM nodes WHERE type = 'note' AND deleted = 0") {
        if let Ok(rows) = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))) {
            for (uid, id) in rows.flatten() {
                if wanted.contains(uid.as_str()) {
                    ids.push(id as i32);
                }
            }
        }
    }
    ids
}

fn save_record_after_sync(
    db_path: &str,
    identity: &str,
    email: Option<String>,
    user_id: &str,
    version: i64,
    fingerprint: &str,
    action: &str,
) {
    let mut record = read_record(db_path);
    record.server_url = identity.split('|').next().map(str::to_string);
    if email.is_some() {
        record.email = email;
    }
    record.user_id = Some(user_id.to_string());
    record.last_version = Some(version);
    record.fingerprint = Some(fingerprint.to_string());
    record.initialized_for = Some(identity.to_string());
    record.last_synced_at = Some(now_unix());
    record.last_action = Some(action.to_string());
    let _ = write_record(db_path, record);
}

/// Bump only the record's `last_version` (a realtime `note-text` revision),
/// leaving the synced fingerprint untouched.
///
/// `note-text` updates the server snapshot version without a full snapshot
/// round trip, and the local cache still differs from the *full-save*
/// fingerprint until a reconcile (the `updated_at` stamp moved). Keeping the
/// version in step stops the next full-save fallback from using a stale
/// `base_version` (which the server would answer with a conflict), while
/// leaving the fingerprint alone keeps the existing convergence guards intact.
fn advance_live_record_version(db_path: &str, identity: &str, version: i64) {
    if version <= 0 {
        return;
    }
    let mut record = read_record(db_path);
    if !record.initialized(identity) {
        return;
    }
    if record.last_version.map_or(true, |old| version > old) {
        record.last_version = Some(version);
    }
    let _ = write_record(db_path, record);
}

/// Canonical text form of a baseline block list (used only for legacy
/// patch/merge fallbacks once block sync is active).
fn render_baseline_blocks(blocks: &[String], trailing_newline: bool) -> String {
    if blocks.is_empty() {
        String::new()
    } else {
        format!("{}{}", blocks.join("\n\n"), if trailing_newline { "\n" } else { "" })
    }
}

fn emit_vault_conflict(app: &AppHandle, note_uid: &str, count: usize) {
    let _ = app.emit(
        "vault:conflict",
        serde_json::json!({ "note_uid": note_uid, "count": count }),
    );
}

/// Write a block-sync remote/merged body into the local offline cache and
/// announce it to the shell.
fn apply_remote_block_markdown(
    app: &AppHandle,
    db_path: &str,
    note_uid: &str,
    markdown: &str,
    updated_at: &str,
    version: i64,
) -> bool {
    match apply_note_text_local_with(db_path, note_uid, markdown, updated_at, false) {
        Ok(Some(written)) => {
            emit_vault_changed(
                app,
                VaultChangedPayload {
                    reason: "note-text".to_string(),
                    note_uids: vec![note_uid.to_string()],
                    changed_note_ids: vec![written.note_id as i32],
                    removed_uids: Vec::new(),
                    version,
                    markdown: Some(markdown.to_string()),
                    updated_at: Some(updated_at.to_string()),
                },
            );
            {
                let mut runtime = lock_live();
                mark_attachments_wanted(&mut runtime);
            }
            true
        }
        Ok(None) => false,
        Err(_) => false,
    }
}

/// One connection's lifetime. Returns whether the loop should reconnect.
fn live_session(
    app: &AppHandle,
    stop: &AtomicBool,
    vault: &VaultPaths,
    db_path: &str,
    server_override: Option<&str>,
    rt: &tokio::runtime::Runtime,
) -> bool {
    let (bearer, user_id, display) = match live_bearer(vault, server_override) {
        Ok(value) => value,
        Err(error) => {
            set_live_phase(Some(app), "error", false, Some(error.message));
            // A signed-out account means the refresh was definitively rejected
            // (the session was cleared): stop and keep the error visible.
            // Still signed in means a transient failure worth retrying.
            return live_account_signed_in(vault);
        }
    };
    let Ok((endpoint, _)) = endpoint_of(&display) else {
        set_live_phase(Some(app), "error", false, Some("服务器地址格式不正确".to_string()));
        return true;
    };
    let identity = VaultSyncRecord::identity_key(&display, &user_id);
    let email = LocalAccount::load(vault).email();

    set_live_phase(Some(app), "connecting", false, None);
    let mut stream = match ws_connect(rt, &ws_url(&endpoint, &bearer)) {
        Ok(stream) => stream,
        Err(message) => {
            set_live_phase(Some(app), "error", false, Some(message));
            return true;
        }
    };
    // Announce that this connection understands compact `note-text` patches.
    // An older server simply ignores the unknown frame and keeps sending full
    // Markdown (which this client still handles).
    let _ = ws_send_json(
        rt,
        &mut stream,
        &serde_json::json!({ "type": "hello", "patch": true, "blockSync": true }),
    );
    set_live_phase(Some(app), "connected", true, None);

    // Outstanding save: (fingerprint of the pushed snapshot, time pushed).
    let mut pending_save: Option<(String, Instant)> = None;
    // Fingerprint of the local content we last confirmed (ack) or applied
    // (remote/merge). Used as a stability guard: if the local export equals
    // this fingerprint but the record file says otherwise, the record is stale
    // (e.g. an ack raced an apply) and must be repaired instead of re-pushing.
    let mut known_fp: Option<String> = read_record(db_path).fingerprint;
    // Last fingerprint pushed on this connection, so the same snapshot is never
    // sent twice in a row without a real local change in between.
    let mut last_push_fp: Option<String> = None;
    let mut last_ping = Instant::now();
    let mut last_fingerprint_check = Instant::now();
    let mut force_push = {
        let mut runtime = lock_live();
        std::mem::take(&mut runtime.push_wanted)
    };
    // Realtime per-note text channel state:
    // * `note_server_updated` / `note_base_markdown` track the server's view
    //   of each note (its `updated_at` to send as `base_updated_at`, and the
    //   body last known from the server, used as the 3-way merge base);
    // * `in_flight_note` is the `note-text` frame awaiting `note-ack` /
    //   `note-conflict` / `note-error`;
    // * `last_reconcile` throttles the periodic full-vault `pull`.
    let mut note_server_updated: HashMap<String, String> = HashMap::new();
    let mut note_base_markdown: HashMap<String, String> = HashMap::new();
    let mut in_flight_note: Option<(String, String)> = None;
    // The server revision the in-flight frame was sent against (`base_updated_at`).
    let mut in_flight_base: Option<String> = None;
    // Note whose next frame must carry the full body (after `invalid_patch`).
    let mut force_full_note: Option<String> = None;
    // True once the server's snapshot/update frame advertised patch support
    // (`"patches": true`); older servers keep receiving full Markdown frames.
    let mut server_supports_patch = false;
    // True once the server advertised `"blockSync": true`.
    let mut server_supports_block_sync = false;
    // uid -> last server-confirmed block texts (baseline for block diffs).
    let mut note_base_blocks: HashMap<String, Vec<String>> = HashMap::new();
    // Block ops carried by the current in-flight frame (if it was ops).
    let mut in_flight_ops: Option<Vec<BlockOp>> = None;
    let mut last_reconcile = Instant::now();
    // The first snapshot/update frame fills the revision maps. Until it
    // arrives an edit has no `base_updated_at` to send (the server would take
    // it as-is and could overwrite a remote change), so realtime sends wait
    // for it — but only briefly, so an edit is never stuck if the frame is
    // late.
    let mut maps_ready = false;
    let first_frame_deadline = Instant::now() + Duration::from_secs(3);
    // Retry backoff after a `note-error write_failed`.
    let mut note_error_retry_after: Option<Instant> = None;
    // When the in-flight `note-text` frame was sent (for the ack timeout).
    let mut in_flight_sent_at: Option<Instant> = None;
    // Last attachment upload pass on this connection (first pass uploads all
    // attachments the server does not have yet).
    let mut last_attachment_sync: Option<Instant> = None;

    loop {
        if stop.load(Ordering::Relaxed) {
            ws_close(rt, stream);
            return false;
        }
        // Poll faster while a note edit is waiting or in flight so typing
        // reaches the server promptly (about one frame per 30–50 ms, capped by
        // the server's own broadcast); idle sessions stay at 120 ms.
        let has_note_work = in_flight_note.is_some()
            || lock_live().pending_note.is_some();
        let poll_ms = if has_note_work { LIVE_POLL_ACTIVE_MS } else { LIVE_POLL_IDLE_MS };
        // 1. Incoming frames.
        match ws_poll_text(rt, &mut stream, poll_ms, live_wake()) {
            Err(()) => {
                if let Some(flight) = in_flight_note.take() {
                    restore_in_flight_note(Some(flight));
                }
                ws_close(rt, stream);
                set_live_phase(Some(app), "error", false, Some("与实时同步服务器的连接已断开".to_string()));
                return true;
            }
            Ok(Some(text)) => {
                let Ok(message) = serde_json::from_str::<serde_json::Value>(&text) else {
                    continue;
                };
                let kind = message.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match kind {
                    "snapshot" | "update" => {
                        if message.get("patches").and_then(|v| v.as_bool()).unwrap_or(false) {
                            server_supports_patch = true;
                        }
                        if message.get("blockSync").and_then(|v| v.as_bool()).unwrap_or(false) {
                            server_supports_block_sync = true;
                        }
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        let Some(raw_snapshot) = message.get("snapshot") else {
                            continue;
                        };
                        let Ok(cloud) = serde_json::from_value::<VaultSnapshotDto>(raw_snapshot.clone()) else {
                            continue;
                        };
                        let (cloud, _) = normalize_snapshot(&cloud);
                        // Server is the source of truth: refresh the per-note
                        // base/revision maps before converging, so the next
                        // realtime edit sends the right `base_updated_at` and
                        // merges against the right base.
                        for note in &cloud.notes {
                            note_server_updated.insert(note.uid.clone(), note.updated_at.clone());
                            note_base_markdown.insert(note.uid.clone(), note.markdown.clone());
                            note_base_blocks
                                .insert(note.uid.clone(), BlockDoc::parse(&note.markdown).texts());
                        }
                        maps_ready = true;
                        if kind == "snapshot" {
                            // First frame or a periodic `pull` reply: restart the
                            // reconciliation clock.
                            last_reconcile = Instant::now();
                        }
                        let record = read_record(db_path);
                        let local = match open_conn(db_path).and_then(|conn| export_snapshot_core(&conn, 0)) {
                            Ok(snapshot) => snapshot,
                            Err(_) => continue,
                        };
                        let local_fp = snapshot_fingerprint(&local);
                        let cloud_fp = snapshot_fingerprint(&cloud);
                        // A realtime `note-text` ack only advances the server
                        // revision stamp of a note; when the content is otherwise
                        // identical, adopt the server stamps locally (a no-op
                        // write when there are none) and record the result, so
                        // no full merge churns `updated_at` back onto the local
                        // clock and the 2s fingerprint poll stays quiet.
                        let content_equal = cloud_fp != local_fp
                            && snapshot_content_fingerprint(&cloud)
                                == snapshot_content_fingerprint(&local);
                        if content_equal {
                            let fp = match apply_remote_snapshot(app, db_path, version, &cloud, "remote") {
                                Ok(fp) => fp,
                                Err(_) => continue,
                            };
                            save_record_after_sync(
                                db_path, &identity, email.clone(), &user_id, version, &fp, "remote",
                            );
                            known_fp = Some(fp);
                            pending_save = None;
                            last_push_fp = None;
                            mark_live_connected(Some(app), version);
                        } else if cloud_fp == local_fp {
                            // Same content: just record the version.
                            if record.last_version != Some(version)
                                || record.fingerprint.as_deref() != Some(local_fp.as_str())
                            {
                                save_record_after_sync(
                                    db_path, &identity, email.clone(), &user_id, version, &local_fp, "live",
                                );
                                known_fp = Some(local_fp.clone());
                                record_live_version(version);
                            }
                            // Local already equals cloud: any outstanding push
                            // holds the same content, so it is settled.
                            pending_save = None;
                        } else {
                            // Which side has unpushed work? `local_dirty` means
                            // the local vault differs from what was last synced.
                            let local_dirty = !record.initialized(&identity)
                                || record.fingerprint.as_deref() != Some(local_fp.as_str());
                            // A legacy cloud snapshot without preferences while
                            // the local vault has them: converge through the
                            // merge so the server learns the preferences
                            // instead of re-applying the prefs-less snapshot
                            // on every reconcile.
                            let cloud_missing_prefs =
                                cloud.preferences.is_none() && local.preferences.is_some();
                            if !local_dirty && !cloud_missing_prefs {
                                // Local has no unpushed edits: the remote snapshot wins.
                                if let Ok(fp) =
                                    apply_remote_snapshot(app, db_path, version, &cloud, "remote")
                                {
                                    save_record_after_sync(
                                        db_path, &identity, email.clone(), &user_id, version, &fp, "remote",
                                    );
                                    known_fp = Some(fp);
                                    pending_save = None;
                                    last_push_fp = None;
                                    mark_live_connected(Some(app), version);
                                }
                            } else {
                                // Both sides have changes (or first contact with
                                // data): converge through the server merge so
                                // neither side loses anything, then apply the
                                // merged result locally and record the *actual*
                                // post-apply fingerprint (never the request's).
                                match post_merge(&endpoint, &bearer, &local, false) {
                                    Ok((merged, _counts)) => {
                                        let merged_version = merged.version;
                                        match apply_remote_snapshot(
                                            app,
                                            db_path,
                                            merged_version,
                                            &merged,
                                            "merge",
                                        ) {
                                            Ok(fp) => {
                                                save_record_after_sync(
                                                    db_path, &identity, email.clone(), &user_id,
                                                    merged_version, &fp, "merge",
                                                );
                                                known_fp = Some(fp);
                                                pending_save = None;
                                                last_push_fp = None;
                                                mark_live_connected(Some(app), merged_version);
                                            }
                                            Err(error) => {
                                                set_live_phase(
                                                    Some(app), "error", true, Some(error.message),
                                                );
                                            }
                                        }
                                    }
                                    Err(error) => {
                                        set_live_phase(Some(app), "error", true, Some(error.message));
                                    }
                                }
                            }
                        }
                    }
                    "ack" => {
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        if let Some((fp, _)) = pending_save.take() {
                            save_record_after_sync(
                                db_path, &identity, email.clone(), &user_id, version, &fp, "push",
                            );
                            // The server accepted exactly this fingerprint: the
                            // local vault (unchanged since the push) is in sync,
                            // so return to "connected" and clear the push guard.
                            known_fp = Some(fp);
                            last_push_fp = None;
                            mark_live_connected(Some(app), version);
                        }
                    }
                    "conflict" => {
                        pending_save = None;
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        let cloud = message
                            .get("snapshot")
                            .and_then(|raw| serde_json::from_value::<VaultSnapshotDto>(raw.clone()).ok())
                            .map(|snapshot| normalize_snapshot(&snapshot).0);
                        let local = match open_conn(db_path).and_then(|conn| export_snapshot_core(&conn, 0)) {
                            Ok(snapshot) => snapshot,
                            Err(_) => continue,
                        };
                        if let Some(cloud) = cloud {
                            let local_fp = snapshot_fingerprint(&local);
                            if snapshot_fingerprint(&cloud) == local_fp {
                                // Someone else already converged to our content.
                                save_record_after_sync(
                                    db_path, &identity, email.clone(), &user_id, version, &local_fp, "live",
                                );
                                known_fp = Some(local_fp);
                                last_push_fp = None;
                                mark_live_connected(Some(app), version);
                                continue;
                            }
                        }
                        match post_merge(&endpoint, &bearer, &local, false) {
                            Ok((merged, _counts)) => {
                                let merged_version = merged.version;
                                match apply_remote_snapshot(
                                    app,
                                    db_path,
                                    merged_version,
                                    &merged,
                                    "merge",
                                ) {
                                    Ok(fp) => {
                                        save_record_after_sync(
                                            db_path, &identity, email.clone(), &user_id, merged_version, &fp, "merge",
                                        );
                                        known_fp = Some(fp);
                                        pending_save = None;
                                        last_push_fp = None;
                                        mark_live_connected(Some(app), merged_version);
                                    }
                                    Err(error) => {
                                        set_live_phase(Some(app), "error", true, Some(error.message));
                                    }
                                }
                            }
                            Err(error) => {
                                set_live_phase(Some(app), "error", true, Some(error.message));
                            }
                        }
                    }
                    "note-ack" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let updated_at = message.get("updated_at").and_then(|v| v.as_str()).unwrap_or("");
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        if !note_uid.is_empty() {
                            let acked_markdown = match &in_flight_note {
                                Some((uid, markdown)) if uid == note_uid => Some(markdown.clone()),
                                _ => None,
                            };
                            // Only an ack for the frame we actually sent settles
                            // the realtime channel; a stray ack for another note
                            // (or a delayed older revision) must not move the
                            // base backwards.
                            let matches_flight = acked_markdown.is_some()
                                && in_flight_base
                                    .as_deref()
                                    .map_or(true, |base| base.is_empty() || updated_at >= base);
                            if matches_flight {
                                in_flight_note = None;
                                in_flight_base = None;
                                in_flight_sent_at = None;
                            }
                            let is_current = note_server_updated
                                .get(note_uid)
                                .map_or(true, |existing| updated_at >= existing.as_str());
                            if matches_flight && is_current && !updated_at.is_empty() {
                                note_server_updated.insert(note_uid.to_string(), updated_at.to_string());
                                if let Some(markdown) = acked_markdown {
                                    note_base_blocks.insert(
                                        note_uid.to_string(),
                                        BlockDoc::parse(&markdown).texts(),
                                    );
                                    note_base_markdown.insert(note_uid.to_string(), markdown);
                                }
                                // The note body itself is already in the local
                                // offline cache (autosave wrote it); only the
                                // server revision bookkeeping moves here.
                                advance_live_record_version(db_path, &identity, version);
                                // Don't interrupt an outstanding whole-vault save.
                                if pending_save.is_none() {
                                    mark_live_connected(Some(app), version);
                                }
                            }
                        }
                    }
                    "note-text" | "note-text-state" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let updated_at = message.get("updated_at").and_then(|v| v.as_str()).unwrap_or("");
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        // Patch-capable servers send `patch` against
                        // `base_updated_at`'s body (legacy servers / responses
                        // to `note-text-get` send the full `markdown`).
                        let markdown_owned: Option<String> =
                            if let Some(markdown) = message.get("markdown").and_then(|v| v.as_str()) {
                                Some(markdown.to_string())
                            } else if let Some(patch_raw) = message.get("patch") {
                                let frame_base = message
                                    .get("base_updated_at")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                let base_matches = !note_uid.is_empty()
                                    && !frame_base.is_empty()
                                    && note_server_updated
                                        .get(note_uid)
                                        .is_some_and(|current| current == frame_base);
                                let applied = if base_matches {
                                    serde_json::from_value::<TextPatch>(patch_raw.clone())
                                        .ok()
                                        .and_then(|patch| {
                                            note_base_markdown
                                                .get(note_uid)
                                                .and_then(|base| apply_text_patch(base, &patch))
                                        })
                                } else {
                                    None
                                };
                                match applied {
                                    Some(text) => Some(text),
                                    None => {
                                        // Our base is missing or stale (missed
                                        // frame / race). Never guess: ask for
                                        // this one note's authoritative body.
                                        let _ = ws_send_json(
                                            rt,
                                            &mut stream,
                                            &serde_json::json!({
                                                "type": "note-text-get",
                                                "note_uid": note_uid,
                                            }),
                                        );
                                        None
                                    }
                                }
                            } else {
                                None
                            };
                        let Some(markdown_owned) = markdown_owned else {
                            continue;
                        };
                        let markdown = markdown_owned.as_str();
                        // Any remote `note-text` proves the snapshot revision
                        // maps are current, so queued edits may go out.
                        if !note_uid.is_empty() {
                            maps_ready = true;
                            // Unknown uids (created on another device before the
                            // snapshot caught up) are applied by the next
                            // periodic pull, not here.
                            let is_fresh = note_server_updated
                                .get(note_uid)
                                .map_or(true, |existing| updated_at >= existing.as_str());
                            if let Some(db_markdown) = local_note_markdown(db_path, note_uid) {
                                if is_fresh {
                                    let in_flight_markdown = match &in_flight_note {
                                        Some((uid, text)) if uid == note_uid => Some(text.clone()),
                                        _ => None,
                                    };
                                    let pending_markdown = pending_note_for(note_uid);
                                    // Any queued or in-flight frame is an
                                    // unsent local edit — even when it already
                                    // equals the local cache (autosave wrote
                                    // the same text), because the server has
                                    // not confirmed it yet.
                                    let has_pending =
                                        in_flight_markdown.is_some() || pending_markdown.is_some();
                                    let local_markdown = pending_markdown
                                        .clone()
                                        .or_else(|| in_flight_markdown.clone())
                                        .unwrap_or_else(|| db_markdown.clone());
                                    let old_base = note_base_markdown.get(note_uid).cloned();
                                    note_server_updated
                                        .insert(note_uid.to_string(), updated_at.to_string());
                                    note_base_markdown
                                        .insert(note_uid.to_string(), markdown.to_string());
                                    note_base_blocks.insert(
                                        note_uid.to_string(),
                                        BlockDoc::parse(markdown).texts(),
                                    );
                                    let local_updated_at = local_note_updated_at(db_path, note_uid)
                                        .unwrap_or_else(|| updated_at.to_string());
                                    // Only a clean local vault with a recorded
                                    // fingerprint needs the pre-write export;
                                    // the post-write fingerprint is derived from
                                    // that same snapshot, so a remote keystroke
                                    // needs at most one full-vault export (and
                                    // none while a local merge is in flight).
                                    let record_before = read_record(db_path);
                                    let before_snapshot = if has_pending
                                        || record_before.fingerprint.is_none()
                                    {
                                        None
                                    } else {
                                        open_conn(db_path)
                                            .and_then(|conn| export_snapshot_core(&conn, 0))
                                            .ok()
                                    };
                                    let before_fp = before_snapshot.as_ref().map(snapshot_fingerprint);
                                    let local_was_clean =
                                        before_fp.is_some() && record_before.fingerprint == before_fp;
                                    let (final_markdown, resend) = if has_pending
                                        && local_markdown != markdown
                                    {
                                        let merged = merge_note_text(
                                            old_base.as_deref(),
                                            &local_markdown,
                                            markdown,
                                            &local_updated_at,
                                            updated_at,
                                        );
                                        let resend = if merged != markdown {
                                            Some(merged.clone())
                                        } else {
                                            None
                                        };
                                        (merged, resend)
                                    } else {
                                        // No local edit (or ours already equals
                                        // the server body): the server wins.
                                        (markdown.to_string(), None)
                                    };
                                    // Writing one note's paragraph body only
                                    // changes that note's markdown/updated_at,
                                    // so the post-write fingerprint equals the
                                    // pre-write snapshot with that one note
                                    // patched (no second full export needed).
                                    let after_fp = if local_was_clean {
                                        before_snapshot.as_ref().map(|snapshot| {
                                            let mut patched = snapshot.clone();
                                            if let Some(note) =
                                                patched.notes.iter_mut().find(|note| note.uid == note_uid)
                                            {
                                                note.markdown = final_markdown.clone();
                                                note.updated_at = updated_at.to_string();
                                            }
                                            snapshot_fingerprint(&patched)
                                        })
                                    } else {
                                        None
                                    };
                                    // The in-flight frame (if it was for this
                                    // note) is superseded by the merged resend
                                    // or by the adopted server body.
                                    if in_flight_markdown.is_some() {
                                        in_flight_note = None;
                                        in_flight_base = None;
                                        in_flight_sent_at = None;
                                    }
                                    match apply_note_text_local_with(
                                        db_path,
                                        note_uid,
                                        &final_markdown,
                                        updated_at,
                                        false,
                                    ) {
                                        Ok(Some(written)) => {
                                            emit_vault_changed(
                                                app,
                                                VaultChangedPayload {
                                                    reason: "note-text".to_string(),
                                                    note_uids: vec![note_uid.to_string()],
                                                    changed_note_ids: vec![written.note_id as i32],
                                                    removed_uids: Vec::new(),
                                                    version,
                                                    markdown: Some(final_markdown.clone()),
                                                    updated_at: Some(updated_at.to_string()),
                                                },
                                            );
                                            {
                                                let mut runtime = lock_live();
                                                mark_attachments_wanted(&mut runtime);
                                            }
                                            if has_pending {
                                                queue_note_resend_after_merge(
                                                    note_uid,
                                                    &local_markdown,
                                                    resend.as_deref(),
                                                    &local_updated_at,
                                                    updated_at,
                                                );
                                                advance_live_record_version(db_path, &identity, version);
                                            } else {
                                                record_live_version(version);
                                                if local_was_clean {
                                                    // Local was clean before:
                                                    // move the record to the
                                                    // new post-write fingerprint
                                                    // so the 2s fingerprint poll
                                                    // does not push it back.
                                                    let new_fp = after_fp.unwrap_or_else(|| {
                                                        open_conn(db_path)
                                                            .and_then(|conn| export_snapshot_core(&conn, 0))
                                                            .map(|snapshot| snapshot_fingerprint(&snapshot))
                                                            .unwrap_or_default()
                                                    });
                                                    save_record_after_sync(
                                                        db_path,
                                                        &identity,
                                                        email.clone(),
                                                        &user_id,
                                                        version,
                                                        &new_fp,
                                                        "remote",
                                                    );
                                                    known_fp = Some(new_fp);
                                                } else {
                                                    advance_live_record_version(db_path, &identity, version);
                                                }
                                            }
                                        }
                                        Ok(None) => {}
                                        Err(error) => {
                                            set_live_phase(
                                                Some(app),
                                                "error",
                                                true,
                                                Some(error.message),
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "note-conflict" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let updated_at = message.get("updated_at").and_then(|v| v.as_str()).unwrap_or("");
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        // Patch-capable servers may send a compact `patch`
                        // from our base body to the current server body
                        // instead of the full Markdown. Decode it against the
                        // base we know; if that is impossible, ask for the
                        // note's full state and keep the edit pending.
                        let server_markdown_owned: Option<String> =
                            if let Some(markdown) = message.get("markdown").and_then(|v| v.as_str()) {
                                Some(markdown.to_string())
                            } else if let Some(patch_raw) = message.get("patch") {
                                let base_stamp = message
                                    .get("base_updated_at")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                let base_matches = !note_uid.is_empty()
                                    && !base_stamp.is_empty()
                                    && note_server_updated
                                        .get(note_uid)
                                        .is_some_and(|current| current == base_stamp);
                                if base_matches {
                                    serde_json::from_value::<TextPatch>(patch_raw.clone())
                                        .ok()
                                        .and_then(|patch| {
                                            note_base_markdown.get(note_uid).and_then(|base| {
                                                apply_text_patch(base, &patch)
                                            })
                                        })
                                } else {
                                    None
                                }
                            } else {
                                None
                            };
                        let Some(server_markdown_owned) = server_markdown_owned else {
                            if !note_uid.is_empty() {
                                let _ = ws_send_json(
                                    rt,
                                    &mut stream,
                                    &serde_json::json!({
                                        "type": "note-text-get",
                                        "note_uid": note_uid,
                                    }),
                                );
                            }
                            continue;
                        };
                        let server_markdown = server_markdown_owned.as_str();
                        if !note_uid.is_empty() {
                            let in_flight_markdown = match &in_flight_note {
                                Some((uid, text)) if uid == note_uid => Some(text.clone()),
                                _ => None,
                            };
                            if in_flight_markdown.is_some() {
                                in_flight_note = None;
                                in_flight_base = None;
                                in_flight_sent_at = None;
                            }
                            let is_fresh = note_server_updated
                                .get(note_uid)
                                .map_or(true, |existing| updated_at >= existing.as_str());
                            if is_fresh && !updated_at.is_empty() {
                                // The server rejected our frame against this
                                // revision: record it as the base for the merge
                                // and for any later send, even when the uid is
                                // not (yet) in the local cache.
                                note_server_updated
                                    .insert(note_uid.to_string(), updated_at.to_string());
                                note_base_markdown
                                    .insert(note_uid.to_string(), server_markdown.to_string());
                                note_base_blocks.insert(
                                    note_uid.to_string(),
                                    BlockDoc::parse(server_markdown).texts(),
                                );
                            }
                            if let Some(db_markdown) = local_note_markdown(db_path, note_uid) {
                                if is_fresh {
                                    let pending_markdown = pending_note_for(note_uid);
                                    let local_markdown = in_flight_markdown
                                        .or(pending_markdown)
                                        .unwrap_or(db_markdown);
                                    let local_updated_at = local_note_updated_at(db_path, note_uid)
                                        .unwrap_or_else(|| updated_at.to_string());
                                    let base = note_base_markdown.get(note_uid).cloned();
                                    let merged = merge_note_text(
                                        base.as_deref(),
                                        &local_markdown,
                                        server_markdown,
                                        &local_updated_at,
                                        updated_at,
                                    );
                                    match apply_note_text_local_with(
                                        db_path,
                                        note_uid,
                                        &merged,
                                        updated_at,
                                        false,
                                    ) {
                                        Ok(Some(written)) => {
                                            emit_vault_changed(
                                                app,
                                                VaultChangedPayload {
                                                    reason: "note-text".to_string(),
                                                    note_uids: vec![note_uid.to_string()],
                                                    changed_note_ids: vec![written.note_id as i32],
                                                    removed_uids: Vec::new(),
                                                    version,
                                                    markdown: Some(merged.clone()),
                                                    updated_at: Some(updated_at.to_string()),
                                                },
                                            );
                                            {
                                                let mut runtime = lock_live();
                                                mark_attachments_wanted(&mut runtime);
                                            }
                                            if merged != server_markdown {
                                                // Resend the merged body with
                                                // the conflict's revision as
                                                // the new base. A newer edit
                                                // typed meanwhile is folded on
                                                // top of the merge, never lost.
                                                queue_note_resend_after_merge(
                                                    note_uid,
                                                    &local_markdown,
                                                    Some(&merged),
                                                    &local_updated_at,
                                                    updated_at,
                                                );
                                            } else {
                                                queue_note_resend_after_merge(
                                                    note_uid,
                                                    &local_markdown,
                                                    None,
                                                    &local_updated_at,
                                                    updated_at,
                                                );
                                            }
                                            advance_live_record_version(db_path, &identity, version);
                                        }
                                        Ok(None) => {}
                                        Err(error) => {
                                            set_live_phase(
                                                Some(app),
                                                "error",
                                                true,
                                                Some(error.message),
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "note-error" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let code = message.get("code").and_then(|v| v.as_str()).unwrap_or("");
                        if !note_uid.is_empty() {
                            let rejected_flight = match &in_flight_note {
                                Some((uid, text)) if uid == note_uid => Some((uid.clone(), text.clone())),
                                _ => None,
                            };
                            if rejected_flight.is_some() {
                                in_flight_note = None;
                                in_flight_base = None;
                                in_flight_sent_at = None;
                            }
                            match code {
                                "not_found" | "too_large" => clear_pending_note_for(note_uid),
                                "invalid_patch" => {
                                    // The server could not apply our patch:
                                    // resend the rejected body once as full
                                    // Markdown (a newer pending edit wins).
                                    force_full_note = Some(note_uid.to_string());
                                    restore_in_flight_note(rejected_flight);
                                }
                                "write_failed" => {
                                    // The server could not persist this edit.
                                    // Keep it for the full-save fallback (the
                                    // local cache holds the body), but don't
                                    // hammer the socket: realtime resends back off.
                                    note_error_retry_after =
                                        Some(Instant::now() + Duration::from_millis(1500));
                                    let message_text = message
                                        .get("message")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    if !message_text.is_empty() {
                                        set_live_phase(
                                            Some(app),
                                            "error",
                                            true,
                                            Some(format!("实时保存笔记失败：{message_text}")),
                                        );
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "note-block-ack" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let updated_at = message.get("updated_at").and_then(|v| v.as_str()).unwrap_or("");
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        if !note_uid.is_empty()
                            && matches!(&in_flight_note, Some((uid, _)) if uid == note_uid)
                        {
                            let flight_markdown = in_flight_note
                                .as_ref()
                                .map(|(_, m)| m.clone())
                                .unwrap_or_default();
                            let ops = in_flight_ops.take().unwrap_or_default();
                            in_flight_note = None;
                            in_flight_base = None;
                            in_flight_sent_at = None;
                            let results: Vec<BlockOpResult> = serde_json::from_value(
                                message.get("results").cloned().unwrap_or(serde_json::Value::Null),
                            )
                            .unwrap_or_default();
                            let ack_blocks: Vec<String> = serde_json::from_value(
                                message.get("blocks").cloned().unwrap_or(serde_json::Value::Null),
                            )
                            .unwrap_or_default();
                            let mut baseline = note_base_blocks.get(note_uid).cloned().unwrap_or_default();
                            let pending = pending_note_for(note_uid);
                            let db_markdown = local_note_markdown(db_path, note_uid).unwrap_or_default();
                            let latest_local = pending
                                .clone()
                                .or_else(|| Some(flight_markdown.clone()))
                                .unwrap_or_else(|| db_markdown.clone());
                            let mut local_doc = BlockDoc::parse(&latest_local);
                            let outcome = apply_ack_results(&mut local_doc, &mut baseline, &ops, &results);
                            note_base_blocks.insert(note_uid.to_string(), baseline.clone());
                            if !updated_at.is_empty() {
                                note_server_updated.insert(note_uid.to_string(), updated_at.to_string());
                            }
                            note_base_markdown.insert(
                                note_uid.to_string(),
                                render_baseline_blocks(&baseline, latest_local.ends_with('\n')),
                            );
                            if outcome.conflicts > 0 {
                                emit_vault_conflict(app, note_uid, outcome.conflicts);
                            }
                            let mut latest_after = latest_local;
                            let mut wrote_local = false;
                            if outcome.local_changed {
                                latest_after = local_doc.render();
                                wrote_local = apply_remote_block_markdown(
                                    app, db_path, note_uid, &latest_after, updated_at, version,
                                );
                            }
                            let baseline_hashes: Vec<String> =
                                baseline.iter().map(|b| text_fingerprint(b)).collect();
                            let need_resync = outcome.need_resync
                                || (!ack_blocks.is_empty() && ack_blocks != baseline_hashes);
                            if need_resync {
                                let _ = ws_send_json(
                                    rt,
                                    &mut stream,
                                    &serde_json::json!({
                                        "type": "note-blocks-get",
                                        "note_uid": note_uid,
                                    }),
                                );
                            } else {
                                let latest_blocks = BlockDoc::parse(&latest_after).texts();
                                if !diff_blocks(&baseline, &latest_blocks).is_empty() {
                                    let mut runtime = lock_live();
                                    if runtime.worker.is_some() && runtime.connected {
                                        runtime.pending_note = Some((note_uid.to_string(), latest_after));
                                        live_wake().notify_one();
                                    }
                                } else {
                                    clear_pending_note_for(note_uid);
                                }
                            }
                            advance_live_record_version(db_path, &identity, version);
                            let has_pending = pending_note_for(note_uid).is_some()
                                || in_flight_note.as_ref().is_some_and(|(u, _)| u == note_uid);
                            if !wrote_local && !has_pending && !need_resync {
                                if let Ok(snapshot) =
                                    open_conn(db_path).and_then(|conn| export_snapshot_core(&conn, 0))
                                {
                                    let fp = snapshot_fingerprint(&snapshot);
                                    save_record_after_sync(
                                        db_path, &identity, email.clone(), &user_id, version, &fp, "live",
                                    );
                                    known_fp = Some(fp);
                                }
                            }
                            if pending_save.is_none() {
                                mark_live_connected(Some(app), version);
                            }
                        }
                    }
                    "note-block-ops" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let updated_at = message.get("updated_at").and_then(|v| v.as_str()).unwrap_or("");
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        if !note_uid.is_empty() {
                            maps_ready = true;
                            let ops: Vec<BlockOp> = match serde_json::from_value(
                                message.get("ops").cloned().unwrap_or(serde_json::Value::Null),
                            ) {
                                Ok(ops) => ops,
                                Err(_) => {
                                    let _ = ws_send_json(
                                        rt,
                                        &mut stream,
                                        &serde_json::json!({
                                            "type": "note-blocks-get",
                                            "note_uid": note_uid,
                                        }),
                                    );
                                    continue;
                                }
                            };
                            let Some(db_markdown) = local_note_markdown(db_path, note_uid) else {
                                continue;
                            };
                            let Some(mut baseline) = note_base_blocks.get(note_uid).cloned() else {
                                let _ = ws_send_json(
                                    rt,
                                    &mut stream,
                                    &serde_json::json!({
                                        "type": "note-blocks-get",
                                        "note_uid": note_uid,
                                    }),
                                );
                                continue;
                            };
                            let pending = pending_note_for(note_uid);
                            let flight_md = match &in_flight_note {
                                Some((uid, m)) if uid == note_uid => Some(m.clone()),
                                _ => None,
                            };
                            let local_markdown = pending
                                .clone()
                                .or(flight_md)
                                .unwrap_or(db_markdown);
                            let mut local_doc = BlockDoc::parse(&local_markdown);
                            let outcome = apply_remote_ops(&mut local_doc, &mut baseline, &ops);
                            note_base_blocks.insert(note_uid.to_string(), baseline.clone());
                            if !updated_at.is_empty() {
                                note_server_updated.insert(note_uid.to_string(), updated_at.to_string());
                            }
                            note_base_markdown.insert(
                                note_uid.to_string(),
                                render_baseline_blocks(&baseline, local_markdown.ends_with('\n')),
                            );
                            if outcome.need_resync {
                                let _ = ws_send_json(
                                    rt,
                                    &mut stream,
                                    &serde_json::json!({
                                        "type": "note-blocks-get",
                                        "note_uid": note_uid,
                                    }),
                                );
                            }
                            if outcome.conflicts > 0 {
                                emit_vault_conflict(app, note_uid, outcome.conflicts);
                            }
                            let mut wrote_local = false;
                            if outcome.local_changed {
                                let merged = local_doc.render();
                                wrote_local = apply_remote_block_markdown(
                                    app, db_path, note_uid, &merged, updated_at, version,
                                );
                                let local_blocks = local_doc.texts();
                                if !diff_blocks(&baseline, &local_blocks).is_empty() {
                                    let mut runtime = lock_live();
                                    if runtime.worker.is_some()
                                        && runtime.connected
                                        && runtime.pending_note.is_none()
                                    {
                                        runtime.pending_note = Some((note_uid.to_string(), merged));
                                        live_wake().notify_one();
                                    }
                                }
                            }
                            let has_pending = pending_note_for(note_uid).is_some()
                                || in_flight_note.as_ref().is_some_and(|(u, _)| u == note_uid);
                            if !outcome.need_resync && !has_pending {
                                if wrote_local {
                                    if let Ok(snapshot) =
                                        open_conn(db_path).and_then(|conn| export_snapshot_core(&conn, 0))
                                    {
                                        let fp = snapshot_fingerprint(&snapshot);
                                        save_record_after_sync(
                                            db_path, &identity, email.clone(), &user_id, version, &fp,
                                            "remote",
                                        );
                                        known_fp = Some(fp);
                                    }
                                }
                                record_live_version(version);
                            }
                        }
                    }
                    "note-blocks-state" => {
                        let note_uid = message.get("note_uid").and_then(|v| v.as_str()).unwrap_or("");
                        let updated_at = message.get("updated_at").and_then(|v| v.as_str()).unwrap_or("");
                        let version = message.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
                        if !note_uid.is_empty() {
                            maps_ready = true;
                            let server_blocks: Vec<String> = message
                                .get("blocks")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|entry| {
                                            entry.get("content").and_then(|c| c.as_str()).map(str::to_string)
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let old_baseline = note_base_blocks.get(note_uid).cloned();
                            let pending = pending_note_for(note_uid);
                            let flight_md = match &in_flight_note {
                                Some((uid, m)) if uid == note_uid => Some(m.clone()),
                                _ => None,
                            };
                            let db_markdown = local_note_markdown(db_path, note_uid).unwrap_or_default();
                            let local_markdown = pending.clone().or(flight_md).unwrap_or(db_markdown);
                            let mut local_doc = BlockDoc::parse(&local_markdown);
                            let mut local_changed = false;
                            let mut conflicts = 0usize;
                            if let Some(mut working) = old_baseline {
                                let ops = diff_blocks(&working, &server_blocks);
                                let outcome = apply_remote_ops(&mut local_doc, &mut working, &ops);
                                conflicts = outcome.conflicts;
                                local_changed = outcome.local_changed;
                            }
                            note_base_blocks.insert(note_uid.to_string(), server_blocks.clone());
                            if !updated_at.is_empty() {
                                note_server_updated.insert(note_uid.to_string(), updated_at.to_string());
                            }
                            note_base_markdown.insert(
                                note_uid.to_string(),
                                render_baseline_blocks(&server_blocks, local_markdown.ends_with('\n')),
                            );
                            if conflicts > 0 {
                                emit_vault_conflict(app, note_uid, conflicts);
                            }
                            let mut latest_after = local_markdown;
                            let mut wrote_local = false;
                            if local_changed {
                                latest_after = local_doc.render();
                                wrote_local = apply_remote_block_markdown(
                                    app, db_path, note_uid, &latest_after, updated_at, version,
                                );
                            }
                            let local_blocks = BlockDoc::parse(&latest_after).texts();
                            if !diff_blocks(&server_blocks, &local_blocks).is_empty() {
                                let mut runtime = lock_live();
                                if runtime.worker.is_some()
                                    && runtime.connected
                                    && runtime.pending_note.is_none()
                                {
                                    runtime.pending_note = Some((note_uid.to_string(), latest_after));
                                    live_wake().notify_one();
                                }
                            } else if in_flight_note.as_ref().is_none_or(|(u, _)| u != note_uid) {
                                clear_pending_note_for(note_uid);
                            }
                            if wrote_local {
                                if let Ok(snapshot) =
                                    open_conn(db_path).and_then(|conn| export_snapshot_core(&conn, 0))
                                {
                                    let fp = snapshot_fingerprint(&snapshot);
                                    save_record_after_sync(
                                        db_path, &identity, email.clone(), &user_id, version, &fp, "remote",
                                    );
                                    known_fp = Some(fp);
                                }
                            }
                            record_live_version(version);
                        }
                    }
                    "pong" => {}
                    "error" => {
                        let code = message.get("code").and_then(|v| v.as_str()).unwrap_or("");
                        if code == "session_revoked" {
                            ws_close(rt, stream);
                            if let Some(flight) = in_flight_note.take() {
                                restore_in_flight_note(Some(flight));
                            }
                            // The access token lapsed (or the session was
                            // revoked). Mirror the web client: try one forced
                            // refresh-token rotation; on success reconnect with
                            // the fresh access token. Only a definitively
                            // rejected refresh (which clears the local session)
                            // stops the worker — a transient failure keeps
                            // retrying with the loop's backoff.
                            match live_bearer_with(vault, server_override, true) {
                                Ok(_) => {
                                    set_live_phase(Some(app), "connecting", false, None);
                                    return true;
                                }
                                Err(error) => {
                                    if !live_account_signed_in(vault) {
                                        set_live_phase(
                                            Some(app),
                                            "error",
                                            false,
                                            Some("登录状态已失效，请重新登录".to_string()),
                                        );
                                        return false;
                                    }
                                    set_live_phase(Some(app), "error", false, Some(error.message));
                                    return true;
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(None) => {}
        }

        // 2a. Outbound: realtime note-text frames. Only one frame is in
        // flight at a time; a newer edit replaces the pending one (each frame
        // carries the whole note body). The frame's `base_updated_at` is the
        // server revision we last knew for that note, so a concurrent edit
        // from another device comes back as `note-conflict` and is merged.
        // A frame is only sent while the maps agree with the server: after a
        // socket drop the maps are cleared and refreshed by the reconnected
        // snapshot before anything goes out.

        if in_flight_note.is_none() && (maps_ready || Instant::now() >= first_frame_deadline) {
            let retry_allowed = note_error_retry_after.map_or(true, |after| Instant::now() >= after);
            if let Some((uid, markdown)) = if retry_allowed { take_pending_note() } else { None } {
                let base = note_server_updated.get(&uid).cloned();
                // Block-level path: diff the server baseline blocks against the
                // local body and send only changed blocks/cells.
                if server_supports_block_sync {
                    if let Some(base_blocks) = note_base_blocks.get(&uid).cloned() {
                        let local_blocks = BlockDoc::parse(&markdown).texts();
                        let ops = diff_blocks(&base_blocks, &local_blocks);
                        if !ops.is_empty() {
                            let payload = serde_json::json!({
                                "type": "note-text",
                                "note_uid": uid,
                                "ops": ops,
                            });
                            if ws_send_json(rt, &mut stream, &payload) {
                                in_flight_note = Some((uid, markdown));
                                in_flight_base = base;
                                in_flight_sent_at = Some(Instant::now());
                                in_flight_ops = Some(ops);
                                continue;
                            }
                            {
                                let mut runtime = lock_live();
                                if runtime.pending_note.is_none() {
                                    runtime.pending_note = Some((uid, markdown));
                                }
                            }
                            if let Some(flight) = in_flight_note.take() {
                                restore_in_flight_note(Some(flight));
                            }
                            ws_close(rt, stream);
                            return true;
                        }
                        let base_markdown = note_base_markdown.get(&uid).cloned();
                        if markdown == base_markdown.unwrap_or_default() {
                            // Edit was undone back to the server body.
                            continue;
                        }
                        // Gaps-only difference: send the full body against the
                        // current base revision.
                        let payload = note_text_payload(&uid, &markdown, base.as_deref(), None);
                        if ws_send_json(rt, &mut stream, &payload) {
                            in_flight_note = Some((uid, markdown));
                            in_flight_base = base;
                            in_flight_sent_at = Some(Instant::now());
                            in_flight_ops = None;
                            continue;
                        }
                        {
                            let mut runtime = lock_live();
                            if runtime.pending_note.is_none() {
                                runtime.pending_note = Some((uid, markdown));
                            }
                        }
                        if let Some(flight) = in_flight_note.take() {
                            restore_in_flight_note(Some(flight));
                        }
                        ws_close(rt, stream);
                        return true;
                    }
                }
                let force_full = force_full_note.as_deref() == Some(uid.as_str());
                let base_markdown = if force_full || !server_supports_patch {
                    None
                } else {
                    note_base_markdown.get(&uid).cloned()
                };
                let payload =
                    note_text_payload(&uid, &markdown, base.as_deref(), base_markdown.as_deref());
                if ws_send_json(rt, &mut stream, &payload) {
                    if force_full {
                        force_full_note = None;
                    }
                    in_flight_note = Some((uid, markdown));
                    in_flight_base = base;
                    in_flight_sent_at = Some(Instant::now());
                    in_flight_ops = None;
                } else {
                    // Put the edit back (unless an even newer one arrived
                    // meanwhile) and reconnect; the next connection resends.
                    {
                        let mut runtime = lock_live();
                        if runtime.pending_note.is_none() {
                            runtime.pending_note = Some((uid, markdown));
                        }
                    }
                    if let Some(flight) = in_flight_note.take() {
                        restore_in_flight_note(Some(flight));
                    }
                    ws_close(rt, stream);
                    return true;
                }
            }
        }

        // 2a-bis. Attachments: upload local files the server manifest does not
        // have yet (first connection, after a paste/import, and periodically).
        // Skipped while a note edit or snapshot push is in flight so the
        // blocking HTTP pass never delays realtime typing.
        let attachments_due = {
            let rt = lock_live();
            rt.attachments_wanted
                || last_attachment_sync.map_or(true, |at| {
                    at.elapsed()
                        >= Duration::from_millis(super::attachment_sync::ATTACHMENT_SYNC_INTERVAL_MS)
                })
        };
        if pending_save.is_none() && in_flight_note.is_none() && attachments_due {
            {
                let mut rt = lock_live();
                rt.attachments_wanted = false;
            }
            last_attachment_sync = Some(Instant::now());
            // Best-effort: a failed pass is retried on the next interval; the
            // manifest hash check makes repeat passes cheap. Besides uploading
            // local files the server lacks, this downloads server attachments
            // that live local notes reference (e.g. pasted in the browser).
            match super::attachment_sync::sync_attachments(&endpoint, &bearer, db_path) {
                Ok(report) if report.downloaded > 0 => {
                    let version = read_record(db_path).last_version.unwrap_or(0);
                    emit_vault_changed(
                        app,
                        VaultChangedPayload {
                            reason: "attachments".to_string(),
                            note_uids: report.downloaded_note_uids,
                            changed_note_ids: report.downloaded_note_ids,
                            removed_uids: Vec::new(),
                            version,
                            markdown: None,
                            updated_at: None,
                        },
                    );
                }
                _ => {}
            }
        }

        // 2b. Periodic whole-vault reconcile: when idle, ask the server for a
        // fresh snapshot (`pull` → `snapshot` frame) so anything the small
        // note-text frames did not cover (a missed frame, structural changes,
        // another device) is converged through the existing snapshot/merge
        // logic. Skipped while any push or note edit is outstanding.
        if pending_save.is_none()
            && in_flight_note.is_none()
            && last_reconcile.elapsed() >= Duration::from_millis(RECONCILE_INTERVAL_MS)
            && lock_live().pending_note.is_none()
        {
            last_reconcile = Instant::now();
            if !ws_send_json(rt, &mut stream, &serde_json::json!({ "type": "pull" })) {
                if let Some(flight) = in_flight_note.take() {
                    restore_in_flight_note(Some(flight));
                }
                ws_close(rt, stream);
                return true;
            }
        }

        // 2. Outbound: push local edits (push command or a changed fingerprint).
        let wants_push = {
            let mut runtime = lock_live();
            std::mem::take(&mut runtime.push_wanted)
        };
        force_push |= wants_push;
        let note_work_pending =
            in_flight_note.is_some() || lock_live().pending_note.is_some();
        let due = force_push || last_fingerprint_check.elapsed() >= Duration::from_millis(PUSH_POLL_INTERVAL_MS);
        if pending_save.is_none() && !note_work_pending && due {
            force_push = false;
            last_fingerprint_check = Instant::now();
            let record = read_record(db_path);
            if record.initialized(&identity) {
                let local = match open_conn(db_path).and_then(|conn| export_snapshot_core(&conn, 0)) {
                    Ok(snapshot) => snapshot,
                    Err(_) => continue,
                };
                let local_fp = snapshot_fingerprint(&local);
                let differs = record.fingerprint.as_deref() != Some(local_fp.as_str());
                if differs && known_fp.as_deref() == Some(local_fp.as_str()) {
                    // Stability guard: the in-memory fingerprint says this exact
                    // content was already confirmed/applied, so the record file
                    // is stale (or an echo raced us). Repair the record instead
                    // of pushing the same snapshot again.
                    if record.initialized(&identity) {
                        save_record_after_sync(
                            db_path,
                            &identity,
                            email.clone(),
                            &user_id,
                            record.last_version.unwrap_or(0),
                            &local_fp,
                            record.last_action.as_deref().unwrap_or("live"),
                        );
                    }
                    last_push_fp = None;
                } else if differs && last_push_fp.as_deref() != Some(local_fp.as_str()) {
                    // The loop guard: only a real local change (fingerprint
                    // differs from what the last sync recorded) is pushed, so
                    // applying a remote snapshot never echoes back as a save.
                    let base_version = record.last_version.unwrap_or(0);
                    let payload = serde_json::json!({
                        "type": "save",
                        "base_version": base_version,
                        "snapshot": local,
                    });
                    if ws_send_json(rt, &mut stream, &payload) {
                        pending_save = Some((local_fp.clone(), Instant::now()));
                        last_push_fp = Some(local_fp);
                        set_live_phase(Some(app), "syncing", true, None);
                    } else {
                        if let Some(flight) = in_flight_note.take() {
                            restore_in_flight_note(Some(flight));
                        }
                        ws_close(rt, stream);
                        return true;
                    }
                } else {
                    // Same content as the last push on this connection and no
                    // save is outstanding (its answer was a conflict that did
                    // not change the local content): keep the guard so the same
                    // snapshot is not re-pushed in a loop. A real local edit
                    // changes the fingerprint and a fresh server update can also
                    // retry through the merge path.
                }
            }
        }
        if let Some((_, sent_at)) = &pending_save {
            if sent_at.elapsed() > SAVE_RESPONSE_TIMEOUT {
                if let Some(flight) = in_flight_note.take() {
                    restore_in_flight_note(Some(flight));
                }
                ws_close(rt, stream);
                set_live_phase(Some(app), "error", false, Some("等待服务器确认保存超时".to_string()));
                return true;
            }
        }
        if let Some(flight_sent_at) = in_flight_sent_at {
            if flight_sent_at.elapsed() > NOTE_ACK_TIMEOUT {
                let flight = in_flight_note.take();
                if let Some(flight) = flight {
                    let mut runtime = lock_live();
                    if runtime.pending_note.is_none() {
                        runtime.pending_note = Some(flight);
                    }
                }
                ws_close(rt, stream);
                return true;
            }
        }

        // 3. Keepalive.
        if last_ping.elapsed() >= WS_PING_INTERVAL && pending_save.is_none() {
            last_ping = Instant::now();
            if !ws_send_json(rt, &mut stream, &serde_json::json!({ "type": "ping" })) {
                if let Some(flight) = in_flight_note.take() {
                    restore_in_flight_note(Some(flight));
                }
                ws_close(rt, stream);
                return true;
            }
        }
    }
}

fn live_worker_loop(
    app: AppHandle,
    stop: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    vault: VaultPaths,
    db_path: String,
    server_override: Option<String>,
) {
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(_) => {
            set_live_phase(Some(&app), "error", false, Some("无法启动实时同步网络运行时".to_string()));
            done.store(true, Ordering::Relaxed);
            return;
        }
    };
    let mut backoff_secs: u64 = 1;
    {
        let mut rt = lock_live();
        rt.connected_since = None;
    }
    while !stop.load(Ordering::Relaxed) {
        let reconnect = live_session(
            &app,
            &stop,
            &vault,
            &db_path,
            server_override.as_deref(),
            &rt,
        );
        if stop.load(Ordering::Relaxed) {
            break;
        }
        if !reconnect {
            break;
        }
        // A connection that stayed up for a while resets the reconnect
        // backoff; a connection revoked right after opening keeps doubling it.
        if take_live_connection_healthy() {
            backoff_secs = 1;
        }
        sleep_interruptible(&stop, backoff_secs * 1000);
        backoff_secs = (backoff_secs * 2).min(WS_MAX_BACKOFF_SECS);
    }
    // Only an explicit stop returns the channel to "offline". A fatal auth
    // failure already set its own "error" phase with a message the user must
    // still see; overwriting it with "offline" hid the reason and left the
    // settings row silently disconnected.
    if stop.load(Ordering::Relaxed) {
        set_live_phase(Some(&app), "offline", false, None);
    }
    done.store(true, Ordering::Relaxed);
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Compare the local and cloud vault state and recommend the first-sync action.
#[tauri::command]
pub async fn vault_sync_status(
    state: State<'_, AppState>,
    server_url: String,
) -> Result<VaultSyncStateDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let db_path = vault.db_path.clone();
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    let live = {
        let rt = lock_live();
        live_status_of(&rt)
    };
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<VaultSyncStateDto, AppError> {
        let db_path_text = db_path.to_string_lossy().into_owned();
        let (account, endpoint, bearer) = ready_account_for(&vault, server_override.as_deref(), "检查同步状态")?;
        let email = account.email();
        let user_id = account
            .tokens
            .as_ref()
            .map(|tokens| tokens.user_id.clone())
            .unwrap_or_default();
        let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
        let record = read_record(&db_path_text);
        let identity = VaultSyncRecord::identity_key(&display, &user_id);

        let (local_is_pristine_local, local_counts, local_fp) = {
            let conn = open_conn(&db_path_text)?;
            let snapshot = export_snapshot_core(&conn, 0)?;
            (
                local_is_pristine(&conn),
                snapshot_counts(&snapshot),
                snapshot_fingerprint(&snapshot),
            )
        };

        let info = match fetch_vault_info(&endpoint, &bearer) {
            Ok(info) => info,
            Err(error) => {
                devices::clear_session_if_rejected(&vault, &error);
                return Err(error);
            }
        };
        let cloud_counts = info.counts();
        let local_tree = {
            let conn = open_conn(&db_path_text)?;
            let snapshot = export_snapshot_core(&conn, 0)?;
            tree_of_snapshot(&snapshot)
        };
        let cloud_tree = info.tree();
        let cloud_exists = info.exists && (cloud_counts.folders > 0 || cloud_counts.notes > 0);
        let cloud_version = if info.exists { Some(info.version) } else { None };
        let recommendation = if !cloud_exists {
            VaultSyncRecommendation::UploadLocal
        } else if local_is_pristine_local {
            VaultSyncRecommendation::PullCloud
        } else {
            VaultSyncRecommendation::Choose
        };
        let initialized = record.initialized(&identity);
        let already_synced = initialized
            && record.last_version == cloud_version
            && record.fingerprint.as_deref() == Some(local_fp.as_str());
        let live_ok = live.connected && live.server_url.as_deref() == Some(display.as_str());
        Ok(VaultSyncStateDto {
            local_is_pristine: local_is_pristine_local,
            local_counts,
            cloud_exists,
            cloud_version,
            cloud_counts,
            recommendation,
            already_synced,
            initialized,
            email,
            last_synced_at: record.last_synced_at.or(live.last_synced_at),
            server_url: display,
            live_phase: live.phase.clone(),
            live_connected: live_ok,
            local_tree,
            cloud_tree,
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "检查同步状态失败", error.to_string()))?;
    result
}

/// Overwrite the cloud vault with the local vault (first-sync "upload").
#[tauri::command]
pub async fn vault_sync_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
) -> Result<VaultSyncResultDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let db_path = vault.db_path.clone();
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<VaultSyncResultDto, AppError> {
        let db_path_text = db_path.to_string_lossy().into_owned();
        // Pause the live channel while we replace the cloud so no in-flight
        // save/poll can race the PUT or replay the old content afterwards.
        let _ = pause_live_channel();
        let (account, endpoint, bearer) = match ready_account_for(
            &vault,
            server_override.as_deref(),
            "上传笔记",
        ) {
            Ok(value) => value,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let email = account.email();
        let user_id = account
            .tokens
            .as_ref()
            .map(|tokens| tokens.user_id.clone())
            .unwrap_or_default();
        let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
        let identity = VaultSyncRecord::identity_key(&display, &user_id);
        let snapshot = match open_conn(&db_path_text).and_then(|conn| export_snapshot_core(&conn, 0)) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let local_fp = snapshot_fingerprint(&snapshot);
        let response = match put_snapshot(&endpoint, &bearer, &snapshot, 0) {
            Ok(response) => response,
            Err(error) => {
                devices::clear_session_if_rejected(&vault, &error);
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let (version, counts) = response;
        save_record_after_sync(&db_path_text, &identity, email, &user_id, version, &local_fp, "upload");
        let now = now_unix();
        start_live_from(&app, &vault, server_override.as_deref());
        Ok(VaultSyncResultDto {
            version,
            counts,
            applied: ApplyReportDto {
                nodes: snapshot_counts(&snapshot).folders + snapshot_counts(&snapshot).notes,
                folders: snapshot_counts(&snapshot).folders,
                notes: snapshot_counts(&snapshot).notes,
            },
            initialized: true,
            last_synced_at: now,
            action: "upload".to_string(),
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "上传本地笔记失败", error.to_string()))?;
    result
}

/// Overwrite the local vault with the cloud vault (first-sync "pull").
#[tauri::command]
pub async fn vault_sync_pull(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
) -> Result<VaultSyncResultDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let db_path = vault.db_path.clone();
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<VaultSyncResultDto, AppError> {
        let db_path_text = db_path.to_string_lossy().into_owned();
        // Pause the live channel while replacing the local vault so its poll
        // cannot push the half-replaced state to the server.
        let _ = pause_live_channel();
        let (account, endpoint, bearer) = match ready_account_for(
            &vault,
            server_override.as_deref(),
            "下载笔记",
        ) {
            Ok(value) => value,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let email = account.email();
        let user_id = account
            .tokens
            .as_ref()
            .map(|tokens| tokens.user_id.clone())
            .unwrap_or_default();
        let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
        let identity = VaultSyncRecord::identity_key(&display, &user_id);
        let cloud = match fetch_snapshot(&endpoint, &bearer) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                devices::clear_session_if_rejected(&vault, &error);
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        if cloud.folders.is_empty() && cloud.notes.is_empty() {
            start_live_from(&app, &vault, server_override.as_deref());
            return Err(AppError::new(
                ErrorCode::NotFound,
                "服务器上还没有这个账号的笔记，无法用服务器内容覆盖本机",
            ));
        }
        let before = match open_conn(&db_path_text).and_then(|conn| export_snapshot_core(&conn, 0)) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let applied = match apply_snapshot_core(&db_path_text, &cloud) {
            Ok(value) => value,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let after = {
            let conn = open_conn(&db_path_text)?;
            export_snapshot_core(&conn, 0)?
        };
        let fingerprint = snapshot_fingerprint(&after);
        let (note_uids, removed_uids) = changed_uids(&before, &after);
        let version = cloud.version;
        // Record before resuming the live worker (it compares against this).
        save_record_after_sync(&db_path_text, &identity, email, &user_id, version, &fingerprint, "pull");
        start_live_from(&app, &vault, server_override.as_deref());
        let now = now_unix();
        let changed_note_ids = local_note_ids_for(&db_path_text, &note_uids);
        emit_vault_changed(
            &app,
            VaultChangedPayload {
                reason: "pull".to_string(),
                note_uids,
                changed_note_ids,
                removed_uids,
                version,
                markdown: None,
                updated_at: None,
            },
        );
        Ok(VaultSyncResultDto {
            version,
            counts: snapshot_counts(&cloud),
            applied,
            initialized: true,
            last_synced_at: now,
            action: "pull".to_string(),
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "下载服务器笔记失败", error.to_string()))?;
    result
}

/// Preview a merge: local tree, cloud tree, merged tree + snapshot + changes.
/// Nothing is written on either side.
#[tauri::command]
pub async fn vault_sync_merge_preview(
    state: State<'_, AppState>,
    server_url: String,
) -> Result<VaultMergePreviewDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let db_path = vault.db_path.clone();
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<VaultMergePreviewDto, AppError> {
        let db_path_text = db_path.to_string_lossy().into_owned();
        let (_account, endpoint, bearer) = ready_account_for(&vault, server_override.as_deref(), "预览合并")?;
        let local = {
            let conn = open_conn(&db_path_text)?;
            export_snapshot_core(&conn, 0)?
        };
        let cloud = match fetch_snapshot(&endpoint, &bearer) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                devices::clear_session_if_rejected(&vault, &error);
                return Err(error);
            }
        };
        let (merged, counts) = post_merge(&endpoint, &bearer, &local, true)?;
        let changes = diff_vault_snapshots(&local, &cloud, &merged);
        let local_tree = tree_of_snapshot(&local);
        let cloud_tree = tree_of_snapshot(&cloud);
        let merged_tree = tree_of_snapshot(&merged);
        let local_total = local_tree.counts.folders + local_tree.counts.notes;
        let cloud_total = cloud_tree.counts.folders + cloud_tree.counts.notes;
        Ok(VaultMergePreviewDto {
            local: local_tree,
            cloud: cloud_tree,
            merged: merged_tree,
            merged_snapshot: merged,
            changes,
            counts,
            cloud_version: cloud.version,
            local_count: local_total,
            cloud_count: cloud_total,
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "预览合并失败", error.to_string()))?;
    result
}

/// Merge both sides on the server and apply the merged snapshot locally.
#[tauri::command]
pub async fn vault_sync_merge_apply(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
) -> Result<VaultSyncResultDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let db_path = vault.db_path.clone();
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<VaultSyncResultDto, AppError> {
        let db_path_text = db_path.to_string_lossy().into_owned();
        // Pause the live channel and wait for the worker thread to exit so its
        // poll/save cannot race the merge's local apply + record update.
        let _ = pause_live_channel();
        let (account, endpoint, bearer) = match ready_account_for(
            &vault,
            server_override.as_deref(),
            "合并笔记",
        ) {
            Ok(value) => value,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let email = account.email();
        let user_id = account
            .tokens
            .as_ref()
            .map(|tokens| tokens.user_id.clone())
            .unwrap_or_default();
        let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
        let identity = VaultSyncRecord::identity_key(&display, &user_id);
        let local = match open_conn(&db_path_text).and_then(|conn| export_snapshot_core(&conn, 0)) {
            Ok(snapshot) => snapshot,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let (merged, _counts) = match post_merge(&endpoint, &bearer, &local, false) {
            Ok(result) => result,
            Err(error) => {
                devices::clear_session_if_rejected(&vault, &error);
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let before = local.clone();
        let applied = match apply_snapshot_core(&db_path_text, &merged) {
            Ok(value) => value,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let after = {
            let conn = open_conn(&db_path_text)?;
            export_snapshot_core(&conn, 0)?
        };
        let fingerprint = snapshot_fingerprint(&after);
        let version = merged.version;
        let (note_uids, removed_uids) = changed_uids(&before, &after);
        // Record before resuming the live worker (it compares against this).
        save_record_after_sync(&db_path_text, &identity, email, &user_id, version, &fingerprint, "merge");
        start_live_from(&app, &vault, server_override.as_deref());
        let now = now_unix();
        let changed_note_ids = local_note_ids_for(&db_path_text, &note_uids);
        emit_vault_changed(
            &app,
            VaultChangedPayload {
                reason: "merge".to_string(),
                note_uids,
                changed_note_ids,
                removed_uids,
                version,
                markdown: None,
                updated_at: None,
            },
        );
        Ok(VaultSyncResultDto {
            version,
            counts: snapshot_counts(&merged),
            applied,
            initialized: true,
            last_synced_at: now,
            action: "merge".to_string(),
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "合并笔记失败", error.to_string()))?;
    result
}

/// Merge both sides and keep only one side's exclusive items, atomically.
///
/// Unlike the dialog's earlier three-step flow (`mergeApply` → replace local →
/// PUT), this runs with the live WebSocket worker paused and waiting for it to
/// exit first: no in-flight `save` or 2-second fingerprint poll can race the
/// narrowed replace, and the server's broadcast of the merged snapshot cannot
/// re-apply the dropped items. Steps:
///
/// 1. pause the live channel (wait for the worker thread to stop);
/// 2. export local + fetch cloud, ask the server for a merge *preview*
///    (`preview: true`, nothing written);
/// 3. diff the three snapshots and drop items exclusive to the other side
///    (`server`: drops client-only; `client`: drops server-only; `all`: none),
///    including descendants of a dropped folder;
/// 4. replace the cloud with the narrowed snapshot (`PUT`, version + 1);
/// 5. replace the local vault with it, re-export and record the actual local
///    fingerprint + the PUT version;
/// 6. restart the live channel (it now sees equal fingerprints and stays quiet).
#[tauri::command]
pub async fn vault_sync_merge_keep(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
    keep: String,
) -> Result<VaultSyncResultDto, AppError> {
    let strategy = MergeKeepStrategy::parse(&keep)?;
    let vault = vault_paths_of(state.inner())?;
    let db_path = vault.db_path.clone();
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<VaultSyncResultDto, AppError> {
        let db_path_text = db_path.to_string_lossy().into_owned();
        // Pause the live channel before any network call so no pending save or
        // poll tick can overwrite the narrowed result while we work.
        let _ = pause_live_channel();
        let (account, endpoint, bearer) = match ready_account_for(
            &vault,
            server_override.as_deref(),
            "合并并保留所选一侧",
        ) {
            Ok(value) => value,
            Err(error) => {
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let user_id = account
            .tokens
            .as_ref()
            .map(|tokens| tokens.user_id.clone())
            .unwrap_or_default();
        let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
        let identity = VaultSyncRecord::identity_key(&display, &user_id);
        let outcome = run_merge_keep(&endpoint, &bearer, &db_path_text, strategy);
        if let Err(error) = &outcome {
            devices::clear_session_if_rejected(&vault, error);
        }
        let (report, before, after, version) = match outcome {
            Ok(value) => value,
            Err(error) => {
                // Resume the live channel on failure too (nothing was written).
                start_live_from(&app, &vault, server_override.as_deref());
                return Err(error);
            }
        };
        let now = now_unix();
        let fingerprint = snapshot_fingerprint(&after);
        let (note_uids, removed_uids) = changed_uids(&before, &after);
        // Record the narrowed version + actual local fingerprint *before*
        // resuming the live worker: the worker compares the local export with
        // the record on its first tick and must see them equal, or it would
        // push the old (widened) content back to the server.
        save_record_after_sync(
            &db_path_text,
            &identity,
            None,
            &user_id,
            version,
            &fingerprint,
            "merge",
        );
        start_live_from(&app, &vault, server_override.as_deref());
        let changed_note_ids = local_note_ids_for(&db_path_text, &note_uids);
        emit_vault_changed(
            &app,
            VaultChangedPayload {
                reason: "merge".to_string(),
                note_uids,
                changed_note_ids,
                removed_uids,
                version,
                markdown: None,
                updated_at: None,
            },
        );
        Ok(VaultSyncResultDto {
            version,
            counts: report.counts,
            applied: report.applied,
            initialized: true,
            last_synced_at: now,
            action: "merge".to_string(),
        })
    })
    .await
    .map_err(|error| AppError::with_detail(ErrorCode::Internal, "合并笔记失败", error.to_string()))?;
    result
}

struct MergeKeepReport {
    counts: VaultCountsDto,
    applied: ApplyReportDto,
}

/// The HTTP + database work of [`vault_sync_merge_keep`] (caller has paused
/// the live channel). Returns the report, local snapshot before/after and the
/// PUT version.
fn run_merge_keep(
    endpoint: &ServerEndpoint,
    bearer: &str,
    db_path: &str,
    strategy: MergeKeepStrategy,
) -> Result<(MergeKeepReport, VaultSnapshotDto, VaultSnapshotDto, i64), AppError> {
    let local = {
        let conn = open_conn(db_path)?;
        export_snapshot_core(&conn, 0)?
    };
    let cloud = fetch_snapshot(endpoint, bearer)?;
    let (merged, _) = post_merge(endpoint, bearer, &local, true)?;
    let changes = compute_merge_changes(&local, &cloud, &merged);
    let narrowed = match strategy {
        MergeKeepStrategy::All => merged,
        _ => filter_merge_keep(&merged, &changes, strategy),
    };
    // Write the narrowed snapshot to the server first; its returned version is
    // the new cloud version (old + 1).
    let (version, _put_counts) = put_snapshot(endpoint, bearer, &narrowed, 0)?;
    let applied = apply_snapshot_core(db_path, &narrowed)?;
    let after = {
        let conn = open_conn(db_path)?;
        export_snapshot_core(&conn, 0)?
    };
    let counts = snapshot_counts(&narrowed);
    Ok((
        MergeKeepReport { counts, applied },
        local,
        after,
        version,
    ))
}

/// Start (or restart) the live WebSocket channel for the signed-in account.
#[tauri::command]
pub fn vault_sync_start(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
) -> Result<VaultLiveStatusDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let server_override = Some(server_url.trim().to_string()).filter(|value| !value.is_empty());
    start_live_inner(&app, &vault, server_override.as_deref())
}

/// Best-effort live-channel restart after a successful explicit sync.
fn start_live_from(app: &AppHandle, vault: &VaultPaths, server_override: Option<&str>) {
    let _ = start_live_inner(app, vault, server_override);
}

fn start_live_inner(
    app: &AppHandle,
    vault: &VaultPaths,
    server_override: Option<&str>,
) -> Result<VaultLiveStatusDto, AppError> {
    let (account_ok, user_id) = {
        let account = LocalAccount::load(vault);
        (
            account.signed_in(),
            account.tokens.as_ref().map(|tokens| tokens.user_id.clone()),
        )
    };
    if !account_ok {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "尚未登录账号，无法开启实时同步",
        ));
    }
    let server_override = server_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let display = server_override
        .clone()
        .or_else(|| LocalAccount::load(vault).profile.server_url.clone())
        .unwrap_or_default();
    let identity = VaultSyncRecord::identity_key(&display, user_id.as_deref().unwrap_or(""));

    // Only start the live channel once this account completed its first sync
    // on this machine; before that the dialog decides the direction and a
    // background push could write the wrong way.
    let record = read_record(vault.db_path.to_string_lossy().as_ref());
    if !record.initialized(&identity) {
        stop_live_worker();
        {
            let mut rt = lock_live();
            rt.phase = "offline".to_string();
            rt.connected = false;
            rt.server_url = Some(display);
            rt.last_error = None;
        }
        emit_live_status(app);
        return Ok(live_status_of(&lock_live()));
    }

    // Idempotent while the worker for this server is already alive: the login
    // flow may invoke start twice in quick succession (account change hook and
    // the first-sync dialog). Restarting would drop the socket the first call
    // just connected and leave callers holding a stale "connecting" status.
    {
        let rt = lock_live();
        let alive = rt.worker.is_some()
            && rt.server_url.as_deref() == Some(display.as_str())
            && matches!(rt.phase.as_str(), "connecting" | "connected" | "syncing");
        if alive {
            return Ok(live_status_of(&rt));
        }
    }

    // Whole-vault sync becomes the only server channel: stop the legacy
    // single-document `/sync` worker, clear its credentials and drop queued
    // `note-<id>` ops / document mirrors before the live socket opens. The
    // whole-vault record (`vault-sync.json`) is kept untouched.
    super::sync::stop_old_single_doc_sync(app, &vault.vault_path);

    stop_live_worker();
    let stop = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    {
        let mut rt = lock_live();
        rt.generation += 1;
        rt.worker = Some(LiveWorker {
            stop: Arc::clone(&stop),
            done: Arc::clone(&done),
        });
        rt.phase = "connecting".to_string();
        rt.connected = false;
        rt.server_url = Some(display.clone());
        rt.last_error = None;
        if rt.last_synced_at.is_none() {
            rt.last_synced_at = record.last_synced_at;
            rt.last_version = record.last_version;
        }
    }
    emit_live_status(app);

    let app_clone = app.clone();
    let vault_clone = vault.clone();
    let db_path = vault.db_path.to_string_lossy().into_owned();
    std::thread::Builder::new()
        .name("znotes-vault-sync".to_string())
        .spawn(move || live_worker_loop(app_clone, stop, done, vault_clone, db_path, server_override))
        .map_err(|error| {
            set_live_phase(Some(app), "error", false, Some("无法启动实时同步线程".to_string()));
            AppError::with_detail(ErrorCode::Internal, "无法启动实时同步", error.to_string())
        })?;
    Ok(live_status_of(&lock_live()))
}

/// Stop the live WebSocket channel (queued local edits stay in the database).
#[tauri::command]
pub fn vault_sync_stop(app: AppHandle) -> Result<VaultLiveStatusDto, AppError> {
    stop_live_worker();
    {
        let mut rt = lock_live();
        rt.phase = "offline".to_string();
        rt.connected = false;
        rt.last_error = None;
        rt.push_wanted = false;
        rt.pending_note = None;
        rt.attachments_wanted = false;
    }
    emit_live_status(&app);
    Ok(live_status_of(&lock_live()))
}

/// Ask the live channel to push local changes now (called after autosave).
///
/// A no-op when no worker is running; the next `vault_sync_start` performs a
/// handshake compare and catches up anyway.
#[tauri::command]
pub fn vault_sync_push_local(app: AppHandle) -> Result<VaultLiveStatusDto, AppError> {
    let status = {
        let mut rt = lock_live();
        if rt.worker.is_some() {
            rt.push_wanted = true;
            live_wake().notify_one();
        }
        live_status_of(&rt)
    };
    let _ = app;
    Ok(status)
}

/// Queue the latest body of one note for the realtime `note-text` channel.
///
/// The whole-vault `push_local` remains the accuracy fallback (and the offline
/// path); this fast path sends the edited note body over the same live socket
/// so typing reaches the server within a frame or two. A newer edit replaces
/// the previous pending one. When the live worker is not running the edit is
/// not queued: local autosave still writes the offline cache and the next full
/// save/merge converges it.
#[tauri::command]
pub fn vault_sync_send_note(
    note_uid: String,
    markdown: String,
) -> Result<VaultLiveStatusDto, AppError> {
    let note_uid = note_uid.trim().to_string();
    if note_uid.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "笔记标识不能为空"));
    }
    let status = {
        let mut rt = lock_live();
        queue_note_edit(&mut rt, &note_uid, &markdown);
        live_status_of(&rt)
    };
    Ok(status)
}

/// Current live channel state (for the settings page).
#[tauri::command]
pub fn vault_sync_live_status() -> VaultLiveStatusDto {
    let rt = lock_live();
    live_status_of(&rt)
}

/// Read the local sync bookkeeping for the current vault and account.
#[tauri::command]
pub fn vault_sync_record(state: State<'_, AppState>) -> Result<VaultSyncStateDto, AppError> {
    // Reuse the status shape without touching the network: cloud fields are
    // reported empty on failure so the settings page can show "尚未同步".
    let vault = vault_paths_of(state.inner())?;
    let db_path_text = vault.db_path.to_string_lossy().into_owned();
    let account = LocalAccount::load(&vault);
    let user_id = account
        .tokens
        .as_ref()
        .map(|tokens| tokens.user_id.clone())
        .unwrap_or_default();
    let server = account.profile.server_url.clone().unwrap_or_default();
    let identity = VaultSyncRecord::identity_key(&server, &user_id);
    let record = read_record(&db_path_text);
    let conn = open_conn(&db_path_text)?;
    let snapshot = export_snapshot_core(&conn, 0)?;
    let local_counts = snapshot_counts(&snapshot);
    let local_tree = tree_of_snapshot(&snapshot);
    let live = {
        let rt = lock_live();
        live_status_of(&rt)
    };
    Ok(VaultSyncStateDto {
        local_is_pristine: local_is_pristine(&conn),
        local_counts,
        cloud_exists: false,
        cloud_version: None,
        cloud_counts: VaultCountsDto::default(),
        recommendation: VaultSyncRecommendation::Choose,
        already_synced: false,
        initialized: record.initialized(&identity),
        email: account.email(),
        last_synced_at: record.last_synced_at,
        server_url: server,
        live_phase: live.phase,
        live_connected: live.connected,
        local_tree,
        cloud_tree: VaultTreeDto::default(),
    })
}

/// Extract the server's numeric note id from a `list_tree` RPC response body.
///
/// In whole-vault mode the server projects every note onto a `note-<id>`
/// document whose id is assigned by the server (`vault_node_ids`) and may
/// differ from the local SQLite id. Accepts the RPC envelope
/// (`{ "status": "ok", "data": [...] }`), a bare array or nested `children`,
/// and returns the id of the note node whose `uid` matches.
pub fn parse_server_note_doc_id(body: &[u8], uid: &str) -> Option<i32> {
    let uid = uid.trim();
    if uid.is_empty() {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    fn find(value: &serde_json::Value, uid: &str) -> Option<i32> {
        match value {
            serde_json::Value::Object(map) => {
                let node_type = map.get("node_type").and_then(|item| item.as_str());
                if map.get("uid").and_then(|item| item.as_str()) == Some(uid)
                    && matches!(node_type, None | Some("note"))
                {
                    if let Some(id) = map
                        .get("id")
                        .and_then(|item| item.as_i64())
                        .and_then(|id| i32::try_from(id).ok())
                    {
                        return Some(id);
                    }
                }
                for child in map.values() {
                    if let Some(found) = find(child, uid) {
                        return Some(found);
                    }
                }
                None
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    if let Some(found) = find(item, uid) {
                        return Some(found);
                    }
                }
                None
            }
            _ => None,
        }
    }
    find(&value, uid)
}

/// Resolve the server-side numeric id of one note (its `note-<id>` document)
/// for sharing in whole-vault mode.
///
/// Returns `Ok(None)` when the vault is not signed in or the note is not on
/// the server yet, so the caller can fall back to its local id.
#[tauri::command]
pub async fn vault_sync_note_doc_id(
    state: State<'_, AppState>,
    note_uid: String,
) -> Result<Option<i32>, AppError> {
    let note_uid = note_uid.trim().to_string();
    if note_uid.is_empty() {
        return Ok(None);
    }
    let vault = vault_paths_of(state.inner())?;
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<Option<i32>, AppError> {
        let (_account, endpoint, bearer) = match ready_account_for(&vault, None, "读取笔记文档") {
            Ok(value) => value,
            Err(_) => return Ok(None),
        };
        let response = match api_request(
            &endpoint,
            "POST",
            "/api/web/rpc/list_tree",
            &bearer,
            Some(&serde_json::json!({})),
        ) {
            Ok(response) => response,
            Err(error) => {
                devices::clear_session_if_rejected(&vault, &error);
                return Err(error);
            }
        };
        Ok(parse_server_note_doc_id(&response.body, &note_uid))
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "读取笔记文档失败", error.to_string())
    })?;
    result
}

/// Maps stable note uids to the local integer ids the explorer/editor use.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteUidMapDto {
    #[serde(default)]
    pub ids: BTreeMap<String, i32>,
}

/// Resolve the current local note id for every requested uid. Run after a
/// `vault:changed` event whose `note_uids` carry note uids.
#[tauri::command]
pub fn vault_note_ids(state: State<'_, AppState>, uids: Vec<String>) -> Result<NoteUidMapDto, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let conn = open_conn(vault.db_path.to_string_lossy().as_ref())?;
    let wanted: HashSet<&str> = uids.iter().map(String::as_str).collect();
    let mut stmt = conn
        .prepare("SELECT uid, id, type, deleted FROM nodes")
        .map_err(|error| map_db_err("读取本地节点失败", error))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(|error| map_db_err("读取本地节点失败", error))?;
    let mut ids = BTreeMap::new();
    for row in rows.flatten() {
        let (uid, id, node_type, deleted) = row;
        if node_type == "note" && deleted == 0 && wanted.contains(uid.as_str()) {
            ids.insert(uid, id as i32);
        }
    }
    Ok(NoteUidMapDto { ids })
}

/// Current local vault fingerprint (for diagnostics/tests).
#[tauri::command]
pub fn vault_local_fingerprint(state: State<'_, AppState>) -> Result<String, AppError> {
    let vault = vault_paths_of(state.inner())?;
    let conn = open_conn(vault.db_path.to_string_lossy().as_ref())?;
    let snapshot = export_snapshot_core(&conn, 0)?;
    Ok(snapshot_fingerprint(&snapshot))
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn now_nanos() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0)
    }

    struct TempVault {
        root: PathBuf,
        db_path: PathBuf,
    }

    impl TempVault {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "znotes-vault-sync-{tag}-{}-{}",
                std::process::id(),
                now_nanos()
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(root.join(".znotes")).expect("create temp vault");
            let db_path = root.join(".znotes").join("index.db");
            let conn = db::open_db(&db_path).expect("open temp db");
            znotes_core::seed::seed_if_empty(&conn).expect("seed temp vault");
            znotes_core::default_folder::adopt_root_notes(&conn).expect("adopt seeded notes");
            Self { root, db_path }
        }

        fn db_text(&self) -> String {
            self.db_path.to_string_lossy().into_owned()
        }

        fn conn(&self) -> Connection {
            db::open_db(&self.db_path).expect("open temp db")
        }
    }

    impl Drop for TempVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn export_includes_folders_notes_markdown_tags_and_attributes() {
        let vault = TempVault::new("export");
        let conn = vault.conn();
        let folder = znotes_core::tree::create_node(&conn, None, "folder", "项目").expect("folder");
        let note = znotes_core::note::create_note(&conn, Some(folder.id), "草稿", Some("# 标题\n\n正文")).expect("note");
        tags::assign_tag(&conn, note.node.id, "工作/计划").expect("assign tag");
        znotes_core::db::view::create_attribute(&conn, "来源", "text", &[]).expect("attribute");
        let attribute = db::attr::get_attribute_by_name(&conn, "来源").expect("lookup").expect("exists");
        znotes_core::db::view::set_attribute_value(&conn, note.node.id, attribute.id, Some("会议")).expect("value");
        // Soft-deleted nodes never enter the snapshot.
        let trashed = znotes_core::note::create_note(&conn, Some(folder.id), "已删除", Some("x")).expect("note2");
        znotes_core::tree::delete_node(&conn, &vault.db_path, trashed.node.id).expect("trash");

        let snapshot = export_snapshot_core(&conn, 0).expect("export");
        assert!(snapshot.folders.iter().any(|f| f.uid == folder.uid && f.title == "项目"));
        assert!(snapshot.folders.iter().any(|f| f.title == "默认" && f.parent_uid.is_none()));
        let exported = snapshot.notes.iter().find(|n| n.uid == note.node.uid).expect("note exported");
        assert_eq!(exported.title, "草稿");
        assert_eq!(exported.markdown, "# 标题\n\n正文");
        assert_eq!(exported.tags, vec!["工作/计划".to_string()]);
        assert_eq!(exported.attributes.get("来源").map(String::as_str), Some("会议"));
        assert!(!exported.attributes.contains_key("tags"));
        assert!(!snapshot.notes.iter().any(|n| n.title == "已删除"));
    }

    #[test]
    fn apply_writes_snapshot_readable_by_get_note_and_round_trips() {
        let vault = TempVault::new("apply");
        let snapshot = VaultSnapshotDto {
            version: 4,
            folders: vec![
                VaultFolderSnapshot {
                    uid: "folder-default".into(),
                    parent_uid: None,
                    title: "默认".into(),
                    sort: 0,
                    created_at: "2026-01-01T00:00:00.000Z".into(),
                },
                VaultFolderSnapshot {
                    uid: "folder-sub".into(),
                    parent_uid: Some("folder-default".into()),
                    title: "子目录".into(),
                    sort: 1,
                    created_at: "2026-01-01T00:00:00.000Z".into(),
                },
            ],
            notes: vec![VaultNoteSnapshot {
                uid: "note-a".into(),
                parent_uid: "folder-sub".into(),
                title: "远端笔记".into(),
                note_type: "text".into(),
                icon: None,
                sort: 0,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                updated_at: "2026-01-02T00:00:00.000Z".into(),
                markdown: "## 你好\n\n- [ ] 任务".into(),
                tags: vec!["标签A".into()],
                attributes: BTreeMap::from([("优先级".to_string(), "高".to_string())]),
            }],
            preferences: None,
        };
        let report = apply_snapshot_core(&vault.db_text(), &snapshot).expect("apply");
        assert_eq!(report.notes, 1);
        assert_eq!(report.folders, 2);
        let conn = vault.conn();
        let entries = znotes_core::tree::list_tree(&conn).expect("tree");
        let node = entries.iter().find(|e| e.node.uid == "note-a").expect("note node");
        assert_eq!(node.node.title, "远端笔记");
        assert_eq!(node.depth, 2);
        let note = znotes_core::note::get_note(&conn, node.node.id).expect("get note");
        assert_eq!(note.blocks.len(), 1);
        assert_eq!(note.blocks[0].content, "## 你好\n\n- [ ] 任务");
        assert_eq!(tags::note_tags(&conn, node.node.id).expect("tags"), vec!["标签A".to_string()]);
        let reexported = export_snapshot_core(&conn, 0).expect("re-export");
        assert_eq!(reexported.notes.len(), 1);
        let again = reexported.notes.iter().find(|n| n.uid == "note-a").expect("note");
        assert_eq!(again.markdown, "## 你好\n\n- [ ] 任务");
        assert_eq!(again.tags, vec!["标签A".to_string()]);
        assert_eq!(again.attributes.get("优先级").map(String::as_str), Some("高"));
        assert!(reexported.notes.iter().all(|n| n.parent_uid == "folder-sub"));
        // A backup copy exists under <vault>/.znotes/sync/backups.
        let backups = vault.root.join(".znotes").join("sync").join("backups");
        assert!(std::fs::read_dir(&backups).map(|mut it| it.next().is_some()).unwrap_or(false));
    }

    #[test]
    fn apply_keeps_row_ids_for_existing_uids_and_removes_missing_nodes() {
        let vault = TempVault::new("apply-reuse");
        // Start from the seeded vault: the two seeded notes keep their row ids
        // when the cloud snapshot still contains their uids...
        let conn = vault.conn();
        let exported = export_snapshot_core(&conn, 0).expect("export");
        let seeded_ids: Vec<i64> = {
            let entries = znotes_core::tree::list_tree(&conn).expect("tree");
            entries.iter().filter(|e| e.node.node_type == "note").map(|e| e.node.id).collect()
        };
        drop(conn);
        // ...a cloud copy that dropped one seeded note and edited the other.
        let mut cloud = exported.clone();
        let dropped = cloud.notes.remove(0);
        cloud.notes[0].markdown = "云端改过".into();
        cloud.notes[0].updated_at = "2026-02-01T00:00:00.000Z".into();
        let report = apply_snapshot_core(&vault.db_text(), &cloud).expect("apply");
        assert_eq!(report.notes, 1);
        let conn = vault.conn();
        let entries = znotes_core::tree::list_tree(&conn).expect("tree");
        let notes: Vec<&znotes_core::TreeEntry> =
            entries.iter().filter(|e| e.node.node_type == "note").collect();
        assert_eq!(notes.len(), 1);
        assert!(seeded_ids.contains(&notes[0].node.id), "kept the row id for the surviving uid");
        assert_eq!(notes[0].node.uid, cloud.notes[0].uid);
        assert_ne!(notes[0].node.uid, dropped.uid);
        let note = znotes_core::note::get_note(&conn, notes[0].node.id).expect("get note");
        assert_eq!(note.blocks[0].content, "云端改过");
    }

    #[test]
    fn apply_keeps_referenced_attachment_rows_and_drops_unreferenced_ones() {
        let vault = TempVault::new("apply-attachments");
        let conn = vault.conn();
        let folder = znotes_core::tree::list_tree(&conn)
            .expect("tree")
            .into_iter()
            .find(|entry| entry.node.node_type == "folder")
            .expect("default folder")
            .node;
        let note = znotes_core::note::create_note(&conn, Some(folder.id), "带图", Some("占位"))
            .expect("note");
        let note_id = note.node.id;
        let note_uid = note.node.uid.clone();
        let imported = znotes_core::attachments::import_attachment(
            &conn,
            &vault.root,
            note_id,
            "默认",
            "pic.png",
            b"PNG-APPLY",
        )
        .expect("import attachment");
        let stored_name = imported.filename.clone();
        let body = format!("![图](assets/{stored_name})");
        conn.execute(
            "UPDATE blocks SET content = ?1 WHERE node_id = ?2",
            params![&body, note_id],
        )
        .expect("body");
        let snapshot = export_snapshot_core(&conn, 0).expect("export");
        drop(conn);

        // Applying a snapshot whose body still references the attachment keeps
        // the row, blob and cache file.
        apply_snapshot_core(&vault.db_text(), &snapshot).expect("apply referenced");
        {
            let conn = vault.conn();
            let rows = db::attachments_for_node(&conn, note_id).expect("rows");
            assert_eq!(rows.len(), 1);
            assert_eq!(
                znotes_core::attachments::basename(&rows[0].path),
                stored_name
            );
            assert_eq!(
                rows[0].blob_hash.as_deref(),
                Some(imported.attachment.hash.as_str())
            );
            assert!(db::blob_exists(&conn, &imported.attachment.hash).unwrap());
            let cache = vault
                .root
                .join(format!(".znotes/cache/attachments/{note_id}/assets/{stored_name}"));
            assert_eq!(std::fs::read(cache).expect("cache file"), b"PNG-APPLY");
        }

        // A snapshot that no longer references the file drops only the row;
        // the shared blob stays.
        let mut stripped = snapshot.clone();
        let target = stripped
            .notes
            .iter_mut()
            .find(|note| note.uid == note_uid)
            .expect("note");
        target.markdown = "正文不再引用附件".into();
        apply_snapshot_core(&vault.db_text(), &stripped).expect("apply stripped");
        {
            let conn = vault.conn();
            assert!(db::attachments_for_node(&conn, note_id)
                .expect("rows")
                .is_empty());
            assert!(db::blob_exists(&conn, &imported.attachment.hash).unwrap());
        }

        // A brand-new note referencing an attachment name (no local row yet)
        // applies cleanly; the download pass fills the row later.
        let mut with_new = stripped.clone();
        with_new.notes.push(VaultNoteSnapshot {
            uid: "note-new-att".into(),
            parent_uid: folder.uid.clone(),
            title: "新笔记".into(),
            note_type: "text".into(),
            icon: None,
            sort: 0,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-01T00:00:00.000Z".into(),
            markdown: format!("![图](assets/{stored_name})"),
            tags: vec![],
            attributes: BTreeMap::new(),
        });
        apply_snapshot_core(&vault.db_text(), &with_new).expect("apply new note");
        let conn = vault.conn();
        let entries = znotes_core::tree::list_tree(&conn).expect("tree");
        let new_id = entries
            .iter()
            .find(|entry| entry.node.uid == "note-new-att")
            .expect("new note")
            .node
            .id;
        assert!(db::attachments_for_node(&conn, new_id)
            .expect("rows")
            .is_empty());
    }

    #[test]
    fn orphan_notes_are_rehomed_to_default() {
        let snapshot = VaultSnapshotDto {
            version: 1,
            folders: vec![VaultFolderSnapshot {
                uid: "other".into(),
                parent_uid: None,
                title: "其他".into(),
                sort: 0,
                created_at: "2026-01-01T00:00:00.000Z".into(),
            }],
            notes: vec![VaultNoteSnapshot {
                uid: "orphan".into(),
                parent_uid: "missing-folder".into(),
                title: "孤儿".into(),
                note_type: "text".into(),
                icon: None,
                sort: 0,
                created_at: "2026-01-01T00:00:00.000Z".into(),
                updated_at: "2026-01-01T00:00:00.000Z".into(),
                markdown: "内容".into(),
                tags: vec![],
                attributes: BTreeMap::new(),
            }],
            preferences: None,
        };
        let (normalized, default_uid) = normalize_snapshot(&snapshot);
        assert_eq!(normalized.notes[0].parent_uid, default_uid);
        let default = normalized.folders.iter().find(|f| f.uid == default_uid).expect("default folder");
        assert_eq!(default.title, DEFAULT_FOLDER_TITLE);
    }

    #[test]
    fn pristine_detection_tracks_seeded_notes_only() {
        let vault = TempVault::new("pristine");
        let conn = vault.conn();
        assert!(local_is_pristine(&conn), "freshly seeded vault is pristine");
        let folder = znotes_core::default_folder::find_default_folder(&conn).expect("lookup").expect("default folder");
        znotes_core::note::create_note(&conn, Some(folder.id), "新笔记", Some("内容")).expect("note");
        assert!(!local_is_pristine(&conn), "an extra note is real data");
    }

    #[test]
    fn pristine_is_false_once_a_seeded_note_body_changes() {
        let vault = TempVault::new("pristine-edit");
        let conn = vault.conn();
        let entries = znotes_core::tree::list_tree(&conn).expect("tree");
        let welcome = entries.iter().find(|e| e.node.title == WELCOME_TITLE).expect("welcome");
        znotes_core::note::save_note(
            &conn,
            welcome.node.id,
            &[znotes_core::db::block::BlockInput {
                uid: None,
                parent_block_id: None,
                block_type: "paragraph".into(),
                sort: 0,
                content: "改过了".into(),
                props: "{}".into(),
            }],
        )
        .expect("save");
        assert!(!local_is_pristine(&conn));
    }

    #[test]
    fn change_list_marks_added_remote_only_and_updated_items() {
        let local = VaultSnapshotDto {
            version: 0,
            folders: vec![VaultFolderSnapshot {
                uid: "f".into(),
                parent_uid: None,
                title: "默认".into(),
                sort: 0,
                created_at: "2026-01-01T00:00:00.000Z".into(),
            }],
            notes: vec![
                note("n-both", "f", "v1", "2026-01-01T00:00:00.000Z"),
                note("n-local", "f", "本地", "2026-01-01T00:00:00.000Z"),
            ],
            preferences: None,
        };
        let cloud = VaultSnapshotDto {
            version: 2,
            folders: local.folders.clone(),
            notes: vec![
                note("n-both", "f", "v2", "2026-01-03T00:00:00.000Z"),
                note("n-cloud", "f", "云端", "2026-01-02T00:00:00.000Z"),
            ],
            preferences: None,
        };
        let merged = VaultSnapshotDto {
            version: 3,
            folders: local.folders.clone(),
            notes: vec![
                note("n-both", "f", "v2", "2026-01-03T00:00:00.000Z"),
                note("n-local", "f", "本地", "2026-01-01T00:00:00.000Z"),
                note("n-cloud", "f", "云端", "2026-01-02T00:00:00.000Z"),
            ],
            preferences: None,
        };
        let changes = diff_vault_snapshots(&local, &cloud, &merged);
        let by_uid = |uid: &str| changes.iter().find(|c| c.uid == uid).expect("change row");
        assert_eq!(by_uid("n-both").kind, "updated");
        assert_eq!(by_uid("n-both").source, "cloud");
        assert_eq!(by_uid("n-local").kind, "local-only");
        assert_eq!(by_uid("n-cloud").kind, "remote-only");
        assert_eq!(by_uid("f").kind, "unchanged");
    }

    fn note(uid: &str, parent: &str, markdown: &str, updated: &str) -> VaultNoteSnapshot {
        VaultNoteSnapshot {
            uid: uid.into(),
            parent_uid: parent.into(),
            title: uid.into(),
            note_type: "text".into(),
            icon: None,
            sort: 0,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: updated.into(),
            markdown: markdown.into(),
            tags: vec![],
            attributes: BTreeMap::new(),
        }
    }

    /// Minimal HTTP/1.1 stub that answers one request per connection.
    fn spawn_stub(responses: Vec<(u16, serde_json::Value)>) -> (u16, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            let total = responses.len();
            for (index, (status, body)) in responses.into_iter().enumerate() {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                while let Ok(n) = stream.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(split) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&raw[..split]).to_string();
                        let length = head
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if raw.len() >= split + 4 + length {
                            break;
                        }
                    }
                }
                seen.push(String::from_utf8_lossy(&raw).into_owned());
                let text = body.to_string();
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                );
                let _ = stream.write_all(response.as_bytes());
                if index + 1 == total {
                    break;
                }
            }
            seen
        });
        (port, handle)
    }

    fn stub_endpoint(port: u16) -> ServerEndpoint {
        let (endpoint, _) = endpoint_of(&format!("ws://127.0.0.1:{port}")).expect("endpoint");
        endpoint
    }

    #[test]
    fn http_stub_parses_vault_info_snapshot_and_put_merge() {
        let info = serde_json::json!({
            "exists": true,
            "version": 3,
            "folders": [{ "uid": "f", "parent_uid": null, "title": "默认", "sort": 0 }],
            "notes": [{ "uid": "n", "parent_uid": "f", "title": "N", "note_type": "text",
                         "sort": 0, "created_at": "2026-01-01T00:00:00.000Z",
                         "updated_at": "2026-01-01T00:00:00.000Z", "tags": [] }],
            "counts": { "folders": 1, "notes": 1 }
        });
        let snapshot = serde_json::json!({
            "version": 3,
            "folders": [{ "uid": "f", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": "n", "parent_uid": "f", "title": "N", "note_type": "text", "icon": null,
                         "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                         "markdown": "正文", "tags": ["t"], "attributes": {} }]
        });
        let put_reply = serde_json::json!({ "version": 4, "counts": { "folders": 1, "notes": 1 } });
        let merge_reply = serde_json::json!({
            "version": 5,
            "folders": snapshot["folders"].clone(),
            "notes": snapshot["notes"].clone(),
            "counts": { "folders": 1, "notes": 1 }
        });
        let (port, handle) = spawn_stub(vec![
            (200, info),
            (200, snapshot.clone()),
            (200, put_reply),
            (200, merge_reply),
        ]);
        let endpoint = stub_endpoint(port);
        let info = fetch_vault_info(&endpoint, "za1.test").expect("info");
        assert!(info.exists);
        assert_eq!(info.version, 3);
        assert_eq!(info.tree().counts.notes, 1);
        let fetched = fetch_snapshot(&endpoint, "za1.test").expect("snapshot");
        assert_eq!(fetched.notes[0].markdown, "正文");
        let (version, counts) = put_snapshot(&endpoint, "za1.test", &fetched, 3).expect("put");
        assert_eq!(version, 4);
        assert_eq!(counts, VaultCountsDto { folders: 1, notes: 1 });
        let (merged, counts) = post_merge(&endpoint, "za1.test", &fetched, true).expect("merge");
        assert_eq!(merged.version, 5);
        assert_eq!(counts.notes, 1);
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 4);
        assert!(seen[0].starts_with("GET /api/vault HTTP/1.1"));
        assert!(seen[0].contains("Authorization: Bearer za1.test"));
        assert!(seen[2].starts_with("PUT /api/vault/snapshot HTTP/1.1"));
        assert!(seen[3].starts_with("POST /api/vault/merge HTTP/1.1"));
        assert!(seen[3].contains("\"preview\":true"));
    }

    #[test]
    fn http_401_maps_to_relogin_error() {
        let (port, handle) = spawn_stub(vec![(401, serde_json::json!({ "error": "unauthorized" }))]);
        let endpoint = stub_endpoint(port);
        let error = api_request(&endpoint, "GET", "/api/vault", "za1.bad", None).expect_err("401");
        assert_eq!(error.message, "登录状态已失效，请重新登录");
        assert!(devices::auth_rejected(&error));
        let _ = handle.join();
    }

    #[test]
    fn live_status_defaults_to_offline() {
        let status = live_status_of(&VaultLiveRuntime::default());
        assert_eq!(status.phase, "offline");
        assert!(!status.connected);
    }

    #[test]
    fn live_phase_transitions_never_self_deadlock() {
        // Regression: `mark_live_connected` used to be called while holding a
        // `lock_live()` guard, and `set_live_phase` re-locked the same
        // non-reentrant mutex — the worker froze and `vault_sync_live_status`
        // never returned. Every transition must complete and release the lock.
        let (tx, rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            // syncing → connected (the ack path), then back to offline.
            set_live_phase(None, "syncing", true, None);
            mark_live_connected(None, 7);
            {
                // Inspect under a fresh lock and assert the guard can be taken
                // with `try_lock`: a self-deadlock would hang here forever.
                let rt = live_runtime().try_lock().expect("runtime lock must be free");
                assert_eq!(rt.phase, "connected");
                assert!(rt.connected);
                assert_eq!(rt.last_version, Some(7));
                assert!(rt.last_synced_at.is_some());
            }
            record_live_version(8);
            set_live_phase(None, "offline", false, None);
            tx.send(()).expect("signal completion");
        });
        rx.recv_timeout(Duration::from_secs(3))
            .expect("phase transitions deadlocked (lock_live re-entered)");
        worker.join().expect("worker thread");
        let rt = live_runtime().try_lock().expect("lock released after transitions");
        assert_eq!(rt.phase, "offline");
        assert!(!rt.connected);
        assert_eq!(rt.last_version, Some(8));
    }

    #[test]
    fn record_round_trips_and_scopes_to_identity() {
        let vault = TempVault::new("record");
        let db = vault.db_text();
        let identity = VaultSyncRecord::identity_key("ws://127.0.0.1:8787", "user-1");
        save_record_after_sync(&db, &identity, Some("a@b.c".into()), "user-1", 7, "fp-1", "upload");
        let record = read_record(&db);
        assert_eq!(record.last_version, Some(7));
        assert_eq!(record.fingerprint.as_deref(), Some("fp-1"));
        assert_eq!(record.email.as_deref(), Some("a@b.c"));
        assert!(record.initialized(&identity));
        assert!(!record.initialized(&VaultSyncRecord::identity_key("ws://127.0.0.1:8787", "user-2")));
        assert!(!record.initialized(&VaultSyncRecord::identity_key("ws://other:1", "user-1")));
    }

    #[test]
    fn fingerprint_is_order_independent() {
        let a = VaultSnapshotDto {
            version: 0,
            folders: vec![
                VaultFolderSnapshot { uid: "a".into(), parent_uid: None, title: "A".into(), sort: 0, created_at: "x".into() },
                VaultFolderSnapshot { uid: "b".into(), parent_uid: None, title: "B".into(), sort: 1, created_at: "x".into() },
            ],
            notes: vec![note("n1", "a", "1", "t"), note("n2", "b", "2", "t")],
            preferences: None,
        };
        let mut b = a.clone();
        b.folders.reverse();
        b.notes.reverse();
        b.version = 9;
        assert_eq!(snapshot_fingerprint(&a), snapshot_fingerprint(&b));
    }

    #[test]
    fn fingerprint_survives_export_after_apply_round_trip() {
        let vault = TempVault::new("fingerprint-roundtrip");
        // A cloud snapshot with folders, nested folders, notes, tags, attributes
        // and timestamps in the shapes the server produces.
        let cloud = VaultSnapshotDto {
            version: 5,
            folders: vec![
                VaultFolderSnapshot { uid: "f-default".into(), parent_uid: None, title: "默认".into(), sort: 0, created_at: "2026-01-01T00:00:00.000Z".into() },
                VaultFolderSnapshot { uid: "f-work".into(), parent_uid: Some("f-default".into()), title: "工作".into(), sort: 1, created_at: "2026-01-02T00:00:00.000Z".into() },
                VaultFolderSnapshot { uid: "f-sub".into(), parent_uid: Some("f-work".into()), title: "子目录".into(), sort: 0, created_at: "2026-01-02T00:00:00.000Z".into() },
            ],
            notes: vec![
                VaultNoteSnapshot {
                    uid: "n-welcome".into(), parent_uid: "f-default".into(), title: "欢迎使用 Z-Notes".into(),
                    note_type: "text".into(), icon: None, sort: 0,
                    created_at: "2026-01-01T00:00:00.000Z".into(), updated_at: "2026-01-03T00:00:00.000Z".into(),
                    markdown: "# 欢迎\n\n正文".into(), tags: vec!["标签A".into()],
                    attributes: BTreeMap::from([("来源".to_string(), "会议".to_string())]),
                },
                VaultNoteSnapshot {
                    uid: "n-deep".into(), parent_uid: "f-sub".into(), title: "深层笔记".into(),
                    note_type: "text".into(), icon: None, sort: 2,
                    created_at: "2026-01-02T00:00:00.000Z".into(), updated_at: "2026-01-04T00:00:00.000Z".into(),
                    markdown: "## 深层\n\n内容".into(), tags: vec!["工作/计划".into()],
                    attributes: BTreeMap::new(),
                },
            ],
            preferences: None,
        };
        let input_fp = snapshot_fingerprint(&normalize_snapshot(&cloud).0);
        apply_snapshot_core(&vault.db_text(), &cloud).expect("apply");
        let exported = {
            let conn = vault.conn();
            export_snapshot_core(&conn, 0).expect("export")
        };
        let exported_fp = snapshot_fingerprint(&exported);
        assert_eq!(
            exported_fp, input_fp,
            "export(apply(snapshot)) must fingerprint like the input snapshot (or the live worker loops)"
        );
        // A second apply/export cycle is a fixed point too.
        apply_snapshot_core(&vault.db_text(), &exported).expect("re-apply");
        let exported_again = {
            let conn = vault.conn();
            export_snapshot_core(&conn, 0).expect("re-export")
        };
        assert_eq!(snapshot_fingerprint(&exported_again), input_fp);
    }

    #[test]
    fn fingerprint_is_stable_when_body_has_inline_tags_and_tags_order_varies() {
        // Regression for the live loop: a note written by the browser/RPC has
        // `#tag` references in its body but an empty `tags` list, and another
        // note's snapshot tags arrive in arbitrary order. Applying and
        // re-exporting must still fingerprint like the input snapshot.
        let vault = TempVault::new("fingerprint-inline-tags");
        let cloud = VaultSnapshotDto {
            version: 5,
            folders: vec![VaultFolderSnapshot {
                uid: "f-default".into(), parent_uid: None, title: "默认".into(),
                sort: 0, created_at: "2026-01-01T00:00:00.000Z".into(),
            }],
            notes: vec![
                VaultNoteSnapshot {
                    uid: "n-browser".into(), parent_uid: "f-default".into(), title: "网页笔记".into(),
                    note_type: "text".into(), icon: None, sort: 0,
                    created_at: "2026-01-01T00:00:00.000Z".into(), updated_at: "2026-01-03T00:00:00.000Z".into(),
                    markdown: "正文里的 #行内标签 和 #a/b".into(), tags: vec![],
                    attributes: BTreeMap::new(),
                },
                VaultNoteSnapshot {
                    uid: "n-tagged".into(), parent_uid: "f-default".into(), title: "有标签".into(),
                    note_type: "text".into(), icon: None, sort: 1,
                    created_at: "2026-01-01T00:00:00.000Z".into(), updated_at: "2026-01-04T00:00:00.000Z".into(),
                    markdown: "普通正文".into(), tags: vec!["B".into(), "A".into(), "工作/计划".into()],
                    attributes: BTreeMap::new(),
                },
            ],
            preferences: None,
        };
        let input_fp = snapshot_fingerprint(&normalize_snapshot(&cloud).0);
        apply_snapshot_core(&vault.db_text(), &cloud).expect("apply");
        let exported = {
            let conn = vault.conn();
            export_snapshot_core(&conn, 0).expect("export")
        };
        let browser = exported.notes.iter().find(|n| n.uid == "n-browser").expect("browser note");
        assert!(browser.tags.is_empty(), "no invented tags from inline #tags: {:?}", browser.tags);
        assert_eq!(snapshot_fingerprint(&exported), input_fp);
        // The fingerprint also ignores tag ordering alone.
        let mut reordered = exported.clone();
        if let Some(note) = reordered.notes.iter_mut().find(|n| n.uid == "n-tagged") {
            note.tags.reverse();
        }
        assert_eq!(snapshot_fingerprint(&reordered), input_fp);
    }

    /* ------------------------------------------------------------------ */
    /* Narrowed merge (keep server / keep client)                          */
    /* ------------------------------------------------------------------ */

    fn snapshot_with_keep_fixture() -> (VaultSnapshotDto, VaultSnapshotDto, VaultSnapshotDto) {
        // local: f-default + client-folder(cn) + n-client; cloud: f-default +
        // cloud-folder(B) + n-cloud; merged keeps both exclusive sides.
        let folder = |uid: &str, parent: Option<&str>, title: &str, sort: i64| VaultFolderSnapshot {
            uid: uid.into(), parent_uid: parent.map(str::to_string), title: title.into(), sort, created_at: "t".into(),
        };
        let note = |uid: &str, parent: &str, title: &str, updated: &str| VaultNoteSnapshot {
            uid: uid.into(), parent_uid: parent.into(), title: title.into(), note_type: "text".into(), icon: None,
            sort: 0, created_at: "t".into(), updated_at: updated.into(), markdown: title.into(),
            tags: vec![], attributes: BTreeMap::new(),
        };
        let local = VaultSnapshotDto {
            version: 0,
            folders: vec![folder("f-default", None, "默认", 0), folder("f-client", Some("f-default"), "客户端文件夹", 1)],
            notes: vec![note("n-client", "f-client", "客户端独有", "2026-01-02T00:00:00.000Z"), note("n-both", "f-default", "两边有", "2026-01-03T00:00:00.000Z")],
            preferences: None,
        };
        let cloud = VaultSnapshotDto {
            version: 10,
            folders: vec![folder("f-default", None, "默认", 0), folder("f-cloud-b", None, "仅云端文件夹B", 1)],
            notes: vec![note("n-cloud-b", "f-cloud-b", "仅云端笔记B", "2026-01-04T00:00:00.000Z"), note("n-both", "f-default", "两边有", "2026-01-03T00:00:00.000Z")],
            preferences: None,
        };
        let merged = VaultSnapshotDto {
            version: 0,
            folders: vec![
                folder("f-default", None, "默认", 0),
                folder("f-client", Some("f-default"), "客户端文件夹", 1),
                folder("f-cloud-b", None, "仅云端文件夹B", 1),
            ],
            notes: vec![
                note("n-client", "f-client", "客户端独有", "2026-01-02T00:00:00.000Z"),
                note("n-cloud-b", "f-cloud-b", "仅云端笔记B", "2026-01-04T00:00:00.000Z"),
                note("n-both", "f-default", "两边有", "2026-01-03T00:00:00.000Z"),
            ],
            preferences: None,
        };
        (local, cloud, merged)
    }

    #[test]
    fn filter_merge_keep_strategy_drops_only_the_other_sides_exclusive_items() {
        let (local, cloud, merged) = snapshot_with_keep_fixture();
        let changes = compute_merge_changes(&local, &cloud, &merged);

        // all: nothing removed.
        let all = filter_merge_keep(&merged, &changes, MergeKeepStrategy::All);
        assert_eq!(all.folders.len(), 3);
        assert_eq!(all.notes.len(), 3);

        // keep server: client-only note and its client-only folder (plus its
        // descendants) are removed; server-only stays.
        let server = filter_merge_keep(&merged, &changes, MergeKeepStrategy::Server);
        assert_eq!(server.folders.iter().map(|f| f.uid.as_str()).collect::<Vec<_>>(), vec!["f-default", "f-cloud-b"]);
        assert_eq!(server.notes.iter().map(|n| n.uid.as_str()).collect::<Vec<_>>(), vec!["n-cloud-b", "n-both"]);

        // keep client: server-only folder + note removed; client-only stays.
        let client = filter_merge_keep(&merged, &changes, MergeKeepStrategy::Client);
        assert_eq!(client.folders.iter().map(|f| f.uid.as_str()).collect::<Vec<_>>(), vec!["f-default", "f-client"]);
        assert_eq!(client.notes.iter().map(|n| n.uid.as_str()).collect::<Vec<_>>(), vec!["n-client", "n-both"]);
    }

    #[test]
    fn filter_merge_keep_removes_descendants_of_a_dropped_folder() {
        let folder = |uid: &str, parent: Option<&str>| VaultFolderSnapshot {
            uid: uid.into(), parent_uid: parent.map(str::to_string), title: uid.into(), sort: 0, created_at: "t".into(),
        };
        let note = |uid: &str, parent: &str| VaultNoteSnapshot {
            uid: uid.into(), parent_uid: parent.into(), title: uid.into(), note_type: "text".into(), icon: None,
            sort: 0, created_at: "t".into(), updated_at: "t".into(), markdown: String::new(),
            tags: vec![], attributes: BTreeMap::new(),
        };
        let merged = VaultSnapshotDto {
            version: 0,
            folders: vec![
                folder("f-root", None),
                folder("f-a", Some("f-root")),
                folder("f-a-child", Some("f-a")),
                folder("f-keep", Some("f-root")),
            ],
            notes: vec![note("n-a", "f-a"), note("n-a-child", "f-a-child"), note("n-keep", "f-keep")],
            preferences: None,
        };
        // Only the top folder is reported as local-only; its nested folder and
        // both nested notes disappear with it.
        let changes = vec![VaultSyncChangeDto {
            kind: "local-only".into(), item_kind: "folder".into(), uid: "f-a".into(),
            title: "f-a".into(), source: "local".into(), updated_at: None,
        }];
        let server = filter_merge_keep(&merged, &changes, MergeKeepStrategy::Server);
        assert_eq!(server.folders.iter().map(|f| f.uid.as_str()).collect::<Vec<_>>(), vec!["f-root", "f-keep"]);
        assert_eq!(server.notes.iter().map(|n| n.uid.as_str()).collect::<Vec<_>>(), vec!["n-keep"]);
    }

    #[test]
    fn merge_keep_strategy_parses_wire_spellings() {
        assert_eq!(MergeKeepStrategy::parse("all").unwrap(), MergeKeepStrategy::All);
        assert_eq!(MergeKeepStrategy::parse("").unwrap(), MergeKeepStrategy::All);
        assert_eq!(MergeKeepStrategy::parse("server").unwrap(), MergeKeepStrategy::Server);
        assert_eq!(MergeKeepStrategy::parse("client").unwrap(), MergeKeepStrategy::Client);
        assert_eq!(MergeKeepStrategy::parse("CLIENT").unwrap(), MergeKeepStrategy::Client);
        assert_eq!(MergeKeepStrategy::parse("local").unwrap(), MergeKeepStrategy::Client);
        assert!(MergeKeepStrategy::parse("nope").is_err());
    }

    #[test]
    fn run_merge_keep_puts_the_narrowed_snapshot_and_applies_it_locally() {
        // Stub: GET snapshot (cloud), POST merge preview (full merge), PUT.
        let (_, cloud, merged) = snapshot_with_keep_fixture();
        let cloud_json = serde_json::to_value(&cloud).unwrap();
        let merge_json = serde_json::json!({
            "version": 0,
            "folders": merged.folders,
            "notes": merged.notes,
            "counts": { "folders": merged.folders.len(), "notes": merged.notes.len() },
        });
        let put_reply = serde_json::json!({ "version": 13, "counts": { "folders": 2, "notes": 2 } });
        let (port, handle) = spawn_stub(vec![(200, cloud_json), (200, merge_json), (200, put_reply)]);
        let endpoint = stub_endpoint(port);
        let vault = TempVault::new("merge-keep");
        // Put the client-side data in the local vault first (its snapshot is
        // what the merge request is built from).
        let (local, _, _) = snapshot_with_keep_fixture();
        apply_snapshot_core(&vault.db_text(), &local).expect("seed local");

        let (report, before, after, version) = run_merge_keep(
            &endpoint,
            "za1.test",
            &vault.db_text(),
            MergeKeepStrategy::Client,
        )
        .expect("merge keep client");
        assert_eq!(version, 13, "PUT's returned version is recorded");
        assert_eq!(report.counts, VaultCountsDto { folders: 2, notes: 2 });
        assert_eq!(before.notes.len(), 2);
        // Local now holds the narrowed merge: server-only folder/note dropped.
        assert_eq!(after.notes.iter().map(|n| n.uid.as_str()).collect::<Vec<_>>(), vec!["n-client", "n-both"]);
        assert_eq!(after.folders.iter().map(|f| f.uid.as_str()).collect::<Vec<_>>(), vec!["f-default", "f-client"]);
        let conn = vault.conn();
        let entries = znotes_core::tree::list_tree(&conn).expect("tree");
        assert!(entries.iter().any(|e| e.node.uid == "n-client"));
        assert!(!entries.iter().any(|e| e.node.uid == "n-cloud-b"));
        assert!(!entries.iter().any(|e| e.node.uid == "f-cloud-b"));
        drop(conn);

        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 3);
        assert!(seen[0].starts_with("GET /api/vault/snapshot HTTP/1.1"));
        assert!(seen[1].starts_with("POST /api/vault/merge HTTP/1.1"));
        assert!(seen[1].contains("\"preview\":true"));
        assert!(seen[2].starts_with("PUT /api/vault/snapshot HTTP/1.1"));
        // The PUT body is the narrowed snapshot (no server-only items).
        assert!(!seen[2].contains("n-cloud-b"), "narrowed snapshot must not carry server-only notes");
        assert!(!seen[2].contains("f-cloud-b"));
        assert!(seen[2].contains("n-client"));
        assert!(seen[2].contains("n-both"));
    }

    /* ---------------------------------------------------------------------- */
    /* Realtime note-text: merge, local cache write and protocol helpers       */
    /* ---------------------------------------------------------------------- */

    const T_LOCAL_NEW: &str = "2026-01-02T00:00:02.000Z";
    const T_REMOTE_OLD: &str = "2026-01-02T00:00:01.000Z";
    const T_LOCAL_OLD: &str = "2026-01-02T00:00:01.000Z";
    const T_REMOTE_NEW: &str = "2026-01-02T00:00:02.000Z";

    #[test]
    fn merge_keeps_local_when_only_local_changed() {
        let base = "line1\nline2\nline3";
        assert_eq!(
            merge_note_text(Some(base), "line1\nline2 local\nline3", base, T_LOCAL_OLD, T_REMOTE_NEW),
            "line1\nline2 local\nline3",
        );
        assert_eq!(
            merge_note_text(Some(base), "local only", base, T_LOCAL_OLD, T_REMOTE_NEW),
            "local only",
        );
    }

    #[test]
    fn merge_keeps_remote_when_only_remote_changed() {
        let base = "line1\nline2\nline3";
        assert_eq!(
            merge_note_text(Some(base), base, "line1\nline2 remote\nline3", T_LOCAL_NEW, T_REMOTE_OLD),
            "line1\nline2 remote\nline3",
        );
    }

    #[test]
    fn merge_combines_non_overlapping_edits_from_both_sides() {
        let base = "a\nb\nc\nd\ne";
        let local = "A\nb\nc\nd\ne"; // edited line 0
        let remote = "a\nb\nc\nd\nE"; // edited line 4
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_OLD, T_REMOTE_NEW),
            "A\nb\nc\nd\nE",
        );
        // And the reverse timestamp order gives the same combined result.
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_NEW, T_REMOTE_OLD),
            "A\nb\nc\nd\nE",
        );
    }

    #[test]
    fn merge_overlapping_conflict_takes_newer_local_side() {
        let base = "header\nmiddle\nfooter";
        let local = "header\nlocal wins\nfooter";
        let remote = "header\nremote loses\nfooter";
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_NEW, T_REMOTE_OLD),
            "header\nlocal wins\nfooter",
        );
    }

    #[test]
    fn merge_overlapping_conflict_takes_newer_remote_side_and_ties_keep_remote() {
        let base = "header\nmiddle\nfooter";
        let local = "header\nlocal loses\nfooter";
        let remote = "header\nremote wins\nfooter";
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_OLD, T_REMOTE_NEW),
            "header\nremote wins\nfooter",
        );
        // Equal stamps: remote (server-authoritative) wins.
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_REMOTE_NEW, T_REMOTE_NEW),
            "header\nremote wins\nfooter",
        );
    }

    #[test]
    fn merge_without_base_takes_newer_updated_at_and_ties_remote() {
        assert_eq!(
            merge_note_text(None, "local body", "remote body", T_LOCAL_NEW, T_REMOTE_OLD),
            "local body",
        );
        assert_eq!(
            merge_note_text(None, "local body", "remote body", T_LOCAL_OLD, T_REMOTE_NEW),
            "remote body",
        );
        assert_eq!(
            merge_note_text(None, "local body", "remote body", T_LOCAL_NEW, T_LOCAL_NEW),
            "remote body",
        );
        // Identical bodies always return local.
        assert_eq!(
            merge_note_text(None, "same", "same", T_LOCAL_OLD, T_REMOTE_NEW),
            "same",
        );
    }

    #[test]
    fn merge_appends_different_lines_from_both_sides_at_the_end() {
        let base = "one\ntwo\n";
        let local = "one\ntwo\nlocal three\n";
        let remote = "one\ntwo\nremote three\n";
        // Two appends at the same spot are both insertions, not a conflict:
        // both survive (local first, then remote), matching the TS mirror.
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_NEW, T_REMOTE_OLD),
            "one\ntwo\nlocal three\nremote three\n",
        );
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_OLD, T_REMOTE_NEW),
            "one\ntwo\nlocal three\nremote three\n",
        );
        // Insertions at different base positions both survive too.
        let base = "one\ntwo\nthree\n";
        let local = "one\nlocal inserted\ntwo\nthree\n";
        let remote = "one\ntwo\nthree\nremote appended\n";
        assert_eq!(
            merge_note_text(Some(base), local, remote, T_LOCAL_OLD, T_REMOTE_OLD),
            "one\nlocal inserted\ntwo\nthree\nremote appended\n",
        );
    }

    #[test]
    fn merge_preserves_crlf_and_missing_final_newline() {
        let base = "a\r\nb\r\nc";
        let local = "A\r\nb\r\nc";
        let remote = "a\r\nb\r\nC";
        let merged = merge_note_text(Some(base), local, remote, T_LOCAL_NEW, T_REMOTE_OLD);
        assert_eq!(merged, "A\r\nb\r\nC");
        assert!(!merged.ends_with('\n'));
        assert_eq!(merged.matches("\r\n").count(), 2);
    }

    #[test]
    fn note_text_payload_omits_empty_base_and_keeps_values() {
        let with_base = note_text_payload("note-1", "body", Some("2026-01-01T00:00:00.000Z"), None);
        assert_eq!(with_base["type"], "note-text");
        assert_eq!(with_base["note_uid"], "note-1");
        assert_eq!(with_base["markdown"], "body");
        assert_eq!(with_base["base_updated_at"], "2026-01-01T00:00:00.000Z");
        assert!(with_base.get("patch").is_none());
        let without_base = note_text_payload("note-1", "body", None, None);
        assert!(without_base.get("base_updated_at").is_none());
        let empty_base = note_text_payload("note-1", "body", Some(""), None);
        assert!(empty_base.get("base_updated_at").is_none());
    }

    #[test]
    fn note_text_payload_sends_a_compact_patch_when_the_base_body_is_known() {
        let base = format!("第一段\n\n{}\n\n第三段", "正文内容".repeat(200));
        let next = base.replacen("正文内容", "新正文内容", 1);
        let payload = note_text_payload(
            "note-1",
            &next,
            Some("2026-01-02T00:00:00.000Z"),
            Some(&base),
        );
        assert_eq!(payload["type"], "note-text");
        assert_eq!(payload["note_uid"], "note-1");
        assert_eq!(payload["base_updated_at"], "2026-01-02T00:00:00.000Z");
        // Only the splice travels; the whole note body is not in the frame.
        assert!(payload.get("markdown").is_none(), "patch frame carries no markdown");
        let patch: TextPatch = serde_json::from_value(payload["patch"].clone()).unwrap();
        assert_eq!(apply_text_patch(&base, &patch).as_deref(), Some(next.as_str()));
        let serialized = serde_json::to_string(&payload).unwrap();
        assert!(serialized.len() < next.len(), "patch frame is smaller than the body");

        // Identical text: no splice exists, so the full-body fallback is used.
        let same = note_text_payload("note-1", &base, Some("stamp"), Some(&base));
        assert_eq!(same["markdown"], base.as_str());
        assert!(same.get("patch").is_none());
    }

    #[test]
    fn apply_note_text_local_writes_body_updated_at_and_keeps_title_and_id() {
        let vault = TempVault::new("note-text-local");
        let db = vault.db_text();
        let conn = vault.conn();
        let folder = znotes_core::default_folder::find_default_folder(&conn)
            .expect("default lookup")
            .expect("default folder");
        let created = znotes_core::note::create_note(&conn, Some(folder.id), "原标题", Some("旧正文"))
            .expect("create note");
        let note_id = created.node.id;
        let note_uid = created.node.uid.clone();
        drop(conn);

        let written = apply_note_text_local(&db, &note_uid, "服务器写入的新正文\n\n第二段", "2026-03-04T05:06:07.000Z")
            .expect("apply local")
            .expect("note exists");
        assert_eq!(written.note_id, note_id);
        assert!(!written.fingerprint.is_empty());

        let conn = vault.conn();
        let note = znotes_core::note::get_note(&conn, note_id).expect("get note");
        assert_eq!(note.node.title, "原标题");
        assert_eq!(note.node.id, note_id);
        assert_eq!(note.node.updated_at, "2026-03-04T05:06:07.000Z");
        assert_eq!(note.blocks.len(), 1);
        assert_eq!(note.blocks[0].content, "服务器写入的新正文\n\n第二段");
        let tree = znotes_core::tree::list_tree(&conn).expect("tree");
        assert_eq!(tree.iter().filter(|entry| entry.node.uid == note_uid).count(), 1);
        let reexport = export_snapshot_core(&conn, 0).expect("export");
        let exported = reexport.notes.iter().find(|n| n.uid == note_uid).expect("note exported");
        assert_eq!(exported.markdown, "服务器写入的新正文\n\n第二段");
        assert_eq!(exported.updated_at, "2026-03-04T05:06:07.000Z");
        assert_eq!(exported.title, "原标题");
        assert_eq!(snapshot_fingerprint(&reexport), written.fingerprint);
        drop(conn);

        // Unknown uid: nothing is written and no error is raised.
        assert!(apply_note_text_local(&db, "missing-uid", "x", "2026-03-04T05:06:07.000Z")
            .expect("missing ok")
            .is_none());
        assert_eq!(local_note_markdown(&db, &note_uid).as_deref(), Some("服务器写入的新正文\n\n第二段"));
        assert_eq!(local_note_updated_at(&db, &note_uid).as_deref(), Some("2026-03-04T05:06:07.000Z"));
        assert_eq!(local_note_markdown(&db, "missing-uid"), None);
    }

    #[test]
    fn patched_snapshot_fingerprint_matches_post_write_export() {
        let vault = TempVault::new("note-text-patched-fp");
        let db = vault.db_text();
        let conn = vault.conn();
        let folder = znotes_core::default_folder::find_default_folder(&conn)
            .expect("default lookup")
            .expect("default folder");
        let created = znotes_core::note::create_note(&conn, Some(folder.id), "原标题", Some("旧正文"))
            .expect("create note");
        let note_uid = created.node.uid.clone();
        let before = export_snapshot_core(&conn, 0).expect("export before");
        drop(conn);
        let new_markdown = "新正文\n\n第二段";
        let new_stamp = "2026-03-04T05:06:07.000Z";

        // Skipping the fingerprint export leaves it empty.
        let written = apply_note_text_local_with(&db, &note_uid, new_markdown, new_stamp, false)
            .expect("apply local")
            .expect("note exists");
        assert!(written.fingerprint.is_empty());

        // Patching the pre-write snapshot with the new body/stamp matches a
        // real post-write export byte for byte (what the live loop relies on
        // to avoid a second full-vault export per remote keystroke).
        let mut patched = before.clone();
        let note = patched
            .notes
            .iter_mut()
            .find(|note| note.uid == note_uid)
            .expect("note in snapshot");
        note.markdown = new_markdown.to_string();
        note.updated_at = new_stamp.to_string();
        let after = export_snapshot_core(&vault.conn(), 0).expect("export after");
        assert_ne!(snapshot_fingerprint(&before), snapshot_fingerprint(&after));
        assert_eq!(snapshot_fingerprint(&patched), snapshot_fingerprint(&after));

        // The default entry point still computes the fingerprint.
        let written_full = apply_note_text_local(&db, &note_uid, "另一版", new_stamp)
            .expect("apply local")
            .expect("note exists");
        assert_eq!(
            written_full.fingerprint,
            snapshot_fingerprint(&export_snapshot_core(&vault.conn(), 0).expect("export final")),
        );
    }

    #[test]
    fn content_fingerprint_ignores_note_updated_at_but_full_fingerprint_does_not() {
        let vault = TempVault::new("content-fp");
        let conn = vault.conn();
        let snapshot = export_snapshot_core(&conn, 0).expect("export");
        let mut restamped = snapshot.clone();
        for note in &mut restamped.notes {
            note.updated_at = "2099-01-01T00:00:00.000Z".to_string();
        }
        assert_ne!(snapshot_fingerprint(&snapshot), snapshot_fingerprint(&restamped));
        assert_eq!(
            snapshot_content_fingerprint(&snapshot),
            snapshot_content_fingerprint(&restamped),
        );
        // A real body change still moves the content fingerprint.
        let mut edited = restamped.clone();
        edited.notes[0].markdown.push_str("编辑");
        assert_ne!(
            snapshot_content_fingerprint(&snapshot),
            snapshot_content_fingerprint(&edited),
        );
    }

    #[test]
    fn attachments_wanted_flag_requires_a_worker_and_is_taken_by_the_loop() {
        let mut runtime = VaultLiveRuntime::default();
        mark_attachments_wanted(&mut runtime);
        assert!(!runtime.attachments_wanted);
        runtime.worker = Some(LiveWorker {
            stop: Arc::new(AtomicBool::new(false)),
            done: Arc::new(AtomicBool::new(false)),
        });
        mark_attachments_wanted(&mut runtime);
        assert!(runtime.attachments_wanted);
        // The live loop consumes the flag once per upload pass.
        runtime.attachments_wanted = false;
        assert!(!runtime.attachments_wanted);
    }

    #[test]
    fn queue_note_edit_keeps_latest_and_ignores_without_worker() {
        let mut runtime = VaultLiveRuntime::default();
        // No worker: nothing is queued.
        queue_note_edit(&mut runtime, "note-a", "body 1");
        assert!(runtime.pending_note.is_none());
        // A worker slot without a live connection (offline/error) does not queue.
        runtime.worker = Some(LiveWorker {
            stop: Arc::new(AtomicBool::new(false)),
            done: Arc::new(AtomicBool::new(false)),
        });
        runtime.phase = "offline".to_string();
        runtime.connected = false;
        queue_note_edit(&mut runtime, "note-a", "body 1");
        assert!(runtime.pending_note.is_none());
        runtime.phase = "connected".to_string();
        runtime.connected = true;
        queue_note_edit(&mut runtime, "note-a", "body 1");
        queue_note_edit(&mut runtime, "note-a", "body 2");
        assert_eq!(runtime.pending_note, Some(("note-a".to_string(), "body 2".to_string())));
        queue_note_edit(&mut runtime, "note-b", "other");
        assert_eq!(runtime.pending_note, Some(("note-b".to_string(), "other".to_string())));
    }

    #[test]
    fn queue_note_edit_wakes_the_live_poll_immediately() {
        // The worker blocks in `ws_poll_text` waiting for socket frames up to
        // `LIVE_POLL_IDLE_MS`; queueing an edit from the UI thread must wake it
        // right away so the frame leaves without waiting for that timeout.
        let mut runtime = VaultLiveRuntime::default();
        runtime.worker = Some(LiveWorker {
            stop: Arc::new(AtomicBool::new(false)),
            done: Arc::new(AtomicBool::new(false)),
        });
        runtime.connected = true;
        runtime.phase = "connected".to_string();
        let waiter = std::thread::spawn(|| {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build()
                .expect("runtime");
            rt.block_on(async {
                tokio::time::timeout(Duration::from_secs(2), live_wake().notified()).await
            })
            .is_ok()
        });
        // Give the waiter a moment to park on `notified()` before waking it.
        std::thread::sleep(Duration::from_millis(20));
        let started = Instant::now();
        queue_note_edit(&mut runtime, "note-wake", "body");
        assert!(waiter.join().expect("waiter thread"));
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(
            runtime.pending_note,
            Some(("note-wake".to_string(), "body".to_string())),
        );
        // An offline worker neither queues nor wakes.
        let mut offline = VaultLiveRuntime::default();
        offline.worker = Some(LiveWorker {
            stop: Arc::new(AtomicBool::new(false)),
            done: Arc::new(AtomicBool::new(false)),
        });
        queue_note_edit(&mut offline, "note-wake", "body");
        assert!(offline.pending_note.is_none());
    }

    #[test]
    fn vault_changed_payload_carries_optional_note_text_fields() {
        let payload = VaultChangedPayload {
            reason: "note-text".to_string(),
            note_uids: vec!["n-1".to_string()],
            changed_note_ids: vec![7],
            removed_uids: Vec::new(),
            version: 3,
            markdown: Some("新的正文".to_string()),
            updated_at: Some("2026-03-04T05:06:07.000Z".to_string()),
        };
        let value = serde_json::to_value(&payload).expect("serialize");
        assert_eq!(value["markdown"], "新的正文");
        assert_eq!(value["updated_at"], "2026-03-04T05:06:07.000Z");

        // Legacy payloads without the fields still deserialize (defaults None)
        // and do not serialize empty optional keys.
        let legacy: VaultChangedPayload = serde_json::from_value(serde_json::json!({
            "reason": "remote",
            "note_uids": ["n-1"],
            "changed_note_ids": [7],
            "removed_uids": [],
            "version": 4,
        }))
        .expect("legacy payload");
        assert_eq!(legacy.markdown, None);
        assert_eq!(legacy.updated_at, None);
        let encoded = serde_json::to_value(&legacy).expect("serialize legacy");
        assert!(encoded.get("markdown").is_none());
        assert!(encoded.get("updated_at").is_none());
    }

    #[test]
    fn resend_after_merge_folds_newer_pending_keystrokes_and_never_drops_them() {
        // No pending queued: the merged body becomes the pending edit.
        {
            let mut rt = lock_live();
            rt.pending_note = None;
        }
        queue_note_resend_after_merge("note-resend", "base", Some("base\nmerged"), T_LOCAL_OLD, T_REMOTE_NEW);
        assert_eq!(
            pending_note_for("note-resend"),
            Some("base\nmerged".to_string()),
        );
        // A newer local edit typed while merging is folded on top of the merge
        // and wins on overlapping lines even when the remote stamp is newer.
        {
            let mut rt = lock_live();
            rt.pending_note = Some(("note-resend".to_string(), "base\nmerged\ntyped".to_string()));
        }
        queue_note_resend_after_merge(
            "note-resend",
            "base\nmerged",
            Some("base\nmerged"),
            T_LOCAL_OLD,
            T_REMOTE_NEW,
        );
        assert_eq!(
            pending_note_for("note-resend"),
            Some("base\nmerged\ntyped".to_string()),
        );
        // merged == remote: no resend, the pending edit clears.
        {
            let mut rt = lock_live();
            rt.pending_note = Some(("note-resend".to_string(), "base".to_string()));
        }
        queue_note_resend_after_merge("note-resend", "base", None, T_LOCAL_OLD, T_REMOTE_NEW);
        assert_eq!(pending_note_for("note-resend"), None);
    }

    #[test]
    fn advance_live_record_version_only_moves_version_for_initialized_identity() {
        let vault = TempVault::new("advance-version");
        let db = vault.db_text();
        let identity = VaultSyncRecord::identity_key("ws://127.0.0.1:8787", "user-1");
        // Not initialized: untouched.
        advance_live_record_version(&db, &identity, 12);
        assert_eq!(read_record(&db).last_version, None);
        save_record_after_sync(&db, &identity, Some("a@b.c".into()), "user-1", 5, "fp-1", "upload");
        advance_live_record_version(&db, &identity, 12);
        let record = read_record(&db);
        assert_eq!(record.last_version, Some(12));
        assert_eq!(record.fingerprint.as_deref(), Some("fp-1"));
        // Never moves backwards.
        advance_live_record_version(&db, &identity, 9);
        assert_eq!(read_record(&db).last_version, Some(12));
    }

    fn vault_paths_for(vault: &TempVault) -> VaultPaths {
        VaultPaths {
            vault_path: vault.root.clone(),
            db_path: vault.db_path.clone(),
            notes_dir: "notes".to_string(),
            capture_dir: "inbox".to_string(),
        }
    }

    fn session(
        access: &str,
        refresh: &str,
        access_expires: i64,
        refresh_expires: i64,
    ) -> znotes_core::auth::SessionTokens {
        znotes_core::auth::SessionTokens {
            user_id: "user-1".to_string(),
            device_id: "device-a".to_string(),
            access_token: access.to_string(),
            refresh_token: refresh.to_string(),
            access_expires_at: access_expires,
            refresh_expires_at: refresh_expires,
        }
    }

    fn store_session(vault: &TempVault, tokens: &znotes_core::auth::SessionTokens) {
        let store = znotes_core::auth::AuthStore::at_path(
            vault.root.join(".znotes").join(znotes_core::auth::AUTH_FILE),
        );
        store.save(tokens).expect("save session");
    }

    fn write_account_profile(vault: &TempVault, server_url: &str) {
        let profile = devices::ProfileFile {
            version: 1,
            device_id: "device-a".to_string(),
            server_url: Some(server_url.to_string()),
            email: Some("alice@example.com".to_string()),
        };
        std::fs::write(
            vault.root.join(".znotes").join("account.json"),
            serde_json::to_vec(&profile).expect("profile json"),
        )
        .expect("write profile");
    }

    #[test]
    fn live_auth_failure_is_fatal_only_when_the_local_session_is_gone() {
        let vault = TempVault::new("live-auth-fatal");
        let paths = vault_paths_for(&vault);
        // No cached session at all: signed out → fatal (stop the worker).
        assert!(!live_account_signed_in(&paths));
        // A cached session with a live refresh token is transient (retry).
        let now = now_unix();
        store_session(&vault, &session("za1.access", "zr1.refresh", now + 600, now + 86_400));
        assert!(live_account_signed_in(&paths));
        // An expired refresh token is not a usable session: fatal.
        store_session(&vault, &session("za1.access", "zr1.refresh", now - 10, now - 1));
        assert!(!live_account_signed_in(&paths));
    }

    #[test]
    fn forced_refresh_rotates_tokens_even_when_the_access_token_looks_valid() {
        let vault = TempVault::new("forced-refresh");
        let now = now_unix();
        // Locally the access token still has 10 minutes left (clock skew vs a
        // server that just answered `session_revoked`).
        store_session(&vault, &session("za1.old-access", "zr1.old-refresh", now + 600, now + 86_400));
        let paths = vault_paths_for(&vault);
        let (port, handle) = spawn_stub(vec![(
            200,
            serde_json::json!({
                "access_token": "za1.new-access",
                "refresh_token": "zr1.new-refresh",
                "expires_in": 900,
                "user_id": "user-1",
                "device_id": "device-a",
            }),
        )]);
        let server = format!("ws://127.0.0.1:{port}");
        write_account_profile(&vault, &server);

        // The normal path trusts the cached token and makes no HTTP request.
        let (_, _, cached) = ready_account_for(&paths, Some(&server), "同步笔记").expect("cached bearer");
        assert_eq!(cached, "za1.old-access");

        // The forced path (used after the server rejected the token) rotates
        // the refresh token and returns the fresh access token.
        let (_, _, fresh) = ready_account_for_refreshed(&paths, Some(&server), "同步笔记")
            .expect("refreshed bearer");
        assert_eq!(fresh, "za1.new-access");
        assert!(live_account_signed_in(&paths));
        let saved = znotes_core::auth::AuthStore::at_path(
            vault.root.join(".znotes").join(znotes_core::auth::AUTH_FILE),
        )
        .load()
        .expect("load auth")
        .expect("session saved");
        assert_eq!(saved.refresh_token, "zr1.new-refresh");
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 1);
        assert!(seen[0].starts_with("POST /api/auth/refresh HTTP/1.1"));
    }

    #[test]
    fn forced_refresh_rejection_clears_the_session_and_marks_auth_fatal() {
        let vault = TempVault::new("forced-refresh-rejected");
        let now = now_unix();
        store_session(&vault, &session("za1.old-access", "zr1.old-refresh", now + 600, now + 86_400));
        let paths = vault_paths_for(&vault);
        let (port, handle) =
            spawn_stub(vec![(401, serde_json::json!({ "error": "invalid_credentials" }))]);
        let server = format!("ws://127.0.0.1:{port}");
        write_account_profile(&vault, &server);
        let error = match ready_account_for_refreshed(&paths, Some(&server), "同步笔记") {
            Ok(_) => panic!("a 401 refresh must fail"),
            Err(error) => error,
        };
        assert!(devices::auth_rejected(&error));
        // The definitively rejected refresh clears the cached session, so the
        // live worker treats the failure as fatal instead of retrying forever.
        assert!(!live_account_signed_in(&paths));
        let seen = handle.join().expect("stub join");
        assert_eq!(seen.len(), 1);
    }
    #[test]
    fn preferences_sync_with_the_snapshot_and_never_enter_note_markdown() {
        let vault = TempVault::new("prefs-sync");
        let prefs = znotes_core::ai::Preferences {
            theme: Some("dark".into()),
            editor: znotes_core::ai::EditorPreferences {
                autosave_delay_ms: 700,
                snapshot_interval_ms: 8000,
                first_line_indent: true,
            },
            ai: znotes_core::ai::AiConfig {
                provider: "deepseek".into(),
                base_url: "https://api.deepseek.com".into(),
                api_key: "sk-secret-key-9999".into(),
                model: "deepseek-reasoner".into(),
                context_length: Some(65_536),
                supports_images: false,
                temperature: Some(0.4),
                updated_at: "2026-12-20T01:00:00.000Z".into(),
            },
            updated_at: "2026-12-20T01:00:00.000Z".into(),
        };
        znotes_core::ai::save_preferences(&vault.root, &prefs).expect("save prefs");

        // Export carries preferences (including the shared key) but no note
        // body or exportable field contains the key.
        let conn = vault.conn();
        let snapshot = export_snapshot_core(&conn, 0).expect("export");
        let exported = snapshot.preferences.as_ref().expect("preferences exported");
        assert_eq!(exported.theme.as_deref(), Some("dark"));
        assert_eq!(exported.editor.autosave_delay_ms, 700);
        assert_eq!(exported.ai.model, "deepseek-reasoner");
        assert_eq!(exported.ai.api_key, "sk-secret-key-9999");
        for note in &snapshot.notes {
            assert!(!note.markdown.contains("sk-secret-key-9999"));
            assert!(!note.title.contains("sk-secret-key-9999"));
            assert!(note.attributes.values().all(|v| !v.contains("sk-secret-key-9999")));
        }
        // JSON round trip (the server wire shape) keeps preferences optional.
        let json = serde_json::to_value(&snapshot).expect("json");
        assert_eq!(json["preferences"]["ai"]["api_key"], "sk-secret-key-9999");
        let parsed: VaultSnapshotDto = serde_json::from_value(json).expect("parse");
        assert_eq!(parsed.preferences, snapshot.preferences);
        // Legacy snapshots without preferences still parse.
        let legacy: VaultSnapshotDto =
            serde_json::from_value(serde_json::json!({"version": 1, "folders": [], "notes": []}))
                .expect("legacy parse");
        assert!(legacy.preferences.is_none());

        // Changing preferences changes the snapshot fingerprint (so the live
        // worker pushes them), while an identical export is stable.
        assert_eq!(snapshot_fingerprint(&snapshot), snapshot_fingerprint(&export_snapshot_core(&conn, 0).expect("re-export")));
        let mut changed = prefs.clone();
        changed.theme = Some("light".into());
        changed.updated_at = "2026-12-20T02:00:00.000Z".into();
        znotes_core::ai::save_preferences(&vault.root, &changed).expect("save changed");
        let snapshot_changed = export_snapshot_core(&conn, 0).expect("export changed");
        assert_ne!(snapshot_fingerprint(&snapshot), snapshot_fingerprint(&snapshot_changed));

        // Applying a snapshot on another vault writes its preferences, and an
        // older incoming document never overwrites a newer local one while a
        // newer one without a key keeps the existing key.
        let other = TempVault::new("prefs-apply");
        let incoming = snapshot.clone();
        apply_snapshot_core(&other.db_text(), &incoming).expect("apply");
        let applied = znotes_core::ai::load_preferences(&other.root);
        assert_eq!(applied.theme.as_deref(), Some("dark"));
        assert!(applied.editor.first_line_indent);
        assert_eq!(applied.ai.api_key, "sk-secret-key-9999");

        let mut older = prefs.clone();
        older.theme = Some("light".into());
        older.updated_at = "2026-12-19T00:00:00.000Z".into();
        let mut stale = snapshot.clone();
        stale.preferences = Some(VaultPreferencesSnapshot::from(&older));
        apply_snapshot_core(&other.db_text(), &stale).expect("apply stale");
        let still_newer = znotes_core::ai::load_preferences(&other.root);
        assert_eq!(still_newer.theme.as_deref(), Some("dark"));

        let mut newer_without_key = changed.clone();
        newer_without_key.ai.api_key = String::new();
        newer_without_key.updated_at = "2026-12-21T00:00:00.000Z".into();
        newer_without_key.ai.updated_at = "2026-12-21T00:00:00.000Z".into();
        let mut newer_snapshot = snapshot.clone();
        newer_snapshot.preferences = Some(VaultPreferencesSnapshot::from(&newer_without_key));
        apply_snapshot_core(&other.db_text(), &newer_snapshot).expect("apply newer");
        let merged = znotes_core::ai::load_preferences(&other.root);
        assert_eq!(merged.theme.as_deref(), Some("light"));
        assert_eq!(merged.ai.api_key, "sk-secret-key-9999", "an empty newer key must not erase the shared key");
    }

    #[test]
    fn parse_server_note_doc_id_reads_flat_and_nested_trees() {
        let uid = "ecf0ac88598330356a9fd646af88c656";
        // RPC envelope with the server's flat depth-first array.
        let flat = serde_json::json!({
            "status": "ok",
            "data": [
                { "depth": 0, "node": { "id": 0, "uid": "web-root", "node_type": "folder", "title": "全部笔记" } },
                { "depth": 1, "node": { "id": 100, "uid": "folder-a", "node_type": "folder", "title": "默认" } },
                { "depth": 2, "node": { "id": 122, "uid": uid, "node_type": "note", "title": "三维建模实训周课程报告" } }
            ]
        });
        assert_eq!(
            parse_server_note_doc_id(flat.to_string().as_bytes(), uid),
            Some(122)
        );
        // Bare array without the envelope.
        assert_eq!(
            parse_server_note_doc_id(
                serde_json::json!([{ "node": { "id": 7, "uid": uid, "node_type": "note" } }])
                    .to_string()
                    .as_bytes(),
                uid
            ),
            Some(7)
        );
        // Nested children/items trees.
        let nested = serde_json::json!({
            "data": [{
                "node": {
                    "id": 100, "uid": "folder-a", "node_type": "folder",
                    "children": [
                        { "node": { "id": 55, "uid": uid, "node_type": "note" } }
                    ]
                }
            }]
        });
        assert_eq!(
            parse_server_note_doc_id(nested.to_string().as_bytes(), uid),
            Some(55)
        );
        let items = serde_json::json!({
            "items": [{ "node": { "id": 9, "uid": uid, "node_type": "note" } }]
        });
        assert_eq!(
            parse_server_note_doc_id(items.to_string().as_bytes(), uid),
            Some(9)
        );
    }

    #[test]
    fn parse_server_note_doc_id_returns_none_for_misses_and_bad_input() {
        let uid = "ecf0ac88598330356a9fd646af88c656";
        let other = serde_json::json!({
            "status": "ok",
            "data": [{ "depth": 1, "node": { "id": 122, "uid": "another-uid", "node_type": "note" } }]
        });
        assert_eq!(
            parse_server_note_doc_id(other.to_string().as_bytes(), uid),
            None
        );
        // A folder sharing the uid is not a note document.
        let folder = serde_json::json!({
            "data": [{ "node": { "id": 4, "uid": uid, "node_type": "folder" } }]
        });
        assert_eq!(
            parse_server_note_doc_id(folder.to_string().as_bytes(), uid),
            None
        );
        assert_eq!(parse_server_note_doc_id(b"not json", uid), None);
        assert_eq!(parse_server_note_doc_id(b"{}", uid), None);
        let matched = serde_json::json!([{ "node": { "id": 1, "uid": uid, "node_type": "note" } }]);
        assert_eq!(
            parse_server_note_doc_id(matched.to_string().as_bytes(), "  "),
            None
        );
    }

    #[test]
    fn wss_endpoints_build_encrypted_live_urls() {
        let (endpoint, display) = endpoint_of("https://notes.example.com").expect("endpoint");
        assert_eq!(display, "wss://notes.example.com:443");
        assert_eq!(
            ws_url(&endpoint, "za1.token"),
            "wss://notes.example.com:443/api/web/vault?token=za1.token"
        );
    }

}
