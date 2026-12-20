//! End-to-end tests for the admin panel backend and first-deployment setup:
//! setup flow (only once), admin authorization and role reporting, user
//! management (list/search/filter, disable with session revocation, promote /
//! demote, reset password, delete), registration modes (open / invite /
//! email_code with a fake mail sender), SMTP settings masking + test endpoint,
//! traffic & sync counters, word counts, attachment countdown/cleanup and
//! system metrics.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use futures_util::StreamExt;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tower::ServiceExt;

use znotes_server::mail::{MailSender, OutgoingMail, SmtpConfig};
use znotes_server::store::Store;
use znotes_server::{router, AppState};

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

const ADMIN_EMAIL: &str = "admin@example.com";
const ADMIN_PASSWORD: &str = "Admin-Setup-Test-42!";
const USER_PASSWORD: &str = "Normal-User-Test-42!";

/// Mail sender used in tests: records outgoing messages and can simulate a
/// delivery failure.
struct RecordingMailer {
    sent: Mutex<Vec<(SmtpConfig, OutgoingMail)>>,
    fail: AtomicBool,
}

impl RecordingMailer {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            sent: Mutex::new(Vec::new()),
            fail: AtomicBool::new(false),
        })
    }

    fn messages(&self) -> Vec<(SmtpConfig, OutgoingMail)> {
        self.sent.lock().unwrap().clone()
    }

    fn set_fail(&self, fail: bool) {
        self.fail.store(fail, Ordering::SeqCst);
    }
}

impl MailSender for RecordingMailer {
    fn send(&self, config: &SmtpConfig, mail: &OutgoingMail) -> Result<(), String> {
        if self.fail.load(Ordering::SeqCst) {
            return Err("模拟 SMTP 发送失败".to_string());
        }
        self.sent.lock().unwrap().push((config.clone(), mail.clone()));
        Ok(())
    }
}

struct Env {
    app: Router,
    mailer: Arc<RecordingMailer>,
}

fn build() -> Env {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let mailer = RecordingMailer::new();
    let state = Arc::new(
        AppState::new(store, Some("admin-secret".to_string()), 8 * 1024 * 1024)
            .with_trusted_proxy(true)
            .with_mailer(mailer.clone()),
    );
    let app = router(state);
    Env { app, mailer }
}

fn next_ip() -> String {
    let id = NEXT_IP.fetch_add(1, Ordering::Relaxed);
    format!("198.51.{}.{}", (id / 200) % 250, id % 200 + 1)
}

fn next_email(prefix: &str) -> String {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}{id}@example.com")
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Vec<u8>) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, body.to_vec())
}

async fn json_request(
    app: &Router,
    method: &str,
    uri: &str,
    body: Value,
    bearer: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-forwarded-for", next_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes) = send(app, builder.body(Body::from(body.to_string())).unwrap()).await;
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn get_json(app: &Router, uri: &str, bearer: Option<&str>) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("GET")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes) = send(app, builder.body(Body::empty()).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn get_raw(app: &Router, uri: &str, bearer: Option<&str>) -> (StatusCode, Vec<u8>) {
    let mut builder = Request::builder()
        .method("GET")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    send(app, builder.body(Body::empty()).unwrap()).await
}

async fn put_bytes(
    app: &Router,
    uri: &str,
    bearer: Option<&str>,
    content_type: Option<&str>,
    bytes: Vec<u8>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("PUT")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if let Some(content_type) = content_type {
        builder = builder.header(header::CONTENT_TYPE, content_type);
    }
    let (status, body) = {
        let response = app
            .clone()
            .oneshot(builder.body(Body::from(bytes)).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let body = response.into_body().collect().await.unwrap().to_bytes().to_vec();
        (status, body)
    };
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

fn extract_six_digit_code(text: &str) -> String {
    let bytes = text.as_bytes();
    for start in 0..bytes.len().saturating_sub(5) {
        if bytes[start..start + 6].iter().all(|b| b.is_ascii_digit()) {
            // Avoid matching numbers that are part of a longer digit run.
            let before_digit = start > 0 && bytes[start - 1].is_ascii_digit();
            let after_digit = bytes.get(start + 6).is_some_and(|b| b.is_ascii_digit());
            if !before_digit && !after_digit {
                return text[start..start + 6].to_string();
            }
        }
    }
    panic!("no 6-digit code found in mail body: {text}");
}

/// Complete first-deployment setup with an `open` registration mode and return
/// the admin token pair.
async fn setup_admin(env: &Env) -> Value {
    let (status, body) = json_request(
        &env.app,
        "POST",
        "/api/setup/complete",
        json!({
            "admin_email": ADMIN_EMAIL,
            "admin_password": ADMIN_PASSWORD,
            "registration_mode": "open",
            "device_id": "setup-admin-device",
            "device_name": "测试浏览器",
            "platform": "web",
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "setup body: {body}");
    body
}

async fn register_user(app: &Router, email: &str, password: &str) -> (StatusCode, Value) {
    json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": password }),
        None,
    )
    .await
}

async fn login(app: &Router, email: &str, password: &str) -> (StatusCode, Value) {
    json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": password,
            "device_id": format!("device-{email}"),
            "device_name": "测试浏览器",
            "platform": "web",
        }),
        None,
    )
    .await
}

#[tokio::test]
async fn setup_flow_runs_once_and_reports_admin_role_everywhere() {
    let env = build();
    let app = &env.app;

    // Fresh server: setup needed, no SMTP configured.
    let (status, status_body) = get_json(app, "/api/setup/status", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(status_body["needs_setup"], true);
    assert_eq!(status_body["setup_completed"], false);
    assert_eq!(status_body["registration_mode"], "open");
    assert_eq!(status_body["smtp_configured"], false);

    // Admin endpoints are unreachable before setup (no token → 401).
    let (status, _) = get_json(app, "/api/admin/overview", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Weak password / bad mode are rejected without consuming the setup.
    let (status, _) = json_request(
        app,
        "POST",
        "/api/setup/complete",
        json!({ "admin_email": ADMIN_EMAIL, "admin_password": "short", "registration_mode": "open" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = json_request(
        app,
        "POST",
        "/api/setup/complete",
        json!({ "admin_email": ADMIN_EMAIL, "admin_password": ADMIN_PASSWORD, "registration_mode": "nope" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, still) = get_json(app, "/api/setup/status", None).await;
    assert_eq!(still["needs_setup"], true);

    // Complete setup.
    let body = setup_admin(&env).await;
    assert_eq!(body["user"]["email"], ADMIN_EMAIL);
    assert_eq!(body["user"]["role"], "admin");
    assert_eq!(body["user"]["is_admin"], true);
    assert_eq!(body["tokens"]["role"], "admin");
    assert_eq!(body["tokens"]["is_admin"], true);
    assert_eq!(body["tokens"]["email"], ADMIN_EMAIL);
    assert_eq!(body["tokens"]["token_type"], "Bearer");
    let admin_token = body["tokens"]["access_token"].as_str().unwrap().to_string();
    assert!(admin_token.starts_with("za1."));

    // Setup cannot run twice.
    let (status, again) = json_request(
        app,
        "POST",
        "/api/setup/complete",
        json!({ "admin_email": "other@example.com", "admin_password": ADMIN_PASSWORD, "registration_mode": "open" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(again["error"], "setup_already_completed");

    let (_, after) = get_json(app, "/api/setup/status", None).await;
    assert_eq!(after["needs_setup"], false);
    assert_eq!(after["setup_completed"], true);
    assert_eq!(after["user_count"], 1);

    // /api/auth/me and login report role / is_admin.
    let (status, me) = get_json(app, "/api/auth/me", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["email"], ADMIN_EMAIL);
    assert_eq!(me["role"], "admin");
    assert_eq!(me["is_admin"], true);
    assert_eq!(me["disabled"], false);

    let (status, login_body) = login(app, ADMIN_EMAIL, ADMIN_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(login_body["role"], "admin");
    assert_eq!(login_body["is_admin"], true);
    assert_eq!(login_body["email"], ADMIN_EMAIL);

    // Admin is otherwise an ordinary account: normal HTTP + RPC work.
    let (status, _) = get_json(app, "/api/vault", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = get_json(app, "/api/vault/snapshot", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, rpc) = json_request(
        app,
        "POST",
        "/api/web/rpc/account_info",
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rpc["status"], "ok");
    assert_eq!(rpc["data"]["email"], ADMIN_EMAIL);
    assert_eq!(rpc["data"]["role"], "admin");
    assert_eq!(rpc["data"]["is_admin"], true);

    // And admin endpoints are open to the admin token.
    let (status, overview) = get_json(app, "/api/admin/overview", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(overview["total_users"], 1);
    assert_eq!(overview["admin_users"], 1);
}

#[tokio::test]
async fn admin_authorization_and_user_management_with_disabled_revocation() {
    let env = build();
    let app = &env.app;
    let admin_body = setup_admin(&env).await;
    let admin_token = admin_body["tokens"]["access_token"].as_str().unwrap().to_string();
    let admin_id = admin_body["user"]["user_id"].as_str().unwrap().to_string();

    // Ordinary registration stays open by default and reports role "user".
    let user_email = next_email("user");
    let (status, created) = register_user(app, &user_email, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created["role"], "user");
    assert_eq!(created["is_admin"], false);
    let user_id = created["user_id"].as_str().unwrap().to_string();

    let (status, user_login) = login(app, &user_email, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(user_login["role"], "user");
    assert_eq!(user_login["is_admin"], false);
    let user_token = user_login["access_token"].as_str().unwrap().to_string();
    let user_refresh = user_login["refresh_token"].as_str().unwrap().to_string();

    // /api/auth/me for a normal user.
    let (status, me) = get_json(app, "/api/auth/me", Some(&user_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["role"], "user");
    assert_eq!(me["is_admin"], false);

    // Authorization: 401 without token, 403 for a normal account.
    let (status, _) = get_json(app, "/api/admin/users", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, forbidden) = get_json(app, "/api/admin/users", Some(&user_token)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(forbidden["error"], "forbidden");
    let (status, _) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{user_id}"),
        json!({ "disabled": true }),
        Some(&user_token),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = get_json(app, "/api/admin/system", Some(&user_token)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Admin lists users with aggregates and supports filters/search.
    let (status, list) = get_json(app, "/api/admin/users", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["total"], 2);
    let users = list["users"].as_array().unwrap();
    let admin_item = users.iter().find(|u| u["user_id"] == admin_id.as_str()).unwrap();
    assert_eq!(admin_item["role"], "admin");
    assert_eq!(admin_item["is_admin"], true);
    let user_item = users.iter().find(|u| u["user_id"] == user_id.as_str()).unwrap();
    assert_eq!(user_item["role"], "user");
    assert_eq!(user_item["disabled"], false);
    assert_eq!(user_item["enabled"], true);
    assert!(user_item["session_count"].as_i64().unwrap() >= 1);
    assert!(user_item["device_count"].as_i64().unwrap() >= 1);
    assert!(user_item["created_at"].as_i64().unwrap() > 0);
    assert!(user_item["last_active_at"].as_i64().unwrap() > 0);
    for field in ["note_count", "word_count", "storage_bytes", "ai_calls"] {
        assert!(user_item.get(field).is_some(), "missing field {field}");
    }

    let (status, searched) = get_json(
        app,
        &format!("/api/admin/users?search={}", user_email.replace('@', "%40")),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(searched["total"], 1);
    assert_eq!(searched["users"][0]["email"], user_email);

    let (_, admins_only) = get_json(app, "/api/admin/users?role=admin", Some(&admin_token)).await;
    assert_eq!(admins_only["total"], 1);
    assert_eq!(admins_only["users"][0]["email"], ADMIN_EMAIL);
    let (_, enabled_only) = get_json(app, "/api/admin/users?status=enabled", Some(&admin_token)).await;
    assert_eq!(enabled_only["total"], 2);

    // Disabling a user revokes every session/token immediately.
    let (status, patched) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{user_id}"),
        json!({ "disabled": true }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "patch body: {patched}");
    assert_eq!(patched["user"]["disabled"], true);
    assert!(patched["revoked_sessions"].as_i64().unwrap() >= 1);

    // Existing access token no longer works, refresh fails, login is refused.
    let (status, _) = get_json(app, "/api/auth/me", Some(&user_token)).await;
    assert!(
        status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN,
        "disabled token status was {status}"
    );
    let (status, _) = json_request(
        app,
        "POST",
        "/api/auth/refresh",
        json!({ "refresh_token": user_refresh }),
        None,
    )
    .await;
    assert!(status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN);
    let (status, login_disabled) = login(app, &user_email, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(login_disabled["error"], "account_disabled");

    // Listing shows the disabled filter.
    let (_, disabled_only) = get_json(app, "/api/admin/users?status=disabled", Some(&admin_token)).await;
    assert_eq!(disabled_only["total"], 1);
    assert_eq!(disabled_only["users"][0]["user_id"], user_id.as_str());

    // Re-enable and log in again.
    let (status, _) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{user_id}"),
        json!({ "disabled": false }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, user_login2) = login(app, &user_email, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::OK);
    let user_token2 = user_login2["access_token"].as_str().unwrap().to_string();

    // Promote → the account can use the admin APIs; demote → 403 again.
    let (status, promoted) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{user_id}"),
        json!({ "role": "admin" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(promoted["user"]["role"], "admin");
    assert_eq!(promoted["user"]["is_admin"], true);
    let (status, _) = get_json(app, "/api/admin/overview", Some(&user_token2)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, demoted) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{user_id}"),
        json!({ "role": "user" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(demoted["user"]["role"], "user");
    let (status, _) = get_json(app, "/api/admin/overview", Some(&user_token2)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Self-demotion / self-disable / self-delete are refused.
    let (status, self_demote) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{admin_id}"),
        json!({ "role": "user" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(self_demote["error"], "cannot_modify_self");
    let (status, _self_disable) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{admin_id}"),
        json!({ "disabled": true }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = json_request(
        app,
        "DELETE",
        &format!("/api/admin/users/{admin_id}"),
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // Reset password: old password fails, new password works, sessions revoked.
    let (status, reset) = json_request(
        app,
        "POST",
        &format!("/api/admin/users/{user_id}/reset-password"),
        json!({ "new_password": "Brand-New-Password-99!" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "reset body: {reset}");
    assert!(reset["revoked_sessions"].as_i64().unwrap() >= 1);
    let (status, _) = get_json(app, "/api/auth/me", Some(&user_token2)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = login(app, &user_email, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = login(app, &user_email, "Brand-New-Password-99!").await;
    assert_eq!(status, StatusCode::OK);
    // Weak reset passwords are rejected.
    let (status, _) = json_request(
        app,
        "POST",
        &format!("/api/admin/users/{user_id}/reset-password"),
        json!({ "new_password": "short" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Failed login is recorded in the activity log.
    let _ = login(app, &user_email, "wrong-password-123").await;
    let (status, activity) = get_json(
        app,
        "/api/admin/activity?kind=login_failed",
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(activity["total"].as_i64().unwrap() >= 1);
    assert_eq!(activity["events"][0]["kind"], "login_failed");
    assert_eq!(activity["events"][0]["actor"], user_email);
    let (_, all_activity) = get_json(app, "/api/admin/activity?limit=100", Some(&admin_token)).await;
    let kinds: Vec<String> = all_activity["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["kind"].as_str().unwrap_or("").to_string())
        .collect();
    for expected in ["setup", "register", "login", "admin_user_update", "admin_user_reset_password"] {
        assert!(kinds.iter().any(|kind| kind == expected), "activity missing {expected}: {kinds:?}");
    }

    // Delete the account: gone from the database and cannot log in.
    let (status, deleted) = json_request(
        app,
        "DELETE",
        &format!("/api/admin/users/{user_id}"),
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "delete body: {deleted}");
    assert_eq!(deleted["ok"], true);
    let (status, _) = get_json(app, &format!("/api/admin/users/{user_id}"), Some(&admin_token)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = login(app, &user_email, "Brand-New-Password-99!").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (_, list_after) = get_json(app, "/api/admin/users", Some(&admin_token)).await;
    assert_eq!(list_after["total"], 1);
}

#[tokio::test]
async fn registration_modes_invite_and_email_code_with_fake_smtp() {
    let env = build();
    let app = &env.app;
    let admin_body = setup_admin(&env).await;
    let admin_token = admin_body["tokens"]["access_token"].as_str().unwrap().to_string();

    // --- invite mode -------------------------------------------------------
    let (status, reg) = json_request(
        app,
        "PUT",
        "/api/admin/registration",
        json!({ "registration_mode": "invite" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "registration update: {reg}");
    assert_eq!(reg["registration_mode"], "invite");
    assert_eq!(reg["registration_modes"].as_array().unwrap().len(), 3);
    let (_, current) = get_json(app, "/api/admin/registration", Some(&admin_token)).await;
    assert_eq!(current["registration_mode"], "invite");

    // Direct registration is now refused with clear errors.
    let email1 = next_email("invite");
    let (status, body) = register_user(app, &email1, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invite_required");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email1, "password": USER_PASSWORD, "invite_code": "NOPE-NOPE" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_invite");

    // Create an invite (single use), register with it, then it is exhausted.
    let (status, created) = json_request(
        app,
        "POST",
        "/api/admin/invites",
        json!({ "max_uses": 1, "expires_in_hours": 24, "note": "给同事" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite create: {created}");
    let invite = created["invite"]["code"].as_str().unwrap().to_string();
    assert!(invite.len() >= 8);
    assert_eq!(created["invite"]["status"], "active");
    assert_eq!(created["invite"]["max_uses"], 1);
    assert!(created["invite"]["expires_at"].as_i64().unwrap() > 0);

    let (status, registered) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email1, "password": USER_PASSWORD, "invite_code": invite.to_lowercase() }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite register: {registered}");
    assert_eq!(registered["role"], "user");

    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": next_email("invite"), "password": USER_PASSWORD, "invite_code": invite }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_invite");

    let (status, listed) = get_json(app, "/api/admin/invites", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    let listed_invite = listed["invites"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["code"] == invite.as_str())
        .unwrap();
    assert_eq!(listed_invite["uses"], 1);
    assert_eq!(listed_invite["status"], "exhausted");
    assert_eq!(listed_invite["remaining_uses"], 0);

    // Custom code, revoke, then registration is refused.
    let (status, custom) = json_request(
        app,
        "POST",
        "/api/admin/invites",
        json!({ "code": "team-2026", "max_uses": 0, "expires_in_days": 7 }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(custom["invite"]["code"], "TEAM-2026");
    assert_eq!(custom["invite"]["unlimited"], true);
    let (status, duplicate) = json_request(
        app,
        "POST",
        "/api/admin/invites",
        json!({ "code": "TEAM-2026" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(duplicate["error"], "invite_exists");

    let (status, revoked) = json_request(
        app,
        "DELETE",
        "/api/admin/invites/TEAM-2026",
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked["revoked"], true);
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": next_email("invite"), "password": USER_PASSWORD, "invite_code": "TEAM-2026" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_invite");

    // --- email_code mode ---------------------------------------------------
    // Enabling email_code without SMTP is rejected clearly.
    let (status, body) = json_request(
        app,
        "PUT",
        "/api/admin/registration",
        json!({ "registration_mode": "email_code" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "smtp_not_configured");
    let (_, still_invite) = get_json(app, "/api/admin/registration", Some(&admin_token)).await;
    assert_eq!(still_invite["registration_mode"], "invite");

    // Invalid SMTP config is rejected.
    let (status, body) = json_request(
        app,
        "PUT",
        "/api/admin/settings",
        json!({
            "smtp": {
                "host": "smtp.example.com",
                "port": 587,
                "username": "mailer@example.com",
                "password": "s3cret-smtp-pass",
                "from": "not-an-email",
                "starttls": true
            }
        }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_smtp");

    // Save SMTP + switch to email_code in one request.
    let (status, updated) = json_request(
        app,
        "PUT",
        "/api/admin/registration",
        json!({
            "registration_mode": "email_code",
            "smtp": {
                "host": "smtp.example.com",
                "port": 587,
                "username": "mailer@example.com",
                "password": "s3cret-smtp-pass",
                "from": "mailer@example.com",
                "secure": false,
                "starttls": true
            }
        }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "update: {updated}");
    assert_eq!(updated["registration_mode"], "email_code");
    assert_eq!(updated["smtp_configured"], true);
    assert_eq!(updated["smtp"]["password_set"], true);
    let serialized = updated.to_string();
    assert!(!serialized.contains("s3cret-smtp-pass"), "password leaked: {serialized}");

    let (_, settings) = get_json(app, "/api/admin/settings", Some(&admin_token)).await;
    assert_eq!(settings["registration_mode"], "email_code");
    assert_eq!(settings["smtp"]["host"], "smtp.example.com");
    assert_eq!(settings["smtp"]["port"], 587);
    assert_eq!(settings["smtp"]["starttls"], true);
    assert_eq!(settings["smtp"]["secure"], false);
    assert!(!settings.to_string().contains("s3cret-smtp-pass"));

    // Request a code: the fake mailer receives it with the stored config.
    let email2 = next_email("emailcode");
    let (status, sent) = json_request(
        app,
        "POST",
        "/api/auth/email-code",
        json!({ "email": email2 }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "send code: {sent}");
    assert_eq!(sent["sent"], true);
    assert_eq!(sent["expires_in"], 600);
    let messages = env.mailer.messages();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].1.to, email2);
    assert_eq!(messages[0].0.host, "smtp.example.com");
    assert_eq!(messages[0].0.password, "s3cret-smtp-pass");
    let code = extract_six_digit_code(&messages[0].1.body_text);
    assert_eq!(code.len(), 6);

    // Cooldown prevents immediate resend for the same address.
    let (status, cooldown) = json_request(
        app,
        "POST",
        "/api/auth/email-code",
        json!({ "email": email2 }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(cooldown["error"], "code_cooldown");

    // Registration requires a code; wrong code is rejected.
    let (status, body) = register_user(app, &email2, USER_PASSWORD).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "email_code_required");
    let wrong = if code == "000000" { "111111" } else { "000000" };
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email2, "password": USER_PASSWORD, "email_code": wrong }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_email_code");

    // Correct code registers and is consumed (single use).
    let (status, registered) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email2, "password": USER_PASSWORD, "email_code": code }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register with code: {registered}");
    assert_eq!(registered["role"], "user");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": next_email("emailcode"), "password": USER_PASSWORD, "email_code": code }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "invalid_email_code");

    // SMTP test endpoint sends a message with the stored config; failures
    // surface clearly.
    let (status, tested) = json_request(
        app,
        "POST",
        "/api/admin/smtp/test",
        json!({ "to": "dest@example.com" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "smtp test: {tested}");
    assert_eq!(tested["ok"], true);
    assert_eq!(tested["to"], "dest@example.com");
    let messages = env.mailer.messages();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1].1.to, "dest@example.com");
    assert!(messages[1].1.subject.contains("SMTP"));

    env.mailer.set_fail(true);
    let (status, failed) = json_request(
        app,
        "POST",
        "/api/admin/smtp/test",
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(failed["error"], "smtp_error");
    assert!(failed["message"].as_str().unwrap().contains("模拟 SMTP 发送失败"));

    // A failing send for email-code returns a clear SMTP error and releases
    // the pending code so the admin can fix SMTP and retry.
    let email3 = next_email("emailcodefail");
    let (status, failed) = json_request(
        app,
        "POST",
        "/api/auth/email-code",
        json!({ "email": email3 }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(failed["error"], "smtp_error");
    env.mailer.set_fail(false);
    let (status, _) = json_request(
        app,
        "POST",
        "/api/auth/email-code",
        json!({ "email": email3 }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "retry after failure should not be blocked by cooldown");
}

#[tokio::test]
async fn smtp_settings_are_masked_merged_and_testable_only_by_admin() {
    let env = build();
    let app = &env.app;
    let admin_body = setup_admin(&env).await;
    let admin_token = admin_body["tokens"]["access_token"].as_str().unwrap().to_string();

    // smtp_test without any config → 400 smtp_not_configured.
    let (status, body) = json_request(
        app,
        "POST",
        "/api/admin/smtp/test",
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "smtp_not_configured");

    // Save SMTP settings.
    let (status, saved) = json_request(
        app,
        "PUT",
        "/api/admin/settings",
        json!({
            "smtp": {
                "host": "smtp.example.org",
                "port": 465,
                "username": "robot@example.org",
                "password": "very-secret-password",
                "from": "Z-Notes <robot@example.org>",
                "secure": true,
                "starttls": true
            }
        }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "save smtp: {saved}");
    // secure=true wins over starttls.
    assert_eq!(saved["smtp"]["secure"], true);
    assert_eq!(saved["smtp"]["starttls"], false);
    assert_eq!(saved["smtp"]["password_set"], true);
    assert_eq!(saved["smtp"]["configured"], true);
    assert!(!saved.to_string().contains("very-secret-password"));
    let (_, fetched) = get_json(app, "/api/admin/settings", Some(&admin_token)).await;
    assert!(!fetched.to_string().contains("very-secret-password"));

    // Updating other fields with an empty password keeps the stored password.
    let (status, kept) = json_request(
        app,
        "PUT",
        "/api/admin/settings",
        json!({
            "smtp": {
                "host": "smtp2.example.org",
                "password": "",
                "secure": false,
                "starttls": true
            }
        }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(kept["smtp"]["host"], "smtp2.example.org");
    assert_eq!(kept["smtp"]["password_set"], true);
    assert_eq!(kept["smtp"]["port"], 465, "stored port kept when omitted");

    // Sending a test mail uses the merged settings incl. the kept password.
    let (status, tested) = json_request(
        app,
        "POST",
        "/api/admin/smtp/test",
        json!({ "to": "someone@example.org" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "test mail: {tested}");
    let messages = env.mailer.messages();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].0.host, "smtp2.example.org");
    assert_eq!(messages[0].0.password, "very-secret-password");
    assert!(messages[0].0.starttls);

    // Test endpoint accepts a one-off override merged with stored settings.
    let (status, _tested) = json_request(
        app,
        "POST",
        "/api/admin/smtp/test",
        json!({ "smtp": { "host": "override.example.org" } }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let messages = env.mailer.messages();
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[1].0.host, "override.example.org");
    assert_eq!(messages[1].0.password, "very-secret-password");
    // Override does not persist.
    let (_, fetched) = get_json(app, "/api/admin/settings", Some(&admin_token)).await;
    assert_eq!(fetched["smtp"]["host"], "smtp2.example.org");

    // Clearing the password removes it (not returned, not sent).
    let (status, cleared) = json_request(
        app,
        "PUT",
        "/api/admin/settings",
        json!({ "smtp": { "clear_password": true } }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["smtp"]["password_set"], false);
    assert_eq!(cleared["smtp"]["password_masked"], "");

    // A normal user cannot reach admin SMTP/test endpoints.
    let email = next_email("smtpuser");
    let _ = register_user(app, &email, USER_PASSWORD).await;
    let (_, user_login) = login(app, &email, USER_PASSWORD).await;
    let user_token = user_login["access_token"].as_str().unwrap().to_string();
    let (status, _) = json_request(
        app,
        "POST",
        "/api/admin/smtp/test",
        json!({}),
        Some(&user_token),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = json_request(app, "PUT", "/api/admin/settings", json!({}), Some(&user_token)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn overview_counts_traffic_sync_words_and_system_metrics_have_charts() {
    let env = build();
    let app = &env.app;
    let admin_body = setup_admin(&env).await;
    let admin_token = admin_body["tokens"]["access_token"].as_str().unwrap().to_string();

    let email = next_email("stats");
    let _ = register_user(app, &email, USER_PASSWORD).await;
    let (_, user_login) = login(app, &email, USER_PASSWORD).await;
    let user_token = user_login["access_token"].as_str().unwrap().to_string();
    let user_id = user_login["user_id"].as_str().unwrap().to_string();

    // Snapshot with a known note body: non-whitespace characters = 9.
    let snapshot = json!({
        "version": 0,
        "folders": [{ "uid": "f1", "parent_uid": null, "title": "工作", "sort": 0 }],
        "notes": [{
            "uid": "n1",
            "parent_uid": "f1",
            "title": "统计测试",
            "note_type": "text",
            "sort": 0,
            "markdown": "你好 世界 hello",
            "tags": ["测试"],
            "attributes": {}
        }]
    });
    let (status, snap_body) = json_request(
        app,
        "PUT",
        "/api/vault/snapshot",
        snapshot,
        Some(&user_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "snapshot: {snap_body}");

    // Attachment upload + download with known byte sizes.
    let attachment_bytes = b"0123456789abcdefghijklmnopqrstuvwxyz-ATTACHMENT-BYTES".to_vec();
    let (status, uploaded) = put_bytes(
        app,
        "/api/vault/attachments/stats-test.txt?note_uid=n1",
        Some(&user_token),
        Some("text/plain"),
        attachment_bytes.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "upload: {uploaded}");
    let (status, downloaded) = get_raw(app, "/api/vault/attachments/stats-test.txt", Some(&user_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(downloaded.len(), attachment_bytes.len());

    // 24h overview.
    let (status, overview) = get_json(app, "/api/admin/overview?range=24h", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK, "overview: {overview}");
    assert_eq!(overview["range"], "24h");
    assert!(overview["today_words"].as_u64().unwrap() >= 9, "today_words: {overview}");
    assert!(overview["total_words"].as_u64().unwrap() >= 9);
    assert!(overview["today_notes_updated"].as_u64().unwrap() >= 1);
    assert!(overview["total_notes"].as_u64().unwrap() >= 1);
    assert!(overview["total_folders"].as_u64().unwrap() >= 1);
    assert!(overview["today_upload_bytes"].as_u64().unwrap() >= attachment_bytes.len() as u64);
    assert!(overview["today_download_bytes"].as_u64().unwrap() >= attachment_bytes.len() as u64);
    assert!(overview["today_sync_ops"].as_u64().unwrap() >= 1);
    assert!(overview["today_requests"].as_u64().unwrap() >= 5);
    assert_eq!(overview["total_users"], 2);
    assert_eq!(overview["admin_users"], 1);
    assert!(overview["cpu_percent"].as_f64().unwrap() >= 0.0);
    assert!(overview["process_memory_bytes"].as_u64().unwrap() > 0);
    assert!(overview["system_mem_total_bytes"].as_u64().unwrap() > 0);
    assert!(overview["system_mem_used_bytes"].as_u64().unwrap() > 0);
    assert!(overview["online_sessions"].as_i64().unwrap() >= 2);
    assert!(overview["db_bytes"].as_i64().unwrap() > 0);
    assert!(overview["attachment_count"].as_i64().unwrap() >= 1);
    assert!(overview["attachment_storage_bytes"].as_i64().unwrap() >= attachment_bytes.len() as i64);
    let series = overview["series"].as_array().unwrap();
    assert_eq!(series.len(), 24);
    for item in series {
        let bucket = item["bucket"].as_str().unwrap();
        assert!(bucket.ends_with(":00Z"), "hourly bucket: {bucket}");
        for field in ["upload_bytes", "download_bytes", "requests", "errors", "sync_ops", "ai_calls", "ai_tokens"] {
            assert!(item.get(field).is_some(), "series missing {field}");
        }
    }
    let sum_uploads: u64 = series.iter().map(|item| item["upload_bytes"].as_u64().unwrap()).sum();
    assert!(sum_uploads >= attachment_bytes.len() as u64);
    let top_users = overview["top_users"].as_array().unwrap();
    assert!(top_users.iter().any(|user| user["email"] == email));
    assert!(top_users.iter().any(|user| user["user_id"] == user_id.as_str()));
    assert!(overview["range_totals"]["requests"].as_u64().unwrap() >= 1);
    assert!(!overview["recent_activity"].as_array().unwrap().is_empty());

    // 7d overview returns 7 daily buckets.
    let (status, week) = get_json(app, "/api/admin/overview?range=7d", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(week["range"], "7d");
    let series = week["series"].as_array().unwrap();
    assert_eq!(series.len(), 7);
    for item in series {
        let bucket = item["bucket"].as_str().unwrap();
        assert_eq!(bucket.len(), 10, "daily bucket should be YYYY-MM-DD: {bucket}");
    }
    assert!(week["range_totals"]["upload_bytes"].as_u64().unwrap() >= attachment_bytes.len() as u64);

    // User list reports the same note / word / storage aggregates.
    let (_, users) = get_json(app, "/api/admin/users", Some(&admin_token)).await;
    let item = users["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|user| user["user_id"] == user_id.as_str())
        .unwrap();
    assert_eq!(item["note_count"], 1);
    assert!(item["word_count"].as_u64().unwrap() >= 9);
    assert!(item["storage_bytes"].as_u64().unwrap() >= attachment_bytes.len() as u64);
    assert_eq!(item["folder_count"], 1);

    // System monitoring: shape + sane values + series array.
    let (status, system) = get_json(app, "/api/admin/system", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK, "system: {system}");
    assert!(system["uptime_seconds"].as_i64().unwrap() >= 0);
    let current = &system["current"];
    let cpu = current["cpu_percent"].as_f64().unwrap();
    assert!((0.0..=100.0).contains(&cpu), "cpu out of range: {cpu}");
    let proc_cpu = current["process_cpu_percent"].as_f64().unwrap();
    assert!((0.0..=100.0).contains(&proc_cpu));
    assert!(current["process_rss_bytes"].as_u64().unwrap() > 0);
    assert!(current["system_mem_total_bytes"].as_u64().unwrap() > 0);
    assert!(current["system_mem_used_bytes"].as_u64().unwrap() > 0);
    assert!(current["system_mem_percent"].as_f64().unwrap() > 0.0);
    assert!(current["process_uptime_seconds"].as_i64().unwrap() >= 0);
    assert!(current["db_bytes"].as_i64().unwrap() > 0);
    assert_eq!(system["platform"]["os"], std::env::consts::OS);
    assert!(system["platform"]["cpu_count"].as_u64().unwrap() >= 1);
    assert!(system["series"].is_array());
    assert_eq!(system["series_interval_seconds"], 5);
    assert_eq!(system["os"], std::env::consts::OS);
    assert!(system["cpu_cores"].as_u64().unwrap() >= 1);
    assert!(!system["hostname"].as_str().unwrap().is_empty());
    assert!(system["active_connections"].as_i64().unwrap() >= 2);
}

#[tokio::test]
async fn attachment_countdown_lists_unreferenced_items_and_cleanup_honours_force() {
    let env = build();
    let app = &env.app;
    let admin_body = setup_admin(&env).await;
    let admin_token = admin_body["tokens"]["access_token"].as_str().unwrap().to_string();

    let email = next_email("attach");
    let _ = register_user(app, &email, USER_PASSWORD).await;
    let (_, user_login) = login(app, &email, USER_PASSWORD).await;
    let user_token = user_login["access_token"].as_str().unwrap().to_string();

    let payload = b"attachment-payload-for-retention-test".to_vec();
    let (status, uploaded) = put_bytes(
        app,
        "/api/vault/attachments/retention.png?note_uid=n1",
        Some(&user_token),
        Some("image/png"),
        payload.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "upload: {uploaded}");

    // Reference the attachment from the note snapshot.
    let (status, _) = json_request(
        app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [],
            "notes": [{ "uid": "n1", "parent_uid": null, "title": "带图", "markdown": "![pic](assets/retention.png)" }]
        }),
        Some(&user_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, listed) = get_json(app, "/api/admin/attachments", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK, "attachments: {listed}");
    assert_eq!(listed["retention_days"], 30);
    assert_eq!(listed["summary"]["total_attachments"], 1);
    assert_eq!(listed["summary"]["referenced_attachments"], 1);
    assert_eq!(listed["summary"]["unreferenced_attachments"], 0);
    assert!(listed["attachments"].as_array().unwrap().is_empty());
    assert!(listed["summary"]["blob_bytes"].as_i64().unwrap() >= payload.len() as i64);

    // Remove the reference → the 30-day countdown starts.
    let (status, _) = json_request(
        app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 1,
            "folders": [],
            "notes": [{ "uid": "n1", "parent_uid": null, "title": "带图", "markdown": "图片被删除了" }]
        }),
        Some(&user_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, listed) = get_json(app, "/api/admin/attachments", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK, "attachments after unref: {listed}");
    assert_eq!(listed["summary"]["referenced_attachments"], 0);
    assert_eq!(listed["summary"]["unreferenced_attachments"], 1);
    let items = listed["attachments"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    let item = &items[0];
    assert_eq!(item["user_id"], user_login["user_id"]);
    assert_eq!(item["email"], email);
    assert_eq!(item["name"], "retention.png");
    assert_eq!(item["size"], payload.len() as i64);
    let remaining_days = item["remaining_days"].as_f64().unwrap();
    assert!(
        (29.9..=30.0).contains(&remaining_days),
        "remaining_days should be ~30: {remaining_days}"
    );
    let delete_at = item["delete_at"].as_i64().unwrap();
    let unreferenced_since = item["unreferenced_since"].as_i64().unwrap();
    assert_eq!(delete_at - unreferenced_since, 30 * 86_400);

    // Normal cleanup only removes entries past the retention window: nothing.
    let (status, cleaned) = json_request(
        app,
        "POST",
        "/api/admin/attachments/cleanup",
        json!({}),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "cleanup: {cleaned}");
    assert_eq!(cleaned["forced"], false);
    assert_eq!(cleaned["removed_attachments"], 0);
    assert_eq!(cleaned["removed_blobs"], 0);

    // Forced cleanup removes the unreferenced attachment and its global blob.
    let (status, cleaned) = json_request(
        app,
        "POST",
        "/api/admin/attachments/cleanup",
        json!({ "force": true }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "forced cleanup: {cleaned}");
    assert_eq!(cleaned["forced"], true);
    assert_eq!(cleaned["removed_attachments"], 1);
    assert_eq!(cleaned["removed_blobs"], 1);
    assert!(cleaned["reclaimed_bytes"].as_i64().unwrap() >= payload.len() as i64);

    let (_, after) = get_json(app, "/api/admin/attachments", Some(&admin_token)).await;
    assert_eq!(after["summary"]["total_attachments"], 0);
    assert_eq!(after["summary"]["blob_count"], 0);
    assert!(after["attachments"].as_array().unwrap().is_empty());
    // The attachment is really gone for the owner too.
    let (status, _) = get_raw(app, "/api/vault/attachments/retention.png", Some(&user_token)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Activity log recorded the admin cleanup action.
    let (_, activity) = get_json(
        app,
        "/api/admin/activity?kind=admin_attachment_cleanup",
        Some(&admin_token),
    )
    .await;
    assert!(activity["total"].as_i64().unwrap() >= 2);

    // Maintenance endpoint runs safe database maintenance actions.
    let (status, maintained) = json_request(
        app,
        "POST",
        "/api/admin/maintenance",
        json!({ "action": "optimize" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "maintenance: {maintained}");
    assert_eq!(maintained["ok"], true);
    assert_eq!(maintained["action"], "optimize");
    assert!(maintained["db_bytes"].as_i64().unwrap() > 0);
    let (status, bad) = json_request(
        app,
        "POST",
        "/api/admin/maintenance",
        json!({ "action": "drop_everything" }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad["error"], "invalid_action");
    let (status, _) = json_request(
        app,
        "POST",
        "/api/admin/maintenance",
        json!({ "action": "optimize" }),
        Some(&user_token),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn admin_token_works_on_normal_apis_and_disable_closes_live_vault_socket() {
    let env = build();
    let app = &env.app;
    let admin_body = setup_admin(&env).await;
    let admin_token = admin_body["tokens"]["access_token"].as_str().unwrap().to_string();

    // Spin up a real TCP server for WebSocket checks.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve_app = env.app.clone();
    tokio::spawn(async move {
        axum::serve(listener, serve_app).await.unwrap();
    });

    // Admin connects to the normal vault realtime socket like any user.
    let url = format!("ws://{addr}/api/web/vault?token={admin_token}");
    let (mut admin_ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(5), admin_ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let text = first.into_text().unwrap();
    assert!(text.contains("\"type\":\"snapshot\""), "admin snapshot frame: {text}");

    // Prepare a normal user and connect their vault socket.
    let email = next_email("liveuser");
    let (_, created) = register_user(app, &email, USER_PASSWORD).await;
    let user_id = created["user_id"].as_str().unwrap().to_string();
    let (_, user_login) = login(app, &email, USER_PASSWORD).await;
    let user_token = user_login["access_token"].as_str().unwrap().to_string();
    let url = format!("ws://{addr}/api/web/vault?token={user_token}");
    let (mut user_ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let first = tokio::time::timeout(Duration::from_secs(5), user_ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(first.into_text().unwrap().contains("\"type\":\"snapshot\""));

    // Disabling the user revokes the session and closes their live socket.
    let (status, patched) = json_request(
        app,
        "PATCH",
        &format!("/api/admin/users/{user_id}"),
        json!({ "disabled": true }),
        Some(&admin_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "disable: {patched}");
    assert!(patched["revoked_sessions"].as_i64().unwrap() >= 1);

    let mut saw_close_or_error = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, user_ws.next()).await {
            Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text)))) => {
                if text.contains("session_revoked") || text.contains("account_disabled") {
                    saw_close_or_error = true;
                    break;
                }
            }
            Ok(Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_)))) | Ok(None) => {
                saw_close_or_error = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    assert!(saw_close_or_error, "disabled user's live socket should be closed");

    // Admin socket is unaffected and the admin token can still use REST.
    let (status, _) = get_json(app, "/api/vault/snapshot", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = get_json(app, "/api/admin/overview", Some(&admin_token)).await;
    assert_eq!(status, StatusCode::OK);
    let _ = admin_ws.close(None).await;
}

#[tokio::test]
async fn setup_smtp_test_is_only_available_before_setup_and_uses_body_config() {
    let env = build();
    let app = &env.app;

    // Missing config → clear validation error, no mail sent.
    let (status, body) = json_request(
        app,
        "POST",
        "/api/setup/smtp/test",
        json!({ "to": "dest@example.com" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"], "smtp_not_configured");

    let (status, tested) = json_request(
        app,
        "POST",
        "/api/setup/smtp/test",
        json!({
            "to": "dest@example.com",
            "smtp": {
                "host": "smtp.setup.example.com",
                "port": 587,
                "username": "setup@example.com",
                "password": "setup-smtp-password",
                "from": "setup@example.com",
                "secure": false,
                "starttls": true
            }
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "setup smtp test: {tested}");
    assert_eq!(tested["ok"], true);
    let messages = env.mailer.messages();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].1.to, "dest@example.com");
    assert_eq!(messages[0].0.host, "smtp.setup.example.com");
    assert_eq!(messages[0].0.password, "setup-smtp-password");
    assert!(messages[0].0.starttls);

    // Once setup is complete the unauthenticated endpoint is closed.
    let _ = setup_admin(&env).await;
    let (status, body) = json_request(
        app,
        "POST",
        "/api/setup/smtp/test",
        json!({ "to": "dest@example.com" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "setup_already_completed");
}

#[tokio::test]
async fn setup_admin_with_invite_mode_can_configure_everything_in_one_step() {
    let env = build();
    let app = &env.app;
    let (status, body) = json_request(
        app,
        "POST",
        "/api/setup/complete",
        json!({
            "admin_email": "root@example.com",
            "admin_password": ADMIN_PASSWORD,
            "registration_mode": "invite"
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "setup: {body}");
    assert_eq!(body["registration_mode"], "invite");
    assert_eq!(body["smtp_configured"], false);
    let token = body["tokens"]["access_token"].as_str().unwrap().to_string();

    let (_, status) = get_json(app, "/api/setup/status", None).await;
    assert_eq!(status["needs_setup"], false);
    assert_eq!(status["registration_mode"], "invite");

    // Invite mode is enforced right away.
    let (status, response) = register_user(app, &next_email("blocked"), USER_PASSWORD).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(response["error"], "invite_required");

    // The admin can create an invite with the returned token immediately.
    let (status, created) = json_request(
        app,
        "POST",
        "/api/admin/invites",
        json!({}),
        Some(&token),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invite: {created}");
    assert_eq!(created["invite"]["max_uses"], 1);
    let code = created["invite"]["code"].as_str().unwrap().to_string();
    let (status, registered) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": next_email("invited"), "password": USER_PASSWORD, "invite_code": code }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "invited register: {registered}");
}
