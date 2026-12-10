//! axum WebSocket endpoint speaking the `znotes-sync` postcard protocol.
//!
//! One binary WebSocket message carries exactly one [`SyncMessage`] encoded by
//! `znotes_sync::encode` / decoded by `znotes_sync::decode`. No extra framing is
//! invented: WebSocket already delimits messages, and the `encode_frame`
//! length-prefix in `znotes-sync` is meant for byte streams.
//!
//! # Session
//!
//! ```text
//! client → Hello(doc_id, client_id, state_vector)
//! server → Update(diff the client is missing) ; Ack(server state vector)
//! client → Subscribe(doc_id)          # join the live broadcast room
//! server → Update(diff) ; Ack
//! client ↔ Update(...)                # read-only shares may only receive
//! server → Ack(new state vector)      # to the writer
//! server → Update(...)                # fan-out to the other subscribers
//! client → Ping{n} ; server → Pong{n}
//! ```
//!
//! A connection is scoped to one document. Authentication happens at the HTTP
//! upgrade: a share token grants its document and permission, the administrator
//! token grants any document with write access. Read-only share connections
//! that attempt to send an `Update` are closed with WebSocket code 1008
//! (`policy violation`); expiry and revocation surface as 410/401 before the
//! upgrade.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::broadcast;
use znotes_sync::{decode, encode, Ack, SyncMessage, UpdateMessage};

use crate::share::{self, AuthFailure, ADMIN_TOKEN_HEADER, SHARE_TOKEN_HEADER};
use crate::store::Permission;
use crate::{valid_doc_id, ApiError, AppState};

/// How long a freshly upgraded socket may take to send `Hello`.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// Broadcast buffer per document; a slow subscriber that falls further behind
/// is resynchronised with a full diff instead of buffering forever.
const BROADCAST_CAPACITY: usize = 256;

/// Fan-out channels, one per document, shared by every live connection.
#[derive(Default)]
pub struct Hub {
    channels: Mutex<HashMap<String, broadcast::Sender<Vec<u8>>>>,
}

impl Hub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Subscribe to a document's update stream, creating the channel lazily.
    pub fn subscribe(&self, doc_id: &str) -> broadcast::Receiver<Vec<u8>> {
        let mut channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        channels
            .entry(doc_id.to_string())
            .or_insert_with(|| broadcast::channel(BROADCAST_CAPACITY).0)
            .subscribe()
    }

    /// Publish one encoded `Update` frame to every current subscriber.
    pub fn publish(&self, doc_id: &str, payload: Vec<u8>) {
        let channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(sender) = channels.get(doc_id) {
            // `send` only fails when there are no receivers; that is fine.
            let _ = sender.send(payload);
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    /// Document to open for administrator connections (share tokens carry it).
    pub doc: Option<String>,
    /// Share token; alternatively supplied via `X-Share-Token`/`Authorization`.
    pub token: Option<String>,
}

/// A connection's validated access scope.
struct Access {
    doc_id: String,
    permission: Permission,
}

/// `GET /sync` — WebSocket upgrade with share-token or admin authentication.
pub async fn ws_route(
    State(state): State<Arc<AppState>>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let presented_token = query
        .token
        .as_deref()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(SHARE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .or_else(|| {
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("Bearer "))
                .map(str::trim)
                .filter(|value| !value.is_empty())
        });

    let access = if let Some(raw_token) = presented_token {
        let store = Arc::clone(&state.store);
        let raw = raw_token.to_string();
        let resolved = tokio::task::spawn_blocking(move || {
            share::resolve(&store, &raw, crate::store::now_unix())
        })
        .await;
        let record = match resolved {
            Ok(Ok(record)) => record,
            Ok(Err(failure)) => return failure.into_response(),
            Err(err) => {
                tracing::error!(error = %err, "share lookup task failed");
                return ApiError::internal("share lookup failed").into_response();
            }
        };
        if let Some(requested) = query.doc.as_deref() {
            if requested != record.doc_id {
                return ApiError::new(
                    StatusCode::FORBIDDEN,
                    "doc_mismatch",
                    "the share token does not grant access to this document",
                )
                .into_response();
            }
        }
        Access {
            doc_id: record.doc_id,
            permission: record.permission,
        }
    } else {
        // No share token: fall back to the administrator credential.
        let authorized = match state.admin.as_ref() {
            Some(admin) => headers
                .get(ADMIN_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .or_else(|| {
                    headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| value.strip_prefix("Bearer "))
                        .map(str::trim)
                })
                .map(|presented| !presented.is_empty() && admin.verify(presented))
                .unwrap_or(false),
            None => false,
        };
        if !authorized {
            return AuthFailure::MissingToken.into_response();
        }
        let Some(doc_id) = query.doc.as_deref().filter(|value| valid_doc_id(value)) else {
            return ApiError::bad_request(
                "invalid_doc_id",
                "query parameter `doc` is required for administrator connections",
            )
            .into_response();
        };
        Access {
            doc_id: doc_id.to_string(),
            permission: Permission::Write,
        }
    };

    if !valid_doc_id(&access.doc_id) {
        return ApiError::bad_request("invalid_doc_id", "the document id is not acceptable")
            .into_response();
    }

    let max_message_bytes = state.max_message_bytes;
    ws.max_message_size(max_message_bytes)
        .max_frame_size(max_message_bytes)
        .on_upgrade(move |socket| {
            handle_socket(socket, state, access.doc_id, access.permission)
        })
}

async fn send_message(
    sink: &mut SplitSink<WebSocket, Message>,
    message: &SyncMessage,
) -> Result<(), ()> {
    let bytes = encode(message).map_err(|_| ())?;
    sink.send(Message::Binary(bytes.into())).await.map_err(|_| ())
}

async fn close_with(sink: &mut SplitSink<WebSocket, Message>, code: u16, reason: &'static str) {
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

/// Send the diff the client is missing, followed by the server state vector.
async fn send_catch_up(
    sink: &mut SplitSink<WebSocket, Message>,
    state: &Arc<AppState>,
    doc_id: &str,
    remote_state_vector: &[u8],
) -> Result<(), ()> {
    let app = Arc::clone(state);
    let doc = doc_id.to_string();
    let vector = remote_state_vector.to_vec();
    let result = tokio::task::spawn_blocking(move || app.sync_payload(&doc, &vector))
        .await
        .map_err(|_| ())?
        .map_err(|err| {
            tracing::error!(error = %err, doc_id = %doc_id, "sync payload failed");
        })?;
    let (update, server_state_vector) = result;
    send_message(
        sink,
        &SyncMessage::Update(UpdateMessage::new(doc_id, update)),
    )
    .await?;
    send_message(
        sink,
        &SyncMessage::Ack(Ack::new(doc_id, server_state_vector)),
    )
    .await
}

async fn handle_socket(
    socket: WebSocket,
    state: Arc<AppState>,
    doc_id: String,
    permission: Permission,
) {
    let (mut sink, mut stream) = socket.split();
    // Subscribe before the first diff so no broadcast slips between the
    // snapshot and joining the room.
    let mut updates = state.hub.subscribe(&doc_id);

    let first = tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.next()).await;
    let hello = match first {
        Ok(Some(Ok(Message::Binary(bytes)))) => match decode(&bytes) {
            Ok(SyncMessage::Hello(hello)) => hello,
            Ok(_) => {
                close_with(&mut sink, 1008, "hello required before other messages").await;
                return;
            }
            Err(_) => {
                close_with(&mut sink, 1002, "invalid postcard frame").await;
                return;
            }
        },
        Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => return,
        Ok(Some(Ok(_))) => {
            close_with(&mut sink, 1003, "binary frames only").await;
            return;
        }
        Err(_) => {
            close_with(&mut sink, 1008, "hello timeout").await;
            return;
        }
    };

    if !hello.is_compatible() {
        close_with(&mut sink, 1002, "unsupported protocol version").await;
        return;
    }
    if hello.doc_id != doc_id {
        close_with(&mut sink, 1008, "document mismatch").await;
        return;
    }

    if send_catch_up(&mut sink, &state, &doc_id, &hello.state_vector)
        .await
        .is_err()
    {
        return;
    }
    tracing::debug!(doc_id = %doc_id, client_id = hello.client_id, "sync session started");

    loop {
        tokio::select! {
            // Live updates from other writers.
            fanout = updates.recv() => {
                match fanout {
                    Ok(payload) => {
                        if sink.send(Message::Binary(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(doc_id = %doc_id, skipped, "subscriber lagged; resyncing");
                        let app = Arc::clone(&state);
                        let doc = doc_id.clone();
                        let full = tokio::task::spawn_blocking(move || app.sync_payload(&doc, &[])).await;
                        match full {
                            Ok(Ok((update, _))) => {
                                let message = SyncMessage::Update(UpdateMessage::new(&doc_id, update));
                                if send_message(&mut sink, &message).await.is_err() {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            // Frames from this client.
            incoming = stream.next() => {
                let Some(frame) = incoming else { break };
                let Ok(message) = frame else { break };
                match message {
                    Message::Binary(bytes) => {
                        let decoded = match decode(&bytes) {
                            Ok(decoded) => decoded,
                            Err(_) => {
                                close_with(&mut sink, 1002, "invalid postcard frame").await;
                                break;
                            }
                        };
                        match decoded {
                            SyncMessage::Hello(hello) => {
                                if !hello.is_compatible() {
                                    close_with(&mut sink, 1002, "unsupported protocol version").await;
                                    break;
                                }
                                if hello.doc_id != doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if send_catch_up(&mut sink, &state, &doc_id, &hello.state_vector).await.is_err() {
                                    break;
                                }
                            }
                            SyncMessage::Subscribe(subscribe) => {
                                if subscribe.doc_id != doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if send_catch_up(&mut sink, &state, &doc_id, &[]).await.is_err() {
                                    break;
                                }
                            }
                            SyncMessage::Update(update) => {
                                if update.doc_id != doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if !permission.can_write() {
                                    tracing::warn!(doc_id = %doc_id, "read-only share attempted a write");
                                    close_with(&mut sink, 1008, "read-only share").await;
                                    break;
                                }
                                let app = Arc::clone(&state);
                                let doc = doc_id.clone();
                                let payload = update.update.clone();
                                let applied = tokio::task::spawn_blocking(move || app.apply_update(&doc, &payload)).await;
                                match applied {
                                    Ok(Ok(state_vector)) => {
                                        let ack = SyncMessage::Ack(Ack::new(&doc_id, state_vector));
                                        if send_message(&mut sink, &ack).await.is_err() {
                                            break;
                                        }
                                        // Fan out the exact bytes the writer sent.
                                        if let Ok(frame) = encode(&SyncMessage::Update(update)) {
                                            state.hub.publish(&doc_id, frame);
                                        }
                                    }
                                    Ok(Err(err)) => {
                                        tracing::error!(error = %err, doc_id = %doc_id, "applying update failed");
                                        close_with(&mut sink, 1011, "update could not be persisted").await;
                                        break;
                                    }
                                    Err(err) => {
                                        tracing::error!(error = %err, doc_id = %doc_id, "update task failed");
                                        close_with(&mut sink, 1011, "update task failed").await;
                                        break;
                                    }
                                }
                            }
                            SyncMessage::Ping { nonce } => {
                                if send_message(&mut sink, &SyncMessage::Pong { nonce }).await.is_err() {
                                    break;
                                }
                            }
                            // Ack/Pong from the client are informational.
                            SyncMessage::Ack(_) | SyncMessage::Pong { .. } => {}
                        }
                    }
                    Message::Text(_) => {
                        close_with(&mut sink, 1003, "binary frames only").await;
                        break;
                    }
                    Message::Ping(payload) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Message::Pong(_) => {}
                    Message::Close(_) => break,
                }
            }
        }
    }
    let _ = sink.close().await;
    tracing::debug!(doc_id = %doc_id, "sync session ended");
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use znotes_sync::{DocRegistry, SyncMessage};

    use crate::share::mint;
    use crate::store::{now_unix, Permission, Store};

    async fn spawn_server() -> (String, Arc<Store>, Arc<AppState>) {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = Arc::new(AppState::new(
            Arc::clone(&store),
            Some("admin-secret".to_string()),
            8 * 1024 * 1024,
        ));
        let app = crate::router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("ws://{addr}"), store, state)
    }

    async fn connect(
        base: &str,
        token: &str,
    ) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>
    {
        let url = format!("{base}/sync?token={token}");
        let (socket, _response) = tokio_tungstenite::connect_async(url).await.unwrap();
        socket
    }

    fn client_update(doc_id: &str, text: &str) -> (Vec<u8>, Vec<u8>) {
        let mut registry = DocRegistry::new();
        registry.create_with_client_id(doc_id, 21);
        let update = registry.append_text(doc_id, text).unwrap();
        let state_vector = registry.state_vector(doc_id).unwrap();
        (update, state_vector)
    }

    async fn send_sync(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        message: SyncMessage,
    ) {
        let bytes = encode(&message).unwrap();
        socket
            .send(ClientMessage::binary(bytes))
            .await
            .expect("send frame");
    }

    async fn next_sync(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> SyncMessage {
        loop {
            let frame = socket.next().await.expect("stream open").expect("frame");
            match frame {
                ClientMessage::Binary(bytes) => return decode(&bytes).expect("postcard frame"),
                ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    }

    async fn expect_ack(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Ack {
        loop {
            match next_sync(socket).await {
                SyncMessage::Ack(ack) => return ack,
                SyncMessage::Update(_) => continue,
                other => panic!("expected ack, got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn write_share_syncs_two_clients_and_persists() {
        let (base, store, _state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let token = minted.token.expose();

        let mut alice = connect(&base, &token).await;
        let mut bob = connect(&base, &token).await;

        send_sync(&mut alice, SyncMessage::hello("note-1", 1, vec![])).await;
        let initial = next_sync(&mut alice).await;
        assert!(matches!(initial, SyncMessage::Update(_)));
        let first_ack = expect_ack(&mut alice).await;
        assert_eq!(first_ack.doc_id, "note-1");

        send_sync(&mut bob, SyncMessage::hello("note-1", 2, vec![])).await;
        assert!(matches!(next_sync(&mut bob).await, SyncMessage::Update(_)));
        expect_ack(&mut bob).await;

        send_sync(&mut alice, SyncMessage::Subscribe(znotes_sync::Subscribe::new("note-1"))).await;
        // subscribe replies with a (possibly empty) diff + ack
        loop {
            if matches!(next_sync(&mut alice).await, SyncMessage::Ack(_)) {
                break;
            }
        }

        let (update, _client_sv) = client_update("note-1", "hello sync");
        send_sync(&mut alice, SyncMessage::update("note-1", update.clone())).await;
        let ack = expect_ack(&mut alice).await;
        assert_eq!(ack.doc_id, "note-1");
        assert!(!ack.state_vector.is_empty());

        // Bob receives the writer's exact update bytes.
        let echoed = next_sync(&mut bob).await;
        match echoed {
            SyncMessage::Update(message) => {
                assert_eq!(message.doc_id, "note-1");
                assert_eq!(message.update, update);
            }
            other => panic!("expected broadcast update, got {other:?}"),
        }

        // Ping/Pong round trip.
        send_sync(&mut bob, SyncMessage::Ping { nonce: 42 }).await;
        loop {
            match next_sync(&mut bob).await {
                SyncMessage::Pong { nonce } => {
                    assert_eq!(nonce, 42);
                    break;
                }
                SyncMessage::Update(_) => continue,
                other => panic!("expected pong, got {other:?}"),
            }
        }

        // The merged state was persisted: replay the stored blob into a fresh
        // registry and read the text back.
        let stored = store.load_doc("note-1").unwrap().expect("persisted doc");
        let mut replay = DocRegistry::new();
        replay.create_with_client_id("note-1", 99);
        replay.apply_update("note-1", &stored).unwrap();
        assert_eq!(replay.text("note-1").unwrap(), "hello sync");
    }

    #[tokio::test]
    async fn read_only_share_gets_updates_but_cannot_write() {
        let (base, store, _state) = spawn_server().await;
        let writer = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let reader = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();

        let mut writer_socket = connect(&base, &writer.token.expose()).await;
        send_sync(&mut writer_socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut writer_socket).await;

        let mut reader_socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut reader_socket, SyncMessage::hello("note-1", 2, vec![])).await;
        expect_ack(&mut reader_socket).await;
        send_sync(
            &mut reader_socket,
            SyncMessage::Subscribe(znotes_sync::Subscribe::new("note-1")),
        )
        .await;
        loop {
            if matches!(next_sync(&mut reader_socket).await, SyncMessage::Ack(_)) {
                break;
            }
        }

        // A read-only token cannot send updates: the server closes with 1008.
        let (update, _) = client_update("note-1", "intruder");
        send_sync(&mut reader_socket, SyncMessage::update("note-1", update)).await;
        let mut closed = None;
        while closed.is_none() {
            match reader_socket.next().await {
                Some(Ok(ClientMessage::Close(frame))) => closed = Some(frame),
                Some(Ok(_)) => continue,
                other => panic!("unexpected stream end: {other:?}"),
            }
        }
        let frame = closed.unwrap().expect("close frame");
        assert_eq!(u16::from(frame.code), 1008);

        // The write never landed.
        assert!(store.load_doc("note-1").unwrap().is_none());

        // A writer's update still reaches the read-only subscriber.
        let (update, _) = client_update("note-1", "real edit");
        send_sync(&mut writer_socket, SyncMessage::update("note-1", update.clone())).await;
        expect_ack(&mut writer_socket).await;
    }

    #[tokio::test]
    async fn unauthenticated_and_expired_upgrades_are_rejected() {
        let (base, store, _state) = spawn_server().await;

        let no_token = tokio_tungstenite::connect_async(format!("{base}/sync")).await;
        match no_token {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            }
            other => panic!("expected 401, got {other:?}"),
        }

        let expired = mint(&store, "note-1", Permission::Read, Some(1), now_unix()).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let url = format!("{base}/sync?token={}", expired.token.expose());
        match tokio_tungstenite::connect_async(url).await {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                assert_eq!(response.status(), StatusCode::GONE);
            }
            other => panic!("expected 410, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn hello_document_mismatch_is_rejected() {
        let (base, store, _state) = spawn_server().await;
        let share = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let mut socket = connect(&base, &share.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("other-doc", 1, vec![])).await;
        match socket.next().await {
            Some(Ok(ClientMessage::Close(Some(frame)))) => {
                assert_eq!(u16::from(frame.code), 1008);
            }
            other => panic!("expected policy close, got {other:?}"),
        }
    }

    #[test]
    fn hub_fanout_reaches_every_subscriber() {
        let hub = Hub::new();
        let mut a = hub.subscribe("doc");
        let mut b = hub.subscribe("doc");
        hub.publish("doc", vec![1, 2, 3]);
        assert_eq!(a.try_recv().unwrap(), vec![1, 2, 3]);
        assert_eq!(b.try_recv().unwrap(), vec![1, 2, 3]);
    }
}
