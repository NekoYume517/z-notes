//! End-to-end tests for the browser device authorization flow:
//! start → poll pending → browser sign-in → request → approve → poll token →
//! token usable against the account API; plus deny, replay, bad code and
//! cross-account isolation.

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

async fn register_and_login(app: &Router, email: &str, password: &str, device: &str) -> String {
    let (status, body) = post(
        app,
        "/api/auth/register",
        &unique_ip(),
        None,
        json!({ "email": email, "password": password }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register failed: {body}");
    let (status, body) = post(
        app,
        "/api/auth/login",
        &unique_ip(),
        None,
        json!({
            "email": email,
            "password": password,
            "device_id": device,
            "device_name": "Browser",
            "platform": "web"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    body["access_token"].as_str().unwrap().to_string()
}

async fn start_flow(app: &Router) -> Value {
    let (status, body) = post(
        app,
        "/api/auth/device/start",
        &unique_ip(),
        None,
        json!({ "device_id": "desktop-1", "device_name": "DESKTOP-TEST", "platform": "windows" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "start failed: {body}");
    body
}

#[tokio::test]
async fn start_returns_user_code_and_poll_stays_pending() {
    let app = app();
    let started = start_flow(&app).await;
    let device_code = started["device_code"].as_str().unwrap().to_string();
    assert!(device_code.len() >= 32, "device_code must be high entropy");
    let user_code = started["user_code"].as_str().unwrap();
    let parts: Vec<&str> = user_code.split('-').collect();
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0].len(), 4);
    assert_eq!(parts[1].len(), 4);
    assert!(user_code
        .chars()
        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-'));
    assert_eq!(started["expires_in"], 600);
    assert_eq!(started["interval"], 2);
    let compact = user_code.replace('-', "");
    assert_eq!(
        started["verification_path"],
        format!("/authorize?code={compact}")
    );

    let (status, body) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": device_code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], "pending");
}

#[tokio::test]
async fn browser_approval_mints_usable_tokens_once() {
    let app = app();
    let browser_access = register_and_login(&app, "alice@example.com", "correct horse battery", "browser-a").await;
    let started = start_flow(&app).await;
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();

    // Unauthenticated browser endpoints are rejected.
    let (status, _) = get(
        &app,
        &format!("/api/auth/device/request?code={user_code}"),
        &unique_ip(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        None,
        json!({ "user_code": user_code, "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // The signed-in browser page reads the pending request.
    let (status, info) = get(
        &app,
        &format!("/api/auth/device/request?code={user_code}"),
        &unique_ip(),
        Some(&browser_access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["state"], "pending");
    assert_eq!(info["user_code"], user_code);
    assert_eq!(info["application"], "Z-Notes 桌面客户端");
    assert_eq!(info["device_name"], "DESKTOP-TEST");
    assert_eq!(info["platform"], "windows");
    assert!(info["expires_in"].as_i64().unwrap() > 0);
    assert!(info.get("access_token").is_none());

    // Approve (also accept a lowercase code with spaces).
    let loose = format!(" {}", user_code.replace('-', " ").to_lowercase());
    let (status, approved) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&browser_access),
        json!({ "user_code": loose, "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{approved}");
    assert_eq!(approved["status"], "approved");

    // The request state flips and a second approve is refused.
    let (_, info) = get(
        &app,
        &format!("/api/auth/device/request?code={user_code}"),
        &unique_ip(),
        Some(&browser_access),
    )
    .await;
    assert_eq!(info["state"], "approved");
    let (status, _) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&browser_access),
        json!({ "user_code": user_code, "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // The desktop collects its token pair exactly once.
    let (status, tokens) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": device_code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    assert_eq!(tokens["status"], "approved");
    assert_eq!(tokens["email"], "alice@example.com");
    assert_eq!(tokens["device_id"], "desktop-1");
    let access = tokens["access_token"].as_str().unwrap().to_string();
    let refresh = tokens["refresh_token"].as_str().unwrap().to_string();
    assert!(access.starts_with("za1."));
    assert!(refresh.starts_with("zr1."));

    // The minted token opens account endpoints and the device list shows the
    // desktop with its name/platform.
    let (status, vault) = get(&app, "/api/vault", &unique_ip(), Some(&access)).await;
    assert_eq!(status, StatusCode::OK, "{vault}");
    let (status, devices) = get(&app, "/api/devices", &unique_ip(), Some(&access)).await;
    assert_eq!(status, StatusCode::OK, "{devices}");
    let rows = devices["devices"].as_array().unwrap();
    assert!(rows.iter().any(|row| {
        row["device_id"] == "desktop-1"
            && row["name"] == "DESKTOP-TEST"
            && row["platform"] == "windows"
            && row["current"] == true
    }));

    // Replaying the poll is rejected and does not hand out tokens again.
    let (status, body) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": device_code }),
    )
    .await;
    assert_eq!(status, StatusCode::GONE, "{body}");
}

#[tokio::test]
async fn denied_flow_reports_cancelled_to_the_desktop() {
    let app = app();
    let browser_access = register_and_login(&app, "bob@example.com", "correct horse battery", "browser-b").await;
    let started = start_flow(&app).await;
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();

    let (status, body) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&browser_access),
        json!({ "user_code": user_code, "approve": false }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["status"], "denied");

    let (status, body) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": device_code }),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "access_denied");

    let (_, info) = get(
        &app,
        &format!("/api/auth/device/request?code={user_code}"),
        &unique_ip(),
        Some(&browser_access),
    )
    .await;
    assert_eq!(info["state"], "denied");

    let (status, _) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&browser_access),
        json!({ "user_code": user_code, "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
}

#[tokio::test]
async fn unknown_codes_and_malformed_codes_are_rejected() {
    let app = app();
    let access = register_and_login(&app, "carol@example.com", "correct horse battery", "browser-c").await;
    let (status, body) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": "not-a-real-device-code" }),
    )
    .await;
    assert_eq!(status, StatusCode::GONE, "{body}");
    let (status, _) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": "" }),
    )
    .await;
    assert_eq!(status, StatusCode::GONE);

    let (status, body) = get(
        &app,
        "/api/auth/device/request?code=short",
        &unique_ip(),
        Some(&access),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}");
    let (status, _) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&access),
        json!({ "user_code": "bad!", "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _) = get(
        &app,
        "/api/auth/device/request?code=ABCD-EFGH",
        &unique_ip(),
        Some(&access),
    )
    .await;
    assert_eq!(status, StatusCode::GONE);
}

#[tokio::test]
async fn another_account_cannot_take_over_an_approved_flow() {
    let app = app();
    let alice = register_and_login(&app, "alice2@example.com", "correct horse battery", "browser-a2").await;
    let bob = register_and_login(&app, "bob2@example.com", "correct horse battery", "browser-b2").await;
    let started = start_flow(&app).await;
    let device_code = started["device_code"].as_str().unwrap().to_string();
    let user_code = started["user_code"].as_str().unwrap().to_string();

    let (status, body) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&alice),
        json!({ "user_code": user_code, "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // Bob cannot re-approve or deny the flow; the state stays approved for Alice.
    let (status, _) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&bob),
        json!({ "user_code": user_code, "approve": false }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = post(
        &app,
        "/api/auth/device/approve",
        &unique_ip(),
        Some(&bob),
        json!({ "user_code": user_code, "approve": true }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, tokens) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": device_code }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    assert_eq!(tokens["email"], "alice2@example.com");

    // The user_code alone can never fetch tokens.
    let (status, _) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": user_code }),
    )
    .await;
    assert_eq!(status, StatusCode::GONE);
}

type VaultSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn wait_for_type(socket: &mut VaultSocket, kind: &str) -> Value {
    for _ in 0..20 {
        let value = next_json(socket).await;
        if value["type"] == kind {
            return value;
        }
    }
    panic!("did not receive a {kind} frame");
}

async fn next_json(socket: &mut VaultSocket) -> Value {
    use futures_util::StreamExt;
    loop {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(3), socket.next())
            .await
            .expect("timed out waiting for a frame")
            .expect("stream open")
            .expect("frame");
        if let tokio_tungstenite::tungstenite::Message::Text(text) = frame {
            let value: Value = serde_json::from_str(text.as_str()).expect("json frame");
            if value["type"] == "ping" {
                continue;
            }
            return value;
        }
    }
}

#[tokio::test]
async fn two_desktop_devices_authorize_the_same_account_and_collaborate() {
    use futures_util::SinkExt;
    use tokio::net::TcpListener;

    let app = app();
    let browser_access =
        register_and_login(&app, "shared@example.com", "correct horse battery", "browser-1").await;

    // Both desktops start their own browser authorization flow with distinct
    // device identities.
    let start_a = post(
        &app,
        "/api/auth/device/start",
        &unique_ip(),
        None,
        json!({ "device_id": "desktop-a", "device_name": "DESKTOP-A", "platform": "windows" }),
    )
    .await;
    assert_eq!(start_a.0, StatusCode::OK, "{}", start_a.1);
    let start_b = post(
        &app,
        "/api/auth/device/start",
        &unique_ip(),
        None,
        json!({ "device_id": "desktop-b", "device_name": "DESKTOP-B", "platform": "macos" }),
    )
    .await;
    assert_eq!(start_b.0, StatusCode::OK, "{}", start_b.1);

    for started in [&start_a.1, &start_b.1] {
        let user_code = started["user_code"].as_str().unwrap();
        let (status, approved) = post(
            &app,
            "/api/auth/device/approve",
            &unique_ip(),
            Some(&browser_access),
            json!({ "user_code": user_code, "approve": true }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{approved}");
    }

    let (_, tokens_a) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": start_a.1["device_code"] }),
    )
    .await;
    let (_, tokens_b) = post(
        &app,
        "/api/auth/device/poll",
        &unique_ip(),
        None,
        json!({ "device_code": start_b.1["device_code"] }),
    )
    .await;
    assert_eq!(tokens_a["status"], "approved");
    assert_eq!(tokens_b["status"], "approved");
    assert_eq!(tokens_a["device_id"], "desktop-a");
    assert_eq!(tokens_b["device_id"], "desktop-b");
    assert_eq!(tokens_a["user_id"], tokens_b["user_id"], "same account");
    assert_eq!(tokens_a["email"], "shared@example.com");
    let access_a = tokens_a["access_token"].as_str().unwrap().to_string();
    let access_b = tokens_b["access_token"].as_str().unwrap().to_string();

    // Both tokens belong to the same account and see the same vault snapshot.
    let (status, put) = send(
        &app,
        "PUT",
        "/api/vault/snapshot",
        &unique_ip(),
        Some(&access_a),
        Some(json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": "n-shared-1", "parent_uid": "f-default", "title": "共享笔记", "note_type": "text",
                        "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                        "markdown": "# 共享笔记\n\n来自设备 A" }]
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let (status, snapshot) = get(&app, "/api/vault/snapshot", &unique_ip(), Some(&access_b)).await;
    assert_eq!(status, StatusCode::OK, "{snapshot}");
    assert_eq!(snapshot["notes"][0]["uid"], "n-shared-1");
    assert_eq!(snapshot["notes"][0]["markdown"], "# 共享笔记\n\n来自设备 A");

    // The device list shows both desktop devices (plus the browser session).
    let (status, devices) = get(&app, "/api/devices", &unique_ip(), Some(&access_a)).await;
    assert_eq!(status, StatusCode::OK, "{devices}");
    let rows = devices["devices"].as_array().unwrap();
    for (id, name, platform) in [
        ("desktop-a", "DESKTOP-A", "windows"),
        ("desktop-b", "DESKTOP-B", "macos"),
    ] {
        assert!(
            rows.iter().any(|row| row["device_id"] == id
                && row["name"] == name
                && row["platform"] == platform),
            "missing device {id}: {devices}"
        );
    }

    // Both tokens open the realtime vault socket and exchange note-text edits.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let (mut socket_a, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/web/vault?token={access_a}"
    ))
    .await
    .unwrap();
    let first_a = next_json(&mut socket_a).await;
    assert_eq!(first_a["type"], "snapshot", "{first_a}");
    let (mut socket_b, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/web/vault?token={access_b}"
    ))
    .await
    .unwrap();
    let first_b = next_json(&mut socket_b).await;
    assert_eq!(first_b["type"], "snapshot", "{first_b}");
    assert_eq!(first_b["version"], first_a["version"]);

    socket_a
        .send(tokio_tungstenite::tungstenite::Message::Text(
            json!({
                "type": "note-text",
                "note_uid": "n-shared-1",
                "markdown": "# 共享笔记\n\n设备 A 的实时编辑",
                "base_updated_at": "2026-01-01T00:00:00.000Z",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket_a).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    let fan = next_json(&mut socket_b).await;
    assert_eq!(fan["type"], "note-text", "{fan}");
    assert_eq!(fan["markdown"], "# 共享笔记\n\n设备 A 的实时编辑");

    // Presence frames relay between the two devices of the same account: A
    // joins the room first, then B joins and its snapshot lists A; A receives
    // B's incremental cursor frame.
    socket_a
        .send(tokio_tungstenite::tungstenite::Message::Text(
            json!({
                "type": "presence",
                "note_uid": "n-shared-1",
                "cursor": { "anchor": 1, "head": 1 },
                "section": "第一段",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let snapshot_a = wait_for_type(&mut socket_a, "presence-snapshot").await;
    assert_eq!(snapshot_a["note_uid"], "n-shared-1", "{snapshot_a}");
    socket_b
        .send(tokio_tungstenite::tungstenite::Message::Text(
            json!({
                "type": "presence",
                "note_uid": "n-shared-1",
                "cursor": { "anchor": 2, "head": 2 },
                "section": "第二段",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let snapshot_b = wait_for_type(&mut socket_b, "presence-snapshot").await;
    let peers = snapshot_b["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1, "{snapshot_b}");
    assert_eq!(peers[0]["cursor"]["head"], 1, "{snapshot_b}");
    assert_eq!(peers[0]["name"], "shared@example.com", "{snapshot_b}");
    let at_a = wait_for_type(&mut socket_a, "presence").await;
    assert_eq!(at_a["note_uid"], "n-shared-1", "{at_a}");
    assert_eq!(at_a["cursor"]["head"], 2, "{at_a}");
    assert_eq!(at_a["name"], "shared@example.com", "{at_a}");
}
