//! End-to-end tests for account registration, login, refresh rotation, reuse
//! detection, logout, device management and rate limiting.
//!
//! Each request is tagged with a unique `X-Forwarded-For` so the per-IP auth
//! rate limiter never interferes with the flows under test, except for the
//! dedicated rate-limit test which pins one address.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

use znotes_server::store::Store;
use znotes_server::{router, AppState};

fn app() -> Router {
    let store = Arc::new(Store::open_in_memory().unwrap());
    router(Arc::new(AppState::new(store, None, 8 * 1024 * 1024)))
}

/// A fresh, unique client address for one request.
fn unique_ip() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("10.{}.{}.{}", (n / 65536) % 256, (n / 256) % 256, n % 256)
}

async fn send(
    app: &Router,
    method: &str,
    uri: &str,
    ip: &str,
    bearer: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-forwarded-for", ip);
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let body = match body {
        Some(value) => {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&value).unwrap())
        }
        None => Body::empty(),
    };
    let response = app.clone().oneshot(builder.body(body).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    };
    (status, value)
}

async fn post(app: &Router, uri: &str, ip: &str, bearer: Option<&str>, body: Value) -> (StatusCode, Value) {
    send(app, "POST", uri, ip, bearer, Some(body)).await
}

async fn get(app: &Router, uri: &str, ip: &str, bearer: Option<&str>) -> (StatusCode, Value) {
    send(app, "GET", uri, ip, bearer, None).await
}

async fn register_and_login(app: &Router, email: &str, password: &str, device: &str) -> Value {
    let (status, _) = post(
        app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": email, "password": password }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register should succeed");

    let (status, body) = post(
        app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({
            "email": email,
            "password": password,
            "device_id": device,
            "device_name": "Test Device",
            "platform": "linux"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login should succeed: {body}");
    body
}

#[tokio::test]
async fn register_login_refresh_logout_flow() {
    let app = app();
    let tokens = register_and_login(&app, "alice@example.com", "correct horse battery", "device-a").await;
    let access = tokens["access_token"].as_str().unwrap().to_string();
    let refresh = tokens["refresh_token"].as_str().unwrap().to_string();
    assert!(access.starts_with("za1."), "access token prefix: {access}");
    assert!(refresh.starts_with("zr1."), "refresh token prefix: {refresh}");
    assert_eq!(tokens["token_type"], "Bearer");
    assert_eq!(tokens["expires_in"], 900);

    // Device list shows the logged-in device and never the raw IP.
    let (status, list) = get(&app, "/api/devices", &unique_ip(), Some(&access)).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let devices = list["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["device_id"], "device-a");
    assert_eq!(devices[0]["current"], true);
    assert!(devices[0]["ip_digest"].is_string());
    assert_ne!(devices[0]["ip_digest"], Value::String("127.0.0.1".to_string()));

    // Refresh rotates the pair.
    let (status, rotated) = post(
        &app,
        "/api/auth/refresh",
        &unique_ip(),
        None,
        json!({ "refresh_token": refresh }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rotated}");
    let access2 = rotated["access_token"].as_str().unwrap().to_string();
    assert_ne!(access, access2);

    // Logout revokes the current session.
    let (status, _) = post(&app, "/api/auth/logout", &unique_ip(), Some(&access2), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, _) = get(&app, "/api/devices", &unique_ip(), Some(&access2)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "token must be dead after logout");
}

#[tokio::test]
async fn wrong_password_and_unknown_email_are_indistinguishable() {
    let app = app();
    let (status, _) = post(
        &app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": "bob@example.com", "password": "correct horse battery" }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status_wrong, body_wrong) = post(
        &app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({ "email": "bob@example.com", "password": "wrong password", "device_id": "d1" }),
    )
    .await;
    let (status_unknown, body_unknown) = post(
        &app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({ "email": "nobody@example.com", "password": "whatever password", "device_id": "d2" }),
    )
    .await;

    assert_eq!(status_wrong, StatusCode::UNAUTHORIZED);
    assert_eq!(status_unknown, StatusCode::UNAUTHORIZED);
    assert_eq!(body_wrong["error"], "invalid_credentials");
    assert_eq!(body_wrong["error"], body_unknown["error"]);
    assert_eq!(body_wrong["message"], body_unknown["message"]);
}

#[tokio::test]
async fn duplicate_email_is_rejected() {
    let app = app();
    let (status, _) = post(
        &app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": "carol@example.com", "password": "correct horse battery" }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let (status, body) = post(
        &app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": "carol@example.com", "password": "another good password" }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "email_taken");
}

#[tokio::test]
async fn weak_passwords_are_rejected() {
    let app = app();
    for password in ["short", "password", "aaaaaaaa"] {
        let (status, body) = post(
            &app,
            "/api/auth/register",
            &unique_ip(),
            None,
            json!({ "email": "dave@example.com", "password": password }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "password `{password}`: {body}");
        assert_eq!(body["error"], "weak_password");
    }
}

#[tokio::test]
async fn refresh_token_reuse_revokes_the_device() {
    let app = app();
    let tokens = register_and_login(&app, "erin@example.com", "correct horse battery", "device-e").await;
    let refresh0 = tokens["refresh_token"].as_str().unwrap().to_string();

    let (status, rotated) = post(
        &app,
        "/api/auth/refresh",
        &unique_ip(),
        None,
        json!({ "refresh_token": refresh0.clone() }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{rotated}");
    let access1 = rotated["access_token"].as_str().unwrap().to_string();

    // Presenting the already-used refresh token again is treated as theft.
    let (status, body) = post(
        &app,
        "/api/auth/refresh",
        &unique_ip(),
        None,
        json!({ "refresh_token": refresh0 }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "token_reuse");

    // The whole device is revoked, so the access token minted during rotation
    // no longer works either.
    let (status, _) = get(&app, "/api/devices", &unique_ip(), Some(&access1)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "device sessions must be revoked after reuse");
}

#[tokio::test]
async fn revoking_a_device_kills_its_tokens_only() {
    let app = app();
    let tokens_a = register_and_login(&app, "frank@example.com", "correct horse battery", "device-a").await;
    let access_a = tokens_a["access_token"].as_str().unwrap().to_string();

    let (status, tokens_b) = post(
        &app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({
            "email": "frank@example.com",
            "password": "correct horse battery",
            "device_id": "device-b",
            "device_name": "Second Device",
            "platform": "macos"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let access_b = tokens_b["access_token"].as_str().unwrap().to_string();

    let (status, list) = get(&app, "/api/devices", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["devices"].as_array().unwrap().len(), 2);

    let (status, body) = send(
        &app,
        "DELETE",
        "/api/devices/device-a",
        &unique_ip(),
        Some(&access_b),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(body["revoked_sessions"].as_u64().unwrap() >= 1);

    let (status_a, _) = get(&app, "/api/devices", &unique_ip(), Some(&access_a)).await;
    assert_eq!(status_a, StatusCode::UNAUTHORIZED, "revoked device token must fail");

    let (status_b, _) = get(&app, "/api/devices", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status_b, StatusCode::OK, "other device stays signed in");
}

#[tokio::test]
async fn unauthenticated_requests_are_unauthorized() {
    let app = app();
    let (status, _) = get(&app, "/api/devices", &unique_ip(), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, _) = post(&app, "/api/auth/logout", &unique_ip(), None, Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // A share-looking token is not an access token.
    let (status, _) = get(&app, "/api/devices", &unique_ip(), Some("zs1.deadbeef.cafebabe")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_is_rate_limited_per_ip() {
    let app = app();
    let ip = "203.0.113.7";
    let mut last = StatusCode::OK;
    for attempt in 0..11 {
        let (status, body) = post(
            &app,
            "/api/auth/login",
            ip,
            None,
            json!({ "email": "ghost@example.com", "password": "whatever password", "device_id": "d" }),
        )
        .await;
        if attempt < 10 {
            assert_eq!(status, StatusCode::UNAUTHORIZED, "attempt {attempt}: {body}");
        } else {
            assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "11th attempt should be limited");
            assert_eq!(body["error"], "rate_limited");
        }
        last = status;
    }
    assert_eq!(last, StatusCode::TOO_MANY_REQUESTS);
}
