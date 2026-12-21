//! End-to-end tests for the ephemeral presence relay (online cursors /
//! selections) over the two JSON realtime sockets:
//! `/api/web/vault?token=…` (account devices / browser tabs) and
//! `/api/web/sync?doc=…&token=…` (legacy note sockets and share guests).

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
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use tower::ServiceExt;

use znotes_server::presence::{self, account_room, PresenceHub};
use znotes_server::store::Store;
use znotes_server::{router, AppState};
use znotes_sync::collab::{cursor_color, PRESENCE_TTL_MS};

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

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
    format!("198.18.{}.{}", (id / 250) % 250, id % 250 + 1)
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
}

async fn register_and_login(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("presence{id}@example.com");
    let password = "Presence-Test-Pass-42!";
    let (status, _) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": password }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": password,
            "device_id": format!("presence-device-{id}"),
            "device_name": "测试设备",
            "platform": "desktop",
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login: {body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        user_id: body["user_id"].as_str().unwrap().to_string(),
        email,
    }
}

async fn serve(app: &Router) -> std::net::SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    addr
}

async fn next_frame(socket: &mut Socket) -> Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("presence socket timed out")
            .expect("socket open")
            .expect("frame");
        match frame {
            ClientMessage::Text(text) => return serde_json::from_str(text.as_str()).unwrap(),
            ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
            other => panic!("unexpected frame: {other:?}"),
        }
    }
}

/// Next frame that is not the 25 s server heartbeat.
async fn next_json(socket: &mut Socket) -> Value {
    loop {
        let value = next_frame(socket).await;
        if value["type"] == "ping" {
            continue;
        }
        return value;
    }
}

/// Read until a frame of `kind` arrives (with a bounded number of frames).
async fn wait_for_type(socket: &mut Socket, kind: &str) -> Value {
    for _ in 0..20 {
        let value = next_json(socket).await;
        if value["type"] == kind {
            return value;
        }
    }
    panic!("did not receive a {kind} frame");
}

/// Collect up to `want` frames (in arrival order, skipping heartbeats) so a
/// test can assert on both of two frames whose relative order is not fixed.
async fn collect_frames(socket: &mut Socket, want: usize) -> Vec<Value> {
    let mut frames = Vec::new();
    for _ in 0..want {
        frames.push(next_json(socket).await);
    }
    frames
}

/// Assert that no presence frame (`presence` / `presence-snapshot` /
/// `presence-leave`) arrives on the socket within `ms` milliseconds.
async fn expect_no_presence(socket: &mut Socket, ms: u64) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return;
        }
        match tokio::time::timeout(deadline - now, socket.next()).await {
            Err(_) => return,
            Ok(Some(Ok(ClientMessage::Text(text)))) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if matches!(
                    value["type"].as_str(),
                    Some("presence" | "presence-snapshot" | "presence-leave")
                ) {
                    panic!("unexpected presence frame: {value}");
                }
            }
            Ok(Some(Ok(_))) => continue,
            Ok(_) => return,
        }
    }
}

async fn connect_vault(addr: std::net::SocketAddr, token: &str) -> Socket {
    let url = format!("ws://{addr}/api/web/vault?token={token}");
    let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let mut socket = socket;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");
    socket
}

async fn connect_sync(addr: std::net::SocketAddr, doc: &str, token: &str) -> Socket {
    let url = format!("ws://{addr}/api/web/sync?doc={doc}&token={token}");
    let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let mut socket = socket;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");
    socket
}

async fn send_presence(socket: &mut Socket, note_uid: &str, anchor: i64, head: i64, section: &str, name: Option<&str>) {
    let mut message = json!({
        "type": "presence",
        "note_uid": note_uid,
        "cursor": { "anchor": anchor, "head": head },
        "section": section,
    });
    if let Some(name) = name {
        message["name"] = json!(name);
    }
    socket
        .send(ClientMessage::Text(message.to_string().into()))
        .await
        .unwrap();
}

#[tokio::test]
async fn vault_sockets_relay_presence_snapshot_leave_and_disconnect() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let addr = serve(&app).await;
    let note_uid = "3c7e8a91b2d44f60a5e1c2d3b4a59687";

    let mut alice = connect_vault(addr, &account.access).await;
    let mut bob = connect_vault(addr, &account.access).await;

    // A publishes its cursor first: nobody else is in the room yet, so the
    // only frame A gets is its own (empty) presence snapshot.
    send_presence(&mut alice, note_uid, 5, 9, "第一段", Some("伪造名字")).await;
    let alice_snapshot = wait_for_type(&mut alice, "presence-snapshot").await;
    assert_eq!(alice_snapshot["peers"], json!([]));
    let alice_client = alice_snapshot["client_id"].as_u64().unwrap();
    assert_ne!(alice_client, 0);

    // B joins: its snapshot lists A with the server-assigned id, colour and
    // the forced account email (the client-sent name is ignored).
    send_presence(&mut bob, note_uid, 2, 2, "开头", Some("ignored")).await;
    let snapshot = wait_for_type(&mut bob, "presence-snapshot").await;
    assert_eq!(snapshot["note_uid"], note_uid);
    let bob_client = snapshot["client_id"].as_u64().unwrap();
    assert_ne!(bob_client, alice_client);
    let peers = snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0]["client_id"], alice_client);
    assert_eq!(peers[0]["color"], cursor_color(alice_client));
    assert_eq!(peers[0]["name"], account.email, "account name is forced to the email");
    // Device is resolved server-side from the session's device row
    // (`device_name: 测试设备`, platform `desktop` → unknown platform appended).
    let device = peers[0]["device"].as_str().unwrap();
    assert!(device.contains("测试设备"), "vault presence carries the device name: {peers:?}");
    assert!(device.contains('·'), "device describes name and platform: {device}");
    assert_eq!(peers[0]["cursor"], json!({ "anchor": 5, "head": 9 }));
    assert_eq!(peers[0]["section"], "第一段");
    assert!(peers[0]["at_ms"].as_i64().unwrap() > 0);

    // A receives B's incremental presence (same client id as B's snapshot).
    let bob_at_alice = wait_for_type(&mut alice, "presence").await;
    assert_eq!(bob_at_alice["note_uid"], note_uid);
    assert_eq!(bob_at_alice["client_id"], bob_client);
    assert_eq!(bob_at_alice["color"], cursor_color(bob_client));
    assert_eq!(bob_at_alice["name"], account.email);
    assert!(bob_at_alice["device"].as_str().unwrap().contains("测试设备"));
    assert_eq!(bob_at_alice["cursor"], json!({ "anchor": 2, "head": 2 }));

    // A never sees its own presence echoed back: its next non-ping frame after
    // sending a refresh is only the heartbeat (checked via a short timeout).
    send_presence(&mut alice, note_uid, 7, 7, "第二段", None).await;
    let refreshed = wait_for_type(&mut bob, "presence").await;
    assert_eq!(refreshed["cursor"], json!({ "anchor": 7, "head": 7 }));
    assert_eq!(refreshed["section"], "第二段");
    let echo = tokio::time::timeout(Duration::from_millis(300), alice.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = echo {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert!(
            value["type"] != "presence" && value["type"] != "presence-snapshot",
            "a client must not receive its own presence: {value}"
        );
    }

    // Explicit leave reaches the peer.
    alice
        .send(ClientMessage::Text(json!({ "type": "presence-leave" }).to_string().into()))
        .await
        .unwrap();
    let leave = wait_for_type(&mut bob, "presence-leave").await;
    assert_eq!(leave["note_uid"], note_uid);
    assert_eq!(leave["client_id"], alice_client);

    // Re-join, then disconnect abruptly: the server announces the leave.
    send_presence(&mut alice, note_uid, 1, 1, "", None).await;
    let rejoin = wait_for_type(&mut bob, "presence").await;
    assert_eq!(rejoin["client_id"], alice_client);
    drop(alice);
    let gone = wait_for_type(&mut bob, "presence-leave").await;
    assert_eq!(gone["client_id"], alice_client);
    let _ = note_uid;
}

#[tokio::test]
async fn expired_presence_is_dropped_from_snapshots_and_announced() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let addr = serve(&app).await;
    let note_uid = "n-ttl";

    let mut bob = connect_vault(addr, &account.access).await;
    send_presence(&mut bob, note_uid, 1, 1, "开头", None).await;
    let bob_snapshot = wait_for_type(&mut bob, "presence-snapshot").await;
    assert_eq!(bob_snapshot["peers"], json!([]));

    // A peer whose last heartbeat is older than the TTL (simulates a device
    // that vanished without closing its socket). Injected directly so the
    // background sweeper cannot race this setup.
    let stale_id = 424_242u64;
    let stale_at = presence::now_ms() - PRESENCE_TTL_MS as i64 - 5_000;
    state.presence.join(
        &account_room(&account.user_id, note_uid),
        note_uid,
        stale_id,
        "stale@example.com".into(),
        "浏览器".into(),
        None,
        "".into(),
        stale_at,
    );
    // Bob sees the injected peer's presence frame (or it was already pruned by
    // the sweeper; either way the assertions below hold on the next join).
    let injected_at_bob = wait_for_type(&mut bob, "presence").await;
    assert_eq!(injected_at_bob["client_id"], stale_id);

    // A third connection joins: its snapshot must not list the stale peer, and
    // the pruning announces the stale peer's departure to the room.
    let mut carol = connect_vault(addr, &account.access).await;
    send_presence(&mut carol, note_uid, 7, 7, "新段", None).await;
    let carol_frames = collect_frames(&mut carol, 2).await;
    let carol_snapshot = carol_frames
        .iter()
        .find(|frame| frame["type"] == "presence-snapshot")
        .expect("presence-snapshot frame")
        .clone();
    assert_eq!(carol_snapshot["peers"].as_array().unwrap().len(), 1);
    assert_ne!(carol_snapshot["peers"][0]["client_id"], stale_id);
    let stale_leave = carol_frames
        .iter()
        .find(|frame| frame["type"] == "presence-leave")
        .expect("stale presence-leave frame")
        .clone();
    assert_eq!(stale_leave["client_id"], stale_id);
    assert_eq!(stale_leave["note_uid"], note_uid);

    // Bob also gets the leave for the stale peer.
    let bob_leave = wait_for_type(&mut bob, "presence-leave").await;
    assert_eq!(bob_leave["client_id"], stale_id);

    // The hub-level prune API is what the sweeper runs.
    let hub = PresenceHub::new();
    let room = account_room("u", "n");
    hub.join(&room, "n", 1, "a".into(), "浏览器".into(), None, "".into(), 1_000);
    assert_eq!(hub.prune(1_000 + PRESENCE_TTL_MS as i64), 0);
    assert_eq!(hub.prune(1_001 + PRESENCE_TTL_MS as i64), 1);
    assert_eq!(hub.snapshot(&room, "n", 2, 10_000_000)["peers"], json!([]));
}

#[tokio::test]
async fn read_only_share_guest_observes_presence_without_joining_as_a_peer() {
    let (app, state) = build();
    let account = register_and_login(&app).await;

    // Upload a snapshot with one note (uid n-1 → mapped to note-1) and create
    // a read-only share for note-1. Read-only guests still see editors'
    // cursors, but never appear in anyone else's presence list.
    let (status, _) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": "n-1", "parent_uid": "f-default", "title": "协同笔记", "note_type": "text",
                        "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                        "markdown": "# 协同笔记\n\n一起看这段" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "read", "expires_in_secs": null }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let share_token = share["token"].as_str().unwrap().to_string();

    let addr = serve(&app).await;
    let mut desktop = connect_vault(addr, &account.access).await;
    // The desktop opens the note: its presence joins the account room. It gets
    // an empty snapshot (no one else yet) and sends its cursor.
    send_presence(&mut desktop, "n-1", 3, 3, "一起看这段", None).await;
    let own_snapshot = wait_for_type(&mut desktop, "presence-snapshot").await;
    assert_eq!(own_snapshot["peers"], json!([]));
    let desktop_client = own_snapshot["client_id"].as_u64().unwrap();

    // A read-only share guest connects to the legacy note socket for note-1
    // and sends presence: the room resolves to the snapshot note and the
    // guest's snapshot lists the editor.
    let mut guest = connect_sync(addr, "note-1", &share_token).await;
    send_presence(&mut guest, "ignored", 8, 12, "同一段", Some("访客甲")).await;
    let guest_snapshot = wait_for_type(&mut guest, "presence-snapshot").await;
    assert_eq!(guest_snapshot["note_uid"], "n-1", "guest observes the account note room");
    let peers = guest_snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1, "guest sees the desktop peer: {guest_snapshot}");
    assert_eq!(peers[0]["client_id"], desktop_client);
    assert_eq!(peers[0]["name"], account.email);
    assert_eq!(peers[0]["color"], cursor_color(desktop_client));
    assert!(peers[0]["device"].as_str().unwrap().contains("测试设备"));
    let guest_client = guest_snapshot["client_id"].as_u64().unwrap();
    assert_ne!(guest_client, desktop_client);

    // Subsequent movement from the editor still reaches the guest.
    send_presence(&mut desktop, "n-1", 5, 7, "下一段", None).await;
    let moved_at_guest = wait_for_type(&mut guest, "presence").await;
    assert_eq!(moved_at_guest["client_id"], desktop_client);
    assert_eq!(moved_at_guest["cursor"], json!({ "anchor": 5, "head": 7 }));
    assert_eq!(moved_at_guest["section"], "下一段");

    // The editor never sees the read-only guest's cursor.
    expect_no_presence(&mut desktop, 250).await;

    // A second (anonymous) read-only guest also observes without joining;
    // read-only guests do not see each other either.
    let mut anonymous = connect_sync(addr, "note-1", &share_token).await;
    send_presence(&mut anonymous, "n-1", 0, 0, "", Some("   ")).await;
    let anon_snapshot = wait_for_type(&mut anonymous, "presence-snapshot").await;
    let anon_peers = anon_snapshot["peers"].as_array().unwrap();
    assert_eq!(anon_peers.len(), 1, "anonymous observer sees only the editor: {anon_snapshot}");
    assert_eq!(anon_peers[0]["client_id"], desktop_client);
    expect_no_presence(&mut guest, 250).await;
    let room = account_room(&account.user_id, "n-1");
    let hub_snapshot = state.presence.snapshot(&room, "n-1", 0, presence::now_ms());
    assert_eq!(
        hub_snapshot["peers"].as_array().unwrap().len(),
        1,
        "the room only holds the editor: {hub_snapshot}"
    );

    // A read-only guest disconnecting does not announce a leave to the editor.
    drop(guest);
    expect_no_presence(&mut desktop, 250).await;
    let _ = &mut anonymous;

    // An account sync socket (`/api/web/sync` with an access token) for the
    // mapped document still joins the room as a peer under the account email.
    let mut web_sync = connect_sync(addr, "note-1", &account.access).await;
    send_presence(&mut web_sync, "n-1", 4, 4, "", None).await;
    let sync_at_desktop = wait_for_type(&mut desktop, "presence").await;
    assert_eq!(sync_at_desktop["name"], account.email);
}

#[tokio::test]
async fn write_share_guest_is_visible_until_the_link_is_downgraded_to_read() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let (status, _) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }],
            "notes": [{ "uid": "n-1", "parent_uid": "f-default", "title": "协同笔记", "note_type": "text",
                        "sort": 0, "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z",
                        "markdown": "# 协同笔记\n\n一起看这段" }]
        }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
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
    let share_id = share["share_id"].as_str().unwrap().to_string();

    let addr = serve(&app).await;
    let mut desktop = connect_vault(addr, &account.access).await;
    send_presence(&mut desktop, "n-1", 1, 1, "开头", None).await;
    let own_snapshot = wait_for_type(&mut desktop, "presence-snapshot").await;
    let desktop_client = own_snapshot["client_id"].as_u64().unwrap();

    // A write-permission share guest joins the room and is visible in both
    // directions.
    let mut guest = connect_sync(addr, "note-1", &share_token).await;
    send_presence(&mut guest, "n-1", 8, 12, "同一段", Some("访客甲")).await;
    let guest_snapshot = wait_for_type(&mut guest, "presence-snapshot").await;
    let peers = guest_snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1, "write guest sees the editor: {guest_snapshot}");
    assert_eq!(peers[0]["client_id"], desktop_client);
    let guest_at_desktop = wait_for_type(&mut desktop, "presence").await;
    let guest_client = guest_at_desktop["client_id"].as_u64().unwrap();
    assert_eq!(guest_at_desktop["note_uid"], "n-1");
    assert_eq!(guest_at_desktop["name"], "访客甲");
    assert_eq!(guest_at_desktop["device"], "浏览器");
    assert_eq!(guest_at_desktop["color"], cursor_color(guest_client));
    assert_eq!(guest_at_desktop["cursor"], json!({ "anchor": 8, "head": 12 }));
    assert_eq!(guest_at_desktop["section"], "同一段");

    // Downgrade the link to read-only: the guest leaves the room so the editor
    // drops its cursor, while the guest keeps observing the editor.
    let (status, _) = json_request(
        &app,
        "PATCH",
        &format!("/api/shares/{share_id}"),
        json!({ "permission": "read" }),
        Some(&account.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let left = wait_for_type(&mut desktop, "presence-leave").await;
    assert_eq!(left["client_id"], guest_client);
    assert_eq!(left["note_uid"], "n-1");
    let permission_frame = wait_for_type(&mut guest, "permission").await;
    assert_eq!(permission_frame["permission"], "read");

    expect_no_presence(&mut desktop, 250).await;
    send_presence(&mut guest, "n-1", 9, 9, "同一段", Some("访客甲")).await;
    expect_no_presence(&mut desktop, 250).await;
    send_presence(&mut desktop, "n-1", 2, 2, "移动", None).await;
    let moved_at_guest = wait_for_type(&mut guest, "presence").await;
    assert_eq!(moved_at_guest["client_id"], desktop_client);
    assert_eq!(moved_at_guest["cursor"], json!({ "anchor": 2, "head": 2 }));
    assert_eq!(moved_at_guest["section"], "移动");
}

#[tokio::test]
async fn unmapped_document_presence_falls_back_to_a_doc_room_without_error() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    // An owned document that is not mapped to any snapshot note.
    state
        .set_doc_text_as(Some(&account.user_id), "note-500", "旧文档正文")
        .unwrap();
    let addr = serve(&app).await;
    let mut owner = connect_sync(addr, "note-500", &account.access).await;
    send_presence(&mut owner, "whatever", 1, 2, "段", None).await;
    let snapshot = wait_for_type(&mut owner, "presence-snapshot").await;
    assert_eq!(snapshot["note_uid"], "note-500", "fallback room keeps the doc id");
    assert_eq!(snapshot["peers"], json!([]));
}

async fn create_temp_share(app: &Router, permission: &str) -> (String, String, String) {
    let (status, body) = json_request(
        app,
        "POST",
        "/api/temp-shares",
        json!({
            "markdown": "# 临时笔记\n\n一起看这段",
            "title": "临时笔记",
            "permission": permission,
            "expires_in_secs": 3600,
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create temp share: {body}");
    (
        body["doc_id"].as_str().unwrap().to_string(),
        body["token"].as_str().unwrap().to_string(),
        body["owner_token"].as_str().unwrap().to_string(),
    )
}

async fn connect_sync_owner(
    addr: std::net::SocketAddr,
    doc: &str,
    token: &str,
    owner_token: &str,
) -> Socket {
    let url = format!(
        "ws://{addr}/api/web/sync?doc={doc}&token={token}&owner_token={owner_token}"
    );
    let (socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let mut socket = socket;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");
    socket
}

#[tokio::test]
async fn temp_share_readonly_guests_observe_the_desktop_owner_without_joining() {
    let (app, _state) = build();
    let (doc_id, share_token, owner_token) = create_temp_share(&app, "read").await;
    let addr = serve(&app).await;

    // The desktop owner joins the temporary link's room as a peer even though
    // the link is read-only.
    let mut owner = connect_sync_owner(addr, &doc_id, &share_token, &owner_token).await;
    send_presence(&mut owner, "ignored", 12, 12, "第二段", Some("伪造")).await;
    let owner_snapshot = wait_for_type(&mut owner, "presence-snapshot").await;
    assert_eq!(owner_snapshot["note_uid"], doc_id);
    assert_eq!(owner_snapshot["peers"], json!([]));
    let owner_client = owner_snapshot["client_id"].as_u64().unwrap();

    // A read-only guest may still send presence: it observes the room, so its
    // snapshot lists the owner with the server-assigned name and device.
    let mut guest_a = connect_sync(addr, &doc_id, &share_token).await;
    send_presence(&mut guest_a, &doc_id, 2, 2, "开头", Some("访客甲")).await;
    let a_snapshot = wait_for_type(&mut guest_a, "presence-snapshot").await;
    assert_eq!(a_snapshot["note_uid"], doc_id);
    let peers = a_snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1, "read-only guest sees the owner: {a_snapshot}");
    assert_eq!(peers[0]["client_id"], owner_client);
    assert_eq!(peers[0]["name"], "分享者");
    assert_eq!(peers[0]["device"], "Z-Notes 桌面端");
    assert_eq!(peers[0]["color"], cursor_color(owner_client));
    assert_eq!(peers[0]["cursor"], json!({ "anchor": 12, "head": 12 }));
    assert_eq!(peers[0]["section"], "第二段");

    // The owner's later movement reaches the read-only guest...
    send_presence(&mut owner, &doc_id, 14, 14, "第三段", None).await;
    let moved_at_a = wait_for_type(&mut guest_a, "presence").await;
    assert_eq!(moved_at_a["client_id"], owner_client);
    assert_eq!(moved_at_a["name"], "分享者");
    assert_eq!(moved_at_a["cursor"], json!({ "anchor": 14, "head": 14 }));
    assert_eq!(moved_at_a["section"], "第三段");

    // ...but the owner never sees any read-only guest, and guests never see
    // each other.
    let mut guest_b = connect_sync(addr, &doc_id, &share_token).await;
    send_presence(&mut guest_b, &doc_id, 5, 9, "同一段", Some("访客乙")).await;
    let b_snapshot = wait_for_type(&mut guest_b, "presence-snapshot").await;
    let b_peers = b_snapshot["peers"].as_array().unwrap();
    assert_eq!(b_peers.len(), 1, "second read-only guest sees only the owner: {b_snapshot}");
    assert_eq!(b_peers[0]["client_id"], owner_client);
    expect_no_presence(&mut owner, 250).await;
    expect_no_presence(&mut guest_a, 250).await;

    // An anonymous read-only guest is not visible either and does not
    // announce a leave when it disconnects.
    let mut anonymous = connect_sync(addr, &doc_id, &share_token).await;
    send_presence(&mut anonymous, &doc_id, 1, 1, "", Some("   ")).await;
    let anon_snapshot = wait_for_type(&mut anonymous, "presence-snapshot").await;
    assert_eq!(anon_snapshot["peers"].as_array().unwrap().len(), 1);
    expect_no_presence(&mut owner, 250).await;
    drop(guest_a);
    expect_no_presence(&mut owner, 250).await;
    let _ = (&mut guest_b, &mut anonymous);
}

#[tokio::test]
async fn temp_share_presence_rooms_are_isolated_and_tokens_are_checked() {
    let (app, _state) = build();
    let (doc_a, token_a, owner_a) = create_temp_share(&app, "write").await;
    let (doc_b, token_b, _owner_b) = create_temp_share(&app, "write").await;
    let addr = serve(&app).await;
    let mut a = connect_sync(addr, &doc_a, &token_a).await;
    let mut b = connect_sync(addr, &doc_b, &token_b).await;

    send_presence(&mut a, &doc_a, 1, 1, "A", Some("访客A")).await;
    let a_snapshot = wait_for_type(&mut a, "presence-snapshot").await;
    assert_eq!(a_snapshot["note_uid"], doc_a);
    // The other link never receives A's presence.
    let leaked = tokio::time::timeout(Duration::from_millis(300), b.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = leaked {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert!(
            value["type"] != "presence" && value["type"] != "presence-snapshot",
            "a different temporary link saw presence: {value}"
        );
    }
    send_presence(&mut b, &doc_b, 3, 3, "B", Some("访客B")).await;
    let b_snapshot = wait_for_type(&mut b, "presence-snapshot").await;
    assert_eq!(b_snapshot["note_uid"], doc_b);
    assert_eq!(b_snapshot["peers"], json!([]));

    // A wrong owner token stays an ordinary guest (name/device not promoted).
    let mut guest = connect_sync_owner(addr, &doc_a, &token_a, "zt1.not-the-owner").await;
    send_presence(&mut guest, &doc_a, 2, 2, "", Some("访客丙")).await;
    let guest_at_a = wait_for_type(&mut a, "presence").await;
    assert_eq!(guest_at_a["name"], "访客丙");
    assert_eq!(guest_at_a["device"], "浏览器");

    // A token for another document, an invalid share token and an owner token
    // on the wrong document are all rejected at upgrade.
    let wrong_doc = format!("ws://{addr}/api/web/sync?doc={doc_b}&token={token_a}");
    assert!(tokio_tungstenite::connect_async(wrong_doc).await.is_err());
    let bad_token = format!("ws://{addr}/api/web/sync?doc={doc_a}&token=zs1.deadbeef.deadbeef");
    assert!(tokio_tungstenite::connect_async(bad_token).await.is_err());
    // The owner token of link A on link B does not promote B's socket either.
    let cross_owner = format!(
        "ws://{addr}/api/web/sync?doc={doc_b}&token={token_b}&owner_token={owner_a}"
    );
    let (mut cross, _) = tokio_tungstenite::connect_async(cross_owner).await.unwrap();
    let first = next_json(&mut cross).await;
    assert_eq!(first["type"], "snapshot");
    send_presence(&mut cross, &doc_b, 7, 7, "", Some("访客丁")).await;
    let cross_snapshot = wait_for_type(&mut cross, "presence-snapshot").await;
    let cross_peers = cross_snapshot["peers"].as_array().unwrap();
    assert_eq!(cross_peers.len(), 1, "link B's own guest is visible: {cross_snapshot}");
    assert_eq!(cross_peers[0]["name"], "访客B");
    let cross_at_b = wait_for_type(&mut b, "presence").await;
    assert_eq!(cross_at_b["name"], "访客丁");
    assert_eq!(cross_at_b["device"], "浏览器");
}

#[tokio::test]
async fn revoking_a_temp_share_announces_presence_leave_and_closes_presence_sockets() {
    let (app, _state) = build();
    let (doc_id, share_token, owner_token) = create_temp_share(&app, "write").await;
    let addr = serve(&app).await;
    let mut guest_a = connect_sync(addr, &doc_id, &share_token).await;
    let mut guest_b = connect_sync(addr, &doc_id, &share_token).await;

    send_presence(&mut guest_a, &doc_id, 4, 4, "开头", Some("访客甲")).await;
    let a_snapshot = wait_for_type(&mut guest_a, "presence-snapshot").await;
    let a_client = a_snapshot["client_id"].as_u64().unwrap();
    send_presence(&mut guest_b, &doc_id, 6, 6, "开头", Some("访客乙")).await;
    let _b_snapshot = wait_for_type(&mut guest_b, "presence-snapshot").await;
    let _a_sees_b = wait_for_type(&mut guest_a, "presence").await;

    let (status, _) = send(
        &app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/temp-shares/{doc_id}"))
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // Remaining guests are told every peer left immediately, then their socket
    // is closed with an error frame by the liveness check.
    let left = wait_for_type(&mut guest_b, "presence-leave").await;
    assert_eq!(left["client_id"], a_client);
    assert_eq!(left["note_uid"], doc_id);
    let error = wait_for_type(&mut guest_b, "error").await;
    assert_eq!(error["code"], "invalid_token");

    // A fresh connection to the revoked link is rejected.
    let retry = format!("ws://{addr}/api/web/sync?doc={doc_id}&token={share_token}");
    assert!(tokio_tungstenite::connect_async(retry).await.is_err());
}

#[tokio::test]
async fn presence_only_sync_socket_skips_document_frames_and_writes() {
    let (app, state) = build();
    let (doc_id, share_token, owner_token) = create_temp_share(&app, "write").await;
    let addr = serve(&app).await;
    let mut writer = connect_sync(addr, &doc_id, &share_token).await;
    let url = format!(
        "ws://{addr}/api/web/sync?doc={doc_id}&token={share_token}&owner_token={owner_token}&presence_only=1"
    );
    let (mut watcher, _) = tokio_tungstenite::connect_async(url).await.unwrap();

    // No initial text snapshot: the first frame after sending presence is the
    // presence snapshot.
    send_presence(&mut watcher, &doc_id, 1, 1, "开头", None).await;
    let first = next_json(&mut watcher).await;
    assert_eq!(first["type"], "presence-snapshot");
    assert_eq!(first["note_uid"], doc_id);

    // A text update from another guest is acknowledged for the writer but not
    // fanned out to the presence-only socket.
    writer
        .send(ClientMessage::Text(
            json!({ "type": "update", "text": "改过的正文" }).to_string().into(),
        ))
        .await
        .unwrap();
    let ack = wait_for_type(&mut writer, "ack").await;
    assert_eq!(ack["text"], "改过的正文");
    let leaked = tokio::time::timeout(Duration::from_millis(300), watcher.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = leaked {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert_ne!(value["type"], "update");
        assert_ne!(value["type"], "snapshot");
    }

    // A text write sent over the presence-only socket is ignored.
    watcher
        .send(ClientMessage::Text(
            json!({ "type": "update", "text": "不该写入" }).to_string().into(),
        ))
        .await
        .unwrap();
    let _ping = tokio::time::timeout(Duration::from_millis(150), watcher.next()).await;
    assert_eq!(state.doc_text_as(None, &doc_id).unwrap_or_default(), "改过的正文");
}

async fn send_note_location(socket: &mut Socket, note_uid: Option<&str>) {
    let message = json!({ "type": "note-location", "note_uid": note_uid });
    socket
        .send(ClientMessage::Text(message.to_string().into()))
        .await
        .unwrap();
}

#[tokio::test]
async fn vault_sockets_relay_note_locations_snapshot_updates_null_and_leave() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let addr = serve(&app).await;
    let mut alice = connect_vault(addr, &account.access).await;
    let mut bob = connect_vault(addr, &account.access).await;
    let mut lurker = connect_vault(addr, &account.access).await;

    // Alice opens a note first: her snapshot has no peers yet.
    send_note_location(&mut alice, Some("note-a")).await;
    let alice_snapshot = wait_for_type(&mut alice, "note-locations").await;
    assert_eq!(alice_snapshot["peers"], json!([]));
    let alice_id = alice_snapshot["self_client_id"].as_u64().unwrap();
    assert_ne!(alice_id, 0);

    // Bob opens another note: his snapshot lists Alice with server identity.
    send_note_location(&mut bob, Some("note-b")).await;
    let bob_snapshot = wait_for_type(&mut bob, "note-locations").await;
    let bob_id = bob_snapshot["self_client_id"].as_u64().unwrap();
    assert_ne!(bob_id, alice_id);
    let peers = bob_snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0]["client_id"], alice_id);
    assert_eq!(peers[0]["note_uid"], "note-a");
    assert_eq!(peers[0]["name"], account.email);
    assert_eq!(peers[0]["color"], cursor_color(alice_id));
    assert!(peers[0]["device"].as_str().unwrap().contains("测试设备"));
    assert!(peers[0]["at_ms"].as_i64().unwrap() > 0);

    // Alice receives Bob's update frame with the same server identity.
    let bob_at_alice = wait_for_type(&mut alice, "note-location").await;
    assert_eq!(bob_at_alice["client_id"], bob_id);
    assert_eq!(bob_at_alice["note_uid"], "note-b");
    assert_eq!(bob_at_alice["name"], account.email);
    assert_eq!(bob_at_alice["color"], cursor_color(bob_id));
    assert!(bob_at_alice["device"].as_str().unwrap().contains("测试设备"));

    // Bob switches notes: Alice sees the update; Bob never sees his own echo.
    send_note_location(&mut bob, Some("note-c")).await;
    let moved = wait_for_type(&mut alice, "note-location").await;
    assert_eq!(moved["client_id"], bob_id);
    assert_eq!(moved["note_uid"], "note-c");
    let echo = tokio::time::timeout(Duration::from_millis(250), bob.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = echo {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert!(
            value["type"] != "note-location" && value["type"] != "note-locations",
            "a watcher must not receive its own note-location echo: {value}"
        );
    }

    // Bob closes his note (null): Alice is told so she can drop the marker.
    send_note_location(&mut bob, None).await;
    let cleared = wait_for_type(&mut alice, "note-location").await;
    assert_eq!(cleared["client_id"], bob_id);
    assert!(cleared["note_uid"].is_null());

    // A third watcher joining now only gets non-null peers (Alice alone).
    let mut carol = connect_vault(addr, &account.access).await;
    send_note_location(&mut carol, Some("note-d")).await;
    let carol_snapshot = wait_for_type(&mut carol, "note-locations").await;
    let carol_peers = carol_snapshot["peers"].as_array().unwrap();
    assert_eq!(carol_peers.len(), 1);
    assert_eq!(carol_peers[0]["client_id"], alice_id);
    assert_eq!(carol_peers[0]["note_uid"], "note-a");

    // Disconnecting announces a leave to the remaining watchers.
    drop(bob);
    let left = wait_for_type(&mut alice, "note-location-leave").await;
    assert_eq!(left["client_id"], bob_id);

    // A socket that never sent note-location is not a watcher and receives no
    // note-location frames at all.
    loop {
        match tokio::time::timeout(Duration::from_millis(250), lurker.next()).await {
            Ok(Some(Ok(ClientMessage::Text(text)))) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                assert!(
                    value["type"] != "note-location"
                        && value["type"] != "note-locations"
                        && value["type"] != "note-location-leave",
                    "non-watcher received a note-location frame: {value}"
                );
            }
            Ok(Some(Ok(_))) => continue,
            _ => break,
        }
    }
    let _ = &mut carol;
}

#[tokio::test]
async fn note_locations_are_isolated_between_accounts() {
    let (app, _state) = build();
    let alice = register_and_login(&app).await;
    let bob = register_and_login(&app).await;
    let addr = serve(&app).await;
    let mut a = connect_vault(addr, &alice.access).await;
    let mut b = connect_vault(addr, &bob.access).await;
    send_note_location(&mut a, Some("note-a")).await;
    let _ = wait_for_type(&mut a, "note-locations").await;
    send_note_location(&mut b, Some("note-b")).await;
    let b_snapshot = wait_for_type(&mut b, "note-locations").await;
    assert_eq!(b_snapshot["peers"], json!([]), "account B sees no account A watcher");
    // Account A receives nothing because of B's actions.
    let leaked = tokio::time::timeout(Duration::from_millis(300), a.next()).await;
    if let Ok(Some(Ok(ClientMessage::Text(text)))) = leaked {
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        assert!(
            value["type"] != "note-location"
                && value["type"] != "note-locations"
                && value["type"] != "note-location-leave",
            "cross-account note-location leak: {value}"
        );
    }
    let mut b2 = connect_vault(addr, &bob.access).await;
    send_note_location(&mut b2, Some("note-c")).await;
    let snapshot = wait_for_type(&mut b2, "note-locations").await;
    let peers = snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0]["note_uid"], "note-b");
}

#[tokio::test]
async fn stale_note_locations_are_pruned_and_announced() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let addr = serve(&app).await;
    let mut bob = connect_vault(addr, &account.access).await;
    send_note_location(&mut bob, Some("note-b")).await;
    let bob_snapshot = wait_for_type(&mut bob, "note-locations").await;
    let bob_id = bob_snapshot["self_client_id"].as_u64().unwrap();

    // Inject a watcher whose last heartbeat is older than the TTL (simulates a
    // device that vanished without closing its socket).
    let stale_id = 424_242u64;
    let stale_at = presence::now_ms() - PRESENCE_TTL_MS as i64 - 5_000;
    state.presence.location_report(
        &account.user_id,
        stale_id,
        Some("note-stale".into()),
        "stale@example.com".into(),
        "浏览器".into(),
        stale_at,
    );
    let injected = wait_for_type(&mut bob, "note-location").await;
    assert_eq!(injected["client_id"], stale_id);
    assert_eq!(injected["note_uid"], "note-stale");

    // Either the background sweeper or this explicit prune drops it and the
    // departure reaches Bob; the next snapshot no longer lists it.
    state.presence.prune_locations(presence::now_ms());
    let left = wait_for_type(&mut bob, "note-location-leave").await;
    assert_eq!(left["client_id"], stale_id);

    let mut carol = connect_vault(addr, &account.access).await;
    send_note_location(&mut carol, Some("note-c")).await;
    let snapshot = wait_for_type(&mut carol, "note-locations").await;
    let peers = snapshot["peers"].as_array().unwrap();
    assert_eq!(peers.len(), 1);
    assert_eq!(peers[0]["client_id"], bob_id);
    let _ = &mut bob;
}

#[tokio::test]
async fn presence_requires_valid_credentials() {
    let (app, _state) = build();
    let addr = serve(&app).await;
    // Vault socket with an invalid token.
    let bad_vault = format!("ws://{addr}/api/web/vault?token=za1.bogus.token");
    match tokio_tungstenite::connect_async(bad_vault).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected 401 for an invalid vault token, got {other:?}"),
    }
    // Sync socket with an invalid share token.
    let bad_sync = format!("ws://{addr}/api/web/sync?doc=note-1&token=not-a-token");
    match tokio_tungstenite::connect_async(bad_sync).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        other => panic!("expected 401 for an invalid share token, got {other:?}"),
    }
    let _ = get_request(&app, "/api/vault/snapshot", None).await;
}
