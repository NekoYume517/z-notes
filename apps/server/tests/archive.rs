//! N69 end-to-end tests for encrypted vault archives, device key hand-off and
//! document ownership.
//!
//! The important assertions are behavioural: the server stores exactly the
//! ciphertext bytes and nothing readable, a second device can download and
//! decrypt with the shared master key, old versions remain restorable, and a
//! second account is refused on both HTTP and WebSocket paths.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tower::ServiceExt;

use znotes_server::archive::ARCHIVE_RETAIN_VERSIONS;
use znotes_server::store::Store;
use znotes_server::{router, AppState};
use znotes_sync::crypto::{self, DeviceKeyPair, Envelope, MasterKey, WrappedMasterKey, KEY_LEN};
use znotes_sync::DocRegistry;

fn unique_ip() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("10.{}.{}.{}", (n / 65536) % 256, (n / 256) % 256, n % 256)
}

fn app_with(state: Arc<AppState>) -> Router {
    router(state)
}

fn test_state() -> Arc<AppState> {
    let store = Arc::new(Store::open_in_memory().unwrap());
    Arc::new(AppState::new(store, None, 8 * 1024 * 1024).with_trusted_proxy(true))
}

async fn send_raw(
    app: &Router,
    method: &str,
    uri: &str,
    bearer: Option<&str>,
    body: Vec<u8>,
) -> (StatusCode, Vec<u8>) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-forwarded-for", unique_ip());
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(body)).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    (status, bytes)
}

async fn send_json(
    app: &Router,
    method: &str,
    uri: &str,
    bearer: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let bytes = serde_json::to_vec(&body).unwrap();
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("x-forwarded-for", unique_ip())
        .header("content-type", "application/json");
    if let Some(token) = bearer {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = app
        .clone()
        .oneshot(builder.body(Body::from(bytes)).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let raw = response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec();
    let value = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&raw).unwrap_or(Value::Null)
    };
    (status, value)
}

#[derive(Debug, Clone)]
struct Session {
    access: String,
    user_id: String,
    device_id: String,
}

async fn register(app: &Router, email: &str) {
    let (status, body) = send_json(
        app,
        "POST",
        "/api/auth/register",
        None,
        json!({ "email": email, "password": "correct horse battery" }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register: {body}");
}

async fn login(app: &Router, email: &str, device: &str) -> Session {
    let (status, body) = send_json(
        app,
        "POST",
        "/api/auth/login",
        None,
        json!({
            "email": email,
            "password": "correct horse battery",
            "device_id": device,
            "device_name": device,
            "platform": "test"
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login: {body}");
    Session {
        access: body["access_token"].as_str().unwrap().to_string(),
        user_id: body["user_id"].as_str().unwrap().to_string(),
        device_id: body["device_id"].as_str().unwrap().to_string(),
    }
}

async fn register_and_login(app: &Router, email: &str, device: &str) -> Session {
    register(app, email).await;
    let session = login(app, email, device).await;
    assert_eq!(session.device_id, device);
    session
}

fn master_key() -> MasterKey {
    MasterKey::from_bytes([0x42; KEY_LEN])
}

fn encryption_key(master: &MasterKey) -> crypto::EncryptionKey {
    master.derive().unwrap().encryption_key().clone()
}

async fn upload_snapshot(app: &Router, session: &Session, plaintext: &[u8]) -> (i64, Envelope) {
    let envelope =
        crypto::encrypt_vault(&encryption_key(&master_key()), &session.user_id, plaintext).unwrap();
    let (status, body) = send_raw(
        app,
        "POST",
        "/api/archive",
        Some(&session.access),
        envelope.to_bytes(),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "upload: {}",
        String::from_utf8_lossy(&body)
    );
    let value: Value = serde_json::from_slice(&body).unwrap();
    (value["version"].as_i64().unwrap(), envelope)
}

async fn download_snapshot(
    app: &Router,
    session: &Session,
    device_id: &str,
    version: i64,
) -> (StatusCode, Vec<u8>) {
    send_raw(
        app,
        "GET",
        &format!("/api/archive/{device_id}/{version}"),
        Some(&session.access),
        Vec::new(),
    )
    .await
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

fn files_on_disk(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            out.push((
                path.file_name().unwrap().to_string_lossy().into_owned(),
                std::fs::read(&path).unwrap(),
            ));
        }
    }
    out
}

fn crdt_update(doc_id: &str, text: &str) -> Vec<u8> {
    let mut registry = DocRegistry::new();
    registry.create_with_client_id(doc_id, 7);
    registry.append_text(doc_id, text).unwrap()
}

// ---------------------------------------------------------------------------
// Server cannot read the archive; another device restores identical content
// ---------------------------------------------------------------------------

#[tokio::test]
async fn encrypted_archive_is_opaque_to_the_server_and_restores_on_a_new_device() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Store::open_sqlite(dir.path().join("znotes.sqlite")).unwrap());
    let state =
        Arc::new(AppState::new(Arc::clone(&store), None, 8 * 1024 * 1024).with_trusted_proxy(true));
    let app = app_with(Arc::clone(&state));

    let alice = register_and_login(&app, "alice-archive@example.com", "device-a").await;
    let master = master_key();
    let plaintext =
        b"ZNOTES-PLAINTEXT-MARKER-9f3c: note alpha; note beta; attachment list".to_vec();

    let (version, envelope) = upload_snapshot(&app, &alice, &plaintext).await;
    assert_eq!(version, 1);

    // What the store holds is exactly the ciphertext envelope; the plaintext is
    // nowhere in the stored blob.
    let stored = state
        .store
        .get_archive_snapshot(&alice.user_id, "device-a", 1)
        .unwrap()
        .expect("snapshot stored");
    assert_eq!(stored, envelope.to_bytes());
    assert!(!contains(&stored, &plaintext));
    assert!(!contains(&stored, b"ZNOTES-PLAINTEXT-MARKER"));
    // Still ciphertext after parsing it as an envelope (no accidental plaintext
    // field).
    assert!(!contains(
        &Envelope::from_bytes(&stored).unwrap().ciphertext,
        &plaintext
    ));

    // The bytes actually on disk (main database, WAL and shared-memory file)
    // contain no readable plaintext either.
    let mut scanned = 0;
    for (name, bytes) in files_on_disk(dir.path()) {
        scanned += 1;
        assert!(
            !contains(&bytes, &plaintext),
            "plaintext leaked into {name} on disk"
        );
    }
    assert!(scanned >= 1, "expected at least the database file to exist");

    // A second device of the same account downloads and decrypts it.
    let bob = login(&app, "alice-archive@example.com", "device-b").await;
    let (status, downloaded) = download_snapshot(&app, &bob, "device-a", 1).await;
    assert_eq!(status, StatusCode::OK);
    let restored = Envelope::from_bytes(&downloaded).unwrap();
    let decrypted = crypto::decrypt_vault(&encryption_key(&master), &alice.user_id, &restored)
        .expect("device-b has the master key");
    assert_eq!(
        decrypted, plaintext,
        "restored vault must be byte-identical"
    );

    // The envelope is bound to the account: the same key under another user's
    // vault context refuses it.
    assert!(matches!(
        crypto::decrypt_vault(&encryption_key(&master), "some-other-user", &restored),
        Err(crypto::CryptoError::Decrypt)
    ));

    // ---- one-time key envelope for the new device ----------------------
    let device_a = DeviceKeyPair::generate().unwrap();
    let device_b = DeviceKeyPair::generate().unwrap();
    let wrapped =
        crypto::wrap_master_key(&master, &device_a.public_bytes(), &device_b.public_bytes())
            .unwrap();
    let (status, body) = send_json(
        &app,
        "POST",
        "/api/key-envelopes",
        Some(&alice.access),
        json!({
            "recipient_device_id": "device-b",
            "envelope": wrapped.to_bytes(),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "deposit key envelope: {body}");

    // Only the addressed device may fetch it.
    let (status, _) = send_raw(
        &app,
        "GET",
        "/api/key-envelopes?device_id=device-b",
        Some(&alice.access),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = send_raw(
        &app,
        "GET",
        "/api/key-envelopes?device_id=device-b",
        Some(&bob.access),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "fetch key envelope");
    let value: Value = serde_json::from_slice(&body).unwrap();
    let envelope_bytes: Vec<u8> = serde_json::from_value(value["envelope"].clone()).unwrap();
    let wrapper = WrappedMasterKey::from_bytes(&envelope_bytes).unwrap();
    let recovered = crypto::unwrap_master_key(&device_b, &wrapper).unwrap();
    assert_eq!(
        recovered.expose(),
        master.expose(),
        "new device must recover the same master key"
    );

    // One-time: the second fetch finds nothing.
    let (status, _) = send_raw(
        &app,
        "GET",
        "/api/key-envelopes?device_id=device-b",
        Some(&bob.access),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// ---------------------------------------------------------------------------
// Version history: rollback works, retention keeps the newest N
// ---------------------------------------------------------------------------

#[tokio::test]
async fn old_versions_restore_and_only_the_newest_n_are_retained() {
    let app = app_with(test_state());
    let alice = register_and_login(&app, "rollback@example.com", "device-a").await;
    let master = master_key();
    let key = encryption_key(&master);

    let mut contents = Vec::new();
    for revision in 1..=(ARCHIVE_RETAIN_VERSIONS + 2) {
        let text = format!("vault revision {revision}: ZNOTES-RESTORE-MARKER-{revision}");
        let (version, _) = upload_snapshot(&app, &alice, text.as_bytes()).await;
        assert_eq!(version, revision);
        contents.push(text);
    }

    // Listing shows exactly the retained window, newest first.
    let (status, body) =
        send_raw(&app, "GET", "/api/archive", Some(&alice.access), Vec::new()).await;
    assert_eq!(status, StatusCode::OK);
    let list: Value = serde_json::from_slice(&body).unwrap();
    let snapshots = list["snapshots"].as_array().unwrap();
    assert_eq!(snapshots.len() as i64, ARCHIVE_RETAIN_VERSIONS);
    let versions: Vec<i64> = snapshots
        .iter()
        .map(|s| s["version"].as_i64().unwrap())
        .collect();
    let newest = ARCHIVE_RETAIN_VERSIONS + 2;
    let oldest = newest - ARCHIVE_RETAIN_VERSIONS + 1;
    assert_eq!(
        versions,
        (oldest..=newest).rev().collect::<Vec<_>>(),
        "retention keeps the newest {ARCHIVE_RETAIN_VERSIONS} versions"
    );

    // The trimmed tail is gone.
    for version in 1..oldest {
        let (status, _) = download_snapshot(&app, &alice, "device-a", version).await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "version {version} should be trimmed"
        );
    }

    // The oldest retained version still downloads and decrypts (rollback).
    let (status, downloaded) = download_snapshot(&app, &alice, "device-a", oldest).await;
    assert_eq!(status, StatusCode::OK);
    let envelope = Envelope::from_bytes(&downloaded).unwrap();
    let rolled_back = crypto::decrypt_vault(&key, &alice.user_id, &envelope).unwrap();
    assert_eq!(rolled_back, contents[(oldest - 1) as usize].as_bytes());

    // The newest version restores too.
    let (status, downloaded) = download_snapshot(&app, &alice, "device-a", newest).await;
    assert_eq!(status, StatusCode::OK);
    let envelope = Envelope::from_bytes(&downloaded).unwrap();
    let latest = crypto::decrypt_vault(&key, &alice.user_id, &envelope).unwrap();
    assert_eq!(latest, contents[(newest - 1) as usize].as_bytes());
}

// ---------------------------------------------------------------------------
// Cross-user access is refused on HTTP and WebSocket
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cross_user_archive_and_document_access_is_denied() {
    let state = test_state();
    let app = app_with(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let serve = app.clone();
    tokio::spawn(async move {
        axum::serve(listener, serve).await.unwrap();
    });
    let base = format!("ws://{addr}");

    let alice = register_and_login(&app, "owner@example.com", "device-a").await;
    let bob = register_and_login(&app, "intruder@example.com", "device-b").await;

    // Alice writes (and therefore owns) a document through HTTP.
    let update = crdt_update("note-owned", "alice private note");
    let (status, _) = send_raw(
        &app,
        "PUT",
        "/api/documents/note-owned",
        Some(&alice.access),
        update,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, alice_doc) = send_raw(
        &app,
        "GET",
        "/api/documents/note-owned",
        Some(&alice.access),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!alice_doc.is_empty());

    // Bob sees neither the read nor the write; both answer 404, not 403, so the
    // document's existence is not disclosed.
    let (status, _) = send_raw(
        &app,
        "GET",
        "/api/documents/note-owned",
        Some(&bob.access),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = send_raw(
        &app,
        "PUT",
        "/api/documents/note-owned",
        Some(&bob.access),
        crdt_update("note-owned", "intruder overwrite"),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // Bob's rejected write did not replace Alice's content.
    let (status, after) = send_raw(
        &app,
        "GET",
        "/api/documents/note-owned",
        Some(&alice.access),
        Vec::new(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        after, alice_doc,
        "a rejected cross-user write must not persist"
    );

    // Alice uploads an archive; Bob can neither list nor download it.
    let (_, _) = upload_snapshot(&app, &alice, b"alice encrypted vault").await;
    let (status, body) = send_raw(&app, "GET", "/api/archive", Some(&bob.access), Vec::new()).await;
    assert_eq!(status, StatusCode::OK);
    let list: Value = serde_json::from_slice(&body).unwrap();
    assert!(list["snapshots"].as_array().unwrap().is_empty());
    let (status, _) = download_snapshot(&app, &bob, "device-a", 1).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The WebSocket upgrade for Bob on Alice's document is refused with 404.
    let url = format!("{base}/sync?token={}&doc=note-owned", bob.access);
    match tokio_tungstenite::connect_async(url).await {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
        }
        other => panic!("expected a 404 upgrade rejection, got {other:?}"),
    }
}
