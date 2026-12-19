//! End-to-end tests for note revision history, block attribution and rollback:
//! version recording/merging/pruning, per-block attribution across RPC,
//! realtime `note-text` and whole-snapshot `PUT`, restore + realtime broadcast,
//! and account isolation / token requirements.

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

use znotes_server::history::{block_hash, markdown_blocks, record_version_if_changed, update_attribution};
use znotes_server::store::Store;
use znotes_server::{router, AppState};

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

const PASSWORD: &str = "History-Notes-Test-42!";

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

#[derive(Clone)]
struct Account {
    access: String,
    user_id: String,
    email: String,
}

async fn register_account(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("history{id}@example.com");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": PASSWORD }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let user_id = body["user_id"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_default();
    let account = login_device(app, &email, &user_id, "device-1", "测试桌面", "desktop").await;
    assert_eq!(account.email, email);
    account
}

async fn login_device(
    app: &Router,
    email: &str,
    user_id: &str,
    device_id: &str,
    device_name: &str,
    platform: &str,
) -> Account {
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": PASSWORD,
            "device_id": device_id,
            "device_name": device_name,
            "platform": platform,
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login body: {body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        user_id: user_id.to_string(),
        email: email.to_string(),
    }
}

fn note_snapshot(notes: Value) -> Value {
    json!({
        "version": 0,
        "folders": [
            { "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }
        ],
        "notes": notes
    })
}

fn note_json(uid: &str, title: &str, markdown: &str) -> Value {
    json!({
        "uid": uid,
        "parent_uid": "f-default",
        "title": title,
        "note_type": "text",
        "sort": 0,
        "created_at": "2026-01-01T00:00:00.000Z",
        "updated_at": "2026-01-02T00:00:00.000Z",
        "markdown": markdown,
    })
}

async fn rpc_call(app: &Router, token: &str, command: &str, args: Value) -> Value {
    let (status, body) = json_request(
        app,
        "POST",
        &format!("/api/web/rpc/{command}"),
        args,
        Some(token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "rpc {command}: {body}");
    body
}

async fn put_snapshot(app: &Router, token: &str, snapshot: Value) -> (StatusCode, Value) {
    json_request(app, "PUT", "/api/vault/snapshot", snapshot, Some(token)).await
}

async fn history(app: &Router, token: &str, note_uid: &str) -> (StatusCode, Value) {
    get_request(
        app,
        &format!("/api/vault/notes/{note_uid}/history"),
        Some(token),
    )
    .await
}

async fn version_detail(app: &Router, token: &str, note_uid: &str, version_id: &str) -> (StatusCode, Value) {
    get_request(
        app,
        &format!("/api/vault/notes/{note_uid}/versions/{version_id}"),
        Some(token),
    )
    .await
}

async fn rollback(app: &Router, token: Option<&str>, note_uid: &str, version_id: &str) -> (StatusCode, Value) {
    json_request(
        app,
        "POST",
        &format!("/api/vault/notes/{note_uid}/rollback"),
        json!({ "version_id": version_id }),
        token,
    )
    .await
}

fn attribution_by_preview(value: &Value) -> Vec<(String, String, String)> {
    value["attribution"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| {
            (
                row["preview"].as_str().unwrap().to_string(),
                row["author"].as_str().unwrap().to_string(),
                row["device"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

#[test]
fn markdown_blocks_split_on_blank_lines_outside_fences() {
    let markdown = "# 标题\n\n第一段\n继续第一段\n\n```rust\nfn a() {}\n\nfn b() {}\n```\n\n- 列表一\n- 列表二\n\n> 引用\n\n~~~js\nconst x = 1;\n\nconst y = 2;\n~~~\n\n\n";
    let blocks = markdown_blocks(markdown);
    assert_eq!(
        blocks,
        vec![
            "# 标题".to_string(),
            "第一段\n继续第一段".to_string(),
            "```rust\nfn a() {}\n\nfn b() {}\n```".to_string(),
            "- 列表一\n- 列表二".to_string(),
            "> 引用".to_string(),
            "~~~js\nconst x = 1;\n\nconst y = 2;\n~~~".to_string(),
        ]
    );
    assert!(markdown_blocks("   \n\n\t\n").is_empty());
    assert!(markdown_blocks("").is_empty());
    // Single line without trailing blank still becomes a block.
    assert_eq!(markdown_blocks("只有一段"), vec!["只有一段".to_string()]);
}

#[test]
fn block_hash_is_trimmed_sha256_prefix() {
    // SHA-256("abc") = ba7816bf8f01cfea414140de5dae2223...
    assert_eq!(block_hash("abc"), "ba7816bf8f01cfea");
    assert_eq!(block_hash("  abc  "), block_hash("abc"));
    assert_eq!(block_hash("段落\n第二行").len(), 16);
    assert!(block_hash("段落").chars().all(|c| c.is_ascii_hexdigit()));
    assert_ne!(block_hash("甲"), block_hash("乙"));
}

#[test]
fn update_attribution_keeps_unchanged_blocks_and_drops_deleted() {
    let old = json!({
        "author": "old@example.com",
        "device": "旧设备",
        "updated_at": "2026-01-01T00:00:00.000Z"
    });
    let mut old_attr = serde_json::Map::new();
    old_attr.insert(block_hash("A"), old.clone());
    old_attr.insert(block_hash("已删除"), old.clone());

    let updated = update_attribution(
        "A\n\n已删除",
        &old_attr,
        "A\n\nB",
        "new@example.com",
        "新设备",
        "2026-02-02T00:00:00.000Z",
    );
    assert_eq!(updated.len(), 2);
    assert_eq!(updated.get(&block_hash("A")), Some(&old));
    assert_eq!(
        updated.get(&block_hash("B")),
        Some(&json!({
            "author": "new@example.com",
            "device": "新设备",
            "updated_at": "2026-02-02T00:00:00.000Z"
        }))
    );
    assert!(!updated.contains_key(&block_hash("已删除")));

    // Only new blocks are kept after another update.
    let next = update_attribution(
        "A\n\nB",
        &updated,
        "B",
        "third@example.com",
        "三设备",
        "2026-03-03T00:00:00.000Z",
    );
    assert_eq!(next.len(), 1);
    assert_eq!(
        next.get(&block_hash("B")).unwrap()["author"],
        "new@example.com"
    );
}

/* -------------------------------------------------------------------------- */
/* Version recording, merging and pruning                                     */
/* -------------------------------------------------------------------------- */

#[tokio::test]
async fn versions_merge_same_author_device_within_window_and_prune_to_fifty() {
    let (app, state) = build();
    let account = register_account(&app).await;

    // First upload records the baseline version 1.
    let (status, put) = put_snapshot(
        &app,
        &account.access,
        note_snapshot(json!([note_json("n-1", "标题", "v1")])),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    assert_eq!(put["version"], 1);
    let (status, hist) = history(&app, &account.access, "n-1").await;
    assert_eq!(status, StatusCode::OK, "{hist}");
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 1);
    let initial_id = versions[0]["id"].as_str().unwrap().to_string();
    let initial_created = versions[0]["created_at"].as_str().unwrap().to_string();
    assert!(initial_id.starts_with("v-"), "{initial_id}");
    let id_parts: Vec<&str> = initial_id.split('-').collect();
    assert_eq!(id_parts.len(), 3);
    assert_eq!(id_parts[2].len(), 4);
    assert!(id_parts[2].chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(versions[0]["preview"], "v1");
    assert_eq!(versions[0]["chars"], 2);
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[0]["author"], account.email);
    assert_eq!(versions[0]["device"], "测试桌面 · desktop");
    assert!(initial_created.ends_with('Z'));

    // Same author + device within the window, but the latest version is still
    // the baseline: never merge over it — a second version is inserted.
    let rpc = rpc_call(
        &app,
        &account.access,
        "write_note",
        json!({ "noteId": 1, "content": "v2 内容", "expectedMtime": null }),
    )
    .await;
    assert_eq!(rpc["status"], "ok", "{rpc}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2, "baseline version is never overwritten: {hist}");
    let edit_id = versions[0]["id"].as_str().unwrap().to_string();
    assert_ne!(edit_id, initial_id);
    assert_eq!(versions[0]["preview"], "v2 内容");
    assert_eq!(versions[0]["chars"], "v2 内容".chars().count());
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[0]["author"], account.email);
    assert_eq!(versions[0]["device"], "测试桌面 · desktop");
    assert_eq!(versions[1]["id"], initial_id);
    assert_eq!(versions[1]["preview"], "v1");
    assert_eq!(versions[1]["current"], false);
    assert_eq!(versions[1]["created_at"], initial_created);

    // A second edit by the same author/device within 120s now merges into the
    // latest version (same id) while the baseline stays untouched.
    let rpc = rpc_call(
        &app,
        &account.access,
        "write_note",
        json!({ "noteId": 1, "content": "v2 第二次", "expectedMtime": null }),
    )
    .await;
    assert_eq!(rpc["status"], "ok", "{rpc}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2, "subsequent same-author edits merge: {hist}");
    assert_eq!(versions[0]["id"], edit_id);
    assert_eq!(versions[0]["preview"], "v2 第二次");
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[1]["id"], initial_id);
    assert_eq!(versions[1]["preview"], "v1");
    assert_eq!(versions[1]["created_at"], initial_created);

    // A second device of the same account: different device → new version.
    let second_device = login_device(
        &app,
        &account.email,
        &account.user_id,
        "device-2",
        "第二桌面",
        "windows",
    )
    .await;
    let long_body = "长正文".repeat(60);
    let rpc = rpc_call(
        &app,
        &second_device.access,
        "write_note",
        json!({ "noteId": 1, "content": long_body, "expectedMtime": null }),
    )
    .await;
    assert_eq!(rpc["status"], "ok", "{rpc}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 3, "{hist}");
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[0]["device"], "第二桌面 · Windows");
    assert_eq!(versions[0]["author"], account.email);
    assert_eq!(versions[0]["chars"], long_body.chars().count());
    assert_eq!(versions[0]["preview"], long_body.chars().take(120).collect::<String>());
    assert_eq!(versions[1]["id"], edit_id);
    assert_eq!(versions[1]["current"], false);
    assert_eq!(versions[1]["preview"], "v2 第二次");
    assert_eq!(versions[2]["id"], initial_id);
    assert_eq!(versions[2]["preview"], "v1");
    assert_eq!(versions[2]["created_at"], initial_created);

    // Version detail returns the full body; the baseline is still the upload.
    let newest_id = versions[0]["id"].as_str().unwrap();
    let (status, detail) = version_detail(&app, &account.access, "n-1", newest_id).await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["id"], newest_id);
    assert_eq!(detail["markdown"], long_body);
    assert_eq!(detail["device"], "第二桌面 · Windows");
    assert!(detail["created_at"].as_str().unwrap().ends_with('Z'));
    let (status, old_detail) = version_detail(&app, &account.access, "n-1", &initial_id).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(old_detail["markdown"], "v1");

    // Window and author rules at the helper level (after a baseline exists).
    let user = account.user_id.as_str();
    record_version_if_changed(&state, user, "n-window", "a", "b0", "seed@example.com", "seed-dev", 900).unwrap();
    let rows = state.store.list_note_versions(user, "n-window", 100).unwrap();
    assert_eq!(rows.len(), 1);
    // Baseline exists, but a different author/device still starts a new row.
    record_version_if_changed(&state, user, "n-window", "b0", "b1", "alice@example.com", "dev", 1_000).unwrap();
    let rows = state.store.list_note_versions(user, "n-window", 100).unwrap();
    assert_eq!(rows.len(), 2);
    record_version_if_changed(&state, user, "n-window", "b1", "b2", "alice@example.com", "dev", 1_120).unwrap();
    let rows = state.store.list_note_versions(user, "n-window", 100).unwrap();
    assert_eq!(rows.len(), 2, "exactly 120s still merges once two versions exist");
    assert_eq!(rows[0].markdown, "b2");
    assert_eq!(rows[0].created_at, 1_120);
    assert_eq!(rows[1].markdown, "b0");
    record_version_if_changed(&state, user, "n-window", "b2", "b3", "alice@example.com", "dev", 1_241).unwrap();
    let rows = state.store.list_note_versions(user, "n-window", 100).unwrap();
    assert_eq!(rows.len(), 3, "past 120s starts a new version");
    assert_eq!(rows[0].markdown, "b3");
    record_version_if_changed(&state, user, "n-window", "b3", "b4", "bob@example.com", "dev", 1_242).unwrap();
    let rows = state.store.list_note_versions(user, "n-window", 100).unwrap();
    assert_eq!(rows.len(), 4, "a different author starts a new version");
    assert_eq!(rows[0].author, "bob@example.com");
    record_version_if_changed(&state, user, "n-window", "same", "same", "carol@example.com", "dev", 1_243).unwrap();
    assert_eq!(
        state.store.list_note_versions(user, "n-window", 100).unwrap().len(),
        4,
        "unchanged body records nothing"
    );

    // Pruning keeps the newest 50 rows per note.
    for index in 0..60 {
        record_version_if_changed(
            &state,
            user,
            "n-prune",
            "old",
            &format!("body {index}"),
            &format!("author{index}@example.com"),
            "dev",
            2_000_000 + index,
        )
        .unwrap();
    }
    let rows = state.store.list_note_versions(user, "n-prune", 100).unwrap();
    assert_eq!(rows.len(), 50);
    assert_eq!(rows[0].markdown, "body 59");
    assert_eq!(rows[49].markdown, "body 10");
    assert!(state
        .store
        .get_note_version(user, "n-prune", &rows[49].id)
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn initial_uploaded_version_survives_early_same_author_edits() {
    let (app, _state) = build();
    let account = register_account(&app).await;
    let original = "初始正文\n\n第二段";

    // First whole-vault upload records the baseline version.
    let (status, put) = put_snapshot(
        &app,
        &account.access,
        note_snapshot(json!([note_json("n-1", "欢迎使用 Z-Notes", original)])),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 1);
    let initial_id = versions[0]["id"].as_str().unwrap().to_string();
    let initial_created = versions[0]["created_at"].as_str().unwrap().to_string();
    assert_eq!(versions[0]["preview"], "初始正文 第二段");
    assert_eq!(versions[0]["current"], true);

    // Same account + same device edits well inside the 120s merge window
    // through the realtime `note-text` channel: the baseline must stay intact
    // and the edit becomes a separate second version.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &account.access).await;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");
    let base = first["snapshot"]["notes"][0]["updated_at"]
        .as_str()
        .unwrap()
        .to_string();
    let edited_once = "初始正文\n\n第二段【桌面A】";
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": "n-1",
                "markdown": edited_once,
                "base_updated_at": base,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    let updated_at = ack["updated_at"].as_str().unwrap().to_string();

    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2, "initial version must be preserved: {hist}");
    let edited_id = versions[0]["id"].as_str().unwrap().to_string();
    assert_ne!(edited_id, initial_id);
    assert_eq!(versions[0]["preview"], "初始正文 第二段【桌面A】");
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[0]["author"], account.email);
    assert_eq!(versions[0]["device"], "测试桌面 · desktop");
    assert_eq!(versions[1]["id"], initial_id);
    assert_eq!(versions[1]["preview"], "初始正文 第二段");
    assert_eq!(versions[1]["current"], false);
    assert_eq!(versions[1]["created_at"], initial_created);
    let (status, initial_detail) = version_detail(&app, &account.access, "n-1", &initial_id).await;
    assert_eq!(status, StatusCode::OK, "{initial_detail}");
    assert_eq!(initial_detail["markdown"], original);

    // A second edit by the same author/device within the window merges into
    // the latest version (still 2 versions; baseline unchanged).
    let edited_twice = "初始正文改\n\n第二段【桌面A】";
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": "n-1",
                "markdown": edited_twice,
                "base_updated_at": updated_at,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2, "second early edit merges into latest: {hist}");
    assert_eq!(versions[0]["id"], edited_id);
    assert_eq!(versions[0]["preview"], "初始正文改 第二段【桌面A】");
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[1]["id"], initial_id);
    assert_eq!(versions[1]["preview"], "初始正文 第二段");
    assert_eq!(versions[1]["created_at"], initial_created);
    let (_, initial_detail) = version_detail(&app, &account.access, "n-1", &initial_id).await;
    assert_eq!(initial_detail["markdown"], original);

    // Another device of the same account still adds its own version, and the
    // baseline remains the very first upload.
    let second_device = login_device(
        &app,
        &account.email,
        &account.user_id,
        "device-2",
        "第二桌面",
        "windows",
    )
    .await;
    let rpc = rpc_call(
        &app,
        &second_device.access,
        "write_note",
        json!({ "noteId": 1, "content": "第三版", "expectedMtime": null }),
    )
    .await;
    assert_eq!(rpc["status"], "ok", "{rpc}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 3, "{hist}");
    assert_eq!(versions[0]["preview"], "第三版");
    assert_eq!(versions[0]["device"], "第二桌面 · Windows");
    assert_eq!(versions[2]["id"], initial_id);
    assert_eq!(versions[2]["preview"], "初始正文 第二段");
    assert_eq!(versions[2]["created_at"], initial_created);
}

#[tokio::test]
async fn history_lists_new_to_old_and_backfills_legacy_empty_note() {
    let (app, _state) = build();
    let account = register_account(&app).await;
    let (status, _) = put_snapshot(
        &app,
        &account.access,
        note_snapshot(json!([note_json("n-empty", "空笔记", "")])),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // An empty body upload writes no version; the history endpoint seeds one
    // from the current body for the requester.
    let (status, hist) = history(&app, &account.access, "n-empty").await;
    assert_eq!(status, StatusCode::OK, "{hist}");
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 1);
    assert_eq!(versions[0]["chars"], 0);
    assert_eq!(versions[0]["preview"], "");
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[0]["author"], account.email);
    assert_eq!(versions[0]["device"], "测试桌面 · desktop");
    assert_eq!(hist["attribution"], json!([]));
}

/* -------------------------------------------------------------------------- */
/* Block attribution                                                          */
/* -------------------------------------------------------------------------- */

async fn connect_vault_socket(
    addr: std::net::SocketAddr,
    token: &str,
) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> {
    let url = format!("ws://{addr}/api/web/vault?token={token}");
    tokio_tungstenite::connect_async(url).await.unwrap().0
}

async fn next_json(
    socket: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) -> Value {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("socket timed out")
            .expect("socket open")
            .expect("frame");
        match frame {
            ClientMessage::Text(text) => {
                let value: Value = serde_json::from_str(text.as_str()).unwrap();
                if value["type"] == "ping" {
                    continue;
                }
                return value;
            }
            ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
            other => panic!("unexpected frame: {other:?}"),
        }
    }
}

#[tokio::test]
async fn attribution_tracks_blocks_across_rpc_note_text_and_put() {
    let (app, _state) = build();
    let account = register_account(&app).await;
    let second_device = login_device(
        &app,
        &account.email,
        &account.user_id,
        "device-2",
        "第二桌面",
        "windows",
    )
    .await;
    let dev1_label = "测试桌面 · desktop";
    let dev2_label = "第二桌面 · Windows";

    let (status, put) = put_snapshot(
        &app,
        &account.access,
        note_snapshot(json!([note_json("n-1", "标题", "第一段\n\n第二段\n\n第三段")])),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{put}");

    let (_, hist) = history(&app, &account.access, "n-1").await;
    assert_eq!(
        attribution_by_preview(&hist),
        vec![
            ("第一段".to_string(), account.email.clone(), dev1_label.to_string()),
            ("第二段".to_string(), account.email.clone(), dev1_label.to_string()),
            ("第三段".to_string(), account.email.clone(), dev1_label.to_string()),
        ]
    );
    for row in hist["attribution"].as_array().unwrap() {
        assert_eq!(row["hash"], block_hash(row["preview"].as_str().unwrap()));
        let updated_at = row["updated_at"].as_str().unwrap();
        assert!(updated_at.ends_with('Z'), "{updated_at}");
    }

    // Realtime `note-text` from the second device changes block 2 and adds
    // block 4; the attribution is the account email + second device label.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let served = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, served).await.unwrap();
    });
    let mut socket = connect_vault_socket(addr, &second_device.access).await;
    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "snapshot");
    let base = first["snapshot"]["notes"][0]["updated_at"]
        .as_str()
        .unwrap()
        .to_string();
    socket
        .send(ClientMessage::Text(
            json!({
                "type": "note-text",
                "note_uid": "n-1",
                "markdown": "第一段\n\n第二段改\n\n第三段\n\n第四段",
                "base_updated_at": base,
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    let ack = next_json(&mut socket).await;
    assert_eq!(ack["type"], "note-ack", "{ack}");

    let (_, hist) = history(&app, &account.access, "n-1").await;
    assert_eq!(
        attribution_by_preview(&hist),
        vec![
            ("第一段".to_string(), account.email.clone(), dev1_label.to_string()),
            ("第二段改".to_string(), account.email.clone(), dev2_label.to_string()),
            ("第三段".to_string(), account.email.clone(), dev1_label.to_string()),
            ("第四段".to_string(), account.email.clone(), dev2_label.to_string()),
        ]
    );
    assert_eq!(hist["versions"][0]["device"], dev2_label);
    assert_eq!(hist["versions"][0]["author"], account.email);
    assert_eq!(
        hist["versions"][0]["preview"],
        "第一段 第二段改 第三段 第四段"
    );
    assert_eq!(hist["versions"].as_array().unwrap().len(), 2);

    // RPC write from the first device deletes block 3; its attribution row
    // disappears, untouched blocks keep their authors.
    let rpc = rpc_call(
        &app,
        &account.access,
        "write_note",
        json!({ "noteId": 1, "content": "第一段\n\n第二段改\n\n第四段", "expectedMtime": null }),
    )
    .await;
    assert_eq!(rpc["status"], "ok", "{rpc}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    assert_eq!(
        attribution_by_preview(&hist),
        vec![
            ("第一段".to_string(), account.email.clone(), dev1_label.to_string()),
            ("第二段改".to_string(), account.email.clone(), dev2_label.to_string()),
            ("第四段".to_string(), account.email.clone(), dev2_label.to_string()),
        ]
    );

    // Whole-snapshot PUT (without an attribution field, as real clients do)
    // editing only block 1: changed block attributed to the PUT caller,
    // unchanged blocks keep the previously stored attribution.
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let mut replacement = snapshot;
    replacement["notes"][0]["markdown"] = json!("第一段改\n\n第二段改\n\n第四段");
    replacement["notes"][0].as_object_mut().unwrap().remove("attribution");
    let (status, put) = put_snapshot(&app, &account.access, replacement).await;
    assert_eq!(status, StatusCode::OK, "{put}");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    assert_eq!(
        attribution_by_preview(&hist),
        vec![
            ("第一段改".to_string(), account.email.clone(), dev1_label.to_string()),
            ("第二段改".to_string(), account.email.clone(), dev2_label.to_string()),
            ("第四段".to_string(), account.email.clone(), dev2_label.to_string()),
        ]
    );
}

#[tokio::test]
async fn first_upload_keeps_seeded_attribution_and_fills_missing_blocks() {
    let (app, _state) = build();
    let account = register_account(&app).await;
    let mut seeded = note_json("n-seed", "种子", "A块\n\nB块");
    seeded["attribution"] = json!({
        block_hash("A块"): {
            "author": "seed@example.com",
            "device": "种子设备",
            "updated_at": "2026-01-01T00:00:00.000Z"
        }
    });
    let (status, put) = put_snapshot(&app, &account.access, note_snapshot(json!([seeded]))).await;
    assert_eq!(status, StatusCode::OK, "{put}");

    let (_, hist) = history(&app, &account.access, "n-seed").await;
    assert_eq!(
        attribution_by_preview(&hist),
        vec![
            ("A块".to_string(), "seed@example.com".to_string(), "种子设备".to_string()),
            ("B块".to_string(), account.email.clone(), "测试桌面 · desktop".to_string()),
        ]
    );
    let rows = hist["attribution"].as_array().unwrap();
    assert_eq!(rows[0]["hash"], block_hash("A块"));
    assert_eq!(rows[0]["updated_at"], "2026-01-01T00:00:00.000Z");
    assert_eq!(rows[1]["hash"], block_hash("B块"));
}

/* -------------------------------------------------------------------------- */
/* Rollback and realtime sync                                                 */
/* -------------------------------------------------------------------------- */

#[tokio::test]
async fn rollback_restores_version_records_new_one_and_broadcasts() {
    let (app, state) = build();
    let account = register_account(&app).await;
    let second_device = login_device(
        &app,
        &account.email,
        &account.user_id,
        "device-2",
        "第二桌面",
        "windows",
    )
    .await;

    let (status, _) = put_snapshot(
        &app,
        &account.access,
        note_snapshot(json!([note_json("n-1", "自定义标题", "A块\n\nB块")])),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // Second device writes a new body → second version.
    let rpc = rpc_call(
        &app,
        &second_device.access,
        "write_note",
        json!({ "noteId": 1, "content": "A块\n\nB改\n\nC块", "expectedMtime": null }),
    )
    .await;
    assert_eq!(rpc["status"], "ok", "{rpc}");

    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2, "{hist}");
    let v2_id = versions[0]["id"].as_str().unwrap().to_string();
    let v1_id = versions[1]["id"].as_str().unwrap().to_string();
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[1]["current"], false);

    // Share link on `note-1` (the mapped document) and both realtime sockets.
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
    let mut other_vault = connect_vault_socket(addr, &second_device.access).await;
    let first = next_json(&mut other_vault).await;
    assert_eq!(first["type"], "snapshot");
    let mut share_socket = {
        let url = format!("ws://{addr}/api/web/sync?doc=note-1&token={share_token}");
        tokio_tungstenite::connect_async(url).await.unwrap().0
    };
    let share_snapshot = next_json(&mut share_socket).await;
    assert_eq!(share_snapshot["type"], "snapshot");
    assert_eq!(share_snapshot["text"], "A块\n\nB改\n\nC块");

    let (_, before) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    let version_before = before["version"].as_i64().unwrap();
    let updated_before = before["notes"][0]["updated_at"].as_str().unwrap().to_string();
    let title_before = before["notes"][0]["title"].as_str().unwrap().to_string();

    // Roll back to v1 as the second device.
    let (status, rolled) = rollback(&app, Some(&second_device.access), "n-1", &v1_id).await;
    assert_eq!(status, StatusCode::OK, "{rolled}");
    assert_eq!(rolled["version"], version_before + 1);
    assert!(rolled["version"].is_number());
    assert_eq!(rolled["markdown"], "A块\n\nB块");
    assert_eq!(rolled["title"], title_before, "rollback keeps the current title");
    let rolled_updated_at = rolled["updated_at"].as_str().unwrap().to_string();
    assert_ne!(rolled_updated_at, updated_before);
    assert!(rolled_updated_at.ends_with('Z'));

    // Snapshot now holds the restored body under the next version and the
    // updated stamp; the custom title is untouched.
    let (_, after) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(after["version"], version_before + 1);
    assert_eq!(after["notes"][0]["markdown"], "A块\n\nB块");
    assert_eq!(after["notes"][0]["updated_at"], rolled_updated_at);
    assert_eq!(after["notes"][0]["title"], title_before);

    // Projection updated the `note-<id>` document and the share page got an update.
    assert_eq!(
        state.doc_text_as(Some(&account.user_id), "note-1").unwrap(),
        "A块\n\nB块"
    );
    let share_update = next_json(&mut share_socket).await;
    assert_eq!(share_update["type"], "update", "{share_update}");
    assert_eq!(share_update["text"], "A块\n\nB块");

    // Other vault sockets receive the `note-text` broadcast.
    let fan = next_json(&mut other_vault).await;
    assert_eq!(fan["type"], "note-text", "{fan}");
    assert_eq!(fan["note_uid"], "n-1");
    assert_eq!(fan["markdown"], "A块\n\nB块");
    assert_eq!(fan["updated_at"], rolled_updated_at);
    assert_eq!(fan["version"], version_before + 1);

    // History: a brand-new version (different id) by the rollback actor is
    // current; the old version is still present and retrievable.
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 3, "{hist}");
    let rollback_id = versions[0]["id"].as_str().unwrap().to_string();
    assert_ne!(rollback_id, v1_id);
    assert_ne!(rollback_id, v2_id);
    assert_eq!(versions[0]["current"], true);
    assert_eq!(versions[0]["author"], account.email);
    assert_eq!(versions[0]["device"], "第二桌面 · Windows");
    assert_eq!(versions[0]["preview"], "A块 B块");
    assert_eq!(versions[1]["id"], v2_id);
    assert_eq!(versions[2]["id"], v1_id);
    assert_eq!(versions[2]["current"], false);
    let (status, detail) = version_detail(&app, &account.access, "n-1", &rollback_id).await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["markdown"], "A块\n\nB块");

    // Attribution after rollback: unchanged block A keeps its original
    // author/device (first device); the restored block B is attributed to the
    // roller (second device).
    assert_eq!(
        attribution_by_preview(&hist),
        vec![
            ("A块".to_string(), account.email.clone(), "测试桌面 · desktop".to_string()),
            ("B块".to_string(), account.email.clone(), "第二桌面 · Windows".to_string()),
        ]
    );

    // Rolling back to the newer version works too (rollback is reversible).
    let (status, again) = rollback(&app, Some(&second_device.access), "n-1", &v2_id).await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["markdown"], "A块\n\nB改\n\nC块");
    assert_eq!(again["version"], version_before + 2);
    let (_, final_snapshot) = get_request(&app, "/api/vault/snapshot", Some(&account.access)).await;
    assert_eq!(final_snapshot["notes"][0]["markdown"], "A块\n\nB改\n\nC块");
    let (_, hist) = history(&app, &account.access, "n-1").await;
    let versions = hist["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 4);
    assert_eq!(versions[0]["current"], true);
    assert_ne!(versions[0]["id"].as_str().unwrap(), rollback_id);
    let _ = next_json(&mut other_vault).await;
    let _ = next_json(&mut share_socket).await;
}

/* -------------------------------------------------------------------------- */
/* Auth and isolation                                                         */
/* -------------------------------------------------------------------------- */

#[tokio::test]
async fn history_rollback_endpoints_are_account_scoped_and_require_bearer_token() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let bob = register_account(&app).await;

    let (status, _) = put_snapshot(
        &app,
        &alice.access,
        note_snapshot(json!([
            note_json("n-1", "甲笔记", "正文一"),
            note_json("n-2", "甲笔记二", "正文二"),
        ])),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (_, hist) = history(&app, &alice.access, "n-1").await;
    let v1_id = hist["versions"][0]["id"].as_str().unwrap().to_string();
    let (_, hist2) = history(&app, &alice.access, "n-2").await;
    let other_note_version = hist2["versions"][0]["id"].as_str().unwrap().to_string();

    // Missing token → 401 on all three endpoints.
    let (status, body) = history(&app, "", "n-1").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    let (status, _) = get_request(&app, "/api/vault/notes/n-1/versions/whatever", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = rollback(&app, None, "n-1", &v1_id).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // An anonymous share token is not an account bearer token → 401.
    let (status, share) = json_request(
        &app,
        "POST",
        "/api/shares",
        json!({ "doc_id": "note-1", "permission": "write", "expires_in_secs": null }),
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{share}");
    let share_token = share["token"].as_str().unwrap();
    let (status, _) = history(&app, share_token, "n-1").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "share token may not read history");
    let (status, _) = rollback(&app, Some(share_token), "n-1", &v1_id).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "share token may not roll back");

    // Cross-account access to Alice's note → 404 on every endpoint.
    let (status, body) = history(&app, &bob.access, "n-1").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"], "not_found");
    let (status, body) = version_detail(&app, &bob.access, "n-1", &v1_id).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"], "not_found");
    let (status, body) = rollback(&app, Some(&bob.access), "n-1", &v1_id).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"], "not_found");
    // Bob's own note uid namespace is untouched: Alice's data stays intact.
    let (_, alice_after) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(alice_after["notes"][0]["markdown"], "正文一");
    assert_eq!(alice_after["version"], 1);

    // Unknown note uid / unknown version id / version of another note → 404.
    let (status, body) = history(&app, &alice.access, "n-missing").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"], "not_found");
    let (status, _) = version_detail(&app, &alice.access, "n-1", "v-does-not-exist").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = rollback(&app, Some(&alice.access), "n-1", "v-does-not-exist").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"], "not_found");
    let (status, _) = rollback(&app, Some(&alice.access), "n-1", &other_note_version).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "another note's version is rejected");
    let (status, _) = version_detail(&app, &alice.access, "n-2", &v1_id).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Missing version_id in the rollback body is a bad request.
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/vault/notes/n-1/rollback",
        json!({}),
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}
