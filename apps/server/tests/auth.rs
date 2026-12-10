//! End-to-end tests for account registration, login, refresh rotation, reuse
//! detection, logout, device management, rate limiting and live WebSocket
//! session lifetime.
//!
//! Each request is tagged with a unique `X-Forwarded-For` so the per-IP auth
//! rate limiter never interferes with the flows under test, except for the
//! dedicated rate-limit tests which pin one address. The test state is built
//! with [`AppState::with_trusted_proxy`] so those headers are honoured; the
//! untrusted-proxy test deliberately does not, to prove they are ignored.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as ClientMessage;
use tower::ServiceExt;

use znotes_server::store::Store;
use znotes_server::{router, AppState};
use znotes_sync::{decode, encode, Ack, DocRegistry, SyncMessage};

fn app() -> Router {
    let store = Arc::new(Store::open_in_memory().unwrap());
    router(Arc::new(
        AppState::new(store, None, 8 * 1024 * 1024).with_trusted_proxy(true),
    ))
}

/// An app that does **not** trust forwarded headers (the default), used to
/// prove `X-Forwarded-For` cannot be used to evade the per-IP limiter.
fn app_untrusted() -> Router {
    let store = Arc::new(Store::open_in_memory().unwrap());
    router(Arc::new(AppState::new(store, None, 8 * 1024 * 1024)))
}

/// Spawn a real TCP server around a shared state so WebSocket clients can
/// connect, while HTTP requests go through the same router in-process. Both
/// share one `AppState` (and thus one store and one hub).
async fn spawn_server() -> (Router, Arc<AppState>, String) {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(
        AppState::new(
            Arc::clone(&store),
            Some("admin-secret".to_string()),
            8 * 1024 * 1024,
        )
        .with_trusted_proxy(true),
    );
    let app = router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, serve).await.unwrap();
    });
    (app, state, format!("ws://{addr}"))
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Connect an account socket to `doc` with an access token.
async fn connect_account(base: &str, token: &str, doc: &str) -> WsStream {
    let url = format!("{base}/sync?token={token}&doc={doc}");
    let (socket, _response) = tokio_tungstenite::connect_async(url).await.unwrap();
    socket
}

async fn send_sync(socket: &mut WsStream, message: SyncMessage) {
    let bytes = encode(&message).unwrap();
    socket
        .send(ClientMessage::binary(bytes))
        .await
        .expect("send frame");
}

/// Best-effort send: the socket may already be closing (e.g. after logout), in
/// which case the frame is simply dropped by the transport.
async fn try_send_sync(socket: &mut WsStream, message: SyncMessage) {
    if let Ok(bytes) = encode(&message) {
        let _ = socket.send(ClientMessage::binary(bytes)).await;
    }
}

async fn next_sync(socket: &mut WsStream) -> SyncMessage {
    loop {
        let frame = socket.next().await.expect("stream open").expect("frame");
        match frame {
            ClientMessage::Binary(bytes) => return decode(&bytes).expect("postcard frame"),
            ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
            other => panic!("unexpected frame: {other:?}"),
        }
    }
}

async fn expect_ack(socket: &mut WsStream) -> Ack {
    loop {
        match next_sync(socket).await {
            SyncMessage::Ack(ack) => return ack,
            SyncMessage::Update(_) => continue,
            other => panic!("expected ack, got {other:?}"),
        }
    }
}

/// Read the initial catch-up `Update` and its trailing `Ack`.
async fn expect_catch_up(socket: &mut WsStream) {
    assert!(
        matches!(next_sync(socket).await, SyncMessage::Update(_)),
        "expected the initial catch-up diff"
    );
    expect_ack(socket).await;
}

/// Read frames until the server closes, returning the close code and reason.
async fn expect_close(socket: &mut WsStream) -> (u16, String) {
    loop {
        match socket.next().await.expect("stream open").expect("frame") {
            ClientMessage::Close(Some(frame)) => {
                return (u16::from(frame.code), frame.reason.to_string())
            }
            ClientMessage::Close(None) => panic!("close frame without a code"),
            _ => continue,
        }
    }
}

fn client_update(doc_id: &str, text: &str) -> Vec<u8> {
    let mut registry = DocRegistry::new();
    registry.create_with_client_id(doc_id, 21);
    registry.append_text(doc_id, text).unwrap()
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

// ---------------------------------------------------------------------------
// Rate limiting must not be bypassable with a forged X-Forwarded-For
// ---------------------------------------------------------------------------

/// Without a trusted-proxy declaration, forwarded headers are ignored: 11
/// requests that each carry a *different* spoofed address still hit one bucket,
/// because every request resolves to the same (unknown) socket peer.
#[tokio::test]
async fn forwarded_ip_is_ignored_without_trusted_proxy() {
    let app = app_untrusted();
    for attempt in 0..10 {
        let (status, body) = post(
            &app,
            "/api/auth/login",
            &unique_ip(),
            None,
            json!({ "email": "ghost@example.com", "password": "whatever password", "device_id": "d" }),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "attempt {attempt}: {body}");
    }
    // A brand-new spoofed address does not buy a fresh budget.
    let (status, body) = post(
        &app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({ "email": "ghost@example.com", "password": "whatever password", "device_id": "d" }),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{body}");
    assert_eq!(body["error"], "rate_limited");
}

/// With a trusted proxy configured, distinct forwarded addresses are distinct
/// rate-limit keys, so real clients behind the proxy are not throttled as one.
#[tokio::test]
async fn forwarded_ip_is_honoured_with_trusted_proxy() {
    let app = app();
    for attempt in 0..12 {
        let (status, body) = post(
            &app,
            "/api/auth/login",
            &unique_ip(),
            None,
            json!({ "email": "ghost@example.com", "password": "whatever password", "device_id": "d" }),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::UNAUTHORIZED,
            "distinct IPs should each stay within budget (attempt {attempt}): {body}"
        );
    }
}

// ---------------------------------------------------------------------------
// Live WebSocket sessions must die with the login session (logout / kick /
// token expiry), not linger until the token is noticed on a later request.
// ---------------------------------------------------------------------------

/// Login → open WS → logout: logout closes the socket with 1008 and no write
/// after it is persisted.
#[tokio::test]
async fn logout_closes_existing_websocket_and_rejects_write() {
    let (app, state, base) = spawn_server().await;
    let tokens =
        register_and_login(&app, "ws-logout@example.com", "correct horse battery", "device-a").await;
    let access = tokens["access_token"].as_str().unwrap().to_string();

    let mut socket = connect_account(&base, &access, "note-1").await;
    send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
    expect_catch_up(&mut socket).await;

    // Log out through the real handler.
    let (status, _) = post(&app, "/api/auth/logout", &unique_ip(), Some(&access), Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // Logout actively closes the live socket with a policy close, without
    // waiting for the client to send anything.
    let (code, _reason) = expect_close(&mut socket).await;
    assert_eq!(code, 1008, "logout must close the live socket");

    // A write attempted after logout goes nowhere: the transport is closing and
    // nothing is persisted.
    try_send_sync(
        &mut socket,
        SyncMessage::update("note-1", client_update("note-1", "after logout")),
    )
    .await;
    assert!(
        state.store.load_doc("note-1").unwrap().is_none(),
        "a write after logout must not be persisted"
    );
}

/// Login → open WS → revoke the device from another device: the kicked
/// device's socket is closed with 1008.
#[tokio::test]
async fn revoking_device_closes_existing_websocket() {
    let (app, _state, base) = spawn_server().await;
    let (status, _) = post(
        &app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": "ws-kick@example.com", "password": "correct horse battery" }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    let login = |device: &'static str| {
        json!({
            "email": "ws-kick@example.com",
            "password": "correct horse battery",
            "device_id": device,
            "device_name": device,
            "platform": "linux"
        })
    };
    let (status, ta) =
        post(&app, "/api/auth/login", &unique_ip(), None, login("device-a")).await;
    assert_eq!(status, StatusCode::OK);
    let access_a = ta["access_token"].as_str().unwrap().to_string();
    let (status, tb) =
        post(&app, "/api/auth/login", &unique_ip(), None, login("device-b")).await;
    assert_eq!(status, StatusCode::OK);
    let access_b = tb["access_token"].as_str().unwrap().to_string();

    let mut socket = connect_account(&base, &access_a, "note-1").await;
    send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
    expect_catch_up(&mut socket).await;

    // device-b kicks device-a.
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

    // device-a's socket is closed immediately.
    let (code, _reason) = expect_close(&mut socket).await;
    assert_eq!(code, 1008, "kicking a device must close its live socket");
}

/// Login → open WS → the access token's 15-minute lifetime is forced to lapse:
/// the very next write is refused with 1008 and never persisted.
#[tokio::test]
async fn expired_access_token_closes_existing_websocket() {
    let (app, state, base) = spawn_server().await;
    let tokens =
        register_and_login(&app, "ws-expiry@example.com", "correct horse battery", "device-a").await;
    let access = tokens["access_token"].as_str().unwrap().to_string();
    let user_id = tokens["user_id"].as_str().unwrap().to_string();

    let mut socket = connect_account(&base, &access, "note-1").await;
    send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
    expect_catch_up(&mut socket).await;

    // Force the access token past its expiry (a test aid; the real lifetime is
    // 15 minutes).
    let expired = state
        .store
        .expire_access_tokens_for_device(&user_id, "device-a")
        .unwrap();
    assert!(expired >= 1, "the login's access token should have been expired");

    // The next frame revalidates the token and closes with 1008 (expired).
    send_sync(
        &mut socket,
        SyncMessage::update("note-1", client_update("note-1", "after expiry")),
    )
    .await;
    let (code, reason) = expect_close(&mut socket).await;
    assert_eq!(code, 1008);
    assert!(reason.contains("expired"), "unexpected reason: {reason}");
    assert!(
        state.store.load_doc("note-1").unwrap().is_none(),
        "a write with an expired token must not be persisted"
    );
}
