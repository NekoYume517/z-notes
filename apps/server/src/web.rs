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

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, Request as HttpRequest, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::Json;
use axum::Router;
use serde::Deserialize;
use serde_json::{json, Value};
use tower_http::services::{ServeDir, ServeFile};

use crate::auth::{authenticate, AuthContext};
use crate::share::{AuthFailure, SharedQuery};
use crate::store::{now_unix, Permission, ShareRecord};
use crate::vault::{VaultFolder, VaultNote, VaultSnapshot};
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
/* Vault snapshot backing                                                     */
/* -------------------------------------------------------------------------- */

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
/* RPC                                                                        */
/* -------------------------------------------------------------------------- */

/// One command failure as the generated client expects it: the specta envelope
/// `{ status: "error", error: { code, message, detail } }` with a stable code.
pub(crate) struct RpcError {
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

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "INVALID_QUERY",
            message: message.into(),
            detail: None,
        }
    }

    pub(crate) fn not_found(message: impl Into<String>) -> Self {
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

    pub(crate) fn internal(message: impl Into<String>) -> Self {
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
    let actor = crate::history::actor_for_context(state, context);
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
            let user = state
                .store
                .get_user_by_id(user_id)
                .ok()
                .flatten();
            let email = user.as_ref().map(|user| user.email.clone());
            let role = user
                .as_ref()
                .map(|user| user.role.clone())
                .unwrap_or_else(|| context.role.clone());
            let is_admin = user
                .as_ref()
                .map(|user| user.is_admin())
                .unwrap_or(context.is_admin);
            let device = state
                .store
                .get_device(user_id, &context.device_id)
                .ok()
                .flatten();
            Ok(json!({
                "signed_in": true,
                "email": email,
                "user_id": user_id,
                "role": role,
                "is_admin": is_admin,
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
        // Every note operation reads and writes the account's vault snapshot
        // (`vault_snapshots`), the same JSON document desktop sync and the
        // `/api/vault` REST endpoints use. The legacy `vault:<user>` manifest
        // (and any `note-<id>` documents) are migrated on first read.
        "list_tree" => list_tree(state, user_id),
        "list_notes" => list_notes(state, user_id, args),
        "list_notes_page" => list_notes_page(state, user_id, args),
        "get_note" => get_note(state, user_id, args),
        "write_note" => {
            let note_id =
                arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
            let content = arg_str(args, "content").unwrap_or("");
            let expected = arg_str(args, "expectedMtime");
            write_note_value(state, &actor, user_id, note_id, content, expected)
        }
        "save_note" => {
            let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
            let markdown = blocks_to_markdown(args.get("blocks"));
            write_note_value(state, &actor, user_id, id, &markdown, None)?;
            Ok(note_dto(state, user_id, id).ok_or_else(|| RpcError::not_found("这条笔记不存在"))?)
        }
        "update_note_title" => update_note_title(state, &actor, user_id, args),
        "create_note" | "create_node" => create_note(state, &actor, user_id, args, command),
        "rename_node" | "move_node" | "reorder_node" => {
            node_mutation(state, &actor, user_id, args, command)
        }
        "delete_node" | "trash_node" => delete_node(state, &actor, user_id, args),
        "note_directory" => Ok(Value::String("notes".to_string())),
        "get_note_type" | "set_note_type" => note_type(state, &actor, user_id, args, command),
        "capture_note" => {
            let text = arg_str(args, "text").unwrap_or("");
            create_note_with_body(
                state,
                &actor,
                user_id,
                title_from_markdown(text),
                text,
                "text",
                None,
            )
        }
        "open_daily_note" => {
            let title = format!("日记 {}", arg_str(args, "date").unwrap_or(""));
            let value = create_note_with_body(state, &actor, user_id, title, "", "text", None)?;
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
        "search" => search_notes(state, user_id, args),

        /* --------------------- tags and other read paths -------------------- */
        "list_tags" => list_tags(state, user_id),
        "list_note_tags" => list_note_tags(state, user_id, args),
        "assign_tag" => assign_tag(state, &actor, user_id, args, true),
        "unassign_tag" => assign_tag(state, &actor, user_id, args, false),
        "list_links"
        | "list_backlinks"
        | "list_unresolved_links"
        | "complete_links"
        | "list_views"
        | "list_trash" => Ok(Value::Array(Vec::new())),
        "list_attachments" => list_attachments(state, user_id, args),
        "storage_usage" => storage_usage_value(state, user_id),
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

        /* ------------------------- AI assistant (server) --------------------- */
        // Browser AI assistant (Phase 2): provider config / preferences live
        // in the account snapshot, chat streams over `POST /api/ai/chat`, and
        // usage rows are per account (schema migration 9).
        "preferences_get" => crate::ai::rpc_preferences_get(state, user_id),
        "preferences_update" => crate::ai::rpc_preferences_update(state, &actor, user_id, args),
        "ai_config_update" => crate::ai::rpc_ai_config_update(state, &actor, user_id, args),
        "ai_list_models" => crate::ai::rpc_ai_list_models(state, user_id, args).await,
        "ai_summarize" => crate::ai::rpc_ai_summarize(state, user_id, args).await,
        "ai_usage_summary" => crate::ai::rpc_ai_usage_summary(state, user_id, args),
        "ai_cancel" => crate::ai::rpc_ai_cancel(user_id, args),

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

/// Resolve the web-editor id for a snapshot note uid (persistent mapping).
fn note_id_for(state: &AppState, user_id: &str, uid: &str) -> Result<i64, RpcError> {
    state
        .store
        .resolve_vault_node_id(user_id, uid, false)
        .map_err(|error| RpcError::internal(error.to_string()))
}

/// Resolve the web-editor id for a snapshot folder uid (negative).
fn folder_id_for(state: &AppState, user_id: &str, uid: &str) -> Result<i64, RpcError> {
    state
        .store
        .resolve_vault_node_id(user_id, uid, true)
        .map_err(|error| RpcError::internal(error.to_string()))
}

/// Persist a snapshot mutation made through the RPC and broadcast it.
/// Attribution and history versions are refreshed by `save_locked_by` using
/// the acting request identity.
fn commit_snapshot(
    state: &AppState,
    actor: &crate::history::Actor,
    user_id: &str,
    snapshot: &mut VaultSnapshot,
) -> Result<i64, RpcError> {
    crate::vault::save_locked_by(
        state,
        user_id,
        snapshot,
        Some(&actor.author),
        Some(&actor.device),
    )
    .map_err(RpcError::internal)
}

fn node_view_from_folder(state: &AppState, user_id: &str, folder: &VaultFolder) -> Result<Value, RpcError> {
    let id = folder_id_for(state, user_id, &folder.uid)?;
    let parent_id = match &folder.parent_uid {
        Some(parent) => Some(folder_id_for(state, user_id, parent)?),
        None => None,
    };
    let created = if folder.created_at.trim().is_empty() {
        iso_now_ms()
    } else {
        folder.created_at.clone()
    };
    Ok(json!({
        "id": id,
        "uid": folder.uid,
        "parent_id": parent_id,
        "node_type": "folder",
        "title": folder.title,
        "icon": null,
        "sort": folder.sort,
        "created_at": created,
        "updated_at": created,
        "deleted": false,
    }))
}

fn node_view_from_note(state: &AppState, user_id: &str, note: &VaultNote) -> Result<Value, RpcError> {
    let id = note_id_for(state, user_id, &note.uid)?;
    let parent_id = match &note.parent_uid {
        Some(parent) => Some(folder_id_for(state, user_id, parent)?),
        None => None,
    };
    Ok(json!({
        "id": id,
        "uid": note.uid,
        "parent_id": parent_id,
        "node_type": "note",
        "title": note.title,
        "icon": note.icon,
        "sort": note.sort,
        "created_at": note.created_at,
        "updated_at": note.updated_at,
        "deleted": false,
    }))
}

fn summary_from_note(state: &AppState, user_id: &str, note: &VaultNote) -> Result<Value, RpcError> {
    let id = note_id_for(state, user_id, &note.uid)?;
    let parent_id = match &note.parent_uid {
        Some(parent) => Some(folder_id_for(state, user_id, parent)?),
        None => None,
    };
    Ok(json!({
        "id": id,
        "uid": note.uid,
        "parent_id": parent_id,
        "title": note.title,
        "sort": note.sort,
        "created_at": note.created_at,
        "updated_at": note.updated_at,
    }))
}

/// `list_tree`: root entry (`web-root`) + flattened folders and notes in tree
/// order with depths.
fn list_tree(state: &Arc<AppState>, user_id: &str) -> Result<Value, RpcError> {
    let _guard = crate::vault::lock();
    let (snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let now = iso_now_ms();
    let root = json!({
        "node": {
            "id": 0,
            "uid": "web-root",
            "parent_id": null,
            "node_type": "folder",
            "title": "全部笔记",
            "icon": null,
            "sort": 0,
            "created_at": now,
            "updated_at": now,
            "deleted": false,
        },
        "depth": 0,
    });
    // Build adjacency: parent id (0 = root) → rows sorted by (sort, id).
    let mut children: HashMap<i64, Vec<(i64, i64, Value)>> = HashMap::new();
    for folder in &snapshot.folders {
        let view = node_view_from_folder(state, user_id, folder)?;
        let id = view["id"].as_i64().unwrap_or_default();
        let parent = view["parent_id"].as_i64().unwrap_or(0);
        let sort = view["sort"].as_i64().unwrap_or(0);
        children.entry(parent).or_default().push((sort, id, view));
    }
    for note in &snapshot.notes {
        let view = node_view_from_note(state, user_id, note)?;
        let id = view["id"].as_i64().unwrap_or_default();
        let parent = view["parent_id"].as_i64().unwrap_or(0);
        let sort = view["sort"].as_i64().unwrap_or(0);
        children.entry(parent).or_default().push((sort, id, view));
    }
    let mut tree = vec![root];
    let mut stack: Vec<(i64, usize, Value)> = vec![(0, 0, Value::Null)];
    let mut guard = 0usize;
    while let Some((id, depth, node)) = stack.pop() {
        guard += 1;
        if guard > 100_000 {
            break;
        }
        if id != 0 {
            tree.push(json!({ "node": node, "depth": depth }));
        }
        if let Some(mut rows) = children.remove(&id) {
            rows.sort_by_key(|(sort, id, _)| (*sort, *id));
            for (_, child, row) in rows.into_iter().rev() {
                stack.push((child, depth + 1, row));
            }
        }
    }
    Ok(Value::Array(tree))
}

fn sorted_notes<'a>(snapshot: &'a VaultSnapshot, sort: &str, desc: bool) -> Vec<&'a VaultNote> {
    let mut notes: Vec<&VaultNote> = snapshot.notes.iter().collect();
    if sort == "title" {
        notes.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.uid.cmp(&b.uid)));
    } else if sort == "created" {
        notes.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.uid.cmp(&b.uid))
        });
    } else {
        notes.sort_by(|a, b| {
            a.updated_at
                .cmp(&b.updated_at)
                .then_with(|| a.uid.cmp(&b.uid))
        });
    }
    if desc {
        notes.reverse();
    }
    notes
}

type NotePage = (Vec<Value>, Option<Value>, bool);

fn page_of_notes(
    state: &AppState,
    user_id: &str,
    snapshot: &VaultSnapshot,
    sort: &str,
    desc: bool,
    limit: usize,
    cursor: Option<&Value>,
) -> Result<NotePage, RpcError> {
    let all = sorted_notes(snapshot, sort, desc);
    let start = match cursor {
        Some(cursor) => {
            let cursor_id = cursor.get("id").and_then(Value::as_i64);
            match cursor_id {
                Some(id) => {
                    let cursor_uid = state.store.vault_uid_for_id(user_id, id).ok().flatten();
                    match cursor_uid.and_then(|uid| all.iter().position(|n| n.uid == uid)) {
                        Some(position) => position + 1,
                        None => 0,
                    }
                }
                None => 0,
            }
        }
        None => 0,
    };
    let end = (start + limit).min(all.len());
    let page: Vec<VaultNote> = all
        .get(start..end)
        .map(|slice| slice.iter().map(|n| (*n).clone()).collect())
        .unwrap_or_default();
    let has_more = end < all.len();
    let mut views = Vec::with_capacity(page.len());
    for note in &page {
        views.push(summary_from_note(state, user_id, note)?);
    }
    let next_cursor = if has_more {
        page.last().map(|note| {
            let id = state
                .store
                .resolve_vault_node_id(user_id, &note.uid, false)
                .unwrap_or(0);
            json!({ "sort_value": note.updated_at, "id": id })
        })
    } else {
        None
    };
    Ok((views, next_cursor, has_more))
}

fn list_notes(state: &Arc<AppState>, user_id: &str, args: &Value) -> Result<Value, RpcError> {
    let _guard = crate::vault::lock();
    let (snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let page = args.get("page").cloned().unwrap_or_else(|| json!({}));
    let sort = page.get("sort").and_then(Value::as_str).unwrap_or("updated");
    let desc = page.get("desc").and_then(Value::as_bool).unwrap_or(true);
    let limit = page
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 200) as usize)
        .unwrap_or(50);
    let (views, next_cursor, has_more) =
        page_of_notes(state, user_id, &snapshot, sort, desc, limit, page.get("cursor"))?;
    Ok(json!({
        "notes": views,
        "next_cursor": next_cursor,
        "has_more": has_more,
    }))
}

fn list_notes_page(state: &Arc<AppState>, user_id: &str, args: &Value) -> Result<Value, RpcError> {
    let _guard = crate::vault::lock();
    let (snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let page = args.get("page").cloned().unwrap_or_else(|| json!({}));
    let filter = page.get("filter").cloned().unwrap_or_else(|| json!({}));
    let sort = filter.get("sort").and_then(Value::as_str).unwrap_or("updated");
    let desc = filter.get("desc").and_then(Value::as_bool).unwrap_or(true);
    let limit = page
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 200) as usize)
        .unwrap_or(50);
    let (views, next_cursor, _has_more) =
        page_of_notes(state, user_id, &snapshot, sort, desc, limit, page.get("cursor"))?;
    Ok(json!({
        "items": views,
        "total": snapshot.notes.len(),
        "next_cursor": next_cursor,
    }))
}

fn snapshot_note<'a>(snapshot: &'a VaultSnapshot, uid: &str) -> Option<&'a VaultNote> {
    snapshot.notes.iter().find(|n| n.uid == uid)
}

/// The full note rendering: the Markdown body as one raw block, which the
/// desktop shell's `blocksToMarkdown` emits verbatim.
fn note_dto(state: &AppState, user_id: &str, note_id: u64) -> Option<Value> {
    let _guard = crate::vault::lock();
    let (snapshot, _) = crate::vault::load_locked(state, user_id).ok()?;
    let uid = state
        .store
        .vault_uid_for_id(user_id, note_id as i64)
        .ok()
        .flatten()?;
    let note = snapshot_note(&snapshot, &uid)?;
    Some(note_dto_from(state, user_id, note))
}

fn note_dto_from(state: &AppState, user_id: &str, note: &VaultNote) -> Value {
    let node = node_view_from_note(state, user_id, note).unwrap_or_else(|_| json!({}));
    json!({
        "node": node,
        "blocks": [{
            "id": 1,
            "uid": format!("block-{}", note.uid),
            "block_type": "raw_block",
            "sort": 0,
            "content": note.markdown,
            "props": "{}",
            "parent_block_id": null,
        }],
    })
}

/// Find the snapshot note for a web id; `NOT_FOUND` when absent.
fn note_for_id(
    state: &AppState,
    user_id: &str,
    note_id: u64,
) -> Result<(VaultSnapshot, String), RpcError> {
    let (snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let uid = state
        .store
        .vault_uid_for_id(user_id, note_id as i64)
        .map_err(|error| RpcError::internal(error.to_string()))?
        .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
    if !snapshot.notes.iter().any(|n| n.uid == uid) {
        return Err(RpcError::not_found("这条笔记不存在"));
    }
    Ok((snapshot, uid))
}

/// Storage breakdown for the browser workspace: the account's snapshot notes
/// plus its attachment rows (reference-based; shared global blobs are counted
/// once per account), with the server database size.
fn storage_usage_value(state: &AppState, user_id: &str) -> Result<Value, RpcError> {
    let _guard = crate::vault::lock();
    let (snapshot, _exists) =
        crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let attachments = state
        .store
        .list_vault_attachments(user_id)
        .map_err(|error| RpcError::internal(error.to_string()))?;
    let db_bytes = state
        .store
        .database_bytes()
        .map(|value| value.max(0) as u64)
        .unwrap_or(0);
    let usage = crate::storage::account_storage_usage(&snapshot, &attachments, db_bytes);
    serde_json::to_value(&usage).map_err(|error| RpcError::internal(error.to_string()))
}

/// `list_attachments` for the browser workspace: rows uploaded for the note
/// whose numeric web id is passed in `filter.node_id` (the desktop manager
/// shape, so `loadNoteAttachmentSizes` can recover byte sizes for cards).
fn list_attachments(
    state: &Arc<AppState>,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let filter = args
        .get("filter")
        .cloned()
        .or_else(|| args.get("page").cloned())
        .unwrap_or_else(|| json!({}));
    let node_id = filter
        .get("node_id")
        .or_else(|| filter.get("nodeId"))
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_i64().and_then(|n| u64::try_from(n).ok()))
                .or_else(|| value.as_str()?.parse().ok())
        });
    let offset = filter
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let limit = filter
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 1000) as usize)
        .unwrap_or(100);
    let mut items: Vec<Value> = Vec::new();
    if let Some(node_id) = node_id {
        let uid = state
            .store
            .vault_uid_for_id(user_id, node_id as i64)
            .map_err(|error| RpcError::internal(error.to_string()))?;
        if let Some(uid) = uid {
            let rows = state
                .store
                .list_vault_attachments_for_note(user_id, &uid)
                .map_err(|error| RpcError::internal(error.to_string()))?;
            for (index, row) in rows.into_iter().enumerate() {
                items.push(json!({
                    "id": index as i64 + 1,
                    "uid": format!("web-attachment-{}", row.name),
                    "node_id": node_id,
                    "hash": row.hash,
                    "mime": row.mime,
                    "size": row.size,
                    "path": format!("assets/{}", row.name),
                    "filename": row.name,
                    "created_at": iso_from_unix_ms(row.created_at.saturating_mul(1000)),
                }));
            }
        }
    }
    let total = items.len();
    let page: Vec<Value> = items.into_iter().skip(offset).take(limit).collect();
    let has_more = offset + page.len() < total;
    Ok(json!({
        "items": page,
        "total": total,
        "offset": offset,
        "limit": limit,
        "has_more": has_more,
    }))
}

fn get_note(state: &Arc<AppState>, user_id: &str, args: &Value) -> Result<Value, RpcError> {
    let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
    let _guard = crate::vault::lock();
    let (snapshot, uid) = note_for_id(state, user_id, id)?;
    let note = snapshot_note(&snapshot, &uid)
        .cloned()
        .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
    Ok(note_dto_from(state, user_id, &note))
}

/// Write one note body under an optimistic-concurrency stamp.
///
/// The snapshot row is updated (markdown, title derived from the body,
/// `updated_at` advanced, snapshot version bumped and broadcast). The write is
/// also projected onto the `note-<id>` document so native `/sync` sockets and
/// existing shares keep seeing the same content.
fn write_note_value(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    note_id: u64,
    content: &str,
    expected: Option<&str>,
) -> Result<Value, RpcError> {
    let new_version;
    {
        let _guard = crate::vault::lock();
        let (mut snapshot, _) =
            crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
        let uid = state
            .store
            .vault_uid_for_id(user_id, note_id as i64)
            .map_err(|error| RpcError::internal(error.to_string()))?
            .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
        let Some(index) = snapshot.notes.iter().position(|n| n.uid == uid) else {
            return Err(RpcError::not_found("这条笔记不存在"));
        };
        let current = snapshot.notes[index].updated_at.clone();
        if let Some(expected) = expected {
            if !expected.is_empty() && expected != current {
                // Idempotent retry: a client (e.g. the signed-in web editor)
                // may have already pushed this exact body through the
                // realtime `note-text` channel, which advanced `updated_at`.
                // Writing the same content again under the old stamp is not a
                // conflict: answer with the current revision, leave the
                // snapshot (and its version) untouched.
                if snapshot.notes[index].markdown != content {
                    return Err(RpcError::conflict("笔记已被外部修改。", current));
                }
            }
        }
        let changed = snapshot.notes[index].markdown != content;
        if changed {
            snapshot.notes[index].markdown = content.to_string();
            snapshot.notes[index].title = title_from_markdown(content);
            snapshot.notes[index].updated_at = crate::vault::next_stamp(&current);
            commit_snapshot(state, actor, user_id, &mut snapshot)?;
        }
        new_version = snapshot.notes[index].updated_at.clone();
        let _ = state.store.resolve_vault_node_id(user_id, &uid, false);
    }
    // Project the body onto the shared `note-<id>` document so `/sync` and
    // shares see the same content. The post-write hook sees the snapshot
    // already carries `content` and does not bump again.
    project_note_doc(state, user_id, note_id, content);
    Ok(json!({ "note_id": note_id, "mtime": new_version }))
}

/// Best-effort projection of a snapshot note body onto its `note-<id>`
/// document (ignored when the doc already holds the text).
fn project_note_doc(state: &Arc<AppState>, user_id: &str, note_id: u64, content: &str) {
    let doc_id = note_doc_id(note_id);
    match state.doc_text_as(Some(user_id), &doc_id) {
        Ok(existing) if existing == content => return,
        Ok(_) => {}
        Err(AppError::AccessDenied) => return,
        Err(_) => {}
    }
    let _ = crate::vault::set_note_doc_text_atomic(&state, Some(user_id), &doc_id, content, None);
}

fn update_note_title(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
    let title = arg_str(args, "title").unwrap_or("无标题笔记").trim().to_string();
    let dto;
    {
        let _guard = crate::vault::lock();
        let (mut snapshot, uid) = note_for_id(state, user_id, id)?;
        let index = snapshot
            .notes
            .iter()
            .position(|n| n.uid == uid)
            .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
        let current = snapshot.notes[index].updated_at.clone();
        if snapshot.notes[index].title != title {
            snapshot.notes[index].title = title;
            snapshot.notes[index].updated_at = crate::vault::next_stamp(&current);
            commit_snapshot(state, actor, user_id, &mut snapshot)?;
        }
        dto = note_dto_from(state, user_id, &snapshot.notes[index]);
    }
    Ok(dto)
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

fn requested_kind(args: &Value) -> Result<String, RpcError> {
    match arg_str(args, "noteType").unwrap_or("text") {
        kind @ ("text" | "task" | "board" | "table" | "whiteboard") => Ok(kind.to_string()),
        _ => Err(RpcError::invalid("未知笔记类型")),
    }
}

/// Resolve a caller-provided parent id (folder id) to a snapshot folder uid.
/// `None` (root) resolves to the default folder uid.
fn folder_uid_for_parent(
    state: &AppState,
    user_id: &str,
    snapshot: &mut VaultSnapshot,
    parent_id: Option<i64>,
) -> Result<String, RpcError> {
    let Some(parent_id) = parent_id.filter(|id| *id != 0) else {
        let now = iso_now_ms();
        return Ok(crate::vault::ensure_default_folder(snapshot, &now));
    };
    if parent_id >= 0 {
        // A positive parent id is a note, not a folder.
        return Err(RpcError::invalid("上级必须是文件夹"));
    }
    let uid = state
        .store
        .vault_uid_for_id(user_id, parent_id)
        .map_err(|error| RpcError::internal(error.to_string()))?
        .ok_or_else(|| RpcError::invalid("上级必须是文件夹"))?;
    if !snapshot.folders.iter().any(|f| f.uid == uid) {
        return Err(RpcError::invalid("上级必须是文件夹"));
    }
    Ok(uid)
}

fn parent_arg(args: &Value, key: &str) -> Result<Option<i64>, RpcError> {
    if args.get(key).is_none() || args[key].is_null() {
        return Ok(None);
    }
    args[key]
        .as_i64()
        .map(Some)
        .ok_or_else(|| RpcError::invalid("文件夹编号无效"))
}

fn create_note(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    args: &Value,
    command: &str,
) -> Result<Value, RpcError> {
    let parent_id = parent_arg(args, "parentId")?;
    let title = arg_str(args, "title").unwrap_or("无标题笔记").trim().to_owned();
    if title.is_empty() {
        return Err(RpcError::invalid("名称不能为空"));
    }
    if command == "create_node" && arg_str(args, "nodeType") == Some("folder") {
        let view;
        {
            let _guard = crate::vault::lock();
            let (mut snapshot, _) =
                crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
            let parent_uid = match parent_id {
                None | Some(0) => None,
                Some(id) if id < 0 => {
                    Some(folder_uid_for_parent(state, user_id, &mut snapshot, Some(id))?)
                }
                Some(_) => return Err(RpcError::invalid("上级必须是文件夹")),
            };
            let used: std::collections::HashSet<String> = snapshot
                .folders
                .iter()
                .map(|f| f.uid.clone())
                .chain(snapshot.notes.iter().map(|n| n.uid.clone()))
                .collect();
            let mut candidate = format!("f-{}", hex::encode(random_bytes(8)));
            while used.contains(&candidate) {
                candidate = format!("f-{}", hex::encode(random_bytes(8)));
            }
            let max_sort = snapshot
                .folders
                .iter()
                .filter(|f| f.parent_uid == parent_uid)
                .map(|f| f.sort)
                .max()
                .unwrap_or(-1);
            let folder = VaultFolder {
                uid: candidate,
                parent_uid,
                title,
                sort: max_sort.saturating_add(1),
                created_at: iso_now_ms(),
            };
            snapshot.folders.push(folder.clone());
            commit_snapshot(state, actor, user_id, &mut snapshot)?;
            view = node_view_from_folder(state, user_id, &folder)?;
        }
        return Ok(view);
    }
    let content = arg_str(args, "content").unwrap_or("");
    let value = create_note_with_body(
        state,
        actor,
        user_id,
        title,
        content,
        &requested_kind(args)?,
        parent_id,
    )?;
    if command == "create_node" {
        Ok(value["node"].clone())
    } else {
        Ok(value)
    }
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; len];
    if getrandom::fill(&mut bytes).is_err() {
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = (unix_millis() as u64).wrapping_add(index as u64) as u8;
        }
    }
    bytes
}

/// Create a note in the snapshot (in the default folder when `parent_id` is
/// root), bind a globally unique web id and project the body onto its
/// `note-<id>` document.
fn create_note_with_body(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    title: String,
    content: &str,
    kind: &str,
    parent_id: Option<i64>,
) -> Result<Value, RpcError> {
    let note_id;
    {
        let _guard = crate::vault::lock();
        let (mut snapshot, _) =
            crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
        let parent_uid = folder_uid_for_parent(state, user_id, &mut snapshot, parent_id)?;
        let sort = snapshot
            .notes
            .iter()
            .filter(|n| n.parent_uid.as_deref() == Some(parent_uid.as_str()))
            .count() as i64;
        // Allocate the globally unique id first so the uid can be derived from
        // it (`n-<id>`), keeping legacy-style uids while staying stable.
        let max_local = state
            .store
            .max_vault_note_id()
            .map_err(|e| RpcError::internal(e.to_string()))?;
        let max_docs = state
            .store
            .max_note_id()
            .map_err(|e| RpcError::internal(e.to_string()))?;
        let next_id = max_local.max(max_docs).saturating_add(1).max(1);
        let uid = format!("n-{next_id}");
        state
            .store
            .bind_vault_node_id(user_id, &uid, next_id as i64)
            .map_err(|e| RpcError::internal(e.to_string()))?;
        let now = iso_now_ms();
        let note = VaultNote {
            uid,
            parent_uid: Some(parent_uid),
            title,
            note_type: kind.to_string(),
            icon: None,
            sort,
            created_at: now.clone(),
            updated_at: now,
            markdown: content.to_string(),
            tags: Vec::new(),
            attributes: serde_json::Map::new(),
            attribution: serde_json::Map::new(),
        };
        snapshot.notes.push(note);
        commit_snapshot(state, actor, user_id, &mut snapshot)?;
        note_id = next_id;
    }
    project_note_doc(state, user_id, note_id, content);
    note_dto(state, user_id, note_id).ok_or_else(|| RpcError::internal("created note missing"))
}

fn node_mutation(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    args: &Value,
    command: &str,
) -> Result<Value, RpcError> {
    let id = args["id"]
        .as_i64()
        .ok_or_else(|| RpcError::invalid("id is required"))?;
    let title = arg_str(args, "title").unwrap_or("").trim().to_string();
    let sort = args["newSort"].as_i64().unwrap_or_default();
    if command == "rename_node" && title.is_empty() {
        return Err(RpcError::invalid("名称不能为空"));
    }
    let _guard = crate::vault::lock();
    let (mut snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let uid = state
        .store
        .vault_uid_for_id(user_id, id)
        .map_err(|error| RpcError::internal(error.to_string()))?
        .ok_or_else(|| RpcError::not_found("找不到节点"))?;
    if id < 0 {
        let index = snapshot
            .folders
            .iter()
            .position(|f| f.uid == uid)
            .ok_or_else(|| RpcError::not_found("找不到文件夹"))?;
        match command {
            "rename_node" => snapshot.folders[index].title = title,
            "move_node" => {
                let parent = parent_arg(args, "newParentId")?;
                let parent_uid = match parent {
                    None | Some(0) => None,
                    Some(parent_id) if parent_id < 0 => {
                        let candidate =
                            folder_uid_for_parent(state, user_id, &mut snapshot, Some(parent_id))?;
                        // Break cycles: the target must not be this folder or a descendant.
                        if candidate == uid || folder_is_descendant(&snapshot, &candidate, &uid) {
                            return Err(RpcError::invalid("不能移动到自身或子目录"));
                        }
                        Some(candidate)
                    }
                    Some(_) => return Err(RpcError::invalid("上级必须是文件夹")),
                };
                snapshot.folders[index].parent_uid = parent_uid;
            }
            _ => snapshot.folders[index].sort = sort,
        }
        let folder = snapshot.folders[index].clone();
        commit_snapshot(state, actor, user_id, &mut snapshot)?;
        return node_view_from_folder(state, user_id, &folder);
    }
    let index = snapshot
        .notes
        .iter()
        .position(|n| n.uid == uid)
        .ok_or_else(|| RpcError::not_found("找不到笔记"))?;
    let new_stamp = crate::vault::next_stamp(&snapshot.notes[index].updated_at);
    match command {
        "rename_node" => snapshot.notes[index].title = title,
        "move_node" => {
            let parent = parent_arg(args, "newParentId")?;
            let parent_uid = folder_uid_for_parent(state, user_id, &mut snapshot, parent)?;
            snapshot.notes[index].parent_uid = Some(parent_uid);
        }
        _ => snapshot.notes[index].sort = sort,
    }
    snapshot.notes[index].updated_at = new_stamp;
    let note = snapshot.notes[index].clone();
    commit_snapshot(state, actor, user_id, &mut snapshot)?;
    node_view_from_note(state, user_id, &note)
}

fn folder_is_descendant(snapshot: &VaultSnapshot, candidate: &str, ancestor: &str) -> bool {
    let mut cursor = Some(candidate.to_string());
    let mut guard = 0;
    while let Some(current) = cursor {
        guard += 1;
        if guard > 1024 {
            return true;
        }
        if current == ancestor {
            return true;
        }
        cursor = snapshot
            .folders
            .iter()
            .find(|f| f.uid == current)
            .and_then(|f| f.parent_uid.clone());
    }
    false
}

fn delete_node(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    args: &Value,
) -> Result<Value, RpcError> {
    let id = args["id"]
        .as_i64()
        .ok_or_else(|| RpcError::invalid("id is required"))?;
    let _guard = crate::vault::lock();
    let (mut snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let uid = state
        .store
        .vault_uid_for_id(user_id, id)
        .map_err(|error| RpcError::internal(error.to_string()))?
        .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
    if id < 0 {
        if snapshot
            .notes
            .iter()
            .any(|n| n.parent_uid.as_deref() == Some(uid.as_str()))
            || snapshot
                .folders
                .iter()
                .any(|f| f.parent_uid.as_deref() == Some(uid.as_str()))
        {
            return Err(RpcError::invalid("请先移出文件夹中的内容"));
        }
        let before = snapshot.folders.len();
        snapshot.folders.retain(|f| f.uid != uid);
        if before == snapshot.folders.len() {
            return Err(RpcError::not_found("找不到文件夹"));
        }
        commit_snapshot(state, actor, user_id, &mut snapshot)?;
        return Ok(Value::Bool(true));
    }
    let before = snapshot.notes.len();
    snapshot.notes.retain(|n| n.uid != uid);
    if before == snapshot.notes.len() {
        return Err(RpcError::not_found("这条笔记不存在"));
    }
    commit_snapshot(state, actor, user_id, &mut snapshot)?;
    Ok(Value::Bool(true))
}

fn note_type(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    args: &Value,
    command: &str,
) -> Result<Value, RpcError> {
    let id = arg_id(args, "id").ok_or_else(|| RpcError::invalid("id is required"))?;
    let _guard = crate::vault::lock();
    let (mut snapshot, uid) = note_for_id(state, user_id, id)?;
    let index = snapshot
        .notes
        .iter()
        .position(|n| n.uid == uid)
        .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
    let from = if snapshot.notes[index].note_type.is_empty() {
        "text".to_owned()
    } else {
        snapshot.notes[index].note_type.clone()
    };
    if command == "get_note_type" {
        return Ok(Value::String(from));
    }
    let to = requested_kind(args)?;
    snapshot.notes[index].note_type = to.clone();
    snapshot.notes[index].updated_at = crate::vault::next_stamp(&snapshot.notes[index].updated_at);
    commit_snapshot(state, actor, user_id, &mut snapshot)?;
    let note = snapshot.notes[index].clone();
    Ok(json!({
        "from": from,
        "to": to,
        "warnings": [],
        "note": note_dto_from(state, user_id, &note),
    }))
}

fn search_notes(state: &Arc<AppState>, user_id: &str, args: &Value) -> Result<Value, RpcError> {
    let query = arg_str(args, "query").unwrap_or("").to_lowercase();
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1, 100) as usize)
        .unwrap_or(50);
    let _guard = crate::vault::lock();
    let (snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let mut items = Vec::new();
    for note in &snapshot.notes {
        if items.len() >= limit {
            break;
        }
        let (matched, snippet) = if note.title.to_lowercase().contains(&query) {
            ("title", note.title.clone())
        } else if note
            .tags
            .iter()
            .any(|tag| tag.to_lowercase().contains(&query))
        {
            ("tag", note.tags.join(", "))
        } else {
            match note.markdown.to_lowercase().find(&query) {
                Some(position) => {
                    let start = position.saturating_sub(30);
                    let end = (position + query.len() + 30).min(note.markdown.len());
                    let snippet = note
                        .markdown
                        .get(start..end)
                        .unwrap_or_default()
                        .replace('\n', " ");
                    ("body", snippet)
                }
                None => continue,
            }
        };
        let id = note_id_for(state, user_id, &note.uid)?;
        items.push(json!({
            "node_id": id,
            "uid": note.uid,
            "title": note.title,
            "matched": matched,
            "snippet": snippet,
            "targets": [{ "snippet": snippet, "anchor": 0 }],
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

fn list_tags(state: &Arc<AppState>, user_id: &str) -> Result<Value, RpcError> {
    let _guard = crate::vault::lock();
    let (snapshot, _) = crate::vault::load_locked(state, user_id).map_err(RpcError::internal)?;
    let mut counts: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    for note in &snapshot.notes {
        for tag in &note.tags {
            if !tag.trim().is_empty() {
                *counts.entry(tag.clone()).or_default() += 1;
            }
        }
    }
    let rows: Vec<Value> = counts
        .into_iter()
        .map(|(path, count)| {
            let name = path.rsplit('/').next().unwrap_or(&path).to_string();
            let depth = path.matches('/').count();
            json!({ "path": path, "name": name, "depth": depth, "color": null, "count": count })
        })
        .collect();
    Ok(Value::Array(rows))
}

fn list_note_tags(state: &Arc<AppState>, user_id: &str, args: &Value) -> Result<Value, RpcError> {
    let id = arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
    let _guard = crate::vault::lock();
    let (snapshot, uid) = note_for_id(state, user_id, id)?;
    let tags = snapshot_note(&snapshot, &uid)
        .map(|n| n.tags.clone())
        .unwrap_or_default();
    Ok(json!(tags))
}

fn assign_tag(
    state: &Arc<AppState>,
    actor: &crate::history::Actor,
    user_id: &str,
    args: &Value,
    assign: bool,
) -> Result<Value, RpcError> {
    let id = arg_id(args, "noteId").ok_or_else(|| RpcError::invalid("noteId is required"))?;
    let tag = arg_str(args, "tag").unwrap_or("").trim().to_string();
    if tag.is_empty() {
        return Err(RpcError::invalid("标签不能为空"));
    }
    let _guard = crate::vault::lock();
    let (mut snapshot, uid) = note_for_id(state, user_id, id)?;
    let index = snapshot
        .notes
        .iter()
        .position(|n| n.uid == uid)
        .ok_or_else(|| RpcError::not_found("这条笔记不存在"))?;
    let changed = if assign {
        if snapshot.notes[index].tags.iter().any(|t| t == &tag) {
            false
        } else {
            snapshot.notes[index].tags.push(tag.clone());
            true
        }
    } else {
        let before = snapshot.notes[index].tags.len();
        snapshot.notes[index].tags.retain(|t| t != &tag);
        before != snapshot.notes[index].tags.len()
    };
    if changed {
        snapshot.notes[index].updated_at = crate::vault::next_stamp(&snapshot.notes[index].updated_at);
        commit_snapshot(state, actor, user_id, &mut snapshot)?;
    }
    Ok(json!(snapshot.notes[index].tags))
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
    // Temporary shares carry the original note title (the local note's title
    // is metadata, not necessarily the first line of its Markdown body).
    let stored_title = if crate::temp_share::is_temp_doc_id(&record.doc_id) {
        state
            .store
            .get_temp_share(&record.doc_id)
            .ok()
            .flatten()
            .map(|row| row.title)
            .unwrap_or_default()
    } else {
        String::new()
    };
    let title = if stored_title.trim().is_empty() {
        title_from_markdown(&text)
    } else {
        stored_title
    };
    Json(json!({
        "doc_id": record.doc_id,
        "permission": record.permission,
        "title": title,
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
    match crate::vault::set_note_doc_text_atomic(&state, None, &record.doc_id, &body.text, body.base_text.as_deref()) {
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
    /// Optional temporary-share owner credential (`zt1.…`). Only a valid
    /// owner token for a `temp-…` document promotes the socket's presence
    /// identity to the share owner (name「分享者」, device「Z-Notes 桌面端」);
    /// invalid or absent tokens leave it as an ordinary share guest.
    pub owner_token: Option<String>,
    /// `1` / `true`: the socket only carries presence frames (no initial text
    /// snapshot, no document update fan-out, no permission frames, no text
    /// writes). Used by the desktop owner's temporary-share presence room.
    pub presence_only: Option<String>,
}

fn truthy_query_flag(value: Option<&str>) -> bool {
    matches!(
        value.map(|raw| raw.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes")
    )
}

/// Credential resolved for one browser sync socket.
struct SocketScope {
    doc_id: String,
    /// `Some(user)` for an account socket (ownership enforced), `None` for a
    /// share socket (already scoped to one document).
    owner: Option<String>,
    permission: &'static str,
    share_id: Option<String>,
    /// Server-resolved device label for presence (account sockets only; share
    /// guests present as「浏览器」, the temporary-share owner as
    /// 「Z-Notes 桌面端」).
    device: String,
    /// True when a temporary-share owner token was presented and verified.
    temp_owner: bool,
    /// True when the socket only relays presence (no document text frames).
    presence_only: bool,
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
        let device = state
            .store
            .get_device(&session.user_id, &session.device_id)
            .ok()
            .flatten()
            .map(|device| crate::vault::presence_device_label(&device.name, &device.platform))
            .unwrap_or_else(|| "浏览器".to_string());
        Ok(SocketScope {
            doc_id: doc.to_string(),
            owner: Some(session.user_id),
            permission: "write",
            share_id: None,
            device,
            temp_owner: false,
            presence_only: truthy_query_flag(query.presence_only.as_deref()),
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
        let mut temp_owner = false;
        let mut device = "浏览器".to_string();
        if crate::temp_share::is_temp_doc_id(&record.doc_id) {
            if let Some(presented) = query
                .owner_token
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                if let Ok(Some(temp)) = state.store.get_temp_share(&record.doc_id) {
                    if crate::temp_share::owner_token_matches(&temp, presented) {
                        temp_owner = true;
                        device = "Z-Notes 桌面端".to_string();
                    }
                }
            }
        }
        Ok(SocketScope {
            doc_id: doc.to_string(),
            owner: None,
            permission: record.permission.as_str(),
            share_id: Some(record.share_id),
            device,
            temp_owner,
            presence_only: truthy_query_flag(query.presence_only.as_deref()),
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

/// Resolve the presence room for a sync socket: a mapped `note-<id>` document
/// joins the same `(account, snapshot note uid)` room as `/api/web/vault`
/// sockets; anything unmapped falls back to a per-document room.
fn presence_target(state: &AppState, scope: &SocketScope) -> (String, String) {
    let doc_id = scope.doc_id.as_str();
    let owner = match &scope.owner {
        Some(owner) => Some(owner.clone()),
        None => state.store.doc_owner(doc_id).ok().flatten(),
    };
    if let (Some(user_id), Some(note_id)) = (
        owner,
        doc_id
            .strip_prefix("note-")
            .and_then(|raw| raw.parse::<i64>().ok()),
    ) {
        if let Ok(Some(uid)) = state.store.vault_uid_for_id(&user_id, note_id) {
            if let Ok((snapshot, _)) = crate::vault::read_snapshot(state, &user_id) {
                if snapshot.notes.iter().any(|note| note.uid == uid) {
                    let room = crate::presence::account_room(&user_id, &uid);
                    return (room, uid);
                }
            }
        }
    }
    (crate::presence::doc_room(doc_id), doc_id.to_string())
}

fn account_name(state: &AppState, user_id: &str) -> String {
    state
        .store
        .get_user_by_id(user_id)
        .ok()
        .flatten()
        .map(|user| user.email)
        .filter(|email| !email.trim().is_empty())
        .unwrap_or_else(|| user_id.to_string())
}

/// Build a share-socket `conflict` reply. A patch-capable client whose base
/// text fingerprint is still cached receives a compact patch from its base to
/// the authoritative body; otherwise the frame carries the full `text`.
fn share_conflict_frame(
    state: &AppState,
    doc_id: &str,
    current: &str,
    base_rev: &str,
    req: Option<Value>,
    supports_patch: bool,
) -> Value {
    let rev = znotes_sync::text_patch::text_fingerprint(current);
    let mut frame = json!({ "type": "conflict", "doc_id": doc_id, "rev": rev });
    if supports_patch && !base_rev.is_empty() {
        if let Some(base_text) = state.recall_doc_text(doc_id, base_rev) {
            if let Some(patch) = znotes_sync::text_patch::diff_text_patch(&base_text, current) {
                frame["patch"] = json!(patch);
                frame["base_rev"] = json!(base_rev);
            }
        }
    }
    if frame.get("patch").is_none() {
        frame["text"] = json!(current);
    }
    if let Some(req) = req {
        frame["req"] = req;
    }
    frame
}

async fn run_socket(mut socket: WebSocket, state: Arc<AppState>, scope: SocketScope) {
    let (presence_room, presence_note_uid) = presence_target(&state, &scope);
    // Account sockets always present under the account email; the verified
    // temporary-share owner presents as 「分享者」; share guests use the
    // sanitised name they send (default 「访客」).
    let account_presence_name = scope
        .owner
        .as_ref()
        .map(|owner| account_name(&state, owner))
        .or_else(|| scope.temp_owner.then(|| "分享者".to_string()));
    let mut presence_events = state.presence.subscribe();
    let presence_client_id = state.presence.next_client_id();
    let mut presence = crate::presence::PresenceSession::new(
        Arc::clone(&state.presence),
        presence_client_id,
    );
    // Whether this connection is currently registered as a presence peer in
    // the room (false while a read-only share guest only observes).
    let mut presence_joined_as_peer = false;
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
        "rev": znotes_sync::text_patch::text_fingerprint(&last),
        "blockSync": true,
        "permission": scope.permission,
    });
    state.remember_doc_text(&scope.doc_id, &last);
    if !scope.presence_only && socket.send(socket_json(snapshot)).await.is_err() {
        return;
    }
    // A client that sends `{"type":"hello","patch":true}` receives compact
    // patch `update` frames and patch-based acks; legacy connections keep
    // getting full-text frames.
    let mut supports_patch = false;
    let mut supports_block_sync = false;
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
                            Some("blocks-resync") => {
                                if !scope.presence_only {
                                    if let Ok(text) = state.doc_text_as(scope.owner.as_deref(), &scope.doc_id) {
                                        let doc = znotes_sync::block_sync::BlockDoc::parse(&text);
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
                                        let rev = znotes_sync::text_patch::text_fingerprint(&text);
                                        last = text;
                                        let _ = socket
                                            .send(socket_json(json!({
                                                "type": "blocks-state",
                                                "doc_id": scope.doc_id,
                                                "blocks": blocks,
                                                "rev": rev,
                                            })))
                                            .await;
                                    }
                                }
                            }
                            Some("resync") => {
                                // A patch-capable client whose local base did
                                // not match an update asks for the full body
                                // again (no-op for presence-only sockets).
                                if !scope.presence_only {
                                    if let Ok(text) = state.doc_text_as(scope.owner.as_deref(), &scope.doc_id) {
                                        let rev = znotes_sync::text_patch::text_fingerprint(&text);
                                        last = text.clone();
                                        let _ = socket
                                            .send(socket_json(json!({
                                                "type": "snapshot",
                                                "doc_id": scope.doc_id,
                                                "text": text,
                                                "rev": rev,
                                                "blockSync": true,
                                                "permission": scope.permission,
                                            })))
                                            .await;
                                    }
                                }
                            }
                            Some("update") => {
                                if scope.presence_only {
                                    continue;
                                }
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
                                let req = value.get("req").cloned();
                                // Block-level ops (blockSync clients).
                                if value.get("ops").is_some() {
                                    use znotes_sync::block_sync::{BlockDoc, BlockOp, BlockOpResult};
                                    let parsed = serde_json::from_value::<Vec<BlockOp>>(
                                        value.get("ops").cloned().unwrap_or(Value::Null),
                                    );
                                    let Ok(ops) = parsed else {
                                        let mut frame = json!({
                                            "type": "error",
                                            "code": "invalid_ops",
                                            "message": "块操作格式无效",
                                        });
                                        if let Some(req) = req {
                                            frame["req"] = req;
                                        }
                                        let _ = socket.send(socket_json(frame)).await;
                                        continue;
                                    };
                                    let mut outcome: Option<(Vec<BlockOpResult>, Vec<String>, String)> = None;
                                    let mut attempts = 0usize;
                                    // What this socket last knew about the doc; any
                                    // other writer's changes since then are sent as
                                    // missed ops before our ack so our baseline stays
                                    // complete without a full resync.
                                    let previous_last = last.clone();
                                    loop {
                                        attempts += 1;
                                        let current = match state.doc_text_as(scope.owner.as_deref(), &scope.doc_id) {
                                            Ok(text) => text,
                                            Err(error) => {
                                                let _ = socket.send(socket_json(json!({
                                                    "type": "error",
                                                    "code": "write_failed",
                                                    "message": error.to_string(),
                                                }))).await;
                                                break;
                                            }
                                        };
                                        let mut doc = BlockDoc::parse(&current);
                                        let results = znotes_sync::block_sync::apply_block_ops(&mut doc, &ops);
                                        let new_text = doc.render();
                                        let blocks = doc.hashes();
                                        let wrote = results.iter().any(|r| matches!(r, BlockOpResult::Ok { .. }))
                                            && new_text != current;
                                        if !wrote {
                                            if supports_block_sync && previous_last != current {
                                                let old_blocks = BlockDoc::parse(&previous_last).texts();
                                                let new_blocks = BlockDoc::parse(&current).texts();
                                                let missed = znotes_sync::block_sync::diff_blocks(&old_blocks, &new_blocks);
                                                if !missed.is_empty() {
                                                    let missed_rev = znotes_sync::text_patch::text_fingerprint(&current);
                                                    let _ = socket.send(socket_json(json!({
                                                        "type": "update",
                                                        "doc_id": scope.doc_id,
                                                        "ops": missed,
                                                        "rev": missed_rev,
                                                    }))).await;
                                                }
                                            }
                                            outcome = Some((results, blocks, znotes_sync::text_patch::text_fingerprint(&current)));
                                            break;
                                        }
                                        if new_text.len() > state.max_message_bytes {
                                            let _ = socket.send(socket_json(json!({
                                                "type": "error",
                                                "code": "too_large",
                                            }))).await;
                                            break;
                                        }
                                        match crate::vault::set_note_doc_text_atomic(
                                            &state,
                                            scope.owner.as_deref(),
                                            &scope.doc_id,
                                            &new_text,
                                            Some(&current),
                                        ) {
                                            Ok(_) => {
                                                if supports_block_sync && previous_last != current {
                                                    let old_blocks = BlockDoc::parse(&previous_last).texts();
                                                    let new_blocks = BlockDoc::parse(&current).texts();
                                                    let missed = znotes_sync::block_sync::diff_blocks(&old_blocks, &new_blocks);
                                                    if !missed.is_empty() {
                                                        let missed_rev = znotes_sync::text_patch::text_fingerprint(&current);
                                                        let _ = socket.send(socket_json(json!({
                                                            "type": "update",
                                                            "doc_id": scope.doc_id,
                                                            "ops": missed,
                                                            "rev": missed_rev,
                                                        }))).await;
                                                    }
                                                }
                                                last = new_text;
                                                state.remember_doc_text(&scope.doc_id, &last);
                                                let rev = znotes_sync::text_patch::text_fingerprint(&last);
                                                outcome = Some((results, blocks, rev));
                                                break;
                                            }
                                            Err(AppError::Conflict) => {
                                                if attempts >= 5 {
                                                    let _ = socket.send(socket_json(json!({
                                                        "type": "error",
                                                        "code": "write_failed",
                                                        "message": "文档并发更新，请重试",
                                                    }))).await;
                                                    break;
                                                }
                                                continue;
                                            }
                                            Err(error) => {
                                                let _ = socket.send(socket_json(json!({
                                                    "type": "error",
                                                    "code": "write_failed",
                                                    "message": error.to_string(),
                                                }))).await;
                                                break;
                                            }
                                        }
                                    }
                                    if let Some((results, blocks, rev)) = outcome {
                                        let mut frame = json!({
                                            "type": "ack",
                                            "doc_id": scope.doc_id,
                                            "rev": rev,
                                            "results": results,
                                            "blocks": blocks,
                                        });
                                        if let Some(req) = req {
                                            frame["req"] = req;
                                        }
                                        let _ = socket.send(socket_json(frame)).await;
                                    }
                                    continue;
                                }
                                // Resolve the new body: legacy full `text`, or
                                // a compact patch against the current server
                                // text named by `base_rev`.
                                let new_text = if let Some(text) = value.get("text").and_then(Value::as_str) {
                                    // Full-text frames from newer clients carry
                                    // `base_rev`; reject a stale base instead of
                                    // overwriting content other writers changed.
                                    if let Some(base_rev) = value.get("base_rev").and_then(Value::as_str) {
                                        let current = state
                                            .doc_text_as(scope.owner.as_deref(), &scope.doc_id)
                                            .unwrap_or_else(|_| last.clone());
                                        if base_rev
                                            != znotes_sync::text_patch::text_fingerprint(&current)
                                        {
                                            let frame = share_conflict_frame(
                                                &state,
                                                &scope.doc_id,
                                                &current,
                                                base_rev,
                                                req,
                                                supports_patch,
                                            );
                                            let _ = socket.send(socket_json(frame)).await;
                                            continue;
                                        }
                                    }
                                    Some(text.to_string())
                                } else if let Some(patch_raw) = value.get("patch") {
                                    let current = state
                                        .doc_text_as(scope.owner.as_deref(), &scope.doc_id)
                                        .unwrap_or_else(|_| last.clone());
                                    let base_rev = value
                                        .get("base_rev")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let parsed = serde_json::from_value::<
                                        znotes_sync::text_patch::TextPatch,
                                    >(patch_raw.clone())
                                    .ok();
                                    if base_rev.is_empty()
                                        || base_rev
                                            != znotes_sync::text_patch::text_fingerprint(&current)
                                    {
                                        // Stale base: hand back the authoritative
                                        // body (or a compact patch from the cached
                                        // base) so the client can rebase and resend.
                                        let frame = share_conflict_frame(
                                            &state,
                                            &scope.doc_id,
                                            &current,
                                            base_rev,
                                            req,
                                            supports_patch,
                                        );
                                        let _ = socket.send(socket_json(frame)).await;
                                        continue;
                                    }
                                    match parsed.and_then(|patch| {
                                        znotes_sync::text_patch::apply_text_patch(&current, &patch)
                                    }) {
                                        Some(text) => Some(text),
                                        None => {
                                            let frame = share_conflict_frame(
                                                &state,
                                                &scope.doc_id,
                                                &current,
                                                base_rev,
                                                req,
                                                supports_patch,
                                            );
                                            let _ = socket.send(socket_json(frame)).await;
                                            continue;
                                        }
                                    }
                                } else {
                                    None
                                };
                                let Some(new_text) = new_text else {
                                    continue;
                                };
                                if new_text.len() > state.max_message_bytes {
                                    let _ = socket.send(socket_json(json!({
                                        "type": "error",
                                        "code": "too_large",
                                    }))).await;
                                    continue;
                                }
                                match crate::vault::set_note_doc_text_atomic(
                                    &state,
                                    scope.owner.as_deref(),
                                    &scope.doc_id,
                                    &new_text,
                                    None,
                                ) {
                                    Ok(_) => {
                                        last = new_text;
                                        state.remember_doc_text(&scope.doc_id, &last);
                                        let rev = znotes_sync::text_patch::text_fingerprint(&last);
                                        let mut frame = if supports_patch {
                                            json!({
                                                "type": "ack",
                                                "doc_id": scope.doc_id,
                                                "rev": rev,
                                            })
                                        } else {
                                            json!({
                                                "type": "ack",
                                                "doc_id": scope.doc_id,
                                                "text": last,
                                                "rev": rev,
                                            })
                                        };
                                        if let Some(req) = req {
                                            frame["req"] = req;
                                        }
                                        let _ = socket.send(socket_json(frame)).await;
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
                            Some("presence") => {
                                let permission = match scope.live_permission(&state) {
                                    Ok(permission) => permission,
                                    Err(_) => continue,
                                };
                                // Read-only share guests only observe: they
                                // subscribe to the room so they receive editors'
                                // cursors, but never join as a peer so editors
                                // (and other guests) do not see their cursor.
                                let readonly_guest = scope.share_id.is_some()
                                    && !scope.temp_owner
                                    && !permission.can_write();
                                if readonly_guest {
                                    if presence_joined_as_peer {
                                        state.presence.leave(&presence_room, presence_client_id);
                                        presence_joined_as_peer = false;
                                    }
                                    let entered = presence.enter_room(presence_room.clone());
                                    presence.mark_joined();
                                    if entered {
                                        let snapshot = state.presence.snapshot(
                                            &presence_room,
                                            &presence_note_uid,
                                            presence_client_id,
                                            crate::presence::now_ms(),
                                        );
                                        if socket.send(socket_json(snapshot)).await.is_err() {
                                            break;
                                        }
                                    }
                                } else {
                                    let input = crate::presence::parse_presence(&value);
                                    let name = match &account_presence_name {
                                        Some(email) => email.clone(),
                                        None => crate::presence::sanitize_name(
                                            input.name.as_deref().unwrap_or(""),
                                            "访客",
                                        ),
                                    };
                                    let entered = presence.enter_room(presence_room.clone());
                                    let snapshot = state.presence.join(
                                        &presence_room,
                                        &presence_note_uid,
                                        presence_client_id,
                                        name,
                                        scope.device.clone(),
                                        input.cursor,
                                        input.section,
                                        crate::presence::now_ms(),
                                    );
                                    presence.mark_joined();
                                    presence_joined_as_peer = true;
                                    if entered
                                        && socket.send(socket_json(snapshot)).await.is_err()
                                    {
                                        break;
                                    }
                                }
                            }
                            Some("presence-leave") => {
                                presence.leave();
                                presence_joined_as_peer = false;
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
                    Ok(DocChanged { doc_id }) if !scope.presence_only && doc_id == scope.doc_id => {
                        if let Err(error) = scope.live_permission(&state) {
                            let _ = socket.send(socket_json(json!({"type":"error", "code":error.code(), "message":error.message()}))).await;
                            let _ = socket.send(Message::Close(None)).await;
                            break;
                        }
                        if let Ok(text) = state.doc_text_as(None, &scope.doc_id) {
                            if text != last {
                                let rev = znotes_sync::text_patch::text_fingerprint(&text);
                                let frame = if supports_block_sync {
                                    let old_blocks = znotes_sync::block_sync::BlockDoc::parse(&last).texts();
                                    let new_blocks = znotes_sync::block_sync::BlockDoc::parse(&text).texts();
                                    let ops = znotes_sync::block_sync::diff_blocks(&old_blocks, &new_blocks);
                                    if !ops.is_empty() {
                                        json!({
                                            "type": "update",
                                            "doc_id": scope.doc_id,
                                            "ops": ops,
                                            "rev": rev,
                                        })
                                    } else {
                                        match znotes_sync::text_patch::diff_text_patch(&last, &text) {
                                            Some(patch) => json!({
                                                "type": "update",
                                                "doc_id": scope.doc_id,
                                                "patch": patch,
                                                "base_rev": znotes_sync::text_patch::text_fingerprint(&last),
                                                "rev": rev,
                                            }),
                                            None => json!({
                                                "type": "update",
                                                "doc_id": scope.doc_id,
                                                "text": text,
                                                "rev": rev,
                                            }),
                                        }
                                    }
                                } else if supports_patch {
                                    match znotes_sync::text_patch::diff_text_patch(&last, &text) {
                                        Some(patch) => json!({
                                            "type": "update",
                                            "doc_id": scope.doc_id,
                                            "patch": patch,
                                            "base_rev": znotes_sync::text_patch::text_fingerprint(&last),
                                            "rev": rev,
                                        }),
                                        None => json!({
                                            "type": "update",
                                            "doc_id": scope.doc_id,
                                            "text": text,
                                            "rev": rev,
                                        }),
                                    }
                                } else {
                                    json!({
                                        "type": "update",
                                        "doc_id": scope.doc_id,
                                        "text": text,
                                        "rev": rev,
                                    })
                                };
                                last = text;
                                let _ = socket.send(socket_json(frame)).await;
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
            presence_event = presence_events.recv() => {
                match presence_event {
                    Ok(event) => {
                        if event.origin != presence_client_id
                            && presence.room() == Some(event.room.as_str())
                            && socket.send(socket_json(event.payload)).await.is_err()
                        {
                            break;
                        }
                    }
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
                    Ok(permission) => {
                        // A write share guest downgraded to read stops being a
                        // peer so editors drop its cursor; later presence
                        // frames keep it in observer mode.
                        if scope.share_id.is_some()
                            && !scope.temp_owner
                            && !permission.can_write()
                            && presence_joined_as_peer
                        {
                            state.presence.leave(&presence_room, presence_client_id);
                            presence_joined_as_peer = false;
                        }
                        if !scope.presence_only
                            && permission.as_str() != current_permission
                        {
                            current_permission = permission.as_str().to_string();
                            let _ = socket.send(socket_json(json!({"type":"permission", "permission":permission.as_str()}))).await;
                        }
                    }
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
    fn vault_timestamps_roundtrip() {
        assert_eq!(crate::vault::parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(
            crate::vault::parse_iso_ms("2026-12-11T08:00:00.123Z"),
            Some(1_796_976_000_123)
        );
        assert_eq!(crate::vault::parse_iso_ms("not-a-date"), None);
    }
}
