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
//!
//! # Account-wide note-location presence (`/api/web/vault` only)
//!
//! Separate from the per-note cursor rooms, an account socket may report which
//! note its editor is showing so the other devices of the same account can draw
//! explorer presence markers. Only connections that sent a `note-location`
//! message (watchers) receive these frames; the desktop Rust live worker and
//! plain vault sockets are never watchers.
//!
//! Client → server:
//! * `{"type":"note-location","note_uid":"<uid>"|null}` — report / refresh the
//!   currently viewed note (`null` = no note open). Also acts as the heartbeat.
//! * `{"type":"note-location-leave"}` — stop watching (optional; disconnect
//!   does the same).
//!
//! Server → the watcher on its first report:
//! * `{"type":"note-locations","self_client_id":<own u64>,"peers":[{client_id,note_uid,name,device,color,at_ms},…]}`
//!   (other connections of the same account with a non-null note, sorted by
//!   `client_id`; never includes the watcher itself).
//!
//! Server → every other watcher of the same account:
//! * `{"type":"note-location","client_id":<u64>,"note_uid":"<uid>"|null,"name":"…","device":"…","color":"#rrggbb","at_ms":<unix ms>}`
//!   (`note_uid: null` means that peer closed its note; clients drop it).
//! * `{"type":"note-location-leave","client_id":<u64>}` on explicit leave,
//!   disconnect or TTL expiry.
//!
//! Identity (`name` = account email, `device` = server-resolved device label,
//! `color` from `cursor_color(client_id)`) is assigned server-side exactly like
//! cursor presence. State is keyed by account, so accounts never see each
//! other.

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
/// Maximum stored length (in Unicode scalar values) of a snapshot note uid.
pub const MAX_NOTE_UID_CHARS: usize = 120;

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

/// One note-location fan-out frame for an account's watcher connections.
#[derive(Debug, Clone)]
pub struct NoteLocationBroadcast {
    pub user_id: String,
    /// `client_id` that produced the change (0 for TTL expiry).
    pub origin: u64,
    pub payload: Value,
}

/// Stored note-location record for one watcher connection.
#[derive(Debug, Clone)]
struct LocationWatcher {
    note_uid: Option<String>,
    name: String,
    device: String,
    color: String,
    at_ms: i64,
}

#[derive(Debug, Default)]
struct LocationAccount {
    watchers: HashMap<u64, LocationWatcher>,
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
    locations: Mutex<HashMap<String, LocationAccount>>,
    location_events: broadcast::Sender<NoteLocationBroadcast>,
    next_client: AtomicU64,
}

impl PresenceHub {
    pub fn new() -> Self {
        let (events, _) = broadcast::channel(512);
        let (location_events, _) = broadcast::channel(512);
        Self {
            rooms: Mutex::new(HashMap::new()),
            events,
            locations: Mutex::new(HashMap::new()),
            location_events,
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

    /// Remove an entire room (e.g. a revoked or expired temporary share) and
    /// announce `presence-leave` for every peer that was in it. Origin 0
    /// reaches every member (a client ignores its own id). Returns how many
    /// peers were removed.
    pub fn close_room(&self, room_key: &str) -> usize {
        let mut rooms = self.lock();
        let Some(room) = rooms.remove(room_key) else {
            return 0;
        };
        let note_uid = room.note_uid;
        let mut ids: Vec<u64> = room.peers.keys().copied().collect();
        ids.sort_unstable();
        let removed = ids.len();
        drop(rooms);
        for id in ids {
            self.emit(
                room_key,
                0,
                json!({
                    "type": "presence-leave",
                    "note_uid": note_uid,
                    "client_id": id,
                }),
            );
        }
        removed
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

    /* ---- account-wide note-location presence --------------------------- */

    fn lock_locations(&self) -> MutexGuard<'_, HashMap<String, LocationAccount>> {
        self.locations
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Subscribe to the note-location fan-out stream.
    pub fn subscribe_locations(&self) -> broadcast::Receiver<NoteLocationBroadcast> {
        self.location_events.subscribe()
    }

    fn emit_location(&self, user_id: &str, origin: u64, payload: Value) {
        let _ = self.location_events.send(NoteLocationBroadcast {
            user_id: user_id.to_string(),
            origin,
            payload,
        });
    }

    fn location_peer_json(client_id: u64, watcher: &LocationWatcher) -> Value {
        json!({
            "client_id": client_id,
            "note_uid": &watcher.note_uid,
            "name": &watcher.name,
            "device": &watcher.device,
            "color": &watcher.color,
            "at_ms": watcher.at_ms,
        })
    }

    /// Drop watchers older than the presence TTL for one account, announcing
    /// each departure. Origin 0 reaches every watcher.
    fn prune_locations_account_locked(
        &self,
        user_id: &str,
        account: &mut LocationAccount,
        now_ms: i64,
    ) {
        let ttl = PRESENCE_TTL_MS as i64;
        let mut expired: Vec<u64> = account
            .watchers
            .iter()
            .filter(|(_, watcher)| now_ms.saturating_sub(watcher.at_ms) > ttl)
            .map(|(id, _)| *id)
            .collect();
        expired.sort_unstable();
        for id in expired {
            account.watchers.remove(&id);
            self.emit_location(
                user_id,
                0,
                json!({
                    "type": "note-location-leave",
                    "client_id": id,
                }),
            );
        }
    }

    /// Register or refresh a watcher's current note and return the
    /// `note-locations` snapshot for it (other watchers of the same account
    /// with a non-null note, excluding itself). The update is broadcast to the
    /// account's other watchers with `origin = client_id`.
    pub fn location_report(
        &self,
        user_id: &str,
        client_id: u64,
        note_uid: Option<String>,
        name: String,
        device: String,
        now_ms: i64,
    ) -> Value {
        let mut locations = self.lock_locations();
        let account = locations.entry(user_id.to_string()).or_default();
        self.prune_locations_account_locked(user_id, account, now_ms);
        let mut other_ids: Vec<u64> = account
            .watchers
            .iter()
            .filter(|(id, watcher)| **id != client_id && watcher.note_uid.is_some())
            .map(|(id, _)| *id)
            .collect();
        other_ids.sort_unstable();
        let peers: Vec<Value> = other_ids
            .iter()
            .filter_map(|id| {
                account
                    .watchers
                    .get(id)
                    .map(|watcher| Self::location_peer_json(*id, watcher))
            })
            .collect();
        let snapshot = json!({
            "type": "note-locations",
            "self_client_id": client_id,
            "peers": peers,
        });
        let watcher = LocationWatcher {
            note_uid,
            name,
            device: clean_text(&device, MAX_DEVICE_CHARS),
            color: cursor_color(client_id),
            at_ms: now_ms,
        };
        let payload = json!({
            "type": "note-location",
            "client_id": client_id,
            "note_uid": &watcher.note_uid,
            "name": &watcher.name,
            "device": &watcher.device,
            "color": &watcher.color,
            "at_ms": watcher.at_ms,
        });
        account.watchers.insert(client_id, watcher);
        drop(locations);
        self.emit_location(user_id, client_id, payload);
        snapshot
    }

    /// Remove one watcher and announce its departure to the account's other
    /// watchers.
    pub fn location_leave(&self, user_id: &str, client_id: u64) {
        let mut locations = self.lock_locations();
        let Some(account) = locations.get_mut(user_id) else {
            return;
        };
        let removed = account.watchers.remove(&client_id).is_some();
        let empty = account.watchers.is_empty();
        if empty {
            locations.remove(user_id);
        }
        drop(locations);
        if removed {
            self.emit_location(
                user_id,
                client_id,
                json!({
                    "type": "note-location-leave",
                    "client_id": client_id,
                }),
            );
        }
    }

    /// Drop stale watchers across all accounts, broadcasting a leave for each.
    /// Returns how many were removed.
    pub fn prune_locations(&self, now_ms: i64) -> usize {
        let mut locations = self.lock_locations();
        let user_ids: Vec<String> = locations.keys().cloned().collect();
        let mut removed = 0usize;
        for user_id in user_ids {
            let Some(account) = locations.get_mut(&user_id) else {
                continue;
            };
            let before = account.watchers.len();
            self.prune_locations_account_locked(&user_id, account, now_ms);
            removed += before - account.watchers.len();
            if account.watchers.is_empty() {
                locations.remove(&user_id);
            }
        }
        removed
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
            let now = now_ms();
            hub.prune(now);
            hub.prune_locations(now);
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

/// Parse the `note_uid` of a client `note-location` frame. `null`, missing or
/// blank means "no note open".
pub fn parse_note_location(value: &Value) -> Option<String> {
    value
        .get("note_uid")
        .and_then(Value::as_str)
        .map(|raw| clean_text(raw, MAX_NOTE_UID_CHARS))
        .filter(|uid| !uid.is_empty())
}

/// Per-connection note-location watcher state. Dropping the guard (socket
/// closed, task cancelled, early return) leaves the watcher set and broadcasts
/// `note-location-leave` to the account's other watchers.
pub struct NoteLocationSession {
    hub: Arc<PresenceHub>,
    user_id: String,
    client_id: u64,
    active: bool,
}

impl NoteLocationSession {
    pub fn new(hub: Arc<PresenceHub>, user_id: String, client_id: u64) -> Self {
        Self {
            hub,
            user_id,
            client_id,
            active: false,
        }
    }

    /// Whether this connection has joined the watcher set (and therefore
    /// should receive note-location fan-out frames).
    pub fn is_active(&self) -> bool {
        self.active
    }

    /// Report the currently viewed note (`None` = no note open) and refresh
    /// the TTL. Returns `(snapshot, first)`: the caller sends the snapshot
    /// frame to the client only on its first report.
    pub fn report(
        &mut self,
        note_uid: Option<String>,
        name: String,
        device: String,
        now_ms: i64,
    ) -> (Value, bool) {
        let first = !self.active;
        self.active = true;
        let snapshot = self.hub.location_report(
            &self.user_id,
            self.client_id,
            note_uid,
            name,
            device,
            now_ms,
        );
        (snapshot, first)
    }

    /// Explicit `note-location-leave`: leave the watcher set and announce it.
    pub fn leave(&mut self) {
        if self.active {
            self.active = false;
            self.hub.location_leave(&self.user_id, self.client_id);
        }
    }
}

impl Drop for NoteLocationSession {
    fn drop(&mut self) {
        self.leave();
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
    fn close_room_announces_every_peer_and_drops_the_room() {
        let hub = PresenceHub::new();
        let mut rx = hub.subscribe();
        let room = doc_room("temp-abc");
        hub.join(&room, "temp-abc", 1, "访客甲".into(), "浏览器".into(), cursor(1, 1), "".into(), 1_000);
        hub.join(&room, "temp-abc", 2, "分享者".into(), "Z-Notes 桌面端".into(), None, "".into(), 1_001);
        while rx.try_recv().is_ok() {}
        assert_eq!(hub.close_room(&room), 2);
        let mut left: Vec<(u64, u64)> = Vec::new();
        while let Ok(event) = rx.try_recv() {
            assert_eq!(event.payload["type"], "presence-leave");
            assert_eq!(event.origin, 0);
            left.push((event.payload["client_id"].as_u64().unwrap(), event.origin));
        }
        left.sort_unstable();
        assert_eq!(left, vec![(1, 0), (2, 0)]);
        assert_eq!(hub.room_count(), 0);
        // Closing an absent room is a no-op.
        assert_eq!(hub.close_room(&room), 0);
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

    #[test]
    fn note_location_report_snapshot_leave_and_prune() {
        let hub = PresenceHub::new();
        let mut rx = hub.subscribe_locations();
        // First watcher: empty snapshot of peers, its own update is broadcast.
        let snap = hub.location_report("u1", 1, Some("n-a".into()), "a@example.com".into(), "浏览器".into(), 1_000);
        assert_eq!(snap["type"], "note-locations");
        assert_eq!(snap["self_client_id"], 1);
        assert_eq!(snap["peers"], json!([]));
        let own = rx.try_recv().unwrap();
        assert_eq!(own.user_id, "u1");
        assert_eq!(own.origin, 1);
        assert_eq!(own.payload["type"], "note-location");
        assert_eq!(own.payload["note_uid"], "n-a");
        assert_eq!(own.payload["color"], cursor_color(1));

        // Second watcher sees the first in its snapshot; a null note is
        // excluded from snapshots.
        let snap2 = hub.location_report("u1", 2, None, "b@example.com".into(), "浏览器".into(), 1_001);
        let peers = snap2["peers"].as_array().unwrap();
        assert_eq!(peers.len(), 1);
        assert_eq!(peers[0]["client_id"], 1);
        assert_eq!(peers[0]["note_uid"], "n-a");
        // A null watcher is excluded from snapshots: only watcher 1 is listed.
        let mut snap3 = hub.location_report("u1", 3, Some("n-c".into()), "c@example.com".into(), "浏览器".into(), 1_002);
        assert_eq!(snap3["peers"].as_array().unwrap().len(), 1);
        // Once watcher 2 opens a note both non-null peers appear.
        let snap2b = hub.location_report("u1", 2, Some("n-b".into()), "b@example.com".into(), "浏览器".into(), 1_003);
        assert_eq!(snap2b["peers"].as_array().unwrap().len(), 2);
        // Other accounts are isolated.
        let other = hub.location_report("u2", 4, Some("n-x".into()), "x@example.com".into(), "浏览器".into(), 1_004);
        assert_eq!(other["peers"], json!([]));
        snap3 = hub.location_report("u1", 3, Some("n-c".into()), "c@example.com".into(), "浏览器".into(), 1_005);
        assert_eq!(snap3["peers"].as_array().unwrap().len(), 2);

        // Leave announces only to the right account.
        while rx.try_recv().is_ok() {}
        hub.location_leave("u1", 2);
        let leave = rx.try_recv().unwrap();
        assert_eq!(leave.user_id, "u1");
        assert_eq!(leave.origin, 2);
        assert_eq!(leave.payload["type"], "note-location-leave");
        assert_eq!(leave.payload["client_id"], 2);

        // TTL expiry prunes and announces with origin 0 (two u1 watchers plus
        // the u2 watcher).
        let now = 1_005 + PRESENCE_TTL_MS as i64 + 1;
        assert_eq!(hub.prune_locations(now), 3);
        let frames: Vec<Value> = std::iter::from_fn(|| rx.try_recv().ok())
            .map(|event| event.payload)
            .collect();
        assert_eq!(frames.len(), 3);
        assert!(frames.iter().all(|frame| frame["type"] == "note-location-leave"));
        // Account removed once empty.
        assert_eq!(hub.prune_locations(now), 0);
    }

    #[test]
    fn parse_note_location_trims_and_drops_blank() {
        assert_eq!(parse_note_location(&json!({ "note_uid": "  n-1  " })).as_deref(), Some("n-1"));
        assert_eq!(parse_note_location(&json!({ "note_uid": null })), None);
        assert_eq!(parse_note_location(&json!({ "note_uid": "   " })), None);
        assert_eq!(parse_note_location(&json!({})), None);
        assert_eq!(parse_note_location(&json!({ "note_uid": 42 })), None);
    }
}
