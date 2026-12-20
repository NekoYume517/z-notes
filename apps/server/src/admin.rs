//! Admin panel backend and first-deployment setup flow.
//!
//! # First deployment setup
//!
//! A fresh database (no accounts yet) answers `GET /api/setup/status` with
//! `needs_setup: true`. `POST /api/setup/complete` creates the initial
//! administrator account, persists the registration mode and optional SMTP
//! configuration atomically, and returns a normal token pair. Once any user
//! exists the setup endpoint returns `409 setup_already_completed`.
//!
//! The administrator is only a role (`users.role = 'admin'`): admins use every
//! ordinary API (`/api/web/*`, `/api/vault/*`, WebSockets, sync) exactly like
//! any other account, plus the `/api/admin/*` endpoints guarded by
//! [`require_admin`] (401 without a token, 403 for non-admin accounts).
//!
//! # Registration modes (`server_settings.registration_mode`)
//!
//! * `open` — direct email + password registration (default, keeps existing
//!   deployments working).
//! * `invite` — `POST /api/auth/register` requires a valid `invite_code`
//!   created by an admin (`/api/admin/invites`).
//! * `email_code` — registration requires a 6-digit `email_code` requested via
//!   `POST /api/auth/email-code`; codes are generated server-side, stored
//!   hashed with a 10 minute TTL and a 5-attempt limit, and delivered through
//!   the admin-configured SMTP server.
//!
//! # Admin panel APIs
//!
//! * `GET/PUT /api/admin/settings`, `GET/PUT /api/admin/registration`,
//!   `POST /api/admin/smtp/test`
//! * `GET/POST/DELETE /api/admin/invites` (+ `DELETE /api/admin/invites/{code}`)
//! * `GET /api/admin/users`, `GET/PATCH/DELETE /api/admin/users/{id}`,
//!   `POST /api/admin/users/{id}/reset-password`
//! * `GET /api/admin/attachments`, `POST /api/admin/attachments/cleanup`
//! * `GET /api/admin/overview?range=24h|7d`, `GET /api/admin/system`,
//!   `GET /api/admin/activity`

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;

use crate::auth::{self, client_key, AuthContext, ClientAddr};
use crate::mail::{self, SmtpConfig, SmtpConfigUpdate};
use crate::store::{now_unix, Store, StoreError, UserRecord};
use crate::{ApiError, AppState};

/// Allowed registration modes, in display order.
pub const REGISTRATION_MODES: [&str; 3] = ["open", "email_code", "invite"];
/// Email verification code lifetime (10 minutes).
pub const EMAIL_CODE_TTL_SECS: i64 = 10 * 60;
/// Minimum seconds between two verification codes for the same address.
pub const EMAIL_CODE_COOLDOWN_SECS: i64 = 60;
/// Wrong guesses allowed before a code is burned.
pub const EMAIL_CODE_MAX_ATTEMPTS: i64 = 5;
/// Characters used for generated invite codes (no ambiguous 0/O/1/I).
const INVITE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

fn api_error(status: StatusCode, code: &'static str, message: impl Into<String>) -> Response {
    ApiError::new(status, code, message).into_response()
}

fn rate_limited_response() -> Response {
    api_error(
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limited",
        "操作太频繁，请稍后再试",
    )
}

/* -------------------------------------------------------------------------- */
/* Settings helpers (also used by auth.rs)                                    */
/* -------------------------------------------------------------------------- */

/// Read one `server_settings` value.
pub(crate) fn get_setting(store: &Store, name: &str) -> Option<String> {
    let conn = store.conn();
    conn.query_row(
        "SELECT value FROM server_settings WHERE name = ?1",
        params![name],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
}

/// Upsert one `server_settings` value.
pub(crate) fn put_setting(store: &Store, name: &str, value: &str) -> Result<(), StoreError> {
    let conn = store.conn();
    conn.execute(
        "INSERT INTO server_settings (name, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![name, value, now_unix()],
    )?;
    Ok(())
}

/// Current registration mode (`open` when never configured).
pub(crate) fn registration_mode(store: &Store) -> String {
    get_setting(store, "registration_mode")
        .filter(|mode| REGISTRATION_MODES.contains(&mode.as_str()))
        .unwrap_or_else(|| "open".to_string())
}

/// Stored SMTP configuration (empty defaults when not configured).
pub fn load_smtp_config(store: &Store) -> SmtpConfig {
    get_setting(store, "smtp_config")
        .and_then(|raw| serde_json::from_str::<SmtpConfig>(&raw).ok())
        .unwrap_or_default()
}

/// Persist SMTP configuration.
pub fn save_smtp_config(store: &Store, config: &SmtpConfig) -> Result<(), StoreError> {
    let raw = serde_json::to_string(config).unwrap_or_else(|_| "{}".to_string());
    put_setting(store, "smtp_config", &raw)
}

/* -------------------------------------------------------------------------- */
/* Invite codes + registration email verification codes                       */
/* -------------------------------------------------------------------------- */

/// Whether an invite code can still be used for registration, and consuming it
/// atomically (adds one use). `max_uses = 0` means unlimited.
pub(crate) fn invite_is_usable(store: &Store, code: &str, now: i64) -> bool {
    let conn = store.conn();
    let row = conn
        .query_row(
            "SELECT expires_at, max_uses, uses, revoked FROM invites WHERE code = ?1",
            params![code],
            |row| {
                Ok((
                    row.get::<_, Option<i64>>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()
        .ok()
        .flatten();
    match row {
        None => false,
        Some((expires_at, max_uses, uses, revoked)) => {
            revoked == 0
                && expires_at.map_or(true, |at| at > now)
                && (max_uses == 0 || uses < max_uses)
        }
    }
}

/// Consume one use of an invite code (returns false when it is no longer
/// usable; the update conditions make concurrent registrations safe).
pub(crate) fn consume_invite(store: &Store, code: &str, now: i64) -> Result<bool, StoreError> {
    let conn = store.conn();
    let changed = conn.execute(
        "UPDATE invites SET uses = uses + 1
         WHERE code = ?1 AND revoked = 0
           AND (expires_at IS NULL OR expires_at > ?2)
           AND (max_uses = 0 OR uses < max_uses)",
        params![code, now],
    )?;
    Ok(changed > 0)
}

/// Delete a freshly created user row (used to roll back when invite
/// consumption loses a race).
pub(crate) fn delete_user_row(store: &Store, user_id: &str) -> Result<(), StoreError> {
    let conn = store.conn();
    conn.execute("DELETE FROM users WHERE user_id = ?1", params![user_id])?;
    Ok(())
}

/// Why an email verification code was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EmailCodeProblem {
    Invalid,
    Expired,
    TooManyAttempts,
}

impl EmailCodeProblem {
    pub(crate) fn message(self) -> &'static str {
        match self {
            EmailCodeProblem::Invalid => "邮箱验证码不正确",
            EmailCodeProblem::Expired | EmailCodeProblem::TooManyAttempts => {
                "邮箱验证码已过期或尝试次数过多，请重新获取"
            }
        }
    }
}

fn hash_email_code(email: &str, code: &str) -> String {
    auth::sha256_hex(&format!("znotes-email-code:{email}:{code}"))
}

/// Verify and consume (single use) a registration email verification code.
pub(crate) fn consume_email_code(
    store: &Store,
    email: &str,
    code: &str,
    now: i64,
) -> Result<(), EmailCodeProblem> {
    let conn = store.conn();
    let row = conn
        .query_row(
            "SELECT code_hash, expires_at, attempts FROM email_codes WHERE email = ?1",
            params![email],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()
        .ok()
        .flatten();
    let Some((code_hash, expires_at, attempts)) = row else {
        return Err(EmailCodeProblem::Invalid);
    };
    if expires_at <= now {
        let _ = conn.execute("DELETE FROM email_codes WHERE email = ?1", params![email]);
        return Err(EmailCodeProblem::Expired);
    }
    if attempts >= EMAIL_CODE_MAX_ATTEMPTS {
        let _ = conn.execute("DELETE FROM email_codes WHERE email = ?1", params![email]);
        return Err(EmailCodeProblem::TooManyAttempts);
    }
    let expected = hash_email_code(email, code);
    let matches: bool = expected.as_bytes().ct_eq(code_hash.as_bytes()).into();
    if !matches {
        let _ = conn.execute(
            "UPDATE email_codes SET attempts = attempts + 1 WHERE email = ?1",
            params![email],
        );
        return Err(EmailCodeProblem::Invalid);
    }
    let _ = conn.execute("DELETE FROM email_codes WHERE email = ?1", params![email]);
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Authentication / authorization helpers                                     */
/* -------------------------------------------------------------------------- */

/// Resolve the caller and require the administrator role: 401 when no valid
/// bearer token was presented, 403 `forbidden` for non-admin accounts.
fn require_admin(state: &AppState, headers: &HeaderMap) -> Result<AuthContext, Response> {
    let context = auth::authenticate(state, headers).map_err(IntoResponse::into_response)?;
    if !context.is_admin {
        return Err(ApiError::forbidden("forbidden", "需要管理员权限").into_response());
    }
    Ok(context)
}

fn count_users(store: &Store) -> Result<i64, StoreError> {
    let conn = store.conn();
    Ok(conn.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?)
}

fn count_other_enabled_admins(store: &Store, exclude_user_id: &str) -> Result<i64, StoreError> {
    let conn = store.conn();
    Ok(conn.query_row(
        "SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND user_id != ?1",
        params![exclude_user_id],
        |row| row.get(0),
    )?)
}

/// Revoke every session + token of `user_id` and close its live WebSocket
/// sockets through the account hub. Returns the number of sessions revoked.
fn revoke_user_sessions(state: &AppState, user_id: &str) -> Result<usize, StoreError> {
    let live_sessions: Vec<String> = {
        let conn = state.store.conn();
        let mut stmt = conn.prepare(
            "SELECT session_id FROM sessions WHERE user_id = ?1 AND revoked = 0",
        )?;
        let rows = stmt.query_map(params![user_id], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        conn.execute(
            "UPDATE sessions SET revoked = 1 WHERE user_id = ?1",
            params![user_id],
        )?;
        conn.execute(
            "UPDATE tokens SET revoked = 1
             WHERE session_id IN (SELECT session_id FROM sessions WHERE user_id = ?1)",
            params![user_id],
        )?;
        out
    };
    for session_id in &live_sessions {
        state.hub.close_account_session(session_id);
    }
    Ok(live_sessions.len())
}

/* -------------------------------------------------------------------------- */
/* GET /api/auth/me                                                           */
/* -------------------------------------------------------------------------- */

/// `GET /api/auth/me` — the signed-in account (including role / is_admin so
/// the browser can decide whether to show the admin entry).
pub async fn auth_me(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let context = match auth::authenticate(&state, &headers) {
        Ok(context) => context,
        Err(error) => return error.into_response(),
    };
    let user = match state.store.get_user_by_id(&context.user_id) {
        Ok(Some(user)) => user,
        Ok(None) => {
            return ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_token",
                "the access token is not valid",
            )
            .into_response()
        }
        Err(error) => return ApiError::from(error).into_response(),
    };
    Json(json!({
        "user_id": user.user_id,
        "email": user.email,
        "role": user.role,
        "is_admin": user.is_admin(),
        "disabled": user.disabled,
        "created_at": user.created_at,
        "last_active_at": user.last_active_at,
        "device_id": context.device_id,
        "session_id": context.session_id,
    }))
    .into_response()
}

/* -------------------------------------------------------------------------- */
/* First-deployment setup                                                     */
/* -------------------------------------------------------------------------- */

/// `GET /api/setup/status`.
pub async fn setup_status(State(state): State<Arc<AppState>>) -> Response {
    let user_count = match count_users(&state.store) {
        Ok(count) => count,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let smtp = load_smtp_config(&state.store);
    Json(json!({
        "needs_setup": user_count == 0,
        "setup_completed": user_count > 0,
        "registration_mode": registration_mode(&state.store),
        "smtp_configured": smtp.is_configured(),
        "user_count": user_count,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct SetupCompleteRequest {
    pub admin_email: String,
    pub admin_password: String,
    #[serde(default)]
    pub registration_mode: Option<String>,
    #[serde(default)]
    pub smtp: Option<SmtpConfigUpdate>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
}

fn complete_setup_db(
    store: &Store,
    user_id: &str,
    email: &str,
    password_hash: &str,
    mode: &str,
    smtp: Option<&SmtpConfig>,
    now: i64,
) -> Result<bool, StoreError> {
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM users", [], |row| row.get(0))?;
    if count > 0 {
        return Ok(false);
    }
    tx.execute(
        "INSERT INTO users (user_id, email, password_hash, created_at, role, disabled, last_active_at)
         VALUES (?1, ?2, ?3, ?4, 'admin', 0, ?4)",
        params![user_id, email, password_hash, now],
    )?;
    tx.execute(
        "INSERT INTO server_settings (name, value, updated_at) VALUES ('registration_mode', ?1, ?2)
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![mode, now],
    )?;
    if let Some(config) = smtp {
        let raw = serde_json::to_string(config).unwrap_or_default();
        tx.execute(
            "INSERT INTO server_settings (name, value, updated_at) VALUES ('smtp_config', ?1, ?2)
             ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![raw, now],
        )?;
    }
    tx.commit()?;
    Ok(true)
}

/// `POST /api/setup/complete` — one-time first-deployment initialization.
pub async fn setup_complete(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<SetupCompleteRequest>,
) -> Response {
    let key = format!(
        "setup:{}",
        client_key(&headers, peer, state.trust_forwarded_headers)
    );
    if !state.rate_limiter.check(&key, now_unix()) {
        return rate_limited_response();
    }
    let Some(email) = auth::normalize_email(&req.admin_email) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_email",
            "管理员邮箱格式不正确",
        );
    };
    if let Err(message) = auth::validate_password(&req.admin_password) {
        return api_error(StatusCode::BAD_REQUEST, "weak_password", message);
    }
    let mode = req
        .registration_mode
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("open")
        .to_string();
    if !REGISTRATION_MODES.contains(&mode.as_str()) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_registration_mode",
            "注册模式只能是 open（直接注册）、email_code（邮箱验证码）或 invite（邀请码）",
        );
    }
    let smtp_candidate: Option<SmtpConfig> = match &req.smtp {
        Some(update) => {
            let candidate = SmtpConfig::default().apply_update(update);
            if candidate.host.trim().is_empty() && candidate.effective_from().is_empty() {
                None
            } else {
                if let Err(message) = candidate.validate() {
                    return api_error(StatusCode::BAD_REQUEST, "invalid_smtp", message);
                }
                Some(candidate)
            }
        }
        None => None,
    };
    if mode == "email_code" && !smtp_candidate.as_ref().is_some_and(SmtpConfig::is_configured) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "smtp_not_configured",
            "选择“需要邮箱验证码”注册需要同时配置 SMTP 邮件服务器",
        );
    }
    let password_hash = match auth::hash_password(&req.admin_password) {
        Ok(hash) => hash,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let user_id = match auth::random_hex(16) {
        Ok(id) => id,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let now = now_unix();
    match complete_setup_db(
        &state.store,
        &user_id,
        &email,
        &password_hash,
        &mode,
        smtp_candidate.as_ref(),
        now,
    ) {
        Ok(true) => {}
        Ok(false) => {
            return api_error(
                StatusCode::CONFLICT,
                "setup_already_completed",
                "服务器已完成初始化配置，不能重复执行",
            )
        }
        Err(error) => return ApiError::from(error).into_response(),
    }
    let device_id = req
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 256)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "setup-{}",
                auth::random_hex(8).unwrap_or_else(|_| "browser".to_string())
            )
        });
    let device_name = req
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("设置向导")
        .to_string();
    let platform = req
        .platform
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("web")
        .to_string();
    let user = UserRecord {
        user_id: user_id.clone(),
        email: email.clone(),
        password_hash,
        created_at: now,
        role: "admin".to_string(),
        disabled: false,
        last_active_at: now,
    };
    let tokens = match auth::issue_device_session(
        &state,
        &user_id,
        &device_id,
        &device_name,
        &platform,
        None,
        now,
    ) {
        Ok((tokens, _device)) => auth::TokenResponse::new(tokens, &user, device_id),
        Err(error) => return error.into_response(),
    };
    crate::metrics::record_activity(&state.store, "setup", &email, Some(&user_id), "完成首次部署初始化");
    let smtp = load_smtp_config(&state.store);
    let tokens_value = serde_json::to_value(&tokens).unwrap_or(Value::Null);
    (
        StatusCode::CREATED,
        Json(json!({
            "user": {
                "user_id": user.user_id,
                "email": user.email,
                "role": "admin",
                "is_admin": true,
                "created_at": now,
            },
            "tokens": tokens_value,
            "registration_mode": mode,
            "smtp_configured": smtp.is_configured(),
            "smtp": smtp.view(),
        })),
    )
        .into_response()
}

/* -------------------------------------------------------------------------- */
/* Registration mode / SMTP / settings                                        */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize, Default)]
pub struct AdminSettingsUpdate {
    #[serde(default)]
    pub registration_mode: Option<String>,
    #[serde(default)]
    pub smtp: Option<SmtpConfigUpdate>,
}

fn registration_modes_json() -> Value {
    json!([
        {
            "id": "open",
            "label": "直接注册",
            "description": "任何人都可以用邮箱和密码直接注册，无需验证。"
        },
        {
            "id": "email_code",
            "label": "需要邮箱验证码",
            "description": "注册时需先获取并填写发送到邮箱的 6 位验证码（需配置 SMTP）。"
        },
        {
            "id": "invite",
            "label": "需要管理员提供的邀请码",
            "description": "只有持有管理员创建的有效邀请码的用户才能注册。"
        }
    ])
}

fn settings_json(mode: &str, smtp: &SmtpConfig) -> Value {
    json!({
        "registration_mode": mode,
        "registration_modes": registration_modes_json(),
        "smtp": smtp.view(),
        "smtp_configured": smtp.is_configured(),
        "setup_completed": true,
    })
}

/// Apply an admin settings update (registration mode + optional SMTP) after
/// validating everything; persists only when all checks pass.
fn apply_settings_update(
    state: &AppState,
    update: &AdminSettingsUpdate,
) -> Result<(String, SmtpConfig), ApiError> {
    let store = &state.store;
    let existing_smtp = load_smtp_config(store);
    let mut new_smtp: Option<SmtpConfig> = None;
    if let Some(smtp_update) = &update.smtp {
        let candidate = existing_smtp.apply_update(smtp_update);
        if candidate.host.trim().is_empty() {
            // Explicitly cleared host removes the SMTP configuration.
            if smtp_update.host.is_some() || smtp_update.clear_password || smtp_update.from.is_some() {
                new_smtp = Some(SmtpConfig::default());
            }
        } else {
            candidate
                .validate()
                .map_err(|message| ApiError::bad_request("invalid_smtp", message))?;
            new_smtp = Some(candidate);
        }
    }
    let mode = match &update.registration_mode {
        Some(raw) => {
            let mode = raw.trim();
            if !REGISTRATION_MODES.contains(&mode) {
                return Err(ApiError::bad_request(
                    "invalid_registration_mode",
                    "注册模式只能是 open（直接注册）、email_code（邮箱验证码）或 invite（邀请码）",
                ));
            }
            mode.to_string()
        }
        None => registration_mode(store),
    };
    let effective_smtp = new_smtp.clone().unwrap_or_else(|| existing_smtp.clone());
    if mode == "email_code" && !effective_smtp.is_configured() {
        return Err(ApiError::bad_request(
            "smtp_not_configured",
            "启用“需要邮箱验证码”注册前，请先配置并保存 SMTP 邮件服务器（服务器地址与发件人）",
        ));
    }
    if let Some(smtp) = &new_smtp {
        save_smtp_config(store, smtp).map_err(ApiError::from)?;
    }
    put_setting(store, "registration_mode", &mode).map_err(ApiError::from)?;
    Ok((mode, effective_smtp))
}

/// `GET /api/admin/settings`.
pub async fn get_settings(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let mode = registration_mode(&state.store);
    let smtp = load_smtp_config(&state.store);
    Json(settings_json(&mode, &smtp)).into_response()
}

/// `PUT /api/admin/settings`.
pub async fn put_settings(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(update): Json<AdminSettingsUpdate>,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let (mode, smtp) = match apply_settings_update(&state, &update) {
        Ok(value) => value,
        Err(error) => return error.into_response(),
    };
    crate::metrics::record_activity(
        &state.store,
        "admin_settings_update",
        &context_actor(&state, &context),
        Some(&context.user_id),
        &format!("registration_mode={mode} smtp_configured={}", smtp.is_configured()),
    );
    let mut body = settings_json(&mode, &smtp);
    if let Value::Object(map) = &mut body {
        map.insert("ok".to_string(), Value::Bool(true));
    }
    Json(body).into_response()
}

/// `GET /api/admin/registration`.
pub async fn get_registration(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let mode = registration_mode(&state.store);
    let smtp = load_smtp_config(&state.store);
    Json(settings_json(&mode, &smtp)).into_response()
}

/// `PUT /api/admin/registration`.
pub async fn put_registration(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(update): Json<AdminSettingsUpdate>,
) -> Response {
    put_settings(State(state), headers, Json(update)).await
}

#[derive(Debug, Deserialize, Default)]
pub struct SmtpTestRequest {
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub smtp: Option<SmtpConfigUpdate>,
}

/// `POST /api/setup/smtp/test` — unauthenticated SMTP test during the
/// first-deployment wizard (only while no account exists yet). The config is
/// taken from the request body, not from stored settings.
pub async fn setup_smtp_test(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<SmtpTestRequest>,
) -> Response {
    let key = format!(
        "setup:{}",
        client_key(&headers, peer, state.trust_forwarded_headers)
    );
    if !state.rate_limiter.check(&key, now_unix()) {
        return rate_limited_response();
    }
    match count_users(&state.store) {
        Ok(0) => {}
        Ok(_) => {
            return api_error(
                StatusCode::CONFLICT,
                "setup_already_completed",
                "服务器已完成初始化，请登录后在管理后台测试 SMTP",
            )
        }
        Err(error) => return ApiError::from(error).into_response(),
    }
    let candidate = match &req.smtp {
        Some(update) => SmtpConfig::default().apply_update(update),
        None => SmtpConfig::default(),
    };
    if !candidate.is_configured() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "smtp_not_configured",
            "请先填写 SMTP 服务器地址、端口与发件人（from）",
        );
    }
    if let Err(message) = candidate.validate() {
        return api_error(StatusCode::BAD_REQUEST, "invalid_smtp", message);
    }
    let to = req
        .to
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| candidate.effective_from());
    let mail = mail::test_mail(&to);
    let sender = state.mailer();
    let config = candidate;
    let result = tokio::task::spawn_blocking(move || sender.send(&config, &mail))
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result);
    match result {
        Ok(()) => Json(json!({
            "ok": true,
            "to": to,
            "message": "测试邮件已发送，请检查收件箱（也可能在垃圾邮件中）",
        }))
        .into_response(),
        Err(error) => api_error(
            StatusCode::BAD_GATEWAY,
            "smtp_error",
            format!("测试邮件发送失败：{error}"),
        ),
    }
}

/// `POST /api/admin/smtp/test` — send a test email with the stored (or
/// just-entered, merged with stored) SMTP settings.
pub async fn smtp_test(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<SmtpTestRequest>,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let existing = load_smtp_config(&state.store);
    let effective = match &req.smtp {
        Some(update) => existing.apply_update(update),
        None => existing,
    };
    if !effective.is_configured() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "smtp_not_configured",
            "请先填写并保存 SMTP 服务器地址、端口与发件人（from）",
        );
    }
    if let Err(message) = effective.validate() {
        return api_error(StatusCode::BAD_REQUEST, "invalid_smtp", message);
    }
    let to = req
        .to
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| effective.effective_from());
    let mail = mail::test_mail(&to);
    let sender = state.mailer();
    let config = effective.clone();
    let result = tokio::task::spawn_blocking(move || sender.send(&config, &mail))
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result);
    match result {
        Ok(()) => {
            crate::metrics::record_activity(
                &state.store,
                "admin_smtp_test",
                &context_actor(&state, &context),
                Some(&context.user_id),
                &format!("测试邮件已发送到 {to}"),
            );
            Json(json!({
                "ok": true,
                "to": to,
                "message": "测试邮件已发送，请检查收件箱（也可能在垃圾邮件中）",
            }))
            .into_response()
        }
        Err(error) => api_error(
            StatusCode::BAD_GATEWAY,
            "smtp_error",
            format!("测试邮件发送失败：{error}"),
        ),
    }
}

/* -------------------------------------------------------------------------- */
/* Registration email verification code                                       */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize)]
pub struct EmailCodeRequest {
    pub email: String,
}

/// `POST /api/auth/email-code { email }` — send a registration verification
/// code (only in `email_code` registration mode with SMTP configured).
pub async fn send_email_code(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<EmailCodeRequest>,
) -> Response {
    let now = now_unix();
    if !state.rate_limiter.check(
        &format!("email-code:{}", client_key(&headers, peer, state.trust_forwarded_headers)),
        now,
    ) {
        return rate_limited_response();
    }
    let Some(email) = auth::normalize_email(&req.email) else {
        return api_error(StatusCode::BAD_REQUEST, "invalid_email", "邮箱格式不正确");
    };
    if registration_mode(&state.store) != "email_code" {
        return api_error(
            StatusCode::BAD_REQUEST,
            "email_code_disabled",
            "当前注册模式不需要邮箱验证码",
        );
    }
    let config = load_smtp_config(&state.store);
    if !config.is_configured() {
        return api_error(
            StatusCode::BAD_REQUEST,
            "smtp_not_configured",
            "服务器尚未配置邮件发送（SMTP），无法发送邮箱验证码，请联系管理员",
        );
    }
    // Cooldown per address.
    {
        let conn = state.store.conn();
        let last_sent: Option<i64> = conn
            .query_row(
                "SELECT last_sent_at FROM email_codes WHERE email = ?1",
                params![email],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if let Some(last_sent) = last_sent {
            let elapsed = now.saturating_sub(last_sent);
            if elapsed < EMAIL_CODE_COOLDOWN_SECS {
                let wait = EMAIL_CODE_COOLDOWN_SECS - elapsed;
                return api_error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "code_cooldown",
                    format!("验证码发送过于频繁，请 {wait} 秒后再试"),
                );
            }
        }
    }
    let mut raw = [0u8; 4];
    if let Err(error) = getrandom::fill(&mut raw) {
        return ApiError::internal(format!("无法生成验证码：{error}")).into_response();
    }
    let code = format!("{:06}", u32::from_le_bytes(raw) % 1_000_000);
    let code_hash = hash_email_code(&email, &code);
    {
        let conn = state.store.conn();
        if let Err(error) = conn.execute(
            "INSERT INTO email_codes (email, code_hash, created_at, expires_at, attempts, last_sent_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?3)
             ON CONFLICT(email) DO UPDATE SET
                 code_hash = excluded.code_hash,
                 created_at = excluded.created_at,
                 expires_at = excluded.expires_at,
                 attempts = 0,
                 last_sent_at = excluded.last_sent_at",
            params![email, code_hash, now, now.saturating_add(EMAIL_CODE_TTL_SECS)],
        ) {
            return ApiError::from(StoreError::from(error)).into_response();
        }
    }
    let mail = mail::verification_mail(&email, &code, EMAIL_CODE_TTL_SECS / 60);
    let sender = state.mailer();
    let cfg = config.clone();
    let result = tokio::task::spawn_blocking(move || sender.send(&cfg, &mail))
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result);
    match result {
        Ok(()) => {
            crate::metrics::record_activity(
                &state.store,
                "email_code_sent",
                &email,
                None,
                "发送注册邮箱验证码",
            );
            Json(json!({
                "ok": true,
                "sent": true,
                "expires_in": EMAIL_CODE_TTL_SECS,
                "resend_after_seconds": EMAIL_CODE_COOLDOWN_SECS,
            }))
            .into_response()
        }
        Err(error) => {
            // Roll back the pending code so a fixed configuration can resend
            // immediately.
            let conn = state.store.conn();
            let _ = conn.execute(
                "DELETE FROM email_codes WHERE email = ?1 AND code_hash = ?2",
                params![email, code_hash],
            );
            tracing::warn!(error = %error, "sending registration verification code failed");
            api_error(
                StatusCode::BAD_GATEWAY,
                "smtp_error",
                format!("验证码邮件发送失败：{error}"),
            )
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Users management                                                           */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize, Default)]
pub struct UsersQuery {
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub sort: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

struct UserRow {
    user_id: String,
    email: String,
    role: String,
    disabled: bool,
    created_at: i64,
    last_active_at: i64,
    device_count: i64,
    session_count: i64,
    last_device_active: i64,
}

fn load_user_rows(conn: &Connection) -> Result<Vec<UserRow>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT u.user_id, u.email, u.role, u.disabled, u.created_at, u.last_active_at,
                (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.user_id),
                (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.user_id AND s.revoked = 0),
                (SELECT COALESCE(MAX(d.last_active_at), 0) FROM devices d WHERE d.user_id = u.user_id)
         FROM users u
         ORDER BY u.created_at ASC, u.user_id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(UserRow {
            user_id: row.get(0)?,
            email: row.get(1)?,
            role: row.get(2)?,
            disabled: row.get::<_, i64>(3)? != 0,
            created_at: row.get(4)?,
            last_active_at: row.get(5)?,
            device_count: row.get(6)?,
            session_count: row.get(7)?,
            last_device_active: row.get(8)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

#[derive(Debug, Deserialize, Default)]
struct SnapshotLite {
    #[serde(default)]
    folders: Vec<Value>,
    #[serde(default)]
    notes: Vec<NoteLite>,
}

#[derive(Debug, Deserialize, Default)]
struct NoteLite {
    #[serde(default)]
    title: String,
    #[serde(default)]
    markdown: String,
    #[serde(default)]
    updated_at: String,
}

fn parse_snapshot_lite(text: &str) -> Option<SnapshotLite> {
    serde_json::from_str::<SnapshotLite>(text).ok()
}

/// Non-whitespace character count (Chinese characters count one each; Latin
/// words count per letter).
fn word_count(markdown: &str) -> u64 {
    markdown.chars().filter(|c| !c.is_whitespace()).count() as u64
}

#[derive(Debug, Default, Clone, Copy)]
struct SnapshotStats {
    note_count: u64,
    folder_count: u64,
    word_count: u64,
    note_bytes: u64,
}

fn snapshot_stats_with(conn: &Connection, user_id: &str) -> SnapshotStats {
    let text: Option<String> = conn
        .query_row(
            "SELECT snapshot FROM vault_snapshots WHERE user_id = ?1",
            params![user_id],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let Some(text) = text else {
        return SnapshotStats::default();
    };
    let Some(snapshot) = parse_snapshot_lite(&text) else {
        return SnapshotStats::default();
    };
    let mut stats = SnapshotStats {
        folder_count: snapshot.folders.len() as u64,
        ..Default::default()
    };
    for note in &snapshot.notes {
        stats.note_count += 1;
        stats.word_count += word_count(&note.markdown);
        stats.note_bytes += (note.title.len() + note.markdown.len()) as u64;
    }
    stats
}

fn attachment_bytes_with(conn: &Connection, user_id: &str) -> i64 {
    conn.query_row(
        "SELECT COALESCE(SUM(size), 0) FROM (
             SELECT MAX(size) AS size FROM vault_attachments
             WHERE user_id = ?1 GROUP BY hash, size
         )",
        params![user_id],
        |row| row.get(0),
    )
    .unwrap_or(0)
}

fn user_json_with(conn: &Connection, row: &UserRow) -> Value {
    let stats = snapshot_stats_with(conn, &row.user_id);
    let attachment_bytes = attachment_bytes_with(conn, &row.user_id);
    let (ai_calls, ai_tokens): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(total_tokens), 0) FROM ai_usage WHERE user_id = ?1",
            params![row.user_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or((0, 0));
    json!({
        "user_id": row.user_id,
        "email": row.email,
        "role": row.role,
        "is_admin": row.role == "admin",
        "disabled": row.disabled,
        "enabled": !row.disabled,
        "created_at": row.created_at,
        "last_active_at": row.last_active_at.max(row.last_device_active),
        "last_login_at": row.last_active_at,
        "last_device_active_at": row.last_device_active,
        "device_count": row.device_count,
        "session_count": row.session_count,
        "note_count": stats.note_count,
        "folder_count": stats.folder_count,
        "word_count": stats.word_count,
        "note_bytes": stats.note_bytes,
        "attachment_bytes": attachment_bytes,
        "storage_bytes": stats.note_bytes + attachment_bytes.max(0) as u64,
        "ai_calls": ai_calls,
        "ai_tokens": ai_tokens,
    })
}

fn load_user_row_with(conn: &Connection, user_id: &str) -> Option<UserRow> {
    conn.query_row(
        "SELECT u.user_id, u.email, u.role, u.disabled, u.created_at, u.last_active_at,
                (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.user_id),
                (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.user_id AND s.revoked = 0),
                (SELECT COALESCE(MAX(d.last_active_at), 0) FROM devices d WHERE d.user_id = u.user_id)
         FROM users u WHERE u.user_id = ?1",
        params![user_id],
        |row| {
            Ok(UserRow {
                user_id: row.get(0)?,
                email: row.get(1)?,
                role: row.get(2)?,
                disabled: row.get::<_, i64>(3)? != 0,
                created_at: row.get(4)?,
                last_active_at: row.get(5)?,
                device_count: row.get(6)?,
                session_count: row.get(7)?,
                last_device_active: row.get(8)?,
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

/// `GET /api/admin/users` — list accounts with search / role / status filters
/// and usage aggregates (devices, sessions, notes, words, storage, AI usage).
pub async fn list_users(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<UsersQuery>,
) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let store = &state.store;
    let conn = store.conn();
    let rows = match load_user_rows(&conn) {
        Ok(rows) => rows,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let search = query
        .search
        .as_deref()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    let role_filter = query
        .role
        .as_deref()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "all");
    let status_filter = query
        .status
        .as_deref()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "all");
    let mut items: Vec<Value> = Vec::new();
    for row in rows.iter().filter(|row| {
        let search_ok = match &search {
            Some(needle) => {
                row.email.to_ascii_lowercase().contains(needle)
                    || row.user_id.to_ascii_lowercase().contains(needle)
            }
            None => true,
        };
        let role_ok = match &role_filter {
            Some(role) => row.role.eq_ignore_ascii_case(role),
            None => true,
        };
        let status_ok = match status_filter.as_deref() {
            Some("disabled") | Some("disabled_only") => row.disabled,
            Some("enabled") | Some("active") => !row.disabled,
            Some("admin") => row.role == "admin",
            _ => true,
        };
        search_ok && role_ok && status_ok
    }) {
        items.push(user_json_with(&conn, row));
    }
    let sort = query.sort.as_deref().unwrap_or("last_active");
    match sort {
        "created" => items.sort_by(|a, b| {
            b["created_at"]
                .as_i64()
                .unwrap_or(0)
                .cmp(&a["created_at"].as_i64().unwrap_or(0))
        }),
        "storage" => items.sort_by(|a, b| {
            b["storage_bytes"]
                .as_i64()
                .unwrap_or(0)
                .cmp(&a["storage_bytes"].as_i64().unwrap_or(0))
        }),
        "notes" => items.sort_by(|a, b| {
            b["note_count"]
                .as_i64()
                .unwrap_or(0)
                .cmp(&a["note_count"].as_i64().unwrap_or(0))
        }),
        "email" => items.sort_by(|a, b| {
            a["email"]
                .as_str()
                .unwrap_or("")
                .cmp(b["email"].as_str().unwrap_or(""))
        }),
        _ => items.sort_by(|a, b| {
            b["last_active_at"]
                .as_i64()
                .unwrap_or(0)
                .cmp(&a["last_active_at"].as_i64().unwrap_or(0))
                .then_with(|| {
                    a["created_at"]
                        .as_i64()
                        .unwrap_or(0)
                        .cmp(&b["created_at"].as_i64().unwrap_or(0))
                })
        }),
    }
    let total = items.len();
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let offset = query.offset.unwrap_or(0);
    let page: Vec<Value> = items.into_iter().skip(offset).take(limit).collect();
    Json(json!({
        "users": page,
        "total": total,
        "limit": limit,
        "offset": offset,
    }))
    .into_response()
}

/// `GET /api/admin/users/{id}`.
pub async fn get_user(
    State(state): State<Arc<AppState>>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let conn = state.store.conn();
    match load_user_row_with(&conn, &user_id) {
        Some(row) => Json(json!({ "user": user_json_with(&conn, &row) })).into_response(),
        None => api_error(StatusCode::NOT_FOUND, "user_not_found", "用户不存在"),
    }
}

#[derive(Debug, Deserialize, Default)]
pub struct UpdateUserRequest {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub disabled: Option<bool>,
}

/// `PATCH /api/admin/users/{id}` — promote/demote admin and enable/disable an
/// account. Disabling revokes every session, token and live WebSocket.
pub async fn update_user(
    State(state): State<Arc<AppState>>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<UpdateUserRequest>,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let target = match state.store.get_user_by_id(&user_id) {
        Ok(Some(user)) => user,
        Ok(None) => return api_error(StatusCode::NOT_FOUND, "user_not_found", "用户不存在"),
        Err(error) => return ApiError::from(error).into_response(),
    };
    let new_role = match &req.role {
        Some(role) => {
            let role = role.trim().to_ascii_lowercase();
            if role != "admin" && role != "user" {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_role",
                    "角色只能是 admin（管理员）或 user（普通用户）",
                );
            }
            role
        }
        None => target.role.clone(),
    };
    let new_disabled = req.disabled.unwrap_or(target.disabled);
    let demoting = target.role == "admin" && new_role != "admin";
    let disabling = !target.disabled && new_disabled;
    if target.user_id == context.user_id && (demoting || disabling) {
        return api_error(
            StatusCode::CONFLICT,
            "cannot_modify_self",
            "不能禁用或降级当前登录的管理员账号",
        );
    }
    if target.role == "admin" && !target.disabled && (demoting || disabling) {
        match count_other_enabled_admins(&state.store, &target.user_id) {
            Ok(0) => {
                return api_error(
                    StatusCode::CONFLICT,
                    "last_admin",
                    "至少需要保留一名可用的管理员，不能降级或禁用最后一名管理员",
                )
            }
            Ok(_) => {}
            Err(error) => return ApiError::from(error).into_response(),
        }
    }
    {
        let conn = state.store.conn();
        if let Err(error) = conn.execute(
            "UPDATE users SET role = ?2, disabled = ?3 WHERE user_id = ?1",
            params![user_id, new_role, if new_disabled { 1 } else { 0 }],
        ) {
            return ApiError::from(StoreError::from(error)).into_response();
        }
    }
    let revoked_sessions = if disabling {
        match revoke_user_sessions(&state, &user_id) {
            Ok(count) => count,
            Err(error) => return ApiError::from(error).into_response(),
        }
    } else {
        0
    };
    let actor = context_actor(&state, &context);
    crate::metrics::record_activity(
        &state.store,
        "admin_user_update",
        &actor,
        Some(&context.user_id),
        &format!(
            "更新用户 {}：role={} disabled={} revoked_sessions={}",
            target.email, new_role, new_disabled, revoked_sessions
        ),
    );
    let conn = state.store.conn();
    let updated = load_user_row_with(&conn, &user_id)
        .map(|row| user_json_with(&conn, &row))
        .unwrap_or(Value::Null);
    Json(json!({
        "ok": true,
        "user": updated,
        "revoked_sessions": revoked_sessions,
    }))
    .into_response()
}

#[derive(Debug, Deserialize, Default)]
pub struct ResetPasswordRequest {
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub new_password: Option<String>,
}

/// `POST /api/admin/users/{id}/reset-password` — set a new password and revoke
/// all of the target's sessions.
pub async fn reset_user_password(
    State(state): State<Arc<AppState>>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<ResetPasswordRequest>,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let target = match state.store.get_user_by_id(&user_id) {
        Ok(Some(user)) => user,
        Ok(None) => return api_error(StatusCode::NOT_FOUND, "user_not_found", "用户不存在"),
        Err(error) => return ApiError::from(error).into_response(),
    };
    let Some(password) = req
        .new_password
        .as_deref()
        .or(req.password.as_deref())
        .filter(|value| !value.is_empty())
    else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_password",
            "请提供新密码（new_password）",
        );
    };
    if let Err(message) = auth::validate_password(password) {
        return api_error(StatusCode::BAD_REQUEST, "weak_password", message);
    }
    let password_hash = match auth::hash_password(password) {
        Ok(hash) => hash,
        Err(error) => return ApiError::from(error).into_response(),
    };
    {
        let conn = state.store.conn();
        if let Err(error) = conn.execute(
            "UPDATE users SET password_hash = ?2 WHERE user_id = ?1",
            params![user_id, password_hash],
        ) {
            return ApiError::from(StoreError::from(error)).into_response();
        }
    }
    let revoked_sessions = match revoke_user_sessions(&state, &user_id) {
        Ok(count) => count,
        Err(error) => return ApiError::from(error).into_response(),
    };
    crate::metrics::record_activity(
        &state.store,
        "admin_user_reset_password",
        &context_actor(&state, &context),
        Some(&context.user_id),
        &format!("重置用户 {} 的密码（撤销会话 {} 个）", target.email, revoked_sessions),
    );
    Json(json!({
        "ok": true,
        "user_id": user_id,
        "revoked_sessions": revoked_sessions,
    }))
    .into_response()
}

/// `DELETE /api/admin/users/{id}` — permanently delete an account and its
/// data. Keeps at least one enabled admin and forbids deleting yourself.
pub async fn delete_user(
    State(state): State<Arc<AppState>>,
    Path(user_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let target = match state.store.get_user_by_id(&user_id) {
        Ok(Some(user)) => user,
        Ok(None) => return api_error(StatusCode::NOT_FOUND, "user_not_found", "用户不存在"),
        Err(error) => return ApiError::from(error).into_response(),
    };
    if target.user_id == context.user_id {
        return api_error(
            StatusCode::CONFLICT,
            "cannot_modify_self",
            "不能删除当前登录的管理员账号",
        );
    }
    if target.role == "admin" && !target.disabled {
        match count_other_enabled_admins(&state.store, &target.user_id) {
            Ok(0) => {
                return api_error(
                    StatusCode::CONFLICT,
                    "last_admin",
                    "至少需要保留一名可用的管理员，不能删除最后一名管理员",
                )
            }
            Ok(_) => {}
            Err(error) => return ApiError::from(error).into_response(),
        }
    }
    let revoked_sessions = match revoke_user_sessions(&state, &user_id) {
        Ok(count) => count,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let deleted = {
        let mut conn = state.store.conn();
        let tx = match conn.transaction() {
            Ok(tx) => tx,
            Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
        };
        let result = (|| -> Result<usize, StoreError> {
            let doc_ids: Vec<String> = {
                let mut stmt = tx.prepare("SELECT doc_id FROM documents WHERE owner_id = ?1")?;
                let rows = stmt.query_map(params![user_id], |row| row.get::<_, String>(0))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                out
            };
            for doc_id in &doc_ids {
                tx.execute("DELETE FROM shares WHERE doc_id = ?1", params![doc_id])?;
                tx.execute("DELETE FROM comments WHERE doc_id = ?1", params![doc_id])?;
                tx.execute("DELETE FROM documents WHERE doc_id = ?1", params![doc_id])?;
            }
            // Draft documents and leftover shares owned by the user.
            let _ = tx.execute(
                "DELETE FROM documents WHERE doc_id LIKE ?1",
                params![format!("draft:{user_id}:%")],
            );
            tx.execute("DELETE FROM users WHERE user_id = ?1", params![user_id])?;
            Ok(doc_ids.len())
        })();
        match result {
            Ok(count) => match tx.commit() {
                Ok(()) => count,
                Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
            },
            Err(error) => return ApiError::from(error).into_response(),
        }
    };
    crate::metrics::record_activity(
        &state.store,
        "admin_user_delete",
        &context_actor(&state, &context),
        Some(&context.user_id),
        &format!(
            "删除用户 {}（文档 {} 个，会话 {} 个）",
            target.email, deleted, revoked_sessions
        ),
    );
    Json(json!({
        "ok": true,
        "user_id": user_id,
        "email": target.email,
        "deleted_documents": deleted,
        "revoked_sessions": revoked_sessions,
    }))
    .into_response()
}

/* -------------------------------------------------------------------------- */
/* Invites                                                                    */
/* -------------------------------------------------------------------------- */

struct InviteRow {
    code: String,
    created_by: Option<String>,
    created_at: i64,
    expires_at: Option<i64>,
    max_uses: i64,
    uses: i64,
    revoked: bool,
    note: String,
}

fn invite_json(row: &InviteRow, now: i64) -> Value {
    let status = if row.revoked {
        "revoked"
    } else if row.expires_at.is_some_and(|at| at <= now) {
        "expired"
    } else if row.max_uses > 0 && row.uses >= row.max_uses {
        "exhausted"
    } else {
        "active"
    };
    let remaining: Value = if row.max_uses == 0 {
        Value::Null
    } else {
        json!((row.max_uses - row.uses).max(0))
    };
    json!({
        "code": row.code,
        "created_by": row.created_by,
        "created_at": row.created_at,
        "expires_at": row.expires_at,
        "max_uses": row.max_uses,
        "unlimited": row.max_uses == 0,
        "uses": row.uses,
        "remaining_uses": remaining,
        "revoked": row.revoked,
        "note": row.note,
        "status": status,
    })
}

fn load_invites(conn: &Connection) -> Result<Vec<InviteRow>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT code, created_by, created_at, expires_at, max_uses, uses, revoked, note
         FROM invites ORDER BY created_at DESC, code ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(InviteRow {
            code: row.get(0)?,
            created_by: row.get(1)?,
            created_at: row.get(2)?,
            expires_at: row.get(3)?,
            max_uses: row.get(4)?,
            uses: row.get(5)?,
            revoked: row.get::<_, i64>(6)? != 0,
            note: row.get(7)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn normalize_invite_code(raw: &str) -> Option<String> {
    let code = raw.trim().to_ascii_uppercase();
    if code.len() < 4 || code.len() > 32 {
        return None;
    }
    if !code
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    Some(code)
}

fn random_invite_code() -> Result<String, ApiError> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|error| ApiError::internal(format!("无法生成邀请码：{error}")))?;
    let chars: Vec<char> = bytes
        .iter()
        .map(|byte| INVITE_ALPHABET[usize::from(*byte) % INVITE_ALPHABET.len()] as char)
        .collect();
    Ok(format!(
        "{}{}{}{}-{}{}{}{}",
        chars[0], chars[1], chars[2], chars[3], chars[4], chars[5], chars[6], chars[7]
    ))
}

/// `GET /api/admin/invites`.
pub async fn list_invites(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let now = now_unix();
    // Read the mode before locking the connection (get_setting locks it too).
    let mode = registration_mode(&state.store);
    let invites: Vec<Value> = {
        let conn = state.store.conn();
        let rows = match load_invites(&conn) {
            Ok(rows) => rows,
            Err(error) => return ApiError::from(error).into_response(),
        };
        rows.iter().map(|row| invite_json(row, now)).collect()
    };
    Json(json!({
        "invites": invites,
        "total": invites.len(),
        "registration_mode": mode,
    }))
    .into_response()
}

#[derive(Debug, Deserialize, Default)]
pub struct CreateInviteRequest {
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub expires_in_secs: Option<i64>,
    #[serde(default)]
    pub expires_in_hours: Option<i64>,
    #[serde(default)]
    pub expires_in_days: Option<i64>,
    #[serde(default)]
    pub max_uses: Option<i64>,
    #[serde(default)]
    pub note: Option<String>,
}

/// `POST /api/admin/invites`.
pub async fn create_invite(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let req: CreateInviteRequest = if body.is_empty() {
        CreateInviteRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(req) => req,
            Err(error) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_args",
                    format!("请求体格式不正确：{error}"),
                )
            }
        }
    };
    let code = match req
        .code
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(raw) => match normalize_invite_code(raw) {
            Some(code) => code,
            None => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_invite_code",
                    "邀请码只能包含字母、数字、连字符或下划线（4–32 个字符）",
                )
            }
        },
        None => match random_invite_code() {
            Ok(code) => code,
            Err(error) => return error.into_response(),
        },
    };
    let max_uses = req.max_uses.unwrap_or(1);
    if max_uses < 0 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_max_uses",
            "可用次数不能为负数（0 表示不限次数）",
        );
    }
    let now = now_unix();
    let ttl = if let Some(days) = req.expires_in_days.filter(|value| *value > 0) {
        days.saturating_mul(86_400)
    } else if let Some(hours) = req.expires_in_hours.filter(|value| *value > 0) {
        hours.saturating_mul(3600)
    } else {
        req.expires_in_secs.filter(|value| *value > 0).unwrap_or_default()
    };
    let expires_at = if ttl > 0 {
        Some(now.saturating_add(ttl))
    } else {
        None
    };
    let note: String = req.note.unwrap_or_default().trim().chars().take(200).collect();
    let actor = context_actor(&state, &context);
    {
        let conn = state.store.conn();
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM invites WHERE code = ?1",
                params![code],
                |_| Ok(()),
            )
            .optional()
            .ok()
            .flatten()
            .is_some();
        if exists {
            return api_error(StatusCode::CONFLICT, "invite_exists", "该邀请码已存在");
        }
        if let Err(error) = conn.execute(
            "INSERT INTO invites (code, created_by, created_at, expires_at, max_uses, uses, revoked, note)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, ?6)",
            params![code, actor, now, expires_at, max_uses, note],
        ) {
            return ApiError::from(StoreError::from(error)).into_response();
        }
    }
    crate::metrics::record_activity(
        &state.store,
        "admin_invite_create",
        &actor,
        Some(&context.user_id),
        &format!("创建邀请码 {code}（次数 {max_uses}）"),
    );
    let row = InviteRow {
        code: code.clone(),
        created_by: Some(actor),
        created_at: now,
        expires_at,
        max_uses,
        uses: 0,
        revoked: false,
        note,
    };
    (
        StatusCode::CREATED,
        Json(json!({ "ok": true, "invite": invite_json(&row, now) })),
    )
        .into_response()
}

/// `DELETE /api/admin/invites/{code}` — revoke an invite code.
pub async fn revoke_invite(
    State(state): State<Arc<AppState>>,
    Path(code): Path<String>,
    headers: HeaderMap,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let normalized = normalize_invite_code(&code).unwrap_or_else(|| code.trim().to_ascii_uppercase());
    let changed = {
        let conn = state.store.conn();
        match conn.execute(
            "UPDATE invites SET revoked = 1 WHERE code = ?1 AND revoked = 0",
            params![normalized],
        ) {
            Ok(changed) => changed,
            Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
        }
    };
    if changed == 0 {
        let conn = state.store.conn();
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM invites WHERE code = ?1",
                params![normalized],
                |_| Ok(()),
            )
            .optional()
            .ok()
            .flatten()
            .is_some();
        if !exists {
            return api_error(StatusCode::NOT_FOUND, "invite_not_found", "邀请码不存在");
        }
    }
    crate::metrics::record_activity(
        &state.store,
        "admin_invite_revoke",
        &context_actor(&state, &context),
        Some(&context.user_id),
        &format!("撤销邀请码 {normalized}"),
    );
    Json(json!({ "ok": true, "code": normalized, "revoked": true })).into_response()
}

/* -------------------------------------------------------------------------- */
/* Attachment countdown + cleanup                                             */
/* -------------------------------------------------------------------------- */

fn attachment_summary(conn: &Connection, now: i64) -> Result<Value, StoreError> {
    let retention = crate::attachment_gc::ATTACHMENT_RETENTION_SECS;
    let (total_attachments, referenced_attachments, unreferenced_attachments, attachment_bytes, unreferenced_bytes): (i64, i64, i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(CASE WHEN referenced != 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN referenced = 0 THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(size), 0),
                COALESCE(SUM(CASE WHEN referenced = 0 THEN size ELSE 0 END), 0)
         FROM vault_attachments",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    )?;
    let (blob_count, blob_bytes): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM vault_attachment_blobs",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let (orphan_blob_count, orphan_blob_bytes): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(b.size), 0) FROM vault_attachment_blobs b
         WHERE NOT EXISTS (
             SELECT 1 FROM vault_attachments a WHERE a.hash = b.hash AND a.size = b.size
         )",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(json!({
        "total_attachments": total_attachments,
        "referenced_attachments": referenced_attachments,
        "unreferenced_attachments": unreferenced_attachments,
        "attachment_bytes": attachment_bytes,
        "unreferenced_bytes": unreferenced_bytes,
        "blob_count": blob_count,
        "blob_bytes": blob_bytes,
        "orphan_blob_count": orphan_blob_count,
        "orphan_blob_bytes": orphan_blob_bytes,
        "dedupe_savings_bytes": (attachment_bytes - blob_bytes).max(0),
        "retention_days": retention / 86_400,
        "retention_seconds": retention,
        "computed_at": now,
    }))
}

/// `GET /api/admin/attachments` — unreferenced attachment rows and orphan
/// blobs with their remaining days before the automatic 30-day deletion, plus
/// overall storage / de-duplication summary.
pub async fn list_attachments(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let now = now_unix();
    let retention = crate::attachment_gc::ATTACHMENT_RETENTION_SECS;
    let conn = state.store.conn();
    let summary = match attachment_summary(&conn, now) {
        Ok(summary) => summary,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let mut attachments = Vec::new();
    let rows = conn.prepare(
        "SELECT a.user_id, COALESCE(u.email, ''), a.name, a.hash, a.size, a.mime,
                a.note_uid, a.last_referenced_at
         FROM vault_attachments a
         LEFT JOIN users u ON u.user_id = a.user_id
         WHERE a.referenced = 0
         ORDER BY a.last_referenced_at ASC, a.user_id ASC, a.name ASC",
    );
    let mut rows = match rows {
        Ok(stmt) => stmt,
        Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
    };
    let mapped = rows.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<String>>(6)?,
            row.get::<_, i64>(7)?,
        ))
    });
    let mapped = match mapped {
        Ok(mapped) => mapped,
        Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
    };
    for row in mapped {
        let (user_id, email, name, hash, size, mime, note_uid, last_referenced_at) = match row {
            Ok(value) => value,
            Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
        };
        let delete_at = last_referenced_at.saturating_add(retention);
        let remaining_seconds = delete_at.saturating_sub(now).max(0);
        attachments.push(json!({
            "kind": "attachment",
            "user_id": user_id,
            "email": email,
            "name": name,
            "hash": hash,
            "size": size,
            "mime": mime,
            "note_uid": note_uid,
            "unreferenced_since": last_referenced_at,
            "delete_at": delete_at,
            "remaining_seconds": remaining_seconds,
            "remaining_days": (remaining_seconds as f64 / 86_400.0 * 100.0).round() / 100.0,
        }));
    }
    let mut blobs = Vec::new();
    let blob_rows = conn.prepare(
        "SELECT b.hash, b.size, b.last_referenced_at FROM vault_attachment_blobs b
         WHERE NOT EXISTS (
             SELECT 1 FROM vault_attachments a WHERE a.hash = b.hash AND a.size = b.size
         )
         ORDER BY b.last_referenced_at ASC, b.hash ASC",
    );
    let mut blob_rows = match blob_rows {
        Ok(stmt) => stmt,
        Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
    };
    let mapped = blob_rows.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, i64>(2)?,
        ))
    });
    let mapped = match mapped {
        Ok(mapped) => mapped,
        Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
    };
    for row in mapped {
        let (hash, size, last_referenced_at) = match row {
            Ok(value) => value,
            Err(error) => return ApiError::from(StoreError::from(error)).into_response(),
        };
        let delete_at = last_referenced_at.saturating_add(retention);
        let remaining_seconds = delete_at.saturating_sub(now).max(0);
        blobs.push(json!({
            "kind": "blob",
            "hash": hash,
            "size": size,
            "unreferenced_since": last_referenced_at,
            "delete_at": delete_at,
            "remaining_seconds": remaining_seconds,
            "remaining_days": (remaining_seconds as f64 / 86_400.0 * 100.0).round() / 100.0,
        }));
    }
    Json(json!({
        "now": now,
        "retention_days": retention / 86_400,
        "retention_seconds": retention,
        "summary": summary,
        "attachments": attachments,
        "blobs": blobs,
    }))
    .into_response()
}

#[derive(Debug, Deserialize, Default)]
pub struct AttachmentCleanupRequest {
    /// When true, delete every currently unreferenced attachment immediately,
    /// ignoring the remaining 30-day window. Default: only delete entries
    /// whose retention window already elapsed.
    #[serde(default)]
    pub force: bool,
    /// Optional account scope for the reference reconciliation.
    #[serde(default)]
    pub user_id: Option<String>,
}

/// `POST /api/admin/attachments/cleanup` — reconcile references and delete
/// expired (or, with `force: true`, all unreferenced) attachments + orphaned
/// global blobs.
pub async fn cleanup_attachments(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let req: AttachmentCleanupRequest = if body.is_empty() {
        AttachmentCleanupRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(req) => req,
            Err(error) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_args",
                    format!("请求体格式不正确：{error}"),
                )
            }
        }
    };
    let now = now_unix();
    let retention = crate::attachment_gc::ATTACHMENT_RETENTION_SECS;
    let unreferenced = {
        let state = Arc::clone(&state);
        let user_id = req.user_id.clone();
        match tokio::task::spawn_blocking(move || {
            if let Some(user_id) = user_id.as_deref() {
                crate::attachment_gc::reconcile_user_references(&state, user_id, now)
            } else {
                crate::attachment_gc::reconcile_all_references(&state, now)
            }
        })
        .await
        {
            Ok(Ok(count)) => count,
            Ok(Err(error)) => return ApiError::internal(error).into_response(),
            Err(error) => return ApiError::internal(error.to_string()).into_response(),
        }
    };
    let cutoff = if req.force {
        now
    } else {
        now.saturating_sub(retention)
    };
    let (reclaimed_rows, reclaimed_blobs) = {
        let conn = state.store.conn();
        let rows: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(size), 0) FROM vault_attachments
                 WHERE referenced = 0 AND last_referenced_at <= ?1",
                params![cutoff],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let blobs: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(size), 0) FROM vault_attachment_blobs
                 WHERE last_referenced_at <= ?1
                   AND NOT EXISTS (
                       SELECT 1 FROM vault_attachments a
                       WHERE a.hash = vault_attachment_blobs.hash AND a.size = vault_attachment_blobs.size
                   )",
                params![cutoff],
                |row| row.get(0),
            )
            .unwrap_or(0);
        (rows, blobs)
    };
    let report = match state.store.cleanup_vault_attachments(cutoff) {
        Ok(report) => report,
        Err(error) => return ApiError::from(error).into_response(),
    };
    crate::metrics::record_activity(
        &state.store,
        "admin_attachment_cleanup",
        &context_actor(&state, &context),
        Some(&context.user_id),
        &format!(
            "清理附件：force={} 删除附件 {} 个、blob {} 个，释放 {} 字节",
            req.force,
            report.removed_attachments,
            report.removed_blobs,
            reclaimed_rows + reclaimed_blobs
        ),
    );
    Json(json!({
        "ok": true,
        "forced": req.force,
        "cutoff": cutoff,
        "unreferenced_attachments": unreferenced,
        "removed_attachments": report.removed_attachments,
        "removed_blobs": report.removed_blobs,
        "reclaimed_bytes": reclaimed_rows + reclaimed_blobs,
        "retention_days": retention / 86_400,
    }))
    .into_response()
}

/* -------------------------------------------------------------------------- */
/* Activity log                                                               */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize, Default)]
pub struct ActivityQuery {
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub offset: Option<usize>,
}

fn activity_rows(
    conn: &Connection,
    kind: &str,
    user_id: &str,
    limit: usize,
    offset: usize,
) -> Result<Vec<Value>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, created_at, kind, actor, user_id, detail FROM activity
         WHERE (?1 = '' OR kind = ?1) AND (?2 = '' OR user_id = ?2)
         ORDER BY id DESC LIMIT ?3 OFFSET ?4",
    )?;
    let rows = stmt.query_map(params![kind, user_id, limit as i64, offset as i64], |row| {
        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "created_at": row.get::<_, i64>(1)?,
            "kind": row.get::<_, String>(2)?,
            "actor": row.get::<_, String>(3)?,
            "user_id": row.get::<_, Option<String>>(4)?,
            "detail": row.get::<_, String>(5)?,
        }))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// `GET /api/admin/activity`.
pub async fn list_activity(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<ActivityQuery>,
) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let kind = query.kind.as_deref().map(str::trim).unwrap_or("");
    let user_id = query.user_id.as_deref().map(str::trim).unwrap_or("");
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let offset = query.offset.unwrap_or(0);
    let conn = state.store.conn();
    let events = match activity_rows(&conn, kind, user_id, limit, offset) {
        Ok(events) => events,
        Err(error) => return ApiError::from(error).into_response(),
    };
    let total: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM activity WHERE (?1 = '' OR kind = ?1) AND (?2 = '' OR user_id = ?2)",
            params![kind, user_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    Json(json!({
        "events": events,
        "total": total,
        "limit": limit,
        "offset": offset,
    }))
    .into_response()
}

/* -------------------------------------------------------------------------- */
/* Overview dashboard                                                         */
/* -------------------------------------------------------------------------- */

fn day_key(now: i64) -> String {
    let iso = crate::web::iso_from_unix_ms(now.saturating_mul(1000));
    iso[..10].to_string()
}

fn hour_key(now: i64) -> String {
    let iso = crate::web::iso_from_unix_ms(now.saturating_mul(1000));
    format!("{}:00Z", &iso[..13])
}

fn day_start(now: i64) -> i64 {
    now - now.rem_euclid(86_400)
}

fn row_to_counters(row: &rusqlite::Row<'_>) -> rusqlite::Result<crate::metrics::TrafficCounters> {
    Ok(crate::metrics::TrafficCounters {
        upload_bytes: row.get::<_, i64>(0)?.max(0) as u64,
        download_bytes: row.get::<_, i64>(1)?.max(0) as u64,
        requests: row.get::<_, i64>(2)?.max(0) as u64,
        errors: row.get::<_, i64>(3)?.max(0) as u64,
        sync_ops: row.get::<_, i64>(4)?.max(0) as u64,
    })
}

fn fetch_day(conn: &Connection, day: &str) -> crate::metrics::TrafficCounters {
    conn.query_row(
        "SELECT upload_bytes, download_bytes, requests, errors, sync_ops
         FROM traffic_daily WHERE day = ?1",
        params![day],
        row_to_counters,
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_default()
}

fn fetch_hour(conn: &Connection, hour: &str) -> crate::metrics::TrafficCounters {
    conn.query_row(
        "SELECT upload_bytes, download_bytes, requests, errors, sync_ops
         FROM traffic_hourly WHERE hour = ?1",
        params![hour],
        row_to_counters,
    )
    .optional()
    .ok()
    .flatten()
    .unwrap_or_default()
}

fn scalar_i64(conn: &Connection, sql: &str, params: impl rusqlite::Params) -> i64 {
    conn.query_row(sql, params, |row| row.get(0)).unwrap_or(0)
}

#[derive(Debug, Deserialize, Default)]
pub struct OverviewQuery {
    #[serde(default)]
    pub range: Option<String>,
}

/// `GET /api/admin/overview?range=24h|7d` — dashboard totals, time series and
/// top users.
pub async fn overview(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<OverviewQuery>,
) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let range_raw = query.range.as_deref().unwrap_or("24h").trim().to_ascii_lowercase();
    let range = match range_raw.as_str() {
        "7d" | "7" | "week" | "7days" => "7d",
        "24h" | "1d" | "day" | "24" | "" => "24h",
        _ => "24h",
    };
    // Make sure pending traffic deltas are visible to the queries below.
    state.metrics.flush(&state.store);
    let now = now_unix();
    let today = day_key(now);
    let today_start = day_start(now);
    let metrics = Arc::clone(&state.metrics);
    let store = Arc::clone(&state.store);
    let result = tokio::task::spawn_blocking(move || compute_overview(&store, &metrics, range, now, &today, today_start))
        .await;
    match result {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(error)) => ApiError::internal(error).into_response(),
        Err(error) => ApiError::internal(error.to_string()).into_response(),
    }
}

fn compute_overview(
    store: &Store,
    metrics: &crate::metrics::Metrics,
    range: &str,
    now: i64,
    today: &str,
    today_start: i64,
) -> Result<Value, String> {
    let conn = store.conn();
    // Today's traffic.
    let today_counters = fetch_day(&conn, today);
    // Series buckets.
    let mut ai_rows: Vec<(i64, i64)> = Vec::new();
    let (series_start_secs, hourly_mode) = if range == "7d" {
        (today_start - 6 * 86_400, false)
    } else {
        // Current hour minus 23 hours.
        ((now.div_euclid(3600) - 23) * 3600, true)
    };
    {
        let mut stmt = conn
            .prepare("SELECT created_at_ms, total_tokens FROM ai_usage WHERE created_at_ms >= ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![series_start_secs.saturating_mul(1000)], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (ms, tokens) = row.map_err(|e| e.to_string())?;
            ai_rows.push((ms.div_euclid(1000), tokens));
        }
    }
    let mut ai_by_bucket: HashMap<String, (u64, u64)> = HashMap::new();
    for (secs, tokens) in &ai_rows {
        let key = if hourly_mode {
            hour_key(*secs)
        } else {
            day_key(*secs)
        };
        let entry = ai_by_bucket.entry(key).or_default();
        entry.0 += 1;
        entry.1 += (*tokens).max(0) as u64;
    }
    let mut series: Vec<Value> = Vec::new();
    let mut range_totals = crate::metrics::TrafficCounters::default();
    let mut range_ai_calls = 0u64;
    let mut range_ai_tokens = 0u64;
    let bucket_keys: Vec<String> = if hourly_mode {
        (0..24)
            .map(|i| hour_key(series_start_secs + i * 3600))
            .collect()
    } else {
        (0..7)
            .map(|i| day_key(series_start_secs + i * 86_400))
            .collect()
    };
    for key in bucket_keys {
        let counters = if hourly_mode {
            fetch_hour(&conn, &key)
        } else {
            fetch_day(&conn, &key)
        };
        let (ai_calls, ai_tokens) = ai_by_bucket.get(&key).copied().unwrap_or((0, 0));
        range_totals.upload_bytes += counters.upload_bytes;
        range_totals.download_bytes += counters.download_bytes;
        range_totals.requests += counters.requests;
        range_totals.errors += counters.errors;
        range_totals.sync_ops += counters.sync_ops;
        range_ai_calls += ai_calls;
        range_ai_tokens += ai_tokens;
        series.push(json!({
            "bucket": key,
            "upload_bytes": counters.upload_bytes,
            "download_bytes": counters.download_bytes,
            "requests": counters.requests,
            "errors": counters.errors,
            "sync_ops": counters.sync_ops,
            "ai_calls": ai_calls,
            "ai_tokens": ai_tokens,
        }));
    }

    // Notes / words across all accounts.
    let mut today_words = 0u64;
    let mut total_words = 0u64;
    let mut today_notes_updated = 0u64;
    let mut total_notes = 0u64;
    let mut total_folders = 0u64;
    let mut per_user: HashMap<String, (u64, u64, u64)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT user_id, snapshot FROM vault_snapshots")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (user_id, text) = row.map_err(|e| e.to_string())?;
            let Some(snapshot) = parse_snapshot_lite(&text) else {
                continue;
            };
            total_folders += snapshot.folders.len() as u64;
            let entry = per_user.entry(user_id).or_default();
            for note in &snapshot.notes {
                let words = word_count(&note.markdown);
                let bytes = (note.title.len() + note.markdown.len()) as u64;
                total_words += words;
                total_notes += 1;
                entry.0 += 1;
                entry.1 += words;
                entry.2 += bytes;
                if note.updated_at.starts_with(today) {
                    today_words += words;
                    today_notes_updated += 1;
                }
            }
        }
    }

    let (total_users, admin_users, disabled_users) = conn
        .query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN role = 'admin' AND disabled = 0 THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN disabled != 0 THEN 1 ELSE 0 END), 0)
             FROM users",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
        )
        .map_err(|e| e.to_string())?;
    let active_users_today = scalar_i64(
        &conn,
        "SELECT COUNT(*) FROM users WHERE last_active_at >= ?1",
        params![today_start],
    );
    let online_sessions = scalar_i64(&conn, "SELECT COUNT(*) FROM sessions WHERE revoked = 0", []);
    let active_devices = scalar_i64(
        &conn,
        "SELECT COUNT(DISTINCT user_id || ':' || device_id) FROM sessions WHERE revoked = 0",
        [],
    );
    let history_versions = scalar_i64(&conn, "SELECT COUNT(*) FROM note_versions", []);
    let live_shares = scalar_i64(
        &conn,
        "SELECT COUNT(*) FROM shares
         WHERE revoked = 0 AND doc_id NOT LIKE 'temp-%'
           AND (expires_at IS NULL OR expires_at > ?1)",
        params![now],
    );
    let temp_shares = scalar_i64(
        &conn,
        "SELECT COUNT(*) FROM temp_shares WHERE expires_at > ?1",
        params![now],
    );
    let active_invites = scalar_i64(
        &conn,
        "SELECT COUNT(*) FROM invites
         WHERE revoked = 0 AND (expires_at IS NULL OR expires_at > ?1)
           AND (max_uses = 0 OR uses < max_uses)",
        params![now],
    );
    let (ai_calls_total, ai_prompt_total, ai_completion_total, ai_tokens_total): (i64, i64, i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(prompt_tokens), 0), COALESCE(SUM(completion_tokens), 0),
                    COALESCE(SUM(total_tokens), 0)
             FROM ai_usage",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(|e| e.to_string())?;
    let (ai_calls_today, ai_tokens_today): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(total_tokens), 0) FROM ai_usage WHERE created_at_ms >= ?1",
            params![today_start.saturating_mul(1000)],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    let attachment_sum = attachment_summary(&conn, now).map_err(|e| e.to_string())?;
    let db_bytes = {
        let pages = scalar_i64(&conn, "PRAGMA page_count", []);
        let size = scalar_i64(&conn, "PRAGMA page_size", []);
        pages.saturating_mul(size)
    };

    // Top users by storage.
    let mut top_rows: Vec<(String, String, i64, u64, u64, u64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT user_id, email, last_active_at FROM users")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (user_id, email, last_active_at) = row.map_err(|e| e.to_string())?;
            let (notes, words, note_bytes) = per_user.get(&user_id).copied().unwrap_or((0, 0, 0));
            let attachment_bytes = attachment_bytes_with(&conn, &user_id).max(0) as u64;
            top_rows.push((
                user_id,
                email,
                last_active_at,
                notes,
                words,
                note_bytes + attachment_bytes,
            ));
        }
    }
    top_rows.sort_by(|a, b| b.5.cmp(&a.5).then_with(|| b.3.cmp(&a.3)));
    let top_users: Vec<Value> = top_rows
        .into_iter()
        .take(8)
        .map(|(user_id, email, last_active_at, notes, words, storage_bytes)| {
            json!({
                "user_id": user_id,
                "email": email,
                "last_active_at": last_active_at,
                "note_count": notes,
                "word_count": words,
                "storage_bytes": storage_bytes,
            })
        })
        .collect();

    let recent_activity = activity_rows(&conn, "", "", 10, 0).map_err(|e| e.to_string())?;
    let current = crate::metrics::sample_current();

    Ok(json!({
        "generated_at": now,
        "range": range,
        "cpu_percent": current.cpu_percent,
        "process_cpu_percent": current.process_cpu_percent,
        "process_memory_bytes": current.process_rss_bytes,
        "process_rss_bytes": current.process_rss_bytes,
        "memory_bytes": current.process_rss_bytes,
        "system_mem_used_bytes": current.system_mem_used_bytes,
        "system_mem_total_bytes": current.system_mem_total_bytes,
        "today_words": today_words,
        "total_words": total_words,
        "today_notes_updated": today_notes_updated,
        "total_notes": total_notes,
        "total_folders": total_folders,
        "today_upload_bytes": today_counters.upload_bytes,
        "today_download_bytes": today_counters.download_bytes,
        "today_requests": today_counters.requests,
        "today_errors": today_counters.errors,
        "today_sync_ops": today_counters.sync_ops,
        "today_ai_calls": ai_calls_today,
        "today_ai_tokens": ai_tokens_today,
        "total_ai_calls": ai_calls_total,
        "total_ai_prompt_tokens": ai_prompt_total,
        "total_ai_completion_tokens": ai_completion_total,
        "total_ai_tokens": ai_tokens_total,
        "total_users": total_users,
        "admin_users": admin_users,
        "disabled_users": disabled_users,
        "active_users_today": active_users_today,
        "online_sessions": online_sessions,
        "active_devices": active_devices,
        "history_versions": history_versions,
        "live_shares": live_shares,
        "temp_shares": temp_shares,
        "active_invites": active_invites,
        "attachment_count": attachment_sum["total_attachments"],
        "attachment_blob_count": attachment_sum["blob_count"],
        "attachment_storage_bytes": attachment_sum["blob_bytes"],
        "attachment_dedupe_savings_bytes": attachment_sum["dedupe_savings_bytes"],
        "attachment_unreferenced_count": attachment_sum["unreferenced_attachments"],
        "attachment_unreferenced_bytes": attachment_sum["unreferenced_bytes"],
        "db_bytes": db_bytes,
        "uptime_seconds": metrics.uptime_seconds(),
        "started_at": metrics.started_at(),
        "requests_total": metrics.total_requests(),
        "range_totals": {
            "upload_bytes": range_totals.upload_bytes,
            "download_bytes": range_totals.download_bytes,
            "requests": range_totals.requests,
            "errors": range_totals.errors,
            "sync_ops": range_totals.sync_ops,
            "ai_calls": range_ai_calls,
            "ai_tokens": range_ai_tokens,
        },
        "series": series,
        "top_users": top_users,
        "recent_activity": recent_activity,
    }))
}

/* -------------------------------------------------------------------------- */
/* System monitoring                                                          */
/* -------------------------------------------------------------------------- */

/// `GET /api/admin/system` — current CPU / memory / uptime plus a one-hour
/// series of samples (5 second cadence).
pub async fn system_status(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = require_admin(&state, &headers) {
        return response;
    }
    let current = tokio::task::spawn_blocking(crate::metrics::sample_current)
        .await
        .ok();
    let mut series = state.metrics.samples();
    if series.is_empty() {
        let store = Arc::clone(&state.store);
        let since = now_unix() - 3600;
        series = tokio::task::spawn_blocking(move || crate::metrics::load_persisted_samples(&store, since))
            .await
            .unwrap_or_default();
    }
    let current = current.unwrap_or_default();
    let mem_percent = if current.system_mem_total_bytes > 0 {
        (current.system_mem_used_bytes as f64 / current.system_mem_total_bytes as f64 * 10000.0).round() / 100.0
    } else {
        0.0
    };
    let db_bytes = state
        .store
        .database_bytes()
        .unwrap_or(0);
    let active_connections: i64 = {
        let conn = state.store.conn();
        conn.query_row(
            "SELECT COUNT(*) FROM sessions WHERE revoked = 0",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0)
    };
    let platform = crate::metrics::platform_info();
    let hostname = platform["hostname"].as_str().unwrap_or("unknown").to_string();
    let cpu_cores = platform["cpu_count"].as_u64().unwrap_or(1);
    Json(json!({
        "now": now_unix(),
        "started_at": state.metrics.started_at(),
        "uptime_seconds": state.metrics.uptime_seconds(),
        "process_uptime_seconds": state.metrics.uptime_seconds(),
        "version": env!("CARGO_PKG_VERSION"),
        "hostname": hostname,
        "cpu_cores": cpu_cores,
        "active_connections": active_connections,
        "os": std::env::consts::OS,
        "platform": platform,
        "current": {
            "sampled_at": current.sampled_at,
            "cpu_percent": current.cpu_percent,
            "process_cpu_percent": current.process_cpu_percent,
            "process_rss_bytes": current.process_rss_bytes,
            "process_memory_bytes": current.process_rss_bytes,
            "system_mem_used_bytes": current.system_mem_used_bytes,
            "system_mem_total_bytes": current.system_mem_total_bytes,
            "system_mem_percent": mem_percent,
            "process_uptime_seconds": state.metrics.uptime_seconds(),
            "db_bytes": db_bytes,
            "active_connections": active_connections,
            "online_sessions": active_connections,
        },
        "online_sessions": active_connections,
        "db_bytes": db_bytes,
        "series": series,
        "series_interval_seconds": crate::metrics::SYSTEM_SAMPLE_INTERVAL_SECS,
    }))
    .into_response()
}

/* -------------------------------------------------------------------------- */
/* Maintenance                                                                */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Deserialize, Default)]
pub struct MaintenanceRequest {
    /// `optimize` (PRAGMA optimize), `checkpoint` (WAL truncate checkpoint) or
    /// `vacuum` (rebuild the database file and reclaim free pages).
    #[serde(default)]
    pub action: Option<String>,
}

/// `POST /api/admin/maintenance` — small database maintenance actions.
pub async fn maintenance(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match require_admin(&state, &headers) {
        Ok(context) => context,
        Err(response) => return response,
    };
    let req: MaintenanceRequest = if body.is_empty() {
        MaintenanceRequest::default()
    } else {
        match serde_json::from_slice(&body) {
            Ok(req) => req,
            Err(error) => {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_args",
                    format!("请求体格式不正确：{error}"),
                )
            }
        }
    };
    let action = req
        .action
        .as_deref()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "optimize".to_string());
    if !matches!(action.as_str(), "optimize" | "checkpoint" | "vacuum") {
        return api_error(
            StatusCode::BAD_REQUEST,
            "invalid_action",
            "不支持的维护操作（可用：optimize / checkpoint / vacuum）",
        );
    }
    let state_for_task = Arc::clone(&state);
    let action_for_task = action.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<i64, String> {
        let conn = state_for_task.store.conn();
        match action_for_task.as_str() {
            "optimize" => conn.execute_batch("PRAGMA optimize;").map_err(|e| e.to_string())?,
            "checkpoint" => {
                conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
                    .map_err(|e| e.to_string())?;
            }
            "vacuum" => conn.execute_batch("VACUUM;").map_err(|e| e.to_string())?,
            _ => return Err("invalid_action".to_string()),
        }
        let pages: i64 = conn
            .query_row("PRAGMA page_count", [], |row| row.get(0))
            .unwrap_or(0);
        let size: i64 = conn
            .query_row("PRAGMA page_size", [], |row| row.get(0))
            .unwrap_or(0);
        Ok(pages.saturating_mul(size))
    })
    .await;
    let db_bytes = match result {
        Ok(Ok(bytes)) => bytes,
        Ok(Err(error)) => return ApiError::internal(error).into_response(),
        Err(error) => return ApiError::internal(error.to_string()).into_response(),
    };
    crate::metrics::record_activity(
        &state.store,
        "admin_maintenance",
        &context_actor(&state, &context),
        Some(&context.user_id),
        &format!("执行数据库维护：{action}（当前 {db_bytes} 字节）"),
    );
    Json(json!({
        "ok": true,
        "action": action,
        "db_bytes": db_bytes,
        "message": "维护操作已完成",
    }))
    .into_response()
}

/* -------------------------------------------------------------------------- */
/* Misc helpers                                                               */
/* -------------------------------------------------------------------------- */

fn context_actor(state: &AppState, context: &AuthContext) -> String {
    state
        .store
        .get_user_by_id(&context.user_id)
        .ok()
        .flatten()
        .map(|user| user.email)
        .unwrap_or_else(|| context.user_id.clone())
}
