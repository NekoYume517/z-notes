//! Anonymous temporary single-document sharing ("scheme 1").
//!
//! A signed-out (or offline) desktop client uploads exactly one note body to
//! the server. The server stores it as a standalone `temp-<hex>` document,
//! mints an ordinary share link (`zs1.…`, read or write) for that document
//! and returns a one-time **owner token** (`zt1.<hex>`, stored only as a
//! SHA-256 hash). The owner token authorises reading/pushing/revoking that one
//! temporary document and nothing else; the share token drives the existing
//! `/share?token=…` page and `/api/web/sync` socket unchanged.
//!
//! Temporary documents never belong to an account, never enter a vault
//! snapshot and are never projected as `note-<id>`. Revoking, or expiry
//! (enforced lazily on access and by a one-second sweeper), physically deletes
//! the document bytes, the link share row and the owner row.
//!
//! # Endpoints
//!
//! | method | path | credential |
//! |--------|------|------------|
//! | `POST`   | `/api/temp-shares`          | none (per-IP rate limited) |
//! | `GET`    | `/api/temp-shares/{doc_id}` | owner token |
//! | `PUT`    | `/api/temp-shares/{doc_id}` | owner token |
//! | `DELETE` | `/api/temp-shares/{doc_id}` | owner token |

use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::auth::ClientAddr;
use crate::store::{now_unix, Permission, TempShareRecord};
use crate::{ApiError, AppState};

/// Prefix of temporary document ids. Never a valid `note-<id>` document.
pub const TEMP_DOC_PREFIX: &str = "temp-";
/// Prefix of the one-time owner token.
pub const OWNER_TOKEN_PREFIX: &str = "zt1";
/// Longest lifetime a temporary share may have (7 days).
pub const MAX_TEMP_TTL_SECS: u64 = 7 * 24 * 60 * 60;
/// Lifetime used when the client does not choose one.
pub const DEFAULT_TEMP_TTL_SECS: u64 = MAX_TEMP_TTL_SECS;
/// Optional header carrying the owner token.
pub const OWNER_TOKEN_HEADER: &str = "x-temp-token";
/// How often the background sweeper deletes expired temporary shares.
pub const SWEEP_INTERVAL_SECS: u64 = 1;
/// Per-IP creation budget for temporary shares (per window).
pub const TEMP_CREATE_RATE_LIMIT: u32 = 30;
/// Window of the creation rate limit, in seconds.
pub const TEMP_CREATE_RATE_WINDOW_SECS: i64 = 3600;

/// Whether `doc_id` names a temporary share document.
pub fn is_temp_doc_id(doc_id: &str) -> bool {
    doc_id.starts_with(TEMP_DOC_PREFIX)
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|error| format!("cryptographic randomness unavailable: {error}"))?;
    Ok(hex::encode(buf))
}

fn sha256_hex(raw: &str) -> String {
    let digest = Sha256::digest(raw.as_bytes());
    hex::encode(digest)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

/// Whether `presented` is the owner token stored (hashed) on `record`.
pub fn owner_token_matches(record: &TempShareRecord, presented: &str) -> bool {
    constant_time_eq(&sha256_hex(presented), &record.owner_token_hash)
}

fn presented_owner_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(OWNER_TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(header::AUTHORIZATION)?
                .to_str()
                .ok()?
                .strip_prefix("Bearer ")
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
}

fn error_response(status: StatusCode, code: &'static str, message: &str) -> Response {
    (status, Json(serde_json::json!({ "error": code, "message": message }))).into_response()
}

/// Remove one temporary share everywhere: store rows and document bytes, the
/// in-memory replica, the read-path liveness cache and any live sockets bound
/// to its link.
pub fn purge_doc(state: &AppState, doc_id: &str, share_id: Option<&str>) {
    let share_id = share_id
        .map(str::to_string)
        .or_else(|| state.store.get_temp_share(doc_id).ok().flatten().map(|row| row.share_id));
    if let Err(error) = state.store.purge_temp_share(doc_id) {
        tracing::warn!(doc_id = %doc_id, error = %error, "failed to purge temporary share");
    }
    state.forget_doc(doc_id);
    // Drop every online cursor of the link immediately: members receive
    // `presence-leave` for each peer before their sockets are closed by the
    // 250 ms liveness check.
    state
        .presence
        .close_room(&crate::presence::doc_room(doc_id));
    if let Some(share_id) = share_id {
        state.hub.invalidate_share_liveness(&share_id);
        state.hub.close_share_sessions(&share_id);
    }
    tracing::info!(doc_id = %doc_id, "temporary share purged");
}

/// Delete every temporary share whose expiry is at or before `now`. Returns how
/// many were purged.
pub fn purge_expired(state: &AppState, now: i64) -> usize {
    let expired = match state.store.expired_temp_shares(now) {
        Ok(rows) => rows,
        Err(error) => {
            tracing::warn!(error = %error, "failed to list expired temporary shares");
            return 0;
        }
    };
    for row in &expired {
        purge_doc(state, &row.doc_id, Some(&row.share_id));
    }
    expired.len()
}

/// Start the background expiry sweeper (no-op outside a Tokio runtime).
pub fn spawn_sweeper(state: Arc<AppState>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(SWEEP_INTERVAL_SECS));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let now = now_unix();
            let state_for_task = Arc::clone(&state);
            let _ = tokio::task::spawn_blocking(move || purge_expired(&state_for_task, now)).await;
        }
    });
}

#[derive(Debug, Deserialize)]
pub struct CreateTempShareRequest {
    /// Markdown body of the single note being shared.
    pub markdown: String,
    #[serde(default)]
    pub title: String,
    pub permission: Permission,
    #[serde(default)]
    pub expires_in_secs: Option<u64>,
}

/// Response of `POST /api/temp-shares`. `token` and `owner_token` are returned
/// exactly once; the server only keeps their hashes.
#[derive(Debug, Serialize)]
pub struct CreateTempShareResponse {
    pub doc_id: String,
    pub share_id: String,
    /// Share link token (`zs1.…`) used by `/share?token=…`.
    pub token: String,
    /// Owner credential (`zt1.…`) for this temporary document only.
    pub owner_token: String,
    pub permission: Permission,
    pub title: String,
    pub expires_at: i64,
    pub created_at: i64,
}

fn truncate_title(raw: &str) -> String {
    raw.trim().chars().take(200).collect()
}

/// `POST /api/temp-shares` — anonymous creation of a temporary single-note
/// share. Rate limited per client address, body size capped by the server's
/// message limit, lifetime capped at [`MAX_TEMP_TTL_SECS`].
pub async fn create_temp_share(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(body): Json<CreateTempShareRequest>,
) -> Response {
    let now = now_unix();
    let key = crate::auth::client_key(&headers, peer, state.trust_forwarded_headers);
    if !state.temp_share_limiter.check(&key, now) {
        return error_response(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "临时分享创建过于频繁，请稍后再试",
        );
    }
    // Opportunistic cleanup so expired rows never accumulate even without the
    // background sweeper (tests, short-lived runtimes).
    let _ = purge_expired(&state, now);
    if body.markdown.len() > state.max_message_bytes {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "内容过大，无法创建临时分享",
        );
    }
    let ttl = body.expires_in_secs.unwrap_or(DEFAULT_TEMP_TTL_SECS);
    if ttl == 0 || ttl > MAX_TEMP_TTL_SECS {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_ttl",
            "有效期需要至少 1 秒、最多 7 天",
        );
    }
    let doc_id = match random_hex(16) {
        Ok(hex) => format!("{TEMP_DOC_PREFIX}{hex}"),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let owner_token = match random_hex(32) {
        Ok(hex) => format!("{OWNER_TOKEN_PREFIX}.{hex}"),
        Err(error) => return ApiError::internal(error).into_response(),
    };
    let title = truncate_title(&body.title);
    // Mint the ordinary share link for the temporary document.
    let minted = match crate::share::mint(
        &state.store,
        &doc_id,
        body.permission,
        Some(ttl),
        now,
    ) {
        Ok(minted) => minted,
        Err(crate::share::ShareError::InvalidTtl) => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_ttl",
                "有效期需要至少 1 秒、最多 7 天",
            )
        }
        Err(error) => return ApiError::internal(error.to_string()).into_response(),
    };
    let record = TempShareRecord {
        doc_id: doc_id.clone(),
        share_id: minted.record.share_id.clone(),
        owner_token_hash: sha256_hex(&owner_token),
        permission: body.permission,
        title: title.clone(),
        created_at: now,
        expires_at: minted.record.expires_at.unwrap_or(now.saturating_add(ttl as i64)),
    };
    if let Err(error) = state.store.insert_temp_share(&record) {
        let _ = state.store.purge_temp_share(&doc_id);
        return ApiError::internal(error.to_string()).into_response();
    }
    if let Err(error) = state.set_doc_text_as(None, &doc_id, &body.markdown) {
        purge_doc(&state, &doc_id, Some(&minted.record.share_id));
        return ApiError::internal(error.to_string()).into_response();
    }
    tracing::info!(
        doc_id = %doc_id,
        share_id = %minted.record.share_id,
        permission = %body.permission.as_str(),
        "temporary share created"
    );
    (
        StatusCode::CREATED,
        Json(CreateTempShareResponse {
            doc_id: record.doc_id,
            share_id: minted.record.share_id,
            token: minted.token.expose(),
            owner_token,
            permission: record.permission,
            title,
            expires_at: record.expires_at,
            created_at: record.created_at,
        }),
    )
        .into_response()
}

/// Validate the owner token for `doc_id`. Expired rows are purged on the spot.
fn authorize_owner(
    state: &AppState,
    doc_id: &str,
    headers: &HeaderMap,
    now: i64,
) -> Result<TempShareRecord, Response> {
    if !is_temp_doc_id(doc_id) {
        return Err(error_response(
            StatusCode::NOT_FOUND,
            "temp_share_not_found",
            "临时分享不存在或已结束",
        ));
    }
    let Some(record) = state.store.get_temp_share(doc_id).ok().flatten() else {
        return Err(error_response(
            StatusCode::NOT_FOUND,
            "temp_share_not_found",
            "临时分享不存在或已结束",
        ));
    };
    if now >= record.expires_at {
        purge_doc(state, doc_id, Some(&record.share_id));
        return Err(error_response(
            StatusCode::GONE,
            "share_expired",
            "临时分享已过期",
        ));
    }
    let Some(presented) = presented_owner_token(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "missing_token",
            "需要临时分享凭证",
        ));
    };
    if !constant_time_eq(&sha256_hex(presented), &record.owner_token_hash) {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            "invalid_token",
            "临时分享凭证无效",
        ));
    }
    Ok(record)
}

/// `GET /api/temp-shares/{doc_id}` — owner reads the current temporary body.
pub async fn get_temp_share(
    State(state): State<Arc<AppState>>,
    Path(doc_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let record = match authorize_owner(&state, &doc_id, &headers, now_unix()) {
        Ok(record) => record,
        Err(response) => return response,
    };
    let markdown = state.doc_text_as(None, &record.doc_id).unwrap_or_default();
    let title = title_for(&record, &markdown);
    Json(serde_json::json!({
        "doc_id": record.doc_id,
        "title": title,
        "markdown": markdown,
        "permission": record.permission,
        "created_at": record.created_at,
        "expires_at": record.expires_at,
        "version": now_unix(),
    }))
    .into_response()
}

fn title_for(record: &TempShareRecord, markdown: &str) -> String {
    if !record.title.trim().is_empty() {
        return record.title.clone();
    }
    let first = markdown
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let stripped = first.trim_start_matches('#').trim();
    if stripped.is_empty() {
        "无标题笔记".to_string()
    } else {
        stripped.chars().take(80).collect()
    }
}

#[derive(Debug, Deserialize)]
pub struct UpdateTempShareRequest {
    pub markdown: String,
    /// Optimistic guard: when present and different from the stored body the
    /// server answers `409 conflict` with the current body so the client can
    /// merge and retry instead of overwriting a co-editor's change.
    #[serde(default)]
    pub base_markdown: Option<String>,
}

/// `PUT /api/temp-shares/{doc_id}` — owner pushes the local note body back to
/// the temporary document (readable/editable by the share link immediately).
pub async fn update_temp_share(
    State(state): State<Arc<AppState>>,
    Path(doc_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<UpdateTempShareRequest>,
) -> Response {
    let record = match authorize_owner(&state, &doc_id, &headers, now_unix()) {
        Ok(record) => record,
        Err(response) => return response,
    };
    if body.markdown.len() > state.max_message_bytes {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            "内容过大，无法同步",
        );
    }
    let current = state.doc_text_as(None, &record.doc_id).unwrap_or_default();
    if let Some(base) = body.base_markdown.as_deref() {
        if base != current {
            return (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": "conflict",
                    "message": "服务器上的内容已被修改",
                    "doc_id": record.doc_id,
                    "markdown": current,
                    "version": now_unix(),
                })),
            )
                .into_response();
        }
    }
    if let Err(error) = state.set_doc_text_as(None, &record.doc_id, &body.markdown) {
        return ApiError::internal(error.to_string()).into_response();
    }
    Json(serde_json::json!({
        "ok": true,
        "doc_id": record.doc_id,
        "markdown": body.markdown,
        "version": now_unix(),
    }))
    .into_response()
}

/// `DELETE /api/temp-shares/{doc_id}` — owner revokes the temporary share.
/// The temporary document, its link and its owner row are physically deleted
/// immediately and live share viewers are notified on their next check.
pub async fn revoke_temp_share(
    State(state): State<Arc<AppState>>,
    Path(doc_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let record = match authorize_owner(&state, &doc_id, &headers, now_unix()) {
        Ok(record) => record,
        Err(response) => return response,
    };
    purge_doc(&state, &record.doc_id, Some(&record.share_id));
    StatusCode::NO_CONTENT.into_response()
}
