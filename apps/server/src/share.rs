//! Share links: anonymous, token-scoped access to one document.
//!
//! A share is created by an administrator, scoped to a single `doc_id`, and
//! carries a [`Permission`] and an optional expiry. The plaintext token is
//! returned exactly once; only a SHA-256 hash is persisted (see
//! [`crate::store::ShareRecord`]).
//!
//! # Token format
//!
//! ```text
//! zs1.<32 hex share id>.<64 hex secret>
//! ```
//!
//! The public id lets the server fetch exactly one candidate row; the secret is
//! then compared against the stored hash in **constant time** (`subtle`). Using
//! an id prefix keeps the comparison honest: no early-exit string compare and
//! no scan over every share.
//!
//! # Status codes (anonymous access)
//!
//! | condition                | HTTP |
//! |--------------------------|------|
//! | missing token            | 401  |
//! | unknown / malformed      | 401  |
//! | revoked                  | 410  |
//! | expired                  | 410  |
//! | token for another doc    | 403  |
//! | read-only share writes   | 403 (WebSocket close 1008) |
//!
//! Tokens are never written to logs; only `share_id` is logged.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use thiserror::Error;

use crate::store::{now_unix, NewShare, Permission, ShareRecord, Store, StoreError};
use crate::{valid_doc_id, ApiError, AppState};

/// Token prefix, bumped if the format ever changes.
pub const TOKEN_PREFIX: &str = "zs1";
/// Bytes of entropy in the public share id.
pub const SHARE_ID_BYTES: usize = 16;
/// Bytes of entropy in the secret part of the token.
pub const SECRET_BYTES: usize = 32;
/// Upper bound for `expires_in_secs` (10 years).
pub const MAX_TTL_SECS: u64 = 315_360_000;
/// Header that can carry a share token on anonymous endpoints.
pub const SHARE_TOKEN_HEADER: &str = "x-share-token";
/// Header that can carry the administrator token on management endpoints.
pub const ADMIN_TOKEN_HEADER: &str = "x-admin-token";
/// How long a cached share-liveness answer may be reused, in seconds. Matches
/// the server's expiry-sweep interval, so a change made directly in the store
/// (bypassing this process's cache) is never hidden from the read path for
/// longer than one second.
pub const LIVENESS_TTL_SECS: i64 = 1;
/// The cache drops stale entries once it grows past this many shares, so a
/// long-lived server does not accumulate rows for shares nobody uses.
const LIVENESS_CACHE_SOFT_LIMIT: usize = 1024;

// Invariant: the TTL must be at least one second. A zero value would (a) make
// `CachedLiveness::is_fresh` never report an entry as fresh, silently disabling
// the read-path cache, and (b) make `ws::EXPIRY_SWEEP_INTERVAL` zero, and
// `tokio::time::interval` panics on a zero period. Enforced at compile time so
// a future edit cannot quietly break either.
const _: () = {
    if LIVENESS_TTL_SECS < 1 {
        panic!("LIVENESS_TTL_SECS must be >= 1 second");
    }
};

/// Errors while minting a share.
#[derive(Debug, Error)]
pub enum ShareError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("cryptographic randomness unavailable: {0}")]
    Random(String),
    #[error("expires_in_secs must be between 1 and {MAX_TTL_SECS}")]
    InvalidTtl,
}

/// `zs1.<share id>.<secret>` — Debug redacts the secret.
#[derive(Clone, PartialEq, Eq)]
pub struct ShareToken {
    share_id: String,
    secret: String,
}

impl fmt::Debug for ShareToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ShareToken")
            .field("share_id", &self.share_id)
            .field("secret", &"<redacted>")
            .finish()
    }
}

impl ShareToken {
    /// Generate a token from the OS CSPRNG.
    pub fn generate() -> Result<Self, ShareError> {
        let mut id = [0u8; SHARE_ID_BYTES];
        let mut secret = [0u8; SECRET_BYTES];
        getrandom::fill(&mut id).map_err(|e| ShareError::Random(e.to_string()))?;
        getrandom::fill(&mut secret).map_err(|e| ShareError::Random(e.to_string()))?;
        Ok(Self {
            share_id: hex::encode(id),
            secret: hex::encode(secret),
        })
    }

    /// Rebuild the token's public id, or `None` when the token is malformed.
    pub fn public_id(raw: &str) -> Option<&str> {
        let rest = raw.strip_prefix(TOKEN_PREFIX)?.strip_prefix('.')?;
        let (share_id, secret) = rest.split_once('.')?;
        if share_id.len() != SHARE_ID_BYTES * 2 || secret.len() != SECRET_BYTES * 2 {
            return None;
        }
        if !share_id.bytes().all(|b| b.is_ascii_hexdigit())
            || !secret.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return None;
        }
        Some(share_id)
    }

    /// Parse a presented token. Returns `None` for anything malformed.
    pub fn parse(raw: &str) -> Option<Self> {
        let rest = raw.strip_prefix(TOKEN_PREFIX)?.strip_prefix('.')?;
        let (share_id, secret) = rest.split_once('.')?;
        if Self::public_id(raw)? != share_id {
            return None;
        }
        Some(Self {
            share_id: share_id.to_ascii_lowercase(),
            secret: secret.to_ascii_lowercase(),
        })
    }

    /// The public share id (stored in the clear).
    pub fn share_id(&self) -> &str {
        &self.share_id
    }

    /// The full bearer token. Use only for the one-time mint response.
    pub fn expose(&self) -> String {
        format!("{TOKEN_PREFIX}.{}.{}", self.share_id, self.secret)
    }
}

/// SHA-256 of the full token, hex encoded. Only this value is persisted.
pub fn hash_token(token: &ShareToken) -> String {
    let digest = Sha256::digest(token.expose().as_bytes());
    hex::encode(digest)
}

/// Constant-time comparison of a presented token against a stored hash.
pub fn verify_token(record: &ShareRecord, token: &ShareToken) -> bool {
    let computed = hash_token(token);
    let expected = record.token_hash.as_bytes();
    let computed = computed.as_bytes();
    expected.len() == computed.len() && bool::from(expected.ct_eq(computed))
}

/// Why a share lookup failed.
#[derive(Debug)]
pub enum AuthFailure {
    MissingToken,
    UnknownToken,
    Revoked,
    Expired,
    Store(StoreError),
}

impl AuthFailure {
    pub fn status(&self) -> StatusCode {
        match self {
            AuthFailure::MissingToken | AuthFailure::UnknownToken => StatusCode::UNAUTHORIZED,
            AuthFailure::Revoked | AuthFailure::Expired => StatusCode::GONE,
            AuthFailure::Store(_) => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            AuthFailure::MissingToken => "missing_token",
            AuthFailure::UnknownToken => "invalid_token",
            AuthFailure::Revoked => "share_revoked",
            AuthFailure::Expired => "share_expired",
            AuthFailure::Store(_) => "store_error",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            AuthFailure::MissingToken => "a share token is required",
            AuthFailure::UnknownToken => "the share token is not valid",
            AuthFailure::Revoked => "the share link has been revoked",
            AuthFailure::Expired => "the share link has expired",
            AuthFailure::Store(_) => "the share could not be resolved",
        }
    }
}

impl IntoResponse for AuthFailure {
    fn into_response(self) -> Response {
        if let AuthFailure::Store(err) = &self {
            tracing::error!(error = %err, "share lookup failed");
        }
        (self.status(), Json(serde_json::json!({
            "error": self.code(),
            "message": self.message(),
        })))
            .into_response()
    }
}

/// Resolve a presented token to its (validated) share record.
pub fn resolve(
    store: &Store,
    raw_token: &str,
    now: i64,
) -> Result<ShareRecord, AuthFailure> {
    let token = ShareToken::parse(raw_token).ok_or(AuthFailure::UnknownToken)?;
    let record = store
        .get_share(token.share_id())
        .map_err(AuthFailure::Store)?
        .ok_or(AuthFailure::UnknownToken)?;
    if !verify_token(&record, &token) {
        return Err(AuthFailure::UnknownToken);
    }
    if record.revoked {
        return Err(AuthFailure::Revoked);
    }
    if let Some(expires_at) = record.expires_at {
        if now >= expires_at {
            return Err(AuthFailure::Expired);
        }
    }
    Ok(record)
}

/// Load the stored row for `share_id` and confirm it is scoped to `doc_id`.
///
/// Expiry and revocation are *not* judged here: the caller decides with
/// [`liveness`], so the hard write path and the cached read path apply exactly
/// the same rules.
pub fn load_live_row(
    store: &Store,
    share_id: &str,
    doc_id: &str,
) -> Result<ShareRecord, AuthFailure> {
    let record = store
        .get_share(share_id)
        .map_err(AuthFailure::Store)?
        .ok_or(AuthFailure::UnknownToken)?;
    if record.doc_id != doc_id {
        return Err(AuthFailure::UnknownToken);
    }
    Ok(record)
}

/// Verdict for one share row at one instant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Liveness {
    /// Usable, with this permission.
    Valid(Permission),
    /// The row is flagged revoked.
    Revoked,
    /// The row's expiry is at or before the checked instant.
    Expired,
}

/// Decide whether a share row is live at `now`.
pub fn liveness(
    permission: Permission,
    revoked: bool,
    expires_at: Option<i64>,
    now: i64,
) -> Liveness {
    if revoked {
        Liveness::Revoked
    } else if expires_at.is_some_and(|at| now >= at) {
        Liveness::Expired
    } else {
        Liveness::Valid(permission)
    }
}

/// Re-check the share behind an already authenticated session, straight from
/// the store.
///
/// [`resolve`] authenticates the presented token at upgrade time; this helper
/// answers the narrower question a live connection keeps asking: is that share
/// still usable for `doc_id`, and with what permission, *right now*? The token
/// is not compared again (the session was bound to it at upgrade); revocation,
/// expiry and any permission change in the stored row take effect immediately.
///
/// This is the hard guarantee used before every write and is never served from
/// [`LivenessCache`].
pub fn check_live(
    store: &Store,
    share_id: &str,
    doc_id: &str,
    now: i64,
) -> Result<Permission, AuthFailure> {
    let record = load_live_row(store, share_id, doc_id)?;
    match liveness(record.permission, record.revoked, record.expires_at, now) {
        Liveness::Valid(permission) => Ok(permission),
        Liveness::Revoked => Err(AuthFailure::Revoked),
        Liveness::Expired => Err(AuthFailure::Expired),
    }
}

/// The share-row fields the read path needs, captured by a lookup at
/// `checked_at` (Unix seconds).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedLiveness {
    /// Document the share was checked against; a mismatch is treated as a
    /// miss so the retarget rule of [`check_live`] still holds.
    pub doc_id: String,
    pub permission: Permission,
    pub revoked: bool,
    pub expires_at: Option<i64>,
    /// When the row was read from the store.
    pub checked_at: i64,
}

impl CachedLiveness {
    /// Whether this answer may still be reused at `now`. The window closes one
    /// second after the row was read; a clock that jumps backwards also makes
    /// the entry stale rather than trusted.
    pub fn is_fresh(&self, now: i64) -> bool {
        now >= self.checked_at && now.saturating_sub(self.checked_at) < LIVENESS_TTL_SECS
    }

    /// Verdict from the cached fields. Expiry is re-evaluated on every hit, so
    /// a cached row is never treated as valid at or past its `expires_at`,
    /// even while the entry itself is still fresh.
    pub fn verdict(&self, now: i64) -> Liveness {
        liveness(self.permission, self.revoked, self.expires_at, now)
    }
}

/// Short-lived cache of share liveness, consulted only by the read path.
///
/// Fan-out to subscribers re-checks the share behind every session; with a
/// single SQLite connection those lookups queue behind writers. Reusing an
/// answer for at most [`LIVENESS_TTL_SECS`] removes the per-frame query without
/// widening access: the write path never consults this cache, expiry is
/// re-judged on every hit, and the revocation endpoint drops the entry so a
/// revoked share closes immediately.
///
/// # Process scope
///
/// The cache lives in this process only. With more than one server process the
/// entries are independent, so a revocation performed through another instance
/// is noticed here only when this process's entry expires (at most
/// [`LIVENESS_TTL_SECS`], i.e. about one second) and the read path re-reads the
/// store. Writes are unaffected on every instance because [`check_live`] always
/// reads the store. Single-instance SQLite is the only supported deployment;
/// see `apps/server/README.md`.
#[derive(Debug, Default)]
pub struct LivenessCache {
    entries: Mutex<HashMap<String, CachedLiveness>>,
}

impl LivenessCache {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, CachedLiveness>> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// A fresh entry, if the share was checked less than one TTL ago.
    pub fn get(&self, share_id: &str, now: i64) -> Option<CachedLiveness> {
        let entries = self.lock();
        let entry = entries.get(share_id)?;
        if entry.is_fresh(now) {
            Some(entry.clone())
        } else {
            None
        }
    }

    /// Remember a row read at `entry.checked_at`.
    pub fn insert(&self, share_id: &str, entry: CachedLiveness) {
        let mut entries = self.lock();
        if entries.len() >= LIVENESS_CACHE_SOFT_LIMIT {
            let now = entry.checked_at;
            entries.retain(|_, cached| cached.is_fresh(now));
        }
        entries.insert(share_id.to_string(), entry);
    }

    /// Drop the entry for `share_id`; the next read re-checks the store.
    pub fn invalidate(&self, share_id: &str) {
        self.lock().remove(share_id);
    }

    /// The stored entry for `share_id` even if it is stale (tests: observe the
    /// cache without racing the clock).
    #[cfg(test)]
    pub fn raw(&self, share_id: &str) -> Option<CachedLiveness> {
        self.lock().get(share_id).cloned()
    }

    /// Number of stored entries (tests: observe the soft-limit trim).
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.lock().len()
    }
}

/// A freshly minted share and its one-time plaintext token.
#[derive(Debug)]
pub struct MintedShare {
    pub token: ShareToken,
    pub record: ShareRecord,
}

/// Resolve a requested TTL into an absolute expiry, enforcing the same bounds
/// on creation and on later edits.
pub fn expiry_from_ttl(now: i64, expires_in_secs: Option<u64>) -> Result<Option<i64>, ShareError> {
    match expires_in_secs {
        None => Ok(None),
        Some(secs) if secs == 0 || secs > MAX_TTL_SECS => Err(ShareError::InvalidTtl),
        Some(secs) => Ok(Some(
            now.saturating_add(i64::try_from(secs).unwrap_or(i64::MAX)),
        )),
    }
}

/// Create and persist a share. Compliance with `expires_in_secs` is checked here
/// so both the HTTP path and tests share one validation rule.
pub fn mint(
    store: &Store,
    doc_id: &str,
    permission: Permission,
    expires_in_secs: Option<u64>,
    now: i64,
) -> Result<MintedShare, ShareError> {
    let expires_at = expiry_from_ttl(now, expires_in_secs)?;
    let token = ShareToken::generate()?;
    let record = ShareRecord {
        share_id: token.share_id().to_string(),
        doc_id: doc_id.to_string(),
        token_hash: hash_token(&token),
        permission,
        expires_at,
        revoked: false,
        created_at: now,
    };
    store.insert_share(&NewShare {
        share_id: record.share_id.clone(),
        doc_id: record.doc_id.clone(),
        token_hash: record.token_hash.clone(),
        permission: record.permission,
        expires_at: record.expires_at,
        created_at: record.created_at,
    })?;
    tracing::info!(share_id = %record.share_id, doc_id = %record.doc_id, permission = %record.permission.as_str(), "share minted");
    Ok(MintedShare { token, record })
}

/// Administrator credential, compared in constant time via SHA-256 digests.
#[derive(Clone)]
pub struct AdminAuth {
    expected: String,
}

impl fmt::Debug for AdminAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AdminAuth(<redacted>)")
    }
}

impl AdminAuth {
    pub fn new(expected: impl Into<String>) -> Self {
        Self {
            expected: expected.into(),
        }
    }

    /// Constant-time comparison. Both sides are hashed first so the comparison
    /// is over equal-length inputs regardless of the submitted token length.
    pub fn verify(&self, presented: &str) -> bool {
        let a = Sha256::digest(presented.as_bytes());
        let b = Sha256::digest(self.expected.as_bytes());
        bool::from(a.as_slice().ct_eq(b.as_slice()))
    }
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn presented_share_token<'a>(headers: &'a HeaderMap, query_token: Option<&'a str>) -> Option<&'a str> {
    query_token
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(SHARE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .or_else(|| bearer(headers))
}

fn require_admin(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    let Some(admin) = state.admin.as_ref() else {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "sharing_disabled",
            "share management is disabled: set ZNOTES_ADMIN_TOKEN on the server",
        ));
    };
    let presented = headers
        .get(ADMIN_TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .or_else(|| bearer(headers))
        .unwrap_or("");
    if presented.is_empty() || !admin.verify(presented) {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "admin_required",
            "a valid administrator token is required",
        ));
    }
    Ok(())
}

/// Account access tokens manage only documents already owned by that account.
/// Administrator credentials retain their existing all-document scope.
fn management_owner(state: &AppState, headers: &HeaderMap) -> Result<Option<String>, ApiError> {
    if bearer(headers).is_some_and(crate::auth::is_access_token) {
        return crate::auth::authenticate(state, headers).map(|context| Some(context.user_id));
    }
    require_admin(state, headers)?;
    Ok(None)
}

fn require_owned_doc(state: &AppState, owner: Option<&str>, doc_id: &str) -> Result<(), ApiError> {
    if let Some(owner) = owner {
        if state.store.doc_owner(doc_id)?.as_deref() != Some(owner) {
            return Err(ApiError::not_found("not_found", "document not found"));
        }
    }
    Ok(())
}

fn authorize_managed_share(state: &AppState, headers: &HeaderMap, share_id: &str) -> Result<(), ApiError> {
    let owner = management_owner(state, headers)?;
    if owner.is_some() {
        let share = state.store.get_share(share_id)?
            .ok_or_else(|| ApiError::not_found("share_not_found", "no such share"))?;
        require_owned_doc(state, owner.as_deref(), &share.doc_id)?;
    }
    Ok(())
}

/// View of a share that never includes the token or its hash.
#[derive(Debug, Serialize)]
pub struct ShareView {
    pub share_id: String,
    pub doc_id: String,
    pub permission: Permission,
    pub expires_at: Option<i64>,
    pub revoked: bool,
    pub created_at: i64,
}

impl From<ShareRecord> for ShareView {
    fn from(record: ShareRecord) -> Self {
        Self {
            share_id: record.share_id,
            doc_id: record.doc_id,
            permission: record.permission,
            expires_at: record.expires_at,
            revoked: record.revoked,
            created_at: record.created_at,
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct CreateShareRequest {
    pub doc_id: String,
    pub permission: Permission,
    pub expires_in_secs: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CreateShareResponse {
    pub share_id: String,
    pub doc_id: String,
    pub permission: Permission,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    /// Returned exactly once; only its SHA-256 hash is stored.
    pub token: String,
}

/// `POST /api/shares` — account-owned document or administrator.
pub async fn create_share(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<CreateShareRequest>,
) -> Result<(StatusCode, Json<CreateShareResponse>), ApiError> {
    let owner = management_owner(&state, &headers)?;
    let doc_id = body.doc_id.trim().to_string();
    if !valid_doc_id(&doc_id) {
        return Err(ApiError::bad_request(
            "invalid_doc_id",
            "doc_id must be 1-128 characters of [A-Za-z0-9._:-]",
        ));
    }
    require_owned_doc(&state, owner.as_deref(), &doc_id)?;
    let store = Arc::clone(&state.store);
    let permission = body.permission;
    let ttl = body.expires_in_secs;
    let minted = tokio::task::spawn_blocking(move || {
        mint(&store, &doc_id, permission, ttl, now_unix())
    })
    .await
    .map_err(|e| ApiError::internal(format!("share task failed: {e}")))?
    .map_err(|e| match e {
        ShareError::InvalidTtl => ApiError::bad_request("invalid_ttl", e.to_string()),
        other => ApiError::internal(other.to_string()),
    })?;
    let response = CreateShareResponse {
        share_id: minted.record.share_id.clone(),
        doc_id: minted.record.doc_id.clone(),
        permission: minted.record.permission,
        expires_at: minted.record.expires_at,
        created_at: minted.record.created_at,
        token: minted.token.expose(),
    };
    Ok((StatusCode::CREATED, Json(response)))
}

/// `GET /api/shares` — metadata only; an account sees its own documents.
pub async fn list_shares(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Vec<ShareView>>, ApiError> {
    let owner = management_owner(&state, &headers)?;
    let store = Arc::clone(&state.store);
    let shares = match owner {
        Some(owner) => store.list_shares_for_owner(&owner)?,
        None => store.list_shares()?,
    };
    Ok(Json(shares.into_iter().map(ShareView::from).collect()))
}

/// `GET /api/shares/{share_id}` — account-owned share or administrator.
pub async fn get_share(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(share_id): Path<String>,
) -> Result<Json<ShareView>, ApiError> {
    let owner = management_owner(&state, &headers)?;
    let store = Arc::clone(&state.store);
    let share = store
        .get_share(&share_id)?
        .filter(|share| !crate::temp_share::is_temp_doc_id(&share.doc_id))
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "share_not_found", "no such share"))?;
    require_owned_doc(&state, owner.as_deref(), &share.doc_id)?;
    Ok(Json(ShareView::from(share)))
}

/// `DELETE /api/shares/{share_id}` — revoke a share the caller may manage.
pub async fn revoke_share(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(share_id): Path<String>,
) -> Result<StatusCode, ApiError> {
    authorize_managed_share(&state, &headers, &share_id)?;
    if let Some(record) = state.store.get_share(&share_id)? {
        if crate::temp_share::is_temp_doc_id(&record.doc_id) {
            return Err(ApiError::new(
                StatusCode::NOT_FOUND,
                "share_not_found",
                "no live share with that id",
            ));
        }
    }
    let store = Arc::clone(&state.store);
    let id_for_task = share_id.clone();
    let revoked = tokio::task::spawn_blocking(move || store.revoke_share(&id_for_task))
        .await
        .map_err(|e| ApiError::internal(format!("share task failed: {e}")))?
        .map_err(ApiError::from)?;
    if revoked {
        // Drop the read path's cached liveness first: the socket close below
        // is the prompt path, but a read that is already past it must not be
        // served from an answer captured before the revocation.
        state.hub.invalidate_share_liveness(&share_id);
        // Close sockets that were opened with this share before it was revoked;
        // expiry and revocation must not need a fresh client frame to take
        // effect.
        state.hub.close_share_sessions(&share_id);
        tracing::info!(share_id = %share_id, "share revoked");
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "share_not_found",
            "no live share with that id",
        ))
    }
}

#[derive(Debug, Deserialize)]
pub struct UpdateShareRequest {
    /// Leave unchanged when absent.
    pub permission: Option<Permission>,
    /// Leave the expiry unchanged when absent; `null` is not a TTL. To make a
    /// link permanent send `never_expires: true`.
    #[serde(default)]
    pub expires_in_secs: Option<u64>,
    /// Clear the expiry (the link never expires).
    #[serde(default)]
    pub never_expires: bool,
}

/// `PATCH /api/shares/{share_id}` — administrator-only, in-place policy change.
///
/// The token itself does not change: the recipient keeps the same link, while
/// the server re-checks the stored row on every request and on every live
/// session frame. A downgrade to read therefore stops writes immediately, a
/// shorter expiry takes effect immediately, and the plaintext token is never
/// returned again.
pub async fn update_share(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(share_id): Path<String>,
    Json(body): Json<UpdateShareRequest>,
) -> Result<Json<ShareView>, ApiError> {
    authorize_managed_share(&state, &headers, &share_id)?;
    if let Some(record) = state.store.get_share(&share_id)? {
        if crate::temp_share::is_temp_doc_id(&record.doc_id) {
            return Err(ApiError::new(
                StatusCode::NOT_FOUND,
                "share_not_found",
                "no such share",
            ));
        }
    }
    if body.never_expires && body.expires_in_secs.is_some() {
        return Err(ApiError::bad_request(
            "invalid_update",
            "expires_in_secs and never_expires are mutually exclusive",
        ));
    }
    let expiry_update = if body.never_expires {
        Some(None)
    } else {
        match body.expires_in_secs {
            Some(secs) => Some(
                expiry_from_ttl(now_unix(), Some(secs))
                    .map_err(|e| ApiError::bad_request("invalid_ttl", e.to_string()))?,
            ),
            None => None,
        }
    };
    let permission = body.permission;
    if permission.is_none() && expiry_update.is_none() {
        return Err(ApiError::bad_request(
            "no_changes",
            "provide permission, expires_in_secs or never_expires",
        ));
    }

    let store = Arc::clone(&state.store);
    let id_for_task = share_id.clone();
    let updated = tokio::task::spawn_blocking(move || {
        store.update_share_policy(&id_for_task, permission, expiry_update)
    })
    .await
    .map_err(|e| ApiError::internal(format!("share task failed: {e}")))?
    .map_err(ApiError::from)?;
    if !updated {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "share_not_found",
            "no live share with that id",
        ));
    }
    // The read path may reuse a liveness answer for one second; drop it so the
    // new permission/expiry applies to the very next delivery. The write path
    // reads the store on every frame and needs no invalidation.
    state.hub.invalidate_share_liveness(&share_id);

    let store = Arc::clone(&state.store);
    let record = tokio::task::spawn_blocking(move || store.get_share(&share_id))
        .await
        .map_err(|e| ApiError::internal(format!("share task failed: {e}")))?
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "share_not_found", "no such share"))?;
    tracing::info!(share_id = %record.share_id, permission = %record.permission.as_str(), "share updated");
    Ok(Json(ShareView::from(record)))
}

#[derive(Debug, Deserialize)]
pub struct SharedQuery {
    pub token: Option<String>,
}

/// `GET /api/shared/doc` — anonymous read of the shared document's merged CRDT
/// state. No login required; the token is the credential.
pub async fn get_shared_doc(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SharedQuery>,
) -> Response {
    let Some(raw_token) = presented_share_token(&headers, query.token.as_deref()) else {
        return AuthFailure::MissingToken.into_response();
    };
    let store = Arc::clone(&state.store);
    let raw = raw_token.to_string();
    let resolved = tokio::task::spawn_blocking(move || resolve(&store, &raw, now_unix())).await;
    let record = match resolved {
        Ok(Ok(record)) => record,
        Ok(Err(failure)) => return failure.into_response(),
        Err(err) => {
            tracing::error!(error = %err, "share lookup task failed");
            return ApiError::internal("share lookup failed").into_response();
        }
    };

    let app_state = Arc::clone(&state);
    let doc_id = record.doc_id.clone();
    let snapshot = tokio::task::spawn_blocking(move || app_state.doc_snapshot(&doc_id)).await;
    let snapshot = match snapshot {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(err)) => {
            tracing::error!(error = %err, "document snapshot failed");
            return ApiError::internal("document snapshot failed").into_response();
        }
        Err(err) => {
            tracing::error!(error = %err, "document snapshot task failed");
            return ApiError::internal("document snapshot failed").into_response();
        }
    };

    let mut response = Response::new(Body::from(snapshot));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(value) = HeaderValue::from_str(&record.doc_id) {
        response
            .headers_mut()
            .insert(header::HeaderName::from_static("x-znotes-doc-id"), value);
    }
    response.headers_mut().insert(
        header::HeaderName::from_static("x-znotes-permission"),
        HeaderValue::from_static(record.permission.as_str()),
    );
    response
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use serde_json::json;
    use tower::ServiceExt;

    use super::*;
    use crate::router;
    use crate::store::{Permission, Store};

    fn test_state() -> Arc<AppState> {
        Arc::new(AppState::new(
            Arc::new(Store::open_in_memory().unwrap()),
            Some("admin-secret".to_string()),
            8 * 1024 * 1024,
        ))
    }

    fn request(
        method: &str,
        uri: &str,
        body: Option<serde_json::Value>,
        headers: &[(&str, &str)],
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        match body {
            Some(value) => builder
                .header("content-type", "application/json")
                .body(Body::from(value.to_string()))
                .unwrap(),
            None => builder.body(Body::empty()).unwrap(),
        }
    }

    async fn create(app: &axum::Router, doc_id: &str, permission: &str) -> CreateShareResponse {
        let response = app
            .clone()
            .oneshot(request(
                "POST",
                "/api/shares",
                Some(json!({"doc_id": doc_id, "permission": permission})),
                &[("authorization", "Bearer admin-secret")],
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn token_format_is_csprng_and_hash_matches() {
        let token = ShareToken::generate().unwrap();
        assert_eq!(token.share_id().len(), SHARE_ID_BYTES * 2);
        assert_eq!(token.expose().len(), 4 + SHARE_ID_BYTES * 2 + 1 + SECRET_BYTES * 2);
        let other = ShareToken::generate().unwrap();
        assert_ne!(token.expose(), other.expose());

        let parsed = ShareToken::parse(&token.expose()).unwrap();
        assert_eq!(parsed, token);

        let record = ShareRecord {
            share_id: token.share_id().to_string(),
            doc_id: "note-1".into(),
            token_hash: hash_token(&token),
            permission: Permission::Read,
            expires_at: None,
            revoked: false,
            created_at: 0,
        };
        assert!(verify_token(&record, &token));
        let mut wrong = token.clone();
        wrong.secret = "0".repeat(SECRET_BYTES * 2);
        assert!(!verify_token(&record, &wrong));
        assert!(!format!("{token:?}").contains(&token.secret));
        assert!(!format!("{record:?}").contains(&record.token_hash));
    }

    #[test]
    fn malformed_tokens_are_rejected() {
        for raw in [
            "",
            "zs1",
            "zs1.",
            "zs1.abc.def",
            "nope.0123456789abcdef0123456789abcdef.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        ] {
            assert!(ShareToken::parse(raw).is_none(), "{raw}");
        }
    }

    #[tokio::test]
    async fn admin_endpoints_require_admin_and_never_return_hashes() {
        let state = test_state();
        let app = router(state.clone());

        let denied = app
            .clone()
            .oneshot(request(
                "POST",
                "/api/shares",
                Some(json!({"doc_id": "note-1", "permission": "read"})),
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

        let created = create(&app, "note-1", "read").await;
        assert!(created.token.starts_with("zs1."));
        assert_eq!(created.permission, Permission::Read);

        let stored = state.store.list_shares().unwrap();
        assert_eq!(stored.len(), 1);
        assert_ne!(stored[0].token_hash, created.token);
        assert!(!created.token.contains(&stored[0].token_hash));

        let list = app
            .clone()
            .oneshot(request(
                "GET",
                "/api/shares",
                None,
                &[("x-admin-token", "admin-secret")],
            ))
            .await
            .unwrap();
        assert_eq!(list.status(), StatusCode::OK);
        let bytes = list.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(!text.contains(&created.token));
        assert!(!text.contains(&stored[0].token_hash));
        assert!(!text.contains("token"));
    }

    #[tokio::test]
    async fn anonymous_read_and_status_codes() {
        let state = test_state();
        let app = router(state.clone());
        let created = create(&app, "note-1", "read").await;
        // Put some content into the document.
        state
            .apply_update("note-1", &sample_update("note-1", "hello"))
            .unwrap();

        let ok = app
            .clone()
            .oneshot(request(
                "GET",
                &format!("/api/shared/doc?token={}", created.token),
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(
            ok.headers()
                .get("x-znotes-permission")
                .unwrap()
                .to_str()
                .unwrap(),
            "read"
        );
        assert_eq!(
            ok.headers()
                .get("x-znotes-doc-id")
                .unwrap()
                .to_str()
                .unwrap(),
            "note-1"
        );
        let bytes = ok.into_body().collect().await.unwrap().to_bytes();
        let mut replay = znotes_sync::DocRegistry::new();
        replay.create_with_client_id("note-1", 3);
        replay.apply_update("note-1", &bytes).unwrap();
        assert_eq!(replay.text("note-1").unwrap(), "hello");

        let missing = app
            .clone()
            .oneshot(request("GET", "/api/shared/doc", None, &[]))
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::UNAUTHORIZED);

        let invalid = app
            .clone()
            .oneshot(request(
                "GET",
                "/api/shared/doc?token=zs1.00000000000000000000000000000000.0000000000000000000000000000000000000000000000000000000000000000",
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(invalid.status(), StatusCode::UNAUTHORIZED);

        // Expired share -> 410 Gone.
        let short = create_expiring(&app, "note-1", 1).await;
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let expired = app
            .clone()
            .oneshot(request(
                "GET",
                &format!("/api/shared/doc?token={}", short.token),
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(expired.status(), StatusCode::GONE);
        let bytes = expired.into_body().collect().await.unwrap().to_bytes();
        assert!(String::from_utf8_lossy(&bytes).contains("share_expired"));

        // Revoked share -> 410 Gone.
        let revoked = create(&app, "note-1", "write").await;
        let revoke = app
            .clone()
            .oneshot(request(
                "DELETE",
                &format!("/api/shares/{}", revoked.share_id),
                None,
                &[("authorization", "Bearer admin-secret")],
            ))
            .await
            .unwrap();
        assert_eq!(revoke.status(), StatusCode::NO_CONTENT);
        let gone = app
            .clone()
            .oneshot(request(
                "GET",
                &format!("/api/shared/doc?token={}", revoked.token),
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(gone.status(), StatusCode::GONE);
    }

    async fn create_expiring(app: &axum::Router, doc_id: &str, secs: u64) -> CreateShareResponse {
        let response = app
            .clone()
            .oneshot(request(
                "POST",
                "/api/shares",
                Some(json!({"doc_id": doc_id, "permission": "read", "expires_in_secs": secs})),
                &[("authorization", "Bearer admin-secret")],
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn patch_share(
        app: &axum::Router,
        share_id: &str,
        body: serde_json::Value,
    ) -> (StatusCode, serde_json::Value) {
        let response = app
            .clone()
            .oneshot(request(
                "PATCH",
                &format!("/api/shares/{share_id}"),
                Some(body),
                &[("authorization", "Bearer admin-secret")],
            ))
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value = if bytes.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, value)
    }

    #[tokio::test]
    async fn update_share_changes_permission_in_place() {
        let state = test_state();
        let app = router(state.clone());
        let created = create(&app, "note-1", "write").await;
        state
            .apply_update("note-1", &sample_update("note-1", "hello"))
            .unwrap();

        let (status, view) = patch_share(
            &app,
            &created.share_id,
            json!({"permission": "read"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["share_id"], created.share_id);
        assert_eq!(view["permission"], "read");
        assert_eq!(view["expires_at"], serde_json::Value::Null);
        assert_eq!(view["revoked"], false);
        // The one-time token is never echoed back by an update.
        assert!(view.get("token").is_none());

        // The same link now reads, and reports the new permission.
        let read = app
            .clone()
            .oneshot(request(
                "GET",
                &format!("/api/shared/doc?token={}", created.token),
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(read.status(), StatusCode::OK);
        assert_eq!(
            read.headers()
                .get("x-znotes-permission")
                .unwrap()
                .to_str()
                .unwrap(),
            "read"
        );
    }

    #[tokio::test]
    async fn update_share_expiry_takes_effect_and_can_be_extended() {
        let state = test_state();
        let app = router(state.clone());
        let created = create(&app, "note-1", "read").await;
        state
            .apply_update("note-1", &sample_update("note-1", "hello"))
            .unwrap();

        let (status, view) =
            patch_share(&app, &created.share_id, json!({"expires_in_secs": 1})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(view["expires_at"].as_i64().unwrap() > 0);

        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let expired = app
            .clone()
            .oneshot(request(
                "GET",
                &format!("/api/shared/doc?token={}", created.token),
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(expired.status(), StatusCode::GONE);

        // Extending an expired (but not revoked) share brings the same link
        // back to life; revocation, by contrast, is permanent.
        let (status, view) =
            patch_share(&app, &created.share_id, json!({"never_expires": true})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(view["expires_at"], serde_json::Value::Null);
        let live = app
            .clone()
            .oneshot(request(
                "GET",
                &format!("/api/shared/doc?token={}", created.token),
                None,
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(live.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn update_share_validates_input_and_requires_admin() {
        let state = test_state();
        let app = router(state.clone());
        let created = create(&app, "note-1", "read").await;

        let denied = app
            .clone()
            .oneshot(request(
                "PATCH",
                &format!("/api/shares/{}", created.share_id),
                Some(json!({"permission": "write"})),
                &[],
            ))
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);

        let (status, body) = patch_share(&app, &created.share_id, json!({})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "no_changes");

        let (status, body) =
            patch_share(&app, &created.share_id, json!({"expires_in_secs": 0})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid_ttl");

        let (status, body) = patch_share(
            &app,
            &created.share_id,
            json!({"expires_in_secs": 60, "never_expires": true}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid_update");

        let (status, body) =
            patch_share(&app, "ffffffffffffffffffffffffffffffff", json!({"permission": "read"}))
                .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"], "share_not_found");
    }

    #[tokio::test]
    async fn update_share_cannot_revive_a_revoked_link() {
        let state = test_state();
        let app = router(state.clone());
        let created = create(&app, "note-1", "read").await;

        let revoke = app
            .clone()
            .oneshot(request(
                "DELETE",
                &format!("/api/shares/{}", created.share_id),
                None,
                &[("authorization", "Bearer admin-secret")],
            ))
            .await
            .unwrap();
        assert_eq!(revoke.status(), StatusCode::NO_CONTENT);

        let (status, body) =
            patch_share(&app, &created.share_id, json!({"permission": "write"})).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"], "share_not_found");
        let store = state.store.get_share(&created.share_id).unwrap().unwrap();
        assert!(store.revoked, "a PATCH must not clear the revoked flag");
    }

    fn sample_update(doc_id: &str, text: &str) -> Vec<u8> {
        let mut registry = znotes_sync::DocRegistry::new();
        registry.create_with_client_id(doc_id, 7);
        registry.append_text(doc_id, text).unwrap()
    }

    fn sample_liveness(checked_at: i64) -> CachedLiveness {
        CachedLiveness {
            doc_id: "note-1".into(),
            permission: Permission::Write,
            revoked: false,
            expires_at: Some(1_000),
            checked_at,
        }
    }

    #[test]
    fn cached_liveness_closes_after_one_second_and_never_past_expiry() {
        let entry = sample_liveness(998);
        assert!(entry.is_fresh(998));
        assert!(
            !entry.is_fresh(999),
            "a snapshot older than one second must be re-read"
        );
        // Freshness and expiry are judged separately: a row that is already
        // expired is rejected even by a same-second cached answer.
        let fresh_but_expired = sample_liveness(1_000);
        assert!(fresh_but_expired.is_fresh(1_000));
        assert_eq!(fresh_but_expired.verdict(1_000), Liveness::Expired);
        assert_eq!(
            sample_liveness(998).verdict(999),
            Liveness::Valid(Permission::Write)
        );
        // A clock that jumps backwards does not extend the window.
        assert!(!fresh_but_expired.is_fresh(999));
    }

    #[test]
    fn liveness_rule_matches_the_hard_check() {
        assert_eq!(
            liveness(Permission::Read, false, None, 0),
            Liveness::Valid(Permission::Read)
        );
        assert_eq!(liveness(Permission::Read, true, None, 0), Liveness::Revoked);
        assert_eq!(
            liveness(Permission::Read, false, Some(5), 4),
            Liveness::Valid(Permission::Read)
        );
        assert_eq!(
            liveness(Permission::Read, false, Some(5), 5),
            Liveness::Expired
        );
    }

    #[test]
    fn liveness_cache_serves_only_fresh_entries_and_drops_invalidated_ones() {
        let cache = LivenessCache::default();
        let entry = sample_liveness(100);
        cache.insert("share-a", entry.clone());
        assert_eq!(cache.get("share-a", 100), Some(entry.clone()));
        assert_eq!(cache.get("share-a", 101), None);
        assert_eq!(cache.get("share-b", 100), None);

        cache.insert("share-a", entry);
        cache.invalidate("share-a");
        assert_eq!(cache.get("share-a", 100), None);
    }

    #[test]
    fn liveness_cache_ttl_boundary_hits_same_second_and_misses_next() {
        let cache = LivenessCache::default();
        let entry = sample_liveness(100);
        cache.insert("share-a", entry.clone());

        // Same second as the store read: a hit, no re-read needed.
        assert_eq!(cache.get("share-a", 100), Some(entry));
        // Exactly one second later the one-second window is closed: a miss, so
        // the read path re-checks the store.
        assert_eq!(cache.get("share-a", 101), None);
        // The miss was the freshness gate, not an eviction: the entry is still
        // stored, so a clock that jumps backwards cannot resurrect a stale one
        // through this path either.
        assert!(cache.raw("share-a").is_some());
    }

    #[test]
    fn liveness_cache_evicts_stale_entries_past_soft_limit() {
        let cache = LivenessCache::default();
        let base = 100;
        // Fill exactly to the soft limit with entries that are all fresh at
        // `base`.
        for i in 0..LIVENESS_CACHE_SOFT_LIMIT {
            cache.insert(&format!("share-{i}"), sample_liveness(base));
        }
        assert_eq!(cache.len(), LIVENESS_CACHE_SOFT_LIMIT);

        // One more insert past the limit re-checks freshness against the
        // incoming entry's timestamp. Once the old entries have fallen out of
        // the one-second window they are trimmed, so the size falls back
        // instead of growing without bound (and without panicking on the big
        // map).
        let later = base + LIVENESS_TTL_SECS;
        cache.insert("share-new", sample_liveness(later));
        assert_eq!(
            cache.len(),
            1,
            "entries older than one TTL must be evicted, leaving only the new one"
        );
        assert!(cache.get("share-new", later).is_some());
        assert_eq!(
            cache.get("share-0", later),
            None,
            "a trimmed entry must be gone, not merely served as stale"
        );

        // Entries still inside the window at the incoming timestamp are kept:
        // the soft limit trims staleness, it does not clear the whole cache.
        let cache = LivenessCache::default();
        for i in 0..LIVENESS_CACHE_SOFT_LIMIT {
            cache.insert(&format!("fresh-{i}"), sample_liveness(later));
        }
        cache.insert("fresh-new", sample_liveness(later));
        assert_eq!(
            cache.len(),
            LIVENESS_CACHE_SOFT_LIMIT + 1,
            "fresh entries must survive the trim"
        );
    }
}
