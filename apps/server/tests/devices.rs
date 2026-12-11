//! End-to-end tests for the signed-in device list (N71 rework).
//!
//! The regression under test: revoking a device only flips the `revoked` flag
//! on its sessions and tokens, so a device registry keyed only on the
//! `devices` table kept listing the kicked device — the settings page showed
//! it again on every refresh and after a restart. The list endpoint must
//! report liveness, not the mere existence of a registry row, and must leave
//! every other device's row untouched.
//!
//! Each request carries a unique `X-Forwarded-For` so the per-IP auth rate
//! limiter never interferes with the flow.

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
    router(Arc::new(
        AppState::new(store, None, 8 * 1024 * 1024).with_trusted_proxy(true),
    ))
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

async fn login(app: &Router, email: &str, password: &str, device: &str, name: &str) -> Value {
    let (status, body) = post(
        app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({
            "email": email,
            "password": password,
            "device_id": device,
            "device_name": name,
            "platform": "linux"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login should succeed: {body}");
    body
}

async fn register(app: &Router, email: &str, password: &str) {
    let (status, _) = post(
        app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": email, "password": password }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register should succeed");
}

fn device<'a>(list: &'a Value, device_id: &str) -> Option<&'a Value> {
    list["devices"]
        .as_array()?
        .iter()
        .find(|row| row["device_id"] == device_id)
}

#[tokio::test]
async fn kicked_device_disappears_from_the_list_and_the_other_device_is_untouched() {
    let app = app();
    let email = "kick@example.com";
    let password = "correct horse battery";
    register(&app, email, password).await;

    let a = login(&app, email, password, "device-a", "Living Room PC").await;
    let access_a = a["access_token"].as_str().unwrap().to_string();
    let refresh_a = a["refresh_token"].as_str().unwrap().to_string();

    let b = login(&app, email, password, "device-b", "Laptop").await;
    let access_b = b["access_token"].as_str().unwrap().to_string();

    // Both devices are live before the kick; B is the caller's own device.
    let (status, before) = get(&app, "/api/devices", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status, StatusCode::OK, "{before}");
    assert_eq!(before["devices"].as_array().unwrap().len(), 2);
    assert_eq!(device(&before, "device-b").unwrap()["current"], true);
    assert_eq!(device(&before, "device-a").unwrap()["current"], false);
    let b_row_before = device(&before, "device-b").unwrap().clone();

    // B kicks A.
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

    // The refresh that used to resurrect A now lists only the live device.
    let (status, after) = get(&app, "/api/devices", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status, StatusCode::OK, "{after}");
    let rows = after["devices"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "kicked device must not be listed: {after}");
    assert!(
        device(&after, "device-a").is_none(),
        "kicked device must be absent: {after}"
    );
    let b_row_after = device(&after, "device-b").unwrap();
    assert_eq!(b_row_after["current"], true);
    assert_eq!(b_row_after["name"], b_row_before["name"]);
    assert_eq!(b_row_after["platform"], b_row_before["platform"]);
    assert_eq!(
        b_row_after["last_active_at"], b_row_before["last_active_at"],
        "kicking another device must not change this device's activity time"
    );

    // A's credentials are dead on both paths, so a client can tell it was
    // definitively signed out rather than hitting a transient failure.
    let (status_a, _) = get(&app, "/api/devices", &unique_ip(), Some(&access_a)).await;
    assert_eq!(status_a, StatusCode::UNAUTHORIZED, "revoked access token must fail");
    let (status_refresh, refresh_body) = post(
        &app,
        "/api/auth/refresh",
        &unique_ip(),
        None,
        json!({ "refresh_token": refresh_a }),
    )
    .await;
    assert_eq!(
        status_refresh,
        StatusCode::UNAUTHORIZED,
        "revoked refresh token must fail: {refresh_body}"
    );

    // A fresh sign-in on the same device id is a new live session, not a
    // resurrected one: the device legitimately returns to the list.
    let _a_again = login(&app, email, password, "device-a", "Living Room PC").await;
    let (status, relisted) = get(&app, "/api/devices", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status, StatusCode::OK, "{relisted}");
    assert_eq!(relisted["devices"].as_array().unwrap().len(), 2);
    assert!(device(&relisted, "device-a").is_some());
}

#[tokio::test]
async fn logging_out_hides_the_device_from_other_devices() {
    let app = app();
    let email = "logout-list@example.com";
    let password = "correct horse battery";
    register(&app, email, password).await;

    let a = login(&app, email, password, "device-a", "Desktop").await;
    let access_a = a["access_token"].as_str().unwrap().to_string();
    let b = login(&app, email, password, "device-b", "Phone").await;
    let access_b = b["access_token"].as_str().unwrap().to_string();

    let (status, _) = post(&app, "/api/auth/logout", &unique_ip(), Some(&access_a), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let (status, list) = get(&app, "/api/devices", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let rows = list["devices"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "signed-out device must not be listed: {list}");
    assert_eq!(rows[0]["device_id"], "device-b");
}