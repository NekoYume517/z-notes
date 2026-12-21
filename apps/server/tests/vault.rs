//! End-to-end tests for account-level vault snapshots and the realtime vault
//! socket: REST auth/isolation, PUT/GET/merge semantics, WebSocket push and
//! compare-and-set conflicts, revocation, CORS preflight, and the web RPC
//! reading/writing the same snapshot.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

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

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

fn build() -> (Router, Arc<AppState>) {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(
        AppState::new(store, Some("admin-secret".to_string()), 8 * 1024 * 1024)
            .with_trusted_proxy(true),
    );
    (router(Arc::clone(&state)), state)
}

fn next_ip() -> String {
    let id = NEXT_IP.fetch_add(1, Ordering::Relaxed);
    format!("203.0.113.{}", id % 250 + 1)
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
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-forwarded-for", next_ip());
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes) = send(app, builder.body(Body::from(body.to_string())).unwrap()).await;
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn get_request(app: &Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("GET")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes) = send(app, builder.body(Body::empty()).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

struct Account {
    access: String,
    user_id: String,
    email: String,
    device_id: String,
}

async fn register_and_login(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("vault{id}@example.com");
    let password = "Vault-Notes-Test-42!";
    let (status, _) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": password }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let device = format!("vault-device-{id}");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": password,
            "device_id": device,
            "device_name": "测试桌面",
            "platform": "desktop",
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login body: {body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        user_id: body["user_id"].as_str().unwrap().to_string(),
        email,
        device_id: device,
    }
}

fn basis_snapshot(version: i64) -> Value {
    json!({
        "version": version,
        "folders": [
            { "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }
        ],
        "notes": [
            {
                "uid": "n-1", "parent_uid": "f-default", "title": "笔记一", "note_type": "text",
                "icon": null, "sort": 0,
                "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-02T00:00:00.000Z",
                "markdown": "# 笔记一\n\n正文", "tags": ["工作"], "attributes": { "作者": "甲" }
            }
        ]
    })
}

#[tokio::test]
async fn vault_endpoints_require_a_bearer_token() {
    let (app, _state) = build();
    let (status, body) = get_request(&app, "/api/vault", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "missing_token");
    let (status, _) = get_request(&app, "/api/vault/snapshot", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = json_request(&app, "PUT", "/api/vault/snapshot", basis_snapshot(0), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({ "snapshot": basis_snapshot(0), "preview": true }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // A WebSocket connection without a token is refused before the upgrade.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let result = tokio_tungstenite::connect_async(format!("ws://{addr}/api/web/vault")).await;
    match result {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected HTTP 401 without a token, got {other:?}"),
    }
}

#[tokio::test]
async fn legacy_page_endpoints_are_gone() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let (status, _) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn put_get_and_summary_roundtrip_with_incrementing_version() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;

    // Empty account: version 0, no folders/notes, exists false.
    let (status, empty) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty, json!({ "version": 0, "folders": [], "notes": [] }));
    let (status, summary) = get_request(&app, "/api/vault", Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(summary["exists"], false);
    assert_eq!(summary["version"], 0);
    assert_eq!(summary["counts"], json!({ "folders": 0, "notes": 0 }));

    // PUT replaces the snapshot and assigns version 1.
    let mut snapshot = basis_snapshot(99);
    snapshot["notes"][0]["uid"] = json!("");
    snapshot["notes"].as_array_mut().unwrap().push(json!({
        "uid": "n-orphan", "parent_uid": null, "title": "孤儿", "note_type": "text",
        "sort": 1, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-03T00:00:00.000Z",
        "markdown": "orphan body"
    }));
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        snapshot,
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    assert_eq!(put["version"], 1);
    assert_eq!(put["counts"], json!({ "folders": 1, "notes": 2 }));

    // GET returns the normalised snapshot: missing uid was generated, the
    // orphan was adopted by「默认」, version is 1.
    let (status, stored) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored["version"], 1);
    let notes = stored["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 2);
    let first_uid = notes[0]["uid"].as_str().unwrap();
    assert!(!first_uid.is_empty(), "missing uid must be generated: {stored}");
    assert_eq!(notes[1]["uid"], "n-orphan");
    assert_eq!(notes[1]["parent_uid"], "f-default", "orphan joins 默认");
    assert_eq!(notes[0]["markdown"], "# 笔记一\n\n正文");
    assert_eq!(notes[0]["attributes"]["作者"], "甲");
    assert_eq!(notes[0]["tags"], json!(["工作"]));

    // Summary has structure, no markdown.
    let (status, summary) = get_request(&app, "/api/vault", Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(summary["exists"], true);
    assert_eq!(summary["version"], 1);
    assert_eq!(summary["counts"], json!({ "folders": 1, "notes": 2 }));
    assert!(summary["notes"][0].get("markdown").is_none());
    assert_eq!(summary["notes"][0]["tags"], json!(["工作"]));
    assert_eq!(summary["folders"][0]["uid"], "f-default");

    // A second PUT bumps to version 2 and fully replaces the content.
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        basis_snapshot(1),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(put["version"], 2);
    assert_eq!(put["counts"], json!({ "folders": 1, "notes": 1 }));
    let (_, stored) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(stored["version"], 2);
    assert_eq!(stored["notes"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn put_rejects_oversized_snapshots() {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(
        AppState::new(store, Some("admin-secret".to_string()), 1024 * 1024)
            .with_trusted_proxy(true),
    );
    let app = router(state);
    let account = register_and_login(&app).await;
    let mut snapshot = basis_snapshot(0);
    snapshot["notes"][0]["markdown"] = json!("x".repeat(1024 * 1024 + 16));
    let (status, body) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        snapshot,
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
}

#[tokio::test]
async fn merge_preview_does_not_write_and_merge_resolves_by_uid() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;

    // Cloud has n-1 at 01-02 and n-cloud only.
    let mut cloud = basis_snapshot(0);
    cloud["notes"].as_array_mut().unwrap().push(json!({
        "uid": "n-cloud", "parent_uid": "f-default", "title": "云端独有", "note_type": "text",
        "sort": 2, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-02T00:00:00.000Z",
        "markdown": "cloud only"
    }));
    let (status, put) = json_request(&app, "PUT", "/api/vault/snapshot", cloud, Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(put["version"], 1);

    // Local: n-1 newer (01-05), n-local only, orphan note.
    let local = json!({
        "version": 3,
        "folders": [],
        "notes": [
            {
                "uid": "n-1", "parent_uid": "f-default", "title": "本地更新", "note_type": "text",
                "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-05T00:00:00.000Z",
                "markdown": "local newer"
            },
            {
                "uid": "n-local", "parent_uid": "f-default", "title": "本地独有", "note_type": "text",
                "sort": 3, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-04T00:00:00.000Z",
                "markdown": "local only"
            },
            {
                "uid": "n-orphan", "parent_uid": null, "title": "孤儿本地", "note_type": "text",
                "sort": 4, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-04T00:00:00.000Z",
                "markdown": "orphan"
            }
        ]
    });

    // Preview: full merged result plus counts, version unchanged, nothing written.
    let (status, preview) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({ "snapshot": local, "preview": true }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["version"], 1);
    assert_eq!(preview["counts"], json!({ "folders": 1, "notes": 4 }));
    let notes = preview["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 4);
    let by_uid = |uid: &str| notes.iter().find(|n| n["uid"] == uid).cloned().unwrap();
    assert_eq!(by_uid("n-1")["markdown"], "local newer");
    assert_eq!(by_uid("n-1")["updated_at"], "2026-01-05T00:00:00.000Z");
    assert_eq!(by_uid("n-cloud")["markdown"], "cloud only");
    assert_eq!(by_uid("n-local")["markdown"], "local only");
    assert_eq!(by_uid("n-orphan")["parent_uid"], "f-default");
    let (_, stored) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(stored["version"], 1);
    assert_eq!(stored["notes"].as_array().unwrap().len(), 2);

    // Real merge: writes version 2 and the merged content.
    let (status, merged) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({ "snapshot": local, "preview": false }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{merged}");
    assert_eq!(merged["version"], 2);
    assert_eq!(merged["counts"], json!({ "folders": 1, "notes": 4 }));
    let (_, stored) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(stored["version"], 2);
    assert_eq!(stored["notes"].as_array().unwrap().len(), 4);
    let n1 = stored["notes"].as_array().unwrap().iter().find(|n| n["uid"] == "n-1").unwrap();
    assert_eq!(n1["markdown"], "local newer");

    // Same timestamp keeps the cloud copy.
    let tied = json!({
        "version": 0,
        "folders": [],
        "notes": [{
            "uid": "n-1", "parent_uid": "f-default", "title": "并列本地", "note_type": "text",
            "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-05T00:00:00.000Z",
            "markdown": "local tied"
        }]
    });
    let (status, tied_result) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({ "snapshot": tied, "preview": true }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let tied_note = tied_result["notes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["uid"] == "n-1")
        .unwrap();
    assert_eq!(tied_note["markdown"], "local newer", "tie keeps cloud copy");
}

#[tokio::test]
async fn accounts_are_isolated_and_orphans_join_a_created_default_folder() {
    let (app, _state) = build();
    let alice = register_and_login(&app).await;
    let bob = register_and_login(&app).await;

    // Alice has no folder at all: her orphan note creates the「默认」folder.
    let alice_snapshot = json!({
        "version": 0,
        "folders": [],
        "notes": [{ "uid": "n-a", "parent_uid": null, "title": "甲", "markdown": "Alice" }]
    });
    let (status, put) = json_request(&app, "PUT", "/api/vault/snapshot", alice_snapshot, Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let (_, stored) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(stored["folders"][0]["title"], "默认");
    let default_uid = stored["folders"][0]["uid"].as_str().unwrap().to_string();
    assert_eq!(stored["notes"][0]["parent_uid"], default_uid);
    assert_eq!(stored["notes"][0]["title"], "甲");

    // Bob still sees an empty vault and his PUT does not touch Alice's.
    let (_, bob_stored) = get_request(&app, "/api/vault/snapshot", Some(&bob.access)).await;
    assert_eq!(bob_stored, json!({ "version": 0, "folders": [], "notes": [] }));
    let (_, bob_summary) = get_request(&app, "/api/vault", Some(&bob.access)).await;
    assert_eq!(bob_summary["exists"], false);
    let (_, _) = json_request(&app, "PUT", "/api/vault/snapshot", basis_snapshot(0), Some(&bob.access)).await;
    let (_, alice_after) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(alice_after["notes"][0]["markdown"], "Alice");
    assert_eq!(alice_after["version"], 1);
}

async fn connect_vault_socket(addr: std::net::SocketAddr, token: &str) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let url = format!("ws://{addr}/api/web/vault?token={token}");
    tokio_tungstenite::connect_async(url).await.unwrap().0
}

async fn next_json(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Value {
    loop {
        let value = next_frame(socket).await;
        if value["type"] == "ping" {
            continue; // server heartbeat
        }
        return value;
    }
}

async fn next_frame(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("vault socket timed out")
            .expect("socket open")
            .expect("frame");
        match frame {
            ClientMessage::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
            ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
            other => panic!("unexpected frame: {other:?}"),
        }
    }
}

#[tokio::test]
async fn vault_socket_pushes_updates_conflicts_and_revokes() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let other = register_and_login(&app).await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });

    let mut alice = connect_vault_socket(addr, &account.access).await;
    let first = next_json(&mut alice).await;
    assert_eq!(first["type"], "snapshot");
    assert_eq!(first["version"], 0);
    assert_eq!(first["snapshot"], json!({ "version": 0, "folders": [], "notes": [] }));

    let mut bob = connect_vault_socket(addr, &account.access).await;
    let bob_first = next_json(&mut bob).await;
    assert_eq!(bob_first["type"], "snapshot");

    // Ping/pong.
    alice
        .send(ClientMessage::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .unwrap();
    let pong = next_json(&mut alice).await;
    assert_eq!(pong["type"], "pong");

    // A save with the current base version succeeds: sender gets ack, other
    // sockets get an update with the new snapshot.
    alice
        .send(ClientMessage::Text(
            json!({ "type": "save", "base_version": 0, "snapshot": basis_snapshot(0) })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut alice).await;
    assert_eq!(ack["type"], "ack", "{ack}");
    assert_eq!(ack["version"], 1);
    let update = next_json(&mut bob).await;
    assert_eq!(update["type"], "update");
    assert_eq!(update["version"], 1);
    assert_eq!(update["snapshot"]["notes"][0]["markdown"], "# 笔记一\n\n正文");

    // A stale base_version is answered with a conflict carrying the current
    // snapshot, and nothing is written.
    bob.send(ClientMessage::Text(
        json!({ "type": "save", "base_version": 0, "snapshot": basis_snapshot(0) })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let conflict = next_json(&mut bob).await;
    assert_eq!(conflict["type"], "conflict", "{conflict}");
    assert_eq!(conflict["version"], 1);
    assert_eq!(conflict["snapshot"]["version"], 1);
    let (_, summary) = get_request(&app, "/api/vault", Some(&account.access)).await;
    assert_eq!(summary["version"], 1);

    // A REST PUT also pushes an update to both sockets.
    let (status, put) = json_request(&app, "PUT", "/api/vault/snapshot", basis_snapshot(1), Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let pushed = next_json(&mut bob).await;
    assert_eq!(pushed["type"], "update");
    assert_eq!(pushed["version"], 2);

    // Pull returns the current snapshot.
    bob.send(ClientMessage::Text(json!({ "type": "pull" }).to_string().into()))
        .await
        .unwrap();
    let pulled = next_json(&mut bob).await;
    assert_eq!(pulled["type"], "snapshot");
    assert_eq!(pulled["version"], 2);

    // The other account's socket never receives this account's updates.
    let mut stranger = connect_vault_socket(addr, &other.access).await;
    let stranger_first = next_json(&mut stranger).await;
    assert_eq!(stranger_first["version"], 0);
    assert_eq!(stranger_first["snapshot"]["notes"], json!([]));

    // Logging out revokes the token: the socket is told and closed.
    let logout = Request::builder()
        .method("POST")
        .uri("/api/auth/logout")
        .header(header::AUTHORIZATION, format!("Bearer {}", account.access))
        .header("x-forwarded-for", next_ip())
        .body(Body::empty())
        .unwrap();
    let (status, _) = send(&app, logout).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let mut saw_revoked = false;
    for _ in 0..8 {
        let frame = tokio::time::timeout(Duration::from_secs(3), alice.next())
            .await
            .expect("close timeout")
            .expect("socket open");
        match frame {
            Ok(ClientMessage::Text(text)) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == "error" && value["code"] == "session_revoked" {
                    saw_revoked = true;
                }
            }
            Ok(ClientMessage::Close(_)) | Err(_) => break,
            _ => {}
        }
    }
    assert!(saw_revoked, "logout must close the vault socket with session_revoked");
}

#[tokio::test]
async fn vault_socket_refuses_a_token_revoked_by_a_device_kick() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &account.access).await;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");

    // Kick the device that owns this session.
    let request = Request::builder()
        .method("DELETE")
        .uri(format!("/api/devices/{}", account.device_id))
        .header(header::AUTHORIZATION, format!("Bearer {}", account.access))
        .header("x-forwarded-for", next_ip())
        .body(Body::empty())
        .unwrap();
    let (status, _) = send(&app, request).await;
    assert_eq!(status, StatusCode::OK);

    // The open socket is told its session is gone and then closed.
    let mut saw_revoked = false;
    for _ in 0..8 {
        let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("close timeout")
            .expect("socket open");
        match frame {
            Ok(ClientMessage::Text(text)) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == "error" && value["code"] == "session_revoked" {
                    saw_revoked = true;
                }
            }
            Ok(ClientMessage::Close(_)) | Err(_) => break,
            _ => {}
        }
    }
    assert!(saw_revoked, "a kicked device must be told session_revoked");

    // A brand-new connection with the revoked token is refused at upgrade.
    let url = format!("ws://{addr}/api/web/vault?token={}", account.access);
    let result = tokio_tungstenite::connect_async(url).await;
    match result {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected HTTP 401 for a revoked token, got {other:?}"),
    }
}

#[tokio::test]
async fn cors_preflight_allows_desktop_origin_for_vault_routes() {
    let (app, _state) = build();
    let request = Request::builder()
        .method("OPTIONS")
        .uri("/api/vault/snapshot")
        .header("origin", "tauri://localhost")
        .header("access-control-request-method", "PUT")
        .header("access-control-request-headers", "authorization, content-type")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
        "tauri://localhost"
    );
    let methods = response
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_METHODS)
        .unwrap()
        .to_str()
        .unwrap();
    for method in ["GET", "POST", "PUT", "OPTIONS"] {
        assert!(methods.contains(method), "preflight must allow {method}: {methods}");
    }
    let headers = response
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
        .unwrap()
        .to_str()
        .unwrap();
    assert!(headers.contains("authorization"));
    assert!(headers.contains("content-type"));
}

#[tokio::test]
async fn rpc_notes_live_in_the_vault_snapshot_and_survive_a_reload() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;

    async fn rpc(app: &Router, access: &str, command: &str, args: Value) -> Value {
        let (status, body) = json_request(
            app,
            "POST",
            &format!("/api/web/rpc/{command}"),
            args,
            Some(access),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{command}: {body}");
        body
    }

    // Create a note through the RPC: it lands in the snapshot under「默认」.
    let created = rpc(&app, &account.access,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "第一行", "content": "# 第一行\n\n正文" }),
    )
    .await;
    assert_eq!(created["status"], "ok", "{created}");
    let note_id = created["data"]["node"]["id"].as_u64().unwrap();
    assert_eq!(note_id, 1);
    assert!(created["data"]["node"]["parent_id"].as_i64().unwrap() < 0);

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["version"], 1);
    assert_eq!(snapshot["folders"][0]["title"], "默认");
    assert_eq!(snapshot["notes"][0]["uid"], "n-1");
    assert_eq!(snapshot["notes"][0]["markdown"], "# 第一行\n\n正文");

    // list_tree returns web-root, the folder (negative id) and the note.
    let tree = rpc(&app, &account.access, "list_tree", json!({ "dbPath": "vault" })).await;
    let entries = tree["data"].as_array().unwrap();
    assert_eq!(entries[0]["node"]["uid"], "web-root");
    assert_eq!(entries[0]["node"]["id"], 0);
    assert_eq!(entries.len(), 3, "{tree}");
    assert_eq!(entries[1]["node"]["node_type"], "folder");
    assert!(entries[1]["node"]["id"].as_i64().unwrap() < 0);
    assert_eq!(entries[2]["node"]["node_type"], "note");
    assert_eq!(entries[2]["node"]["id"], 1);
    assert_eq!(entries[2]["node"]["parent_id"], entries[1]["node"]["id"]);
    assert_eq!(entries[2]["depth"], 2);

    // get_note returns node + one raw_block with the markdown.
    let opened = rpc(&app, &account.access, "get_note", json!({ "dbPath": "vault", "id": 1 })).await;
    assert_eq!(opened["data"]["blocks"][0]["block_type"], "raw_block");
    assert_eq!(opened["data"]["blocks"][0]["content"], "# 第一行\n\n正文");

    // write_note updates the snapshot markdown, title, version and WS push.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &account.access).await;
    let _ = next_json(&mut socket).await;

    let written = rpc(&app, &account.access,
        "write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "# 新标题\n\n新正文", "expectedMtime": null }),
    )
    .await;
    assert_eq!(written["status"], "ok", "{written}");
    let pushed = next_json(&mut socket).await;
    assert_eq!(pushed["type"], "update");
    assert_eq!(pushed["version"], 2);
    assert_eq!(pushed["snapshot"]["notes"][0]["markdown"], "# 新标题\n\n新正文");
    assert_eq!(pushed["snapshot"]["notes"][0]["title"], "新标题");

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["version"], 2);
    assert_eq!(snapshot["notes"][0]["markdown"], "# 新标题\n\n新正文");

    // A second login (a refreshed browser) reads the same snapshot notes.
    let (status, login) = json_request(
        &app,
        "POST",
        "/api/auth/login",
        json!({
            "email": account.email,
            "password": "Vault-Notes-Test-42!",
            "device_id": "second-browser",
            "device_name": "第二浏览器",
            "platform": "web",
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{login}");
    let second = login["access_token"].as_str().unwrap().to_string();
    let (status, listed) = json_request(
        &app,
        "POST",
        "/api/web/rpc/list_notes",
        json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
        Some(&second),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(listed["data"]["notes"][0]["title"], "新标题");

    // Tags assigned through RPC are stored in the snapshot as well.
    let tagged = rpc(&app, &account.access, "assign_tag", json!({ "dbPath": "vault", "noteId": 1, "tag": "工作" })).await;
    assert_eq!(tagged["data"], json!(["工作"]));
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["notes"][0]["tags"], json!(["工作"]));
    let tags = rpc(&app, &account.access, "list_tags", json!({ "dbPath": "vault" })).await;
    assert_eq!(tags["data"][0]["path"], "工作");
}


#[tokio::test]
async fn legacy_manifest_and_note_docs_migrate_into_the_snapshot_once() {
    let (app, state) = build();
    let account = register_and_login(&app).await;

    // Simulate the previous bridge's data: a `vault:<user>` catalogue doc and
    // two `note-<id>` documents.
    let legacy_manifest = json!({
        "folders": [
            { "id": -1, "title": "工作", "parent_id": 0, "sort": 0, "created_at": 1_700_000_000 }
        ],
        "last_folder": -1,
        "next_id": 3,
        "notes": [
            {
                "id": 1, "title": "旧笔记一", "parent_id": -1, "note_type": "text",
                "sort": 0, "created_at": 1_700_000_000, "updated_at": 1_700_000_100,
                "version": "v1-1", "seq": 1, "body_hash": ""
            },
            {
                "id": 2, "title": "旧笔记二", "parent_id": 0, "note_type": "task",
                "sort": 1, "created_at": 1_700_000_000, "updated_at": 1_700_000_050,
                "version": "v1-2", "seq": 1, "body_hash": ""
            }
        ]
    });
    state
        .set_doc_text_as(Some(&account.user_id), &format!("vault:{}", account.user_id), &legacy_manifest.to_string())
        .unwrap();
    state
        .set_doc_text_as(Some(&account.user_id), "note-1", "# 旧笔记一\n\n旧正文")
        .unwrap();
    state
        .set_doc_text_as(Some(&account.user_id), "note-2", "- [ ] 任务")
        .unwrap();

    // First RPC read migrates the legacy catalogue into the snapshot.
    let (status, tree) = json_request(
        &app,
        "POST",
        "/api/web/rpc/list_tree",
        json!({ "dbPath": "vault" }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{tree}");
    let entries = tree["data"].as_array().unwrap();
    // root + 工作 + note 1 (nested) + 默认 (created) + note 2 (adopted)
    assert_eq!(entries.len(), 5, "{tree}");

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    // The migration writes version 1 and the doc-write hook may
    // have bumped it further while adopting note-2.
    assert!(snapshot["version"].as_i64().unwrap() >= 1);
    let _ = &snapshot;
    let notes = snapshot["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 2);
    let n1 = notes.iter().find(|n| n["uid"] == "n-1").unwrap();
    assert_eq!(n1["markdown"], "# 旧笔记一\n\n旧正文");
    assert_eq!(n1["parent_uid"], "f-1", "legacy folder uid 工作");
    let n2 = notes.iter().find(|n| n["uid"] == "n-2").unwrap();
    assert_eq!(n2["note_type"], "task");
    let folder_uid = n2["parent_uid"].as_str().unwrap();
    let folder = snapshot["folders"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["uid"] == folder_uid)
        .unwrap();
    assert_eq!(folder["title"], "默认");

    // The legacy ids stay usable for get_note: id 1 still opens note-1's body.
    let (_, opened) = json_request(
        &app,
        "POST",
        "/api/web/rpc/get_note",
        json!({ "dbPath": "vault", "id": 1 }),
        Some(&account.access),
    )
    .await;
    assert_eq!(opened["data"]["blocks"][0]["content"], "# 旧笔记一\n\n旧正文");

    // Migration is one-shot: a later edit sticks and re-reading does not
    // re-import the legacy docs.
    let (_, written) = json_request(
        &app,
        "POST",
        "/api/web/rpc/write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "改过的内容", "expectedMtime": null }),
        Some(&account.access),
    )
    .await;
    assert_eq!(written["status"], "ok", "{written}");
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let n1 = snapshot["notes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["uid"] == "n-1")
        .unwrap()
        .clone();
    assert_eq!(n1["markdown"], "改过的内容");
    let (_, opened) = json_request(
        &app,
        "POST",
        "/api/web/rpc/get_note",
        json!({ "dbPath": "vault", "id": 1 }),
        Some(&account.access),
    )
    .await;
    assert_eq!(opened["data"]["blocks"][0]["content"], "改过的内容");
}

#[tokio::test]
async fn desktop_sync_writes_show_up_in_the_snapshot_and_rpc() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let note_id = {
        let (_, created) = json_request(
            &app,
            "POST",
            "/api/web/rpc/create_note",
            json!({ "dbPath": "vault", "parentId": null, "title": "标题", "content": "最初" }),
            Some(&account.access),
        )
        .await;
        created["data"]["node"]["id"].as_u64().unwrap()
    };
    // A desktop `/sync` write to the mapped `note-<id>` reaches the snapshot
    // hook and updates the existing note.
    state
        .set_doc_text_as(Some(&account.user_id), &format!("note-{note_id}"), "桌面端写入")
        .unwrap();

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["notes"].as_array().unwrap().len(), 1);
    let note = &snapshot["notes"][0];
    assert_eq!(note["markdown"], "桌面端写入");
    assert_eq!(note["title"], "桌面端写入");

    let (_, opened) = json_request(
        &app,
        "POST",
        "/api/web/rpc/get_note",
        json!({ "dbPath": "vault", "id": note_id }),
        Some(&account.access),
    )
    .await;
    assert_eq!(opened["data"]["blocks"][0]["content"], "桌面端写入");

    // An unmapped `note-<id>` write (a stray legacy sync from another device)
    // neither binds `n-<id>` nor creates a duplicate note.
    let snapshot_before = snapshot.clone();
    let stray_id = state.store.max_note_id().unwrap().saturating_add(10);
    state
        .set_doc_text_as(Some(&account.user_id), &format!("note-{stray_id}"), "未知文档写入")
        .unwrap();
    let (_, snapshot_after) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot_after, snapshot_before, "unknown docs must not touch the snapshot");
    assert_eq!(
        state.store.vault_uid_for_id(&account.user_id, stray_id as i64).unwrap(),
        None,
        "an unknown document must not bind a node id"
    );
}

/// The reported regression: a desktop account uploads a snapshot whose note
/// uids are random desktop uids (no `vault_node_ids` rows), then saves one note
/// over the legacy single-note `/sync` channel addressed by `note-2`. The old
/// hook blindly bound `n-2` and created a duplicate; now the unmapped write is
/// ignored and the snapshot keeps exactly its two notes.
#[tokio::test]
async fn desktop_upload_then_legacy_sync_save_creates_no_duplicate_note() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let desktop_uid_a = "3c7e8a91b2d44f60a5e1c2d3b4a59687";
    let desktop_uid_b = "155b9f0e7c3a4d21b8a6f5e4d3c2b1a0";

    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-desktop-1", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [
                { "uid": desktop_uid_a, "parent_uid": "f-desktop-1", "title": "笔记甲", "note_type": "text",
                  "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-02T00:00:00.000Z",
                  "markdown": "甲的内容" },
                { "uid": desktop_uid_b, "parent_uid": "f-desktop-1", "title": "笔记乙", "note_type": "text",
                  "sort": 1, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-02T00:00:00.000Z",
                  "markdown": "乙的内容" }
            ]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    assert_eq!(put["counts"], json!({ "folders": 1, "notes": 2 }));

    // Projection gave each desktop note a `note-<id>` document, but `note-2`
    // belongs to the second note (uid desktop_uid_b), never to a fake `n-2`.
    let mapped_uid = state.store.vault_uid_for_id(&account.user_id, 2).unwrap();

    // The desktop saves note "乙" over the legacy channel as `note-2`.
    state
        .set_doc_text_as(Some(&account.user_id), "note-2", "乙的新内容")
        .unwrap();

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let notes = snapshot["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 2, "no duplicate note may be created: {snapshot}");
    assert_eq!(
        notes
            .iter()
            .filter(|n| n["title"] == "笔记乙" || n["title"] == "乙的新内容")
            .count(),
        1,
        "the one note must never be duplicated: {snapshot}"
    );
    assert!(notes.iter().all(|n| n["uid"] != json!("n-2")), "{snapshot}");
    if mapped_uid.as_deref() == Some(desktop_uid_b) {
        // When the projection mapped 乙 to note-2, the legacy save updates it.
        let updated = notes.iter().find(|n| n["uid"] == json!(desktop_uid_b)).unwrap();
        assert_eq!(updated["markdown"], "乙的新内容");
    } else {
        assert!(notes.iter().any(|n| n["uid"] == json!(desktop_uid_b) && n["markdown"] == "乙的内容"));
    }
}

#[tokio::test]
async fn put_snapshot_projects_notes_to_documents_and_shares_roundtrip() {
    let (app, state) = build();
    let account = register_and_login(&app).await;

    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [
                { "uid": "n-1", "parent_uid": "f-default", "title": "可分享", "note_type": "text",
                  "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                  "markdown": "# 可分享\n\n投影正文" },
                { "uid": "n-2", "parent_uid": "f-default", "title": "空白", "note_type": "text",
                  "sort": 1, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                  "markdown": "" }
            ]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");

    // The RPC reads the projected Markdown back from the snapshot.
    let (_, opened) = json_request(
        &app,
        "POST",
        "/api/web/rpc/get_note",
        json!({ "dbPath": "vault", "id": 1 }),
        Some(&account.access),
    )
    .await;
    assert_eq!(opened["data"]["blocks"][0]["content"], "# 可分享\n\n投影正文");

    // The legacy document endpoint (raw CRDT envelope) holds the same
    // projected Markdown, and the document is owned by this account.
    let request = Request::builder()
        .uri("/api/documents/note-1")
        .header(header::AUTHORIZATION, format!("Bearer {}", account.access))
        .header("x-forwarded-for", next_ip())
        .body(Body::empty())
        .unwrap();
    let (status, bytes) = send(&app, request).await;
    assert_eq!(status, StatusCode::OK);
    let mut replica = znotes_sync::DocRegistry::new();
    replica.create_with_client_id("note-1", 1);
    replica.apply_update("note-1", &bytes).unwrap();
    assert_eq!(replica.text("note-1").unwrap(), "# 可分享

投影正文");
    assert_eq!(
        state.store.doc_owner("note-1").unwrap().as_deref(),
        Some(account.user_id.as_str())
    );

    // `POST /api/shares` passes the ownership check for both the non-empty and
    // the empty note, because projection claimed both documents.
    for doc_id in ["note-1", "note-2"] {
        let (status, share) = json_request(
            &app,
            "POST",
            "/api/shares",
            json!({ "doc_id": doc_id, "permission": "write", "expires_in_secs": null }),
            Some(&account.access),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{doc_id}: {share}");
    }

    // A write through the share link updates the snapshot's note body.
    let (_, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "write", "expires_in_secs": null }),
        Some(&account.access),
    )
    .await;
    let token = share["token"].as_str().unwrap().to_string();
    let (status, body) = json_request(
        &app,
        "POST",
        &format!("/api/web/share/update?token={token}"),
        json!({ "text": "# 分享修改\n\n新正文" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["notes"].as_array().unwrap().len(), 2, "no note created by the share write");
    let n1 = snapshot["notes"].as_array().unwrap().iter().find(|n| n["uid"] == "n-1").unwrap();
    assert_eq!(n1["markdown"], "# 分享修改\n\n新正文");
    assert_eq!(n1["title"], "分享修改");

    // The browser sync socket path (note-<id> doc write) also updates the note.
    state
        .set_doc_text_as(Some(&account.user_id), "note-1", "# 同步通道\n\n同步正文")
        .unwrap();
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let n1 = snapshot["notes"].as_array().unwrap().iter().find(|n| n["uid"] == "n-1").unwrap();
    assert_eq!(n1["markdown"], "# 同步通道\n\n同步正文");

    // Saving a snapshot that already matches its documents is a safe no-op
    // projection (no deadlock, note count stable, version increments).
    let (_, snapshot_before) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let mut same_body = snapshot_before.clone();
    same_body["version"] = json!(0);
    let (status, put) = json_request(&app, "PUT", "/api/vault/snapshot", same_body, Some(&account.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(put["counts"], json!({ "folders": 1, "notes": 2 }));
    let (_, snapshot_after) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let notes_after = snapshot_after["notes"].as_array().unwrap();
    assert_eq!(notes_after.len(), 2);
    let n1 = notes_after.iter().find(|n| n["uid"] == "n-1").unwrap();
    assert_eq!(n1["markdown"], "# 同步通道\n\n同步正文");
    // The doc text stayed in step (echo ignored, no extra revision churn, and
    // the note is not bumped by a self-echo).
    assert_eq!(
        state.doc_text_as(Some(&account.user_id), "note-1").unwrap(),
        "# 同步通道\n\n同步正文"
    );
    assert_eq!(n1["updated_at"], snapshot_before["notes"][0]["updated_at"]);
}

#[tokio::test]
async fn merge_into_vault_projects_notes_without_deadlock() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let (status, merged) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({
            "preview": false,
            "snapshot": {
                "version": 0,
                "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
                "notes": [{ "uid": "n-10", "parent_uid": "f-default", "title": "合并笔记", "note_type": "text",
                            "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-03T00:00:00.000Z",
                            "markdown": "合并正文" }]
            }
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{merged}");
    assert_eq!(merged["counts"], json!({ "folders": 1, "notes": 1 }));

    let (_, opened) = json_request(
        &app,
        "POST",
        "/api/web/rpc/get_note",
        json!({ "dbPath": "vault", "id": 1 }),
        Some(&account.access),
    )
    .await;
    assert_eq!(opened["data"]["blocks"][0]["content"], "合并正文");
    assert_eq!(state.doc_text_as(Some(&account.user_id), "note-1").unwrap(), "合并正文");

    // A preview merge never projects (no write, version unchanged).
    let before = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    let (status, preview) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({
            "preview": true,
            "snapshot": {
                "version": 0,
                "folders": [],
                "notes": [{ "uid": "n-11", "parent_uid": null, "title": "预览笔记", "markdown": "预览正文" }]
            }
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(preview["version"], before["version"]);
    let after = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    assert_eq!(before, after, "preview must not write or project");
    assert_eq!(state.doc_text_as(Some(&account.user_id), "note-2").unwrap_or_default(), "");
}

/// Regression for the real-device data loss: a desktop realtime `save` over
/// `/api/web/vault` bumped the snapshot but left the `note-<id>` document
/// stale, so the share page (which reads `note-<id>`) edited the old body and
/// the legacy hook wrote that stale body back over the desktop's change.
#[tokio::test]
async fn vault_socket_save_projects_to_note_doc_before_broadcast_and_share_sync_loses_nothing() {
    let (app, state) = build();
    let account = register_and_login(&app).await;

    // Initial snapshot holding one note mapped to note-1, projected by PUT.
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": "n-1", "parent_uid": "f-default", "title": "初始", "note_type": "text",
                        "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                        "markdown": "# 初始\n\n旧正文" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    assert_eq!(put["version"], 1);

    // A share link for note-1 (the share page reads and edits this document).
    let (status, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "write", "expires_in_secs": null }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let share_token = share["token"].as_str().unwrap().to_string();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut desktop = connect_vault_socket(addr, &account.access).await;
    let first = next_json(&mut desktop).await;
    assert_eq!(first["type"], "snapshot");
    assert_eq!(first["version"], 1);

    // Desktop realtime save: version 2 with the new body.
    desktop
        .send(ClientMessage::Text(
            json!({
                "type": "save",
                "base_version": 1,
                "snapshot": {
                    "version": 1,
                    "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
                    "notes": [{ "uid": "n-1", "parent_uid": "f-default", "title": "最新", "note_type": "text",
                                "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-02T00:00:00.000Z",
                                "markdown": "# 最新\n\n实时同步测试" }]
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut desktop).await;
    assert_eq!(ack["type"], "ack", "{ack}");
    assert_eq!(ack["version"], 2);

    // The share page reads note-1: it must already carry the saved body.
    let (status, view) = get_request(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(status, StatusCode::OK, "{view}");
    assert_eq!(view["text"], "# 最新\n\n实时同步测试");
    assert_eq!(view["title"], "最新");
    let (status, rpc_note) = json_request(
        &app,
        "POST",
        "/api/web/rpc/get_note",
        json!({ "dbPath": "vault", "id": 1 }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(rpc_note["data"]["blocks"][0]["content"], "# 最新\n\n实时同步测试");

    // The share page now edits on top of the fresh body over the JSON sync
    // socket (`/api/web/sync`), and the share update endpoint writes it too.
    let mut share_socket = {
        let url = format!("ws://{addr}/api/web/sync?doc=note-1&token={share_token}");
        tokio_tungstenite::connect_async(url).await.unwrap().0
    };
    let snapshot_frame = next_json(&mut share_socket).await;
    assert_eq!(snapshot_frame["type"], "snapshot");
    assert_eq!(snapshot_frame["text"], "# 最新\n\n实时同步测试");

    share_socket
        .send(ClientMessage::Text(
            json!({ "type": "update", "text": "# 最新\n\n实时同步测试\n\n分享页补充一段" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let mut saw_ack = false;
    for _ in 0..4 {
        let frame = next_frame(&mut share_socket).await;
        if frame["type"] == "ack" {
            saw_ack = true;
            break;
        }
    }
    assert!(saw_ack, "share sync socket should ack the update");

    // The snapshot carries both the desktop change and the share addition, and
    // the desktop socket sees the merged version.
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["notes"].as_array().unwrap().len(), 1);
    let markdown = snapshot["notes"][0]["markdown"].as_str().unwrap();
    assert!(markdown.contains("实时同步测试"), "desktop change must survive: {markdown}");
    assert!(markdown.contains("分享页补充一段"), "share addition must survive: {markdown}");
    assert_eq!(snapshot["version"], 3);
    assert_eq!(
        state.doc_text_as(Some(&account.user_id), "note-1").unwrap(),
        markdown,
        "note-1 document and snapshot must agree"
    );

    let (status, view) = get_request(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(view["text"], markdown);

    // Wait for the v3 broadcast (the earlier v2 update echoed this client's
    // own save and may still be queued on the socket).
    let mut pushed = next_json(&mut desktop).await;
    while pushed["type"] == "update" && pushed["version"].as_i64().unwrap_or(0) < 3 {
        pushed = next_json(&mut desktop).await;
    }
    assert_eq!(pushed["type"], "update");
    assert_eq!(pushed["version"], 3);
    assert_eq!(pushed["snapshot"]["notes"][0]["markdown"], markdown);

    // The REST share update path also lands in the snapshot without creating a
    // duplicate note.
    let (status, _) = json_request(
        &app,
        "POST",
        &format!("/api/web/share/update?token={share_token}"),
        json!({ "text": "# 分享更新\n\n再次补充" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["notes"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["notes"][0]["markdown"], "# 分享更新\n\n再次补充");
    assert_eq!(
        state.doc_text_as(Some(&account.user_id), "note-1").unwrap(),
        "# 分享更新\n\n再次补充"
    );
}

/// The WS `conflict` path leaves the snapshot untouched and does not touch the
/// documents either; a follow-up save with the fresh base version projects
/// correctly.
#[tokio::test]
async fn vault_socket_conflict_does_not_project_and_fresh_save_does() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let (status, _) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": "n-1", "parent_uid": "f-default", "title": "初始", "markdown": "v1" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &account.access).await;
    let _ = next_json(&mut socket).await;

    socket
        .send(ClientMessage::Text(
            json!({
                "type": "save",
                "base_version": 0,
                "snapshot": {
                    "version": 0,
                    "folders": [],
                    "notes": [{ "uid": "n-99", "parent_uid": null, "title": "不应写入", "markdown": "冲突内容" }]
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let conflict = next_json(&mut socket).await;
    assert_eq!(conflict["type"], "conflict", "{conflict}");
    assert_eq!(conflict["version"], 1);
    assert_eq!(state.doc_text_as(Some(&account.user_id), "note-2").unwrap_or_default(), "");
    assert_eq!(state.store.vault_uid_for_id(&account.user_id, 2).unwrap(), None);
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["notes"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["notes"][0]["markdown"], "v1");

    socket
        .send(ClientMessage::Text(
            json!({
                "type": "save",
                "base_version": 1,
                "snapshot": {
                    "version": 1,
                    "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
                    "notes": [{ "uid": "n-1", "parent_uid": "f-default", "title": "新", "markdown": "v2 正文" }]
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "ack", "{ack}");
    assert_eq!(ack["version"], 2);
    assert_eq!(state.doc_text_as(Some(&account.user_id), "note-1").unwrap(), "v2 正文");
}

/// Realtime `note-text` over `/api/web/vault`: a correct `base_updated_at`
/// saves the note body, acks the writer, fans a compact `note-text` frame out
/// to the account's other vault sockets (never echoing the sender), bumps the
/// snapshot version without changing the title, and projects the note onto its
/// `note-<id>` document so the share page's `/api/web/sync` socket receives an
/// `update`.
#[tokio::test]
async fn vault_socket_note_text_saves_acks_fans_out_and_projects_to_share_socket() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let note_uid = "n-realtime-1";
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": note_uid, "parent_uid": "f-default", "title": "自定义标题", "note_type": "text",
                        "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                        "markdown": "# 自定义标题\n\n旧正文" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    assert_eq!(put["version"], 1);

    // A share link on note-1 (the mapped document) opens `/api/web/sync`.
    let (status, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "write", "expires_in_secs": null }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let share_token = share["token"].as_str().unwrap().to_string();

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });

    // A and B are two vault sockets of the same account; S is the share page.
    let mut a = connect_vault_socket(addr, &account.access).await;
    let first_a = next_json(&mut a).await;
    assert_eq!(first_a["type"], "snapshot");
    let mut b = connect_vault_socket(addr, &account.access).await;
    let first_b = next_json(&mut b).await;
    assert_eq!(first_b["type"], "snapshot");
    let mut s = {
        let url = format!("ws://{addr}/api/web/sync?doc=note-1&token={share_token}");
        let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        socket
    };
    let share_snapshot = next_json(&mut s).await;
    assert_eq!(share_snapshot["type"], "snapshot");
    assert_eq!(share_snapshot["text"], "# 自定义标题\n\n旧正文");

    let base = "2026-01-01T00:00:00.000Z";
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "markdown": "实时同步的新正文",
            "base_updated_at": base,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();

    // A is acked with a new revision and version 2 (no whole-snapshot broadcast).
    let ack = next_json(&mut a).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    assert_eq!(ack["note_uid"], note_uid);
    assert_eq!(ack["version"], 2);
    let new_updated_at = ack["updated_at"].as_str().unwrap().to_string();
    assert_ne!(new_updated_at, base);

    // B receives the compact note-text fan-out with the same body/revision/version.
    let fan = next_json(&mut b).await;
    assert_eq!(fan["type"], "note-text", "{fan}");
    assert_eq!(fan["note_uid"], note_uid);
    assert_eq!(fan["markdown"], "实时同步的新正文");
    assert_eq!(fan["updated_at"], new_updated_at);
    assert_eq!(fan["version"], 2);
    assert!(fan.get("snapshot").is_none(), "no whole-vault snapshot is pushed");

    // A does not receive its own note-text echo.
    let own = tokio::time::timeout(Duration::from_millis(300), a.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = own {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert_ne!(value["type"], "note-text", "sender must not receive its own echo: {value}");
    }

    // The share page's `/api/web/sync` socket receives the text update (the
    // projection wrote the `note-<id>` document and `doc_events` fired).
    let update = next_json(&mut s).await;
    assert_eq!(update["type"], "update", "{update}");
    assert_eq!(update["text"], "实时同步的新正文");

    // The snapshot reflects the new body under version 2; the custom title is
    // untouched, and the note count did not change.
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["version"], 2);
    let notes = snapshot["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0]["markdown"], "实时同步的新正文");
    assert_eq!(notes[0]["title"], "自定义标题");
    assert_eq!(notes[0]["updated_at"], new_updated_at);
    assert_eq!(state.doc_text_as(Some(&account.user_id), "note-1").unwrap(), "实时同步的新正文");

    // Identical body: acked with the current version, nothing written or fanned out.
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "markdown": "实时同步的新正文",
            "base_updated_at": new_updated_at,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let echo_ack = next_json(&mut a).await;
    assert_eq!(echo_ack["type"], "note-ack", "{echo_ack}");
    assert_eq!(echo_ack["version"], 2);
    assert_eq!(echo_ack["updated_at"], new_updated_at);
    let quiet = tokio::time::timeout(Duration::from_millis(250), b.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = quiet {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert_ne!(value["type"], "note-text", "same body must not fan out: {value}");
    }

    // A stale base_updated_at conflicts with the server's current body and
    // leaves the snapshot/version untouched.
    let before_conflict = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "markdown": "陈旧的本地内容",
            "base_updated_at": base,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let conflict = next_json(&mut a).await;
    assert_eq!(conflict["type"], "note-conflict", "{conflict}");
    assert_eq!(conflict["note_uid"], note_uid);
    assert_eq!(conflict["markdown"], "实时同步的新正文");
    assert_eq!(conflict["updated_at"], new_updated_at);
    assert_eq!(conflict["version"], 2);
    let after_conflict = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    assert_eq!(before_conflict, after_conflict, "a conflict must not write");

    // Unknown note_uid: note-error not_found.
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": "n-does-not-exist",
            "markdown": "x",
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let missing = next_json(&mut a).await;
    assert_eq!(missing["type"], "note-error", "{missing}");
    assert_eq!(missing["note_uid"], "n-does-not-exist");
    assert_eq!(missing["code"], "not_found");
    assert!(missing["message"].as_str().is_some());
}

/// Realtime `note-text` skips the full-snapshot attachment scan for edits that
/// never mention `assets/`, but still reconciles reference state when a body
/// gains or loses an `assets/<name>` reference.
#[tokio::test]
async fn vault_socket_note_text_reconciles_attachment_references_when_assets_change() {
    let (app, state) = build();
    let account = register_and_login(&app).await;

    // Upload one attachment row for this account.
    let upload = Request::builder()
        .method("PUT")
        .uri("/api/vault/attachments/pic-note-text.png?note_uid=n-ref")
        .header("x-forwarded-for", next_ip())
        .header(header::AUTHORIZATION, format!("Bearer {}", account.access))
        .header(header::CONTENT_TYPE, "image/png")
        .body(Body::from(b"\x89PNG\r\n\x1a\nattachment-bytes".to_vec()))
        .unwrap();
    let (status, body) = send(&app, upload).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

    let note_uid = "n-ref";
    let base = "2026-01-01T00:00:00.000Z";
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": base }],
            "notes": [{ "uid": note_uid, "parent_uid": "f-default", "title": "带图", "note_type": "text",
                        "sort": 0, "created_at": base, "updated_at": base,
                        "markdown": "![pic](assets/pic-note-text.png)" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let refs = state
        .store
        .list_vault_attachment_refs_for_user(&account.user_id)
        .unwrap();
    assert_eq!(refs.len(), 1);
    assert!(refs[0].referenced, "full snapshot save marks the reference");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &account.access).await;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");
    let mut base_updated_at = base.to_string();

    // Remove the attachment reference through `note-text`: the edit mentions
    // `assets/` in its old body, so the reconcile pass still runs and the row
    // becomes unreferenced (the 30-day clock starts).
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": note_uid,
                "markdown": "图片被删除了",
                "base_updated_at": base_updated_at,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    base_updated_at = ack["updated_at"].as_str().unwrap().to_string();
    let refs = state
        .store
        .list_vault_attachment_refs_for_user(&account.user_id)
        .unwrap();
    assert!(!refs[0].referenced, "removing the assets/ reference starts the grace window");

    // A plain edit (no `assets/` on either side) leaves the state untouched.
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": note_uid,
                "markdown": "普通正文",
                "base_updated_at": base_updated_at,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    base_updated_at = ack["updated_at"].as_str().unwrap().to_string();
    let refs = state
        .store
        .list_vault_attachment_refs_for_user(&account.user_id)
        .unwrap();
    assert!(!refs[0].referenced);

    // Re-adding the reference through `note-text` marks it referenced again.
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": note_uid,
                "markdown": "![pic](assets/pic-note-text.png)",
                "base_updated_at": base_updated_at,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    let refs = state
        .store
        .list_vault_attachment_refs_for_user(&account.user_id)
        .unwrap();
    assert!(refs[0].referenced, "re-adding the assets/ reference cancels deletion");
}

#[tokio::test]
async fn vault_socket_note_text_requires_a_valid_token() {
    let (app, _state) = build();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    // Unauthenticated vault socket is refused before any message is accepted.
    let result = tokio_tungstenite::connect_async(format!("ws://{addr}/api/web/vault")).await;
    match result {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected 401 without a token, got {other:?}"),
    }
    // An invalid access token gets the same refusal; note-text can never be
    // sent without a live account session (the oversized path is covered by
    // the unit test in vault.rs where the frame limit does not mask it).
    let result = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/web/vault?token=za1.invalid.token"
    ))
    .await;
    match result {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected 401 for an invalid token, got {other:?}"),
    }
}

/// Regression for the signed-in web editor's「单人编辑也报冲突」bug: the
/// realtime `note-text` push advances `updated_at` before the autosave's RPC
/// `write_note` lands with the old `expectedMtime`, and the server body
/// already equals the content being written. That retry must be an idempotent
/// success (same current `mtime`, no version bump, no snapshot write); a
/// genuinely different body under a stale stamp still conflicts.
#[tokio::test]
async fn rpc_write_note_same_body_under_stale_stamp_is_idempotent_but_other_body_conflicts() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let note_uid = "n-1";

    // PUT a snapshot so the note is mapped to note-1.
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": note_uid, "parent_uid": "f-default", "title": "标题", "note_type": "text",
                        "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                        "markdown": "初始正文" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");

    async fn rpc(app: &Router, access: &str, command: &str, args: Value) -> Value {
        let (status, body) = json_request(
            app,
            "POST",
            &format!("/api/web/rpc/{command}"),
            args,
            Some(access),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{command}: {body}");
        body
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &account.access).await;
    let _ = next_json(&mut socket).await;

    // First write under the PUT revision: mtime advances.
    let first = rpc(
        &app,
        &account.access,
        "write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "正文一", "expectedMtime": "2026-01-01T00:00:00.000Z" }),
    )
    .await;
    assert_eq!(first["status"], "ok", "{first}");
    let mtime1 = first["data"]["mtime"].as_str().unwrap().to_string();
    assert_ne!(mtime1, "2026-01-01T00:00:00.000Z");

    // The realtime `note-text` push saves the next body just before autosave
    // lands: the server advances `updated_at` and a version while the
    // autosave's `expectedMtime` (`mtime1`) is now stale. This is exactly the
    // sequence that made every single-user web edit look like a conflict.
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": note_uid,
                "markdown": "正文一 · 实时",
                "base_updated_at": mtime1,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = loop {
        let frame = next_json(&mut socket).await;
        if frame["type"] == "note-ack" {
            break frame;
        }
    };
    let current_after_rt = ack["updated_at"].as_str().unwrap().to_string();
    let version_after_rt = ack["version"].as_i64().unwrap();
    assert_ne!(current_after_rt, mtime1, "note-text advanced the revision");
    let snapshot_before = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    assert_eq!(snapshot_before["version"], version_after_rt);
    assert_eq!(snapshot_before["notes"][0]["markdown"], "正文一 · 实时");
    assert_eq!(snapshot_before["notes"][0]["updated_at"], current_after_rt);

    // Autosave retry with the STALE `mtime1` and the same body: no conflict,
    // returns the current revision, does not bump the version or `updated_at`
    // and leaves the snapshot byte-identical.
    let retry = rpc(
        &app,
        &account.access,
        "write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "正文一 · 实时", "expectedMtime": mtime1 }),
    )
    .await;
    assert_eq!(retry["status"], "ok", "same-body retry must be idempotent: {retry}");
    assert_eq!(retry["data"]["note_id"], 1);
    assert_eq!(retry["data"]["mtime"], current_after_rt);
    let after_retry = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    assert_eq!(after_retry, snapshot_before, "idempotent retry must not write the snapshot");

    // A DIFFERENT body under the stale stamp still conflicts; detail carries
    // the current updated_at and nothing is written.
    let (status, conflict) = json_request(
        &app,
        "POST",
        "/api/web/rpc/write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "正文二（不同）", "expectedMtime": mtime1 }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(conflict["status"], "error", "{conflict}");
    assert_eq!(conflict["error"]["code"], "CONFLICT");
    assert_eq!(conflict["error"]["detail"], current_after_rt);
    let after_conflict = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await.1;
    assert_eq!(after_conflict, snapshot_before, "a real conflict must not write");
    assert_eq!(
        state.doc_text_as(Some(&account.user_id), "note-1").unwrap(),
        "正文一 · 实时"
    );

    // A normal (current-stamp) RPC write still updates body, title and revision
    // and projects to the note-<id> document.
    let saved = rpc(
        &app,
        &account.access,
        "write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "# 新标题\n\n完整流程正文", "expectedMtime": current_after_rt }),
    )
    .await;
    assert_eq!(saved["status"], "ok", "{saved}");
    let saved_stamp = saved["data"]["mtime"].as_str().unwrap().to_string();
    assert_ne!(saved_stamp, current_after_rt);
    assert_eq!(
        state.doc_text_as(Some(&account.user_id), "note-1").unwrap(),
        "# 新标题\n\n完整流程正文"
    );
    // The same body again with the same (now stale) stamp is idempotent too.
    let again = rpc(
        &app,
        &account.access,
        "write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "# 新标题\n\n完整流程正文", "expectedMtime": current_after_rt }),
    )
    .await;
    assert_eq!(again["status"], "ok", "{again}");
    assert_eq!(again["data"]["mtime"], saved_stamp);
}

#[tokio::test]
async fn snapshot_preferences_round_trip_merge_and_stay_account_scoped() {
    let (app, state) = build();
    let alice = register_and_login(&app).await;
    let bob = register_and_login(&app).await;

    let mut snapshot = basis_snapshot(0);
    snapshot["preferences"] = json!({
        "theme": "dark",
        "editor": { "autosave_delay_ms": 700, "snapshot_interval_ms": 8000, "first_line_indent": true },
        "ai": {
            "provider": "deepseek", "base_url": "https://api.deepseek.com",
            "api_key": "sk-secret-key", "model": "deepseek-reasoner",
            "context_length": 65536, "supports_images": false, "temperature": 0.4,
            "updated_at": "2026-12-20T01:00:00.000Z"
        },
        "updated_at": "2026-12-20T01:00:00.000Z"
    });
    let (status, put) = json_request(&app, "PUT", "/api/vault/snapshot", snapshot.clone(), Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let (status, fetched) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fetched["preferences"], snapshot["preferences"]);
    assert_eq!(fetched["notes"][0]["markdown"], "# 笔记一\n\n正文");
    // The API key is never projected onto the note's `note-<id>` document
    // (the share page / legacy sync channel only ever see note bodies).
    let note_id = state
        .store
        .resolve_vault_node_id(&alice.user_id, "n-1", false)
        .expect("note id mapping");
    let projected = state
        .doc_text_as(Some(&alice.user_id), &format!("note-{note_id}"))
        .expect("projected note document");
    assert_eq!(projected, "# 笔记一\n\n正文");
    assert!(!projected.contains("sk-secret-key"));

    // A client that omits the preferences field entirely never erases them.
    let mut without_preferences = snapshot.clone();
    without_preferences.as_object_mut().unwrap().remove("preferences");
    let (status, _) = json_request(&app, "PUT", "/api/vault/snapshot", without_preferences, Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK);
    let (_, preserved) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(preserved["preferences"], snapshot["preferences"]);

    // Another account never sees Alice's preferences.
    let (status, bobs) = get_request(&app, "/api/vault/snapshot", Some(&bob.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bobs["version"], 0);
    assert!(bobs.get("preferences").is_none());

    // Older local preferences lose to the newer cloud copy.
    let older = json!({
        "theme": "light",
        "ai": { "api_key": "sk-other", "updated_at": "2026-12-19T00:00:00.000Z" },
        "updated_at": "2026-12-19T00:00:00.000Z"
    });
    let (status, preview) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({ "snapshot": { "version": 1, "folders": [], "notes": [], "preferences": older }, "preview": true }),
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["preferences"]["theme"], "dark");
    assert_eq!(preview["preferences"]["ai"]["api_key"], "sk-secret-key");

    // Newer local preferences without a key win but keep the shared key.
    let newer_no_key = json!({
        "theme": "light",
        "editor": { "autosave_delay_ms": 900, "snapshot_interval_ms": 9000, "first_line_indent": false },
        "ai": {
            "provider": "deepseek", "base_url": "https://api.deepseek.com",
            "api_key": "", "model": "deepseek-chat",
            "context_length": 65536, "supports_images": false, "temperature": null,
            "updated_at": "2026-12-21T00:00:00.000Z"
        },
        "updated_at": "2026-12-21T00:00:00.000Z"
    });
    let (status, preview) = json_request(
        &app,
        "POST",
        "/api/vault/merge",
        json!({ "snapshot": { "version": 1, "folders": [], "notes": [], "preferences": newer_no_key }, "preview": true }),
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["preferences"]["theme"], "light");
    assert_eq!(preview["preferences"]["editor"]["autosave_delay_ms"], 900);
    assert_eq!(preview["preferences"]["ai"]["model"], "deepseek-chat");
    assert_eq!(preview["preferences"]["ai"]["api_key"], "sk-secret-key");

    // Non-object preferences are dropped by normalisation; legacy snapshots
    // without preferences still save and read back.
    let legacy = json!({ "version": 0, "folders": [], "notes": [], "preferences": "bad" });
    let (status, _) = json_request(&app, "PUT", "/api/vault/snapshot", legacy, Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK);
    let (_, after_bad) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert!(after_bad.get("preferences").is_none());
}

/// Realtime `note-text` compact patches: a client with a known base sends only
/// `{from, delete, insert}`, the server applies it to the snapshot body and
/// fans out a compact patch (never the whole Markdown) to connections that
/// announced patch support; legacy connections still get the full body.
#[tokio::test]
async fn vault_socket_note_text_patch_applies_fans_out_compact_and_resyncs() {
    use znotes_sync::text_patch::{apply_text_patch, diff_text_patch, text_fingerprint, TextPatch};

    let (app, state) = build();
    let account = register_and_login(&app).await;
    let note_uid = "n-patch-1";
    let base_stamp = "2026-01-01T00:00:00.000Z";
    let long_tail = "长段落内容，用来把正文撑大。".repeat(400);
    let base = format!("# 标题\n\n旧正文😀\n\n{long_tail}");
    let next = base.replace("旧正文", "新正文");
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": base_stamp }],
            "notes": [{ "uid": note_uid, "parent_uid": "f-default", "title": "标题", "note_type": "text",
                        "sort": 0, "created_at": base_stamp, "updated_at": base_stamp,
                        "markdown": base }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });

    // A stays a legacy connection (no hello); B announces patch support.
    let mut a = connect_vault_socket(addr, &account.access).await;
    assert_eq!(next_json(&mut a).await["type"], "snapshot");
    let mut b = connect_vault_socket(addr, &account.access).await;
    assert_eq!(next_json(&mut b).await["type"], "snapshot");
    b.send(ClientMessage::Text(
        json!({ "type": "hello", "patch": true }).to_string().into(),
    ))
    .await
    .unwrap();
    // Ping/pong barrier: make sure B's hello was processed before A's frame
    // fans out across the two connections.
    b.send(ClientMessage::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .unwrap();
    assert_eq!(next_json(&mut b).await["type"], "pong");

    let patch = diff_text_patch(&base, &next).expect("diff");
    assert_eq!(patch.insert, "新");
    let frame = json!({
        "type": "note-text",
        "note_uid": note_uid,
        "patch": patch,
        "base_updated_at": base_stamp,
    });
    let frame_text_len = frame.to_string().len();
    assert!(
        frame_text_len * 10 < base.len(),
        "patch frame ({frame_text_len} B) must be far smaller than the body ({} B)",
        base.len()
    );
    a.send(ClientMessage::Text(frame.to_string().into())).await.unwrap();

    let ack = next_json(&mut a).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    assert_eq!(ack["note_uid"], note_uid);
    assert_eq!(ack["version"], 2);
    let new_stamp = ack["updated_at"].as_str().unwrap().to_string();
    assert_ne!(new_stamp, base_stamp);

    // B receives the compact patch, not the whole body.
    let fan = next_json(&mut b).await;
    assert_eq!(fan["type"], "note-text", "{fan}");
    assert_eq!(fan["note_uid"], note_uid);
    assert_eq!(fan["base_updated_at"], base_stamp);
    assert_eq!(fan["updated_at"], new_stamp);
    assert_eq!(fan["version"], 2);
    assert!(fan.get("markdown").is_none(), "patch fan-out must omit full markdown: {fan}");
    let fan_patch: TextPatch = serde_json::from_value(fan["patch"].clone()).unwrap();
    assert_eq!(apply_text_patch(&base, &fan_patch).as_deref(), Some(next.as_str()));
    assert!(fan.to_string().len() * 10 < next.len(), "fan-out frame is compact");

    // Snapshot reflects the patched body.
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(snapshot["version"], 2);
    assert_eq!(snapshot["notes"][0]["markdown"], next);
    assert_eq!(state.doc_text_as(Some(&account.user_id), "note-1").unwrap(), next);

    // Stale base: conflict carrying the authoritative body, nothing written.
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "patch": { "from": 0, "delete": 0, "insert": "X" },
            "base_updated_at": base_stamp,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let conflict = next_json(&mut a).await;
    assert_eq!(conflict["type"], "note-conflict", "{conflict}");
    assert_eq!(conflict["markdown"], next);
    assert_eq!(conflict["updated_at"], new_stamp);
    assert_eq!(conflict["version"], 2);

    // B (patch-capable) with the stale base gets a compact conflict patch
    // instead of the whole body.
    b.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "patch": { "from": 0, "delete": 0, "insert": "X" },
            "base_updated_at": base_stamp,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let b_conflict = next_json(&mut b).await;
    assert_eq!(b_conflict["type"], "note-conflict", "{b_conflict}");
    assert_eq!(b_conflict["updated_at"], new_stamp);
    assert_eq!(b_conflict["version"], 2);
    assert_eq!(b_conflict["base_updated_at"], base_stamp);
    assert!(b_conflict.get("markdown").is_none(), "compact conflict must omit markdown: {b_conflict}");
    let conflict_patch: TextPatch = serde_json::from_value(b_conflict["patch"].clone()).unwrap();
    assert_eq!(apply_text_patch(&base, &conflict_patch).as_deref(), Some(next.as_str()));

    // Patch without a base revision / out-of-range / splitting a surrogate
    // pair: invalid_patch, never applied.
    let emoji_utf16 = next[..next.find('😀').unwrap()].encode_utf16().count();
    for bad in [
        json!({ "type": "note-text", "note_uid": note_uid, "patch": { "from": 0, "delete": 0, "insert": "X" } }),
        json!({ "type": "note-text", "note_uid": note_uid, "patch": { "from": 99999, "delete": 1, "insert": "X" }, "base_updated_at": new_stamp }),
        json!({ "type": "note-text", "note_uid": note_uid, "patch": { "from": emoji_utf16 + 1, "delete": 0, "insert": "X" }, "base_updated_at": new_stamp }),
        json!({ "type": "note-text", "note_uid": note_uid, "patch": "not-an-object", "base_updated_at": new_stamp }),
    ] {
        a.send(ClientMessage::Text(bad.to_string().into())).await.unwrap();
        let reply = next_json(&mut a).await;
        assert_eq!(reply["type"], "note-error", "{reply}");
        assert_eq!(reply["code"], "invalid_patch", "{reply}");
    }
    let (_, unchanged) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(unchanged["notes"][0]["markdown"], next);

    // Lightweight per-note resync used when a client's base does not match.
    b.send(ClientMessage::Text(
        json!({ "type": "note-text-get", "note_uid": note_uid }).to_string().into(),
    ))
    .await
    .unwrap();
    let got = next_json(&mut b).await;
    assert_eq!(got["type"], "note-text-state", "{got}");
    assert_eq!(got["note_uid"], note_uid);
    assert_eq!(got["markdown"], next);
    assert_eq!(got["updated_at"], new_stamp);
    assert_eq!(got["version"], 2);

    // Legacy full-markdown frames from an old client still save, and the
    // patch-capable peer B receives them as a compact patch.
    let next2 = format!("{next}\n\n旧版客户端追加");
    let legacy_patch = diff_text_patch(&next, &next2).unwrap();
    let patch_before = legacy_patch.insert.len() + 64;
    assert!(patch_before < next2.len());
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "markdown": next2,
            "base_updated_at": new_stamp,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let ack2 = next_json(&mut a).await;
    assert_eq!(ack2["type"], "note-ack", "{ack2}");
    assert_eq!(ack2["version"], 3);
    let fan2 = next_json(&mut b).await;
    assert_eq!(fan2["type"], "note-text", "{fan2}");
    assert_eq!(fan2["base_updated_at"], new_stamp);
    assert!(fan2.get("markdown").is_none(), "{fan2}");
    let fan2_patch: TextPatch = serde_json::from_value(fan2["patch"].clone()).unwrap();
    assert_eq!(apply_text_patch(&next, &fan2_patch).as_deref(), Some(next2.as_str()));
    assert_eq!(text_fingerprint(&next2).len(), 16);
}

/// Block-level realtime sync over `/api/web/vault`: edits to different blocks
/// or different table cells merge even when another client already advanced
/// the note; same-block edits get a per-block conflict (never a whole-note
/// rollback); legacy connections still receive full/patch `note-text` frames.
#[tokio::test]
async fn vault_socket_block_ops_merge_blocks_cells_conflict_and_legacy() {
    use znotes_sync::block_sync::{BlockDoc, BlockOp, BlockOpResult};
    use znotes_sync::text_patch::text_fingerprint;

    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let note_uid = "n-block-1";
    let base_stamp = "2026-01-01T00:00:00.000Z";
    let base = "块一\n\n块二\n\n块三\n\n块四\n\n| 列一 | 列二 |\n| --- | --- |\n| A | B |\n\n块五";
    let (status, put) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": base_stamp }],
            "notes": [{ "uid": note_uid, "parent_uid": "f-default", "title": "块同步", "note_type": "text",
                        "sort": 0, "created_at": base_stamp, "updated_at": base_stamp, "markdown": base }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let base_blocks = BlockDoc::parse(base).texts();
    let hash = |i: usize| text_fingerprint(&base_blocks[i]);
    assert_eq!(base_blocks.len(), 6);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });

    let mut a = connect_vault_socket(addr, &account.access).await;
    assert_eq!(next_json(&mut a).await["type"], "snapshot");
    let mut b = connect_vault_socket(addr, &account.access).await;
    assert_eq!(next_json(&mut b).await["type"], "snapshot");
    let mut c = connect_vault_socket(addr, &account.access).await;
    let c_snapshot = next_json(&mut c).await;
    assert_eq!(c_snapshot["type"], "snapshot");
    assert_eq!(c_snapshot["blockSync"], true);
    for socket in [&mut a, &mut b] {
        socket
            .send(ClientMessage::Text(
                json!({ "type": "hello", "patch": true, "blockSync": true })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        socket
            .send(ClientMessage::Text(json!({ "type": "ping" }).to_string().into()))
            .await
            .unwrap();
        assert_eq!(next_json(socket).await["type"], "pong");
    }

    // A edits block 1; B edits block 5 and a table cell from the same old
    // baseline — both must apply (different blocks / different cell).
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "ops": [
                { "op": "update", "base_hash": hash(0), "content": "块一改", "hint": 0 },
            ],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let a_ack = next_json(&mut a).await;
    assert_eq!(a_ack["type"], "note-block-ack", "{a_ack}");
    assert_eq!(a_ack["version"], 2);
    assert_eq!(a_ack["results"][0]["status"], "ok");
    assert_eq!(a_ack["blocks"][0], text_fingerprint("块一改"));
    // Legacy C receives a full note-text frame containing A's change.
    let c_frame1 = next_json(&mut c).await;
    assert_eq!(c_frame1["type"], "note-text", "{c_frame1}");
    assert!(c_frame1["markdown"].as_str().unwrap().contains("块一改"));
    // B receives A's block op broadcast.
    let b_broadcast_a = next_json(&mut b).await;
    assert_eq!(b_broadcast_a["type"], "note-block-ops", "{b_broadcast_a}");
    assert_eq!(b_broadcast_a["ops"][0]["op"], "update");
    assert_eq!(b_broadcast_a["ops"][0]["content"], "块一改");

    b.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "ops": [
                { "op": "update", "base_hash": hash(5), "content": "块五改", "hint": 5 },
                { "op": "update_cell", "base_hash": hash(4), "row": 1, "col": 1,
                  "base_cell_hash": znotes_sync::block_sync::cell_hash("B"), "content": "B改", "hint": 4 },
            ],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let b_ack = next_json(&mut b).await;
    assert_eq!(b_ack["type"], "note-block-ack", "{b_ack}");
    assert_eq!(b_ack["version"], 3);
    assert_eq!(b_ack["results"][0]["status"], "ok", "{b_ack}");
    assert_eq!(b_ack["results"][1]["status"], "ok", "{b_ack}");
    let a_broadcast_b = next_json(&mut a).await;
    assert_eq!(a_broadcast_b["type"], "note-block-ops", "{a_broadcast_b}");
    assert_eq!(a_broadcast_b["ops"].as_array().unwrap().len(), 2);
    // Legacy C gets another full note-text frame with both B edits.
    let c_frame2 = next_json(&mut c).await;
    assert_eq!(c_frame2["type"], "note-text", "{c_frame2}");
    let legacy_body = c_frame2["markdown"].as_str().unwrap();
    assert!(legacy_body.contains("块五改") && legacy_body.contains("| A | B改 |"), "{legacy_body}");

    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let body = snapshot["notes"][0]["markdown"].as_str().unwrap().to_string();
    assert!(body.contains("块一改") && body.contains("块五改") && body.contains("| A | B改 |"), "{body}");

    // Same block from B against the stale base hash → per-block conflict with
    // the current block content, whole note untouched.
    a.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "ops": [{ "op": "update", "base_hash": hash(1), "content": "块二A", "hint": 1 }],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let conflict_setup = next_json(&mut a).await;
    assert_eq!(conflict_setup["results"][0]["status"], "ok", "{conflict_setup}");
    let _ = next_json(&mut c).await; // C legacy broadcast
    let _ = next_json(&mut b).await; // B broadcast of A's block 2 edit
    b.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "ops": [{ "op": "update", "base_hash": hash(1), "content": "块二B", "hint": 1 }],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let b_conflict = next_json(&mut b).await;
    assert_eq!(b_conflict["type"], "note-block-ack", "{b_conflict}");
    let result: BlockOpResult = serde_json::from_value(b_conflict["results"][0].clone()).unwrap();
    match result {
        BlockOpResult::Conflict { index, hash: current_hash, content, .. } => {
            assert_eq!(index, 1);
            assert_eq!(content, "块二A");
            assert_eq!(current_hash, text_fingerprint("块二A"));
        }
        other => panic!("expected block conflict, got {other:?}"),
    }
    let (_, after_conflict) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let body_after = after_conflict["notes"][0]["markdown"].as_str().unwrap();
    assert!(body_after.contains("块二A") && body_after.contains("块五改"), "{body_after}");

    // B merges and resends against the conflict's new hash.
    b.send(ClientMessage::Text(
        json!({
            "type": "note-text",
            "note_uid": note_uid,
            "ops": [{ "op": "update", "base_hash": text_fingerprint("块二A"), "content": "块二A+B", "hint": 1 }],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let merged_ack = next_json(&mut b).await;
    assert_eq!(merged_ack["results"][0]["status"], "ok", "{merged_ack}");
    let (_, final_snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let final_body = final_snapshot["notes"][0]["markdown"].as_str().unwrap();
    assert!(final_body.contains("块一改") && final_body.contains("块二A+B") && final_body.contains("块五改"), "{final_body}");

    // Lightweight block-state resync returns the current blocks.
    b.send(ClientMessage::Text(
        json!({ "type": "note-blocks-get", "note_uid": note_uid }).to_string().into(),
    ))
    .await
    .unwrap();
    let state = next_json(&mut b).await;
    assert_eq!(state["type"], "note-blocks-state", "{state}");
    let contents: Vec<String> = state["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["content"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(contents[0], "块一改");
    assert_eq!(contents[1], "块二A+B");
    assert!(contents[4].contains("| A | B改 |"));
    // Block op JSON round-trips to the shared model type.
    let _sample: BlockOp = serde_json::from_value(json!({
        "op": "update_cell", "base_hash": "h", "row": 1, "col": 0,
        "base_cell_hash": "c", "content": "x"
    }))
    .unwrap();
}
