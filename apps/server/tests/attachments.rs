//! End-to-end tests for account-scoped attachment upload/serving and share
//! link access:
//! auth + isolation, name validation, dedupe/manifest, byte serving via header
//! or query token, share token liveness + markdown reference scoping, temp
//! share exclusion, size limit and the web RPC attachment metadata listing.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

use znotes_server::attachments::MAX_ATTACHMENT_BYTES;
use znotes_server::store::Store;
use znotes_server::{router, AppState};

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

const PASSWORD: &str = "Attachment-Test-42!";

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
    format!("192.0.2.{}", id % 250 + 1)
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Vec<u8>, axum::http::HeaderMap) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, body.to_vec(), headers)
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
    let (status, bytes, _) = send(app, builder.body(Body::from(body.to_string())).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn get_raw(
    app: &Router,
    uri: &str,
    bearer: Option<&str>,
) -> (StatusCode, Vec<u8>, axum::http::HeaderMap) {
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
    let (status, body, _) = send(app, builder.body(Body::from(bytes)).unwrap()).await;
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

#[derive(Clone)]
struct Account {
    access: String,
}

async fn register_account(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("attachments{id}@example.com");
    let (status, _) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": PASSWORD }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let device = format!("device-{id}");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": PASSWORD,
            "device_id": device,
            "device_name": "测试桌面",
            "platform": "desktop",
        }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
    }
}

async fn rpc_ok(app: &Router, account: &Account, command: &str, args: Value) -> Value {
    let (status, body) = json_request(
        app,
        "POST",
        &format!("/api/web/rpc/{command}"),
        args,
        &[("authorization", &format!("Bearer {}", account.access))],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{command}: {body}");
    assert_eq!(body["status"], "ok", "{command}: {body}");
    body["data"].clone()
}

#[tokio::test]
async fn upload_requires_auth_valid_name_and_dedupes_with_manifest() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let bytes = b"\x89PNG\r\n\x1a\nattachment-bytes".to_vec();

    // No token → 401.
    let (status, _) = put_bytes(&app, "/api/vault/attachments/pic-1.png", None, None, bytes.clone()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Unsafe names → 400 (percent-encoded traversal).
    for name in ["..%2Fsecret.png", "bad%3Aname.png", "a%5Cb.png"] {
        let (status, _) = put_bytes(
            &app,
            &format!("/api/vault/attachments/{name}"),
            Some(&alice.access),
            None,
            bytes.clone(),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}");
    }

    // First upload stores bytes; second identical upload is deduplicated.
    let (status, body) = put_bytes(
        &app,
        "/api/vault/attachments/pic-1.png?note_uid=note-a",
        Some(&alice.access),
        Some("image/png"),
        bytes.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["name"], "pic-1.png");
    assert_eq!(body["size"], bytes.len());
    assert_eq!(body["mime"], "image/png");
    assert_eq!(body["deduplicated"], false);
    let first_hash = body["hash"].as_str().unwrap().to_string();
    assert_eq!(first_hash, blake3::hash(&bytes).to_hex().to_string());

    let (status, body) = put_bytes(
        &app,
        "/api/vault/attachments/pic-1.png",
        Some(&alice.access),
        Some("image/png"),
        bytes.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["deduplicated"], true);
    assert_eq!(body["hash"], first_hash);

    // Manifest lists it once with hash/size/mime/note_uid (note_uid kept from
    // the first upload when the re-upload omitted it).
    let (status, raw, _) = get_raw(&app, "/api/vault/attachments", Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK);
    let manifest: Value = serde_json::from_slice(&raw).unwrap();
    let rows = manifest["attachments"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["name"], "pic-1.png");
    assert_eq!(rows[0]["hash"], first_hash);
    assert_eq!(rows[0]["size"], bytes.len());
    assert_eq!(rows[0]["mime"], "image/png");
    assert_eq!(rows[0]["note_uid"], "note-a");

    // Manifest also accepts the query access token (media-friendly).
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/vault/attachments?token={}", alice.access),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // A second account has its own namespace: empty manifest, 404 on the name.
    let bob = register_account(&app).await;
    let (status, raw, _) = get_raw(&app, "/api/vault/attachments", Some(&bob.access)).await;
    assert_eq!(status, StatusCode::OK);
    let manifest: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(manifest["attachments"].as_array().unwrap().len(), 0);
    let (status, _, _) = get_raw(&app, "/api/vault/attachments/pic-1.png", Some(&bob.access)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn account_attachment_serves_bytes_via_header_or_query_token() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let bytes = b"pdf-or-image-bytes-\x00\x01\x02".to_vec();
    let (status, _) = put_bytes(
        &app,
        "/api/vault/attachments/report-abc.pdf",
        Some(&alice.access),
        Some("application/pdf"),
        bytes.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Bearer header.
    let (status, raw, headers) = get_raw(
        &app,
        "/api/vault/attachments/report-abc.pdf",
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, bytes);
    assert_eq!(
        headers.get(header::CONTENT_TYPE).unwrap().to_str().unwrap(),
        "application/pdf"
    );
    assert!(headers
        .get(header::CONTENT_DISPOSITION)
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("inline;"));
    assert_eq!(
        headers.get("x-content-type-options").unwrap().to_str().unwrap(),
        "nosniff"
    );

    // Query token (what <img src>/<video src>/<embed> use).
    let (status, raw, _) = get_raw(
        &app,
        &format!("/api/vault/attachments/report-abc.pdf?token={}", alice.access),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, bytes);

    // Range requests (video/audio seeking, PDF viewer) answer 206 with the
    // requested slice and a Content-Range header.
    let (status, raw, headers) = send(
        &app,
        Request::builder()
            .uri(format!(
                "/api/vault/attachments/report-abc.pdf?token={}",
                alice.access
            ))
            .header(header::RANGE, "bytes=0-3")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(raw, b"pdf-".to_vec());
    assert_eq!(
        headers.get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
        format!("bytes 0-3/{}", bytes.len())
    );
    assert_eq!(
        headers.get(header::ACCEPT_RANGES).unwrap().to_str().unwrap(),
        "bytes"
    );

    // Missing token / wrong token → 401; unknown name → 404.
    let (status, _, _) = get_raw(&app, "/api/vault/attachments/report-abc.pdf", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = get_raw(
        &app,
        "/api/vault/attachments/report-abc.pdf?token=za1.bogus",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/vault/attachments/missing.png?token={}", alice.access),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Share tokens are not account access tokens.
    let (status, _, _) = get_raw(
        &app,
        "/api/vault/attachments/report-abc.pdf?token=zs1.bogus",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn upload_rejects_oversized_payloads() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let huge = vec![0u8; MAX_ATTACHMENT_BYTES + 1];
    let (status, _) = put_bytes(
        &app,
        "/api/vault/attachments/huge.bin",
        Some(&alice.access),
        Some("application/octet-stream"),
        huge,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    let (status, raw, _) = get_raw(&app, "/api/vault/attachments", Some(&alice.access)).await;
    assert_eq!(status, StatusCode::OK);
    let manifest: Value = serde_json::from_slice(&raw).unwrap();
    assert_eq!(manifest["attachments"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn share_link_serves_referenced_attachments_and_respects_token_state() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let body = "# 分享\n\n![图](assets/pic-abc.png#znotes-w=300)\n\n[文件](assets/doc-def.pdf \"application/pdf\")";
    let created = rpc_ok(
        &app,
        &alice,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "分享", "content": body }),
    )
    .await;
    let note_id = created["node"]["id"].as_u64().unwrap();
    let note_uid = created["node"]["uid"].as_str().unwrap().to_string();
    let doc_id = format!("note-{note_id}");

    let pic = b"PNG-BYTES".to_vec();
    let doc = b"PDF-BYTES".to_vec();
    let other = b"SECRET-OTHER".to_vec();
    for (name, mime, bytes) in [
        ("pic-abc.png", "image/png", pic.clone()),
        ("doc-def.pdf", "application/pdf", doc.clone()),
        ("other-secret.png", "image/png", other.clone()),
    ] {
        let (status, reply) = put_bytes(
            &app,
            &format!("/api/vault/attachments/{name}?note_uid={note_uid}"),
            Some(&alice.access),
            Some(mime),
            bytes,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{reply}");
    }

    // Web RPC list_attachments returns the note's uploaded rows for size cards.
    let listed = rpc_ok(
        &app,
        &alice,
        "list_attachments",
        json!({ "dbPath": "vault", "filter": { "node_id": note_id, "offset": 0, "limit": 100 } }),
    )
    .await;
    let items = listed["items"].as_array().unwrap();
    assert_eq!(items.len(), 3, "{listed}");
    let pic_row = items.iter().find(|row| row["filename"] == "pic-abc.png").unwrap();
    assert_eq!(pic_row["size"], pic.len());
    assert_eq!(pic_row["mime"], "image/png");
    assert_eq!(pic_row["node_id"], note_id);
    assert_eq!(listed["has_more"], false);

    // Create an account share for the note.
    let (status, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": doc_id, "permission": "read", "expires_in_secs": null }),
        &[("authorization", &format!("Bearer {}", alice.access))],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let share_id = share["share_id"].as_str().unwrap().to_string();
    let token = share["token"].as_str().unwrap().to_string();

    // Referenced attachments are served with or without the width fragment.
    let (status, raw, headers) = get_raw(
        &app,
        &format!("/api/web/share/attachment/pic-abc.png?token={token}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, pic);
    assert_eq!(
        headers.get(header::CONTENT_TYPE).unwrap().to_str().unwrap(),
        "image/png"
    );
    let (status, raw, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/doc-def.pdf?token={token}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, doc);

    // Header form of the share token also works.
    let (status, raw, _) = send(
        &app,
        Request::builder()
            .uri("/api/web/share/attachment/pic-abc.png")
            .header("x-share-token", &token)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, pic);

    // A file the shared note does not reference stays private.
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/other-secret.png?token={token}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Missing / invalid token.
    let (status, _, _) = get_raw(&app, "/api/web/share/attachment/pic-abc.png", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = get_raw(
        &app,
        "/api/web/share/attachment/pic-abc.png?token=zs1.invalid",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Another account's share token cannot reach alice's attachment.
    let bob = register_account(&app).await;
    let (status, _) = put_bytes(
        &app,
        "/api/vault/attachments/pic-abc.png",
        Some(&bob.access),
        Some("image/png"),
        b"BOB-BYTES".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // Bob has his own copy of the name, but his share (of his own note) is
    // separate; alice's token still reads alice's bytes.
    let (status, raw, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/pic-abc.png?token={token}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, pic);

    // Revoked share link stops serving immediately.
    let (status, _) = json_request(
        &app,
        "DELETE",
        &format!("/api/shares/{share_id}"),
        Value::Null,
        &[("authorization", &format!("Bearer {}", alice.access))],
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/pic-abc.png?token={token}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::GONE);

    // Temporary single-note shares carry no account attachment storage.
    let (status, temp) = json_request(
        &app,
        "POST",
        "/api/temp-shares",
        json!({ "markdown": "![x](assets/pic-abc.png)", "title": "临时", "permission": "read" }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{temp}");
    let temp_token = temp["token"].as_str().unwrap().to_string();
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/pic-abc.png?token={temp_token}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn share_link_attachment_access_is_scoped_to_the_shared_note() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let first = rpc_ok(
        &app,
        &alice,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "一", "content": "![a](assets/a-1.png)" }),
    )
    .await;
    let second = rpc_ok(
        &app,
        &alice,
        "create_note",
        json!({ "dbPath": "vault", "parentId": null, "title": "二", "content": "![b](assets/b-2.png)" }),
    )
    .await;
    let first_id = first["node"]["id"].as_u64().unwrap();
    let second_id = second["node"]["id"].as_u64().unwrap();
    for name in ["a-1.png", "b-2.png"] {
        let (status, _) = put_bytes(
            &app,
            &format!("/api/vault/attachments/{name}"),
            Some(&alice.access),
            Some("image/png"),
            name.as_bytes().to_vec(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    let (_, share_first) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": format!("note-{first_id}"), "permission": "read" }),
        &[("authorization", &format!("Bearer {}", alice.access))],
    )
    .await;
    let token_first = share_first["token"].as_str().unwrap().to_string();
    let (_, share_second) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": format!("note-{second_id}"), "permission": "read" }),
        &[("authorization", &format!("Bearer {}", alice.access))],
    )
    .await;
    let token_second = share_second["token"].as_str().unwrap().to_string();

    // Each share only reaches its own note's attachment.
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/a-1.png?token={token_first}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/b-2.png?token={token_first}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/b-2.png?token={token_second}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // Editing the shared note to drop the reference revokes access to the file
    // through that share link.
    rpc_ok(
        &app,
        &alice,
        "write_note",
        json!({
            "dbPath": "vault",
            "noteId": first_id,
            "content": "正文已移除图片",
            "expectedMtime": first["node"]["updated_at"],
        }),
    )
    .await;
    let (status, _, _) = get_raw(
        &app,
        &format!("/api/web/share/attachment/a-1.png?token={token_first}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
