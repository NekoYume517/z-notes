//! Account-scoped attachment upload and serving.
//!
//! Desktop clients paste/drop files into notes and reference them in Markdown
//! as `assets/<name>` (images `![alt](assets/x.png)`, attachment cards
//! `[file](assets/x.pdf "application/pdf")`). The note body syncs through the
//! vault snapshot, but the bytes live only in the desktop vault — the browser
//! workspace and share pages could not see them. This module closes that gap:
//!
//! * `PUT /api/vault/attachments/{name}` — authenticated upload of raw bytes
//!   (Bearer access token). Bytes are content-addressed by BLAKE3 (the same
//!   hash the desktop vault uses) so identical uploads are de-duplicated.
//! * `GET /api/vault/attachments` — metadata manifest (`name`, `hash`, `size`,
//!   `mime`, `note_uid`) so the desktop can skip files the server already has.
//! * `GET /api/vault/attachments/{name}` — serve bytes to the signed-in account
//!   (Bearer header or `?token=<access>`; media tags cannot send headers).
//! * `GET /api/web/share/attachment/{name}` — serve bytes to a share link only
//!   when the share token is live and the shared note's Markdown actually
//!   references `assets/<name>` (account shares; temporary shares have no
//!   account storage and answer 404).
//!
//! Uploads are validated (path-safe basename, size <= [`MAX_ATTACHMENT_BYTES`])
//! and isolated per account: one account can never read another's files.

use std::collections::HashSet;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use crate::auth::{authenticate, authenticate_token, AuthContext};
use crate::share::{resolve as resolve_share, AuthFailure, SHARE_TOKEN_HEADER};
use crate::store::{now_unix, StoreError, VaultAttachmentRecord};
use crate::{AppState, ApiError};

/// Maximum accepted attachment payload (50 MiB), matching the desktop vault
/// (`znotes_core::attachments::MAX_ATTACHMENT_BYTES`).
pub const MAX_ATTACHMENT_BYTES: usize = 50 * 1024 * 1024;

/// Longest accepted attachment file name in bytes.
pub const MAX_ATTACHMENT_NAME_BYTES: usize = 200;

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

/// Whether `name` is a safe, single path component usable as an attachment
/// reference (`assets/<name>`).
///
/// Rejects empty names, `.`/`..`, path separators, Windows-reserved characters
/// and control characters so the value can never escape a directory or confuse
/// header encoding.
pub fn valid_attachment_name(name: &str) -> bool {
    if name.is_empty() || name.len() > MAX_ATTACHMENT_NAME_BYTES {
        return false;
    }
    if name.trim() != name {
        return false;
    }
    if name == "." || name == ".." || name.contains("..") {
        return false;
    }
    !name.chars().any(|ch| {
        ch.is_control()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            )
    })
}

/// Best-effort MIME type from a file extension (mirrors the desktop table).
pub fn guess_mime(name: &str) -> &'static str {
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "opus" => "audio/opus",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "txt" | "md" => "text/plain",
        "json" => "application/json",
        "csv" => "text/csv",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Normalize the MIME type recorded for an upload.
///
/// Prefers an explicit, specific `Content-Type` from the uploader; falls back
/// to the extension table. Only a short `type/subtype` token is kept.
pub fn normalize_mime(name: &str, content_type: Option<&str>) -> String {
    let header_value = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let usable = !header_value.is_empty()
        && header_value.len() <= 100
        && header_value.contains('/')
        && header_value != "application/octet-stream"
        && header_value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '/' | '.' | '+' | '-' | '_'));
    if usable {
        return header_value;
    }
    guess_mime(name).to_string()
}

/// Wire kind label for an attachment MIME, matching the desktop editor's
/// `kindFor`: `image` / `pdf` / `audio` / `video` / `file`.
pub fn kind_for_mime(mime: Option<&str>, name: &str) -> &'static str {
    let resolved = mime
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| guess_mime(name).to_string());
    let lowered = resolved.to_ascii_lowercase();
    if lowered == "application/pdf" {
        "pdf"
    } else if lowered.starts_with("image/") {
        "image"
    } else if lowered.starts_with("audio/") {
        "audio"
    } else if lowered.starts_with("video/") {
        "video"
    } else {
        "file"
    }
}

/// Final path component of a file name (`/` and `\` both count).
fn base_file_name(raw: &str) -> &str {
    raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim()
}

/// Sanitize the stem of an uploaded file name into a path-safe slug.
fn slug_component(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    let mut chars = 0usize;
    for ch in raw.chars() {
        if chars >= 48 {
            break;
        }
        if ch.is_alphanumeric() {
            out.push(ch);
            last_dash = false;
            chars += 1;
        } else if !out.is_empty() && !last_dash {
            out.push('-');
            last_dash = true;
            chars += 1;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "file".to_string()
    } else {
        trimmed
    }
}

/// Build the content-addressed stored name for a web upload: `<slug>-<hash8>.<ext>`.
///
/// Mirrors the desktop importer's `name-<hash8>.<ext>` convention, so the same
/// behaviour (unique per content, extension preserved for the MIME table) holds
/// for browser uploads.
pub fn stored_attachment_name(original: &str, hash: &str) -> String {
    let base = base_file_name(original);
    let (stem, ext) = match base.rsplit_once('.') {
        Some((stem, ext))
            if !stem.is_empty()
                && !ext.is_empty()
                && ext.len() <= 10
                && ext.chars().all(|ch| ch.is_ascii_alphanumeric()) =>
        {
            (stem, ext.to_ascii_lowercase())
        }
        _ => (base, String::new()),
    };
    let slug = slug_component(stem);
    let short: String = hash.chars().take(8).collect();
    let suffix = if short.is_empty() { "0" } else { short.as_str() };
    if ext.is_empty() {
        format!("{slug}-{suffix}")
    } else {
        format!("{slug}-{suffix}.{ext}")
    }
}

/// Insert a numeric suffix before the extension (`name-2.ext`) for collisions.
fn suffixed_name(name: &str, index: usize) -> String {
    if index <= 1 {
        return name.to_string();
    }
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            format!("{stem}-{index}.{ext}")
        }
        _ => format!("{name}-{index}"),
    }
}

/// Whether a Markdown body references `assets/<name>` (optionally followed by
/// a `#znotes-w=…` width fragment or other link punctuation).
///
/// The match requires boundaries on both sides so `assets/a.png` does not match
/// `assets/a.png2`, `myassets/a.png` or `assets/a.png/extra`.
pub fn markdown_references_attachment(markdown: &str, name: &str) -> bool {
    let needle = format!("assets/{name}");
    let bytes = markdown.as_bytes();
    let mut search_from = 0usize;
    while search_from < markdown.len() {
        let Some(offset) = markdown[search_from..].find(&needle) else {
            return false;
        };
        let start = search_from + offset;
        let end = start + needle.len();
        let before_ok = if start == 0 {
            true
        } else {
            let byte = bytes[start - 1];
            !(byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        };
        let after_ok = if end >= bytes.len() {
            true
        } else {
            let byte = bytes[end];
            !(byte.is_ascii_alphanumeric()
                || matches!(byte, b'_' | b'-' | b'.' | b'/'))
        };
        if before_ok && after_ok {
            return true;
        }
        // Advance one full character to stay on a UTF-8 boundary.
        let step = markdown[start..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        search_from = start + step;
    }
    false
}

/// Percent-encode a component (RFC 3986 unreserved characters kept as-is).
fn percent_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `Content-Disposition: inline` with an ASCII fallback and RFC 5987 UTF-8 name.
fn content_disposition(name: &str) -> String {
    let fallback: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ' | '(' | ')') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    format!(
        "inline; filename=\"{fallback}\"; filename*=UTF-8''{}",
        percent_encode(name)
    )
}

/* -------------------------------------------------------------------------- */
/* Auth helpers                                                               */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
pub struct AttachmentAuthQuery {
    /// Access token for media tags that cannot set an Authorization header.
    pub token: Option<String>,
    #[serde(default)]
    pub note_uid: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AttachmentUploadQuery {
    pub note_uid: Option<String>,
    /// Numeric web-editor note id (resolved to its snapshot uid), used by the
    /// browser upload endpoint where the client only knows `note.id`.
    #[serde(default)]
    pub note_id: Option<i64>,
}

/// Query for `POST /api/vault/attachments` (browser upload).
#[derive(Debug, Deserialize)]
pub struct CreateAttachmentQuery {
    pub filename: Option<String>,
    pub note_uid: Option<String>,
    pub note_id: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct ShareAttachmentQuery {
    pub token: Option<String>,
}

/// Authenticate an account request from the `Authorization: Bearer` header or,
/// when no header is present, from `?token=<access>`.
fn authenticate_media(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> Result<AuthContext, ApiError> {
    if headers.contains_key(header::AUTHORIZATION) {
        return authenticate(state, headers);
    }
    if let Some(token) = query_token.map(str::trim).filter(|value| !value.is_empty()) {
        return authenticate_token(state, token);
    }
    authenticate(state, headers)
}

fn share_error(error: AuthFailure) -> Response {
    let message = match error {
        AuthFailure::MissingToken => "缺少分享令牌",
        AuthFailure::UnknownToken => "分享链接无效",
        AuthFailure::Revoked => "分享链接已被撤销",
        AuthFailure::Expired => "分享链接已过期",
        AuthFailure::Store(_) => "分享链接校验失败",
    };
    (error.status(), Json(json!({ "error": error.code(), "message": message }))).into_response()
}

fn json_error(status: StatusCode, code: &str, message: &str) -> Response {
    (status, Json(json!({ "error": code, "message": message }))).into_response()
}

fn store_error(error: StoreError) -> Response {
    tracing::error!(error = %error, "attachment store failure");
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "附件存储失败",
    )
}

fn not_found() -> Response {
    json_error(StatusCode::NOT_FOUND, "not_found", "附件不存在")
}

/// Parse a single `Range: bytes=…` header against a resource of `len` bytes.
///
/// Returns the inclusive `(start, end)` pair; unsupported (multi-range) or
/// invalid headers return `None` so the caller serves the full body.
pub fn resolve_byte_range(header: &str, len: usize) -> Option<(usize, usize)> {
    if len == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_raw, end_raw) = spec.split_once('-')?;
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();
    if start_raw.is_empty() {
        // Suffix range: `-N` = last N bytes.
        let suffix: usize = end_raw.parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = len.saturating_sub(suffix);
        return Some((start, len - 1));
    }
    let start: usize = start_raw.parse().ok()?;
    if start >= len {
        return None;
    }
    let end = if end_raw.is_empty() {
        len - 1
    } else {
        end_raw.parse::<usize>().ok()?.min(len - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn serve_attachment(record: VaultAttachmentRecord, request_headers: &HeaderMap) -> Response {
    let mime = record
        .mime
        .clone()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| guess_mime(&record.name).to_string());
    let total = record.data.len();
    let range = request_headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| resolve_byte_range(value, total));
    let (status, body) = match range {
        Some((start, end)) => (
            StatusCode::PARTIAL_CONTENT,
            record.data[start..=end].to_vec(),
        ),
        None => (StatusCode::OK, record.data),
    };
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&mime) {
        headers.insert(header::CONTENT_TYPE, value);
    }
    if let Ok(value) = HeaderValue::from_str(&content_disposition(&record.name)) {
        headers.insert(header::CONTENT_DISPOSITION, value);
    }
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some((start, end)) = range {
        if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")) {
            headers.insert(header::CONTENT_RANGE, value);
        }
    }
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300"),
    );
    // Active content (SVG, HTML, XML) is sandboxed when opened directly.
    let lowered = mime.to_ascii_lowercase();
    if lowered.contains("svg") || lowered.contains("html") || lowered.contains("xml") {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'; sandbox"),
        );
    }
    response
}

/* -------------------------------------------------------------------------- */
/* Account endpoints                                                          */
/* -------------------------------------------------------------------------- */

/// `PUT /api/vault/attachments/{name}?note_uid=…` — upload raw attachment bytes.
pub async fn put_attachment(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Query(query): Query<AttachmentUploadQuery>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    if !valid_attachment_name(&name) {
        return json_error(StatusCode::BAD_REQUEST, "invalid_name", "附件文件名无效");
    }
    if body.len() > MAX_ATTACHMENT_BYTES {
        return json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "附件过大（上限 50 MB）",
        );
    }
    let hash = blake3::hash(&body).to_hex().to_string();
    let size = body.len() as i64;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok());
    let mime = normalize_mime(&name, content_type);
    let note_uid = query
        .note_uid
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128);
    let deduplicated = match state.store.put_vault_attachment(
        &crate::store::NewVaultAttachment {
            user_id: &context.user_id,
            name: &name,
            hash: &hash,
            mime: Some(&mime),
            size,
            note_uid,
            data: &body,
        },
    ) {
        Ok(value) => value,
        Err(error) => return store_error(error),
    };
    Json(json!({
        "ok": true,
        "name": name,
        "hash": hash,
        "size": size,
        "mime": mime,
        "deduplicated": deduplicated,
    }))
    .into_response()
}

/// `POST /api/vault/attachments?filename=…&note_id=…` — browser upload.
///
/// Unlike the desktop `PUT /{name}` route (where the desktop importer already
/// picked a content-addressed `slug-<hash8>.<ext>` name), the browser hands
/// over the original file name and raw bytes. The server derives the stored
/// name from the name + BLAKE3 hash, de-duplicates identical bytes per note,
/// records the row for the account (linking it to the note via `note_uid`) and
/// returns the desktop `AttachmentDto` fields the editor needs to build the
/// image / attachment card.
pub async fn create_attachment(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CreateAttachmentQuery>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    let original = query
        .filename
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(original) = original else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_name", "缺少附件文件名");
    };
    if body.len() > MAX_ATTACHMENT_BYTES {
        return json_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "附件过大（上限 50 MB）",
        );
    }
    // Resolve the owning snapshot note: prefer an explicit `note_uid`, else
    // map the numeric web-editor id. A numeric id that does not map to a note
    // is rejected instead of silently detaching the attachment.
    let note_uid_owned: Option<String> = match query
        .note_uid
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128)
    {
        Some(uid) => Some(uid.to_string()),
        None => match query.note_id {
            Some(node_id) => match state.store.vault_uid_for_id(&context.user_id, node_id) {
                Ok(Some(uid)) => Some(uid),
                Ok(None) => {
                    return json_error(StatusCode::NOT_FOUND, "not_found", "这条笔记不存在")
                }
                Err(error) => return store_error(error),
            },
            None => None,
        },
    };
    let note_uid = note_uid_owned.as_deref();

    let hash = blake3::hash(&body).to_hex().to_string();
    let size = body.len() as i64;
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok());
    let mime = normalize_mime(base_file_name(original), content_type);

    // Same bytes already referenced by this note: reuse the existing stored
    // name so re-dropping one file does not create duplicate rows.
    let account_rows = match state.store.list_vault_attachments(&context.user_id) {
        Ok(rows) => rows,
        Err(error) => return store_error(error),
    };
    if let Some(uid) = note_uid {
        if let Some(existing) = account_rows
            .iter()
            .find(|row| row.note_uid.as_deref() == Some(uid) && row.hash == hash && row.size == size)
        {
            return attachment_created_json(
                &existing.name,
                &existing.hash,
                existing.size,
                existing.mime.as_deref().unwrap_or(&mime),
                note_uid,
                true,
            );
        }
    }

    let base_name = stored_attachment_name(original, &hash);
    let mut name = base_name.clone();
    let mut attempts = 1usize;
    while let Some(existing) = account_rows.iter().find(|row| row.name == name) {
        if existing.hash == hash
            && existing.size == size
            && existing.note_uid.as_deref() == note_uid
        {
            return attachment_created_json(
                &existing.name,
                &existing.hash,
                existing.size,
                existing.mime.as_deref().unwrap_or(&mime),
                note_uid,
                true,
            );
        }
        attempts += 1;
        if attempts > 200 {
            return json_error(
                StatusCode::CONFLICT,
                "conflict",
                "无法为附件分配唯一文件名",
            );
        }
        name = suffixed_name(&base_name, attempts);
    }

    let deduplicated = match state.store.put_vault_attachment(&crate::store::NewVaultAttachment {
        user_id: &context.user_id,
        name: &name,
        hash: &hash,
        mime: Some(&mime),
        size,
        note_uid,
        data: &body,
    }) {
        Ok(value) => value,
        Err(error) => return store_error(error),
    };
    attachment_created_json(&name, &hash, size, &mime, note_uid, deduplicated)
}

#[allow(clippy::too_many_arguments)]
fn attachment_created_json(
    name: &str,
    hash: &str,
    size: i64,
    mime: &str,
    note_uid: Option<&str>,
    deduplicated: bool,
) -> Response {
    let href = format!("assets/{name}");
    Json(json!({
        "ok": true,
        "name": name,
        "filename": name,
        "hash": hash,
        "size": size,
        "mime": mime,
        "kind": kind_for_mime(Some(mime), name),
        "href": href,
        "path": href,
        "note_uid": note_uid,
        "deduplicated": deduplicated,
    }))
    .into_response()
}

/// `GET /api/vault/attachments` — manifest of the caller's uploaded attachments.
pub async fn list_attachments(
    State(state): State<Arc<AppState>>,
    Query(query): Query<AttachmentAuthQuery>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate_media(&state, &headers, query.token.as_deref()) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    let rows = match state.store.list_vault_attachments(&context.user_id) {
        Ok(rows) => rows,
        Err(error) => return store_error(error),
    };
    let attachments: Vec<_> = rows
        .into_iter()
        .map(|row| {
            json!({
                "name": row.name,
                "hash": row.hash,
                "mime": row.mime,
                "size": row.size,
                "note_uid": row.note_uid,
                "created_at": row.created_at,
            })
        })
        .collect();
    Json(json!({ "attachments": attachments })).into_response()
}

/// `GET /api/vault/attachments/{name}` — serve one of the caller's attachments.
pub async fn get_attachment(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Query(query): Query<AttachmentAuthQuery>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate_media(&state, &headers, query.token.as_deref()) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    if !valid_attachment_name(&name) {
        return not_found();
    }
    match state.store.get_vault_attachment(&context.user_id, &name) {
        Ok(Some(record)) => serve_attachment(record, &headers),
        Ok(None) => not_found(),
        Err(error) => store_error(error),
    }
}

/* -------------------------------------------------------------------------- */
/* Share endpoint                                                             */
/* -------------------------------------------------------------------------- */

/// `GET /api/web/share/attachment/{name}?token=…` — serve an attachment to a
/// live share link when the shared note references it.
pub async fn get_share_attachment(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
    Query(query): Query<ShareAttachmentQuery>,
    headers: HeaderMap,
) -> Response {
    let raw_token = query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(SHARE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
        });
    let Some(raw_token) = raw_token else {
        return share_error(AuthFailure::MissingToken);
    };
    let record = match resolve_share(&state.store, raw_token, now_unix()) {
        Ok(record) => record,
        Err(error) => return share_error(error),
    };
    if !valid_attachment_name(&name) {
        return not_found();
    }
    // Temporary shares carry no account attachment storage.
    if crate::temp_share::is_temp_doc_id(&record.doc_id) {
        return not_found();
    }
    let Some(owner) = state.store.doc_owner(&record.doc_id).ok().flatten() else {
        return not_found();
    };
    let markdown = state
        .doc_text_as(None, &record.doc_id)
        .unwrap_or_default();
    if !markdown_references_attachment(&markdown, &name) {
        return not_found();
    }
    match state.store.get_vault_attachment(&owner, &name) {
        Ok(Some(attachment)) => serve_attachment(attachment, &headers),
        Ok(None) => not_found(),
        Err(error) => store_error(error),
    }
}

/// Set of attachment names referenced by a Markdown body (helper for tests and
/// future manifest filtering).
pub fn referenced_attachment_names(markdown: &str, candidates: &[String]) -> HashSet<String> {
    candidates
        .iter()
        .filter(|name| markdown_references_attachment(markdown, name))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_names_must_be_safe_single_components() {
        assert!(valid_attachment_name("photo-1a2b3c4d.png"));
        assert!(valid_attachment_name("报告 2026.pdf"));
        assert!(!valid_attachment_name(""));
        assert!(!valid_attachment_name("."));
        assert!(!valid_attachment_name(".."));
        assert!(!valid_attachment_name("a/../b.png"));
        assert!(!valid_attachment_name("dir/file.png"));
        assert!(!valid_attachment_name("dir\\file.png"));
        assert!(!valid_attachment_name("bad:name.png"));
        assert!(!valid_attachment_name(" spaced.png"));
        assert!(!valid_attachment_name(&"x".repeat(MAX_ATTACHMENT_NAME_BYTES + 1)));
        assert!(!valid_attachment_name("line\nbreak.png"));
    }

    #[test]
    fn mime_prefers_specific_header_and_falls_back_to_extension() {
        assert_eq!(normalize_mime("a.png", Some("image/png; charset=binary")), "image/png");
        assert_eq!(normalize_mime("a.png", Some("application/octet-stream")), "image/png");
        assert_eq!(normalize_mime("clip.mp4", None), "video/mp4");
        assert_eq!(normalize_mime("blob.unknown", Some("application/x-custom")), "application/x-custom");
        assert_eq!(normalize_mime("blob.unknown", Some("bad type")), "application/octet-stream");
    }

    #[test]
    fn markdown_reference_check_respects_boundaries() {
        let md = "![x](assets/pic-abc.png#znotes-w=300)\n\n[file](../assets/doc-1.pdf \"application/pdf\")";
        assert!(markdown_references_attachment(md, "pic-abc.png"));
        assert!(markdown_references_attachment(md, "doc-1.pdf"));
        assert!(!markdown_references_attachment(md, "pic-abc"));
        assert!(!markdown_references_attachment(md, "pic-abc.png2"));
        assert!(!markdown_references_attachment("myassets/pic-abc.png", "pic-abc.png"));
        assert!(!markdown_references_attachment("assets/pic-abc.png/extra", "pic-abc.png"));
        assert!(!markdown_references_attachment("nothing here", "pic-abc.png"));
    }

    #[test]
    fn byte_ranges_are_parsed_for_media_seeking() {
        assert_eq!(resolve_byte_range("bytes=0-3", 10), Some((0, 3)));
        assert_eq!(resolve_byte_range("bytes=4-", 10), Some((4, 9)));
        assert_eq!(resolve_byte_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(resolve_byte_range("bytes=8-99", 10), Some((8, 9)));
        assert_eq!(resolve_byte_range("bytes=10-", 10), None);
        assert_eq!(resolve_byte_range("bytes=5-2", 10), None);
        assert_eq!(resolve_byte_range("bytes=0-1,3-4", 10), None);
        assert_eq!(resolve_byte_range("items=0-1", 10), None);
        assert_eq!(resolve_byte_range("bytes=0-0", 0), None);
    }

    #[test]
    fn stored_names_are_content_addressed_and_path_safe() {
        assert_eq!(
            stored_attachment_name("My Photo (1).PNG", "abcdef0123456789"),
            "My-Photo-1-abcdef01.png"
        );
        assert_eq!(
            stored_attachment_name("../报告 2026.pdf", "0123456789abcdef"),
            "报告-2026-01234567.pdf"
        );
        assert_eq!(stored_attachment_name("noext", "deadbeefcafebabe"), "noext-deadbeef");
        assert_eq!(stored_attachment_name("..", "deadbeefcafebabe"), "file-deadbeef");
        assert_eq!(suffixed_name("photo-abcdef01.png", 2), "photo-abcdef01-2.png");
        assert_eq!(suffixed_name("noext-abcdef01", 3), "noext-abcdef01-3");
        assert!(valid_attachment_name(&stored_attachment_name("a/b\\c:d.png", "abcdef0123456789")));
    }

    #[test]
    fn kind_labels_follow_mime_or_extension() {
        assert_eq!(kind_for_mime(Some("image/png"), "x"), "image");
        assert_eq!(kind_for_mime(Some("application/pdf"), "x"), "pdf");
        assert_eq!(kind_for_mime(Some("audio/mpeg"), "x"), "audio");
        assert_eq!(kind_for_mime(Some("video/mp4"), "x"), "video");
        assert_eq!(kind_for_mime(None, "clip.mp4"), "video");
        assert_eq!(kind_for_mime(Some("application/zip"), "x.zip"), "file");
    }

    #[test]
    fn content_disposition_keeps_utf8_name_encoded() {
        let value = content_disposition("报告 1.pdf");
        assert!(value.starts_with("inline; filename=\"__ 1.pdf\"; filename*=UTF-8''"));
        assert!(value.contains("%E6%8A%A5%E5%91%8A"));
    }
}
