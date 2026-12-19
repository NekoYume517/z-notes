//! Ephemeral presence relay (online cursors / selections) for the JSON
//! realtime sockets (`/api/web/vault` and `/api/web/sync`).
//!
//! Pure in-memory: nothing is persisted. One room is keyed by
//! `(account user_id, snapshot note uid)`, so a desktop vault socket, a signed
//! in browser socket and an anonymous share guest that opened the same note all
//! see each other's cursors. Connections of a `/api/web/sync` socket resolve
//! their room through the document mapping (`note-<id>` → snapshot note uid),
//! falling back to a per-document room when the note is not in the snapshot.
//!
//! # Wire messages (JSON)
//!
//! Client → server (either socket):
//! * `{"type":"presence","note_uid":"…","client_id":…,"cursor":{"anchor":N,"head":N}|null,"section":"…","name":"…"}`
//! * `{"type":"presence-leave"}`
//!
//! Server → other connections in the room:
//! * `{"type":"presence","note_uid":"…","client_id":<u64>,"name":"…","color":"#rrggbb","cursor":{…}|null,"section":"…","at_ms":<unix ms>}`
//! * `{"type":"presence-leave","note_uid":"…","client_id":<u64>}`
//!
//! Server → the sender on its first presence in a room:
//! * `{"type":"presence-snapshot","note_uid":"…","client_id":<own u64>,"peers":[{client_id,name,color,cursor,section,at_ms},…]}`
//!
//! `client_id` is always assigned by the server per connection (stable for the
//! life of the socket) and echoed in `presence-snapshot`; the `client_id` a
//! client may send is accepted but ignored, so two devices can never impersonate
//! each other's cursor. `color` is derived from `client_id` with
//! [`znotes_sync::collab::cursor_color`], the same algorithm the desktop
//! `collabModel.cursorColor` uses. Entries expire after
//! [`znotes_sync::collab::PRESENCE_TTL_MS`] without a refresh and are announced
//! with `presence-leave` when pruned.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::sync::broadcast;
use znotes_sync::collab::{cursor_color, PRESENCE_TTL_MS};

/// Maximum stored length (in Unicode scalar values) of a guest display name.
pub const MAX_NAME_CHARS: usize = 64;
/// Maximum stored length (in Unicode scalar values) of the section label.
pub const MAX_SECTION_CHARS: usize = 120;
/// Maximum stored length (in Unicode scalar values) of the device label.
pub const MAX_DEVICE_CHARS: usize = 80;

/// Room key for an account's snapshot note.
pub fn account_room(user_id: &str, note_uid: &str) -> String {
    format!("acct\u{1f}{user_id}\u{1f}{note_uid}")
}

/// Fallback room key for a document that is not mapped to a snapshot note.
pub fn doc_room(doc_id: &str) -> String {
    format!("doc\u{1f}{doc_id}")
}

/// Current Unix time in milliseconds.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| i64::try_from(duration.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// One frame fanned out to every socket subscribed to the hub. Receivers only
/// forward events whose `room` matches their current room and whose `origin`
/// is not their own connection (a client never receives its own echo).
#[derive(Debug, Clone)]
pub struct PresenceBroadcast {
    pub room: String,
    pub origin: u64,
    pub payload: Value,
}

/// Stored presence record for one connection.
#[derive(Debug, Clone)]
pub struct Peer {
    pub name: String,
    pub color: String,
    /// Server-resolved device description (e.g. `DESKTOP-X · Z-Notes · Windows`
    /// or `浏览器`), never client supplied.
    pub device: String,
    pub cursor: Option<Value>,
    pub section: String,
    pub at_ms: i64,
}

impl Peer {
    fn peer_json(&self, client_id: u64) -> Value {
        json!({
            "client_id": client_id,
            "name": self.name,
            "color": self.color,
            "device": self.device,
            "cursor": self.cursor,
            "section": self.section,
            "at_ms": self.at_ms,
        })
    }

    fn presence_json(&self, note_uid: &str, client_id: u64) -> Value {
        json!({
            "type": "presence",
            "note_uid": note_uid,
            "client_id": client_id,
            "name": self.name,
            "color": self.color,
            "device": self.device,
            "cursor": self.cursor,
            "section": self.section,
            "at_ms": self.at_ms,
        })
    }
}

#[derive(Debug)]
struct Room {
    note_uid: String,
    peers: HashMap<u64, Peer>,
}

/// In-memory presence rooms plus one fan-out channel.
pub struct PresenceHub {
    rooms: Mutex<HashMap<String, Room>>,
    events: broadcast::Sender<PresenceBroadcast>,
    next_client: AtomicU64,
}

impl PresenceHub {
    pub fn new() -> Self {
        let (events, _) = broadcast::channel(512);
        Self {
            rooms: Mutex::new(HashMap::new()),
            events,
            next_client: AtomicU64::new(1),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Room>> {
        self.rooms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Allocate a stable per-connection id (starts at 1; 0 means "system").
    pub fn next_client_id(&self) -> u64 {
        self.next_client.fetch_add(1, Ordering::Relaxed)
    }

    /// Subscribe to the presence fan-out stream.
    pub fn subscribe(&self) -> broadcast::Receiver<PresenceBroadcast> {
        self.events.subscribe()
    }

    fn emit(&self, room: &str, origin: u64, payload: Value) {
        let _ = self.events.send(PresenceBroadcast {
            room: room.to_string(),
            origin,
            payload,
        });
    }

    /// Drop peers older than `now_ms - PRESENCE_TTL_MS` from one room; returns
    /// the leave payloads that were broadcast (origin 0 reaches everyone).
    fn prune_room_locked(&self, room_key: &str, room: &mut Room, now_ms: i64) {
        let ttl = PRESENCE_TTL_MS as i64;
        let mut expired: Vec<u64> = room
            .peers
            .iter()
            .filter(|(_, peer)| now_ms.saturating_sub(peer.at_ms) > ttl)
            .map(|(id, _)| *id)
            .collect();
        expired.sort_unstable();
        for id in &expired {
            room.peers.remove(id);
            self.emit(
                room_key,
                0,
                json!({
                    "type": "presence-leave",
                    "note_uid": room.note_uid,
                    "client_id": id,
                }),
            );
        }
    }

    /// Register or refresh a peer and return the `presence-snapshot` for the
    /// joining connection (peers present before it joined, excluding itself).
    #[allow(clippy::too_many_arguments)]
    pub fn join(
        &self,
        room_key: &str,
        note_uid: &str,
        client_id: u64,
        name: String,
        device: String,
        cursor: Option<Value>,
        section: String,
        now_ms: i64,
    ) -> Value {
        let mut rooms = self.lock();
        let room = rooms.entry(room_key.to_string()).or_insert_with(|| Room {
            note_uid: note_uid.to_string(),
            peers: HashMap::new(),
        });
        room.note_uid = note_uid.to_string();
        self.prune_room_locked(room_key, room, now_ms);
        let mut other_ids: Vec<u64> = room
            .peers
            .keys()
            .copied()
            .filter(|id| *id != client_id)
            .collect();
        other_ids.sort_unstable();
        let peers: Vec<Value> = other_ids
            .iter()
            .filter_map(|id| room.peers.get(id).map(|peer| peer.peer_json(*id)))
            .collect();
        let snapshot = json!({
            "type": "presence-snapshot",
            "note_uid": note_uid,
            "client_id": client_id,
            "peers": peers,
        });
        let peer = Peer {
            color: cursor_color(client_id),
            name,
            device: clean_text(&device, MAX_DEVICE_CHARS),
            cursor,
            section,
            at_ms: now_ms,
        };
        let payload = peer.presence_json(note_uid, client_id);
        room.peers.insert(client_id, peer);
        drop(rooms);
        self.emit(room_key, client_id, payload);
        snapshot
    }

    /// Remove one connection from a room and announce its departure.
    pub fn leave(&self, room_key: &str, client_id: u64) {
        let mut rooms = self.lock();
        let Some(room) = rooms.get_mut(room_key) else {
            return;
        };
        let removed = room.peers.remove(&client_id).is_some();
        let note_uid = room.note_uid.clone();
        let empty = room.peers.is_empty();
        if empty {
            rooms.remove(room_key);
        }
        drop(rooms);
        if removed {
            self.emit(
                room_key,
                client_id,
                json!({
                    "type": "presence-leave",
                    "note_uid": note_uid,
                    "client_id": client_id,
                }),
            );
        }
    }

    /// Drop expired peers across all rooms, broadcasting a `presence-leave`
    /// for each. Returns how many were removed.
    pub fn prune(&self, now_ms: i64) -> usize {
        let mut rooms = self.lock();
        let keys: Vec<String> = rooms.keys().cloned().collect();
        let mut removed = 0usize;
        for key in keys {
            let Some(room) = rooms.get_mut(&key) else {
                continue;
            };
            let before = room.peers.len();
            self.prune_room_locked(&key, room, now_ms);
            removed += before - room.peers.len();
            if room.peers.is_empty() {
                rooms.remove(&key);
            }
        }
        removed
    }

    /// Prune and return the snapshot of peers currently online in a room
    /// (excluding `client_id`). Used by tests and diagnostics.
    pub fn snapshot(&self, room_key: &str, note_uid: &str, client_id: u64, now_ms: i64) -> Value {
        let mut rooms = self.lock();
        let Some(room) = rooms.get_mut(room_key) else {
            return json!({
                "type": "presence-snapshot",
                "note_uid": note_uid,
                "client_id": client_id,
                "peers": [],
            });
        };
        self.prune_room_locked(room_key, room, now_ms);
        if room.peers.is_empty() {
            rooms.remove(room_key);
            return json!({
                "type": "presence-snapshot",
                "note_uid": note_uid,
                "client_id": client_id,
                "peers": [],
            });
        }
        let mut ids: Vec<u64> = room
            .peers
            .keys()
            .copied()
            .filter(|id| *id != client_id)
            .collect();
        ids.sort_unstable();
        let peers: Vec<Value> = ids
            .iter()
            .filter_map(|id| room.peers.get(id).map(|peer| peer.peer_json(*id)))
            .collect();
        json!({
            "type": "presence-snapshot",
            "note_uid": note_uid,
            "client_id": client_id,
            "peers": peers,
        })
    }

    /// Number of live rooms (tests).
    pub fn room_count(&self) -> usize {
        self.lock().len()
    }
}

impl Default for PresenceHub {
    fn default() -> Self {
        Self::new()
    }
}

/// Periodically prune expired presence so a vanished client (closed laptop,
/// lost network) stops showing a frozen cursor without waiting for traffic.
pub fn spawn_sweeper(hub: Arc<PresenceHub>) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(1));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            hub.prune(now_ms());
        }
    });
}

/* -------------------------------------------------------------------------- */
/* Parsing and session helpers                                                */
/* -------------------------------------------------------------------------- */

/// A validated client `presence` message.
#[derive(Debug, Clone)]
pub struct PresenceInput {
    pub note_uid: Option<String>,
    pub cursor: Option<Value>,
    pub section: String,
    /// Raw guest name (only share guests may set it; sanitised by the caller).
    pub name: Option<String>,
}

fn sanitize_cursor(value: Option<&Value>) -> Option<Value> {
    let object = value?.as_object()?;
    let anchor = object.get("anchor")?.as_i64()?;
    let head = object.get("head")?.as_i64()?;
    Some(json!({ "anchor": anchor, "head": head }))
}

/// Truncate to at most `max` Unicode scalar values, dropping control chars.
pub fn clean_text(raw: &str, max: usize) -> String {
    let cleaned: String = raw.chars().filter(|c| !c.is_control()).collect();
    cleaned.trim().chars().take(max).collect()
}

/// Sanitise a guest display name, falling back to `fallback` when empty.
pub fn sanitize_name(raw: &str, fallback: &str) -> String {
    let name = clean_text(raw, MAX_NAME_CHARS);
    if name.is_empty() {
        fallback.to_string()
    } else {
        name
    }
}

/// Parse a client `presence` frame. Never fails: an invalid cursor becomes
/// `null` and a missing section becomes an empty string.
pub fn parse_presence(value: &Value) -> PresenceInput {
    PresenceInput {
        note_uid: value
            .get("note_uid")
            .and_then(Value::as_str)
            .map(|raw| raw.trim().to_string())
            .filter(|uid| !uid.is_empty()),
        cursor: sanitize_cursor(value.get("cursor")),
        section: clean_text(
            value.get("section").and_then(Value::as_str).unwrap_or(""),
            MAX_SECTION_CHARS,
        ),
        name: value.get("name").and_then(Value::as_str).map(str::to_string),
    }
}

/// Per-connection presence state. Dropping the guard (socket closed, task
/// cancelled, early return) leaves the current room and broadcasts the leave.
pub struct PresenceSession {
    hub: Arc<PresenceHub>,
    pub client_id: u64,
    room: Option<String>,
    joined: bool,
}

impl PresenceSession {
    pub fn new(hub: Arc<PresenceHub>, client_id: u64) -> Self {
        Self {
            hub,
            client_id,
            room: None,
            joined: false,
        }
    }

    pub fn room(&self) -> Option<&str> {
        self.room.as_deref()
    }

    /// Switch to `room` (leaving the previous room if different). Returns
    /// whether this is a newly entered room (the caller sends the snapshot on
    /// the first presence there).
    pub fn enter_room(&mut self, room: String) -> bool {
        if self.room.as_deref() == Some(room.as_str()) {
            return false;
        }
        self.leave();
        self.room = Some(room);
        self.joined = false;
        true
    }

    pub fn mark_joined(&mut self) -> bool {
        let first = !self.joined;
        self.joined = true;
        first
    }

    /// Leave the current room (client `presence-leave`).
    pub fn leave(&mut self) {
        if let Some(room) = self.room.take() {
            self.hub.leave(&room, self.client_id);
        }
        self.joined = false;
    }
}

impl Drop for PresenceSession {
    fn drop(&mut self) {
        self.leave();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cursor(anchor: i64, head: i64) -> Option<Value> {
        Some(json!({ "anchor": anchor, "head": head }))
    }

    #[test]
    fn join_broadcasts_to_others_and_snapshot_excludes_self() {
        let hub = PresenceHub::new();
        let mut rx = hub.subscribe();
        let room = account_room("u1", "n1");
        let snap = hub.join(&room, "n1", 1, "a@example.com".into(), "浏览器".into(), cursor(1, 1), "开头".into(), 1_000);
        assert_eq!(snap["type"], "presence-snapshot");
        assert_eq!(snap["client_id"], 1);
        assert_eq!(snap["peers"], json!([]));
        let own = rx.try_recv().expect("own presence is broadcast with origin");
        assert_eq!(own.origin, 1);
        assert_eq!(own.payload["client_id"], 1);
        assert_eq!(own.payload["name"], "a@example.com");
        assert_eq!(own.payload["color"], cursor_color(1));
        assert_eq!(own.payload["cursor"], json!({ "anchor": 1, "head": 1 }));
        assert_eq!(own.payload["section"], "开头");

        let snap2 = hub.join(&room, "n1", 2, "b@example.com".into(), "浏览器".into(), None, "正文".into(), 1_001);
        let peers = snap2["peers"].as_array().unwrap();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0]["client_id"], 1);
        assert_eq!(peers[0]["color"], cursor_color(1));
        assert_eq!(peers[0]["name"], "a@example.com");
        // The second join broadcast carries origin 2, so connection 2 can skip it.
        let second = rx.try_recv().unwrap();
        assert_eq!(second.origin, 2);

        // Leaving removes the peer and announces it.
        hub.leave(&room, 2);
        let leave = rx.try_recv().unwrap();
        assert_eq!(leave.payload["type"], "presence-leave");
        assert_eq!(leave.payload["client_id"], 2);
        assert_eq!(leave.payload["note_uid"], "n1");
        assert_eq!(hub.snapshot(&room, "n1", 2, 1_002)["peers"].as_array().unwrap().len(), 1);
        hub.leave(&room, 1);
        assert_eq!(hub.room_count(), 0);
    }

    #[test]
    fn ttl_expiry_prunes_and_announces_leave() {
        let hub = PresenceHub::new();
        let mut rx = hub.subscribe();
        let room = account_room("u1", "n1");
        hub.join(&room, "n1", 1, "老".into(), "浏览器".into(), None, "".into(), 1_000);
        let _ = rx.try_recv().unwrap();
        // Still inside the TTL: nothing pruned.
        assert_eq!(hub.prune(1_000 + PRESENCE_TTL_MS as i64), 0);
        // Past the TTL: pruned and announced.
        assert_eq!(hub.prune(1_001 + PRESENCE_TTL_MS as i64), 1);
        let leave = rx.try_recv().unwrap();
        assert_eq!(leave.payload["type"], "presence-leave");
        assert_eq!(leave.origin, 0);
        let snap = hub.snapshot(&room, "n1", 2, 1_002 + PRESENCE_TTL_MS as i64);
        assert_eq!(snap["peers"], json!([]));
        assert_eq!(hub.room_count(), 0);
    }

    #[test]
    fn parsing_sanitises_fields() {
        let input = parse_presence(&json!({
            "type": "presence",
            "note_uid": "  n-1  ",
            "client_id": 999,
            "cursor": { "anchor": 3, "head": 7 },
            "section": "x".repeat(200),
            "name": "访客"
        }));
        assert_eq!(input.note_uid.as_deref(), Some("n-1"));
        assert_eq!(input.cursor, Some(json!({ "anchor": 3, "head": 7 })));
        assert_eq!(input.section.chars().count(), MAX_SECTION_CHARS);
        assert_eq!(sanitize_name("  多\n余  ", "访客"), "多余");
        assert_eq!(sanitize_name("   ", "访客"), "访客");
        let bad = parse_presence(&json!({ "cursor": { "anchor": "x" } }));
        assert_eq!(bad.cursor, None);
        assert_eq!(bad.note_uid, None);
    }
}
