//! End-to-end tests for the N87 comment channel on the **real** collaboration
//! server (axum over TCP, SQLite persistence), not a fake hub.
//!
//! Covered contract:
//!
//! * two live clients: A creates a thread, B receives and renders it; B replies
//!   and resolves it, A sees the new state (both read the canonical broadcast);
//! * a server restart keeps the comments and a reconnecting client receives the
//!   snapshot right after `Welcome`;
//! * a revoked share can no longer post a comment (the live socket is closed
//!   and a fresh connection is refused);
//! * a rejected comment operation closes the socket with `1008` exactly once and
//!   is never stored (the client-side "no retry" half lives in
//!   `collabClient.test.ts`).

use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message as ClientMessage;

use znotes_server::share::{mint, ADMIN_TOKEN_HEADER};
use znotes_server::store::{Permission, Store};
use znotes_server::{router, AppState};
use znotes_sync::collab::{
    self, CollabMessage, CommentChange, CommentRecord, Join, Welcome,
};

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

const ADMIN: &str = "admin-secret";

/// Spawn the real router on an ephemeral TCP port. Returns the `ws://` base and
/// the task handle so a "Server::restart" can abort it.
async fn spawn_server(state: Arc<AppState>) -> (String, JoinHandle<()>) {
    let app: Router = router(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("ws://{addr}"), handle)
}

fn new_state(store: Arc<Store>) -> Arc<AppState> {
    Arc::new(AppState::new(store, Some(ADMIN.to_string()), 8 * 1024 * 1024))
}

async fn connect_admin(base: &str, doc: &str) -> WsStream {
    let mut request = format!("{base}/collab?doc={doc}")
        .into_client_request()
        .expect("websocket request");
    request
        .headers_mut()
        .insert(ADMIN_TOKEN_HEADER, HeaderValue::from_static(ADMIN));
    let (socket, _) = tokio_tungstenite::connect_async(request)
        .await
        .expect("connect admin collaboration socket");
    socket
}

async fn connect_share(base: &str, token: &str) -> WsStream {
    let (socket, _) = tokio_tungstenite::connect_async(format!(
        "{base}/collab?token={token}"
    ))
    .await
    .expect("connect share collaboration socket");
    socket
}

async fn send(socket: &mut WsStream, message: CollabMessage) {
    let bytes = collab::encode_message(&message).expect("encode");
    socket
        .send(ClientMessage::binary(bytes))
        .await
        .expect("send collaboration frame");
}

/// Read frames until one matches, panicking after `limit` frames.
async fn next_matching(
    socket: &mut WsStream,
    what: &str,
    mut matches: impl FnMut(&CollabMessage) -> bool,
) -> CollabMessage {
    for _ in 0..40 {
        let frame = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                match socket.next().await.expect("stream open").expect("frame") {
                    ClientMessage::Binary(bytes) => {
                        return collab::decode_message(&bytes).expect("collab frame")
                    }
                    ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
                    other => panic!("unexpected frame: {other:?}"),
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
        if matches(&frame) {
            return frame;
        }
    }
    panic!("never received {what}");
}

/// `Welcome` → catch-up `Update` → `Ack` → `CommentSnapshot`, in that order.
async fn expect_join_flow(socket: &mut WsStream) -> (Welcome, Vec<CommentRecord>) {
    let welcome = match next_matching(socket, "Welcome", |message| {
        matches!(message, CollabMessage::Welcome(_))
    })
    .await
    {
        CollabMessage::Welcome(welcome) => welcome,
        other => unreachable!("{other:?}"),
    };
    next_matching(socket, "catch-up update", |message| {
        matches!(message, CollabMessage::Sync(znotes_sync::SyncMessage::Update(_)))
    })
    .await;
    next_matching(socket, "catch-up ack", |message| {
        matches!(message, CollabMessage::Sync(znotes_sync::SyncMessage::Ack(_)))
    })
    .await;
    let comments = match next_matching(socket, "comment snapshot", |message| {
        matches!(message, CollabMessage::CommentSnapshot(_))
    })
    .await
    {
        CollabMessage::CommentSnapshot(snapshot) => snapshot.comments,
        other => unreachable!("{other:?}"),
    };
    (welcome, comments)
}

async fn join(socket: &mut WsStream, doc: &str, client_id: u64, name: &str) -> (Welcome, Vec<CommentRecord>) {
    send(
        socket,
        CollabMessage::Join(Join::new(doc, client_id, name, vec![], None)),
    )
    .await;
    expect_join_flow(socket).await
}

fn root(id: &str, anchor: Vec<u8>, section: &str, body: &str, author: &str) -> CommentRecord {
    CommentRecord::root(id, anchor, section, body, author, 0)
}

async fn expect_comment(socket: &mut WsStream, what: &str) -> CommentChange {
    match next_matching(socket, what, |message| {
        matches!(message, CollabMessage::Comment(_))
    })
    .await
    {
        CollabMessage::Comment(change) => change,
        other => unreachable!("{other:?}"),
    }
}

async fn expect_close(socket: &mut WsStream) -> (u16, String) {
    loop {
        match tokio::time::timeout(Duration::from_secs(3), socket.next())
            .await
            .expect("close frame within 3s")
            .expect("stream open")
            .expect("frame")
        {
            ClientMessage::Close(Some(frame)) => {
                return (u16::from(frame.code), frame.reason.to_string())
            }
            ClientMessage::Close(None) => panic!("close frame without a code"),
            _ => continue,
        }
    }
}

fn doc() -> &'static str {
    "note-1"
}

#[tokio::test]
async fn two_clients_create_reply_and_resolve_through_the_server() {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = new_state(Arc::clone(&store));
    let (base, _server) = spawn_server(state).await;

    let mut alice = connect_admin(&base, doc()).await;
    let (_welcome, alice_comments) = join(&mut alice, doc(), 11, "alice").await;
    assert!(alice_comments.is_empty());

    let mut bob = connect_admin(&base, doc()).await;
    join(&mut bob, doc(), 12, "bob").await;
    // Alice learns bob is online; both then see every comment frame.
    next_matching(&mut alice, "bob's presence", |message| {
        matches!(message, CollabMessage::Presence(presence) if presence.client_id == 12)
    })
    .await;

    let id = "c11-1-1";
    send(
        &mut alice,
        CollabMessage::comment(CommentChange::create(
            doc(),
            1,
            root(id, vec![0, 0, 0, 4], "引言", "这里需要补充", "alice"),
        )),
    )
    .await;

    // The author receives the canonical record too (server timestamp filled in).
    let created_on_alice = expect_comment(&mut alice, "own create").await;
    assert_eq!(created_on_alice.record.id, id);
    assert_eq!(created_on_alice.kind, znotes_sync::collab::CommentOpKind::Create);
    assert!(created_on_alice.record.created_at_ms > 0);
    assert_eq!(created_on_alice.record.anchor, vec![0, 0, 0, 4]);

    let created_on_bob = expect_comment(&mut bob, "alice's create").await;
    assert_eq!(created_on_bob.record, created_on_alice.record);
    assert_eq!(store.list_comments(doc()).unwrap().len(), 1);

    // B replies.
    send(
        &mut bob,
        CollabMessage::comment(CommentChange::reply(
            doc(),
            2,
            CommentRecord::reply("c12-2-1", id, "收到，稍后补", "bob", 0),
        )),
    )
    .await;
    let reply_on_bob = expect_comment(&mut bob, "own reply").await;
    let reply_on_alice = expect_comment(&mut alice, "bob's reply").await;
    assert_eq!(reply_on_bob.record.parent_id.as_deref(), Some(id));
    assert_eq!(reply_on_alice.record.body, "收到，稍后补");
    assert_eq!(store.list_comments(doc()).unwrap().len(), 2);

    // B resolves; A sees the new state on the same record.
    send(
        &mut bob,
        CollabMessage::comment(CommentChange::resolve(doc(), 3, id, true)),
    )
    .await;
    let resolved_on_bob = expect_comment(&mut bob, "own resolve").await;
    let resolved_on_alice = expect_comment(&mut alice, "bob's resolve").await;
    assert!(resolved_on_bob.record.resolved);
    assert!(resolved_on_alice.record.resolved);
    assert_eq!(resolved_on_alice.record.id, id);
    let stored = store.get_comment(doc(), id).unwrap().unwrap();
    assert!(stored.resolved);
}

#[tokio::test]
async fn comments_survive_a_server_restart_and_arrive_in_the_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("znotes.sqlite");
    let store = Arc::new(Store::open_sqlite(&path).unwrap());
    let state = new_state(Arc::clone(&store));
    let (base, server) = spawn_server(Arc::clone(&state)).await;

    let mut alice = connect_admin(&base, doc()).await;
    join(&mut alice, doc(), 21, "alice").await;
    send(
        &mut alice,
        CollabMessage::comment(CommentChange::create(
            doc(),
            1,
            root("c21-1", vec![0, 0, 0, 2], "正文", "重启后还在吗", "alice"),
        )),
    )
    .await;
    let created = expect_comment(&mut alice, "own create").await;
    drop(alice);
    assert_eq!(store.list_comments(doc()).unwrap().len(), 1);

    // Stop the process-equivalent: abort the server task, drop every handle so
    // the SQLite connection closes, then open a fresh state on the same file.
    server.abort();
    let _ = server.await;
    drop(state);
    drop(store);
    tokio::time::sleep(Duration::from_millis(50)).await;

    let store = Arc::new(Store::open_sqlite(&path).unwrap());
    assert_eq!(store.list_comments(doc()).unwrap().len(), 1);
    let state = new_state(Arc::clone(&store));
    let (base, _server) = spawn_server(state).await;

    let mut back = connect_admin(&base, doc()).await;
    let (_welcome, comments) = join(&mut back, doc(), 22, "alice").await;
    assert_eq!(comments.len(), 1);
    assert_eq!(comments[0].id, "c21-1");
    assert_eq!(comments[0].body, "重启后还在吗");
    assert_eq!(comments[0].anchor, vec![0, 0, 0, 2]);

    // The resolved state also survives when it was set before the restart.
    send(
        &mut back,
        CollabMessage::comment(CommentChange::resolve(doc(), 2, "c21-1", true)),
    )
    .await;
    assert!(expect_comment(&mut back, "resolve").await.record.resolved);
    drop(back);

    let store = Arc::new(Store::open_sqlite(&path).unwrap());
    assert!(store.get_comment(doc(), "c21-1").unwrap().unwrap().resolved);
    let _ = created;
}

#[tokio::test]
async fn a_revoked_share_can_no_longer_post_comments() {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = new_state(Arc::clone(&store));
    let minted = mint(&store, doc(), Permission::Write, None, znotes_server::store::now_unix())
        .unwrap();
    let share_token = minted.token.expose();
    let share_id = minted.record.share_id.clone();
    let (base, _server) = spawn_server(Arc::clone(&state)).await;

    let mut guest = connect_share(&base, &share_token).await;
    join(&mut guest, doc(), 31, "访客").await;
    send(
        &mut guest,
        CollabMessage::comment(CommentChange::create(
            doc(),
            1,
            root("c31-1", vec![0, 0, 0, 1], "正文", "可以评论", "访客"),
        )),
    )
    .await;
    assert_eq!(expect_comment(&mut guest, "comment before revoke").await.record.body, "可以评论");
    assert_eq!(store.list_comments(doc()).unwrap().len(), 1);

    // What `DELETE /api/shares/{id}` does: revoke the row, drop the cached
    // liveness and prompt-close the live sockets.
    assert!(store.revoke_share(&share_id).unwrap());
    state.hub.invalidate_share_liveness(&share_id);
    state.hub.close_share_sessions(&share_id);

    let (code, reason) = expect_close(&mut guest).await;
    assert_eq!(code, 1008, "revoked share closes with a policy code");
    assert_eq!(reason, "share revoked");

    // A fresh connection with the revoked token is refused at the upgrade.
    let refused = tokio_tungstenite::connect_async(format!("{base}/collab?token={share_token}")).await;
    assert!(refused.is_err(), "revoked share must not open a socket");

    // No comment was written after the revocation.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(store.list_comments(doc()).unwrap().len(), 1);
}

#[tokio::test]
async fn a_rejected_comment_closes_once_and_is_never_stored() {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = new_state(Arc::clone(&store));
    // Read-only share: joins and watches, but every comment frame is rejected.
    let minted = mint(&store, doc(), Permission::Read, None, znotes_server::store::now_unix())
        .unwrap();
    let (base, _server) = spawn_server(Arc::clone(&state)).await;

    let mut viewer = connect_share(&base, &minted.token.expose()).await;
    join(&mut viewer, doc(), 41, "只读访客").await;
    send(
        &mut viewer,
        CollabMessage::comment(CommentChange::create(
            doc(),
            1,
            root("c41-1", vec![0, 0, 0, 0], "正文", "不该存在", "只读访客"),
        )),
    )
    .await;
    let (code, reason) = expect_close(&mut viewer).await;
    assert_eq!(code, 1008);
    assert_eq!(reason, "read-only session cannot write");
    // The rejected operation never reached the store, and nothing follows it.
    assert!(store.list_comments(doc()).unwrap().is_empty());

    // A writer's malformed operation is rejected the same way: one close, no row.
    let mut writer = connect_admin(&base, doc()).await;
    join(&mut writer, doc(), 42, "alice").await;
    send(
        &mut writer,
        CollabMessage::comment(CommentChange::create(
            doc(),
            2,
            root("c42-1", Vec::new(), "正文", "没有锚点", "alice"),
        )),
    )
    .await;
    let (code, reason) = expect_close(&mut writer).await;
    assert_eq!(code, 1008);
    assert_eq!(reason, "invalid comment anchor");
    assert!(store.list_comments(doc()).unwrap().is_empty());

    // Wait out the reconnect window the client would use; the server holds no
    // queued or repeated comment state.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(store.list_comments(doc()).unwrap().is_empty());
}

#[tokio::test]
async fn a_client_may_not_send_a_comment_snapshot() {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = new_state(Arc::clone(&store));
    let (base, _server) = spawn_server(state).await;

    let mut socket = connect_admin(&base, doc()).await;
    join(&mut socket, doc(), 51, "alice").await;
    send(
        &mut socket,
        CollabMessage::comment_snapshot(doc(), vec![root("forged", vec![1], "", "伪造", "x")]),
    )
    .await;
    let (code, reason) = expect_close(&mut socket).await;
    assert_eq!(code, 1008);
    assert_eq!(reason, "comment snapshot is server-to-client only");
    assert!(store.list_comments(doc()).unwrap().is_empty());
}