//! Account-level whole-vault snapshots (plaintext JSON) and realtime sync.
//!
//! One account owns exactly one vault snapshot: folders, notes and their
//! Markdown bodies in a single JSON document. The server does not interpret
//! Markdown; it validates structure (notes live inside a folder, orphans are
//! adopted by the「默认」folder), merges by uid with last-write-wins on
//! `updated_at`, assigns a monotonic `version` and broadcasts every change to
//! the account's open vault sockets.
//!
//! * `GET /api/vault` — summary (structure + counts, no bodies).
//! * `GET /api/vault/snapshot` — full snapshot.
//! * `PUT /api/vault/snapshot` — replace the whole snapshot (`version + 1`).
//! * `POST /api/vault/merge` — merge a local snapshot with the cloud copy
//!   (`preview: true` does not write).
//! * `GET /api/web/vault?token=…` — JSON WebSocket: initial snapshot, pushed
//!   updates, compare-and-set saves, pull and ping.
//!
//! Every endpoint authenticates with an account access token; data is scoped
//! to the token's `user_id`, never to a request parameter.

use std::collections::{HashMap, HashSet};
use std::cell::Cell;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;

use crate::auth::{authenticate, check_live_token, is_access_token, authenticate_ws_token, LiveTokenCheck};
use crate::store::now_unix;
use crate::web::iso_from_unix_ms;
use crate::{ApiError, AppState, VaultChanged};

/* -------------------------------------------------------------------------- */
/* Snapshot model                                                             */
/* -------------------------------------------------------------------------- */

/// One folder in the vault snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VaultFolder {
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub parent_uid: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default, deserialize_with = "lenient_i64")]
    pub sort: i64,
    #[serde(default)]
    pub created_at: String,
}

/// One note in the vault snapshot. `markdown` is opaque to the server.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VaultNote {
    #[serde(default)]
    pub uid: String,
    #[serde(default)]
    pub parent_uid: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub note_type: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default, deserialize_with = "lenient_i64")]
    pub sort: i64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub markdown: String,
    #[serde(default, deserialize_with = "lenient_strings")]
    pub tags: Vec<String>,
    #[serde(default, deserialize_with = "lenient_map")]
    pub attributes: Map<String, Value>,
    /// Per-block attribution keyed by [`crate::history::block_hash`]:
    /// `{ "author": "…", "device": "…", "updated_at": "ISO" }`. Maintained by
    /// the server; absent on legacy snapshots.
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub attribution: Map<String, Value>,
}

/// The whole account vault snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VaultSnapshot {
    #[serde(default, deserialize_with = "lenient_i64")]
    pub version: i64,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub folders: Vec<VaultFolder>,
    #[serde(default, deserialize_with = "lenient_vec")]
    pub notes: Vec<VaultNote>,
    /// Synced account preferences (theme, editor timings, AI provider config).
    /// Opaque JSON to the server; merged by its `updated_at` stamp. Never
    /// projected onto `note-<id>` documents or into Markdown. Absent on
    /// legacy snapshots and omitted when empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferences: Option<Value>,
}

/// Folder / note counts attached to API responses.
#[derive(Debug, Clone, Serialize)]
pub struct VaultCounts {
    pub folders: usize,
    pub notes: usize,
}

impl VaultSnapshot {
    pub fn counts(&self) -> VaultCounts {
        VaultCounts {
            folders: self.folders.len(),
            notes: self.notes.len(),
        }
    }
}

/* ---- lenient deserializers (missing / null tolerant) -------------------- */

fn lenient_i64<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.parse().unwrap_or(0),
        _ => 0,
    })
}

fn lenient_vec<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let value = Option::<Vec<T>>::deserialize(deserializer)?;
    Ok(value.unwrap_or_default())
}

fn lenient_strings<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    let value = Option::<Vec<Value>>::deserialize(deserializer)?;
    Ok(value
        .unwrap_or_default()
        .into_iter()
        .filter_map(|item| match item {
            Value::String(s) => Some(s),
            Value::Null => None,
            other => Some(other.to_string()),
        })
        .collect())
}

fn lenient_map<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Map<String, Value>, D::Error> {
    let value = Option::<Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    })
}

/* -------------------------------------------------------------------------- */
/* Time helpers                                                               */
/* -------------------------------------------------------------------------- */

fn unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

pub(crate) fn iso_now() -> String {
    iso_from_unix_ms(unix_millis())
}

/// Parse `YYYY-MM-DDTHH:MM:SS[.mmm]Z` into Unix milliseconds.
pub fn parse_iso_ms(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    let bytes = raw.as_bytes();
    if bytes.len() < 20 || bytes[4] != b'-' || bytes[7] != b'-' || bytes[10] != b'T' {
        return None;
    }
    let tail = &raw[19..];
    if !tail.is_empty() && tail != "Z" && !(tail.len() == 5 && tail.starts_with('.') && tail.ends_with('Z')) {
        return None;
    }
    let year: i64 = raw[0..4].parse().ok()?;
    let month: i64 = raw[5..7].parse().ok()?;
    let day: i64 = raw[8..10].parse().ok()?;
    let hour: i64 = raw[11..13].parse().ok()?;
    let minute: i64 = raw[14..16].parse().ok()?;
    let second: i64 = raw[17..19].parse().ok()?;
    let millis: i64 = if tail.len() == 5 {
        raw[20..23].parse().ok()?
    } else {
        0
    };
    let days = days_from_civil(year, month, day);
    Some(days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1000 + millis)
}

/// Howard Hinnant's `days_from_civil` (inverse of `web::civil_from_days`).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Compare two ISO stamps; unparsable strings fall back to lexicographic order.
fn timestamp_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    match (parse_iso_ms(a), parse_iso_ms(b)) {
        (Some(x), Some(y)) => x.cmp(&y),
        _ => a.cmp(b),
    }
}

/// A revision stamp strictly after `previous` (and at least the wall clock).
pub fn next_stamp(previous: &str) -> String {
    let now = unix_millis();
    let prev = parse_iso_ms(previous).unwrap_or(0);
    let next = now.max(prev.saturating_add(1));
    iso_from_unix_ms(next)
}

/* -------------------------------------------------------------------------- */
/* Normalisation, UIDs, default folder                                        */
/* -------------------------------------------------------------------------- */

fn short_uid(prefix: &str, parts: &[&str], attempt: u32) -> String {
    let mut hasher = Sha256::new();
    hasher.update(prefix.as_bytes());
    for part in parts {
        hasher.update([0]);
        hasher.update(part.as_bytes());
    }
    hasher.update(attempt.to_le_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("{prefix}-{}", &digest[..16])
}

fn random_uid(prefix: &str) -> String {
    let mut bytes = [0u8; 8];
    if getrandom::fill(&mut bytes).is_ok() {
        return format!("{prefix}-{}", hex::encode(bytes));
    }
    short_uid(prefix, &[&unix_millis().to_string()], 0)
}

fn unique_uid(prefix: &str, parts: &[&str], used: &HashSet<String>) -> String {
    for attempt in 0..64u32 {
        let candidate = short_uid(prefix, parts, attempt);
        if !used.contains(&candidate) {
            return candidate;
        }
    }
    let candidate = random_uid(prefix);
    if used.contains(&candidate) {
        format!("{candidate}-{}", used.len())
    } else {
        candidate
    }
}

/// Ensure a folder named「默认」exists at the root and return its uid.
pub fn ensure_default_folder(snapshot: &mut VaultSnapshot, now: &str) -> String {
    if let Some(folder) = snapshot
        .folders
        .iter()
        .find(|f| f.title == "默认" && f.parent_uid.is_none())
    {
        return folder.uid.clone();
    }
    let used: HashSet<String> = snapshot
        .folders
        .iter()
        .map(|f| f.uid.clone())
        .chain(snapshot.notes.iter().map(|n| n.uid.clone()))
        .collect();
    let uid = unique_uid("f", &["默认", "default"], &used);
    let max_sort = snapshot.folders.iter().map(|f| f.sort).max().unwrap_or(-1);
    snapshot.folders.push(VaultFolder {
        uid: uid.clone(),
        parent_uid: None,
        title: "默认".to_string(),
        sort: max_sort.saturating_add(1),
        created_at: now.to_string(),
    });
    uid
}

/// Validate and repair a snapshot in place: unique UIDs, valid folder
/// parents, notes inside a folder (orphans adopted by「默认」), defaults.
pub fn normalize(snapshot: &mut VaultSnapshot, now: &str) {
    // 0. Preferences must be a JSON object (anything else is dropped); the
    //    document is otherwise opaque to the server.
    if let Some(preferences) = &snapshot.preferences {
        if !preferences.is_object() {
            snapshot.preferences = None;
        }
    }
    // 1. Unique, non-empty UIDs. Generated UIDs are deterministic hashes of
    //    the node's position and content so repeating the normalisation does
    //    not churn identities.
    let mut used: HashSet<String> = HashSet::new();
    let mut folder_uids: HashSet<String> = HashSet::new();
    for (index, folder) in snapshot.folders.iter_mut().enumerate() {
        let needs_uid = folder.uid.trim().is_empty() || !folder_uids.insert(folder.uid.clone());
        if needs_uid {
            let parent = folder.parent_uid.clone().unwrap_or_default();
            let title = folder.title.clone();
            let idx = index.to_string();
            let uid = unique_uid("f", &[&parent, &title, &idx], &used);
            folder.uid = uid;
            folder_uids.insert(folder.uid.clone());
        }
        used.insert(folder.uid.clone());
        if folder.created_at.trim().is_empty() {
            folder.created_at = now.to_string();
        }
    }
    let mut note_uids: HashSet<String> = HashSet::new();
    for (index, note) in snapshot.notes.iter_mut().enumerate() {
        let needs_uid = note.uid.trim().is_empty() || !note_uids.insert(note.uid.clone());
        if needs_uid {
            let parent = note.parent_uid.clone().unwrap_or_default();
            let title = note.title.clone();
            let idx = index.to_string();
            let uid = unique_uid("n", &[&parent, &title, &idx], &used);
            note.uid = uid;
            note_uids.insert(note.uid.clone());
        }
        used.insert(note.uid.clone());
        if note.note_type.trim().is_empty() {
            note.note_type = "text".to_string();
        }
        if note.created_at.trim().is_empty() {
            note.created_at = now.to_string();
        }
        if note.updated_at.trim().is_empty() {
            note.updated_at = note.created_at.clone();
        }
    }

    // 2. Folder parents: must be another existing folder; break cycles.
    let parent_map: HashMap<String, Option<String>> = snapshot
        .folders
        .iter()
        .map(|f| (f.uid.clone(), f.parent_uid.clone()))
        .collect();
    let mut fixed_parents: Vec<Option<String>> = Vec::with_capacity(snapshot.folders.len());
    for folder in &snapshot.folders {
        let mut parent = folder.parent_uid.clone();
        let mut valid = match &parent {
            None => true,
            Some(p) => p != &folder.uid && folder_uids.contains(p),
        };
        if valid {
            let mut seen: HashSet<String> = HashSet::new();
            seen.insert(folder.uid.clone());
            let mut cursor = parent.clone();
            while let Some(current) = cursor {
                if !seen.insert(current.clone()) {
                    valid = false;
                    break;
                }
                cursor = parent_map.get(&current).cloned().flatten();
            }
        }
        if !valid {
            parent = None;
        }
        fixed_parents.push(parent);
    }
    for (folder, parent) in snapshot.folders.iter_mut().zip(fixed_parents) {
        folder.parent_uid = parent;
    }

    // 3. Notes must live inside a folder; orphans go to the default folder.
    let has_orphans = snapshot
        .notes
        .iter()
        .any(|note| match &note.parent_uid {
            Some(parent) => !folder_uids.contains(parent),
            None => true,
        });
    if has_orphans {
        let default_uid = ensure_default_folder(snapshot, now);
        for note in snapshot.notes.iter_mut() {
            let valid = note
                .parent_uid
                .as_ref()
                .is_some_and(|parent| folder_uids.contains(parent));
            if !valid {
                note.parent_uid = Some(default_uid.clone());
            }
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Merge                                                                      */
/* -------------------------------------------------------------------------- */

fn preferences_stamp(preferences: &Value) -> &str {
    preferences
        .get("updated_at")
        .and_then(Value::as_str)
        .unwrap_or("")
}

/// Merge two synced preference documents: the newer `updated_at` wins (ties
/// keep the cloud copy, mirroring note merging). If the winning document has
/// no AI API key but the other side does, the key is preserved so a device
/// that never configured AI cannot erase the account's shared key.
pub fn merge_preferences(cloud: Option<&Value>, local: Option<&Value>) -> Option<Value> {
    match (cloud, local) {
        (None, None) => None,
        (Some(cloud), None) => Some(cloud.clone()),
        (None, Some(local)) => Some(local.clone()),
        (Some(cloud), Some(local)) => {
            let local_wins = preferences_stamp(local) > preferences_stamp(cloud);
            let (mut winner, loser) = if local_wins {
                (local.clone(), cloud.clone())
            } else {
                (cloud.clone(), local.clone())
            };
            let winner_key = winner
                .pointer("/ai/api_key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let loser_key = loser
                .pointer("/ai/api_key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if winner_key.is_empty() && !loser_key.is_empty() {
                if let Some(ai) = winner.get_mut("ai").and_then(Value::as_object_mut) {
                    ai.insert("api_key".to_string(), Value::String(loser_key));
                }
            }
            Some(winner)
        }
    }
}

/// Merge `local` into `cloud` by uid.
///
/// * both sides have the same uid → the newer `updated_at` wins (identical
///   stamps keep the cloud copy);
/// * nodes present on only one side are kept;
/// * the result is normalised (orphan notes adopted by「默认」, missing UIDs
///   generated).
pub fn merge_snapshots(cloud: &VaultSnapshot, local: &VaultSnapshot, now: &str) -> VaultSnapshot {
    let mut merged = VaultSnapshot {
        version: cloud.version,
        folders: cloud.folders.clone(),
        notes: cloud.notes.clone(),
        preferences: merge_preferences(cloud.preferences.as_ref(), local.preferences.as_ref()),
    };

    for folder in &local.folders {
        match merged.folders.iter_mut().find(|f| f.uid == folder.uid) {
            Some(existing) => {
                if timestamp_cmp(&folder.created_at, &existing.created_at).is_gt() {
                    *existing = folder.clone();
                }
            }
            None => merged.folders.push(folder.clone()),
        }
    }
    for note in &local.notes {
        match merged.notes.iter_mut().find(|n| n.uid == note.uid) {
            Some(existing) => {
                if timestamp_cmp(&note.updated_at, &existing.updated_at).is_gt() {
                    *existing = note.clone();
                }
            }
            None => merged.notes.push(note.clone()),
        }
    }
    normalize(&mut merged, now);
    merged
}

/* -------------------------------------------------------------------------- */
/* Snapshot persistence helpers (in-process serialisation)                    */
/* -------------------------------------------------------------------------- */

/// One process-wide lock serialises every vault read-modify-write so two
/// concurrent writers cannot lose each other's changes.
static VAULT_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock() -> MutexGuard<'static, ()> {
    VAULT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn parse_snapshot_row(version: i64, text: &str) -> Result<VaultSnapshot, String> {
    let mut snapshot: VaultSnapshot =
        serde_json::from_str(text).map_err(|e| format!("corrupt vault snapshot: {e}"))?;
    snapshot.version = version;
    Ok(snapshot)
}

/// Shape of the legacy `vault:<user>` catalogue document.
#[derive(Debug, Default, Deserialize)]
struct LegacyManifest {
    #[serde(default)]
    folders: Vec<LegacyFolder>,
    #[serde(default)]
    notes: Vec<LegacyNote>,
}

#[derive(Debug, Default, Deserialize)]
struct LegacyFolder {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    parent_id: i64,
    #[serde(default)]
    sort: i64,
    #[serde(default)]
    created_at: i64,
}

#[derive(Debug, Default, Deserialize)]
struct LegacyNote {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    parent_id: i64,
    #[serde(default)]
    note_type: String,
    #[serde(default)]
    sort: Option<i64>,
    #[serde(default)]
    created_at: i64,
    #[serde(default)]
    updated_at: i64,
}

fn legacy_manifest_to_snapshot(
    state: &AppState,
    user_id: &str,
    now: &str,
) -> Result<Option<VaultSnapshot>, String> {
    let doc_id = format!("vault:{user_id}");
    let text = match state.doc_text_as(Some(user_id), &doc_id) {
        Ok(text) if !text.trim().is_empty() => text,
        _ => return Ok(None),
    };
    let manifest: LegacyManifest =
        serde_json::from_str(&text).map_err(|e| format!("corrupt legacy manifest: {e}"))?;
    if manifest.folders.is_empty() && manifest.notes.is_empty() {
        return Ok(None);
    }
    let mut snapshot = VaultSnapshot {
        version: 0,
        folders: Vec::new(),
        notes: Vec::new(),
        preferences: None,
    };
    // Legacy folders use negative ids; map each to a uid carrying the same
    // magnitude so the legacy ids stay stable for existing references.
    let mut folder_uid_by_id: HashMap<i64, String> = HashMap::new();
    for folder in &manifest.folders {
        let uid = format!("f-{}", folder.id.unsigned_abs());
        folder_uid_by_id.insert(folder.id, uid.clone());
        snapshot.folders.push(VaultFolder {
            uid,
            parent_uid: if folder.parent_id < 0 {
                Some(format!("f-{}", folder.parent_id.unsigned_abs()))
            } else {
                None
            },
            title: folder.title.clone(),
            sort: folder.sort,
            created_at: iso_from_unix_ms(folder.created_at.saturating_mul(1000)),
        });
    }
    for note in &manifest.notes {
        let uid = format!("n-{}", note.id);
        let markdown = state
            .doc_text_as(Some(user_id), &format!("note-{}", note.id))
            .unwrap_or_default();
        let parent_uid = if note.parent_id < 0 {
            folder_uid_by_id.get(&note.parent_id).cloned()
        } else {
            None
        };
        snapshot.notes.push(VaultNote {
            uid,
            parent_uid,
            title: note.title.clone(),
            note_type: if note.note_type.is_empty() {
                "text".to_string()
            } else {
                note.note_type.clone()
            },
            icon: None,
            sort: note.sort.unwrap_or(note.id as i64),
            created_at: iso_from_unix_ms(note.created_at.saturating_mul(1000)),
            updated_at: iso_from_unix_ms(
                note.updated_at.max(note.created_at).saturating_mul(1000),
            ),
            markdown,
            tags: Vec::new(),
            attributes: Map::new(),
            attribution: Map::new(),
        });
    }
    normalize(&mut snapshot, now);
    // Bind legacy ids so the note ids the catalogue already used (`note-<id>`)
    // stay openable after the migration.
    for folder in &snapshot.folders {
        if let Some(raw) = folder.uid.strip_prefix("f-") {
            if let Ok(id) = raw.parse::<i64>() {
                let _ = state.store.bind_vault_node_id(user_id, &folder.uid, -id);
            }
        }
    }
    for note in &snapshot.notes {
        if let Some(raw) = note.uid.strip_prefix("n-") {
            if let Ok(id) = raw.parse::<i64>() {
                let _ = state.store.bind_vault_node_id(user_id, &note.uid, id);
            }
        }
    }
    Ok(Some(snapshot))
}

/// Load an account's snapshot (migrating a legacy `vault:<user>` manifest on
/// first read). Caller must hold [`lock`]. Returns `(snapshot, exists)`.
pub(crate) fn load_locked(
    state: &AppState,
    user_id: &str,
) -> Result<(VaultSnapshot, bool), String> {
    if let Some((version, text, _updated)) = state
        .store
        .get_vault_snapshot(user_id)
        .map_err(|e| e.to_string())?
    {
        return Ok((parse_snapshot_row(version, &text)?, true));
    }
    let now = iso_now();
    if let Some(mut migrated) = legacy_manifest_to_snapshot(state, user_id, &now)? {
        normalize(&mut migrated, &now);
        migrated.version = 1;
        let text = serde_json::to_string(&migrated).map_err(|e| e.to_string())?;
        let (_old, stored_version) = state
            .store
            .put_vault_snapshot(user_id, &text)
            .map_err(|e| e.to_string())?;
        migrated.version = stored_version;
        return Ok((migrated, true));
    }
    Ok((VaultSnapshot::default(), false))
}

thread_local! {
    /// True while the current thread is projecting snapshot notes onto their
    /// `note-<id>` documents. The write hook would otherwise try to take the
    /// vault lock that the projecting caller already holds (deadlock) and
    /// re-enter the snapshot; instead it returns immediately because the
    /// snapshot already carries the projected Markdown.
    static PROJECTING_DOCS: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn is_projecting_docs() -> bool {
    PROJECTING_DOCS.with(Cell::get)
}

/// Guards the projecting flag and restores the previous value on unwind.
struct ProjectingGuard(bool);

impl Drop for ProjectingGuard {
    fn drop(&mut self) {
        PROJECTING_DOCS.with(|flag| flag.set(self.0));
    }
}

/// Project one snapshot note's Markdown onto its `note-<id>` document so the
/// legacy single-note transports (`/sync`, `/api/web/sync`, share links and
/// `GET /api/documents/note-<id>`) see the same body as the snapshot.
///
/// Ids come from the persistent `vault_node_ids` mapping, so a projected note
/// is also the note whose doc the desktop later writes. The caller must hold
/// [`lock`] and have set `PROJECTING_DOCS` (via [`ProjectingGuard`]) so the
/// resulting post-write hook skips the vault lock instead of deadlocking.
fn project_note_doc_locked(state: &AppState, user_id: &str, note: &VaultNote) {
    let Ok(note_id) = state.store.resolve_vault_node_id(user_id, &note.uid, false) else {
        return;
    };
    let doc_id = format!("note-{note_id}");
    // Never touch a document owned by another account. One owner lookup is
    // enough: `set_doc_text_as` already reads the current text and skips the
    // CRDT edit when it already matches the snapshot body.
    let owner = match state.store.doc_owner(&doc_id) {
        Ok(Some(owner)) if owner != user_id => return,
        Err(_) => return,
        Ok(other) => other,
    };
    match state.set_doc_text_as(Some(user_id), &doc_id, &note.markdown) {
        Ok(true) => {}
        Ok(false) if owner.is_none() => {
            // Same body on an unowned document (an empty note never wrote
            // bytes): still claim ownership so share creation's ownership
            // check can pass.
            if let Ok(bytes) = state.doc_snapshot_as(Some(user_id), &doc_id) {
                let _ = state.store.save_doc_owned(Some(user_id), &doc_id, &bytes);
            }
        }
        _ => {}
    }
}

/// Project every snapshot note's Markdown onto its `note-<id>` document.
/// Caller must hold [`lock`]; see [`project_note_doc_locked`].
fn project_snapshot_docs_locked(state: &AppState, user_id: &str, snapshot: &VaultSnapshot) {
    let _guard = ProjectingGuard(PROJECTING_DOCS.with(|flag| flag.replace(true)));
    for note in &snapshot.notes {
        project_note_doc_locked(state, user_id, note);
    }
}

/// Persist a snapshot after a `note-text` edit: bump the version, store it,
/// project only the changed note onto its `note-<id>` document (so the share
/// page's `/api/web/sync` socket gets an `update` through `doc_events`) and do
/// **not** broadcast the whole snapshot — the caller fans out the small
/// `note-text` frame instead. Caller must hold [`lock`].
pub(crate) fn save_note_text_locked(
    state: &AppState,
    user_id: &str,
    snapshot: &mut VaultSnapshot,
    changed_uid: &str,
    reconcile_attachments: bool,
) -> Result<i64, String> {
    let next = snapshot.version.saturating_add(1).max(1);
    snapshot.version = next;
    let text = serde_json::to_string(snapshot).map_err(|e| e.to_string())?;
    let (_old, stored_version) = state
        .store
        .put_vault_snapshot(user_id, &text)
        .map_err(|e| e.to_string())?;
    snapshot.version = stored_version;
    if let Some(note) = snapshot.notes.iter().find(|note| note.uid == changed_uid) {
        let _guard = ProjectingGuard(PROJECTING_DOCS.with(|flag| flag.replace(true)));
        project_note_doc_locked(state, user_id, note);
    }
    // Realtime keystrokes happen dozens of times per second. An edit that does
    // not touch `assets/` references in either the old or the new body cannot
    // change which attachments are referenced, so the full-snapshot scan is
    // skipped; reference changes still reconcile on every full save, attachment
    // upload and the hourly retention sweep.
    if reconcile_attachments {
        if let Err(error) = crate::attachment_gc::reconcile_after_snapshot_write(
            state,
            user_id,
            snapshot,
            crate::store::now_unix(),
        ) {
            tracing::warn!(error = %error, "reconciling attachment references failed");
        }
    }
    Ok(stored_version)
}

/// Outcome of handling one `note-text` message.
enum NoteTextOutcome {
    /// `wrote` is false for the identical-body echo: acknowledge without
    /// broadcasting. The previous/new body and revision ride along so the
    /// socket can fan out a compact patch instead of the whole note.
    Ack {
        version: i64,
        updated_at: String,
        wrote: bool,
        old_markdown: String,
        old_updated_at: String,
        markdown: String,
    },
    Conflict { version: i64, updated_at: String, markdown: String },
    NotFound,
    TooLarge,
    /// The patch was malformed, lacked a base revision, or did not apply to
    /// the server body; the client should resend the full body.
    BadPatch,
}

/// The body of a `note-text` frame: either a full Markdown body (legacy
/// clients and fallbacks) or a compact single-replacement patch against the
/// server body at `base_updated_at`.
enum NoteTextBody {
    Full(String),
    Patch(znotes_sync::text_patch::TextPatch),
}

/// Apply one realtime `note-text` full-body edit under the vault lock (test
/// helper; the socket path uses [`apply_note_text_body`] for both full bodies
/// and compact patches).
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn apply_note_text(
    state: &AppState,
    user_id: &str,
    note_uid: &str,
    markdown: &str,
    base_updated_at: Option<&str>,
    author: &str,
    device: &str,
) -> Result<NoteTextOutcome, String> {
    apply_note_text_body(
        state,
        user_id,
        note_uid,
        NoteTextBody::Full(markdown.to_string()),
        base_updated_at,
        author,
        device,
    )
}

/// Apply a realtime `note-text` frame (full body or patch) under the vault
/// lock. Patches require `base_updated_at` to match the current server
/// revision; a stale base conflicts (carrying the full server body so the
/// sender can merge and resend) and an inapplicable patch reports `BadPatch`.
#[allow(clippy::too_many_arguments)]
fn apply_note_text_body(
    state: &AppState,
    user_id: &str,
    note_uid: &str,
    body: NoteTextBody,
    base_updated_at: Option<&str>,
    author: &str,
    device: &str,
) -> Result<NoteTextOutcome, String> {
    if let NoteTextBody::Full(markdown) = &body {
        if markdown.len() > state.max_message_bytes {
            return Ok(NoteTextOutcome::TooLarge);
        }
    }
    let _guard = lock();
    let (mut snapshot, _exists) = load_locked(state, user_id)?;
    let Some(index) = snapshot.notes.iter().position(|note| note.uid == note_uid) else {
        return Ok(NoteTextOutcome::NotFound);
    };
    let current_updated_at = snapshot.notes[index].updated_at.clone();
    let base = base_updated_at.filter(|base| !base.is_empty());
    if let Some(base) = base {
        if base != current_updated_at {
            return Ok(NoteTextOutcome::Conflict {
                version: snapshot.version,
                updated_at: current_updated_at,
                markdown: snapshot.notes[index].markdown.clone(),
            });
        }
    }
    let old_markdown = snapshot.notes[index].markdown.clone();
    let markdown = match body {
        NoteTextBody::Full(markdown) => markdown,
        NoteTextBody::Patch(patch) => {
            // A patch without a base revision cannot be validated against a
            // server body; ask the client to resend the full text instead.
            if base.is_none() {
                return Ok(NoteTextOutcome::BadPatch);
            }
            match znotes_sync::text_patch::apply_text_patch(&old_markdown, &patch) {
                Some(patched) => patched,
                None => return Ok(NoteTextOutcome::BadPatch),
            }
        }
    };
    if markdown.len() > state.max_message_bytes {
        return Ok(NoteTextOutcome::TooLarge);
    }
    if old_markdown == markdown {
        // Identical body: acknowledge without writing or broadcasting.
        state.remember_note_body(user_id, note_uid, &current_updated_at, &old_markdown);
        return Ok(NoteTextOutcome::Ack {
            version: snapshot.version,
            updated_at: current_updated_at.clone(),
            wrote: false,
            old_markdown,
            old_updated_at: current_updated_at,
            markdown,
        });
    }
    state.remember_note_body(user_id, note_uid, &current_updated_at, &old_markdown);
    let now_iso = iso_now();
    let now_secs = now_unix();
    // Refresh block attribution and record a history version for the edit.
    let old_attr = snapshot.notes[index].attribution.clone();
    snapshot.notes[index].attribution = crate::history::update_attribution(
        &old_markdown,
        &old_attr,
        &markdown,
        author,
        device,
        &now_iso,
    );
    if let Err(error) = crate::history::record_version_if_changed(
        state,
        user_id,
        note_uid,
        &old_markdown,
        &markdown,
        author,
        device,
        now_secs,
    ) {
        tracing::warn!(error = %error, "recording note version failed");
    }
    // Only the body and its revision move; the title is user-owned (desktop
    // titles may be custom) and stays untouched here.
    snapshot.notes[index].markdown = markdown.clone();
    snapshot.notes[index].updated_at = next_stamp(&current_updated_at);
    let touches_attachments = old_markdown.contains("assets/") || markdown.contains("assets/");
    let version = save_note_text_locked(state, user_id, &mut snapshot, note_uid, touches_attachments)?;
    let updated_at = snapshot.notes[index].updated_at.clone();
    state.remember_note_body(user_id, note_uid, &updated_at, &markdown);
    Ok(NoteTextOutcome::Ack {
        version,
        updated_at,
        wrote: true,
        old_markdown,
        old_updated_at: current_updated_at,
        markdown,
    })
}

/// Remember every note body of a snapshot so a later stale edit can receive a
/// compact conflict patch instead of the whole note.
fn remember_snapshot_note_bodies(state: &AppState, user_id: &str, snapshot: &VaultSnapshot) {
    for note in &snapshot.notes {
        state.remember_note_body(user_id, &note.uid, &note.updated_at, &note.markdown);
    }
}

/// Outcome of applying one `note-text` frame carrying block-level `ops`.
struct NoteBlockOutcome {
    version: i64,
    updated_at: String,
    results: Vec<znotes_sync::block_sync::BlockOpResult>,
    blocks: Vec<String>,
    wrote: bool,
    old_markdown: String,
    old_updated_at: String,
    markdown: String,
    applied_ops: Vec<znotes_sync::block_sync::BlockOp>,
}

/// Apply block-level ops to one note under the vault lock. Different blocks
/// (and different cells of the same table) merge even when the global
/// `updated_at` moved on; only ops whose own block/cell changed conflict and
/// report their current value.
fn apply_note_block_ops(
    state: &AppState,
    user_id: &str,
    note_uid: &str,
    ops: &[znotes_sync::block_sync::BlockOp],
    author: &str,
    device: &str,
) -> Result<NoteBlockOutcome, String> {
    let _guard = lock();
    let (mut snapshot, _exists) = load_locked(state, user_id)?;
    let Some(index) = snapshot.notes.iter().position(|note| note.uid == note_uid) else {
        return Err("__not_found__".to_string());
    };
    let current_updated_at = snapshot.notes[index].updated_at.clone();
    let old_markdown = snapshot.notes[index].markdown.clone();
    let mut doc = znotes_sync::block_sync::BlockDoc::parse(&old_markdown);
    let results = znotes_sync::block_sync::apply_block_ops(&mut doc, ops);
    let new_markdown = doc.render();
    let blocks = doc.hashes();
    let wrote = results
        .iter()
        .any(|r| matches!(r, znotes_sync::block_sync::BlockOpResult::Ok { .. }))
        && new_markdown != old_markdown;
    if !wrote {
        return Ok(NoteBlockOutcome {
            version: snapshot.version,
            updated_at: current_updated_at.clone(),
            results,
            blocks,
            wrote: false,
            old_markdown: old_markdown.clone(),
            old_updated_at: current_updated_at,
            markdown: old_markdown,
            applied_ops: Vec::new(),
        });
    }
    if new_markdown.len() > state.max_message_bytes {
        return Err("__too_large__".to_string());
    }
    let now_iso = iso_now();
    let now_secs = now_unix();
    let old_attr = snapshot.notes[index].attribution.clone();
    snapshot.notes[index].attribution = crate::history::update_attribution(
        &old_markdown,
        &old_attr,
        &new_markdown,
        author,
        device,
        &now_iso,
    );
    if let Err(error) = crate::history::record_version_if_changed(
        state,
        user_id,
        note_uid,
        &old_markdown,
        &new_markdown,
        author,
        device,
        now_secs,
    ) {
        tracing::warn!(error = %error, "recording note version failed");
    }
    state.remember_note_body(user_id, note_uid, &current_updated_at, &old_markdown);
    snapshot.notes[index].markdown = new_markdown.clone();
    snapshot.notes[index].updated_at = next_stamp(&current_updated_at);
    let touches_attachments =
        old_markdown.contains("assets/") || new_markdown.contains("assets/");
    let version =
        save_note_text_locked(state, user_id, &mut snapshot, note_uid, touches_attachments)?;
    let updated_at = snapshot.notes[index].updated_at.clone();
    state.remember_note_body(user_id, note_uid, &updated_at, &new_markdown);
    use znotes_sync::block_sync::{BlockOp, BlockOpResult};
    let applied_ops: Vec<BlockOp> = ops
        .iter()
        .zip(results.iter())
        .filter_map(|(op, result)| match result {
            BlockOpResult::Ok { index, .. } => {
                let hint = Some(*index);
                Some(match op {
                    BlockOp::Update { base_hash, content, .. } => BlockOp::Update {
                        base_hash: base_hash.clone(),
                        content: content.clone(),
                        hint,
                    },
                    BlockOp::UpdateCell { base_hash, row, col, base_cell_hash, content, .. } => {
                        BlockOp::UpdateCell {
                            base_hash: base_hash.clone(),
                            row: *row,
                            col: *col,
                            base_cell_hash: base_cell_hash.clone(),
                            content: content.clone(),
                            hint,
                        }
                    }
                    BlockOp::Insert { after_hash, before_hash, content, .. } => BlockOp::Insert {
                        after_hash: after_hash.clone(),
                        before_hash: before_hash.clone(),
                        content: content.clone(),
                        hint,
                    },
                    BlockOp::Delete { base_hash, .. } => BlockOp::Delete {
                        base_hash: base_hash.clone(),
                        hint,
                    },
                    BlockOp::Move { base_hash, after_hash, before_hash, .. } => BlockOp::Move {
                        base_hash: base_hash.clone(),
                        after_hash: after_hash.clone(),
                        before_hash: before_hash.clone(),
                        hint,
                    },
                })
            }
            _ => None,
        })
        .collect();
    Ok(NoteBlockOutcome {
        version,
        updated_at,
        results,
        blocks,
        wrote: true,
        old_markdown,
        old_updated_at: current_updated_at,
        markdown: new_markdown,
        applied_ops,
    })
}

/// Serialise and persist `snapshot` as the next version, project its notes
/// onto their `note-<id>` documents and broadcast the change. Caller must hold
/// [`lock`]. Returns the new version.
pub(crate) fn save_locked(
    state: &AppState,
    user_id: &str,
    snapshot: &mut VaultSnapshot,
) -> Result<i64, String> {
    let now = iso_now();
    normalize(snapshot, &now);
    let next = snapshot.version.saturating_add(1).max(1);
    snapshot.version = next;
    let text = serde_json::to_string(snapshot).map_err(|e| e.to_string())?;
    let (_old, stored_version) = state
        .store
        .put_vault_snapshot(user_id, &text)
        .map_err(|e| e.to_string())?;
    snapshot.version = stored_version;
    project_snapshot_docs_locked(state, user_id, snapshot);
    publish_changed(state, user_id, stored_version);
    if let Err(error) = crate::attachment_gc::reconcile_after_snapshot_write(
        state,
        user_id,
        snapshot,
        crate::store::now_unix(),
    ) {
        tracing::warn!(error = %error, "reconciling attachment references failed");
    }
    Ok(stored_version)
}

/// Refresh `new`'s per-note block attribution against the previously persisted
/// `old` snapshot and record history versions for every note whose body
/// changed. New notes attribute every block to `author` / `device`; changed
/// notes keep attribution for unchanged blocks and attribute new/changed
/// blocks to the current actor. With `author = None` (internal doc-write
/// hooks without a request identity) attribution is recomputed with an empty
/// author and no version is recorded.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_attribution(
    state: &AppState,
    user_id: &str,
    old: &VaultSnapshot,
    new: &mut VaultSnapshot,
    author: Option<&str>,
    device: Option<&str>,
    now_iso: &str,
    now_secs: i64,
) {
    let author_label = author.unwrap_or("");
    let device_label = device.unwrap_or("");
    for note in new.notes.iter_mut() {
        let old_note = if note.uid.is_empty() {
            None
        } else {
            old.notes.iter().find(|candidate| candidate.uid == note.uid)
        };
        match old_note {
            Some(old_note) if old_note.markdown == note.markdown => {
                // Unchanged body: keep the server-side attribution. A note
                // uploaded with explicit attribution before any recorded edit
                // keeps that map instead.
                if !old_note.attribution.is_empty() {
                    note.attribution = old_note.attribution.clone();
                }
            }
            Some(old_note) => {
                note.attribution = crate::history::update_attribution(
                    &old_note.markdown,
                    &old_note.attribution,
                    &note.markdown,
                    author_label,
                    device_label,
                    now_iso,
                );
                if let Some(author) = author {
                    if let Err(error) = crate::history::record_version_if_changed(
                        state,
                        user_id,
                        &note.uid,
                        &old_note.markdown,
                        &note.markdown,
                        author,
                        device_label,
                        now_secs,
                    ) {
                        tracing::warn!(error = %error, "recording note version failed");
                    }
                }
            }
            None => {
                // New note (first upload): keep any attribution the snapshot
                // carried and fill missing blocks with the current actor.
                note.attribution = crate::history::update_attribution(
                    "",
                    &note.attribution,
                    &note.markdown,
                    author_label,
                    device_label,
                    now_iso,
                );
                if let Some(author) = author {
                    if let Err(error) = crate::history::record_version_if_changed(
                        state,
                        user_id,
                        &note.uid,
                        "",
                        &note.markdown,
                        author,
                        device_label,
                        now_secs,
                    ) {
                        tracing::warn!(error = %error, "recording note version failed");
                    }
                }
            }
        }
    }
}

/// Persist `snapshot` like [`save_locked`], first diffing each note against
/// the previously stored snapshot to refresh attribution and record versions.
/// Caller must hold [`lock`].
pub(crate) fn save_locked_by(
    state: &AppState,
    user_id: &str,
    snapshot: &mut VaultSnapshot,
    author: Option<&str>,
    device: Option<&str>,
) -> Result<i64, String> {
    let now = iso_now();
    let now_secs = now_unix();
    let old = match load_locked(state, user_id) {
        Ok((old, _exists)) => old,
        Err(_) => VaultSnapshot::default(),
    };
    apply_attribution(
        state,
        user_id,
        &old,
        snapshot,
        author,
        device,
        &now,
        now_secs,
    );
    save_locked(state, user_id, snapshot)
}

/// Atomically compare-and-set a `note-<id>` document's text and update the
/// owning vault snapshot under the same vault lock.
///
/// Share sockets and RPC writes used to CAS the document and only later (via
/// `after_doc_write`) fold the body into the snapshot and re-project it. Two
/// concurrent writers could then project an older snapshot body back over a
/// newer document, making collaborative edits appear to roll back. Holding the
/// vault lock across the CAS and the snapshot update serialises that path.
pub(crate) fn set_note_doc_text_atomic(
    state: &AppState,
    owner: Option<&str>,
    doc_id: &str,
    new_text: &str,
    expected: Option<&str>,
) -> Result<bool, crate::AppError> {
    let Some(note_id) = doc_id
        .strip_prefix("note-")
        .and_then(|raw| raw.parse::<u64>().ok())
    else {
        return state.set_doc_text_if_current(owner, doc_id, new_text, expected);
    };
    let _guard = lock();
    let changed = {
        // Suppress `after_doc_write`'s own snapshot maintenance (it would try
        // to take the vault lock again); we update the snapshot below while
        // still holding it.
        let _projecting = ProjectingGuard(PROJECTING_DOCS.with(|flag| flag.replace(true)));
        state.set_doc_text_if_current(owner, doc_id, new_text, expected)?
    };
    if !changed {
        return Ok(false);
    }
    let user_id = match owner {
        Some(owner) => owner.to_string(),
        None => state.store.doc_owner(doc_id).ok().flatten().unwrap_or_default(),
    };
    if user_id.is_empty() {
        return Ok(true);
    }
    let Ok(Some(uid)) = state.store.vault_uid_for_id(&user_id, note_id as i64) else {
        return Ok(true);
    };
    let Ok((mut snapshot, _exists)) = load_locked(state, &user_id) else {
        return Ok(true);
    };
    let Some(note) = snapshot.notes.iter_mut().find(|note| note.uid == uid) else {
        return Ok(true);
    };
    if note.markdown == new_text {
        return Ok(true);
    }
    note.markdown = new_text.to_string();
    note.title = crate::web::title_from_markdown(new_text);
    note.updated_at = next_stamp(&note.updated_at);
    let _ = save_locked_by(state, &user_id, &mut snapshot, None, None);
    Ok(true)
}

/// Broadcast that an account's vault changed (no-op if nobody listens).
pub fn publish_changed(state: &AppState, user_id: &str, version: i64) {
    let _ = state.vault_events.send(VaultChanged {
        user_id: user_id.to_string(),
        version,
    });
}

/// Read a snapshot for an HTTP/RPC caller (takes the lock).
pub fn read_snapshot(state: &AppState, user_id: &str) -> Result<(VaultSnapshot, bool), String> {
    let _guard = lock();
    load_locked(state, user_id)
}

/// Serialise a snapshot with the `counts` field the merge endpoint attaches.
fn snapshot_with_counts(snapshot: &VaultSnapshot) -> Value {
    let counts = snapshot.counts();
    let mut value = serde_json::to_value(snapshot).unwrap_or_else(|_| json!({}));
    if let Value::Object(map) = &mut value {
        map.insert("counts".to_string(), serde_json::to_value(counts).unwrap_or(Value::Null));
    }
    value
}

/* -------------------------------------------------------------------------- */
/* Doc-write hook: `note-<id>` documents feed the snapshot                    */
/* -------------------------------------------------------------------------- */

/// Keep the account snapshot in step with writes to a `note-<id>` document
/// (desktop `/sync`, browser sync socket, share updates, RPC projection).
///
/// Only a document that is already mapped to a snapshot note (`vault_node_ids`)
/// and whose note still exists in the snapshot is updated. An unmapped or
/// unknown document never binds an id and never creates a note: a stray legacy
/// sync write from another device must not grow the vault with duplicates.
/// A write whose Markdown already equals the snapshot copy is the transport
/// echo of a snapshot-originated save and is ignored.
pub(crate) fn maintain_from_doc_write(
    state: &AppState,
    user_id: &str,
    note_id: u64,
    text: &str,
) -> bool {
    // Snapshot-originated projection: the snapshot already holds this Markdown
    // and the caller holds the vault lock (re-entering would deadlock).
    if is_projecting_docs() {
        return false;
    }
    let _guard = lock();
    let Ok((mut snapshot, _exists)) = load_locked(state, user_id) else {
        return false;
    };
    let uid = match state.store.vault_uid_for_id(user_id, note_id as i64) {
        Ok(Some(uid)) => uid,
        _ => return false,
    };
    let Some(note) = snapshot.notes.iter_mut().find(|n| n.uid == uid) else {
        return false;
    };
    if note.markdown == text {
        return false;
    }
    note.markdown = text.to_string();
    note.title = crate::web::title_from_markdown(text);
    note.updated_at = next_stamp(&note.updated_at);
    let _ = save_locked_by(state, user_id, &mut snapshot, None, None);
    true
}

/* -------------------------------------------------------------------------- */
/* HTTP endpoints                                                             */
/* -------------------------------------------------------------------------- */

fn auth_user(state: &AppState, headers: &HeaderMap) -> Result<String, Response> {
    authenticate(state, headers)
        .map(|context| context.user_id)
        .map_err(IntoResponse::into_response)
}

fn auth_context(state: &AppState, headers: &HeaderMap) -> Result<crate::auth::AuthContext, Response> {
    authenticate(state, headers).map_err(IntoResponse::into_response)
}

fn too_large() -> Response {
    ApiError::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "too_large",
        "snapshot exceeds the maximum message size",
    )
    .into_response()
}

fn invalid_snapshot(message: impl Into<String>) -> Response {
    ApiError::bad_request("invalid_snapshot", message).into_response()
}

/// `GET /api/vault` — structure summary (no Markdown bodies).
pub async fn get_vault(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user_id = match auth_user(&state, &headers) {
        Ok(user_id) => user_id,
        Err(response) => return response,
    };
    let (snapshot, exists) = match read_snapshot(&state, &user_id) {
        Ok(value) => value,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let folders: Vec<Value> = snapshot
        .folders
        .iter()
        .map(|f| {
            json!({
                "uid": f.uid,
                "parent_uid": f.parent_uid,
                "title": f.title,
                "sort": f.sort,
            })
        })
        .collect();
    let notes: Vec<Value> = snapshot
        .notes
        .iter()
        .map(|n| {
            json!({
                "uid": n.uid,
                "parent_uid": n.parent_uid,
                "title": n.title,
                "note_type": n.note_type,
                "sort": n.sort,
                "created_at": n.created_at,
                "updated_at": n.updated_at,
                "tags": n.tags,
            })
        })
        .collect();
    Json(json!({
        "exists": exists,
        "version": snapshot.version,
        "folders": folders,
        "notes": notes,
        "counts": snapshot.counts(),
    }))
    .into_response()
}

/// `GET /api/vault/snapshot` — full snapshot (empty version 0 when absent).
pub async fn get_snapshot(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let user_id = match auth_user(&state, &headers) {
        Ok(user_id) => user_id,
        Err(response) => return response,
    };
    match read_snapshot(&state, &user_id) {
        Ok((snapshot, _exists)) => Json(serde_json::to_value(&snapshot).unwrap_or_else(|_| {
            json!({"version": 0, "folders": [], "notes": []})
        }))
        .into_response(),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

/// `PUT /api/vault/snapshot` — atomic whole-snapshot replace.
pub async fn put_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match auth_context(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let user_id = context.user_id.clone();
    let actor = crate::history::actor_for_context(&state, &context);
    if body.len() > state.max_message_bytes {
        return too_large();
    }
    let incoming: VaultSnapshot = match serde_json::from_slice(&body) {
        Ok(snapshot) => snapshot,
        Err(error) => return invalid_snapshot(error.to_string()),
    };
    let _guard = lock();
    let current = match load_locked(&state, &user_id) {
        Ok((snapshot, _exists)) => snapshot,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    // The uploaded snapshot replaces the content; the version is allocated by
    // the server (old cloud version + 1).
    let mut replacement = incoming;
    replacement.version = current.version;
    // A client that has not saved preferences yet (older build / fresh
    // device) omits the field entirely: never let it erase the account's
    // synced preferences (including the shared AI API key).
    if replacement.preferences.is_none() && current.preferences.is_some() {
        replacement.preferences = current.preferences.clone();
    }
    match save_locked_by(
        &state,
        &user_id,
        &mut replacement,
        Some(&actor.author),
        Some(&actor.device),
    ) {
        Ok(version) => Json(json!({
            "version": version,
            "counts": replacement.counts(),
        }))
        .into_response(),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

#[derive(Debug, Deserialize)]
pub struct MergeRequest {
    pub snapshot: VaultSnapshot,
    #[serde(default)]
    pub preview: bool,
}

/// `POST /api/vault/merge` — merge a local snapshot into the cloud copy.
pub async fn merge_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match auth_context(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let user_id = context.user_id.clone();
    let actor = crate::history::actor_for_context(&state, &context);
    if body.len() > state.max_message_bytes {
        return too_large();
    }
    let request: MergeRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => return invalid_snapshot(error.to_string()),
    };
    let _guard = lock();
    let (cloud, _exists) = match load_locked(&state, &user_id) {
        Ok(value) => value,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let now = iso_now();
    let mut merged = merge_snapshots(&cloud, &request.snapshot, &now);
    if request.preview {
        merged.version = cloud.version;
        return Json(snapshot_with_counts(&merged)).into_response();
    }
    match save_locked_by(
        &state,
        &user_id,
        &mut merged,
        Some(&actor.author),
        Some(&actor.device),
    ) {
        Ok(_version) => Json(snapshot_with_counts(&merged)).into_response(),
        Err(error) => ApiError::internal(error).into_response(),
    }
}

/* -------------------------------------------------------------------------- */
/* Realtime vault socket: `GET /api/web/vault?token=…`                        */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
pub struct VaultQuery {
    pub token: Option<String>,
}

/// `GET /api/web/vault?token=<access token>` — JSON WebSocket.
pub async fn vault_ws_route(
    State(state): State<Arc<AppState>>,
    Query(query): Query<VaultQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let token = match query.token.as_deref().filter(|value| !value.is_empty()) {
        Some(token) => token,
        None => {
            return ApiError::new(
                StatusCode::UNAUTHORIZED,
                "missing_token",
                "an access token is required",
            )
            .into_response()
        }
    };
    if !is_access_token(token) {
        return ApiError::new(
            StatusCode::UNAUTHORIZED,
            "invalid_token",
            "the access token is not valid",
        )
        .into_response();
    }
    // Reuse the WebSocket account-token validation (the document placeholder
    // is only carried inside the returned scope and never used here).
    let scope = match authenticate_ws_token(&state, token, Some("vault")) {
        Ok(scope) => scope,
        Err(error) => return error.into_response(),
    };
    let session = match state.store.get_session(&scope.session_id) {
        Ok(Some(session)) => session,
        Ok(None) => {
            return ApiError::new(
                StatusCode::UNAUTHORIZED,
                "session_revoked",
                "the session has been revoked",
            )
            .into_response();
        }
        Err(error) => return ApiError::from(error).into_response(),
    };
    let user_id = session.user_id;
    let max = state.max_message_bytes;
    ws.max_message_size(max)
        .max_frame_size(max)
        .on_upgrade(move |socket| {
            run_vault_socket(socket, state, user_id, scope.session_id, scope.token_hash, scope.token_expires_at)
        })
}

fn socket_json(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

fn presence_socket_json(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

/// Device description for presence, resolved server-side once per connection:
/// `{name}[ · {platform}]` where `web` (or unknown) collapses to the browser
/// label.
pub fn presence_device_label(name: &str, platform: &str) -> String {
    let name = name.trim();
    let platform = platform.trim();
    let label = if name.is_empty() {
        "浏览器".to_string()
    } else {
        name.to_string()
    };
    let platform = platform.to_ascii_lowercase();
    if platform.is_empty() || platform == "web" {
        return crate::presence::clean_text(&label, crate::presence::MAX_DEVICE_CHARS);
    }
    let pretty = match platform.as_str() {
        "windows" => "Windows",
        "macos" => "macOS",
        "linux" => "Linux",
        other => other,
    };
    crate::presence::clean_text(
        &format!("{label} · {pretty}"),
        crate::presence::MAX_DEVICE_CHARS,
    )
}

/// Resolve the device label of the session bound to a vault socket.
fn vault_socket_device_label(state: &AppState, user_id: &str, session_id: &str) -> String {
    let device_id = state
        .store
        .get_session(session_id)
        .ok()
        .flatten()
        .map(|session| session.device_id);
    if let Some(device_id) = device_id {
        if let Ok(Some(device)) = state.store.get_device(user_id, &device_id) {
            return presence_device_label(&device.name, &device.platform);
        }
    }
    "浏览器".to_string()
}

/// Account display name for presence (the account email, or the user id when
/// the row is gone).
fn account_presence_name(state: &AppState, user_id: &str) -> String {
    state
        .store
        .get_user_by_id(user_id)
        .ok()
        .flatten()
        .map(|user| user.email)
        .filter(|email| !email.trim().is_empty())
        .unwrap_or_else(|| user_id.to_string())
}

fn snapshot_frame(kind: &str, snapshot: &VaultSnapshot) -> Value {
    json!({
        "type": kind,
        "version": snapshot.version,
        "snapshot": snapshot,
        // Capability markers: this server understands compact `note-text`
        // patches, `note-text-get` and block-level ops. Clients gate patch /
        // block sending on them so an older server still receives full
        // Markdown frames.
        "patches": true,
        "blockSync": true,
    })
}

async fn run_vault_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    user_id: String,
    session_id: String,
    token_hash: String,
    token_expires_at: i64,
) {
    let mut events = state.vault_events.subscribe();
    let mut presence_events = state.presence.subscribe();
    let presence_client_id = state.presence.next_client_id();
    let presence_name = account_presence_name(&state, &user_id);
    let presence_device = vault_socket_device_label(&state, &user_id, &session_id);
    let mut presence = crate::presence::PresenceSession::new(
        Arc::clone(&state.presence),
        presence_client_id,
    );
    let mut location_events = state.presence.subscribe_locations();
    let mut note_location = crate::presence::NoteLocationSession::new(
        Arc::clone(&state.presence),
        user_id.clone(),
        presence_client_id,
    );
    let (socket_id, mut close_rx) = state
        .hub
        .register_account_session(&session_id, Some(token_expires_at));
    let mut note_events = state.note_events.subscribe();

    let current = match read_snapshot(&state, &user_id) {
        Ok((snapshot, _)) => snapshot,
        Err(error) => {
            let _ = socket
                .send(socket_json(json!({"type":"error","code":"internal_error","message":error})))
                .await;
            let _ = socket.send(Message::Close(None)).await;
            state.hub.unregister_account_session(&session_id, socket_id);
            return;
        }
    };
    let mut last_version = current.version;
    remember_snapshot_note_bodies(&state, &user_id, &current);
    if socket
        .send(socket_json(snapshot_frame("snapshot", &current)))
        .await
        .is_err()
    {
        state.hub.unregister_account_session(&session_id, socket_id);
        return;
    }

    let mut policy_check = tokio::time::interval(Duration::from_millis(250));
    let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // A client that sends `{"type":"hello","patch":true}` can apply compact
    // `note-text` patches; legacy connections keep receiving full Markdown.
    // `blockSync: true` additionally enables block-level ops frames.
    let mut supports_patch = false;
    let mut supports_block_sync = false;

    'outer: loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(payload))) => {
                        if !token_still_active(&state, &token_hash) {
                            let _ = socket.send(socket_json(json!({
                                "type": "error",
                                "code": "session_revoked",
                                "message": "the session has been revoked",
                            }))).await;
                            let _ = socket.send(Message::Close(None)).await;
                            break 'outer;
                        }
                        let Ok(value) = serde_json::from_str::<Value>(payload.as_str()) else {
                            continue;
                        };
                        match value.get("type").and_then(Value::as_str) {
                            Some("hello") => {
                                supports_patch = value
                                    .get("patch")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                supports_block_sync = value
                                    .get("blockSync")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                            }
                            Some("note-blocks-get") => {
                                let note_uid = value
                                    .get("note_uid")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                if !note_uid.is_empty() {
                                    if let Ok((snapshot, _exists)) = read_snapshot(&state, &user_id) {
                                        if let Some(note) =
                                            snapshot.notes.iter().find(|note| note.uid == note_uid)
                                        {
                                            let doc = znotes_sync::block_sync::BlockDoc::parse(
                                                &note.markdown,
                                            );
                                            let blocks: Vec<Value> = doc
                                                .nodes
                                                .iter()
                                                .map(|node| {
                                                    json!({
                                                        "hash": znotes_sync::text_patch::text_fingerprint(&node.text),
                                                        "content": node.text,
                                                    })
                                                })
                                                .collect();
                                            let _ = socket
                                                .send(socket_json(json!({
                                                    "type": "note-blocks-state",
                                                    "note_uid": note_uid,
                                                    "blocks": blocks,
                                                    "updated_at": note.updated_at,
                                                    "version": snapshot.version,
                                                })))
                                                .await;
                                        } else {
                                            let _ = socket
                                                .send(socket_json(json!({
                                                    "type": "note-error",
                                                    "note_uid": note_uid,
                                                    "code": "not_found",
                                                    "message": "笔记不存在",
                                                })))
                                                .await;
                                        }
                                    }
                                }
                            }
                            Some("note-text-get") => {
                                // Lightweight resync for one note: used by a
                                // patch-capable client whose local base did not
                                // match an incoming patch. Far smaller than a
                                // whole-vault `pull` snapshot.
                                let note_uid = value
                                    .get("note_uid")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                if !note_uid.is_empty() {
                                    if let Ok((snapshot, _exists)) = read_snapshot(&state, &user_id) {
                                        if let Some(note) = snapshot.notes.iter().find(|note| note.uid == note_uid) {
                                            let _ = socket
                                                .send(socket_json(json!({
                                                    "type": "note-text-state",
                                                    "note_uid": note_uid,
                                                    "markdown": note.markdown,
                                                    "updated_at": note.updated_at,
                                                    "version": snapshot.version,
                                                })))
                                                .await;
                                        }
                                    }
                                }
                            }
                            Some("save") => {
                                let base_version = value
                                    .get("base_version")
                                    .or_else(|| value.get("baseVersion"))
                                    .and_then(Value::as_i64)
                                    .unwrap_or(-1);
                                let Ok(local) = serde_json::from_value::<VaultSnapshot>(
                                    value.get("snapshot").cloned().unwrap_or(Value::Null),
                                ) else {
                                    let _ = socket.send(socket_json(json!({
                                        "type": "error",
                                        "code": "invalid_snapshot",
                                    }))).await;
                                    continue;
                                };
                                let outcome = {
                                    let _guard = lock();
                                    match load_locked(&state, &user_id) {
                                        Ok((cloud, _exists)) => {
                                            let current_version = cloud.version;
                                            if base_version != current_version {
                                                SaveOutcome::Conflict(cloud)
                                            } else {
                                                let now = iso_now();
                                                let mut replacement = local;
                                                replacement.version = current_version;
                                                if replacement.preferences.is_none() && cloud.preferences.is_some() {
                                                    replacement.preferences = cloud.preferences.clone();
                                                }
                                                normalize(&mut replacement, &now);
                                                apply_attribution(
                                                    &state,
                                                    &user_id,
                                                    &cloud,
                                                    &mut replacement,
                                                    Some(&presence_name),
                                                    Some(&presence_device),
                                                    &now,
                                                    now_unix(),
                                                );
                                                let next = current_version.saturating_add(1);
                                                replacement.version = next;
                                                let serialized = serde_json::to_string(&replacement);
                                                let text = match &serialized {
                                                    Ok(text) => text.clone(),
                                                    Err(_error) => String::new(),
                                                };
                                                if serialized.is_err() {
                                                    SaveOutcome::Error(
                                                        serialized.err().map(|e| e.to_string()).unwrap_or_default(),
                                                    )
                                                } else {
                                                    match state.store.compare_and_put_vault_snapshot(
                                                        &user_id,
                                                        current_version,
                                                        &text,
                                                    ) {
                                                        Ok(Some(stored)) => {
                                                            replacement.version = stored;
                                                            // Project the new snapshot bodies onto
                                                            // their `note-<id>` documents before
                                                            // broadcasting, exactly like
                                                            // `save_locked`: share pages and the
                                                            // legacy `/sync` channel read those
                                                            // documents, so an unprojected save
                                                            // would let them edit stale text and
                                                            // overwrite the snapshot.
                                                            project_snapshot_docs_locked(
                                                                &state,
                                                                &user_id,
                                                                &replacement,
                                                            );
                                                            publish_changed(&state, &user_id, stored);
                                                            if let Err(error) =
                                                                crate::attachment_gc::reconcile_after_snapshot_write(
                                                                    &state,
                                                                    &user_id,
                                                                    &replacement,
                                                                    crate::store::now_unix(),
                                                                )
                                                            {
                                                                tracing::warn!(
                                                                    error = %error,
                                                                    "reconciling attachment references failed"
                                                                );
                                                            }
                                                            SaveOutcome::Saved(replacement)
                                                        }
                                                        Ok(None) => match load_locked(&state, &user_id) {
                                                            Ok((latest, _)) => SaveOutcome::Conflict(latest),
                                                            Err(error) => SaveOutcome::Error(error),
                                                        },
                                                        Err(error) => SaveOutcome::Error(error.to_string()),
                                                    }
                                                }
                                            }
                                        }
                                        Err(error) => SaveOutcome::Error(error),
                                    }
                                };
                                match outcome {
                                    SaveOutcome::Saved(snapshot) => {
                                        last_version = snapshot.version;
                                        let _ = socket.send(socket_json(json!({
                                            "type": "ack",
                                            "version": snapshot.version,
                                        }))).await;
                                    }
                                    SaveOutcome::Conflict(cloud) => {
                                        let _ = socket.send(socket_json(json!({
                                            "type": "conflict",
                                            "version": cloud.version,
                                            "snapshot": cloud,
                                        }))).await;
                                    }
                                    SaveOutcome::Error(message) => {
                                        let _ = socket.send(socket_json(json!({
                                            "type": "error",
                                            "code": "write_failed",
                                            "message": message,
                                        }))).await;
                                    }
                                }
                            }
                            Some("note-text") => {
                                let note_uid = value
                                    .get("note_uid")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_string();
                                // Block-level ops frame (blockSync clients).
                                if value.get("ops").is_some() {
                                    let req = value.get("req").cloned();
                                    let parsed = serde_json::from_value::<
                                        Vec<znotes_sync::block_sync::BlockOp>,
                                    >(value.get("ops").cloned().unwrap_or(Value::Null));
                                    let Ok(ops) = parsed else {
                                        let mut frame = json!({
                                            "type": "note-error",
                                            "note_uid": note_uid,
                                            "code": "invalid_ops",
                                            "message": "块操作格式无效",
                                        });
                                        if let Some(req) = req {
                                            frame["req"] = req;
                                        }
                                        let _ = socket.send(socket_json(frame)).await;
                                        continue;
                                    };
                                    match apply_note_block_ops(
                                        &state,
                                        &user_id,
                                        &note_uid,
                                        &ops,
                                        &presence_name,
                                        &presence_device,
                                    ) {
                                        Ok(outcome) => {
                                            let mut frame = json!({
                                                "type": "note-block-ack",
                                                "note_uid": note_uid,
                                                "results": outcome.results,
                                                "blocks": outcome.blocks,
                                                "updated_at": outcome.updated_at,
                                                "version": outcome.version,
                                            });
                                            if let Some(req) = req {
                                                frame["req"] = req;
                                            }
                                            if outcome.wrote {
                                                let _ = state.note_events.send(crate::NoteTextEvent {
                                                    user_id: user_id.clone(),
                                                    note_uid: note_uid.clone(),
                                                    patch: znotes_sync::text_patch::diff_text_patch(
                                                        &outcome.old_markdown,
                                                        &outcome.markdown,
                                                    ),
                                                    base_updated_at: outcome.old_updated_at,
                                                    block_ops: Some(outcome.applied_ops),
                                                    markdown: outcome.markdown,
                                                    updated_at: outcome.updated_at.clone(),
                                                    version: outcome.version,
                                                    origin_socket_id: socket_id,
                                                });
                                            }
                                            if socket.send(socket_json(frame)).await.is_err() {
                                                break 'outer;
                                            }
                                        }
                                        Err(message) if message == "__not_found__" => {
                                            let mut frame = json!({
                                                "type": "note-error",
                                                "note_uid": note_uid,
                                                "code": "not_found",
                                                "message": "笔记不存在",
                                            });
                                            if let Some(req) = req {
                                                frame["req"] = req;
                                            }
                                            let _ = socket.send(socket_json(frame)).await;
                                        }
                                        Err(message) if message == "__too_large__" => {
                                            let mut frame = json!({
                                                "type": "note-error",
                                                "note_uid": note_uid,
                                                "code": "too_large",
                                                "message": "笔记内容过大",
                                            });
                                            if let Some(req) = req {
                                                frame["req"] = req;
                                            }
                                            let _ = socket.send(socket_json(frame)).await;
                                        }
                                        Err(message) => {
                                            let mut frame = json!({
                                                "type": "note-error",
                                                "note_uid": note_uid,
                                                "code": "write_failed",
                                                "message": message,
                                            });
                                            if let Some(req) = req {
                                                frame["req"] = req;
                                            }
                                            let _ = socket.send(socket_json(frame)).await;
                                        }
                                    }
                                    continue;
                                }
                                let base_updated_at = value
                                    .get("base_updated_at")
                                    .and_then(Value::as_str);
                                // `req` is an optional client-chosen id echoed
                                // back on ack/conflict/error so a single-in-flight
                                // client can ignore stale replies.
                                let req = value.get("req").cloned();
                                let body = match value.get("patch") {
                                    Some(patch_raw) => serde_json::from_value::<
                                        znotes_sync::text_patch::TextPatch,
                                    >(patch_raw.clone())
                                    .ok()
                                    .map(NoteTextBody::Patch),
                                    None => Some(NoteTextBody::Full(
                                        value
                                            .get("markdown")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .to_string(),
                                    )),
                                };
                                let outcome = match body {
                                    Some(body) => apply_note_text_body(
                                        &state,
                                        &user_id,
                                        &note_uid,
                                        body,
                                        base_updated_at,
                                        &presence_name,
                                        &presence_device,
                                    ),
                                    // Malformed patch object: report the same
                                    // invalid-patch reply as an inapplicable one.
                                    None => Ok(NoteTextOutcome::BadPatch),
                                };
                                let mut fan_out: Option<crate::NoteTextEvent> = None;
                                let mut frame = match outcome {
                                    Ok(NoteTextOutcome::Ack {
                                        version,
                                        updated_at,
                                        wrote,
                                        old_markdown,
                                        old_updated_at,
                                        markdown,
                                    }) => {
                                        if wrote {
                                            fan_out = Some(crate::NoteTextEvent {
                                                user_id: user_id.clone(),
                                                note_uid: note_uid.clone(),
                                                patch: znotes_sync::text_patch::diff_text_patch(
                                                    &old_markdown,
                                                    &markdown,
                                                ),
                                                base_updated_at: old_updated_at,
                                                block_ops: None,
                                                markdown,
                                                updated_at: updated_at.clone(),
                                                version,
                                                origin_socket_id: socket_id,
                                            });
                                        }
                                        json!({
                                            "type": "note-ack",
                                            "note_uid": note_uid,
                                            "updated_at": updated_at,
                                            "version": version,
                                        })
                                    }
                                    Ok(NoteTextOutcome::Conflict {
                                        version,
                                        updated_at,
                                        markdown: server_markdown,
                                    }) => {
                                        // A patch-capable client that sent a
                                        // known base revision gets a compact
                                        // patch from that base to the current
                                        // server body; everyone else gets the
                                        // full Markdown body.
                                        let mut frame = json!({
                                            "type": "note-conflict",
                                            "note_uid": note_uid,
                                            "updated_at": updated_at,
                                            "version": version,
                                        });
                                        if supports_patch {
                                            if let Some(base_stamp) =
                                                base_updated_at.filter(|base| !base.is_empty())
                                            {
                                                if let Some(base_body) = state.recall_note_body(
                                                    &user_id,
                                                    &note_uid,
                                                    base_stamp,
                                                ) {
                                                    if let Some(patch) =
                                                        znotes_sync::text_patch::diff_text_patch(
                                                            &base_body,
                                                            &server_markdown,
                                                        )
                                                    {
                                                        frame["patch"] = json!(patch);
                                                        frame["base_updated_at"] = json!(base_stamp);
                                                    }
                                                }
                                            }
                                        }
                                        if frame.get("patch").is_none() {
                                            frame["markdown"] = json!(server_markdown);
                                        }
                                        frame
                                    }
                                    Ok(NoteTextOutcome::BadPatch) => json!({
                                        "type": "note-error",
                                        "note_uid": note_uid,
                                        "code": "invalid_patch",
                                        "message": "文本补丁无效，请重新发送完整内容",
                                    }),
                                    Ok(NoteTextOutcome::NotFound) => json!({
                                        "type": "note-error",
                                        "note_uid": note_uid,
                                        "code": "not_found",
                                        "message": "笔记不存在",
                                    }),
                                    Ok(NoteTextOutcome::TooLarge) => json!({
                                        "type": "note-error",
                                        "note_uid": note_uid,
                                        "code": "too_large",
                                        "message": "笔记内容过大",
                                    }),
                                    Err(message) => json!({
                                        "type": "note-error",
                                        "note_uid": note_uid,
                                        "code": "write_failed",
                                        "message": message,
                                    }),
                                };
                                if let Some(req) = req {
                                    frame["req"] = req;
                                }
                                if let Some(event) = fan_out {
                                    // Compact fan-out to this account's other
                                    // vault sockets (a patch for clients that
                                    // announced support, full Markdown for
                                    // legacy ones); the sender is skipped via
                                    // `origin_socket_id`.
                                    let _ = state.note_events.send(event);
                                }
                                if socket.send(socket_json(frame)).await.is_err() {
                                    break 'outer;
                                }
                            }
                            Some("pull") => {
                                if let Ok((snapshot, _)) = read_snapshot(&state, &user_id) {
                                    remember_snapshot_note_bodies(&state, &user_id, &snapshot);
                                    last_version = snapshot.version;
                                    let _ = socket
                                        .send(socket_json(snapshot_frame("snapshot", &snapshot)))
                                        .await;
                                }
                            }
                            Some("presence") => {
                                let input = crate::presence::parse_presence(&value);
                                let note_uid = match input.note_uid {
                                    Some(uid) => uid,
                                    None => continue,
                                };
                                let room = crate::presence::account_room(&user_id, &note_uid);
                                let entered = presence.enter_room(room.clone());
                                let snapshot = state.presence.join(
                                    &room,
                                    &note_uid,
                                    presence_client_id,
                                    presence_name.clone(),
                                    presence_device.clone(),
                                    input.cursor,
                                    input.section,
                                    crate::presence::now_ms(),
                                );
                                presence.mark_joined();
                                // The snapshot (other peers) is only sent when
                                // this connection first enters the room; later
                                // presence messages are refreshes/cursor moves.
                                if entered
                                    && socket.send(presence_socket_json(snapshot)).await.is_err()
                                {
                                    break 'outer;
                                }
                            }
                            Some("presence-leave") => {
                                presence.leave();
                            }
                            Some("note-location") => {
                                // Account-wide "which note is this device
                                // viewing" presence for the explorer markers.
                                // Only watchers (connections that sent this
                                // frame) receive the fan-out below.
                                let note_uid = crate::presence::parse_note_location(&value);
                                let (snapshot, first) = note_location.report(
                                    note_uid,
                                    presence_name.clone(),
                                    presence_device.clone(),
                                    crate::presence::now_ms(),
                                );
                                if first
                                    && socket.send(socket_json(snapshot)).await.is_err()
                                {
                                    break 'outer;
                                }
                            }
                            Some("note-location-leave") => {
                                note_location.leave();
                            }
                            Some("ping") => {
                                let _ = socket.send(socket_json(json!({"type": "pong"}))).await;
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break 'outer,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break 'outer,
                }
            }
            event = events.recv() => {
                match event {
                    Ok(VaultChanged { user_id: changed_user, version }) if changed_user == user_id => {
                        if let Ok((snapshot, _exists)) = read_snapshot(&state, &user_id) {
                            if snapshot.version >= last_version || version >= last_version {
                                last_version = snapshot.version;
                                if socket
                                    .send(socket_json(snapshot_frame("update", &snapshot)))
                                    .await
                                    .is_err()
                                {
                                    break 'outer;
                                }
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // A slow reader missed events: resynchronise with the
                        // current snapshot instead of stalling.
                        if let Ok((snapshot, _exists)) = read_snapshot(&state, &user_id) {
                            last_version = snapshot.version;
                            if socket
                                .send(socket_json(snapshot_frame("update", &snapshot)))
                                .await
                                .is_err()
                            {
                                break 'outer;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break 'outer,
                }
            }
            note_event = note_events.recv() => {
                match note_event {
                    Ok(event) if event.user_id == user_id && event.origin_socket_id != socket_id => {
                        // Block-sync clients get only the changed blocks/cells;
                        // patch-capable clients get the compact splice; legacy
                        // clients keep the full-body frame.
                        let frame = if supports_block_sync && event.block_ops.is_some() {
                            json!({
                                "type": "note-block-ops",
                                "note_uid": event.note_uid,
                                "ops": event.block_ops.as_ref().unwrap(),
                                "updated_at": event.updated_at,
                                "version": event.version,
                            })
                        } else {
                            match (supports_patch, &event.patch) {
                                (true, Some(patch)) => json!({
                                    "type": "note-text",
                                    "note_uid": event.note_uid,
                                    "patch": patch,
                                    "base_updated_at": event.base_updated_at,
                                    "updated_at": event.updated_at,
                                    "version": event.version,
                                }),
                                _ => json!({
                                    "type": "note-text",
                                    "note_uid": event.note_uid,
                                    "markdown": event.markdown,
                                    "updated_at": event.updated_at,
                                    "version": event.version,
                                }),
                            }
                        };
                        if socket.send(socket_json(frame)).await.is_err() {
                            break 'outer;
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break 'outer,
                }
            }
            presence_event = presence_events.recv() => {
                match presence_event {
                    Ok(event) => {
                        if event.origin != presence_client_id
                            && presence.room() == Some(event.room.as_str())
                            && socket.send(presence_socket_json(event.payload)).await.is_err()
                        {
                            break 'outer;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break 'outer,
                }
            }
            location_event = location_events.recv() => {
                match location_event {
                    Ok(event) => {
                        if note_location.is_active()
                            && event.user_id == user_id
                            && event.origin != presence_client_id
                            && socket.send(socket_json(event.payload)).await.is_err()
                        {
                            break 'outer;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break 'outer,
                }
            }
            notice = close_rx.recv() => {
                let _ = notice;
                let _ = socket.send(socket_json(json!({
                    "type": "error",
                    "code": "session_revoked",
                    "message": "the session has been revoked",
                }))).await;
                let _ = socket.send(Message::Close(None)).await;
                break 'outer;
            }
            _ = policy_check.tick() => {
                if !token_still_active(&state, &token_hash) {
                    let _ = socket.send(socket_json(json!({
                        "type": "error",
                        "code": "session_revoked",
                        "message": "the session has been revoked",
                    }))).await;
                    let _ = socket.send(Message::Close(None)).await;
                    break 'outer;
                }
            }
            _ = heartbeat.tick() => {
                if socket.send(socket_json(json!({"type": "ping"}))).await.is_err() {
                    break 'outer;
                }
            }
        }
    }

    state.hub.unregister_account_session(&session_id, socket_id);
}

enum SaveOutcome {
    Saved(VaultSnapshot),
    Conflict(VaultSnapshot),
    Error(String),
}

fn token_still_active(state: &AppState, token_hash: &str) -> bool {
    matches!(
        check_live_token(&state.store, token_hash, now_unix()),
        Ok(LiveTokenCheck::Active)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(uid: &str, updated_at: &str, markdown: &str) -> VaultNote {
        VaultNote {
            uid: uid.to_string(),
            parent_uid: Some("f-1".to_string()),
            title: uid.to_string(),
            note_type: "text".to_string(),
            updated_at: updated_at.to_string(),
            created_at: "2026-01-01T00:00:00.000Z".to_string(),
            markdown: markdown.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn merge_prefers_newer_stamp_and_adopts_orphans() {
        let cloud = VaultSnapshot {
            version: 3,
            folders: vec![VaultFolder {
                uid: "f-1".into(),
                title: "默认".into(),
                ..Default::default()
            }],
            notes: vec![note("n-1", "2026-01-02T00:00:00.000Z", "cloud")],
            preferences: None,
        };
        let local = VaultSnapshot {
            version: 1,
            folders: vec![],
            notes: vec![
                note("n-1", "2026-01-01T00:00:00.000Z", "stale"),
                note("n-2", "2026-01-03T00:00:00.000Z", "local-only"),
                VaultNote {
                    uid: "n-3".into(),
                    parent_uid: None,
                    title: "orphan".into(),
                    updated_at: "2026-01-04T00:00:00.000Z".into(),
                    markdown: "x".into(),
                    ..Default::default()
                },
            ],
            preferences: None,
        };
        let merged = merge_snapshots(&cloud, &local, "2026-01-05T00:00:00.000Z");
        assert_eq!(merged.version, 3);
        assert_eq!(merged.folders.len(), 1);
        assert_eq!(merged.notes.len(), 3);
        let n1 = merged.notes.iter().find(|n| n.uid == "n-1").unwrap();
        assert_eq!(n1.markdown, "cloud");
        let n2 = merged.notes.iter().find(|n| n.uid == "n-2").unwrap();
        assert_eq!(n2.markdown, "local-only");
        let n3 = merged.notes.iter().find(|n| n.uid == "n-3").unwrap();
        assert_eq!(n3.parent_uid.as_deref(), Some("f-1"));
    }

    #[test]
    fn note_text_apply_acks_writes_conflicts_and_rejects_oversized_or_unknown() {
        let store = Arc::new(crate::store::Store::open_in_memory().unwrap());
        store
            .create_user("u1", "u1@example.com", "hash", 1)
            .unwrap();
        let state = crate::AppState::new(Arc::clone(&store), None, 4096);
        // Seed a snapshot through the same lock the socket uses (no broadcast).
        let mut snapshot = VaultSnapshot {
            version: 0,
            folders: vec![VaultFolder {
                uid: "f-default".into(),
                parent_uid: None,
                title: "默认".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                ..Default::default()
            }],
            notes: vec![VaultNote {
                uid: "n-1".into(),
                parent_uid: Some("f-default".into()),
                title: "自定义标题".into(),
                note_type: "text".into(),
                created_at: "2026-01-01T00:00:00.000Z".into(),
                updated_at: "2026-01-01T00:00:00.000Z".into(),
                markdown: "旧".into(),
                ..Default::default()
            }],
            preferences: None,
        };
        crate::vault::save_locked(&state, "u1", &mut snapshot).unwrap();

        // Correct base updated_at: writes, bumps version, keeps the custom title.
        let outcome = apply_note_text(&state, "u1", "n-1", "新正文", Some("2026-01-01T00:00:00.000Z"), "u1@example.com", "浏览器").unwrap();
        let (version, updated_at) = match outcome {
            NoteTextOutcome::Ack { version, updated_at, wrote, .. } => {
                assert!(wrote);
                (version, updated_at)
            }
            _ => panic!("expected ack"),
        };
        assert_eq!(version, 2);
        assert_ne!(updated_at, "2026-01-01T00:00:00.000Z");
        let (after, _) = read_snapshot(&state, "u1").unwrap();
        assert_eq!(after.notes[0].markdown, "新正文");
        assert_eq!(after.notes[0].title, "自定义标题");
        assert_eq!(after.notes[0].updated_at, updated_at);

        // Identical body: ack with the current revision, no write.
        match apply_note_text(&state, "u1", "n-1", "新正文", None, "u1@example.com", "浏览器").unwrap() {
            NoteTextOutcome::Ack { version, updated_at: at, wrote, .. } => {
                assert_eq!(version, 2);
                assert_eq!(at, updated_at);
                assert!(!wrote);
            }
            _ => panic!("expected echo ack"),
        }

        // Stale base: conflict carrying the server body, no write.
        match apply_note_text(&state, "u1", "n-1", "旧冲突", Some("2026-01-01T00:00:00.000Z"), "u1@example.com", "浏览器").unwrap() {
            NoteTextOutcome::Conflict { version, updated_at: at, markdown } => {
                assert_eq!(version, 2);
                assert_eq!(at, updated_at);
                assert_eq!(markdown, "新正文");
            }
            _ => panic!("expected conflict"),
        }

        // Unknown uid and oversized body.
        assert!(matches!(
            apply_note_text(&state, "u1", "n-missing", "x", None, "u1@example.com", "浏览器").unwrap(),
            NoteTextOutcome::NotFound
        ));
        assert!(matches!(
            apply_note_text(&state, "u1", "n-1", &"x".repeat(4097), None, "u1@example.com", "浏览器").unwrap(),
            NoteTextOutcome::TooLarge
        ));
        let (unchanged, _) = read_snapshot(&state, "u1").unwrap();
        assert_eq!(unchanged.version, 2);
        assert_eq!(unchanged.notes[0].markdown, "新正文");
    }
}
