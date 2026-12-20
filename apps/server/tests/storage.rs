//! End-to-end tests for browser attachment upload, server storage usage and
//! attachment retention / global de-duplication.
//!
//! Covers:
//! * `POST /api/vault/attachments` (browser upload, auth, note_id mapping,
//!   per-note dedupe, cross-note / cross-account name isolation) and the fact
//!   that equal bytes are stored once globally across accounts;
//! * the `storage_usage` RPC (real text + attachment totals, by-type, nested
//!   folder roll-up, account isolation);
//! * the 30-day unreferenced retention sweep with injected time / retention,
//!   re-reference cancellation, cross-account shared blobs and live share
//!   references.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

use znotes_server::attachment_gc::{reconcile_user_references, sweep_attachments};
use znotes_server::store::Store;
use znotes_server::{router, AppState};

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

const PASSWORD: &str = "Storage-Test-42!";
const DAY: i64 = 24 * 60 * 60;
const T0: i64 = 4_102_444_800;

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
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn get_raw(
    app: &Router,
    uri: &str,
    bearer: Option<&str>,
) -> (StatusCode, Vec<u8>) {
    let mut builder = Request::builder()
        .method("GET")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    send(app, builder.body(Body::empty()).unwrap()).await
}

async fn post_attachment(
    app: &Router,
    uri: &str,
    bearer: Option<&str>,
    content_type: Option<&str>,
    bytes: Vec<u8>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("POST")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    if let Some(content_type) = content_type {
        builder = builder.header(header::CONTENT_TYPE, content_type);
    }
    let (status, body) = send(app, builder.body(Body::from(bytes)).unwrap()).await;
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

#[derive(Clone)]
struct Account {
    access: String,
    user_id: String,
}

async fn register_account(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("storage{id}@example.com");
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
            "device_name": "测试浏览器",
            "platform": "web",
        }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        user_id: body["user_id"].as_str().unwrap().to_string(),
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

async fn create_note(app: &Router, account: &Account, parent: Option<i64>, title: &str, content: &str) -> (u64, String) {
    let created = rpc_ok(
        app,
        account,
        "create_note",
        json!({
            "dbPath": "vault",
            "parentId": parent,
            "title": title,
            "content": content,
        }),
    )
    .await;
    (
        created["node"]["id"].as_u64().unwrap(),
        created["node"]["uid"].as_str().unwrap().to_string(),
    )
}

fn is_deduped_refs(state: &AppState, user_id: &str) -> Vec<(String, String, bool, i64)> {
    state
        .store
        .list_vault_attachment_refs_for_user(user_id)
        .unwrap()
        .into_iter()
        .map(|row| (row.name, row.hash, row.referenced, row.last_referenced_at))
        .collect()
}

/// Replace an account's stored snapshot directly (no reconcile hook), so tests
/// can drive `reconcile_user_references` with injected timestamps.
fn replace_snapshot_direct(
    state: &AppState,
    account: &Account,
    mutate: impl FnOnce(&mut Value),
) {
    let (_version, text, _updated) = state
        .store
        .get_vault_snapshot(&account.user_id)
        .unwrap()
        .expect("snapshot exists");
    let mut snapshot: Value = serde_json::from_str(&text).unwrap();
    mutate(&mut snapshot);
    let serialized = serde_json::to_string(&snapshot).unwrap();
    state
        .store
        .put_vault_snapshot(&account.user_id, &serialized)
        .unwrap();
}

fn set_note_markdown(snapshot: &mut Value, note_uid: &str, markdown: &str) {
    let notes = snapshot["notes"].as_array_mut().unwrap();
    let note = notes
        .iter_mut()
        .find(|note| note["uid"] == note_uid)
        .expect("note exists");
    note["markdown"] = json!(markdown);
}

#[tokio::test]
async fn browser_upload_endpoint_dedupes_bytes_globally_and_keeps_access_isolated() {
    let (app, state) = build();
    let alice = register_account(&app).await;
    let bob = register_account(&app).await;
    let (note1, uid1) = create_note(&app, &alice, None, "笔记一", "正文").await;
    let (note2, uid2) = create_note(&app, &alice, None, "笔记二", "正文").await;
    let (bob_note, _) = create_note(&app, &bob, None, "B 的笔记", "正文").await;

    let png = b"\x89PNG\r\n\x1a\nsame-image-bytes".to_vec();
    let expected_hash = blake3::hash(&png).to_hex().to_string();

    // Requires auth.
    let (status, _) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=photo.png&note_id={note1}"),
        None,
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Missing filename / unknown note id are rejected.
    let (status, _) = post_attachment(
        &app,
        &format!("/api/vault/attachments?note_id={note1}"),
        Some(&alice.access),
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, body) = post_attachment(
        &app,
        "/api/vault/attachments?filename=photo.png&note_id=99999",
        Some(&alice.access),
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "not_found");

    // First browser upload: derived content-addressed name and metadata.
    let (status, created) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=photo.png&note_id={note1}"),
        Some(&alice.access),
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let name1 = created["name"].as_str().unwrap().to_string();
    assert_eq!(name1, format!("photo-{}.png", &expected_hash[..8]));
    assert_eq!(created["hash"], expected_hash);
    assert_eq!(created["size"], png.len());
    assert_eq!(created["mime"], "image/png");
    assert_eq!(created["kind"], "image");
    assert_eq!(created["href"], format!("assets/{name1}"));
    assert_eq!(created["note_uid"], uid1);
    assert!(!created["deduplicated"].as_bool().unwrap());

    // Bytes are served to the uploader and list_attachments returns the row.
    let (status, raw) = get_raw(
        &app,
        &format!("/api/vault/attachments/{name1}"),
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, png);
    let listed = rpc_ok(
        &app,
        &alice,
        "list_attachments",
        json!({ "dbPath": "vault", "filter": { "node_id": note1, "offset": 0, "limit": 100 } }),
    )
    .await;
    let items = listed["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["filename"], name1);
    assert_eq!(items[0]["size"], png.len());
    assert_eq!(items[0]["mime"], "image/png");

    // Re-uploading the same bytes to the same note with another name dedupes
    // onto the existing row.
    let (status, again) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=other-name.png&note_id={note1}"),
        Some(&alice.access),
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["deduplicated"], true);
    assert_eq!(again["name"], name1);

    // Same bytes in a second note of the same account: new row (different
    // note_uid and suffixed name) but still ONE global blob.
    let (status, second) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=photo.png&note_id={note2}"),
        Some(&alice.access),
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    let name2 = second["name"].as_str().unwrap().to_string();
    assert_eq!(name2, format!("photo-{}-2.png", &expected_hash[..8]));
    assert_eq!(second["note_uid"], uid2);
    assert!(!second["deduplicated"].as_bool().unwrap());
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 1);

    // Same bytes uploaded by another account: own namespace row, same global
    // blob (global content-addressed de-duplication).
    let (status, bob_upload) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=photo.png&note_id={bob_note}"),
        Some(&bob.access),
        Some("image/png"),
        png.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{bob_upload}");
    assert_eq!(bob_upload["name"], format!("photo-{}.png", &expected_hash[..8]));
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 1);
    assert_eq!(
        state.store.list_vault_attachments(&alice.user_id).unwrap().len(),
        2
    );
    assert_eq!(
        state.store.list_vault_attachments(&bob.user_id).unwrap().len(),
        1
    );

    // Both accounts can read the shared-name row from their own namespace.
    let bob_name = bob_upload["name"].as_str().unwrap();
    let (status, raw) = get_raw(&app, &format!("/api/vault/attachments/{bob_name}"), Some(&bob.access)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, png);

    // Extra file types and a unicode filename (percent-encoded query).
    let (status, doc) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=report.pdf&note_id={note1}"),
        Some(&alice.access),
        Some("application/pdf"),
        b"%PDF-1.7 fake".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(doc["kind"], "pdf");

    // Access stays per-account even though the blob is shared: Bob cannot read
    // Alice's report.pdf (and Alice cannot read a Bob-only file).
    let doc_name = doc["name"].as_str().unwrap();
    let (status, _) = get_raw(&app, &format!("/api/vault/attachments/{doc_name}"), Some(&bob.access)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, bob_only) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=bob-only.bin&note_id={bob_note}"),
        Some(&bob.access),
        Some("application/octet-stream"),
        b"bob-private-bytes".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let bob_only_name = bob_only["name"].as_str().unwrap();
    let (status, _) = get_raw(&app, &format!("/api/vault/attachments/{bob_only_name}"), Some(&alice.access)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, log) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=%E6%97%A5%E5%BF%97%201.txt&note_id={note1}"),
        Some(&alice.access),
        Some("text/plain"),
        b"hello".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{log}");
    let log_name = log["name"].as_str().unwrap();
    assert!(log_name.starts_with("日志-1-"), "{log_name}");
    assert!(log_name.ends_with(".txt"), "{log_name}");
    assert_eq!(log["kind"], "file");
    let (status, raw) = get_raw(
        &app,
        &format!("/api/vault/attachments/{}", url_encode(log_name)),
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(raw, b"hello");
}

fn url_encode(raw: &str) -> String {
    let mut out = String::new();
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[tokio::test]
async fn storage_usage_rpc_reports_real_text_attachments_types_and_folder_rollup() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let bob = register_account(&app).await;

    // Unauthenticated call is rejected.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/web/rpc/storage_usage",
        json!({ "dbPath": "z-notes-web" }),
        &[],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let work = rpc_ok(
        &app,
        &alice,
        "create_node",
        json!({ "dbPath": "vault", "parentId": null, "nodeType": "folder", "title": "工作" }),
    )
    .await;
    let work_id = work["id"].as_i64().unwrap();
    let project = rpc_ok(
        &app,
        &alice,
        "create_node",
        json!({ "dbPath": "vault", "parentId": work_id, "nodeType": "folder", "title": "项目" }),
    )
    .await;
    let project_id = project["id"].as_i64().unwrap();

    let (note1, uid1) = create_note(&app, &alice, Some(project_id), "计划", "hello world").await;
    let (note2, uid2) = create_note(&app, &alice, Some(work_id), "记录", "notes body").await;

    let pic = b"png-image-payload-123".to_vec();
    let pdf = b"%PDF-1.7-payload".to_vec();
    let video = b"mp4-video-payload".to_vec();
    // Two rows referencing the same picture bytes (one per note) + pdf + video.
    for (filename, note_id, mime, bytes) in [
        ("pic.png", note1, "image/png", pic.clone()),
        ("pic.png", note2, "image/png", pic.clone()),
        ("doc.pdf", note1, "application/pdf", pdf.clone()),
        ("clip.mp4", note2, "video/mp4", video.clone()),
    ] {
        let (status, body) = post_attachment(
            &app,
            &format!("/api/vault/attachments?filename={filename}&note_id={note_id}"),
            Some(&alice.access),
            Some(mime),
            bytes,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    // Expected note text bytes come from the stored snapshot itself.
    let (_status, snapshot_raw) = get_raw(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    let snapshot: Value = serde_json::from_slice(&snapshot_raw).unwrap();
    let expected_note_bytes: u64 = snapshot["notes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|note| {
            (note["title"].as_str().unwrap().len() + note["markdown"].as_str().unwrap().len()) as u64
        })
        .sum();
    assert_eq!(snapshot["notes"].as_array().unwrap().len(), 2);
    assert!(snapshot["notes"][0]["uid"].is_string());
    let _ = (uid1, uid2);

    let usage = rpc_ok(
        &app,
        &alice,
        "storage_usage",
        json!({ "dbPath": "z-notes-web" }),
    )
    .await;
    assert_eq!(usage["vault_path"], "服务器端（笔记保存在服务器）");
    assert_eq!(usage["note_count"], 2);
    assert_eq!(usage["note_bytes"].as_u64().unwrap(), expected_note_bytes);
    assert_eq!(usage["attachment_count"], 4);
    assert_eq!(usage["attachment_file_count"], 3);
    let expected_attachment_bytes = (pic.len() + pdf.len() + video.len()) as u64;
    assert_eq!(usage["attachment_bytes"].as_u64().unwrap(), expected_attachment_bytes);
    assert_eq!(
        usage["total_bytes"].as_u64().unwrap(),
        expected_note_bytes + expected_attachment_bytes
    );
    assert!(usage["db_bytes"].as_u64().unwrap() > 0);

    let by_type = usage["by_type"].as_array().unwrap();
    assert_eq!(by_type.len(), 4);
    let type_row = |kind: &str| {
        by_type
            .iter()
            .find(|row| row["kind"] == kind)
            .unwrap_or_else(|| panic!("missing type {kind}"))
            .clone()
    };
    assert_eq!(type_row("text")["bytes"].as_u64().unwrap(), expected_note_bytes);
    assert_eq!(type_row("text")["count"], 2);
    assert_eq!(type_row("image")["bytes"].as_u64().unwrap(), pic.len() as u64);
    assert_eq!(type_row("image")["count"], 2);
    assert_eq!(type_row("video")["bytes"].as_u64().unwrap(), video.len() as u64);
    assert_eq!(type_row("video")["count"], 1);
    assert_eq!(type_row("file")["bytes"].as_u64().unwrap(), pdf.len() as u64);
    assert_eq!(type_row("file")["count"], 1);

    let folders = usage["by_folder"].as_array().unwrap();
    assert_eq!(folders.len(), 1, "{usage}");
    assert_eq!(folders[0]["title"], "工作");
    assert_eq!(folders[0]["note_count"], 2);
    assert_eq!(folders[0]["attachment_count"], 4);
    assert_eq!(folders[0]["bytes"].as_u64().unwrap(), usage["total_bytes"].as_u64().unwrap());
    assert_eq!(folders[0]["bytes_by_type"].as_array().unwrap().len(), 4);

    let kinds = usage["attachment_kinds"].as_array().unwrap();
    let kind_names: Vec<&str> = kinds.iter().map(|row| row["kind"].as_str().unwrap()).collect();
    assert!(kind_names.contains(&"image"));
    assert!(kind_names.contains(&"pdf"));
    assert!(kind_names.contains(&"video"));
    let image_kind = kinds.iter().find(|row| row["kind"] == "image").unwrap();
    assert_eq!(image_kind["bytes"].as_u64().unwrap(), pic.len() as u64);
    assert_eq!(image_kind["count"], 2);

    // Another account sees only its own (empty) account data.
    let bob_usage = rpc_ok(
        &app,
        &bob,
        "storage_usage",
        json!({ "dbPath": "z-notes-web" }),
    )
    .await;
    assert_eq!(bob_usage["note_count"], 0);
    assert_eq!(bob_usage["attachment_count"], 0);
    assert_eq!(bob_usage["total_bytes"], 0);
    assert_eq!(bob_usage["by_folder"].as_array().unwrap().len(), 0);
    assert_eq!(bob_usage["by_type"].as_array().unwrap().len(), 4);
}

#[tokio::test]
async fn retention_sweep_keeps_until_30_days_and_re_reference_cancels_deletion() {
    let (app, state) = build();
    let alice = register_account(&app).await;
    let (note_id, note_uid) = create_note(&app, &alice, None, "带附件", "正文").await;
    let payload = b"retained-image-bytes".to_vec();
    let (status, uploaded) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=pic.png&note_id={note_id}"),
        Some(&alice.access),
        Some("image/png"),
        payload.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let name = uploaded["name"].as_str().unwrap().to_string();

    // Reference it from the note's Markdown, then reconcile at injected T0.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &note_uid, &format!("![pic](assets/{name})"));
    });
    reconcile_user_references(&state, &alice.user_id, T0).unwrap();
    let refs = is_deduped_refs(&state, &alice.user_id);
    assert_eq!(refs.len(), 1);
    assert!(refs[0].2, "referenced row should be marked referenced");
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 1);

    // Remove the reference at T0; reconcile starts the grace clock at T0.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &note_uid, "no attachments here");
    });
    reconcile_user_references(&state, &alice.user_id, T0).unwrap();
    let refs = is_deduped_refs(&state, &alice.user_id);
    assert!(!refs[0].2);
    assert_eq!(refs[0].3, T0);

    // 29 days later: still kept (row + blob).
    let report = sweep_attachments(&state, T0 + 29 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 0);
    assert_eq!(report.removed_blobs, 0);
    assert_eq!(report.unreferenced_attachments, 1);
    assert!(state.store.get_vault_attachment(&alice.user_id, &name).unwrap().is_some());
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 1);

    // 31 days later: row and global blob are deleted.
    let report = sweep_attachments(&state, T0 + 31 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 1);
    assert_eq!(report.removed_blobs, 1);
    assert!(state.store.get_vault_attachment(&alice.user_id, &name).unwrap().is_none());
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 0);
    let manifest = rpc_ok(
        &app,
        &alice,
        "list_attachments",
        json!({ "dbPath": "vault", "filter": { "node_id": note_id, "offset": 0, "limit": 100 } }),
    )
    .await;
    assert_eq!(manifest["items"].as_array().unwrap().len(), 0);

    // ---- Re-reference cancels the deletion clock -------------------------
    let (note2, _) = create_note(&app, &alice, None, "再次引用", "正文").await;
    let (status, uploaded) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=second.png&note_id={note2}"),
        Some(&alice.access),
        Some("image/png"),
        payload.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let name2 = uploaded["name"].as_str().unwrap().to_string();
    // The second note's snapshot uid (the first note is still in the snapshot).
    let second_uid = {
        let (_v, text, _u) = state.store.get_vault_snapshot(&alice.user_id).unwrap().unwrap();
        let snapshot: Value = serde_json::from_str(&text).unwrap();
        let notes = snapshot["notes"].as_array().unwrap();
        notes
            .iter()
            .find(|note| note["uid"] != note_uid)
            .map(|note| note["uid"].as_str().unwrap().to_string())
            .unwrap()
    };
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &second_uid, &format!("![x](assets/{name2})"));
    });
    reconcile_user_references(&state, &alice.user_id, T0 + DAY).unwrap();
    // Lose the reference at T0 + 2d.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &second_uid, "removed");
    });
    reconcile_user_references(&state, &alice.user_id, T0 + 2 * DAY).unwrap();
    // Re-add the reference at T0 + 20d: deletion is cancelled.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &second_uid, &format!("![x](assets/{name2})"));
    });
    reconcile_user_references(&state, &alice.user_id, T0 + 20 * DAY).unwrap();
    // Sweep more than 30 days after the first removal — still referenced.
    let report = sweep_attachments(&state, T0 + 40 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 0, "{report:?}");
    assert_eq!(report.unreferenced_attachments, 0);
    assert!(state.store.get_vault_attachment(&alice.user_id, &name2).unwrap().is_some());
    // Remove again at T0 + 41d; 29 days later kept, 31 days later deleted.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &second_uid, "removed again");
    });
    reconcile_user_references(&state, &alice.user_id, T0 + 41 * DAY).unwrap();
    let report = sweep_attachments(&state, T0 + 70 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 0, "{report:?}");
    assert!(state.store.get_vault_attachment(&alice.user_id, &name2).unwrap().is_some());
    let report = sweep_attachments(&state, T0 + 72 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 1);
    assert_eq!(report.removed_blobs, 1);
    assert!(state.store.get_vault_attachment(&alice.user_id, &name2).unwrap().is_none());

    // Configurable shorter TTL: 1-hour retention deletes after two hours.
    let (note3, uid3) = create_note(&app, &alice, None, "短保留", "正文").await;
    let (status, short) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=short.png&note_id={note3}"),
        Some(&alice.access),
        Some("image/png"),
        b"short-ttl-payload".to_vec(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let short_name = short["name"].as_str().unwrap().to_string();
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &uid3, &format!("![s](assets/{short_name})"));
    });
    reconcile_user_references(&state, &alice.user_id, T0).unwrap();
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &uid3, "gone");
    });
    reconcile_user_references(&state, &alice.user_id, T0).unwrap();
    let report = sweep_attachments(&state, T0 + 3600, 3600).unwrap();
    assert_eq!(report.removed_attachments, 1);
    assert!(state.store.get_vault_attachment(&alice.user_id, &short_name).unwrap().is_none());
}

#[tokio::test]
async fn retention_sweep_keeps_shared_blob_while_any_account_still_references_it() {
    let (app, state) = build();
    let alice = register_account(&app).await;
    let bob = register_account(&app).await;
    let (alice_note, alice_uid) = create_note(&app, &alice, None, "A", "body").await;
    let (bob_note, bob_uid) = create_note(&app, &bob, None, "B", "body").await;
    let shared = b"cross-account-shared-bytes".to_vec();

    let (status, a_upload) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=shared.png&note_id={alice_note}"),
        Some(&alice.access),
        Some("image/png"),
        shared.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let a_name = a_upload["name"].as_str().unwrap().to_string();
    let (status, b_upload) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=shared.png&note_id={bob_note}"),
        Some(&bob.access),
        Some("image/png"),
        shared.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let b_name = b_upload["name"].as_str().unwrap().to_string();
    assert_eq!(a_name, b_name);
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 1);
    assert_eq!(state.store.list_vault_attachments(&alice.user_id).unwrap().len(), 1);
    assert_eq!(state.store.list_vault_attachments(&bob.user_id).unwrap().len(), 1);
    assert_ne!(alice_uid, bob_uid);

    // Both notes reference their row.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &alice_uid, &format!("![x](assets/{a_name})"));
    });
    replace_snapshot_direct(&state, &bob, |snapshot| {
        set_note_markdown(snapshot, &bob_uid, &format!("![x](assets/{b_name})"));
    });
    reconcile_user_references(&state, &alice.user_id, T0).unwrap();
    reconcile_user_references(&state, &bob.user_id, T0).unwrap();

    // Alice stops referencing at T0 + 1d; Bob still does.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &alice_uid, "no ref");
    });
    reconcile_user_references(&state, &alice.user_id, T0 + DAY).unwrap();

    // 31 days later Alice's row is gone, but Bob's reference keeps the blob
    // alive and Bob can still read the bytes.
    let report = sweep_attachments(&state, T0 + 31 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 1);
    assert_eq!(report.removed_blobs, 0, "{report:?}");
    assert!(state.store.get_vault_attachment(&alice.user_id, &a_name).unwrap().is_none());
    let record = state.store.get_vault_attachment(&bob.user_id, &b_name).unwrap().unwrap();
    assert_eq!(record.data, shared);
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 1);

    // Bob stops referencing at T0 + 32d: blob goes away only after his 30d
    // grace window expires too.
    replace_snapshot_direct(&state, &bob, |snapshot| {
        set_note_markdown(snapshot, &bob_uid, "no ref either");
    });
    reconcile_user_references(&state, &bob.user_id, T0 + 32 * DAY).unwrap();
    let report = sweep_attachments(&state, T0 + 60 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 0, "{report:?}");
    assert_eq!(report.removed_blobs, 0);
    assert!(state.store.get_vault_attachment(&bob.user_id, &b_name).unwrap().is_some());
    let report = sweep_attachments(&state, T0 + 63 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 1);
    assert_eq!(report.removed_blobs, 1);
    assert!(state.store.get_vault_attachment(&bob.user_id, &b_name).unwrap().is_none());
    assert_eq!(state.store.count_vault_attachment_blobs().unwrap(), 0);
}

#[tokio::test]
async fn live_share_reference_pins_attachment_until_share_is_revoked() {
    let (app, state) = build();
    let alice = register_account(&app).await;
    let (note_id, note_uid) = create_note(&app, &alice, None, "分享篇", "正文").await;
    let payload = b"shared-image-bytes".to_vec();
    let (status, uploaded) = post_attachment(
        &app,
        &format!("/api/vault/attachments?filename=pic.png&note_id={note_id}"),
        Some(&alice.access),
        Some("image/png"),
        payload,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let name = uploaded["name"].as_str().unwrap().to_string();

    // Note references the attachment and a live share points at the note doc.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &note_uid, &format!("![x](assets/{name})"));
    });
    reconcile_user_references(&state, &alice.user_id, T0).unwrap();
    let (status, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": format!("note-{note_id}"), "permission": "read", "expires_in_secs": null }),
        &[("authorization", &format!("Bearer {}", alice.access))],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let share_id = share["share_id"].as_str().unwrap().to_string();

    // The projected note document (what share pages read) references the
    // attachment too.
    state
        .set_doc_text_as(
            Some(&alice.user_id),
            &format!("note-{note_id}"),
            &format!("![x](assets/{name})"),
        )
        .unwrap();

    // Even after the snapshot drops the reference, the live share document
    // still mentions the attachment, so the row stays referenced.
    replace_snapshot_direct(&state, &alice, |snapshot| {
        set_note_markdown(snapshot, &note_uid, "no ref in snapshot");
    });
    reconcile_user_references(&state, &alice.user_id, T0 + DAY).unwrap();
    let refs = is_deduped_refs(&state, &alice.user_id);
    assert!(refs[0].2, "live share should keep the attachment referenced");
    let report = sweep_attachments(&state, T0 + 40 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 0);
    assert!(state.store.get_vault_attachment(&alice.user_id, &name).unwrap().is_some());

    // Revoke the share: the next reconcile starts the deletion clock and the
    // sweep after 30 days removes row + blob.
    let status = send(
        &app,
        Request::builder()
            .method("DELETE")
            .uri(format!("/api/shares/{share_id}"))
            .header(header::AUTHORIZATION, format!("Bearer {}", alice.access))
            .header("x-forwarded-for", next_ip())
            .body(Body::empty())
            .unwrap(),
    )
    .await
    .0;
    assert_eq!(status, StatusCode::NO_CONTENT);
    reconcile_user_references(&state, &alice.user_id, T0 + 41 * DAY).unwrap();
    let refs = is_deduped_refs(&state, &alice.user_id);
    assert!(!refs[0].2);
    let report = sweep_attachments(&state, T0 + 72 * DAY, 30 * DAY).unwrap();
    assert_eq!(report.removed_attachments, 1);
    assert_eq!(report.removed_blobs, 1);
}
