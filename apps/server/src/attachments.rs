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
    fn content_disposition_keeps_utf8_name_encoded() {
        let value = content_disposition("报告 1.pdf");
        assert!(value.starts_with("inline; filename=\"__ 1.pdf\"; filename*=UTF-8''"));
        assert!(value.contains("%E6%8A%A5%E5%91%8A"));
    }
}
