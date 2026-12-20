//! Account authentication for the browser and device-management layers.
//!
//! * `POST /api/auth/register` — create an account (email + Argon2id password).
//! * `POST /api/auth/login` — verify the password, register the device and
//!   issue a short-lived access token plus a rotatable refresh token.
//! * `POST /api/auth/refresh` — rotate the refresh token (single use); reusing
//!   an already-consumed token is treated as theft and revokes the whole device.
//! * `POST /api/auth/logout` — revoke the calling session.
//!
//! # Token design
//!
//! Tokens are opaque, randomly generated values of the form
//! `<prefix>.<id>.<secret>`:
//!
//! * access tokens use prefix [`ACCESS_TOKEN_PREFIX`] (`za1`) and live for
//!   [`ACCESS_TTL_SECS`] (15 minutes);
//! * refresh tokens use prefix [`REFRESH_TOKEN_PREFIX`] (`zr1`) and live for
//!   [`REFRESH_TTL_SECS`] (30 days).
//!
//! Only a SHA-256 hash of the full token is persisted; the plaintext exists only
//! in the one-time response. Refresh tokens are single use: each successful
//! refresh marks the old row `used` and mints a fresh pair in the same session.
//!
//! # Safety rules
//!
//! * Login never reveals whether an account exists: unknown email, wrong
//!   password and malformed input all return the same `invalid_credentials`
//!   response, and an unknown email still pays the cost of one password verify
//!   so the timing is comparable.
//! * Every auth endpoint is rate limited per client IP (in memory).
//! * Protected endpoints require a valid bearer access token; anything else is
//!   `401`.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, OnceLock};

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{ConnectInfo, FromRequestParts, State};
use axum::http::request::Parts;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::store::{
    now_unix, NewToken, RefreshOutcome, Store, StoreError, TokenKind, UserRecord,
};
use crate::{ApiError, AppState};

/// Access-token prefix. Also how `ws.rs` tells an account token apart from a
/// share token before it validates anything.
pub const ACCESS_TOKEN_PREFIX: &str = "za1";
/// Refresh-token prefix.
pub const REFRESH_TOKEN_PREFIX: &str = "zr1";
/// Access-token lifetime: 15 minutes.
pub const ACCESS_TTL_SECS: i64 = 15 * 60;
/// Refresh-token lifetime: 30 days.
pub const REFRESH_TTL_SECS: i64 = 30 * 24 * 60 * 60;
/// Minimum accepted password length.
pub const MIN_PASSWORD_LEN: usize = 8;
/// Auth requests allowed per client IP per rate-limit window.
pub const RATE_LIMIT_PER_WINDOW: u32 = 10;
/// Rate-limit window, in seconds.
pub const RATE_LIMIT_WINDOW_SECS: i64 = 60;

/// A deliberately small, offline list of very common passwords. Case-insensitive.
const WEAK_PASSWORDS: &[&str] = &[
    "password",
    "password1",
    "passw0rd",
    "12345678",
    "123456789",
    "1234567890",
    "qwerty123",
    "qwertyuiop",
    "admin123",
    "letmein123",
    "iloveyou",
    "11111111",
    "abc12345",
    "1q2w3e4r",
    "welcome1",
    "changeme",
];

/// Errors raised while hashing or generating auth material.
#[derive(Debug, thiserror::Error)]
pub enum AuthError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("cryptographic randomness unavailable: {0}")]
    Random(String),
    #[error("password hashing failed: {0}")]
    Hash(String),
}

impl From<AuthError> for ApiError {
    fn from(err: AuthError) -> Self {
        tracing::error!(error = %err, "authentication failure");
        ApiError::internal("authentication failed")
    }
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct Bucket {
    window_start: i64,
    count: u32,
}

/// Fixed-window, in-memory rate limiter keyed by an opaque client key (the
/// client IP). Intentionally simple: a process-local guard against credential
/// stuffing, not a distributed quota.
#[derive(Debug)]
pub struct RateLimiter {
    buckets: Mutex<HashMap<String, Bucket>>,
    limit: u32,
    window: i64,
}

impl RateLimiter {
    pub fn new(limit: u32, window_secs: i64) -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
            limit: limit.max(1),
            window: window_secs.max(1),
        }
    }

    /// Record one request for `key`. Returns `true` when it is within budget.
    pub fn check(&self, key: &str, now: i64) -> bool {
        let mut buckets = self
            .buckets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // Keep the map from growing without bound on a long-lived server.
        if buckets.len() > 8192 {
            buckets.retain(|_, bucket| now.saturating_sub(bucket.window_start) < self.window);
        }
        let bucket = buckets.entry(key.to_string()).or_insert(Bucket {
            window_start: now,
            count: 0,
        });
        if now.saturating_sub(bucket.window_start) >= self.window {
            bucket.window_start = now;
            bucket.count = 0;
        }
        if bucket.count >= self.limit {
            return false;
        }
        bucket.count += 1;
        true
    }
}

// ---------------------------------------------------------------------------
// Client address extraction
// ---------------------------------------------------------------------------

/// Peer address from the connection, if the server was started with connect
/// info (real serving) — absent when tests drive the router in-process.
pub struct ClientAddr(pub Option<IpAddr>);

impl<S> FromRequestParts<S> for ClientAddr
where
    S: Send + Sync,
{
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|info| info.0.ip());
        Ok(ClientAddr(peer))
    }
}

/// Client IP taken from the forwarded headers, if they are trusted.
///
/// `X-Forwarded-For` / `X-Real-IP` are attacker-controlled on a direct public
/// connection: a client can put a new address in every request and the per-IP
/// limiter would never see the same key twice. These headers are only read
/// behind a trusted reverse proxy (see [`client_ip_string`]).
fn forwarded_ip(headers: &HeaderMap) -> Option<String> {
    if let Some(value) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = value
            .split(',')
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(first.to_string());
        }
    }
    headers
        .get("x-real-ip")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Best-effort client IP for rate limiting and IP digests.
///
/// Forwarded headers are honoured **only** when `trust_forwarded` is set, which
/// the operator signals by pointing the server at a trusted reverse proxy
/// (`ZNOTES_TRUSTED_PROXY=true`). Otherwise the socket peer address is
/// authoritative and any `X-Forwarded-For` / `X-Real-IP` value is ignored, so a
/// direct client cannot spoof its address to bypass the per-IP limiter.
fn client_ip_string(
    headers: &HeaderMap,
    peer: Option<IpAddr>,
    trust_forwarded: bool,
) -> Option<String> {
    if trust_forwarded {
        if let Some(ip) = forwarded_ip(headers) {
            return Some(ip);
        }
    }
    peer.map(|ip| ip.to_string())
}

pub(crate) fn client_key(headers: &HeaderMap, peer: Option<IpAddr>, trust_forwarded: bool) -> String {
    client_ip_string(headers, peer, trust_forwarded).unwrap_or_else(|| "unknown".to_string())
}

// ---------------------------------------------------------------------------
// Password hashing
// ---------------------------------------------------------------------------

pub(crate) fn hash_password(password: &str) -> Result<String, AuthError> {
    let mut salt_bytes = [0u8; 16];
    getrandom::fill(&mut salt_bytes).map_err(|e| AuthError::Random(e.to_string()))?;
    let salt = SaltString::encode_b64(&salt_bytes).map_err(|e| AuthError::Hash(e.to_string()))?;
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|e| AuthError::Hash(e.to_string()))
}

fn verify_password(password: &str, stored: &str) -> bool {
    match PasswordHash::new(stored) {
        Ok(parsed) => Argon2::default()
            .verify_password(password.as_bytes(), &parsed)
            .is_ok(),
        Err(_) => false,
    }
}

/// Spend the same effort as a real verify when no account matched, so login
/// timing does not reveal whether an email is registered.
fn dummy_verify(password: &str) {
    static DUMMY: OnceLock<String> = OnceLock::new();
    let hash = DUMMY.get_or_init(|| {
        hash_password("znotes-dummy-password-for-timing").unwrap_or_else(|_| String::new())
    });
    let _ = verify_password(password, hash);
}

pub(crate) fn validate_password(password: &str) -> Result<(), String> {
    if password.chars().count() < MIN_PASSWORD_LEN {
        return Err(format!(
            "password must be at least {MIN_PASSWORD_LEN} characters"
        ));
    }
    if password.len() > 1024 {
        return Err("password is too long".to_string());
    }
    let lower = password.to_lowercase();
    if WEAK_PASSWORDS.contains(&lower.as_str()) {
        return Err("password is too common".to_string());
    }
    let first = password.chars().next().expect("non-empty password");
    if password.chars().all(|c| c == first) {
        return Err("password is too weak".to_string());
    }
    Ok(())
}

pub(crate) fn normalize_email(raw: &str) -> Option<String> {
    let email = raw.trim().to_lowercase();
    if email.is_empty() || email.len() > 254 || email.contains(char::is_whitespace) {
        return None;
    }
    let mut parts = email.split('@');
    let local = parts.next()?;
    let domain = parts.next()?;
    if parts.next().is_some() || local.is_empty() || domain.is_empty() || !domain.contains('.') {
        return None;
    }
    Some(email)
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

pub(crate) fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

pub(crate) fn random_hex(bytes: usize) -> Result<String, AuthError> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|e| AuthError::Random(e.to_string()))?;
    Ok(hex::encode(buf))
}

/// Generate a token. Returns `(plaintext, hash, token_id)`.
fn generate_token(prefix: &str) -> Result<(String, String, String), AuthError> {
    let id = random_hex(16)?;
    let secret = random_hex(32)?;
    let raw = format!("{prefix}.{id}.{secret}");
    let hash = sha256_hex(&raw);
    Ok((raw, hash, id))
}

/// Whether a presented token carries the account access-token prefix.
pub fn is_access_token(raw: &str) -> bool {
    raw.strip_prefix(ACCESS_TOKEN_PREFIX)
        .map(|rest| rest.starts_with('.'))
        .unwrap_or(false)
}

fn is_refresh_token(raw: &str) -> bool {
    raw.strip_prefix(REFRESH_TOKEN_PREFIX)
        .map(|rest| rest.starts_with('.'))
        .unwrap_or(false)
}

pub(crate) struct IssuedTokens {
    pub(crate) access_token: String,
    pub(crate) refresh_token: String,
}

fn issue_tokens(store: &Store, session_id: &str, now: i64) -> Result<IssuedTokens, AuthError> {
    let (access_raw, access_hash, access_id) = generate_token(ACCESS_TOKEN_PREFIX)?;
    let (refresh_raw, refresh_hash, refresh_id) = generate_token(REFRESH_TOKEN_PREFIX)?;
    store.insert_token(&NewToken {
        token_id: access_id,
        session_id: session_id.to_string(),
        kind: TokenKind::Access,
        token_hash: access_hash,
        issued_at: now,
        expires_at: now.saturating_add(ACCESS_TTL_SECS),
    })?;
    store.insert_token(&NewToken {
        token_id: refresh_id,
        session_id: session_id.to_string(),
        kind: TokenKind::Refresh,
        token_hash: refresh_hash,
        issued_at: now,
        expires_at: now.saturating_add(REFRESH_TTL_SECS),
    })?;
    Ok(IssuedTokens {
        access_token: access_raw,
        refresh_token: refresh_raw,
    })
}

// ---------------------------------------------------------------------------
// Request / response types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct RegisterRequest {
    pub email: String,
    pub password: String,
    /// Required when the server's registration mode is `invite`.
    #[serde(default)]
    pub invite_code: Option<String>,
    /// Required when the server's registration mode is `email_code`.
    #[serde(default)]
    pub email_code: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    pub device_id: String,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct RefreshRequest {
    pub refresh_token: String,
}

#[derive(Debug, Serialize)]
pub struct UserView {
    pub user_id: String,
    pub email: String,
    /// `"admin"` or `"user"`.
    pub role: String,
    /// Convenience flag for clients deciding whether to show the admin entry.
    pub is_admin: bool,
}

impl UserView {
    pub fn from_record(user: &UserRecord) -> Self {
        Self {
            user_id: user.user_id.clone(),
            email: user.email.clone(),
            role: user.role.clone(),
            is_admin: user.is_admin(),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub refresh_token: String,
    pub token_type: &'static str,
    pub expires_in: i64,
    pub user_id: String,
    pub device_id: String,
    /// `"admin"` or `"user"`.
    pub role: String,
    /// True for管理员 accounts; the browser shows the `/admin` entry based on
    /// this (admins are otherwise ordinary users).
    pub is_admin: bool,
    pub email: String,
}

impl TokenResponse {
    pub(crate) fn new(
        tokens: IssuedTokens,
        user: &UserRecord,
        device_id: String,
    ) -> Self {
        Self {
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            token_type: "Bearer",
            expires_in: ACCESS_TTL_SECS,
            user_id: user.user_id.clone(),
            device_id,
            role: user.role.clone(),
            is_admin: user.is_admin(),
            email: user.email.clone(),
        }
    }
}

/// The authenticated caller, resolved from a bearer access token.
#[derive(Debug, Clone)]
pub struct AuthContext {
    pub user_id: String,
    pub session_id: String,
    pub device_id: String,
    /// `"admin"` or `"user"` (loaded from the account row on every request so
    /// role changes take effect immediately).
    pub role: String,
    pub is_admin: bool,
}

impl AuthContext {
    pub fn is_admin(&self) -> bool {
        self.is_admin
    }
}

// ---------------------------------------------------------------------------
// Auth helpers used by other modules
// ---------------------------------------------------------------------------

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn invalid_token() -> ApiError {
    ApiError::new(
        StatusCode::UNAUTHORIZED,
        "invalid_token",
        "the access token is not valid",
    )
}

fn invalid_credentials() -> ApiError {
    ApiError::new(
        StatusCode::UNAUTHORIZED,
        "invalid_credentials",
        "email or password is incorrect",
    )
}

fn rate_limited() -> ApiError {
    ApiError::new(
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limited",
        "too many authentication attempts, try again later",
    )
}

/// Keyed digest of the caller's IP address for device registration, if known.
pub(crate) fn client_ip_digest(
    state: &AppState,
    headers: &HeaderMap,
    peer: Option<IpAddr>,
) -> Option<String> {
    client_ip_string(headers, peer, state.trust_forwarded_headers)
        .and_then(|ip| state.store.ip_digest(&ip).ok())
}

/// Register/update the caller's device, open a fresh session and mint the
/// access/refresh token pair. Shared by password login and the browser device
/// authorization flow so both produce identical sessions and device rows.
pub(crate) fn issue_device_session(
    state: &AppState,
    user_id: &str,
    device_id: &str,
    device_name: &str,
    platform: &str,
    ip_digest: Option<&str>,
    now: i64,
) -> Result<(IssuedTokens, crate::store::DeviceRecord), ApiError> {
    let device = state
        .store
        .upsert_device(user_id, device_id, device_name, platform, ip_digest, now)
        .map_err(ApiError::from)?;
    let session_id = random_hex(16).map_err(ApiError::from)?;
    state
        .store
        .create_session(&session_id, user_id, &device.device_id, now)
        .map_err(ApiError::from)?;
    let tokens = issue_tokens(&state.store, &session_id, now).map_err(ApiError::from)?;
    Ok((tokens, device))
}

/// Resolve a bearer access token into session context, or an auth error.
pub fn authenticate(state: &AppState, headers: &HeaderMap) -> Result<AuthContext, ApiError> {
    let raw = bearer(headers).ok_or_else(|| {
        ApiError::new(
            StatusCode::UNAUTHORIZED,
            "missing_token",
            "an access token is required",
        )
    })?;
    authenticate_token(state, raw)
}

/// Resolve a raw access token (already stripped of any `Bearer ` prefix) into
/// session context.
///
/// Shared by header authentication and by endpoints that also accept the token
/// in a query string (media tags such as `<img>`/`<video>` cannot set headers).
pub fn authenticate_token(state: &AppState, raw: &str) -> Result<AuthContext, ApiError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "missing_token",
            "an access token is required",
        ));
    }
    if !is_access_token(raw) {
        return Err(invalid_token());
    }
    let hash = sha256_hex(raw);
    let now = now_unix();
    let token = state
        .store
        .get_token_by_hash(&hash)
        .map_err(ApiError::from)?
        .ok_or_else(invalid_token)?;
    if token.kind != TokenKind::Access || token.revoked || token.expires_at <= now {
        return Err(invalid_token());
    }
    let session = state
        .store
        .get_session(&token.session_id)
        .map_err(ApiError::from)?
        .ok_or_else(invalid_token)?;
    if session.revoked {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "session_revoked",
            "the session has been revoked",
        ));
    }
    let user = state
        .store
        .get_user_by_id(&session.user_id)
        .map_err(ApiError::from)?
        .ok_or_else(invalid_token)?;
    if user.disabled {
        return Err(account_disabled_error());
    }
    let is_admin = user.is_admin();
    Ok(AuthContext {
        user_id: session.user_id,
        session_id: session.session_id,
        device_id: session.device_id,
        role: user.role,
        is_admin,
    })
}

/// Uniform error for a disabled account (login, refresh and live tokens).
pub(crate) fn account_disabled_error() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "account_disabled",
        "该账号已被管理员禁用，请联系管理员",
    )
}

/// Scope resolved for an account WebSocket connection (see
/// [`authenticate_ws_token`]). A live socket is bound to one access token and
/// the session it belongs to, so revocation and expiry can be re-checked on
/// every frame and the matching sockets can be closed when the session dies.
#[derive(Debug, Clone)]
pub struct WsAccountScope {
    /// Document the access token grants write access to.
    pub doc_id: String,
    /// Session the access token belongs to. Used to register the socket in the
    /// hub and to close every socket of the session on logout / device kick.
    pub session_id: String,
    /// SHA-256 hash of the presented access token: a stable handle for
    /// per-frame revalidation that never keeps the plaintext around.
    pub token_hash: String,
    /// Absolute expiry of the access token, so an idle socket can be closed
    /// when its token lapses without waiting for a frame.
    pub token_expires_at: i64,
}

/// Result of re-checking an account access token for a live socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveTokenCheck {
    /// The token and its session are still valid.
    Active,
    /// The token or its session was revoked (logout / device kick / reuse).
    Revoked,
    /// The access token's short lifetime has lapsed.
    Expired,
    /// Unknown token, or not an access token.
    Unknown,
}

/// Re-read an account access token straight from the store and judge whether a
/// live socket may keep using it.
///
/// This is the hard path used before every read delivery and every `Update`: a
/// session that was revoked by logout or by a device kick, or a token whose
/// 15-minute lifetime has passed, must not keep reading or writing. `Unavailable`
/// style store errors are the caller's concern, not a policy verdict.
pub fn check_live_token(
    store: &Store,
    token_hash: &str,
    now: i64,
) -> Result<LiveTokenCheck, StoreError> {
    let Some(token) = store.get_token_by_hash(token_hash)? else {
        return Ok(LiveTokenCheck::Unknown);
    };
    if token.kind != TokenKind::Access {
        return Ok(LiveTokenCheck::Unknown);
    }
    if token.revoked {
        return Ok(LiveTokenCheck::Revoked);
    }
    if token.expires_at <= now {
        return Ok(LiveTokenCheck::Expired);
    }
    match store.get_session(&token.session_id)? {
        Some(session) if !session.revoked => Ok(LiveTokenCheck::Active),
        Some(_) => Ok(LiveTokenCheck::Revoked),
        None => Ok(LiveTokenCheck::Unknown),
    }
}

/// Resolve a bearer access token for the WebSocket upgrade path.
///
/// Returns the resolved [`WsAccountScope`] (document, session, token hash and
/// expiry), or an [`ApiError`] describing why the token is not acceptable. The
/// token plaintext itself is never echoed.
pub fn authenticate_ws_token(
    state: &AppState,
    raw: &str,
    requested_doc: Option<&str>,
) -> Result<WsAccountScope, ApiError> {
    if !is_access_token(raw) {
        return Err(invalid_token());
    }
    let hash = sha256_hex(raw);
    let now = now_unix();
    let token = state
        .store
        .get_token_by_hash(&hash)
        .map_err(ApiError::from)?
        .ok_or_else(invalid_token)?;
    if token.kind != TokenKind::Access || token.revoked || token.expires_at <= now {
        return Err(invalid_token());
    }
    let session = state
        .store
        .get_session(&token.session_id)
        .map_err(ApiError::from)?
        .ok_or_else(invalid_token)?;
    if session.revoked {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "session_revoked",
            "the session has been revoked",
        ));
    }
    if let Some(user) = state
        .store
        .get_user_by_id(&session.user_id)
        .map_err(ApiError::from)?
    {
        if user.disabled {
            return Err(account_disabled_error());
        }
    }
    let doc = requested_doc
        .filter(|value| crate::valid_doc_id(value))
        .ok_or_else(|| {
            ApiError::bad_request(
                "invalid_doc_id",
                "query parameter `doc` is required for account connections",
            )
        })?;
    Ok(WsAccountScope {
        doc_id: doc.to_string(),
        session_id: session.session_id,
        token_hash: hash,
        token_expires_at: token.expires_at,
    })
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// `POST /api/auth/register`.
pub async fn register(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<RegisterRequest>,
) -> Response {
    if !state
        .rate_limiter
        .check(&client_key(&headers, peer, state.trust_forwarded_headers), now_unix())
    {
        return rate_limited().into_response();
    }
    let Some(email) = normalize_email(&req.email) else {
        return ApiError::bad_request("invalid_email", "a valid email address is required")
            .into_response();
    };
    if let Err(message) = validate_password(&req.password) {
        return ApiError::bad_request("weak_password", message).into_response();
    }
    let now = now_unix();
    let mode = crate::admin::registration_mode(&state.store);
    match state.store.get_user_by_email(&email) {
        Ok(Some(_)) => return email_taken_response(),
        Ok(None) => {}
        Err(err) => return ApiError::from(err).into_response(),
    }
    let invite_code = req
        .invite_code
        .as_deref()
        .map(|value| value.trim().to_ascii_uppercase())
        .unwrap_or_default();
    let invite_code = invite_code.as_str();
    let email_code = req.email_code.as_deref().map(str::trim).unwrap_or("");
    match mode.as_str() {
        "invite" => {
            if invite_code.is_empty() {
                return ApiError::bad_request(
                    "invite_required",
                    "当前仅支持邀请码注册，请填写邀请码",
                )
                .into_response();
            }
            if !crate::admin::invite_is_usable(&state.store, invite_code, now) {
                return invalid_invite_response();
            }
        }
        "email_code" => {
            if email_code.is_empty() {
                return ApiError::bad_request(
                    "email_code_required",
                    "当前注册需要邮箱验证码，请先获取邮箱验证码",
                )
                .into_response();
            }
            if let Err(problem) =
                crate::admin::consume_email_code(&state.store, &email, email_code, now)
            {
                return ApiError::bad_request("invalid_email_code", problem.message())
                    .into_response();
            }
        }
        _ => {}
    }
    let password_hash = match hash_password(&req.password) {
        Ok(hash) => hash,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let user_id = match random_hex(16) {
        Ok(id) => id,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match state.store.create_user(&user_id, &email, &password_hash, now) {
        Ok(user) => {
            if mode == "invite" {
                let consumed = crate::admin::consume_invite(&state.store, invite_code, now)
                    .unwrap_or(false);
                if !consumed {
                    let _ = crate::admin::delete_user_row(&state.store, &user.user_id);
                    return invalid_invite_response();
                }
            }
            crate::metrics::record_activity(
                &state.store,
                "register",
                "",
                Some(&user.user_id),
                "新用户注册",
            );
            (StatusCode::CREATED, Json(UserView::from_record(&user))).into_response()
        }
        Err(StoreError::Conflict(_)) => email_taken_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn email_taken_response() -> Response {
    ApiError::new(
        StatusCode::CONFLICT,
        "email_taken",
        "an account with that email already exists",
    )
    .into_response()
}

fn invalid_invite_response() -> Response {
    ApiError::bad_request("invalid_invite", "邀请码无效、已过期或已用完").into_response()
}

/// `POST /api/auth/login`.
pub async fn login(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<LoginRequest>,
) -> Response {
    if !state
        .rate_limiter
        .check(&client_key(&headers, peer, state.trust_forwarded_headers), now_unix())
    {
        return rate_limited().into_response();
    }
    let device_id = req.device_id.trim();
    if device_id.is_empty() || device_id.len() > 256 {
        return ApiError::bad_request("invalid_device", "a device_id is required").into_response();
    }
    let Some(email) = normalize_email(&req.email) else {
        // Uniform response: do not distinguish a malformed email from a
        // nonexistent account, and still pay the verify cost.
        dummy_verify(&req.password);
        crate::metrics::record_activity(
            &state.store,
            "login_failed",
            req.email.trim(),
            None,
            "邮箱格式无效",
        );
        return invalid_credentials().into_response();
    };
    let user: Option<UserRecord> = match state.store.get_user_by_email(&email) {
        Ok(user) => user,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let password_ok = match &user {
        Some(user) => verify_password(&req.password, &user.password_hash),
        None => {
            dummy_verify(&req.password);
            false
        }
    };
    let Some(user) = user else {
        crate::metrics::record_activity(
            &state.store,
            "login_failed",
            &email,
            None,
            "邮箱或密码错误",
        );
        return invalid_credentials().into_response();
    };
    if !password_ok {
        crate::metrics::record_activity(
            &state.store,
            "login_failed",
            &email,
            Some(&user.user_id),
            "密码错误",
        );
        return invalid_credentials().into_response();
    }
    if user.disabled {
        crate::metrics::record_activity(
            &state.store,
            "login_failed",
            &email,
            Some(&user.user_id),
            "账号已被禁用",
        );
        return account_disabled_error().into_response();
    }

    let now = now_unix();
    let name = req
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Unknown device")
        .to_string();
    let platform = req
        .platform
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("unknown")
        .to_string();
    let ip_digest = client_ip_digest(&state, &headers, peer);
    match issue_device_session(
        &state,
        &user.user_id,
        device_id,
        &name,
        &platform,
        ip_digest.as_deref(),
        now,
    ) {
        Ok((tokens, device)) => {
            touch_user_last_active(&state.store, &user.user_id, now);
            crate::metrics::record_activity(
                &state.store,
                "login",
                &user.email,
                Some(&user.user_id),
                &format!("{name} · {platform}"),
            );
            (
                StatusCode::OK,
                Json(TokenResponse::new(tokens, &user, device.device_id)),
            )
                .into_response()
        }
        Err(err) => err.into_response(),
    }
}

/// Update `users.last_active_at` (best effort).
pub(crate) fn touch_user_last_active(store: &Store, user_id: &str, now: i64) {
    let conn = store.conn();
    let _ = conn.execute(
        "UPDATE users SET last_active_at = MAX(last_active_at, ?2) WHERE user_id = ?1",
        rusqlite::params![user_id, now],
    );
}

/// `POST /api/auth/refresh`.
pub async fn refresh(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<RefreshRequest>,
) -> Response {
    if !state
        .rate_limiter
        .check(&client_key(&headers, peer, state.trust_forwarded_headers), now_unix())
    {
        return rate_limited().into_response();
    }
    if !is_refresh_token(&req.refresh_token) {
        return invalid_credentials().into_response();
    }
    let hash = sha256_hex(&req.refresh_token);
    let now = now_unix();
    let outcome = match state.store.consume_refresh_token(&hash, now) {
        Ok(outcome) => outcome,
        Err(err) => return ApiError::from(err).into_response(),
    };
    match outcome {
        RefreshOutcome::Valid { session, .. } => {
            let user = match state.store.get_user_by_id(&session.user_id) {
                Ok(Some(user)) => user,
                Ok(None) => return invalid_credentials().into_response(),
                Err(err) => return ApiError::from(err).into_response(),
            };
            if user.disabled {
                return account_disabled_error().into_response();
            }
            let ip_digest = client_ip_string(&headers, peer, state.trust_forwarded_headers)
                .and_then(|ip| state.store.ip_digest(&ip).ok());
            let _ = state.store.touch_device(
                &session.user_id,
                &session.device_id,
                ip_digest.as_deref(),
                now,
            );
            touch_user_last_active(&state.store, &session.user_id, now);
            match issue_tokens(&state.store, &session.session_id, now) {
                Ok(tokens) => (
                    StatusCode::OK,
                    Json(TokenResponse::new(tokens, &user, session.device_id)),
                )
                    .into_response(),
                Err(err) => ApiError::from(err).into_response(),
            }
        }
        RefreshOutcome::Reused { .. } => ApiError::new(
            StatusCode::UNAUTHORIZED,
            "token_reuse",
            "refresh token reuse detected; all sessions for this device were revoked",
        )
        .into_response(),
        RefreshOutcome::NotFound | RefreshOutcome::Rejected => {
            invalid_credentials().into_response()
        }
    }
}

/// `POST /api/auth/logout` — revoke the current session.
pub async fn logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    match state.store.revoke_session(&context.session_id) {
        Ok(_) => {
            // Take effect immediately: close the WebSocket sockets bound to this
            // session, instead of waiting for the next frame or token expiry.
            state.hub.close_account_session(&context.session_id);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwords_are_validated() {
        assert!(validate_password("short").is_err());
        assert!(validate_password("password").is_err());
        assert!(validate_password("aaaaaaaa").is_err());
        assert!(validate_password("correct horse battery").is_ok());
    }

    #[test]
    fn emails_are_normalised() {
        assert_eq!(normalize_email("  Alice@Example.com ").as_deref(), Some("alice@example.com"));
        assert!(normalize_email("no-at-sign").is_none());
        assert!(normalize_email("a@b").is_none());
        assert!(normalize_email("two@@dots.com").is_none());
    }

    #[test]
    fn access_and_refresh_prefixes_are_distinct() {
        let (access, _, _) = generate_token(ACCESS_TOKEN_PREFIX).unwrap();
        let (refresh, _, _) = generate_token(REFRESH_TOKEN_PREFIX).unwrap();
        assert!(is_access_token(&access));
        assert!(!is_refresh_token(&access));
        assert!(is_refresh_token(&refresh));
        assert!(!is_access_token(&refresh));
    }

    #[test]
    fn hash_and_verify_roundtrip() {
        let hash = hash_password("correct horse battery").unwrap();
        assert!(verify_password("correct horse battery", &hash));
        assert!(!verify_password("wrong password", &hash));
    }

    #[test]
    fn rate_limiter_blocks_after_budget() {
        let limiter = RateLimiter::new(2, 60);
        assert!(limiter.check("1.2.3.4", 0));
        assert!(limiter.check("1.2.3.4", 1));
        assert!(!limiter.check("1.2.3.4", 2));
        // A different key is unaffected, and the window resets.
        assert!(limiter.check("5.6.7.8", 2));
        assert!(limiter.check("1.2.3.4", 60));
    }
}
