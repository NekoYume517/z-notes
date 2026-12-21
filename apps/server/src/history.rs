//! Note revision history and block-level attribution.
//!
//! Every accepted body change of a snapshot note records a version row
//! (`note_versions`) and refreshes the note's block attribution map:
//!
//! * [`markdown_blocks`] splits a Markdown body into top-level blocks (blank
//!   lines outside code fences separate blocks).
//! * [`block_hash`] fingerprints a block (`SHA-256`, first 16 hex chars).
//! * [`update_attribution`] keeps the attribution of blocks whose hash is
//!   unchanged and attributes new/changed blocks to the current author and
//!   device.
//! * [`record_version_if_changed`] stores a version, collapsing consecutive
//!   edits by the same author and device within
//!   [`VERSION_MERGE_WINDOW_SECS`] into one row, and prunes to the newest
//!   [`MAX_NOTE_VERSIONS`] versions.
//!
//! HTTP endpoints (account bearer token only, scoped to the token's account):
//!
//! * `GET /api/vault/notes/{note_uid}/history` — version list + attribution.
//! * `GET /api/vault/notes/{note_uid}/versions/{version_id}` — full body.
//! * `POST /api/vault/notes/{note_uid}/rollback` — restore an old version as a
//!   new revision and broadcast it over the realtime channels.

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::auth::{authenticate, AuthContext};
use crate::store::{now_unix, StoreError};
use crate::vault::{
    load_locked, lock, next_stamp, presence_device_label, save_note_text_locked,
};
use crate::web::iso_from_unix_ms;
use crate::{ApiError, AppState, NoteTextEvent};

/// Consecutive edits by the same author/device within this window merge into
/// the latest version row instead of creating a new one.
pub const VERSION_MERGE_WINDOW_SECS: i64 = 120;
/// How many versions are kept per note.
pub const MAX_NOTE_VERSIONS: usize = 50;

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

/// Split a Markdown body into top-level blocks.
///
/// Scans line by line, tracking ``` / ~~~ code fences (blank lines inside a
/// fence never split). Outside a fence a blank line ends the current block.
/// Returns trimmed non-empty block texts with their inner line breaks kept.
pub fn markdown_blocks(markdown: &str) -> Vec<String> {
    let mut blocks: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut fence: Option<char> = None;

    fn fence_marker(line: &str) -> Option<char> {
        let trimmed = line.trim_start();
        let first = trimmed.chars().next()?;
        if first != '`' && first != '~' {
            return None;
        }
        let count = trimmed.chars().take_while(|c| *c == first).count();
        (count >= 3).then_some(first)
    }

    for line in markdown.lines() {
        match fence {
            Some(marker) => {
                current.push(line);
                if fence_marker(line) == Some(marker) {
                    fence = None;
                }
            }
            None => {
                if let Some(marker) = fence_marker(line) {
                    fence = Some(marker);
                    current.push(line);
                } else if line.trim().is_empty() {
                    if !current.is_empty() {
                        let block = current.join("\n");
                        let block = block.trim();
                        if !block.is_empty() {
                            blocks.push(block.to_string());
                        }
                        current.clear();
                    }
                } else {
                    current.push(line);
                }
            }
        }
    }
    if !current.is_empty() {
        let block = current.join("\n");
        let block = block.trim();
        if !block.is_empty() {
            blocks.push(block.to_string());
        }
    }
    blocks
}

/// Fingerprint of one block: first 16 hex chars of the SHA-256 of its trimmed
/// text.
pub fn block_hash(block: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(block.trim().as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest[..16].to_string()
}

/// Refresh a note's block attribution for `new_markdown`.
///
/// Blocks whose hash exists in `old_attr` keep their previous attribution;
/// new/changed blocks are attributed to `author` / `device` at `now_iso`.
/// Only hashes present in the new document are kept.
pub fn update_attribution(
    _old_markdown: &str,
    old_attr: &Map<String, Value>,
    new_markdown: &str,
    author: &str,
    device: &str,
    now_iso: &str,
) -> Map<String, Value> {
    let mut out = Map::new();
    for block in markdown_blocks(new_markdown) {
        let hash = block_hash(&block);
        if out.contains_key(&hash) {
            continue;
        }
        let entry = match old_attr.get(&hash) {
            Some(existing @ Value::Object(_)) => existing.clone(),
            _ => json!({
                "author": author,
                "device": device,
                "updated_at": now_iso,
            }),
        };
        out.insert(hash, entry);
    }
    out
}

/// Collapse whitespace runs (including line breaks) to single spaces and take
/// at most `limit` characters.
fn preview(text: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut pending_space = false;
    for c in text.chars() {
        if c.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
            continue;
        }
        if pending_space {
            if count >= limit {
                break;
            }
            out.push(' ');
            count += 1;
            pending_space = false;
        }
        if count >= limit {
            break;
        }
        out.push(c);
        count += 1;
    }
    out
}

/* -------------------------------------------------------------------------- */
/* Identity helpers                                                           */
/* -------------------------------------------------------------------------- */

/// Who made an edit: the account email and the server-resolved device label.
#[derive(Debug, Clone)]
pub struct Actor {
    pub author: String,
    pub device: String,
}

/// Account display name (email, falling back to the user id).
pub fn account_author(state: &AppState, user_id: &str) -> String {
    state
        .store
        .get_user_by_id(user_id)
        .ok()
        .flatten()
        .map(|user| user.email)
        .filter(|email| !email.trim().is_empty())
        .unwrap_or_else(|| user_id.to_string())
}

/// Device label for a device id (falls back to「浏览器」).
pub fn device_label_for_device(state: &AppState, user_id: &str, device_id: &str) -> String {
    state
        .store
        .get_device(user_id, device_id)
        .ok()
        .flatten()
        .map(|device| presence_device_label(&device.name, &device.platform))
        .unwrap_or_else(|| "浏览器".to_string())
}

/// Device label for a session id (falls back to「浏览器」).
pub fn device_label_for_session(state: &AppState, user_id: &str, session_id: &str) -> String {
    let device_id = state
        .store
        .get_session(session_id)
        .ok()
        .flatten()
        .map(|session| session.device_id);
    match device_id {
        Some(device_id) => device_label_for_device(state, user_id, &device_id),
        None => "浏览器".to_string(),
    }
}

/// Resolve the acting identity of an authenticated HTTP/RPC request.
pub fn actor_for_context(state: &AppState, context: &AuthContext) -> Actor {
    Actor {
        author: account_author(state, &context.user_id),
        device: device_label_for_device(state, &context.user_id, &context.device_id),
    }
}

/* -------------------------------------------------------------------------- */
/* Version recording                                                          */
/* -------------------------------------------------------------------------- */

/// Record a version when the body changed.
///
/// The note's first recorded version (its baseline, e.g. the body from the
/// first whole-vault upload) is never overwritten: while only one version
/// exists a new row is always inserted, even when the author, device and
/// merge window would otherwise allow merging. Once at least two versions
/// exist, a change by the same `author` and `device` within
/// [`VERSION_MERGE_WINDOW_SECS`] seconds of the latest version updates that
/// latest row in place (same id); otherwise a new row is inserted. The note's
/// history is then pruned to [`MAX_NOTE_VERSIONS`].
#[allow(clippy::too_many_arguments)]
pub fn record_version_if_changed(
    state: &AppState,
    user_id: &str,
    note_uid: &str,
    old_markdown: &str,
    new_markdown: &str,
    author: &str,
    device: &str,
    now_secs: i64,
) -> Result<(), StoreError> {
    if old_markdown == new_markdown {
        return Ok(());
    }
    // One metadata-only query: loading the two newest bodies just to compare
    // author/device/time would copy the whole note on every realtime frame.
    let latest = state.store.latest_note_version_meta(user_id, note_uid)?;
    let existing = latest.as_ref().map(|meta| meta.count).unwrap_or(0);
    if let Some(meta) = &latest {
        let elapsed = now_secs.saturating_sub(meta.created_at);
        if meta.count >= 2
            && meta.author == author
            && meta.device == device
            && elapsed <= VERSION_MERGE_WINDOW_SECS
        {
            state.store.update_note_version(
                user_id,
                note_uid,
                &meta.id,
                new_markdown,
                now_secs,
            )?;
            // Updating the newest row does not change the row count; only a
            // legacy over-limit note needs a prune here.
            if meta.count > MAX_NOTE_VERSIONS {
                state
                    .store
                    .prune_note_versions(user_id, note_uid, MAX_NOTE_VERSIONS)?;
            }
            return Ok(());
        }
    }
    state
        .store
        .insert_note_version(user_id, note_uid, new_markdown, author, device, now_secs)?;
    if existing >= MAX_NOTE_VERSIONS {
        state
            .store
            .prune_note_versions(user_id, note_uid, MAX_NOTE_VERSIONS)?;
    }
    Ok(())
}

/// Insert a version unconditionally (never merges with the previous row).
#[allow(clippy::too_many_arguments)]
pub fn record_version_forced(
    state: &AppState,
    user_id: &str,
    note_uid: &str,
    markdown: &str,
    author: &str,
    device: &str,
    now_secs: i64,
) -> Result<(), StoreError> {
    state
        .store
        .insert_note_version(user_id, note_uid, markdown, author, device, now_secs)?;
    state
        .store
        .prune_note_versions(user_id, note_uid, MAX_NOTE_VERSIONS)?;
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* HTTP endpoints                                                             */
/* -------------------------------------------------------------------------- */

fn note_not_found() -> Response {
    ApiError::not_found("not_found", "这条笔记不存在").into_response()
}

fn version_not_found() -> Response {
    ApiError::not_found("not_found", "这个版本不存在").into_response()
}

fn iso_from_secs(secs: i64) -> String {
    iso_from_unix_ms(secs.saturating_mul(1000))
}

/// `GET /api/vault/notes/{note_uid}/history`
pub async fn note_history(
    State(state): State<std::sync::Arc<AppState>>,
    Path(note_uid): Path<String>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    let user_id = context.user_id.as_str();
    let actor = actor_for_context(&state, &context);
    let _guard = lock();
    let (snapshot, _exists) = match load_locked(&state, user_id) {
        Ok(value) => value,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(note) = snapshot.notes.iter().find(|note| note.uid == note_uid) else {
        return note_not_found();
    };

    let now_secs = now_unix();
    let mut versions = match state
        .store
        .list_note_versions(user_id, &note_uid, MAX_NOTE_VERSIONS)
    {
        Ok(versions) => versions,
        Err(error) => return ApiError::from(error).into_response(),
    };
    if versions.is_empty() {
        // Older notes predate history recording: seed one version from the
        // current body so the list is never empty.
        if let Err(error) = record_version_forced(
            &state,
            user_id,
            &note_uid,
            &note.markdown,
            &actor.author,
            &actor.device,
            now_secs,
        ) {
            return ApiError::from(error).into_response();
        }
        versions = match state
            .store
            .list_note_versions(user_id, &note_uid, MAX_NOTE_VERSIONS)
        {
            Ok(versions) => versions,
            Err(error) => return ApiError::from(error).into_response(),
        };
    }

    let current_index = versions
        .iter()
        .position(|version| version.markdown == note.markdown)
        .unwrap_or(0);
    let version_rows: Vec<Value> = versions
        .iter()
        .enumerate()
        .map(|(index, version)| {
            let chars = version.markdown.chars().count().min(u32::MAX as usize) as u32;
            json!({
                "id": version.id,
                "created_at": iso_from_secs(version.created_at),
                "author": version.author,
                "device": version.device,
                "chars": chars,
                "preview": preview(&version.markdown, 120),
                "current": index == current_index,
            })
        })
        .collect();

    let attribution_rows: Vec<Value> = markdown_blocks(&note.markdown)
        .iter()
        .map(|block| {
            let hash = block_hash(block);
            let entry = note.attribution.get(&hash).and_then(Value::as_object);
            let author = entry
                .and_then(|entry| entry.get("author"))
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .unwrap_or("未知");
            let device = entry
                .and_then(|entry| entry.get("device"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let updated_at = entry
                .and_then(|entry| entry.get("updated_at"))
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or(note.updated_at.as_str());
            json!({
                "hash": hash,
                "preview": preview(block, 80),
                "author": author,
                "device": device,
                "updated_at": updated_at,
            })
        })
        .collect();

    Json(json!({
        "versions": version_rows,
        "attribution": attribution_rows,
    }))
    .into_response()
}

/// `GET /api/vault/notes/{note_uid}/versions/{version_id}`
pub async fn note_version(
    State(state): State<std::sync::Arc<AppState>>,
    Path((note_uid, version_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    let user_id = context.user_id.as_str();
    let _guard = lock();
    let (snapshot, _exists) = match load_locked(&state, user_id) {
        Ok(value) => value,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if !snapshot.notes.iter().any(|note| note.uid == note_uid) {
        return note_not_found();
    }
    let version = match state.store.get_note_version(user_id, &note_uid, &version_id) {
        Ok(Some(version)) => version,
        Ok(None) => return version_not_found(),
        Err(error) => return ApiError::from(error).into_response(),
    };
    Json(json!({
        "id": version.id,
        "created_at": iso_from_secs(version.created_at),
        "author": version.author,
        "device": version.device,
        "markdown": version.markdown,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct RollbackRequest {
    #[serde(default)]
    pub version_id: String,
}

/// `POST /api/vault/notes/{note_uid}/rollback`
pub async fn rollback_note(
    State(state): State<std::sync::Arc<AppState>>,
    Path(note_uid): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    let request: RollbackRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(error) => {
            return ApiError::bad_request("invalid_request", format!("invalid rollback body: {error}"))
                .into_response()
        }
    };
    if request.version_id.trim().is_empty() {
        return ApiError::bad_request("invalid_request", "version_id is required").into_response();
    }
    let user_id = context.user_id.as_str();
    let actor = actor_for_context(&state, &context);
    let _guard = lock();
    let (mut snapshot, _exists) = match load_locked(&state, user_id) {
        Ok(value) => value,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let Some(index) = snapshot.notes.iter().position(|note| note.uid == note_uid) else {
        return note_not_found();
    };
    let version = match state
        .store
        .get_note_version(user_id, &note_uid, request.version_id.trim())
    {
        Ok(Some(version)) => version,
        Ok(None) => return version_not_found(),
        Err(error) => return ApiError::from(error).into_response(),
    };

    let now_iso = crate::vault::iso_now();
    let now_secs = now_unix();
    let (old_markdown, old_updated_at, markdown, updated_at, title) = {
        let note = &mut snapshot.notes[index];
        let old_markdown = note.markdown.clone();
        let old_updated_at = note.updated_at.clone();
        let old_attr = note.attribution.clone();
        note.markdown = version.markdown.clone();
        note.updated_at = next_stamp(&note.updated_at);
        note.attribution = update_attribution(
            &old_markdown,
            &old_attr,
            &version.markdown,
            &actor.author,
            &actor.device,
            &now_iso,
        );
        (
            old_markdown,
            old_updated_at,
            note.markdown.clone(),
            note.updated_at.clone(),
            note.title.clone(),
        )
    };

    // Rollback can add or remove `assets/` references, so reconcile like a
    // full snapshot write (it is rare).
    let version_no = match save_note_text_locked(&state, user_id, &mut snapshot, &note_uid, true) {
        Ok(version_no) => version_no,
        Err(error) => return ApiError::internal(error).into_response(),
    };
    if let Err(error) = record_version_forced(
        &state,
        user_id,
        &note_uid,
        &markdown,
        &actor.author,
        &actor.device,
        now_secs,
    ) {
        return ApiError::from(error).into_response();
    }
    state.remember_note_body(user_id, &note_uid, &old_updated_at, &old_markdown);
    state.remember_note_body(user_id, &note_uid, &updated_at, &markdown);
    // Broadcast to every open vault socket of the account. Socket ids start
    // at 0, so `u64::MAX` (never assigned to a real socket) marks "no
    // originating socket": every connection, including the caller's, receives
    // the restored body. The projected `note-<id>` document notifies
    // `/api/web/sync` (share pages) through `doc_events`.
    let old_blocks = znotes_sync::block_sync::BlockDoc::parse(&old_markdown).texts();
    let new_blocks = znotes_sync::block_sync::BlockDoc::parse(&markdown).texts();
    let _ = state.note_events.send(NoteTextEvent {
        user_id: user_id.to_string(),
        note_uid: note_uid.clone(),
        patch: znotes_sync::text_patch::diff_text_patch(&old_markdown, &markdown),
        base_updated_at: old_updated_at,
        block_ops: Some(znotes_sync::block_sync::diff_blocks(&old_blocks, &new_blocks)),
        markdown: markdown.clone(),
        updated_at: updated_at.clone(),
        version: version_no,
        origin_socket_id: u64::MAX,
    });
    Json(json!({
        "version": version_no,
        "updated_at": updated_at,
        "markdown": markdown,
        "title": title,
    }))
    .into_response()
}
