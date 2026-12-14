//! Browser client bridge (N70).
//!
//! The Windows desktop app is a webview around the same frontend bundle this
//! server serves. Rather than maintain a second UI, the browser build reuses the
//! desktop's Svelte application and swaps only the Tauri IPC transport for this
//! module's HTTP bridge:
//!
//! * `POST /api/web/rpc/{command}` — the generated IPC command surface, one
//!   JSON command per call, authenticated with the account access token. The
//!   note model is the server's own `yrs` document store: a note
//!   `note-<id>` holds its Markdown in the canonical text field, exactly where
//!   the desktop sync supervisor puts it, so a browser save and a desktop save
//!   are the same CRDT edit and converge through the native `/sync` socket.
//! * `GET /api/web/sync` — a small JSON WebSocket over the same documents for
//!   live refresh between open browser tabs (and desktop clients).
//! * `GET /api/web/share` + `POST /api/web/share/update` — anonymous share
//!   access using the existing share tokens and their read/write permission.
//! * `GET /api/shared/doc` with `Accept: text/html` and `GET /share` — the
//!   browser view of a share link. Non-HTML callers still receive the raw CRDT
//!   snapshot from [`crate::share::get_shared_doc`], so the desktop and API
//!   contracts are untouched.
//!
//! The browser has no local SQLite vault, so the note catalogue lives in one
//! server-side CRDT document per account (`vault:<user_id>`) that records note
//! ids, titles and versions. It is maintained automatically whenever a
//! `note-<id>` document is written — by the browser bridge *or* by the desktop
//! sync path — which is what makes notes created on the desktop show up in the
//! browser list without a second sync protocol.
//!
//! Cached plaintext lives in the browser (IndexedDB) only; the server never
//! receives an encryption key. This is the same protection level as the native
//! sync documents, which already carry Markdown.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, Request as HttpRequest, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Json;
use axum::Router;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower_http::services::{ServeDir, ServeFile};

use crate::auth::{authenticate, AuthContext};
use crate::share::{AuthFailure, SharedQuery};
use crate::store::{now_unix, Permission, ShareRecord};
use crate::{ApiError, AppError, AppState, DocChanged};

/// Serve `dir` as a single-page application. Unknown paths fall back to
/// `index.html`, so `/share?token=…` and the root both open the app.
///
/// Cache policy (N70): fingerprinted build assets (`/assets/*`) are immutable and
/// cached for a year; the HTML shell, the service worker and anything else are
/// `no-cache`, so a redeploy — and a service-worker update — is picked up on the
/// next navigation. This only wraps the static fallback, so API and share routes
/// keep their own headers. `ServeDir`/`ServeFile` already emit `Content-Type`,
/// `Content-Length` and `Last-Modified`; the middleware adds a matching `ETag`
/// and answers `If-None-Match` with `304`.
pub fn static_service(dir: PathBuf) -> Router {
    let index = dir.join("index.html");
    let serve = ServeDir::new(dir)
        .append_index_html_on_directories(true)
        .fallback(ServeFile::new(index));
    Router::new()
        .fallback_service(serve)
        .layer(middleware::from_fn(static_cache_headers))
}

/// Attach `Cache-Control` (and an `ETag`) to a static response based on its
/// path, and honour `If-None-Match` with a `304 Not Modified`.
async fn static_cache_headers(request: HttpRequest, next: Next) -> Response {
    let path = request.uri().path().to_owned();
    let method = request.method().clone();
    let if_none_match = request
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut response = next.run(request).await;

    let cache = if path.starts_with("/assets/") {
        HeaderValue::from_static("public, max-age=31536000, immutable")
    } else {
        // index.html, the SPA fallback and the service worker must revalidate so
        // a redeploy (and a worker update) is picked up on the next navigation.
        HeaderValue::from_static("no-cache")
    };
    response.headers_mut().insert(header::CACHE_CONTROL, cache);

    if response.status() == StatusCode::OK {
        // A weak validator from the file's own modified time and size; it changes
        // exactly when the bytes do, so revalidation is cheap and correct.
        let etag = {
            let modified = response
                .headers()
                .get(header::LAST_MODIFIED)
                .and_then(|value| value.to_str().ok());
            let length = response
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok());
            match (modified, length) {
                (Some(modified), Some(length)) => Some(format!("W/\"{modified}-{length}\"")),
                _ => None,
            }
        };
        if let Some(etag) = etag {
            let matched = if_none_match.as_deref() == Some(etag.as_str());
            if let Ok(value) = HeaderValue::from_str(&etag) {
                response.headers_mut().insert(header::ETAG, value);
            }
            if matched && method == axum::http::Method::GET {
                let mut not_modified = Response::new(Body::empty());
                *not_modified.status_mut() = StatusCode::NOT_MODIFIED;
                for name in [header::CACHE_CONTROL, header::ETAG, header::LAST_MODIFIED] {
                    if let Some(value) = response.headers().get(&name) {
                        not_modified.headers_mut().insert(name, value.clone());
                    }
                }
                return not_modified;
            }
        }
    }
    response
}

/* -------------------------------------------------------------------------- */
/* Vault catalogue                                                            */
/* -------------------------------------------------------------------------- */

/// The manifest document holding one account's note catalogue.
pub(crate) fn manifest_doc_id(user_id: &str) -> String {
    format!("vault:{user_id}")
}

/// One catalogue row. `version` is the opaque stamp the editor sends back as
/// `expectedMtime`; it changes on every save so a stale editor conflicts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ManifestEntry {
    #[serde(default)]
    pub parent_id: i64,
    #[serde(default)]
    pub note_type: String,
    #[serde(default)]
    pub sort: Option<i64>,
    pub id: u64,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub version: String,
    /// Monotonic per-note revision. Bumped on every accepted body change, so the
    /// opaque version stamp advances even when two writes land inside the same
    /// second (or millisecond). A stale editor therefore conflicts reliably
    /// instead of silently overwriting newer content.
    #[serde(default)]
    pub seq: u64,
    /// SHA-256 of the last stored body. This lets the post-write hook tell a
    /// genuine edit apart from the transport echo of a save it already recorded,
    /// without depending on timestamp resolution.
    #[serde(default)]
    pub body_hash: String,
}

impl ManifestEntry {
    pub(crate) fn version_or_default(&self) -> String {
        if self.version.is_empty() {
            iso_from_unix_ms(self.updated_at.saturating_mul(1000))
        } else {
            self.version.clone()
        }
    }
}

// Folder ids are negative to keep them disjoint from CRDT note ids.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct WebFolder {
    id: i64,
    title: String,
    parent_id: i64,
    sort: i64,
    created_at: i64,
}

impl WebFolder {
    fn view(&self) -> Value {
        let time = iso_from_unix_ms(self.created_at.saturating_mul(1000));
        json!({
            "id": self.id, "uid": format!("web-folder-{}", self.id),
            "parent_id": self.parent_id, "node_type": "folder", "title": self.title,
            "icon": null, "sort": self.sort, "created_at": time, "updated_at": time,
            "deleted": false
        })
    }
}

/// The whole catalogue.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct VaultManifest {
    #[serde(default)]
    folders: Vec<WebFolder>,
    #[serde(default)]
    last_folder: i64,
    #[serde(default)]
    pub next_id: u64,
    #[serde(default)]
    pub notes: Vec<ManifestEntry>,
}

impl VaultManifest {
    fn validate_parent(&self, mut parent: i64, moving: Option<i64>) -> Result<(), RpcError> {
        for _ in 0..=self.folders.len() {
            if parent == 0 { return Ok(()); }
            if Some(parent) == moving { break; }
            parent = self.folders.iter().find(|f| f.id == parent)
                .ok_or_else(|| RpcError::invalid("上级必须是文件夹"))?.parent_id;
        }
        Err(RpcError::invalid("不能移动到自身或子目录"))
    }

    fn append_tree(&self, tree: &mut Vec<Value>) {
        let mut children = std::collections::HashMap::<i64, Vec<Value>>::new();
        for folder in &self.folders {
            children.entry(folder.parent_id).or_default().push(folder.view());
        }
        for note in &self.notes {
            children.entry(note.parent_id).or_default().push(node_view(note));
        }
        let mut stack = vec![(0_i64, 0_usize, Value::Null)];
        while let Some((id, depth, node)) = stack.pop() {
            if id != 0 { tree.push(json!({ "node": node, "depth": depth })); }
            if let Some(mut rows) = children.remove(&id) {
                rows.sort_by_key(|row| (row["sort"].as_i64(), row["id"].as_i64()));
                for row in rows.into_iter().rev() {
                    if let Some(child) = row["id"].as_i64() {
                        stack.push((child, depth + 1, row));
                    }
                }
            }
        }
    }

    pub(crate) fn entry(&self, id: u64) -> Option<&ManifestEntry> {
        self.notes.iter().find(|entry| entry.id == id)
    }

    pub(crate) fn entry_mut(&mut self, id: u64) -> Option<&mut ManifestEntry> {
        self.notes.iter_mut().find(|entry| entry.id == id)
    }

    /// Insert or update one row, keeping `next_id` ahead of every id in use.
    ///
    /// `version`, `seq` and `body_hash` travel together so every code path that
    /// stamps a row advances the monotonic revision and records the body it
    /// describes.
    pub(crate) fn record(
        &mut self,
        id: u64,
        title: String,
        created_at: i64,
        updated_at: i64,
        version: String,
        seq: u64,
        body_hash: String,
    ) {
        self.next_id = self.next_id.max(id.saturating_add(1));
        match self.entry_mut(id) {
            Some(entry) => {
                entry.title = title;
                entry.updated_at = updated_at;
                entry.version = version;
                entry.seq = seq;
                entry.body_hash = body_hash;
            }
            None => self.notes.push(ManifestEntry {
                parent_id: 0,
                note_type: "text".into(),
                sort: None,
                id,
                title,
                created_at,
                updated_at,
                version,
                seq,
                body_hash,
            }),
        }
    }

    /// Remove one row.
    pub(crate) fn remove(&mut self, id: u64) -> bool {
        let before = self.notes.len();
        self.notes.retain(|entry| entry.id != id);
        before != self.notes.len()
    }
}

/// Serialise every manifest mutation in this process. The manifest is a
/// read-modify-write of one CRDT document; one lock is enough for a
/// single-process server and avoids losing a concurrent create.
static MANIFEST_LOCK: Mutex<()> = Mutex::new(());

fn manifest_guard() -> std::sync::MutexGuard<'static, ()> {
    MANIFEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub(crate) fn read_manifest(state: &AppState, user_id: &str) -> VaultManifest {
    let doc_id = manifest_doc_id(user_id);
    match state.doc_text_as(Some(user_id), &doc_id) {
        Ok(text) if !text.trim().is_empty() => serde_json::from_str(&text).unwrap_or_default(),
        _ => VaultManifest::default(),
    }
}

fn write_manifest(state: &AppState, user_id: &str, manifest: &VaultManifest) {
    let doc_id = manifest_doc_id(user_id);
    if let Ok(text) = serde_json::to_string(manifest) {
        let _ = state.set_doc_text_as(Some(user_id), &doc_id, &text);
    }
}

/// Upsert the catalogue row for a `note-<id>` document from its Markdown.
///
/// Called after every accepted document write (see
/// [`AppState`]'s post-write hook), whichever transport carried it. A desktop
/// sync therefore makes the note visible to browsers.
pub(crate) fn maintain_manifest_entry(state: &AppState, user_id: &str, note_id: u64, text: &str) {
    let _guard = manifest_guard();
    let mut manifest = read_manifest(state, user_id);
    let now = now_unix();
    let title = title_from_markdown(text);
    let hash = body_hash(text);
    // The body is the source of truth: only it decides whether the revision
    // advances. A matching hash is the transport echo of a write already
    // recorded, or a no-op re-save, and needs no new stamp. A *different* body
    // always advances the revision, even within the same wall-clock second.
    if let Some(entry) = manifest.entry(note_id) {
        if !entry.body_hash.is_empty() && entry.body_hash == hash {
            return;
        }
    }
    let (created_at, seq) = match manifest.entry(note_id) {
        Some(entry) => (entry.created_at, entry.seq.saturating_add(1)),
        None => (now, 1),
    };
    let version = version_for(seq, note_id);
    manifest.record(note_id, title, created_at, now, version, seq, hash);
    write_manifest(state, user_id, &manifest);
}

/* -------------------------------------------------------------------------- */
/* Time + title helpers                                                       */
/* -------------------------------------------------------------------------- */

fn unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

fn iso_now_ms() -> String {
    iso_from_unix_ms(unix_millis())
}

/// Stable, collision-resistant fingerprint of a note body. Used by the catalogue
/// hook to decide whether a write actually changed the text.
pub(crate) fn body_hash(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

/// The opaque version stamp for revision `seq` of note `id`. It changes strictly
/// on every bump (the `seq` component is monotonic), so the stamp no longer
/// depends on clock resolution.
pub(crate) fn version_for(seq: u64, note_id: u64) -> String {
    format!("v{seq}-{note_id}")
}

/// ISO-8601 UTC with milliseconds, e.g. `2026-12-11T08:00:00.123Z`.
pub(crate) fn iso_from_unix_ms(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let second_of_day = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        second_of_day / 3600,
        (second_of_day % 3600) / 60,
        second_of_day % 60,
    )
}

/// Howard Hinnant's `civil_from_days`: days since the Unix epoch to a date.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// First meaningful line of a Markdown body, used as the list title.
pub(crate) fn title_from_markdown(text: &str) -> String {
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let title = trimmed
            .trim_start_matches('#')
            .trim_start_matches('>')
            .trim()
            .trim_start_matches("- ")
            .trim_start_matches("* ")
            .trim();
        if !title.is_empty() {
            return title.chars().take(120).collect();
        }
    }
    "无标题笔记".to_string()
}

/* -------------------------------------------------------------------------- */
/* DTO builders                                                               */
/* -------------------------------------------------------------------------- */

fn node_view(entry: &ManifestEntry) -> Value {
    let updated = iso_from_unix_ms(entry.updated_at.saturating_mul(1000));
    let created = iso_from_unix_ms(entry.created_at.saturating_mul(1000));
    json!({
        "id": entry.id,
        "uid": format!("web-note-{}", entry.id),
        "parent_id": entry.parent_id,
        "node_type": "note",
        "title": entry.title,
        "icon": null,
        "sort": entry.sort.unwrap_or(entry.id as i64),
        "created_at": created,
        "updated_at": updated,
        "deleted": false,
    })
}

fn summary_view(entry: &ManifestEntry) -> Value {
    let updated = iso_from_unix_ms(entry.updated_at.saturating_mul(1000));
    let created = iso_from_unix_ms(entry.created_at.saturating_mul(1000));
    json!({
        "id": entry.id,
        "uid": format!("web-note-{}", entry.id),
        "parent_id": entry.parent_id,
        "title": entry.title,
        "sort": entry.sort.unwrap_or(entry.id as i64),
        "created_at": created,
        "updated_at": updated,
    })
}

fn sorted_entries(manifest: &VaultManifest, sort: &str, desc: bool) -> Vec<ManifestEntry> {
    let mut entries = manifest.notes.clone();
    if sort == "title" {
        entries.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.id.cmp(&b.id)));
    } else if sort == "created" {
        entries.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
    } else {
        entries.sort_by(|a, b| {
            a.updated_at
                .cmp(&b.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
    }
    if desc {
        entries.reverse();
    }
    entries
}

fn page_entries(
    manifest: &VaultManifest,
    sort: &str,
    desc: bool,
    limit: usize,
    cursor: Option<&Value>,
) -> (Vec<ManifestEntry>, Option<Value>, bool) {
    let all = sorted_entries(manifest, sort, desc);
    let start = match cursor {
        Some(cursor) => {
            let cursor_id = cursor.get("id").and_then(Value::as_u64);
            match cursor_id.and_then(|id| all.iter().position(|entry| entry.id == id)) {
                Some(position) => position + 1,
                None => 0,
            }
        }
        None => 0,
    };
    let end = (start + limit).min(all.len());
    let page = all
        .get(start..end)
        .map(<[ManifestEntry]>::to_vec)
        .unwrap_or_default();
    let has_more = end < all.len();
    let next_cursor = if has_more {
        page.last().map(|entry| {
            json!({
                "sort_value": entry.updated_at.to_string(),
                "id": entry.id,
            })
        })
    } else {
        None
    };
    (page, next_cursor, has_more)
}

/* -------------------------------------------------------------------------- */
/* RPC                                                                        */
/* -------------------------------------------------------------------------- */

/// One command failure as the generated client expects it: the specta envelope
/// `{ status: "error", error: { code, message, detail } }` with a stable code.
struct RpcError {
    code: &'static str,
    message: String,
    detail: Option<String>,
}

impl RpcError {
    fn unsupported(command: &str) -> Self {
        Self {
            code: "INVALID_QUERY",
            message: format!("浏览器端暂不支持该操作（{command}）"),
            detail: None,
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "INVALID_QUERY",
            message: message.into(),
            detail: None,
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            code: "NOT_FOUND",
            message: message.into(),
            detail: None,
        }
    }

    fn conflict(message: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            code: "CONFLICT",
            message: message.into(),
            detail: Some(detail.into()),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            code: "INTERNAL",
            message: message.into(),
            detail: None,
        }
    }
}

/// `POST /api/web/rpc/{command}`.
pub async fn rpc(
    State(state): State<Arc<AppState>>,
    Path(command): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => {
            // The browser adapter refreshes tokens on 401 before surfacing it.
            return error.into_response();
        }
    };
    let args: Value = if body.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(&body) {
            Ok(value) => value,
            Err(error) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "invalid_args", "message": error.to_string() })),
                )
                    .into_response();
            }
        }
    };
    match dispatch(&state, &context, &command, &args).await {
        Ok(data) => Json(json!({ "status": "ok", "data": data })).into_response(),
        Err(error) => Json(json!({
            "status": "error",
            "error": {
                "code": error.code,
                "message": error.message,
                "detail": error.detail,
            }
        }))
        .into_response(),
    }
}

/// Extracts a string argument (`null` / missing yields `None`).
fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

/// Extracts an id argument.
fn arg_id(args: &Value, key: &str) -> Option<u64> {
    args.get(key)
        .and_then(|value| value.as_u64().or_else(|| value.as_str()?.parse().ok()))
}

fn note_doc_id(note_id: u64) -> String {
    format!("note-{note_id}")
}

/// The full note rendering: the Markdown body as one raw block, which the
/// desktop shell's `blocksToMarkdown` emits verbatim.
fn note_dto(
    state: &AppState,
    user_id: &str,
    _manifest: &VaultManifest,
    entry: &ManifestEntry,
) -> Value {
    let markdown = state
        .doc_text_as(Some(user_id), &note_doc_id(entry.id))
        .unwrap_or_default();
    let mut node = node_view(entry);
    node["updated_at"] = Value::String(entry.version_or_default());
    json!({
        "node": node,
        "blocks": [{
            "id": 1,
            "uid": format!("block-{}", entry.id),
            "block_type": "raw_block",
            "sort": 0,
            "content": markdown,
            "props": "{}",
            "parent_block_id": null,
        }],
    })
}

/// Offline-friendly draft storage: drafts ride the same document store under
/// `draft-<owner>-<note>` so they survive a reload and never touch the note
/// body.
fn draft_doc_id(user_id: &str, note_id: u64) -> String {
    format!("draft:{user_id}:{note_id}")
}

fn empty_attachment_usage() -> Value {
    json!({
        "total_bytes": 0,
        "total_count": 0,
        "kinds": [],
        "top_notes": [],
    })
}

fn sync_status() -> Value {
    json!({
        "phase": "idle",
        "pending_ops": 0,
        "pending_segments": 0,
        "last_synced_at": null,
        "last_error": null,
        "server_url": null,
        "consecutive_failures": 0,
        "retry_at": null,
    })
}

async fn dispatch(
    state: &Arc<AppState>,
    context: &AuthContext,
    command: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let user_id = context.user_id.as_str();
    match command {
        /* ---------------------------- vault / app ---------------------------- */
        "open_vault" => Ok(json!({
            "vault_path": "z-notes-web",
            "db_path": "z-notes-web",
            "notes_dir": "notes",
            "capture_dir": "inbox",
        })),
        "app_info" => Ok(json!({ "version": "web-0.1.0", "build_time": null })),
        "account_info" => {
            let email = state
                .store
                .get_user_by_id(user_id)
                .ok()
                .flatten()
                .map(|user| user.email);
            let device = state
                .store
                .get_device(user_id, &context.device_id)
                .ok()
                .flatten();
            Ok(json!({
                "signed_in": true,
                "email": email,
                "user_id": user_id,
                "device_id": context.device_id,
                "server_url": null,
                "device_name": device.map(|d| d.name).unwrap_or_else(|| "浏览器".to_string()),
                "platform": "web",
            }))
        }
        "list_devices" => {
            let devices = state
                .store
                .list_devices(user_id)
                .map_err(|error| RpcError::internal(error.to_string()))?;
            let views: Vec<Value> = devices
                .into_iter()
                .map(|device| {
                    json!({
                        "device_id": device.device_id,
                        "name": device.name,
                        "platform": device.platform,
                        "ip_digest": device.ip_digest,
                        "created_at": device.created_at,
                        "last_active_at": device.last_active_at,
                        "current": device.device_id == context.device_id,
                    })
                })
                .collect();
            Ok(json!({ "devices": views }))
        }
        "revoke_device" => {
            let device_id = arg_str(args, "deviceId")
                .ok_or_else(|| RpcError::invalid("deviceId is required"))?;
            let revoked = state
                .store
                .revoke_device_sessions(user_id, device_id)
                .map_err(|error| RpcError::internal(error.to_string()))?;
            Ok(json!({ "device_id": device_id, "revoked_sessions": revoked.len() }))
        }
        "revoke_all_devices" => {
            let devices = state
                .store
                .list_devices(user_id)
                .map_err(|error| RpcError::internal(error.to_string()))?;
            let mut revoked = Vec::new();
            for device in devices {
                if !state
                    .store
                    .revoke_device_sessions(user_id, &device.device_id)
                    .map(|sessions| sessions.is_empty())
                    .unwrap_or(true)
                {
                    revoked.push(device.device_id);
                }
            }
            Ok(json!({ "revoked": revoked, "failed": [] }))
        }

        /* ------------------------------ notes -------------------------------- */
        "list_tree" => {
            let _guard = manifest_guard();
            let manifest = read_manifest(state, user_id);
            let now = now_unix();
            let root = json!({
                "node": {
                    "id": 0,
                    "uid": "web-root",
                    "parent_id": null,
                    "node_type": "folder",
                    "title": "全部笔记",
                    "icon": null,
                    "sort": 0,
                    "created_at": iso_from_unix_ms(now.saturating_mul(1000)),
                    "updated_at": iso_from_unix_ms(now.saturating_mul(1000)),
                    "deleted": false,
                },
                "depth": 0,
            });
            let mut tree = vec![root];
            manifest.append_tree(&mut tree);
            Ok(Value::Array(tree))
        }
        "list_notes" => {
            let _guard = manifest_guard();
            let manifest = read_manifest(state, user_id);
            let page = args.get("page").cloned().unwrap_or_else(|| json!({}));
            let sort = page
                .get("sort")
                .and_then(Value::as_str)
                .unwrap_or("updated");
            let desc = page.get("desc").and_then(Value::as_bool).unwrap_or(true);
            let limit = page
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value.clamp(1, 200) as usize)
                .unwrap_or(50);
            let (entries, next_cursor, has_more) =
                page_entries(&manifest, sort, desc, limit, page.get("cursor"));
            Ok(json!({
                "notes": entries.iter().map(summary_view).collect::<Vec<Value>>(),
                "next_cursor": next_cursor,
                "has_more": has_more,
            }))
        }
        "list_notes_page" => {
            let _guard = manifest_guard();
            let manifest = read_manifest(state, user_id);
            let page = args.get("page").cloned().unwrap_or_else(|| json!({}));
            let filter = page.get("filter").cloned().unwrap_or_else(|| json!({}));
            let sort = filter
                .get("sort")
                .and_then(Value::as_str)
                .unwrap_or("updated");
            let desc = filter.get("desc").and_then(Value::as_bool).unwrap_or(true);
            let limit = page
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value.clamp(1, 200) as usize)
                .unwrap_or(50);
            let (entries, next_cursor, _) =
                page_entries(&manifest, sort, desc, limit, page.get("cursor"));
            Ok(json!({
                "items": entries.iter().map(summary_view).collect::<Vec<Value>>(),
                "total": manifest.notes.len(),
                "next_cursor": next_cursor,
            }))
        }
        "get_note" => {
            let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
            let _guard = manifest_guard();
            let manifest = read_manifest(state, user_id);
            let entry = manifest
                .entry(id)
                .cloned()
                .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
            Ok(note_dto(state, user_id, &manifest, &entry))
        }
        "write_note" => {
            let note_id =
                arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
            let content = arg_str(args, "content").unwrap_or("");
            let expected = arg_str(args, "expectedMtime");
            write_note_body(state, user_id, note_id, content, expected)
        }
        "save_note" => {
            let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
            let markdown = blocks_to_markdown(args.get("blocks"));
            let value = write_note_value(state, user_id, id, &markdown, None)?;
            Ok(value)
        }
        "update_note_title" => {
            let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
            let title = arg_str(args, "title")
                .unwrap_or("无标题笔记")
                .trim()
                .to_string();
            let _guard = manifest_guard();
            let mut manifest = read_manifest(state, user_id);
            let now = now_unix();
            // A title change is a catalogue change, so it advances the revision
            // (but leaves the recorded body hash untouched).
            let (created_at, seq, hash) = match manifest.entry(id) {
                Some(entry) => (
                    entry.created_at,
                    entry.seq.saturating_add(1),
                    entry.body_hash.clone(),
                ),
                None => (now, 1, String::new()),
            };
            manifest.record(id, title, created_at, now, version_for(seq, id), seq, hash);
            write_manifest(state, user_id, &manifest);
            let entry = manifest
                .entry(id)
                .cloned()
                .ok_or_else(|| RpcError::internal("manifest entry missing"))?;
            Ok(note_dto(state, user_id, &manifest, &entry))
        }
        "create_note" | "create_node" => create_note(state, user_id, args, command),
        "rename_node" | "move_node" | "reorder_node" => {
            let id = args["id"].as_i64().ok_or_else(|| RpcError::invalid("id is required"))?;
            let _guard = manifest_guard();
            let mut manifest = read_manifest(state, user_id);
            let parent = parent_arg(args, "newParentId")?;
            let title = arg_str(args, "title").unwrap_or("").trim();
            let sort = args["newSort"].as_i64().unwrap_or_default();
            if command == "move_node" { manifest.validate_parent(parent, Some(id))?; }
            if command == "rename_node" && title.is_empty() { return Err(RpcError::invalid("名称不能为空")); }
            let node = if id < 0 {
                let folder = manifest.folders.iter_mut().find(|f| f.id == id)
                    .ok_or_else(|| RpcError::not_found("找不到文件夹"))?;
                match command {
                    "rename_node" => folder.title = title.to_owned(),
                    "move_node" => folder.parent_id = parent,
                    _ => folder.sort = sort,
                }
                folder.view()
            } else {
                let note = manifest.entry_mut(id as u64).ok_or_else(|| RpcError::not_found("找不到笔记"))?;
                match command {
                    "rename_node" => note.title = title.to_owned(),
                    "move_node" => note.parent_id = parent,
                    _ => note.sort = Some(sort),
                }
                node_view(note)
            };
            write_manifest(state, user_id, &manifest);
            Ok(node)
        }
        "delete_node" | "trash_node" if args["id"].as_i64().is_some_and(|id| id < 0) => {
            let id = args["id"].as_i64().unwrap_or_default();
            let _guard = manifest_guard();
            let mut manifest = read_manifest(state, user_id);
            if manifest.notes.iter().any(|n| n.parent_id == id) ||
               manifest.folders.iter().any(|f| f.parent_id == id) {
                return Err(RpcError::invalid("请先移出文件夹中的内容"));
            }
            manifest.folders.retain(|f| f.id != id);
            write_manifest(state, user_id, &manifest);
            Ok(Value::Bool(true))
        }
        "delete_node" | "trash_node" => {
            let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
            let _guard = manifest_guard();
            let mut manifest = read_manifest(state, user_id);
            if !manifest.remove(id) {
                return Err(RpcError::not_found("这条笔记不存在"));
            }
            write_manifest(state, user_id, &manifest);
            Ok(Value::Bool(true))
        }
        "note_directory" => Ok(Value::String("notes".to_string())),
        "get_note_type" | "set_note_type" => {
            let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
            let _guard = manifest_guard();
            let mut manifest = read_manifest(state, user_id);
            let entry = manifest.entry_mut(id).ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
            let from = if entry.note_type.is_empty() { "text".to_owned() } else { entry.note_type.clone() };
            if command == "get_note_type" { return Ok(Value::String(from)); }
            let to = requested_kind(args)?;
            entry.note_type = to.to_owned();
            let updated = entry.clone();
            write_manifest(state, user_id, &manifest);
            Ok(json!({
                "from": from,
                "to": to,
                "warnings": [],
                "note": note_dto(state, user_id, &manifest, &updated),
            }))
        }
        "capture_note" => {
            let text = arg_str(args, "text").unwrap_or("");
            create_note_with_body(state, user_id, title_from_markdown(text), text, "text", 0)
        }
        "open_daily_note" => {
            let title = format!("日记 {}", arg_str(args, "date").unwrap_or(""));
            let value = create_note_with_body(state, user_id, title, "", "text", 0)?;
            value
                .get("node")
                .and_then(|node| node.get("id"))
                .and_then(Value::as_u64)
                .map(Value::from)
                .ok_or_else(|| RpcError::internal("created note has no id"))
        }

        /* ------------------------------ drafts ------------------------------- */
        "save_draft" => {
            let note_id =
                arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
            let content = arg_str(args, "content").unwrap_or("");
            let base_mtime = arg_str(args, "baseMtime");
            let saved_at = iso_now_ms();
            let draft = json!({
                "note_id": note_id,
                "content": content,
                "saved_at": saved_at,
                "base_mtime": base_mtime,
            });
            state
                .set_doc_text_as(
                    Some(user_id),
                    &draft_doc_id(user_id, note_id),
                    &draft.to_string(),
                )
                .map_err(|error| RpcError::internal(error.to_string()))?;
            Ok(draft)
        }
        "read_draft" => {
            let note_id =
                arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
            match state.doc_text_as(Some(user_id), &draft_doc_id(user_id, note_id)) {
                Ok(text) if !text.trim().is_empty() => {
                    Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
                }
                _ => Ok(Value::Null),
            }
        }
        "discard_draft" => {
            let note_id =
                arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
            let _ = state.set_doc_text_as(Some(user_id), &draft_doc_id(user_id, note_id), "");
            Ok(Value::Bool(true))
        }
        "list_drafts" => Ok(Value::Array(Vec::new())),

        /* ------------------------------ search ------------------------------- */
        "search" => {
            let query = arg_str(args, "query").unwrap_or("").to_lowercase();
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value.clamp(1, 100) as usize)
                .unwrap_or(50);
            let _guard = manifest_guard();
            let manifest = read_manifest(state, user_id);
            let mut items = Vec::new();
            for entry in &manifest.notes {
                if items.len() >= limit {
                    break;
                }
                let (matched, snippet) = if entry.title.to_lowercase().contains(&query) {
                    ("title", entry.title.clone())
                } else {
                    let body = state
                        .doc_text_as(Some(user_id), &note_doc_id(entry.id))
                        .unwrap_or_default();
                    match body.to_lowercase().find(&query) {
                        Some(position) => {
                            let start = position.saturating_sub(30);
                            let end = (position + query.len() + 30).min(body.len());
                            let snippet =
                                body.get(start..end).unwrap_or_default().replace('\n', " ");
                            ("body", snippet)
                        }
                        None => continue,
                    }
                };
                items.push(json!({
                    "node_id": entry.id,
                    "uid": format!("web-note-{}", entry.id),
                    "title": entry.title,
                    "matched": matched,
                    "snippet": snippet,
                    "rank": null,
                }));
            }
            Ok(json!({
                "items": items,
                "has_more": false,
                "next_cursor": null,
                "mode": "substring",
            }))
        }

        /* --------------------- graceful, empty read paths -------------------- */
        "list_links"
        | "list_backlinks"
        | "list_unresolved_links"
        | "complete_links"
        | "list_tags"
        | "list_note_tags"
        | "list_views"
        | "list_trash" => Ok(Value::Array(Vec::new())),
        "list_attachments" => Ok(json!({
            "items": [],
            "total": 0,
            "offset": 0,
            "limit": 0,
            "has_more": false,
        })),
        "attachment_usage" => Ok(empty_attachment_usage()),
        "find_orphan_attachments" | "list_duplicate_attachments" => Ok(Value::Array(Vec::new())),
        "purge_trash" => Ok(json!({ "scanned": 0, "purged": 0 })),
        "cleanup_orphans" => Ok(json!({
            "dry_run": args.get("dryRun").and_then(Value::as_bool).unwrap_or(true),
            "untracked": [],
            "missing": [],
            "removed": [],
            "failed": [],
        })),
        "whiteboard_layout" => Ok(json!({
            "viewport": { "zoom": null, "pan_x": null, "pan_y": null },
            "cards": [],
            "edges": [],
            "orphans": [],
        })),
        "save_whiteboard_cards"
        | "save_whiteboard_viewport"
        | "add_whiteboard_edge"
        | "remove_whiteboard_edge"
        | "prune_whiteboard_orphans"
        | "hide_capture" => Ok(Value::Null),

        /* --------------------------- sync surface ---------------------------- */
        // The browser is connected whenever the sheet is served; the adapter
        // owns this surface and keeps it honest. These defaults keep the
        // generated bindings usable if a command slips through.
        "sync_status"
        | "sync_now"
        | "sync_connect"
        | "sync_disconnect"
        | "sync_apply_local_note" => Ok(sync_status()),

        /* --------------------------- unsupported ----------------------------- */
        "open_vault_folder" => Err(RpcError {
            code: "INVALID_QUERY",
            message: "浏览器无法打开本地文件夹；请在桌面端使用该功能。".to_string(),
            detail: None,
        }),
        "open_external" => Err(RpcError {
            code: "INVALID_QUERY",
            message: "浏览器只允许通过系统打开网页链接，本地文件请在桌面端打开。".to_string(),
            detail: None,
        }),
        other => Err(RpcError::unsupported(other)),
    }
}

/// Write one note body under an optimistic-concurrency stamp.
fn write_note_body(
    state: &Arc<AppState>,
    user_id: &str,
    note_id: u64,
    content: &str,
    expected: Option<&str>,
) -> Result<Value, RpcError> {
    write_note_value(state, user_id, note_id, content, expected)
}

/// Map a document-store error onto the RPC envelope. A cross-user document is
/// reported as `NOT_FOUND`, so probing another account's note learns nothing.
fn doc_error(error: AppError) -> RpcError {
    match error {
        AppError::AccessDenied => RpcError::not_found("这条笔记不存在"),
        other => RpcError::internal(other.to_string()),
    }
}

/// The actual write, returning a `WriteResultDto` (`{ note_id, mtime }`).
///
/// The catalogue's revision is advanced by the shared post-write hook, so every
/// transport — this RPC, the WebSocket bridge, the native `/sync` socket — moves
/// the version forward on exactly the same rule. This function only *checks* the
/// caller's stamp before writing, then reads the resulting version back.
fn write_note_value(
    state: &Arc<AppState>,
    user_id: &str,
    note_id: u64,
    content: &str,
    expected: Option<&str>,
) -> Result<Value, RpcError> {
    // Conflict check: a stale editor must be refused before anything is written.
    let previous_version = {
        let _guard = manifest_guard();
        read_manifest(state, user_id)
            .entry(note_id)
            .map(|entry| entry.version_or_default())
    };
    if let (Some(expected), Some(current)) = (expected, previous_version.as_ref()) {
        if !expected.is_empty() && expected != current {
            return Err(RpcError::conflict("笔记已被外部修改。", current.clone()));
        }
    }
    // The document write fires the shared catalogue hook, which bumps the
    // revision when (and only when) the body actually changed.
    state
        .set_doc_text_as(Some(user_id), &note_doc_id(note_id), content)
        .map_err(doc_error)?;
    let version = {
        let _guard = manifest_guard();
        read_manifest(state, user_id)
            .entry(note_id)
            .map(|entry| entry.version_or_default())
            .unwrap_or_default()
    };
    Ok(json!({ "note_id": note_id, "mtime": version }))
}

/// Build a note DTO for a freshly created note.
fn requested_kind(args: &Value) -> Result<&str, RpcError> {
    match arg_str(args, "noteType").unwrap_or("text") {
        kind @ ("text" | "task" | "board" | "table" | "whiteboard") => Ok(kind),
        _ => Err(RpcError::invalid("未知笔记类型")),
    }
}

fn parent_arg(args: &Value, key: &str) -> Result<i64, RpcError> {
    if args[key].is_null() { return Ok(0); }
    args[key].as_i64().ok_or_else(|| RpcError::invalid("文件夹编号无效"))
}

fn create_note(
    state: &Arc<AppState>,
    user_id: &str,
    args: &Value,
    command: &str,
) -> Result<Value, RpcError> {
    let parent_id = parent_arg(args, "parentId")?;
    let title = arg_str(args, "title").unwrap_or("无标题笔记").trim().to_owned();
    if title.is_empty() { return Err(RpcError::invalid("名称不能为空")); }
    if command == "create_node" && arg_str(args, "nodeType") == Some("folder") {
        let _guard = manifest_guard();
        let mut manifest = read_manifest(state, user_id);
        manifest.validate_parent(parent_id, None)?;
        manifest.last_folder -= 1;
        let folder = WebFolder {
            id: manifest.last_folder, title, parent_id,
            sort: manifest.folders.len() as i64, created_at: now_unix(),
        };
        let view = folder.view();
        manifest.folders.push(folder);
        write_manifest(state, user_id, &manifest);
        return Ok(view);
    }
    let content = arg_str(args, "content").unwrap_or("");
    let value = create_note_with_body(state, user_id, title, content, requested_kind(args)?, parent_id)?;
    if command == "create_node" { Ok(value["node"].clone()) } else { Ok(value) }
}

/// Allocate the next note id and store an empty (or provided) body.
///
/// Note ids must be unique *globally*, not per account: the CRDT document that
/// backs a note is named `note-<id>` and its ownership is enforced there. A
/// per-account counter would hand a second account the id 1 it already has its
/// own doc for, colliding with the first account's `note-1` and producing a
/// catalogue row that can never be opened. We therefore pick an id above every
/// note document the server already knows about (plus this account's own
/// reserved next id). Creation is serialised by the catalogue lock, so two
/// concurrent creates cannot choose the same id.
fn create_note_with_body(
    state: &Arc<AppState>,
    user_id: &str,
    title: String,
    content: &str,
    kind: &str,
    parent_id: i64,
) -> Result<Value, RpcError> {
    let now = now_unix();
    let id = {
        let _guard = manifest_guard();
        let mut manifest = read_manifest(state, user_id);
        manifest.validate_parent(parent_id, None)?;
        let id = state
            .store
            .max_note_id()
            .unwrap_or(0)
            .saturating_add(1)
            .max(manifest.next_id)
            .max(1);
        // Reserve the row up front so a concurrent create cannot pick this id,
        // and so an empty-bodied note still has a catalogue entry (the hook only
        // fires for a genuine body change).
        manifest.record(id, title.clone(), now, now, version_for(1, id), 1, String::new());
        if let Some(row) = manifest.entry_mut(id) {
            row.note_type = kind.to_owned();
            row.parent_id = parent_id;
        }
        write_manifest(state, user_id, &manifest);
        id
    };
    if let Err(error) = state.set_doc_text_as(Some(user_id), &note_doc_id(id), content) {
        // A failed body write must not leave an empty shell row behind.
        let _guard = manifest_guard();
        let mut manifest = read_manifest(state, user_id);
        manifest.remove(id);
        write_manifest(state, user_id, &manifest);
        return Err(doc_error(error));
    }
    // The hook recorded a (possibly non-empty) body and, if so, advanced the
    // revision. At creation the requested title is authoritative (that is what
    // the caller and the list show), so re-label the row without moving the
    // revision.
    let _guard = manifest_guard();
    let mut manifest = read_manifest(state, user_id);
    if let Some(entry) = manifest.entry(id).cloned() {
        if entry.title != title {
            manifest.record(
                id,
                title,
                entry.created_at,
                entry.updated_at,
                entry.version,
                entry.seq,
                entry.body_hash,
            );
            write_manifest(state, user_id, &manifest);
        }
    }
    let entry = manifest
        .entry(id)
        .cloned()
        .ok_or_else(|| RpcError::internal("manifest entry missing"))?;
    Ok(note_dto(state, user_id, &manifest, &entry))
}

/// Degraded block → Markdown: the browser writes Markdown directly; this only
/// runs if an older editor path sends blocks.
fn blocks_to_markdown(blocks: Option<&Value>) -> String {
    let Some(Value::Array(blocks)) = blocks else {
        return String::new();
    };
    blocks
        .iter()
        .filter_map(|block| block.get("content").and_then(Value::as_str))
        .filter(|content| !content.trim().is_empty())
        .collect::<Vec<&str>>()
        .join("\n\n")
}

/* -------------------------------------------------------------------------- */
/* Share access                                                               */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
pub struct ShareQuery {
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ShareUpdateBody {
    pub text: String,
    /// Body the editor had when it loaded. Omitted callers keep the unconditional
    /// whole-text write.
    #[serde(default)]
    pub base_text: Option<String>,
}

fn presented_token<'a>(headers: &'a HeaderMap, query: &'a ShareQuery) -> Option<&'a str> {
    query
        .token
        .as_deref()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(crate::share::SHARE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
}

fn resolve_share(state: &AppState, raw: &str) -> Result<ShareRecord, AuthFailure> {
    crate::share::resolve(&state.store, raw, now_unix())
}

fn share_error(error: AuthFailure) -> Response {
    let status = error.status();
    let code = error.code();
    let message = match error {
        AuthFailure::MissingToken => "缺少分享令牌",
        AuthFailure::UnknownToken => "分享链接无效",
        AuthFailure::Revoked => "分享链接已被撤销",
        AuthFailure::Expired => "分享链接已过期",
        AuthFailure::Store(_) => "分享链接校验失败",
    };
    (status, Json(json!({ "error": code, "message": message }))).into_response()
}

/// `GET /api/web/share?token=…` — anonymous JSON view of a shared note.
pub async fn share_json(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ShareQuery>,
) -> Response {
    let Some(raw) = presented_token(&headers, &query) else {
        return share_error(AuthFailure::MissingToken);
    };
    let record = match resolve_share(&state, raw) {
        Ok(record) => record,
        Err(error) => return share_error(error),
    };
    let text = state.doc_text_as(None, &record.doc_id).unwrap_or_default();
    Json(json!({
        "doc_id": record.doc_id,
        "permission": record.permission,
        "title": title_from_markdown(&text),
        "text": text,
        "can_write": record.permission.can_write(),
    }))
    .into_response()
}

/// `POST /api/web/share/update?token=…` — anonymous write for editable links.
pub async fn share_update(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ShareQuery>,
    Json(body): Json<ShareUpdateBody>,
) -> Response {
    let Some(raw) = presented_token(&headers, &query) else {
        return share_error(AuthFailure::MissingToken);
    };
    let record = match resolve_share(&state, raw) {
        Ok(record) => record,
        Err(error) => return share_error(error),
    };
    if record.permission != Permission::Write {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "read_only", "message": "这个链接只允许阅读" })),
        )
            .into_response();
    }
    if body.text.len() > state.max_message_bytes {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({ "error": "too_large", "message": "内容过大" })),
        )
            .into_response();
    }
    match state.set_doc_text_if_current(None, &record.doc_id, &body.text, body.base_text.as_deref()) {
        Ok(_) => Json(json!({
            "ok": true,
            "doc_id": record.doc_id,
            "title": title_from_markdown(&body.text),
        }))
        .into_response(),
        Err(AppError::Conflict) => (
            StatusCode::CONFLICT,
            Json(json!({"error":"conflict", "message":"笔记已被其他人修改", "text":state.doc_text_as(None, &record.doc_id).unwrap_or_default()})),
        ).into_response(),
        Err(error) => ApiError::internal(error.to_string()).into_response(),
    }
}

fn accepts_html(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .split(',')
                .any(|part| part.trim().to_ascii_lowercase().starts_with("text/html"))
        })
        .unwrap_or(false)
}

/// `GET /api/shared/doc` — raw snapshot for API clients, browser page for a
/// normal navigation. The link printed by the desktop share panel keeps
/// working for both.
pub async fn shared_doc_entry(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SharedQuery>,
) -> Response {
    if accepts_html(&headers) {
        return share_page(State(state)).await;
    }
    crate::share::get_shared_doc(State(state), headers, Query(query)).await
}

/// `GET /share` — the browser share page (also the SPA fallback).
pub async fn share_page(State(state): State<Arc<AppState>>) -> Response {
    match state.web_dir() {
        Some(dir) => match std::fs::read(dir.join("index.html")) {
            Ok(bytes) => {
                let mut response = Response::new(Body::from(bytes));
                response.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("text/html; charset=utf-8"),
                );
                response
                    .headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                response
            }
            Err(_) => fallback_share_page(),
        },
        None => fallback_share_page(),
    }
}

/// A dependency-free page for a deployment that has not built the client.
fn fallback_share_page() -> Response {
    const PAGE: &str = r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Z-Notes 分享</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;color:#222}
pre{white-space:pre-wrap;background:#f6f6f4;padding:1rem;border-radius:8px}.error{color:#b3261e}</style>
</head><body><h1 id="title">正在打开分享…</h1><pre id="body"></pre>
<script>
(function(){
  var token = new URLSearchParams(location.search).get('token');
  if (!token) { document.getElementById('title').textContent='缺少分享令牌'; return; }
  fetch('/api/web/share?token=' + encodeURIComponent(token)).then(function(r){
    return r.json().then(function(data){ if(!r.ok) throw data; return data; });
  }).then(function(data){
    document.getElementById('title').textContent = data.title || '分享的笔记';
    document.getElementById('body').textContent = data.text || '';
  }).catch(function(error){
    document.getElementById('title').innerHTML = '<span class="error">无法打开分享</span>';
    document.getElementById('body').textContent = (error && error.message) || '链接无效或已失效';
  });
})();
</script></body></html>"#;
    let mut response = Response::new(Body::from(PAGE));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
}

/* -------------------------------------------------------------------------- */
/* Realtime socket                                                            */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
pub struct SyncQuery {
    pub doc: Option<String>,
    pub token: Option<String>,
}

/// Credential resolved for one browser sync socket.
struct SocketScope {
    doc_id: String,
    /// `Some(user)` for an account socket (ownership enforced), `None` for a
    /// share socket (already scoped to one document).
    owner: Option<String>,
    permission: &'static str,
    share_id: Option<String>,
}

impl SocketScope {
    fn live_permission(&self, state: &AppState) -> Result<Permission, AuthFailure> {
        match &self.share_id {
            Some(id) => crate::share::check_live(&state.store, id, &self.doc_id, now_unix()),
            None => Ok(Permission::Write),
        }
    }
}

fn resolve_socket_scope(state: &AppState, query: &SyncQuery) -> Result<SocketScope, Response> {
    let doc = query
        .doc
        .as_deref()
        .filter(|value| crate::valid_doc_id(value))
        .ok_or_else(|| {
            ApiError::bad_request("invalid_doc_id", "query parameter `doc` is required")
                .into_response()
        })?;
    let token = query
        .token
        .as_deref()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| share_error(AuthFailure::MissingToken))?;
    if crate::auth::is_access_token(token) {
        let scope = crate::auth::authenticate_ws_token(state, token, Some(doc))
            .map_err(|error| error.into_response())?;
        let session = state
            .store
            .get_session(&scope.session_id)
            .map_err(|error| ApiError::from(error).into_response())?
            .ok_or_else(|| {
                ApiError::new(
                    StatusCode::UNAUTHORIZED,
                    "session_revoked",
                    "the session has been revoked",
                )
                .into_response()
            })?;
        state
            .authorize_doc(Some(&session.user_id), doc)
            .map_err(|error| error.into_response())?;
        Ok(SocketScope {
            doc_id: doc.to_string(),
            owner: Some(session.user_id),
            permission: "write",
            share_id: None,
        })
    } else {
        let record = resolve_share(state, token).map_err(share_error)?;
        if record.doc_id != doc {
            return Err((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "wrong_document", "message": "令牌不属于这篇笔记" })),
            )
                .into_response());
        }
        Ok(SocketScope {
            doc_id: doc.to_string(),
            owner: None,
            permission: record.permission.as_str(),
            share_id: Some(record.share_id),
        })
    }
}

/// `GET /api/web/sync?doc=…&token=…`.
pub async fn sync_route(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SyncQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let scope = match resolve_socket_scope(&state, &query) {
        Ok(scope) => scope,
        Err(response) => return response,
    };
    let max = state.max_message_bytes;
    ws.max_message_size(max)
        .max_frame_size(max)
        .on_upgrade(move |socket| run_socket(socket, state, scope))
}

fn socket_json(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

async fn run_socket(mut socket: WebSocket, state: Arc<AppState>, scope: SocketScope) {
    let permission = match scope.live_permission(&state) {
        Ok(permission) => permission,
        Err(error) => {
            let _ = socket.send(socket_json(json!({"type":"error", "code":error.code(), "message":error.message()}))).await;
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
    };
    let mut current_permission = permission.as_str().to_string();
    let mut events = state.doc_events.subscribe();
    let mut last = state
        .doc_text_as(scope.owner.as_deref(), &scope.doc_id)
        .unwrap_or_default();
    let snapshot = json!({
        "type": "snapshot",
        "doc_id": scope.doc_id,
        "text": last,
        "permission": scope.permission,
    });
    if socket.send(socket_json(snapshot)).await.is_err() {
        return;
    }
    let mut policy_check = tokio::time::interval(Duration::from_millis(250));
    let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(payload))) => {
                        let Ok(value) = serde_json::from_str::<Value>(payload.as_str()) else {
                            continue;
                        };
                        match value.get("type").and_then(Value::as_str) {
                            Some("update") => {
                                let permission = match scope.live_permission(&state) {
                                    Ok(permission) => permission,
                                    Err(error) => {
                                        let _ = socket.send(socket_json(json!({"type":"error", "code":error.code(), "message":error.message()}))).await;
                                        let _ = socket.send(Message::Close(None)).await;
                                        break;
                                    }
                                };
                                if !permission.can_write() {
                                    let _ = socket.send(socket_json(json!({
                                        "type": "error",
                                        "code": "read_only",
                                        "message": "这个链接只允许阅读",
                                    }))).await;
                                    continue;
                                }
                                let text = value.get("text").and_then(Value::as_str).unwrap_or("");
                                if text.len() > state.max_message_bytes {
                                    let _ = socket.send(socket_json(json!({
                                        "type": "error",
                                        "code": "too_large",
                                    }))).await;
                                    continue;
                                }
                                match state.set_doc_text_as(scope.owner.as_deref(), &scope.doc_id, text) {
                                    Ok(_) => {
                                        last = text.to_string();
                                        let _ = socket.send(socket_json(json!({
                                            "type": "ack",
                                            "doc_id": scope.doc_id,
                                            "text": last,
                                        }))).await;
                                    }
                                    Err(error) => {
                                        let _ = socket.send(socket_json(json!({
                                            "type": "error",
                                            "code": "write_failed",
                                            "message": error.to_string(),
                                        }))).await;
                                    }
                                }
                            }
                            Some("ping") => {
                                let _ = socket.send(socket_json(json!({ "type": "pong" }))).await;
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            event = events.recv() => {
                match event {
                    Ok(DocChanged { doc_id }) if doc_id == scope.doc_id => {
                        if let Err(error) = scope.live_permission(&state) {
                            let _ = socket.send(socket_json(json!({"type":"error", "code":error.code(), "message":error.message()}))).await;
                            let _ = socket.send(Message::Close(None)).await;
                            break;
                        }
                        if let Ok(text) = state.doc_text_as(None, &scope.doc_id) {
                            if text != last {
                                last = text.clone();
                                let _ = socket.send(socket_json(json!({
                                    "type": "update",
                                    "doc_id": scope.doc_id,
                                    "text": text,
                                }))).await;
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            _ = policy_check.tick() => {
                match scope.live_permission(&state) {
                    Err(error) => {
                        let _ = socket.send(socket_json(json!({"type":"error", "code":error.code(), "message":error.message()}))).await;
                        let _ = socket.send(Message::Close(None)).await;
                        break;
                    }
                    Ok(permission) if permission.as_str() != current_permission => {
                        current_permission = permission.as_str().to_string();
                        let _ = socket.send(socket_json(json!({"type":"permission", "permission":permission.as_str()}))).await;
                    }
                    Ok(_) => {}
                }
            }
            _ = heartbeat.tick() => {
                if socket.send(socket_json(json!({ "type": "ping" }))).await.is_err() {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_are_iso_utc() {
        assert_eq!(iso_from_unix_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            iso_from_unix_ms(1_767_225_600_123),
            "2026-01-01T00:00:00.123Z"
        );
    }

    #[test]
    fn titles_come_from_the_first_meaningful_line() {
        assert_eq!(title_from_markdown("# 计划\n\n正文"), "计划");
        assert_eq!(title_from_markdown("\n\n> 引用开头"), "引用开头");
        assert_eq!(title_from_markdown(""), "无标题笔记");
    }

    #[test]
    fn manifest_record_keeps_next_id_ahead() {
        let mut manifest = VaultManifest::default();
        manifest.record(7, "七".into(), 1, 2, "v1".into(), 1, body_hash("七"));
        assert_eq!(manifest.next_id, 8);
        manifest.record(7, "七改".into(), 1, 3, "v2".into(), 2, body_hash("七改"));
        assert_eq!(manifest.notes.len(), 1);
        assert_eq!(manifest.entry(7).unwrap().title, "七改");
        assert_eq!(manifest.entry(7).unwrap().seq, 2);
        assert!(manifest.remove(7));
        assert!(manifest.notes.is_empty());
    }

    #[test]
    fn versions_are_strictly_monotonic_even_without_clock_progress() {
        // The old stamp was `iso_now_ms()`, so two saves inside one millisecond
        // (or one second, for the second-precision `updated_at`) could be
        // indistinguishable. The revision is what guarantees progress.
        let mut manifest = VaultManifest::default();
        manifest.record(3, "a".into(), 1, 1, version_for(1, 3), 1, body_hash("a"));
        let first = manifest.entry(3).unwrap().version.clone();
        manifest.record(3, "b".into(), 1, 1, version_for(2, 3), 2, body_hash("b"));
        let second = manifest.entry(3).unwrap().version.clone();
        assert_ne!(first, second);
    }
}
