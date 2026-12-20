//! End-to-end tests for anonymous temporary single-document shares.
//!
//! Creation needs no account; the one-time owner token authorises read / push /
//! revoke of exactly one temporary document; the ordinary share link drives the
//! existing share page and `/api/web/sync`; revoke and expiry physically delete
//! the document, the share row and the owner row.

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

use znotes_server::store::{now_unix, Store};
use znotes_server::{router, AppState};

fn build_with_limit(max_message_bytes: usize) -> (Router, Arc<AppState>) {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(
        AppState::new(store, Some("admin-secret".to_string()), max_message_bytes)
            .with_trusted_proxy(true),
    );
    (router(Arc::clone(&state)), state)
}

fn build() -> (Router, Arc<AppState>) {
    build_with_limit(8 * 1024 * 1024)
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
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes) = send(app, builder.body(Body::from(body.to_string())).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn get_json(app: &Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    let mut builder = Request::builder().method("GET").uri(uri);
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes) = send(app, builder.body(Body::empty()).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn create(app: &Router, markdown: &str, permission: &str) -> Value {
    let (status, body) = json_request(
        app,
        "POST",
        "/api/temp-shares",
        json!({
            "markdown": markdown,
            "title": "临时笔记",
            "permission": permission,
            "expires_in_secs": 3600,
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create body: {body}");
    body
}

#[tokio::test]
async fn anonymous_create_read_write_and_conflict_detection() {
    let (app, state) = build();
    let created = create(&app, "# 临时笔记\n\n第一版正文", "write").await;
    let doc_id = created["doc_id"].as_str().unwrap();
    let share_token = created["token"].as_str().unwrap();
    let owner_token = created["owner_token"].as_str().unwrap();
    assert!(doc_id.starts_with("temp-"));
    assert!(share_token.starts_with("zs1."));
    assert!(owner_token.starts_with("zt1."));
    assert_eq!(created["permission"], "write");
    assert!(created["expires_at"].as_i64().unwrap() > now_unix());

    // The share link opens through the existing anonymous share endpoint.
    let (status, shared) = get_json(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(shared["doc_id"], doc_id);
    assert_eq!(shared["title"], "临时笔记");
    assert_eq!(shared["text"], "# 临时笔记\n\n第一版正文");
    assert_eq!(shared["can_write"], true);

    // Owner reads the body.
    let (status, owned) = get_json(&app, &format!("/api/temp-shares/{doc_id}"), Some(owner_token)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(owned["markdown"], "# 临时笔记\n\n第一版正文");
    assert_eq!(owned["permission"], "write");

    // A share-page visitor edits through the existing update endpoint.
    let (status, updated) = json_request(
        &app,
        "POST",
        &format!("/api/web/share/update?token={share_token}"),
        json!({ "text": "# 临时笔记\n\n访客改了一版" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "share update: {updated}");
    let (_, owned) = get_json(&app, &format!("/api/temp-shares/{doc_id}"), Some(owner_token)).await;
    assert_eq!(owned["markdown"], "# 临时笔记\n\n访客改了一版");

    // Owner pushes with a stale base: 409 with the current server body.
    let (status, conflict) = json_request(
        &app,
        "PUT",
        &format!("/api/temp-shares/{doc_id}"),
        json!({ "markdown": "本地旧版", "base_markdown": "# 临时笔记\n\n第一版正文" }),
        Some(owner_token),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["error"], "conflict");
    assert_eq!(conflict["markdown"], "# 临时笔记\n\n访客改了一版");

    // Owner pushes with the matching base: succeeds and the share sees it.
    let (status, pushed) = json_request(
        &app,
        "PUT",
        &format!("/api/temp-shares/{doc_id}"),
        json!({ "markdown": "# 临时笔记\n\n合并后的正文", "base_markdown": "# 临时笔记\n\n访客改了一版" }),
        Some(owner_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "push: {pushed}");
    let (_, shared) = get_json(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(shared["text"], "# 临时笔记\n\n合并后的正文");

    // The temporary document never shows up in account/vault projections.
    let (_, shares) = get_json(&app, "/api/shares", Some("admin-secret")).await;
    assert_eq!(shares.as_array().unwrap().len(), 0, "admin share list hides temp shares");
    assert!(state.store.doc_owner(doc_id).unwrap().is_none());
}

#[tokio::test]
async fn owner_token_is_required_and_scoped_to_one_temp_document() {
    let (app, state) = build();
    let first = create(&app, "第一篇", "write").await;
    let second = create(&app, "第二篇", "write").await;
    let first_id = first["doc_id"].as_str().unwrap();
    let first_owner = first["owner_token"].as_str().unwrap();
    let second_owner = second["owner_token"].as_str().unwrap();
    let first_share = first["token"].as_str().unwrap();
    let second_share = second["token"].as_str().unwrap();

    // Missing / wrong owner token.
    let (status, _) = get_json(&app, &format!("/api/temp-shares/{first_id}"), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = get_json(&app, &format!("/api/temp-shares/{first_id}"), Some(second_owner)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "invalid_token");
    let (status, _) = json_request(
        &app,
        "PUT",
        &format!("/api/temp-shares/{first_id}"),
        json!({ "markdown": "越权写入" }),
        Some(second_owner),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = send(
        &app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/temp-shares/{first_id}"))
            .header("authorization", format!("Bearer {second_owner}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Non-temp doc ids are rejected outright.
    let (status, _) = get_json(&app, "/api/temp-shares/note-1", Some(first_owner)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Account sessions cannot touch a temporary document even by its id.
    assert!(state.doc_text_as(Some("alice"), first_id).is_err());

    // Share tokens stay scoped to their own document.
    let (status, shared) = get_json(&app, &format!("/api/web/share?token={first_share}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(shared["doc_id"], first_id);
    let (status, shared) = get_json(&app, &format!("/api/web/share?token={second_share}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(shared["doc_id"], second["doc_id"]);

    // Revoking one leaves the other intact.
    let (status, _) = send(
        &app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/temp-shares/{first_id}"))
            .header("authorization", format!("Bearer {first_owner}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = get_json(&app, &format!("/api/temp-shares/{}", second["doc_id"].as_str().unwrap()), Some(second_owner)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn read_only_links_cannot_write() {
    let (app, _state) = build();
    let created = create(&app, "只读内容", "read").await;
    let share_token = created["token"].as_str().unwrap();
    let owner_token = created["owner_token"].as_str().unwrap();
    let doc_id = created["doc_id"].as_str().unwrap();

    let (status, shared) = get_json(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(shared["can_write"], false);

    let (status, body) = json_request(
        &app,
        "POST",
        &format!("/api/web/share/update?token={share_token}"),
        json!({ "text": "不该写进去" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(body["error"], "read_only");

    // The owner can still push new content.
    let (status, _) = json_request(
        &app,
        "PUT",
        &format!("/api/temp-shares/{doc_id}"),
        json!({ "markdown": "只读内容（主人更新）" }),
        Some(owner_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, shared) = get_json(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(shared["text"], "只读内容（主人更新）");
}

#[tokio::test]
async fn revoke_physically_deletes_document_share_and_owner_row() {
    let (app, state) = build();
    let created = create(&app, "撤销前的内容", "write").await;
    let doc_id = created["doc_id"].as_str().unwrap().to_string();
    let share_id = created["share_id"].as_str().unwrap().to_string();
    let share_token = created["token"].as_str().unwrap().to_string();
    let owner_token = created["owner_token"].as_str().unwrap().to_string();

    // Sanity: rows exist before revocation.
    assert!(state.store.get_temp_share(&doc_id).unwrap().is_some());
    assert!(state.store.get_share(&share_id).unwrap().is_some());
    assert!(state.store.load_doc(&doc_id).unwrap().is_some());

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

    // Nothing remains in the database or the in-memory replica.
    assert!(state.store.get_temp_share(&doc_id).unwrap().is_none());
    assert!(state.store.get_share(&share_id).unwrap().is_none());
    assert!(state.store.load_doc(&doc_id).unwrap().is_none());
    assert!(state.store.list_shares().unwrap().is_empty());

    // Owner and share link both stop working immediately.
    let (status, _) = get_json(&app, &format!("/api/temp-shares/{doc_id}"), Some(&owner_token)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = get_json(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "invalid_token");
}

#[tokio::test]
async fn expiry_purges_temp_document_and_blocks_access() {
    let (app, state) = build();
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/temp-shares",
        json!({ "markdown": "一小时后过期", "permission": "write", "expires_in_secs": 1 }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "create body: {body}");
    let doc_id = body["doc_id"].as_str().unwrap().to_string();
    let share_id = body["share_id"].as_str().unwrap().to_string();
    let share_token = body["token"].as_str().unwrap().to_string();
    let owner_token = body["owner_token"].as_str().unwrap().to_string();

    tokio::time::sleep(Duration::from_millis(1100)).await;

    // The link is dead: either reported expired (410) or already purged by
    // the one-second sweeper (unknown token → 401 invalid_token).
    let (status, shared) = get_json(&app, &format!("/api/web/share?token={share_token}"), None).await;
    assert!(matches!(status, StatusCode::GONE | StatusCode::UNAUTHORIZED), "status {status}: {shared}");
    assert!(matches!(shared["error"].as_str(), Some("share_expired" | "invalid_token")));

    // Owner access after expiry is refused (410 while the row lingers, 404
    // once it has been purged).
    let (status, owned) = get_json(&app, &format!("/api/temp-shares/{doc_id}"), Some(&owner_token)).await;
    assert!(matches!(status, StatusCode::GONE | StatusCode::NOT_FOUND), "status {status}: {owned}");
    assert!(matches!(owned["error"].as_str(), Some("share_expired" | "temp_share_not_found")));
    // Cleanup has removed every row and the document bytes.
    assert!(state.store.get_temp_share(&doc_id).unwrap().is_none());
    assert!(state.store.get_share(&share_id).unwrap().is_none());
    assert!(state.store.load_doc(&doc_id).unwrap().is_none());
}

#[tokio::test]
async fn sweeper_purges_expired_temp_shares() {
    let (app, state) = build();
    let created = create(&app, "将被清理", "write").await;
    let doc_id = created["doc_id"].as_str().unwrap().to_string();
    let share_id = created["share_id"].as_str().unwrap().to_string();

    // Simulate time passing: purge with a clock past the recorded expiry.
    let removed = znotes_server::temp_share::purge_expired(&state, now_unix() + 7 * 24 * 3600 + 10);
    assert_eq!(removed, 1);
    assert!(state.store.get_temp_share(&doc_id).unwrap().is_none());
    assert!(state.store.get_share(&share_id).unwrap().is_none());
    assert!(state.store.load_doc(&doc_id).unwrap().is_none());
    // A document write after purge cannot resurrect the deleted row.
    let guard = state.doc_text_as(None, &doc_id);
    assert!(guard.is_ok()); // in-memory create is harmless; no share can reach it
    assert!(state.store.get_temp_share(&doc_id).unwrap().is_none());
}

#[tokio::test]
async fn ttl_and_size_and_rate_limits_are_enforced() {
    let (app, _state) = build_with_limit(1024);
    // Oversized body → 413.
    let big = "字".repeat(600);
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/temp-shares",
        json!({ "markdown": big, "permission": "read", "expires_in_secs": 3600 }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["error"], "too_large");

    // Invalid TTLs → 400.
    for ttl in [0u64, 7 * 24 * 3600 + 1] {
        let (status, body) = json_request(
            &app,
            "POST",
            "/api/temp-shares",
            json!({ "markdown": "ok", "permission": "read", "expires_in_secs": ttl }),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "ttl {ttl}");
        assert_eq!(body["error"], "invalid_ttl");
    }

    // Default TTL is capped at 7 days.
    let (status, body) = json_request(
        &app,
        "POST",
        "/api/temp-shares",
        json!({ "markdown": "默认时长", "permission": "read" }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let expires_at = body["expires_at"].as_i64().unwrap();
    let remaining = expires_at - now_unix();
    assert!(remaining > 7 * 24 * 3600 - 30 && remaining <= 7 * 24 * 3600);

    // Per-IP creation budget (30/hour) rejects further creations.
    let mut last_status = StatusCode::OK;
    for _ in 0..40 {
        let (status, _) = json_request(
            &app,
            "POST",
            "/api/temp-shares",
            json!({ "markdown": "x", "permission": "read", "expires_in_secs": 60 }),
            None,
        )
        .await;
        last_status = status;
        if status == StatusCode::TOO_MANY_REQUESTS {
            break;
        }
    }
    assert_eq!(last_status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn temp_share_realtime_sync_socket_serves_shared_and_owner_edits() {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(AppState::new(store, Some("admin-secret".to_string()), 8 * 1024 * 1024));
    let app = router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, app.into_make_service()).await.unwrap();
    });

    // Create through the real socket using a one-shot HTTP client.
    let client = reqwest_like_create(addr, "协同起始正文").await;
    let doc_id = client["doc_id"].as_str().unwrap().to_string();
    let share_token = client["token"].as_str().unwrap().to_string();
    let owner_token = client["owner_token"].as_str().unwrap().to_string();

    let (mut ws, _) = tokio_tungstenite::connect_async(format!(
        "ws://{addr}/api/web/sync?doc={doc_id}&token={share_token}"
    ))
    .await
    .unwrap();
    let snapshot = next_frame(&mut ws).await;
    assert_eq!(snapshot["type"], "snapshot");
    assert_eq!(snapshot["text"], "协同起始正文");
    assert_eq!(snapshot["permission"], "write");

    ws.send(ClientMessage::Text(
        json!({ "type": "update", "text": "分享页实时改的正文" }).to_string().into(),
    ))
    .await
    .unwrap();
    let ack = next_frame(&mut ws).await;
    assert_eq!(ack["type"], "ack");
    assert_eq!(ack["text"], "分享页实时改的正文");

    // Owner sees the share-page edit through the owner endpoint.
    let (status, owned) = get_json(
        &router(Arc::clone(&state)),
        &format!("/api/temp-shares/{doc_id}"),
        Some(&owner_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(owned["markdown"], "分享页实时改的正文");

    // Owner push reaches the live share socket as an update frame.
    let (status, _) = json_request(
        &router(Arc::clone(&state)),
        "PUT",
        &format!("/api/temp-shares/{doc_id}"),
        json!({ "markdown": "本地推回的正文" }),
        Some(&owner_token),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let frame = tokio::time::timeout(Duration::from_secs(3), next_frame(&mut ws))
        .await
        .unwrap();
    assert_eq!(frame["type"], "update");
    assert_eq!(frame["text"], "本地推回的正文");

    // Revoke closes the live share socket (error frame) and deletes the doc.
    let (status, _) = send(
        &router(Arc::clone(&state)),
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/temp-shares/{doc_id}"))
            .header("authorization", format!("Bearer {owner_token}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let closed = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match ws.next().await {
                Some(Ok(ClientMessage::Text(text))) => {
                    let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                    if frame["type"] == "error" {
                        break frame;
                    }
                }
                Some(Ok(ClientMessage::Close(_))) | None => break Value::Null,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(closed["type"], "error");
    assert_eq!(closed["code"], "invalid_token");

    server.abort();
}

async fn next_frame(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Value {
    loop {
        let message = ws.next().await.unwrap().unwrap();
        if let ClientMessage::Text(text) = message {
            let frame: Value = serde_json::from_str(text.as_str()).unwrap();
            if frame["type"] == "ping" {
                continue;
            }
            return frame;
        }
    }
}

async fn reqwest_like_create(addr: std::net::SocketAddr, markdown: &str) -> Value {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let payload = json!({
        "markdown": markdown,
        "title": "协同笔记",
        "permission": "write",
        "expires_in_secs": 3600,
    })
    .to_string();
    let request = format!(
        "POST /api/temp-shares HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    let body = response.split("\r\n\r\n").nth(1).unwrap_or("");
    serde_json::from_str(body).unwrap_or(Value::Null)
}
