//! End-to-end tests for the browser bridge (N70).
//!
//! The browser client reuses the desktop IPC command surface through
//! `POST /api/web/rpc/{command}` and a JSON WebSocket. These tests drive the
//! real router: account login, the note catalogue, optimistic saves, the
//! desktop-sync hand-off, anonymous share pages and live cross-tab updates.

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
use znotes_server::{router, AppError, AppState};
use znotes_sync::{decode, encode, DocRegistry, SyncMessage};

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

/// Unique forwarded address so the auth rate limiter never couples tests.
fn next_ip() -> String {
    let id = NEXT_IP.fetch_add(1, Ordering::Relaxed);
    format!("198.51.100.{id}")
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
    headers: &[(&str, &str)],
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-forwarded-for", next_ip());
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let (status, bytes) = send(app, builder.body(Body::from(body.to_string())).unwrap()).await;
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

struct Account {
    access: String,
    refresh: String,
    user_id: String,
    device_id: String,
}

async fn register_and_login(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("web{id}@example.com");
    let password = "Web-Notes-Test-42!";
    let (status, _) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": password }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let device = format!("browser-{id}");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": password,
            "device_id": device,
            "device_name": "测试浏览器",
            "platform": "web",
        }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login body: {body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        refresh: body["refresh_token"].as_str().unwrap().to_string(),
        user_id: body["user_id"].as_str().unwrap().to_string(),
        device_id: device,
    }
}

async fn rpc(app: &Router, account: &Account, command: &str, args: Value) -> (StatusCode, Value) {
    let builder = Request::builder()
        .method("POST")
        .uri(format!("/api/web/rpc/{command}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {}", account.access))
        .header("x-forwarded-for", next_ip());
    let (status, bytes) = send(app, builder.body(Body::from(args.to_string())).unwrap()).await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn rpc_ok(app: &Router, account: &Account, command: &str, args: Value) -> Value {
    let (status, body) = rpc(app, account, command, args).await;
    assert_eq!(status, StatusCode::OK, "{command} response: {body}");
    assert_eq!(body["status"], "ok", "{command} envelope: {body}");
    body["data"].clone()
}

#[tokio::test]
async fn login_lists_notes_and_saves_with_a_version_guard() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;

    let vault = rpc_ok(&app, &account, "open_vault", json!({ "path": null })).await;
    assert_eq!(vault["notes_dir"], "notes");

    let tree = rpc_ok(&app, &account, "list_tree", json!({ "dbPath": "vault" })).await;
    assert_eq!(
        tree.as_array().unwrap().len(),
        1,
        "a fresh vault has only its root"
    );

    let created = rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "第一行", "content": "# 第一行\n\n正文" }),
    )
    .await;
    let note_id = created["node"]["id"].as_u64().unwrap();
    assert_eq!(note_id, 1);
    let initial_version = created["node"]["updated_at"].as_str().unwrap().to_string();

    let listed = rpc_ok(
        &app,
        &account,
        "list_notes",
        json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
    )
    .await;
    assert_eq!(listed["notes"].as_array().unwrap().len(), 1);
    assert_eq!(listed["notes"][0]["title"], "第一行");

    // A second, newer save: the body becomes the title and the stamp advances.
    let saved = rpc_ok(
        &app,
        &account,
        "write_note",
        json!({
            "dbPath": "vault",
            "noteId": note_id,
            "content": "# 更新后的标题\n\n新正文",
            "expectedMtime": initial_version,
        }),
    )
    .await;
    let new_version = saved["mtime"].as_str().unwrap().to_string();
    assert_ne!(new_version, initial_version);

    let reloaded = rpc_ok(
        &app,
        &account,
        "get_note",
        json!({ "dbPath": "vault", "id": note_id }),
    )
    .await;
    assert_eq!(reloaded["blocks"][0]["content"], "# 更新后的标题\n\n新正文");
    assert_eq!(reloaded["node"]["title"], "更新后的标题");
    assert_eq!(reloaded["node"]["updated_at"], new_version);

    // A stale editor must be refused, not silently overwrite the newer body.
    let (status, stale) = rpc(
        &app,
        &account,
        "write_note",
        json!({
            "dbPath": "vault",
            "noteId": note_id,
            "content": "旧内容",
            "expectedMtime": initial_version,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stale["status"], "error");
    assert_eq!(stale["error"]["code"], "CONFLICT");
    assert_eq!(stale["error"]["detail"], new_version);

    // The saved body is what the next list shows, so a refresh keeps the note.
    let listed = rpc_ok(
        &app,
        &account,
        "list_notes",
        json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
    )
    .await;
    assert_eq!(listed["notes"][0]["title"], "更新后的标题");
}

#[tokio::test]
async fn a_desktop_sync_write_reaches_a_snapshot_note_in_the_browser_catalogue() {
    let (app, state) = build();
    let account = register_and_login(&app).await;

    // The account vault snapshot owns the catalogue; uploading it projects each
    // note's Markdown onto its `note-<id>` document (note-1 here).
    let auth = format!("Bearer {}", account.access);
    let (status, _) = json_request(
        &app,
        "PUT",
        "/api/vault/snapshot",
        json!({
            "version": 0,
            "folders": [{ "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-03-01T00:00:00.000Z" }],
            "notes": [{
                "uid": "n-1", "parent_uid": "f-default", "title": "旧标题", "note_type": "text",
                "sort": 0, "created_at": "2026-03-01T00:00:00.000Z", "updated_at": "2026-03-01T00:00:00.000Z",
                "markdown": "# 旧标题

旧内容"
            }]
        }),
        &[("authorization", &auth)],
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A desktop client writes the same document the native sync path uses,
    // addressed by the shared `note-<id>` rule for that mapped note.
    state
        .set_doc_text_as(Some(&account.user_id), "note-1", "# 桌面端写的笔记

内容")
        .unwrap();

    let listed = rpc_ok(
        &app,
        &account,
        "list_notes",
        json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
    )
    .await;
    let notes = listed["notes"].as_array().unwrap();
    assert_eq!(notes.len(), 1, "no duplicate note is created: {listed}");
    assert_eq!(notes[0]["id"], 1);
    assert_eq!(notes[0]["title"], "桌面端写的笔记");

    let opened = rpc_ok(
        &app,
        &account,
        "get_note",
        json!({ "dbPath": "vault", "id": 1 }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "# 桌面端写的笔记

内容");

    // An unmapped `note-<id>` write from another device is ignored: it must not
    // grow the vault with a duplicate note.
    let mut stray = DocRegistry::new();
    stray.create_with_client_id("note-7", 22);
    let stray_update = stray
        .append_text("note-7", "# 游离笔记

不属于快照")
        .unwrap();
    state
        .apply_update_as(Some(&account.user_id), "note-7", &stray_update)
        .unwrap();
    let listed = rpc_ok(
        &app,
        &account,
        "list_notes",
        json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
    )
    .await;
    assert_eq!(
        listed["notes"].as_array().unwrap().len(),
        1,
        "unknown desktop docs must not create notes: {listed}"
    );
}

#[tokio::test]
async fn share_links_open_in_the_browser_and_honour_permission_and_revocation() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;

    rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "分享", "content": "# 分享的笔记\n\n只读内容" }),
    )
    .await;

    // Read-only link.
    let (status, created) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "read", "expires_in_secs": null }),
        &[("x-admin-token", "admin-secret")],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let share_id = created["share_id"].as_str().unwrap().to_string();
    let token = created["token"].as_str().unwrap().to_string();

    // A browser navigation gets an HTML page, not the raw CRDT bytes.
    let request = Request::builder()
        .uri(format!("/api/shared/doc?token={token}"))
        .header(header::ACCEPT, "text/html,application/xhtml+xml")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get(header::CONTENT_TYPE)
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("text/html"));
    let page = response.into_body().collect().await.unwrap().to_bytes();
    assert!(String::from_utf8_lossy(&page).contains("<html"));

    // The JSON view the share page loads.
    let (status, view) = send(
        &app,
        Request::builder()
            .uri(format!("/api/web/share?token={token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let view: Value = serde_json::from_slice(&view).unwrap();
    assert_eq!(view["permission"], "read");
    assert_eq!(view["text"], "# 分享的笔记\n\n只读内容");
    assert_eq!(view["title"], "分享的笔记");
    assert_eq!(view["can_write"], false);

    // Read-only links cannot write.
    let (status, _) = send(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/web/share/update?token={token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(json!({ "text": "改" }).to_string()))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // An editable link can write, and the note owner sees the new body.
    let (_, created) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "write", "expires_in_secs": null }),
        &[("x-admin-token", "admin-secret")],
    )
    .await;
    let write_token = created["token"].as_str().unwrap().to_string();
    let (status, _) = send(
        &app,
        Request::builder()
            .method("POST")
            .uri(format!("/api/web/share/update?token={write_token}"))
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({ "text": "# 匿名编辑\n\n新内容" }).to_string(),
            ))
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let opened = rpc_ok(
        &app,
        &account,
        "get_note",
        json!({ "dbPath": "vault", "id": 1 }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "# 匿名编辑\n\n新内容");

    // Revocation takes effect immediately.
    let (status, _) = send(
        &app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/shares/{share_id}"))
            .header("x-admin-token", "admin-secret")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = send(
        &app,
        Request::builder()
            .uri(format!("/api/web/share?token={token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::GONE);
}

#[tokio::test]
async fn browser_sockets_push_updates_between_tabs() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "实时", "content": "初始" }),
    )
    .await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let url = format!(
        "ws://{addr}/api/web/sync?doc=note-1&token={}",
        account.access
    );

    let (mut alice, _) = tokio_tungstenite::connect_async(url.clone()).await.unwrap();
    let first = alice.next().await.unwrap().unwrap();
    let ClientMessage::Text(snapshot) = first else {
        panic!("expected a text snapshot");
    };
    let snapshot: Value = serde_json::from_str(snapshot.as_str()).unwrap();
    assert_eq!(snapshot["type"], "snapshot");
    assert_eq!(snapshot["text"], "初始");

    let (mut bob, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let bob_snapshot = bob.next().await.unwrap().unwrap();
    assert!(bob_snapshot.is_text());

    alice
        .send(ClientMessage::Text(
            json!({ "type": "update", "text": "来自 Alice" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let mut saw_ack = false;
    let mut saw_push = false;
    // Drain Alice's ack and Bob's push (order between the two sockets is not
    // fixed), with a timeout so a regression cannot hang the suite.
    for _ in 0..4 {
        tokio::select! {
            frame = alice.next() => {
                if let Some(Ok(ClientMessage::Text(text))) = frame {
                    let value: Value = serde_json::from_str(text.as_str()).unwrap();
                    if value["type"] == "ack" { saw_ack = true; }
                }
            }
            frame = bob.next() => {
                if let Some(Ok(ClientMessage::Text(text))) = frame {
                    let value: Value = serde_json::from_str(text.as_str()).unwrap();
                    if value["type"] == "update" && value["text"] == "来自 Alice" {
                        saw_push = true;
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
        if saw_ack && saw_push {
            break;
        }
    }
    assert!(saw_ack, "the writer should receive an ack");
    assert!(saw_push, "the other tab should receive the new text");

    // The push went through the same document store the RPC reads.
    let opened = rpc_ok(
        &app,
        &account,
        "get_note",
        json!({ "dbPath": "vault", "id": 1 }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "来自 Alice");
}

#[tokio::test]
async fn offline_style_refresh_reads_the_saved_document() {
    // The browser keeps an IndexedDB copy, but the server is the fallback when
    // that copy is absent: a fresh login must see the note written earlier.
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "持久", "content": "持久内容" }),
    )
    .await;
    // A second login on the same account (a refreshed browser) lists it again.
    let second = register_and_login_same(&app, &account).await;
    let listed = rpc_ok(
        &app,
        &second,
        "list_notes",
        json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
    )
    .await;
    assert_eq!(listed["notes"][0]["title"], "持久");
    let opened = rpc_ok(
        &app,
        &second,
        "get_note",
        json!({ "dbPath": "vault", "id": 1 }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "持久内容");
}

#[tokio::test]
async fn browser_save_reaches_a_native_desktop_sync_socket() {
    // The desktop client listens on the postcard `/sync` socket. A browser save
    // must arrive there as a normal CRDT update, otherwise "both sides see the
    // same content" would only hold after a manual refresh.
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "同步", "content": "初始内容" }),
    )
    .await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let url = format!("ws://{addr}/sync?doc=note-1&token={}", account.access);
    let (mut desktop, _) = tokio_tungstenite::connect_async(url).await.unwrap();

    let hello = SyncMessage::hello("note-1", 99, Vec::new());
    desktop
        .send(ClientMessage::Binary(encode(&hello).unwrap().into()))
        .await
        .unwrap();
    let mut replica = DocRegistry::new();
    replica.create_with_client_id("note-1", 5);
    let mut acked = false;
    while !acked {
        let frame = tokio::time::timeout(Duration::from_secs(2), desktop.next())
            .await
            .expect("handshake timeout")
            .expect("socket open")
            .expect("frame");
        match frame {
            ClientMessage::Binary(bytes) => match decode(&bytes).expect("postcard") {
                SyncMessage::Update(update) => {
                    replica.apply_update("note-1", &update.update).unwrap()
                }
                SyncMessage::Ack(_) => acked = true,
                _ => {}
            },
            other => panic!("unexpected handshake frame: {other:?}"),
        }
    }
    assert_eq!(replica.text("note-1").unwrap(), "初始内容");

    // The browser saves through the same bridge command the editor uses.
    let (status, body) = rpc(
        &app,
        &account,
        "write_note",
        json!({ "dbPath": "vault", "noteId": 1, "content": "浏览器写入的内容", "expectedMtime": null }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["status"], "ok", "{body}");

    let mut updated = false;
    for _ in 0..6 {
        let Some(frame) = tokio::time::timeout(Duration::from_secs(2), desktop.next())
            .await
            .expect("fan-out timeout")
            .expect("socket open")
            .ok()
        else {
            break;
        };
        if let ClientMessage::Binary(bytes) = frame {
            if let SyncMessage::Update(update) = decode(&bytes).expect("postcard") {
                replica.apply_update("note-1", &update.update).unwrap();
                if replica.text("note-1").unwrap() == "浏览器写入的内容" {
                    updated = true;
                    break;
                }
            }
        }
    }
    assert!(
        updated,
        "the desktop socket should receive the browser edit"
    );
}

#[tokio::test]
async fn desktop_edit_then_stale_browser_save_never_loses_content() {
    // Ordering 1: the desktop writes the note (through the shared document
    // store the native `/sync` transport uses), then a browser that still holds
    // the older stamp tries to save. The stale save must conflict and the
    // desktop content must survive — even though both edits share a title and
    // land inside the same wall-clock second.
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let created = rpc_ok(
        &app,
        &account,
        "create_note",
        json!({
            "dbPath": "vault",
            "parentId": null,
            "title": "标题",
            "content": "# 标题\n\n浏览器最初的内容",
        }),
    )
    .await;
    let note_id = created["node"]["id"].as_u64().unwrap();
    let browser_version = created["node"]["updated_at"].as_str().unwrap().to_string();

    // Desktop edit, same title, different body.
    state
        .set_doc_text_as(
            Some(&account.user_id),
            &format!("note-{note_id}"),
            "# 标题\n\n桌面端最新的内容",
        )
        .unwrap();

    let (status, stale) = rpc(
        &app,
        &account,
        "write_note",
        json!({
            "dbPath": "vault",
            "noteId": note_id,
            "content": "# 标题\n\n浏览器试图覆盖",
            "expectedMtime": browser_version,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stale["status"], "error", "{stale}");
    assert_eq!(stale["error"]["code"], "CONFLICT", "{stale}");

    let opened = rpc_ok(
        &app,
        &account,
        "get_note",
        json!({ "dbPath": "vault", "id": note_id }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "# 标题\n\n桌面端最新的内容");
    assert_ne!(
        opened["node"]["updated_at"].as_str().unwrap(),
        browser_version,
        "the catalogue revision must advance on the desktop edit"
    );
}

#[tokio::test]
async fn browser_then_desktop_then_stale_browser_save_is_refused() {
    // Ordering 2: browser edits, desktop edits afterwards, then the browser
    // saves again with what is now a stale stamp. Refused, desktop body kept.
    let (app, state) = build();
    let account = register_and_login(&app).await;
    let created = rpc_ok(
        &app,
        &account,
        "create_note",
        json!({
            "dbPath": "vault",
            "parentId": null,
            "title": "标题",
            "content": "# 标题\n\n初始内容",
        }),
    )
    .await;
    let note_id = created["node"]["id"].as_u64().unwrap();
    let initial = created["node"]["updated_at"].as_str().unwrap().to_string();

    let saved = rpc_ok(
        &app,
        &account,
        "write_note",
        json!({
            "dbPath": "vault",
            "noteId": note_id,
            "content": "# 标题\n\n浏览器第一次写入",
            "expectedMtime": initial,
        }),
    )
    .await;
    let browser_version = saved["mtime"].as_str().unwrap().to_string();

    // Desktop edit after the browser's.
    state
        .set_doc_text_as(
            Some(&account.user_id),
            &format!("note-{note_id}"),
            "# 标题\n\n桌面后来写入的内容",
        )
        .unwrap();

    let (status, stale) = rpc(
        &app,
        &account,
        "write_note",
        json!({
            "dbPath": "vault",
            "noteId": note_id,
            "content": "# 标题\n\n浏览器第二次覆盖",
            "expectedMtime": browser_version,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stale["error"]["code"], "CONFLICT", "{stale}");

    let opened = rpc_ok(
        &app,
        &account,
        "get_note",
        json!({ "dbPath": "vault", "id": note_id }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "# 标题\n\n桌面后来写入的内容");
}

#[tokio::test]
async fn three_accounts_create_notes_in_isolated_documents() {
    // The note document is globally named `note-<id>`, so ids must be allocated
    // globally unique. Otherwise a second account's note 1 collides with the
    // first account's `note-1`, its create fails and the list shows an empty
    // shell row that can never be opened.
    let (app, state) = build();
    let alice = register_and_login(&app).await;
    let bob = register_and_login(&app).await;
    let carol = register_and_login(&app).await;

    let a = rpc_ok(
        &app,
        &alice,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "甲的笔记", "content": "# 甲的笔记\n\nA" }),
    )
    .await;
    let b = rpc_ok(
        &app,
        &bob,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "乙的笔记", "content": "# 乙的笔记\n\nB" }),
    )
    .await;
    let c = rpc_ok(
        &app,
        &carol,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "丙的笔记", "content": "# 丙的笔记\n\nC" }),
    )
    .await;

    let ia = a["node"]["id"].as_u64().unwrap();
    let ib = b["node"]["id"].as_u64().unwrap();
    let ic = c["node"]["id"].as_u64().unwrap();
    assert_ne!(ia, ib);
    assert_ne!(ib, ic);
    assert_ne!(ia, ic, "note ids must be globally unique");

    async fn only_note(app: &Router, account: &Account) -> (u64, String) {
        let listed = rpc_ok(
            app,
            account,
            "list_notes",
            json!({ "dbPath": "vault", "page": { "sort": "updated", "desc": true, "limit": 50 } }),
        )
        .await;
        let notes = listed["notes"].as_array().unwrap();
        assert_eq!(notes.len(), 1, "an account sees only its own note: {listed}");
        (
            notes[0]["id"].as_u64().unwrap(),
            notes[0]["title"].as_str().unwrap().to_string(),
        )
    }

    assert_eq!(only_note(&app, &alice).await, (ia, "甲的笔记".to_string()));
    assert_eq!(only_note(&app, &bob).await, (ib, "乙的笔记".to_string()));
    assert_eq!(only_note(&app, &carol).await, (ic, "丙的笔记".to_string()));

    // Each opens its own body normally (no empty shell).
    let opened = rpc_ok(
        &app,
        &bob,
        "get_note",
        json!({ "dbPath": "vault", "id": ib }),
    )
    .await;
    assert_eq!(opened["blocks"][0]["content"], "# 乙的笔记\n\nB");

    // Cross-user open and write are refused (manifest miss / ownership check).
    let (_, cross_open) = rpc(
        &app,
        &bob,
        "get_note",
        json!({ "dbPath": "vault", "id": ia }),
    )
    .await;
    assert_eq!(cross_open["error"]["code"], "NOT_FOUND", "{cross_open}");
    let (_, cross_write) = rpc(
        &app,
        &bob,
        "write_note",
        json!({ "dbPath": "vault", "noteId": ia, "content": "越权", "expectedMtime": null }),
    )
    .await;
    assert_eq!(cross_write["error"]["code"], "NOT_FOUND", "{cross_write}");
    assert!(matches!(
        state.authorize_doc(Some(&bob.user_id), &format!("note-{ia}")),
        Err(AppError::AccessDenied)
    ));

    // Alice's body was untouched by Bob's attempts.
    let alice_note = rpc_ok(
        &app,
        &alice,
        "get_note",
        json!({ "dbPath": "vault", "id": ia }),
    )
    .await;
    assert_eq!(alice_note["blocks"][0]["content"], "# 甲的笔记\n\nA");
}

#[tokio::test]
async fn static_assets_are_immutable_and_the_shell_revalidates_with_an_etag() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("assets")).unwrap();
    std::fs::write(
        dir.path().join("index.html"),
        "<!doctype html><script src=\"/assets/app.js\"></script>",
    )
    .unwrap();
    std::fs::write(dir.path().join("assets/app.js"), "console.log(1)").unwrap();

    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(
        AppState::new(store, None, 8 * 1024 * 1024)
            .with_web_dir(Some(dir.path().to_path_buf())),
    );
    let app = router(state);

    // The HTML shell revalidates.
    let response = app
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-cache"
    );
    let etag = response
        .headers()
        .get(header::ETAG)
        .expect("index should carry an ETag")
        .to_str()
        .unwrap()
        .to_string();

    // A matching If-None-Match yields 304.
    let conditional = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/")
                .header(header::IF_NONE_MATCH, etag.as_str())
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(conditional.status(), StatusCode::NOT_MODIFIED);

    // The SPA fallback also serves the device-authorization route.
    let authorize = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/authorize?code=ABCD1234")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(authorize.status(), StatusCode::OK);
    assert_eq!(
        authorize.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-cache"
    );

    // Fingerprinted assets are cached immutably for a year.
    let asset = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/assets/app.js")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(asset.status(), StatusCode::OK);
    assert_eq!(
        asset.headers().get(header::CACHE_CONTROL).unwrap(),
        "public, max-age=31536000, immutable"
    );
}

async fn register_and_login_same(app: &Router, first: &Account) -> Account {
    // The access token already carries the account; a refresh is the browser's
    // own token-renewal path and must return a usable pair for the same user.
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/refresh",
        json!({ "refresh_token": first.refresh }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "refresh body: {body}");
    assert_eq!(body["user_id"], first.user_id);
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        refresh: body["refresh_token"].as_str().unwrap().to_string(),
        user_id: first.user_id.clone(),
        device_id: first.device_id.clone(),
    }
}

#[tokio::test]
async fn account_share_management_is_scoped_without_administrator_configuration() {
    let state = Arc::new(AppState::new(Arc::new(Store::open_in_memory().unwrap()), None, 8 * 1024 * 1024));
    let app = router(state.clone());
    let alice = register_and_login(&app).await;
    let bob = register_and_login(&app).await;
    state.set_doc_text_as(Some(&alice.user_id), "note-901", "Alice").unwrap();
    let alice_auth = format!("Bearer {}", alice.access);
    let bob_auth = format!("Bearer {}", bob.access);
    let (status, share) = json_request(&app, "POST", "/api/shares", json!({"doc_id":"note-901","permission":"write"}), &[("authorization", &alice_auth)]).await;
    assert_eq!(status, StatusCode::CREATED);
    let path = format!("/api/shares/{}", share["share_id"].as_str().unwrap());
    let (status, _) = json_request(&app, "POST", "/api/shares", json!({"doc_id":"note-901","permission":"read"}), &[("authorization", &bob_auth)]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, shares) = json_request(&app, "GET", "/api/shares", Value::Null, &[("authorization", &bob_auth)]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(shares, json!([]));
    let (status, _) = json_request(&app, "DELETE", &path, Value::Null, &[("authorization", &bob_auth)]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = json_request(&app, "DELETE", &path, Value::Null, &[("authorization", &alice_auth)]).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn anonymous_edit_conflict_requires_a_fresh_read() {
    let (app, state) = build();
    let account = register_and_login(&app).await;
    state.set_doc_text_as(Some(&account.user_id), "note-950", "Original").unwrap();
    let (status, share) = json_request(&app, "POST", "/api/shares", json!({"doc_id":"note-950","permission":"write"}), &[("authorization", &format!("Bearer {}", account.access))]).await;
    assert_eq!(status, StatusCode::CREATED);
    state.set_doc_text_as(Some(&account.user_id), "note-950", "Owner update").unwrap();
    let (status, conflict) = json_request(&app, "POST", &format!("/api/web/share/update?token={}", share["token"].as_str().unwrap()), json!({"text":"Guest stale save","base_text":"Original"}), &[]).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["text"], "Owner update");
    assert_eq!(state.doc_text_as(None, "note-950").unwrap(), "Owner update");
    let (status, _) = json_request(&app, "POST", &format!("/api/web/share/update?token={}", share["token"].as_str().unwrap()), json!({"text":"Guest fresh save","base_text":"Owner update"}), &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state.doc_text_as(None, "note-950").unwrap(), "Guest fresh save");
}

#[tokio::test]
async fn typed_note_in_folder_is_visible_on_first_read() {
    let (app, _state) = build();
    let account = register_and_login(&app).await;
    let folder = rpc_ok(&app, &account, "create_node", json!({
        "title": "Work", "nodeType": "folder", "parentId": null
    })).await;
    let created = rpc_ok(&app, &account, "create_note", json!({
        "title": "Tasks", "parentId": folder["id"], "noteType": "task", "content": "- [ ] test"
    })).await;
    let id = &created["node"]["id"];
    assert_eq!(created["node"]["parent_id"], folder["id"]);
    assert_eq!(rpc_ok(&app, &account, "get_note_type", json!({"id": id})).await, "task");
    let tree = rpc_ok(&app, &account, "list_tree", json!({})).await;
    assert_eq!(tree[2]["depth"], 2);
    assert_eq!(tree[2]["node"]["id"], *id);
}

/// Share-page `/api/web/sync` compact patches: a patch-capable connection
/// sends `{patch, base_rev, req}` and receives a text-free ack; other
/// patch-capable connections receive a patch `update` (no full text); a stale
/// base yields a `conflict` with the authoritative body; `resync` returns a
/// fresh snapshot. Legacy full-text frames keep working.
async fn next_non_ping(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("socket timed out")
            .expect("socket open")
            .expect("frame");
        let ClientMessage::Text(text) = frame else { continue };
        let value: Value = serde_json::from_str(text.as_str()).unwrap();
        if value["type"] == "ping" {
            continue; // server heartbeat
        }
        return value;
    }
}

#[tokio::test]
async fn share_socket_compact_patch_updates_conflict_resync_and_legacy() {
    use znotes_sync::text_patch::{apply_text_patch, diff_text_patch, text_fingerprint};

    let (app, _state) = build();
    let account = register_and_login(&app).await;
    rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "补丁", "content": "初始正文" }),
    )
    .await;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let url = format!(
        "ws://{addr}/api/web/sync?doc=note-1&token={}",
        account.access
    );

    let (mut alice, _) = tokio_tungstenite::connect_async(url.clone()).await.unwrap();
    let alice_snapshot = next_non_ping(&mut alice).await;
    assert_eq!(alice_snapshot["type"], "snapshot");
    assert_eq!(alice_snapshot["text"], "初始正文");
    let base_rev = alice_snapshot["rev"].as_str().unwrap().to_string();
    assert_eq!(base_rev, text_fingerprint("初始正文"));

    let (mut bob, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let _ = next_non_ping(&mut bob).await;
    for socket in [&mut alice, &mut bob] {
        socket
            .send(ClientMessage::Text(
                json!({ "type": "hello", "patch": true }).to_string().into(),
            ))
            .await
            .unwrap();
    }
    // Ping/pong barrier so both hellos are processed before the first update.
    bob.send(ClientMessage::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .unwrap();
    assert_eq!(next_non_ping(&mut bob).await["type"], "pong");

    let patch = diff_text_patch("初始正文", "初始正文😀").unwrap();
    alice
        .send(ClientMessage::Text(
            json!({
                "type": "update",
                "patch": patch,
                "base_rev": base_rev,
                "req": 7,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_non_ping(&mut alice).await;
    assert_eq!(ack["type"], "ack", "{ack}");
    assert_eq!(ack["req"], 7);
    assert!(ack.get("text").is_none(), "patch-capable ack omits the full text: {ack}");
    let new_rev = ack["rev"].as_str().unwrap().to_string();
    assert_eq!(new_rev, text_fingerprint("初始正文😀"));

    let push = next_non_ping(&mut bob).await;
    assert_eq!(push["type"], "update", "{push}");
    assert_eq!(push["base_rev"], base_rev);
    assert_eq!(push["rev"], new_rev);
    assert!(push.get("text").is_none(), "patch broadcast omits full text: {push}");
    let pushed_patch: znotes_sync::text_patch::TextPatch =
        serde_json::from_value(push["patch"].clone()).unwrap();
    assert_eq!(apply_text_patch("初始正文", &pushed_patch).as_deref(), Some("初始正文😀"));

    // Stale base: conflict with the authoritative body and revision.
    bob.send(ClientMessage::Text(
        json!({
            "type": "update",
            "patch": { "from": 0, "delete": 0, "insert": "X" },
            "base_rev": base_rev,
            "req": 9,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let conflict = next_non_ping(&mut bob).await;
    assert_eq!(conflict["type"], "conflict", "{conflict}");
    assert_eq!(conflict["rev"], new_rev);
    assert_eq!(conflict["req"], 9);
    // Bob is patch-capable and its base text is cached: the conflict carries
    // a compact patch from that base, not the whole body.
    assert!(conflict.get("text").is_none(), "compact conflict must omit text: {conflict}");
    assert_eq!(conflict["base_rev"], base_rev);
    let conflict_patch: znotes_sync::text_patch::TextPatch =
        serde_json::from_value(conflict["patch"].clone()).unwrap();
    assert_eq!(
        apply_text_patch("初始正文", &conflict_patch).as_deref(),
        Some("初始正文😀")
    );

    // A stale base the server no longer remembers falls back to the full body.
    bob.send(ClientMessage::Text(
        json!({
            "type": "update",
            "patch": { "from": 0, "delete": 0, "insert": "Y" },
            "base_rev": "0000000000000000",
            "req": 10,
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let full_conflict = next_non_ping(&mut bob).await;
    assert_eq!(full_conflict["type"], "conflict", "{full_conflict}");
    assert_eq!(full_conflict["text"], "初始正文😀");
    assert_eq!(full_conflict["req"], 10);
    assert!(full_conflict.get("patch").is_none(), "{full_conflict}");

    // Resync returns a fresh snapshot naming the current revision.
    bob.send(ClientMessage::Text(json!({ "type": "resync" }).to_string().into()))
        .await
        .unwrap();
    let snapshot = next_non_ping(&mut bob).await;
    assert_eq!(snapshot["type"], "snapshot", "{snapshot}");
    assert_eq!(snapshot["text"], "初始正文😀");
    assert_eq!(snapshot["rev"], new_rev);

    // A legacy full-text update from bob still saves; alice (patch-capable)
    // gets a compact patch for it.
    bob.send(ClientMessage::Text(
        json!({ "type": "update", "text": "旧版全量正文" }).to_string().into(),
    ))
    .await
    .unwrap();
    let bob_ack = next_non_ping(&mut bob).await;
    assert_eq!(bob_ack["type"], "ack", "{bob_ack}");
    // Bob announced patch support, so its ack is text-free and names the new
    // revision by fingerprint.
    assert!(bob_ack.get("text").is_none(), "{bob_ack}");
    assert_eq!(bob_ack["rev"], text_fingerprint("旧版全量正文"));
    let alice_push = next_non_ping(&mut alice).await;
    assert_eq!(alice_push["type"], "update", "{alice_push}");
    assert!(alice_push.get("text").is_none(), "{alice_push}");
    assert_eq!(alice_push["base_rev"], new_rev);
    let legacy_patch: znotes_sync::text_patch::TextPatch =
        serde_json::from_value(alice_push["patch"].clone()).unwrap();
    assert_eq!(
        apply_text_patch("初始正文😀", &legacy_patch).as_deref(),
        Some("旧版全量正文")
    );

    // A legacy connection (no hello) still gets full-text updates.
    let (mut carol, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/web/sync?doc=note-1&token={}",
        account.access
    ))
    .await
    .unwrap();
    let carol_snapshot = next_non_ping(&mut carol).await;
    assert_eq!(carol_snapshot["text"], "旧版全量正文");
    alice
        .send(ClientMessage::Text(
            json!({
                "type": "update",
                "text": "再次全量",
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let _ = next_non_ping(&mut alice).await;
    let carol_push = next_non_ping(&mut carol).await;
    assert_eq!(carol_push["type"], "update", "{carol_push}");
    assert_eq!(carol_push["text"], "再次全量");
}

/// Share-page `/api/web/sync` block ops: concurrent edits on different blocks
/// and different table cells both apply; same-block conflicts report the
/// current block instead of rolling the document back; block resync and
/// legacy full-text clients keep working.
#[tokio::test]
async fn share_socket_block_ops_merge_cells_and_legacy() {
    use znotes_sync::block_sync::{BlockDoc, BlockOpResult, cell_hash};
    use znotes_sync::text_patch::text_fingerprint;

    let (app, state) = build();
    let account = register_and_login(&app).await;
    let base = "甲段\n\n乙段\n\n| C1 | C2 |\n| --- | --- |\n| 1 | 2 |";
    rpc_ok(
        &app,
        &account,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "块共享", "content": base }),
    )
    .await;
    let base_blocks = BlockDoc::parse(base).texts();
    let hash = |i: usize| text_fingerprint(&base_blocks[i]);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let url = format!("ws://{addr}/api/web/sync?doc=note-1&token={}", account.access);
    let (mut alice, _) = tokio_tungstenite::connect_async(url.clone()).await.unwrap();
    let alice_snapshot = next_non_ping(&mut alice).await;
    assert_eq!(alice_snapshot["type"], "snapshot");
    assert_eq!(alice_snapshot["blockSync"], true);
    let (mut bob, _) = tokio_tungstenite::connect_async(url.clone()).await.unwrap();
    let _ = next_non_ping(&mut bob).await;
    let (mut carol, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let _ = next_non_ping(&mut carol).await;
    for socket in [&mut alice, &mut bob] {
        socket
            .send(ClientMessage::Text(
                json!({ "type": "hello", "patch": true, "blockSync": true }).to_string().into(),
            ))
            .await
            .unwrap();
        socket
            .send(ClientMessage::Text(json!({ "type": "ping" }).to_string().into()))
            .await
            .unwrap();
        assert_eq!(next_non_ping(socket).await["type"], "pong");
    }

    // Alice edits the first block; Bob edits the third block (from the same
    // original base) and a table cell — all apply.
    alice
        .send(ClientMessage::Text(
            json!({
                "type": "update", "req": 1,
                "ops": [{ "op": "update", "base_hash": hash(0), "content": "甲段改", "hint": 0 }],
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let a_ack = next_non_ping(&mut alice).await;
    assert_eq!(a_ack["type"], "ack", "{a_ack}");
    assert_eq!(a_ack["req"], 1);
    assert_eq!(a_ack["results"][0]["status"], "ok");
    assert_eq!(a_ack["blocks"][0], text_fingerprint("甲段改"));
    // Bob receives Alice's op broadcast.
    let b_push_a = next_non_ping(&mut bob).await;
    assert_eq!(b_push_a["type"], "update", "{b_push_a}");
    assert_eq!(b_push_a["ops"][0]["content"], "甲段改");
    assert!(b_push_a.get("text").is_none(), "{b_push_a}");
    // Carol (legacy) receives a full-text update.
    let c_push_a = next_non_ping(&mut carol).await;
    assert_eq!(c_push_a["type"], "update", "{c_push_a}");
    assert!(c_push_a["text"].as_str().unwrap().contains("甲段改"));

    bob.send(ClientMessage::Text(
        json!({
            "type": "update", "req": 2,
            "ops": [
                { "op": "update_cell", "base_hash": hash(2), "row": 1, "col": 0,
                  "base_cell_hash": cell_hash("1"), "content": "1x", "hint": 2 },
                { "op": "update_cell", "base_hash": hash(2), "row": 1, "col": 1,
                  "base_cell_hash": cell_hash("2"), "content": "2y", "hint": 2 },
            ],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let b_ack = next_non_ping(&mut bob).await;
    assert_eq!(b_ack["type"], "ack", "{b_ack}");
    assert_eq!(b_ack["results"][0]["status"], "ok", "{b_ack}");
    assert_eq!(b_ack["results"][1]["status"], "ok", "{b_ack}");
    let _ = next_non_ping(&mut alice).await; // broadcast to alice
    let _ = next_non_ping(&mut carol).await; // legacy broadcast

    // Second table edit from Alice against the ORIGINAL table block hash and
    // cell hash still applies because only the other cell changed.
    alice
        .send(ClientMessage::Text(
            json!({
                "type": "update", "req": 3,
                "ops": [{ "op": "update_cell", "base_hash": hash(2), "row": 0, "col": 0,
                           "base_cell_hash": cell_hash("C1"), "content": "C1改", "hint": 2 }],
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let a_ack2 = next_non_ping(&mut alice).await;
    assert_eq!(a_ack2["results"][0]["status"], "ok", "{a_ack2}");
    let _ = next_non_ping(&mut bob).await;
    let _ = next_non_ping(&mut carol).await;
    let doc_text = state.doc_text_as(Some(&account.user_id), "note-1").unwrap();
    assert!(doc_text.contains("甲段改") && doc_text.contains("| C1改 | C2 |") && doc_text.contains("| 1x | 2y |"), "{doc_text}");

    // Same-block conflict: Bob edits the first block from the stale base.
    bob.send(ClientMessage::Text(
        json!({
            "type": "update", "req": 4,
            "ops": [{ "op": "update", "base_hash": hash(0), "content": "甲段Bob", "hint": 0 }],
        })
        .to_string()
        .into(),
    ))
    .await
    .unwrap();
    let b_conflict = next_non_ping(&mut bob).await;
    assert_eq!(b_conflict["type"], "ack", "{b_conflict}");
    let result: BlockOpResult = serde_json::from_value(b_conflict["results"][0].clone()).unwrap();
    match result {
        BlockOpResult::Conflict { index, content, hash: current_hash, .. } => {
            assert_eq!(index, 0);
            assert_eq!(content, "甲段改");
            assert_eq!(current_hash, text_fingerprint("甲段改"));
        }
        other => panic!("expected conflict, got {other:?}"),
    }
    assert!(state.doc_text_as(Some(&account.user_id), "note-1").unwrap().contains("甲段改"));

    // Block-state resync.
    bob.send(ClientMessage::Text(json!({ "type": "blocks-resync" }).to_string().into()))
        .await
        .unwrap();
    let blocks_state = next_non_ping(&mut bob).await;
    assert_eq!(blocks_state["type"], "blocks-state", "{blocks_state}");
    let contents: Vec<String> = blocks_state["blocks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["content"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(contents[0], "甲段改");
    assert!(contents[2].contains("| C1改 | C2 |") && contents[2].contains("| 1x | 2y |"));
}
