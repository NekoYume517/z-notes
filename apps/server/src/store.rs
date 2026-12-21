//! Persistence for the sync server.
//!
//! The store keeps two kinds of state:
//!
//! * **Documents** — for every `doc_id` the *merged* `yrs` state encoded as a
//!   v1 update. Replaying that blob into an empty [`DocRegistry`] reconstructs
//!   the document exactly, so the server only ever has to persist one row per
//!   document.
//! * **Shares** — anonymous access tokens. Only a SHA-256 hash of each token is
//!   stored; the plaintext token is returned exactly once when it is minted and
//!   never persisted or logged.
//!
//! # Backends
//!
//! `Store::open` dispatches on the database URL. `sqlite:` URLs (and plain file
//! paths, including `:memory:`) use the bundled SQLite engine. `postgres://`
//! URLs are rejected with a clear error: the `postgres` cargo feature is
//! reserved, and the schema/APIs here are written so a second backend can be
//! added without touching the HTTP or WebSocket layers. Sharing one SQL subset
//! (UPSERT, `INTEGER`/`BLOB`) keeps the migration list portable.
//!
//! # Migrations
//!
//! [`Store::open`] always runs [`Store::migrate`] before returning, so a fresh
//! database (and the Docker volume) is initialised on startup. Applied versions
//! are recorded in `schema_migrations`; re-running is a no-op.

use std::fmt;
use std::path::Path;
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use znotes_sync::collab::CommentRecord;

/// Current schema version (highest applied migration).
pub const SCHEMA_VERSION: i64 = 12;

/// Errors surfaced by the persistence layer.
#[derive(Debug, Error)]
pub enum StoreError {
    /// An embedded SQLite failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// The requested backend is not implemented in this build.
    #[error("unsupported database backend: {0}")]
    Unsupported(String),
    /// A stored row could not be interpreted.
    #[error("corrupt store data: {0}")]
    Corrupt(String),
    /// A uniqueness constraint was violated (e.g. duplicate account email).
    #[error("conflict: {0}")]
    Conflict(String),
    /// A blocking task panicked or was cancelled.
    #[error("store task failed: {0}")]
    Task(String),
}

/// What a share token is allowed to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Permission {
    /// Subscribe and read updates, but never write.
    Read,
    /// Full read/write access.
    Write,
}

impl Permission {
    /// Canonical storage / wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Permission::Read => "read",
            Permission::Write => "write",
        }
    }

    /// Parse a permission, rejecting anything outside the closed set.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read" => Some(Permission::Read),
            "write" => Some(Permission::Write),
            _ => None,
        }
    }

    /// Whether this permission allows sending CRDT updates.
    pub fn can_write(self) -> bool {
        matches!(self, Permission::Write)
    }
}

/// A share row as stored in the database.
///
/// The plaintext token is intentionally absent: it exists only in the mint
/// response. `Debug` redacts `token_hash` so a stray `{:?}` cannot leak it.
#[derive(Clone, PartialEq, Eq)]
pub struct ShareRecord {
    pub share_id: String,
    pub doc_id: String,
    pub token_hash: String,
    pub permission: Permission,
    pub expires_at: Option<i64>,
    pub revoked: bool,
    pub created_at: i64,
}

impl fmt::Debug for ShareRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ShareRecord")
            .field("share_id", &self.share_id)
            .field("doc_id", &self.doc_id)
            .field("token_hash", &"<redacted>")
            .field("permission", &self.permission)
            .field("expires_at", &self.expires_at)
            .field("revoked", &self.revoked)
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// Who wrote one stored comment (N89).
///
/// `key` is the server-internal session identity (account user id, share link
/// id plus display name, or the administrator identity). It is never part of a
/// broadcast or of [`CommentRecord`]; `author` is the name already shown to
/// peers and is only used as the fallback for rows predating the key column.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommentAuthor {
    pub author: String,
    pub key: Option<String>,
}

/// A share to insert (hash already computed by `share.rs`).
#[derive(Debug, Clone)]
pub struct NewShare {
    pub share_id: String,
    pub doc_id: String,
    pub token_hash: String,
    pub permission: Permission,
    pub expires_at: Option<i64>,
    pub created_at: i64,
}

/// One unauthenticated temporary single-document share. `Debug` redacts the
/// owner token hash. The matching link lives in `shares` (same `doc_id`) and is
/// deleted together with the temp row and the document on revoke / expiry.
#[derive(Clone, PartialEq, Eq)]
pub struct TempShareRecord {
    pub doc_id: String,
    pub share_id: String,
    pub owner_token_hash: String,
    pub permission: Permission,
    pub title: String,
    pub created_at: i64,
    pub expires_at: i64,
}

impl fmt::Debug for TempShareRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TempShareRecord")
            .field("doc_id", &self.doc_id)
            .field("share_id", &self.share_id)
            .field("owner_token_hash", &"<redacted>")
            .field("permission", &self.permission)
            .field("title", &self.title)
            .field("created_at", &self.created_at)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

/// Metadata for one stored encrypted vault snapshot. The envelope bytes are
/// deliberately absent: listing never hands them out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveSnapshotMeta {
    pub device_id: String,
    pub version: i64,
    /// Envelope size in bytes (`length(envelope)`).
    pub size: i64,
    pub created_at: i64,
}

/// A one-time wrapped-master-key envelope handed to a new device. `Debug`
/// redacts the envelope bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct KeyEnvelopeRecord {
    pub envelope_id: String,
    pub user_id: String,
    pub recipient_device_id: String,
    pub sender_device_id: String,
    pub envelope: Vec<u8>,
    pub created_at: i64,
}

impl fmt::Debug for KeyEnvelopeRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyEnvelopeRecord")
            .field("envelope_id", &self.envelope_id)
            .field("user_id", &self.user_id)
            .field("recipient_device_id", &self.recipient_device_id)
            .field("sender_device_id", &self.sender_device_id)
            .field("envelope", &format!("<{} bytes>", self.envelope.len()))
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// Unix seconds, clamped to `i64`.
pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_secs()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Unix milliseconds, clamped to `i64`.
fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// One stored version of a snapshot note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteVersionRecord {
    pub id: String,
    pub user_id: String,
    pub note_uid: String,
    pub markdown: String,
    pub author: String,
    pub device: String,
    /// Unix seconds.
    pub created_at: i64,
}

/// Metadata of a note's newest version (without its body) plus how many
/// versions the note currently has. Used by the realtime edit path so a
/// keystroke does not load full version bodies just to decide whether the
/// latest version can be merged in place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteVersionMeta {
    pub id: String,
    pub author: String,
    pub device: String,
    /// Unix seconds.
    pub created_at: i64,
    pub count: usize,
}

const MIGRATIONS: &[(i64, &str)] = &[
    (
        1,
        r#"
    CREATE TABLE IF NOT EXISTS documents (
        doc_id     TEXT PRIMARY KEY,
        update_v1  BLOB NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shares (
        share_id   TEXT PRIMARY KEY,
        doc_id     TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        expires_at INTEGER,
        revoked    INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS shares_by_doc ON shares (doc_id);
    "#,
    ),
    (
        2,
        r#"
    CREATE TABLE IF NOT EXISTS users (
        user_id       TEXT PRIMARY KEY,
        email         TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS devices (
        user_id        TEXT NOT NULL,
        device_id      TEXT NOT NULL,
        name           TEXT NOT NULL,
        platform       TEXT NOT NULL,
        ip_digest      TEXT,
        created_at     INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, device_id),
        FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        device_id  TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked    INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS sessions_by_device ON sessions (user_id, device_id);

    CREATE TABLE IF NOT EXISTS tokens (
        token_id   TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
        token_hash TEXT NOT NULL UNIQUE,
        issued_at  INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used       INTEGER NOT NULL DEFAULT 0,
        revoked    INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (session_id) REFERENCES sessions (session_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS tokens_by_session ON tokens (session_id);

    CREATE TABLE IF NOT EXISTS server_secrets (
        name  TEXT PRIMARY KEY,
        value BLOB NOT NULL
    );
    "#,
    ),
    (
        3,
        r#"
    -- Document ownership. Legacy rows (created through the administrator or a
    -- share) keep NULL and remain accessible; the first signed-in account to
    -- write an unowned document claims it, and any other account is refused.
    ALTER TABLE documents ADD COLUMN owner_id TEXT;

    CREATE INDEX IF NOT EXISTS documents_by_owner ON documents (owner_id);

    -- Encrypted whole-vault snapshots, one set of versions per user+device.
    -- The server stores the opaque envelope exactly as uploaded; it has no key.
    CREATE TABLE IF NOT EXISTS archive_snapshots (
        user_id    TEXT NOT NULL,
        device_id  TEXT NOT NULL,
        version    INTEGER NOT NULL,
        envelope   BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, device_id, version),
        FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS archive_snapshots_by_user
        ON archive_snapshots (user_id, device_id, version DESC);

    -- One-time wrapped-master-key envelopes addressed to a new device.
    CREATE TABLE IF NOT EXISTS key_envelopes (
        envelope_id         TEXT PRIMARY KEY,
        user_id             TEXT NOT NULL,
        recipient_device_id TEXT NOT NULL,
        sender_device_id    TEXT NOT NULL,
        envelope            BLOB NOT NULL,
        created_at          INTEGER NOT NULL,
        consumed_at         INTEGER,
        FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS key_envelopes_pending
        ON key_envelopes (user_id, recipient_device_id, consumed_at);
    "#,
    ),
    (
        4,
        r#"
    -- Comment threads (N87). Comments are not document CRDT entries: the server
    -- is their authority, so they live in their own table and are broadcast only
    -- after they were written. `deleted` is a tombstone so a reconnect snapshot
    -- can never resurrect a removed thread. The anchor bytes are opaque to the
    -- server; `section` is the paragraph label quoted in the panel.
    CREATE TABLE IF NOT EXISTS comments (
        doc_id        TEXT NOT NULL,
        id            TEXT NOT NULL,
        parent_id     TEXT,
        anchor        BLOB NOT NULL,
        section       TEXT NOT NULL,
        author        TEXT NOT NULL,
        body          TEXT NOT NULL,
        resolved      INTEGER NOT NULL DEFAULT 0,
        deleted       INTEGER NOT NULL DEFAULT 0,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (doc_id, id)
    );

    CREATE INDEX IF NOT EXISTS comments_by_doc
        ON comments (doc_id, created_at_ms, id);
    CREATE INDEX IF NOT EXISTS comments_by_parent
        ON comments (doc_id, parent_id);
    "#,
    ),
    (
        5,
        r#"
    -- Comment authorship key (N89). Only the author may resolve or delete a
    -- comment, so each row remembers *which session* wrote it in a form that
    -- survives reconnecting: the account's user id, the share link id plus the
    -- guest's display name, or the administrator identity. The key is
    -- server-internal: it is never broadcast with a comment and is not part of
    -- the `CommentRecord` protocol type.
    --
    -- The column is nullable because rows written before N89 have no key; the
    -- collaboration layer then falls back to comparing the stored `author`
    -- name with the sending session's own name (the only identity those rows
    -- carry).
    ALTER TABLE comments ADD COLUMN author_key TEXT;
    "#,
    ),
    (
        6,
        r#"
    -- Account-level whole-vault snapshots (plaintext JSON, one per account).
    -- `version` advances on every accepted write and is the compare-and-set
    -- token used by the realtime vault socket; the snapshot JSON itself is
    -- opaque to SQLite and only interpreted by the vault module.
    CREATE TABLE IF NOT EXISTS vault_snapshots (
        user_id    TEXT PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
        version    INTEGER NOT NULL,
        snapshot   TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );

    -- Stable web-editor ids for snapshot nodes. Note uids map to globally
    -- unique positive ids (the `note-<id>` document name); folders map to
    -- negative ids so both share one id space without colliding with root 0.
    CREATE TABLE IF NOT EXISTS vault_node_ids (
        user_id TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
        node_uid TEXT NOT NULL,
        node_id INTEGER NOT NULL UNIQUE,
        PRIMARY KEY (user_id, node_uid)
    );

    CREATE INDEX IF NOT EXISTS vault_node_ids_by_user
        ON vault_node_ids (user_id, node_id);
    "#,
    ),
    (
        7,
        r#"
    -- Note revision history (one row per saved version of a snapshot note).
    -- `created_at` is Unix seconds; consecutive edits by the same author and
    -- device within the merge window collapse into one row. Rows are pruned to
    -- the most recent versions per (user_id, note_uid).
    CREATE TABLE IF NOT EXISTS note_versions (
        id         TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        note_uid   TEXT NOT NULL,
        markdown   TEXT NOT NULL,
        author     TEXT NOT NULL,
        device     TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users (user_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS note_versions_by_note
        ON note_versions (user_id, note_uid, created_at DESC);
    "#,
    ),
    (
        8,
        r#"
    -- Unauthenticated temporary single-document shares. One row per temporary
    -- document (`temp-<hex>`); the link share row lives in `shares` and the
    -- document bytes in `documents`. Revoking or expiring deletes all three.
    CREATE TABLE IF NOT EXISTS temp_shares (
        doc_id           TEXT PRIMARY KEY,
        share_id         TEXT NOT NULL,
        owner_token_hash TEXT NOT NULL,
        permission       TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        title            TEXT NOT NULL DEFAULT '',
        created_at       INTEGER NOT NULL,
        expires_at       INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS temp_shares_by_expiry ON temp_shares (expires_at);
    "#,
    ),
    (
        9,
        r#"
    -- Server-side AI usage accounting: one row per provider model request,
    -- scoped to the account that made it (the browser AI proxy and its usage
    -- settings page read only their own rows). Never synced to devices.
    CREATE TABLE IF NOT EXISTS ai_usage (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id           TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
        created_at_ms     INTEGER NOT NULL,
        provider          TEXT NOT NULL,
        model             TEXT NOT NULL,
        request_kind      TEXT NOT NULL DEFAULT 'chat',
        session_id        TEXT,
        prompt_tokens     INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens      INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS ai_usage_by_user_time
        ON ai_usage (user_id, created_at_ms);
    "#,
    ),
    (
        10,
        r#"
    -- Account-scoped attachment bytes uploaded by desktop clients. The bytes
    -- live once per content hash (BLAKE3) in `vault_attachment_blobs`; a row
    -- in `vault_attachments` maps the `assets/<name>` reference used in
    -- Markdown to that blob for one account. `note_uid` records the snapshot
    -- note the reference came from so the web workspace can recover sizes and
    -- share links can stay scoped to the shared note.
    CREATE TABLE IF NOT EXISTS vault_attachment_blobs (
        hash       TEXT PRIMARY KEY,
        data       BLOB NOT NULL,
        size       INTEGER NOT NULL,
        created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vault_attachments (
        user_id    TEXT NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
        name       TEXT NOT NULL,
        hash       TEXT NOT NULL,
        mime       TEXT,
        size       INTEGER NOT NULL,
        note_uid   TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, name)
    );

    CREATE INDEX IF NOT EXISTS vault_attachments_by_note
        ON vault_attachments (user_id, note_uid);
    "#,
    ),
    (
        11,
        r#"
    -- Global content-addressed attachment blobs (migration 11).
    --
    -- The blob payload is stored ONCE per `(hash, size)` across the whole
    -- server — every account, note and upload shares the same row — while
    -- `vault_attachments` keeps the per-account (user_id, name) references
    -- that decide who may read which bytes. The old table was keyed by `hash`
    -- alone; rebuilding it with the composite key keeps global BLAKE3
    -- de-duplication explicit and adds `last_referenced_at` so unreferenced
    -- payloads can be garbage-collected after the retention window.
    CREATE TABLE vault_attachment_blobs_v11 (
        hash               TEXT NOT NULL,
        size               INTEGER NOT NULL,
        data               BLOB NOT NULL,
        created_at         INTEGER NOT NULL,
        last_referenced_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (hash, size)
    );

    INSERT INTO vault_attachment_blobs_v11 (hash, size, data, created_at, last_referenced_at)
    SELECT hash, size, data, created_at, created_at FROM vault_attachment_blobs;

    DROP TABLE vault_attachment_blobs;
    ALTER TABLE vault_attachment_blobs_v11 RENAME TO vault_attachment_blobs;

    ALTER TABLE vault_attachments ADD COLUMN referenced INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE vault_attachments ADD COLUMN last_referenced_at INTEGER NOT NULL DEFAULT 0;
    UPDATE vault_attachments SET last_referenced_at = updated_at;
    "#,
    ),
    (
        12,
        r#"
    -- Admin panel, first-deployment setup, registration modes, SMTP settings,
    -- invites, email verification codes, traffic / sync metrics and audit log.

    -- Accounts gain a role ('admin' | 'user'), a disabled flag and a
    -- last-active stamp (updated on login / refresh / device activity).
    ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';
    ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN last_active_at INTEGER NOT NULL DEFAULT 0;
    UPDATE users SET last_active_at = COALESCE(
        (SELECT MAX(d.last_active_at) FROM devices d WHERE d.user_id = users.user_id),
        created_at
    );
    -- Existing deployments (users predating the admin role) keep one admin:
    -- the oldest account is promoted so the admin panel is reachable.
    UPDATE users SET role = 'admin'
    WHERE user_id = (SELECT user_id FROM users ORDER BY created_at ASC, user_id ASC LIMIT 1);

    -- Runtime server settings (registration_mode, smtp_config JSON, …).
    CREATE TABLE IF NOT EXISTS server_settings (
        name       TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );

    -- Invite codes for registration mode = invite. max_uses = 0 is unlimited.
    CREATE TABLE IF NOT EXISTS invites (
        code       TEXT PRIMARY KEY,
        created_by TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        max_uses   INTEGER NOT NULL DEFAULT 1,
        uses       INTEGER NOT NULL DEFAULT 0,
        revoked    INTEGER NOT NULL DEFAULT 0,
        note       TEXT NOT NULL DEFAULT ''
    );

    -- Pending registration email verification codes (hashed, TTL + attempts).
    CREATE TABLE IF NOT EXISTS email_codes (
        email        TEXT PRIMARY KEY,
        code_hash    TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        expires_at   INTEGER NOT NULL,
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_sent_at INTEGER NOT NULL
    );

    -- Persistent daily / hourly traffic and sync counters (UTC buckets).
    CREATE TABLE IF NOT EXISTS traffic_daily (
        day            TEXT PRIMARY KEY,
        upload_bytes   INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        requests       INTEGER NOT NULL DEFAULT 0,
        errors         INTEGER NOT NULL DEFAULT 0,
        sync_ops       INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS traffic_hourly (
        hour           TEXT PRIMARY KEY,
        upload_bytes   INTEGER NOT NULL DEFAULT 0,
        download_bytes INTEGER NOT NULL DEFAULT 0,
        requests       INTEGER NOT NULL DEFAULT 0,
        errors         INTEGER NOT NULL DEFAULT 0,
        sync_ops       INTEGER NOT NULL DEFAULT 0
    );

    -- Recent activity / audit events (logins, registrations, note writes,
    -- admin actions, failed logins). Pruned to the newest 2000 rows.
    CREATE TABLE IF NOT EXISTS activity (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        kind       TEXT NOT NULL,
        actor      TEXT NOT NULL DEFAULT '',
        user_id    TEXT,
        detail     TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS activity_by_time ON activity (created_at DESC, id DESC);

    -- Persisted system monitoring samples (kept 24h; memory ring keeps 1h).
    CREATE TABLE IF NOT EXISTS system_samples (
        id                     INTEGER PRIMARY KEY AUTOINCREMENT,
        sampled_at             INTEGER NOT NULL,
        cpu_percent            REAL NOT NULL DEFAULT 0,
        process_cpu_percent    REAL NOT NULL DEFAULT 0,
        process_rss_bytes      INTEGER NOT NULL DEFAULT 0,
        system_mem_used_bytes  INTEGER NOT NULL DEFAULT 0,
        system_mem_total_bytes INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS system_samples_by_time ON system_samples (sampled_at);
    "#,
    ),
];

/// Metadata for one account attachment (no bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultAttachmentMeta {
    pub name: String,
    /// BLAKE3 content hash (lowercase hex), matching the desktop vault hash.
    pub hash: String,
    pub mime: Option<String>,
    pub size: i64,
    pub note_uid: Option<String>,
    pub created_at: i64,
}

/// Input for [`Store::put_vault_attachment`].
#[derive(Debug, Clone, Copy)]
pub struct NewVaultAttachment<'a> {
    pub user_id: &'a str,
    pub name: &'a str,
    pub hash: &'a str,
    pub mime: Option<&'a str>,
    pub size: i64,
    pub note_uid: Option<&'a str>,
    pub data: &'a [u8],
}

/// One attachment reference row with its retention state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultAttachmentReference {
    pub user_id: String,
    pub name: String,
    pub hash: String,
    pub size: i64,
    pub note_uid: Option<String>,
    /// Whether the latest reconciliation found a live note/share reference.
    pub referenced: bool,
    /// Unix seconds when the row was last known referenced (or when it first
    /// became unreferenced — the start of its retention grace window).
    pub last_referenced_at: i64,
}

/// Counts returned by [`Store::cleanup_vault_attachments`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AttachmentCleanupReport {
    pub removed_attachments: usize,
    pub removed_blobs: usize,
}

/// One account attachment including its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultAttachmentRecord {
    pub name: String,
    pub hash: String,
    pub mime: Option<String>,
    pub size: i64,
    pub note_uid: Option<String>,
    pub data: Vec<u8>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One recorded server-side AI model request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiUsageRecord {
    /// Unix milliseconds when the request finished.
    pub created_at_ms: i64,
    /// Provider id (`deepseek` / `custom`).
    pub provider: String,
    /// Model id reported by the response (or the configured model).
    pub model: String,
    /// Request category (`chat`, `tool-loop`, …).
    pub request_kind: String,
    /// Conversation / turn identifier, for grouping.
    pub session_id: Option<String>,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

/// SQLite-backed store. Cloneable handle over one shared connection.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    /// In-process traffic / sync counters and system sampler state (owned by
    /// the store so each server instance / test has its own metrics).
    metrics: Arc<crate::metrics::Metrics>,
    /// `get_share` call counter. Test builds only: the read path's liveness
    /// cache must be provably avoiding the database, not just avoiding an
    /// obvious code path.
    #[cfg(test)]
    share_lookups: Arc<AtomicU64>,
}

impl fmt::Debug for Store {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Store").finish_non_exhaustive()
    }
}

impl Store {
    /// Open a store from a URL-ish string.
    ///
    /// Accepted forms: `sqlite://<path>`, a plain file path, or `:memory:`.
    /// `postgres://` / `postgresql://` are reserved and rejected explicitly.
    pub fn open(database_url: &str) -> Result<Self, StoreError> {
        if database_url.starts_with("postgres://") || database_url.starts_with("postgresql://") {
            #[cfg(feature = "postgres")]
            {
                return Err(StoreError::Unsupported(
                    "the `postgres` feature is reserved but the Postgres backend is not \
                     implemented yet; use a sqlite database path"
                        .into(),
                ));
            }
            #[cfg(not(feature = "postgres"))]
            {
                return Err(StoreError::Unsupported(
                    "postgres databases require the `postgres` cargo feature (reserved, not \
                     implemented yet); use a sqlite database path for now"
                        .into(),
                ));
            }
        }
        let path = database_url.strip_prefix("sqlite://").unwrap_or(database_url);
        Self::open_sqlite(path)
    }

    /// Open (and migrate) a SQLite database. `:memory:` is accepted.
    pub fn open_sqlite(path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let path = path.as_ref();
        if path != Path::new(":memory:") {
            if let Some(parent) = path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        StoreError::Unsupported(format!(
                            "cannot create database directory {}: {e}",
                            parent.display()
                        ))
                    })?;
                }
            }
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        // WAL is a no-op (and returns "memory") for in-memory databases.
        let _ = conn.query_row("PRAGMA journal_mode = WAL", [], |row| row.get::<_, String>(0));
        conn.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        let store = Self {
            conn: Arc::new(Mutex::new(conn)),
            metrics: Arc::new(crate::metrics::Metrics::new()),
            #[cfg(test)]
            share_lookups: Arc::new(AtomicU64::new(0)),
        };
        store.migrate()?;
        store.ensure_server_salt()?;
        Ok(store)
    }

    /// Open an in-memory database (tests).
    pub fn open_in_memory() -> Result<Self, StoreError> {
        Self::open_sqlite(":memory:")
    }

    /// Lock the shared SQLite connection. Exposed crate-wide so feature
    /// modules (admin panel, metrics) can run their own statements without
    /// duplicating accessors in this file.
    pub(crate) fn conn(&self) -> MutexGuard<'_, Connection> {
        // A panic while holding the connection mutex does not corrupt the data
        // model (SQLite rolls back), so recover instead of panicking handlers.
        self.conn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Shared metrics handle for this store / server instance.
    pub fn metrics(&self) -> Arc<crate::metrics::Metrics> {
        Arc::clone(&self.metrics)
    }

    /// Apply pending schema migrations. Idempotent.
    pub fn migrate(&self) -> Result<i64, StoreError> {
        let mut conn = self.conn();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                 version    INTEGER PRIMARY KEY,
                 applied_at INTEGER NOT NULL
             );",
        )?;
        let mut current: i64 = conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;
        for (version, sql) in MIGRATIONS {
            if *version <= current {
                continue;
            }
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.execute(
                "INSERT INTO schema_migrations (version, applied_at) VALUES (?1, ?2)",
                params![version, now_unix()],
            )?;
            tx.commit()?;
            current = *version;
        }
        Ok(current)
    }

    /// Highest applied schema version.
    pub fn schema_version(&self) -> Result<i64, StoreError> {
        let conn = self.conn();
        Ok(conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?)
    }

    /// `SELECT 1` — used by `/healthz`.
    pub fn ping(&self) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.query_row("SELECT 1", [], |row| row.get::<_, i64>(0))?;
        Ok(())
    }

    /// Persist the merged state of a document without changing its owner.
    ///
    /// Administrator and share-token writes use this form: they are authorised
    /// by their own credential rather than by document ownership. Account writes
    /// go through [`Store::save_doc_owned`], which enforces ownership.
    pub fn save_doc(&self, doc_id: &str, update_v1: &[u8]) -> Result<(), StoreError> {
        let _ = self.save_doc_owned(None, doc_id, update_v1)?;
        Ok(())
    }

    /// Persist the merged state of a document, enforcing ownership.
    ///
    /// * `owner_id = Some(user)` inserts the row with that owner, or updates it
    ///   only when the existing row is unowned or owned by the same user.
    /// * `owner_id = None` (administrator / share) updates any row and never
    ///   changes the stored owner.
    ///
    /// Returns `false` when the row is owned by a different user, in which case
    /// nothing was written. The check is done inside the upsert itself, so two
    /// concurrent writers cannot both believe they own a fresh document.
    pub fn save_doc_owned(
        &self,
        owner_id: Option<&str>,
        doc_id: &str,
        update_v1: &[u8],
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "INSERT INTO documents (doc_id, update_v1, updated_at, owner_id)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(doc_id) DO UPDATE SET
                 update_v1 = excluded.update_v1,
                 updated_at = excluded.updated_at,
                 owner_id = COALESCE(documents.owner_id, excluded.owner_id)
             WHERE documents.owner_id IS NULL
                OR excluded.owner_id IS NULL
                OR documents.owner_id = excluded.owner_id",
            params![doc_id, update_v1, now_unix(), owner_id],
        )?;
        Ok(changed > 0)
    }

    /// The account that owns `doc_id`, if any.
    ///
    /// `None` means either the document does not exist yet or it is a legacy
    /// unowned row created by the administrator / a share; both are accessible
    /// to a signed-in account (which claims an absent row on its first write).
    pub fn doc_owner(&self, doc_id: &str) -> Result<Option<String>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT owner_id FROM documents WHERE doc_id = ?1",
                params![doc_id],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten())
    }

    /// Load one document's merged state, if present.
    pub fn load_doc(&self, doc_id: &str) -> Result<Option<Vec<u8>>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT update_v1 FROM documents WHERE doc_id = ?1",
                params![doc_id],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?)
    }

    /// Highest numeric id among the stored `note-<id>` documents (0 if none).
    ///
    /// Browser note ids are allocated above this, so a second account's new note
    /// never collides with a `note-<id>` document another account already owns.
    /// Non-numeric suffixes cast to 0 and are ignored by the `MAX`.
    pub fn max_note_id(&self) -> Result<u64, StoreError> {
        let conn = self.conn();
        let max: i64 = conn.query_row(
            "SELECT COALESCE(MAX(CAST(SUBSTR(doc_id, 6) AS INTEGER)), 0)
             FROM documents WHERE doc_id LIKE 'note-%'",
            [],
            |row| row.get(0),
        )?;
        Ok(u64::try_from(max).unwrap_or(0))
    }

    // ---- account vault snapshots ------------------------------------------

    /// Stored vault snapshot `(version, snapshot_json, updated_at)` for one
    /// account, or `None` when the account has never uploaded one.
    pub fn get_vault_snapshot(
        &self,
        user_id: &str,
    ) -> Result<Option<(i64, String, i64)>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT version, snapshot, updated_at FROM vault_snapshots WHERE user_id = ?1",
                params![user_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?)
    }

    /// Atomically replace an account's snapshot and bump its version.
    ///
    /// Returns `(old_version, new_version)`. The compare is done inside the
    /// transaction; callers that need optimistic concurrency check
    /// `old_version` against the version they read.
    pub fn put_vault_snapshot(
        &self,
        user_id: &str,
        snapshot: &str,
    ) -> Result<(i64, i64), StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let old: i64 = tx
            .query_row(
                "SELECT version FROM vault_snapshots WHERE user_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        let new = old.saturating_add(1);
        tx.execute(
            "INSERT INTO vault_snapshots (user_id, version, snapshot, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(user_id) DO UPDATE SET
                 version = excluded.version,
                 snapshot = excluded.snapshot,
                 updated_at = excluded.updated_at",
            params![user_id, new, snapshot, now_unix()],
        )?;
        tx.commit()?;
        drop(conn);
        self.after_vault_snapshot_write(user_id);
        Ok((old, new))
    }

    /// Shared bookkeeping after an accepted snapshot write: count the sync
    /// operation for the admin dashboard and append a throttled `note_write`
    /// activity row for the account.
    fn after_vault_snapshot_write(&self, user_id: &str) {
        self.metrics.record_sync();
        if self.metrics.note_activity_due(user_id) {
            crate::metrics::record_activity(self, "note_write", "", Some(user_id), "同步保存笔记");
        }
    }

    /// Compare-and-set write: only stores when `expected_version` matches the
    /// current version (0 means "must not exist yet"). Returns the new version
    /// or `None` when the current version differs.
    pub fn compare_and_put_vault_snapshot(
        &self,
        user_id: &str,
        expected_version: i64,
        snapshot: &str,
    ) -> Result<Option<i64>, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let current: i64 = tx
            .query_row(
                "SELECT version FROM vault_snapshots WHERE user_id = ?1",
                params![user_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);
        if current != expected_version {
            return Ok(None);
        }
        let new = current.saturating_add(1);
        tx.execute(
            "INSERT INTO vault_snapshots (user_id, version, snapshot, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(user_id) DO UPDATE SET
                 version = excluded.version,
                 snapshot = excluded.snapshot,
                 updated_at = excluded.updated_at",
            params![user_id, new, snapshot, now_unix()],
        )?;
        tx.commit()?;
        drop(conn);
        self.after_vault_snapshot_write(user_id);
        Ok(Some(new))
    }

    /// Persistent uid → web-editor id mapping for one account. Global note ids
    /// live above this value so a new id never collides with any `note-<id>`
    /// document the server already stores.
    pub fn max_vault_note_id(&self) -> Result<u64, StoreError> {
        let conn = self.conn();
        let max: i64 = conn.query_row(
            "SELECT COALESCE(MAX(node_id), 0) FROM vault_node_ids WHERE node_id > 0",
            [],
            |row| row.get(0),
        )?;
        Ok(u64::try_from(max).unwrap_or(0))
    }

    /// All uid → id mappings for one account.
    pub fn vault_node_ids(&self, user_id: &str) -> Result<Vec<(String, i64)>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT node_uid, node_id FROM vault_node_ids WHERE user_id = ?1 ORDER BY node_id ASC",
        )?;
        let rows = stmt.query_map(params![user_id], |row| Ok((row.get(0)?, row.get(1)?)))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /* ------------------------------ AI usage ------------------------------ */

    /// Record one completed provider model request for `user_id`.
    pub fn record_ai_usage(
        &self,
        user_id: &str,
        record: &AiUsageRecord,
    ) -> Result<(), StoreError> {
        let total = if record.total_tokens == 0 {
            record.prompt_tokens.saturating_add(record.completion_tokens)
        } else {
            record.total_tokens
        };
        let conn = self.conn();
        conn.execute(
            "INSERT INTO ai_usage \
             (user_id, created_at_ms, provider, model, request_kind, session_id, prompt_tokens, completion_tokens, total_tokens) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                user_id,
                record.created_at_ms,
                record.provider,
                record.model,
                if record.request_kind.trim().is_empty() {
                    "chat"
                } else {
                    record.request_kind.trim()
                },
                record.session_id,
                record.prompt_tokens as i64,
                record.completion_tokens as i64,
                total as i64,
            ],
        )?;
        Ok(())
    }

    /// Every AI usage row of `user_id` at or after `since_ms`, oldest first.
    /// Rows of other accounts are never returned.
    pub fn ai_usage_since(
        &self,
        user_id: &str,
        since_ms: i64,
    ) -> Result<Vec<AiUsageRecord>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT created_at_ms, provider, model, request_kind, session_id, \
                    prompt_tokens, completion_tokens, total_tokens \
             FROM ai_usage WHERE user_id = ?1 AND created_at_ms >= ?2 \
             ORDER BY created_at_ms ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![user_id, since_ms], |row| {
            Ok(AiUsageRecord {
                created_at_ms: row.get(0)?,
                provider: row.get(1)?,
                model: row.get(2)?,
                request_kind: row.get(3)?,
                session_id: row.get(4)?,
                prompt_tokens: row.get::<_, i64>(5)?.max(0) as u64,
                completion_tokens: row.get::<_, i64>(6)?.max(0) as u64,
                total_tokens: row.get::<_, i64>(7)?.max(0) as u64,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Look up (or assign) the stable web-editor id of a snapshot node uid.
    ///
    /// Folders use negative ids (allocated below the lowest existing negative
    /// id) and notes use positive ids above both this table's maximum and
    /// [`Store::max_note_id`], so the mapping is deterministic across requests
    /// and never collides with an existing `note-<id>` document.
    pub fn resolve_vault_node_id(
        &self,
        user_id: &str,
        node_uid: &str,
        is_folder: bool,
    ) -> Result<i64, StoreError> {
        let conn = self.conn();
        if let Some(existing) = conn
            .query_row(
                "SELECT node_id FROM vault_node_ids WHERE user_id = ?1 AND node_uid = ?2",
                params![user_id, node_uid],
                |row| row.get::<_, i64>(0),
            )
            .optional()?
        {
            return Ok(existing);
        }
        let id: i64 = if is_folder {
            let min: i64 = conn.query_row(
                "SELECT COALESCE(MIN(node_id), 0) FROM vault_node_ids WHERE node_id < 0",
                [],
                |row| row.get(0),
            )?;
            min.saturating_sub(1).min(-1)
        } else {
            let local: i64 = conn.query_row(
                "SELECT COALESCE(MAX(node_id), 0) FROM vault_node_ids WHERE node_id > 0",
                [],
                |row| row.get(0),
            )?;
            let docs: i64 = conn.query_row(
                "SELECT COALESCE(MAX(CAST(SUBSTR(doc_id, 6) AS INTEGER)), 0)
                 FROM documents WHERE doc_id LIKE 'note-%'",
                [],
                |row| row.get(0),
            )?;
            local.max(docs).saturating_add(1).max(1)
        };
        conn.execute(
            "INSERT INTO vault_node_ids (user_id, node_uid, node_id) VALUES (?1, ?2, ?3)",
            params![user_id, node_uid, id],
        )?;
        Ok(id)
    }

    /// The uid mapped to a web-editor id, if any.
    pub fn vault_uid_for_id(&self, user_id: &str, node_id: i64) -> Result<Option<String>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT node_uid FROM vault_node_ids WHERE user_id = ?1 AND node_id = ?2",
                params![user_id, node_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?)
    }

    /// Reserve a specific positive id for `node_uid` (used when adopting an
    /// existing `note-<id>` document into the snapshot). Returns `Ok(false)`
    /// when the id already belongs to a different uid of this account or uid
    /// already has a different id.
    pub fn bind_vault_node_id(
        &self,
        user_id: &str,
        node_uid: &str,
        node_id: i64,
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let existing_uid: Option<i64> = conn
            .query_row(
                "SELECT node_id FROM vault_node_ids WHERE user_id = ?1 AND node_uid = ?2",
                params![user_id, node_uid],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(existing) = existing_uid {
            return Ok(existing == node_id);
        }
        let taken: Option<String> = conn
            .query_row(
                "SELECT node_uid FROM vault_node_ids WHERE user_id = ?1 AND node_id = ?2",
                params![user_id, node_id],
                |row| row.get(0),
            )
            .optional()?;
        if taken.is_some() {
            return Ok(false);
        }
        conn.execute(
            "INSERT INTO vault_node_ids (user_id, node_uid, node_id) VALUES (?1, ?2, ?3)",
            params![user_id, node_uid, node_id],
        )?;
        Ok(true)
    }

    // ---- note revision history --------------------------------------------

    /// Insert a new version row for one note. The id is
    /// `v-<unix_millis>-<4 hex>` and is guaranteed unique by probing the
    /// primary key before inserting. `created_at` is Unix seconds.
    #[allow(clippy::too_many_arguments)]
    pub fn insert_note_version(
        &self,
        user_id: &str,
        note_uid: &str,
        markdown: &str,
        author: &str,
        device: &str,
        created_at: i64,
    ) -> Result<NoteVersionRecord, StoreError> {
        let conn = self.conn();
        for _ in 0..32u32 {
            let millis = now_millis();
            let mut rnd = [0u8; 2];
            if getrandom::fill(&mut rnd).is_err() {
                rnd = [(millis & 0xff) as u8, ((millis >> 8) & 0xff) as u8];
            }
            let id = format!("v-{millis}-{}", hex::encode(rnd));
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM note_versions WHERE id = ?1",
                    params![&id],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_some() {
                continue;
            }
            conn.execute(
                "INSERT INTO note_versions
                     (id, user_id, note_uid, markdown, author, device, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, user_id, note_uid, markdown, author, device, created_at],
            )?;
            return Ok(NoteVersionRecord {
                id,
                user_id: user_id.to_string(),
                note_uid: note_uid.to_string(),
                markdown: markdown.to_string(),
                author: author.to_string(),
                device: device.to_string(),
                created_at,
            });
        }
        Err(StoreError::Conflict(
            "could not allocate a unique note version id".into(),
        ))
    }

    /// Replace the body and timestamp of an existing version row (used when
    /// consecutive edits by the same author/device merge into one version).
    pub fn update_note_version(
        &self,
        user_id: &str,
        note_uid: &str,
        version_id: &str,
        markdown: &str,
        created_at: i64,
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE note_versions SET markdown = ?4, created_at = ?5
             WHERE id = ?1 AND user_id = ?2 AND note_uid = ?3",
            params![version_id, user_id, note_uid, markdown, created_at],
        )?;
        Ok(changed > 0)
    }

    /// The most recent version of one note, if any.
    pub fn latest_note_version(
        &self,
        user_id: &str,
        note_uid: &str,
    ) -> Result<Option<NoteVersionRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT id, user_id, note_uid, markdown, author, device, created_at
                 FROM note_versions
                 WHERE user_id = ?1 AND note_uid = ?2
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 1",
                params![user_id, note_uid],
                row_to_note_version,
            )
            .optional()?)
    }

    /// Newest version metadata of one note and the note's total version
    /// count, in one query (no `markdown` body is read or allocated).
    pub fn latest_note_version_meta(
        &self,
        user_id: &str,
        note_uid: &str,
    ) -> Result<Option<NoteVersionMeta>, StoreError> {
        let conn = self.conn();
        let row: Option<(String, String, String, i64, i64)> = conn
            .query_row(
                "SELECT id, author, device, created_at,
                        (SELECT COUNT(*) FROM note_versions
                         WHERE user_id = ?1 AND note_uid = ?2)
                 FROM note_versions
                 WHERE user_id = ?1 AND note_uid = ?2
                 ORDER BY created_at DESC, rowid DESC
                 LIMIT 1",
                params![user_id, note_uid],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?;
        Ok(row.map(|(id, author, device, created_at, count)| NoteVersionMeta {
            id,
            author,
            device,
            created_at,
            count: usize::try_from(count.max(0)).unwrap_or(0),
        }))
    }

    /// Versions of one note, newest first, up to `limit` rows.
    pub fn list_note_versions(
        &self,
        user_id: &str,
        note_uid: &str,
        limit: usize,
    ) -> Result<Vec<NoteVersionRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT id, user_id, note_uid, markdown, author, device, created_at
             FROM note_versions
             WHERE user_id = ?1 AND note_uid = ?2
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![user_id, note_uid, limit as i64],
            row_to_note_version,
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// One version row, scoped to its owning account and note.
    pub fn get_note_version(
        &self,
        user_id: &str,
        note_uid: &str,
        version_id: &str,
    ) -> Result<Option<NoteVersionRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT id, user_id, note_uid, markdown, author, device, created_at
                 FROM note_versions
                 WHERE id = ?1 AND user_id = ?2 AND note_uid = ?3",
                params![version_id, user_id, note_uid],
                row_to_note_version,
            )
            .optional()?)
    }

    /// Keep only the newest `keep` versions of one note; returns how many rows
    /// were deleted.
    pub fn prune_note_versions(
        &self,
        user_id: &str,
        note_uid: &str,
        keep: usize,
    ) -> Result<usize, StoreError> {
        let keep = keep.max(1);
        let conn = self.conn();
        let changed = conn.execute(
            "DELETE FROM note_versions
             WHERE user_id = ?1 AND note_uid = ?2
               AND id NOT IN (
                   SELECT id FROM note_versions
                   WHERE user_id = ?1 AND note_uid = ?2
                   ORDER BY created_at DESC, rowid DESC
                   LIMIT ?3
               )",
            params![user_id, note_uid, keep as i64],
        )?;
        Ok(changed)
    }

    // ---- comments (N87) ---------------------------------------------------

    /// Insert one comment row unless `(doc_id, id)` already exists.
    ///
    /// Returns `true` when a new row was written. A replay with the same id
    /// (a duplicated frame) is a no-op, which keeps the channel idempotent
    /// without an acknowledgement protocol: the canonical broadcast follows
    /// either way.
    ///
    /// `author_key` is the server-internal identity of the writing session
    /// (N89). It is never broadcast; only a legacy row (written before
    /// migration 5) is stored with `None`, so the collaboration layer falls
    /// back to the author name for it.
    pub fn insert_comment(
        &self,
        doc_id: &str,
        record: &CommentRecord,
        author_key: Option<&str>,
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "INSERT INTO comments
                 (doc_id, id, parent_id, anchor, section, author, body,
                  resolved, deleted, created_at_ms, updated_at_ms, author_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(doc_id, id) DO NOTHING",
            params![
                doc_id,
                record.id,
                record.parent_id,
                record.anchor,
                record.section,
                record.author,
                record.body,
                record.resolved as i64,
                record.deleted as i64,
                to_millis(record.created_at_ms),
                to_millis(record.updated_at_ms),
                author_key,
            ],
        )?;
        Ok(changed > 0)
    }

    /// The authorship identity of one stored comment, tombstones included.
    ///
    /// `None` means there is no such row. `key` is the server-internal identity
    /// column (N89) and stays `None` for rows written before migration 5; the
    /// caller then falls back to matching `author` against the session name.
    pub fn comment_author(
        &self,
        doc_id: &str,
        id: &str,
    ) -> Result<Option<CommentAuthor>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT author, author_key FROM comments
                 WHERE doc_id = ?1 AND id = ?2",
                params![doc_id, id],
                |row| {
                    Ok(CommentAuthor {
                        author: row.get(0)?,
                        key: row.get(1)?,
                    })
                },
            )
            .optional()?)
    }

    /// One stored comment, including a tombstone (`deleted = 1`).
    pub fn get_comment(
        &self,
        doc_id: &str,
        id: &str,
    ) -> Result<Option<CommentRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT id, parent_id, anchor, section, author, body,
                        resolved, deleted, created_at_ms, updated_at_ms
                 FROM comments WHERE doc_id = ?1 AND id = ?2",
                params![doc_id, id],
                row_to_comment,
            )
            .optional()?)
    }

    /// Every *visible* comment of one document, oldest first.
    ///
    /// Tomstones are excluded: they exist so a snapshot cannot resurrect a
    /// deleted thread, not so they are rendered.
    pub fn list_comments(&self, doc_id: &str) -> Result<Vec<CommentRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT id, parent_id, anchor, section, author, body,
                    resolved, deleted, created_at_ms, updated_at_ms
             FROM comments
             WHERE doc_id = ?1 AND deleted = 0
             ORDER BY created_at_ms ASC, id ASC",
        )?;
        let rows = statement.query_map(params![doc_id], row_to_comment)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Set a comment's resolution state; returns the updated row.
    ///
    /// `None` means there is no such (or only a deleted) comment for this
    /// document, which the caller reports as a rejected operation.
    pub fn set_comment_resolved(
        &self,
        doc_id: &str,
        id: &str,
        resolved: bool,
        now_ms: u64,
    ) -> Result<Option<CommentRecord>, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE comments SET resolved = ?3, updated_at_ms = ?4
             WHERE doc_id = ?1 AND id = ?2 AND deleted = 0",
            params![doc_id, id, resolved as i64, to_millis(now_ms)],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        drop(conn);
        self.get_comment(doc_id, id)
    }

    /// Soft-delete a comment. The row stays so the deletion is durable and a
    /// later snapshot cannot bring the thread back.
    pub fn delete_comment(
        &self,
        doc_id: &str,
        id: &str,
        now_ms: u64,
    ) -> Result<Option<CommentRecord>, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE comments SET deleted = 1, updated_at_ms = ?3
             WHERE doc_id = ?1 AND id = ?2",
            params![doc_id, id, to_millis(now_ms)],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        drop(conn);
        self.get_comment(doc_id, id)
    }

    // ---- encrypted archives (N69) -----------------------------------------

    /// Append one opaque encrypted vault snapshot for `user_id`/`device_id`.
    ///
    /// The version is allocated inside the transaction (`MAX + 1`), so two
    /// concurrent uploads for the same device cannot collide. Only the most
    /// recent `retain` versions of that device are kept; older rows are deleted
    /// in the same transaction. The server never inspects `envelope`.
    pub fn insert_archive_snapshot(
        &self,
        user_id: &str,
        device_id: &str,
        envelope: &[u8],
        retain: i64,
    ) -> Result<i64, StoreError> {
        let retain = retain.max(1);
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(version), 0) + 1
             FROM archive_snapshots WHERE user_id = ?1 AND device_id = ?2",
            params![user_id, device_id],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO archive_snapshots
                 (user_id, device_id, version, envelope, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![user_id, device_id, version, envelope, now_unix()],
        )?;
        tx.execute(
            "DELETE FROM archive_snapshots
             WHERE user_id = ?1 AND device_id = ?2 AND version <= ?3",
            params![user_id, device_id, version - retain],
        )?;
        tx.commit()?;
        Ok(version)
    }

    /// Metadata for every encrypted snapshot belonging to `user_id`, newest
    /// first. Envelopes are not returned here.
    pub fn list_archive_snapshots(
        &self,
        user_id: &str,
    ) -> Result<Vec<ArchiveSnapshotMeta>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT device_id, version, length(envelope), created_at
             FROM archive_snapshots
             WHERE user_id = ?1
             ORDER BY device_id ASC, version DESC",
        )?;
        let rows = statement.query_map(params![user_id], |row| {
            Ok(ArchiveSnapshotMeta {
                device_id: row.get(0)?,
                version: row.get(1)?,
                size: row.get(2)?,
                created_at: row.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// One stored envelope, scoped to its owning account.
    ///
    /// A caller can only address snapshots belonging to the account it
    /// authenticated as; another user's `(device_id, version)` is simply absent.
    pub fn get_archive_snapshot(
        &self,
        user_id: &str,
        device_id: &str,
        version: i64,
    ) -> Result<Option<Vec<u8>>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT envelope FROM archive_snapshots
                 WHERE user_id = ?1 AND device_id = ?2 AND version = ?3",
                params![user_id, device_id, version],
                |row| row.get::<_, Vec<u8>>(0),
            )
            .optional()?)
    }

    /// Deposit a one-time wrapped-master-key envelope for a target device.
    pub fn insert_key_envelope(
        &self,
        envelope_id: &str,
        user_id: &str,
        recipient_device_id: &str,
        sender_device_id: &str,
        envelope: &[u8],
        created_at: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO key_envelopes
                 (envelope_id, user_id, recipient_device_id, sender_device_id,
                  envelope, created_at, consumed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL)",
            params![
                envelope_id,
                user_id,
                recipient_device_id,
                sender_device_id,
                envelope,
                created_at
            ],
        )?;
        Ok(())
    }

    /// Consume (exactly once) the oldest pending envelope for
    /// `user_id`/`recipient_device_id`.
    ///
    /// The row is marked consumed inside the same transaction that reads it, so
    /// two concurrent fetches cannot both receive the master-key envelope.
    pub fn consume_key_envelope(
        &self,
        user_id: &str,
        recipient_device_id: &str,
    ) -> Result<Option<KeyEnvelopeRecord>, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let record = tx
            .query_row(
                "SELECT envelope_id, sender_device_id, envelope, created_at
                 FROM key_envelopes
                 WHERE user_id = ?1 AND recipient_device_id = ?2
                   AND consumed_at IS NULL
                 ORDER BY created_at ASC, envelope_id ASC
                 LIMIT 1",
                params![user_id, recipient_device_id],
                |row| {
                    Ok(KeyEnvelopeRecord {
                        envelope_id: row.get(0)?,
                        user_id: user_id.to_string(),
                        recipient_device_id: recipient_device_id.to_string(),
                        sender_device_id: row.get(1)?,
                        envelope: row.get(2)?,
                        created_at: row.get(3)?,
                    })
                },
            )
            .optional()?;
        if let Some(record) = &record {
            tx.execute(
                "UPDATE key_envelopes SET consumed_at = ?2
                 WHERE envelope_id = ?1 AND consumed_at IS NULL",
                params![record.envelope_id, now_unix()],
            )?;
        }
        tx.commit()?;
        Ok(record)
    }

    /// Insert a share row. The token hash must be unique.
    pub fn insert_share(&self, share: &NewShare) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO shares (share_id, doc_id, token_hash, permission, expires_at, revoked, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)",
            params![
                share.share_id,
                share.doc_id,
                share.token_hash,
                share.permission.as_str(),
                share.expires_at,
                share.created_at
            ],
        )?;
        Ok(())
    }

    /// Look up a share by its public id.
    pub fn get_share(&self, share_id: &str) -> Result<Option<ShareRecord>, StoreError> {
        #[cfg(test)]
        self.share_lookups.fetch_add(1, Ordering::Relaxed);
        let conn = self.conn();
        let row = conn
            .query_row(
                "SELECT share_id, doc_id, token_hash, permission, expires_at, revoked, created_at
                 FROM shares WHERE share_id = ?1",
                params![share_id],
                row_to_share,
            )
            .optional()?;
        row.transpose()
    }

    /// Mark a share as revoked. Returns whether a live row was changed.
    pub fn revoke_share(&self, share_id: &str) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE shares SET revoked = 1 WHERE share_id = ?1 AND revoked = 0",
            params![share_id],
        )?;
        Ok(changed > 0)
    }

    /// Move a share's expiry into the past (tests: exercise the read-path check
    /// without sleeping through a real TTL).
    #[cfg(test)]
    pub fn expire_share_now(&self, share_id: &str) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE shares SET expires_at = ?2 WHERE share_id = ?1",
            params![share_id, now_unix()],
        )?;
        Ok(changed > 0)
    }

    /// Change a share's permission (tests: exercise a live downgrade).
    #[cfg(test)]
    pub fn set_share_permission(
        &self,
        share_id: &str,
        permission: Permission,
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE shares SET permission = ?2 WHERE share_id = ?1",
            params![share_id, permission.as_str()],
        )?;
        Ok(changed > 0)
    }

    /// Update a live share's policy in place (N38).
    ///
    /// `permission: None` leaves the permission unchanged. For the expiry,
    /// `None` leaves it unchanged, `Some(None)` clears it (never expires) and
    /// `Some(Some(at))` sets it. Only a row that exists and is not revoked is
    /// touched; a revoked share can never be brought back through this path.
    /// Returns whether a live row was written.
    pub fn update_share_policy(
        &self,
        share_id: &str,
        permission: Option<Permission>,
        expires_at: Option<Option<i64>>,
    ) -> Result<bool, StoreError> {
        let conn = self.conn();
        let live = conn
            .query_row(
                "SELECT 1 FROM shares WHERE share_id = ?1 AND revoked = 0",
                params![share_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !live {
            return Ok(false);
        }
        if let Some(permission) = permission {
            conn.execute(
                "UPDATE shares SET permission = ?2 WHERE share_id = ?1 AND revoked = 0",
                params![share_id, permission.as_str()],
            )?;
        }
        if let Some(expires_at) = expires_at {
            conn.execute(
                "UPDATE shares SET expires_at = ?2 WHERE share_id = ?1 AND revoked = 0",
                params![share_id, expires_at],
            )?;
        }
        Ok(permission.is_some() || expires_at.is_some())
    }

    /// All share rows, newest first. Tokens are never included.
    pub fn list_shares(&self) -> Result<Vec<ShareRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT share_id, doc_id, token_hash, permission, expires_at, revoked, created_at
             FROM shares WHERE doc_id NOT LIKE 'temp-%'
             ORDER BY created_at DESC, share_id ASC",
        )?;
        let rows = statement.query_map([], row_to_share)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row??);
        }
        Ok(out)
    }

    /// Share rows belonging to documents owned by one account.
    pub fn list_shares_for_owner(&self, owner_id: &str) -> Result<Vec<ShareRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT s.share_id, s.doc_id, s.token_hash, s.permission, s.expires_at, s.revoked, s.created_at
             FROM shares s JOIN documents d ON d.doc_id = s.doc_id
             WHERE d.owner_id = ?1 AND s.doc_id NOT LIKE 'temp-%'
             ORDER BY s.created_at DESC, s.share_id ASC",
        )?;
        let rows = statement.query_map(params![owner_id], row_to_share)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row??);
        }
        Ok(out)
    }

    // ---- account attachments ---------------------------------------------

    /// Store (or replace) one attachment row for `user_id`/`name`.
    ///
    /// The bytes are de-duplicated in `vault_attachment_blobs` by their BLAKE3
    /// hash. Returns `true` when an identical row already existed (same hash,
    /// size and MIME), so the caller can report a deduplicated upload without
    /// rewriting anything.
    pub fn put_vault_attachment(
        &self,
        attachment: &NewVaultAttachment<'_>,
    ) -> Result<bool, StoreError> {
        let NewVaultAttachment {
            user_id,
            name,
            hash,
            mime,
            size,
            note_uid,
            data,
        } = *attachment;
        let mut conn = self.conn();
        let now = now_unix();
        let tx = conn.transaction()?;
        let existing: Option<(String, Option<String>, i64, Option<String>)> = tx
            .query_row(
                "SELECT hash, mime, size, note_uid FROM vault_attachments
                 WHERE user_id = ?1 AND name = ?2",
                params![user_id, name],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let deduplicated = existing
            .as_ref()
            .is_some_and(|(old_hash, old_mime, old_size, _)| {
                old_hash == hash && old_size == &size && old_mime.as_deref() == mime
            });
        // Global content-addressed blob store: identical bytes (`hash` + `size`)
        // live once across every account. Re-uploading the same payload only
        // refreshes `last_referenced_at`; the row itself is per-account below.
        tx.execute(
            "INSERT INTO vault_attachment_blobs
                 (hash, size, data, created_at, last_referenced_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT DO NOTHING",
            params![hash, size, data, now, now],
        )?;
        tx.execute(
            "UPDATE vault_attachment_blobs
             SET last_referenced_at = MAX(last_referenced_at, ?3)
             WHERE hash = ?1 AND size = ?2",
            params![hash, size, now],
        )?;
        let keep_note_uid = existing
            .as_ref()
            .and_then(|(_, _, _, uid)| uid.clone())
            .or_else(|| note_uid.map(str::to_string));
        tx.execute(
            "INSERT INTO vault_attachments
                 (user_id, name, hash, mime, size, note_uid, created_at, updated_at,
                  referenced, last_referenced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 0, ?7)
             ON CONFLICT(user_id, name) DO UPDATE SET
                 hash = excluded.hash,
                 mime = excluded.mime,
                 size = excluded.size,
                 note_uid = excluded.note_uid,
                 updated_at = excluded.updated_at,
                 referenced = CASE
                     WHEN vault_attachments.hash = excluded.hash
                      AND vault_attachments.size = excluded.size
                     THEN vault_attachments.referenced
                     ELSE 0
                 END,
                 last_referenced_at = CASE
                     WHEN vault_attachments.hash = excluded.hash
                      AND vault_attachments.size = excluded.size
                     THEN vault_attachments.last_referenced_at
                     ELSE excluded.last_referenced_at
                 END",
            params![user_id, name, hash, mime, size, keep_note_uid, now],
        )?;
        tx.commit()?;
        Ok(deduplicated)
    }

    /// Fetch one account attachment (with bytes).
    pub fn get_vault_attachment(
        &self,
        user_id: &str,
        name: &str,
    ) -> Result<Option<VaultAttachmentRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT a.name, a.hash, a.mime, a.size, a.note_uid, b.data, a.created_at, a.updated_at
                 FROM vault_attachments a
                 JOIN vault_attachment_blobs b ON b.hash = a.hash AND b.size = a.size
                 WHERE a.user_id = ?1 AND a.name = ?2",
                params![user_id, name],
                |row| {
                    Ok(VaultAttachmentRecord {
                        name: row.get(0)?,
                        hash: row.get(1)?,
                        mime: row.get(2)?,
                        size: row.get(3)?,
                        note_uid: row.get(4)?,
                        data: row.get(5)?,
                        created_at: row.get(6)?,
                        updated_at: row.get(7)?,
                    })
                },
            )
            .optional()?)
    }

    /// Metadata of every attachment uploaded by one account.
    pub fn list_vault_attachments(
        &self,
        user_id: &str,
    ) -> Result<Vec<VaultAttachmentMeta>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT name, hash, mime, size, note_uid, created_at
             FROM vault_attachments
             WHERE user_id = ?1
             ORDER BY name ASC",
        )?;
        let rows = stmt.query_map(params![user_id], row_to_vault_attachment_meta)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Metadata of attachments uploaded for one snapshot note.
    pub fn list_vault_attachments_for_note(
        &self,
        user_id: &str,
        note_uid: &str,
    ) -> Result<Vec<VaultAttachmentMeta>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT name, hash, mime, size, note_uid, created_at
             FROM vault_attachments
             WHERE user_id = ?1 AND note_uid = ?2
             ORDER BY name ASC",
        )?;
        let rows = stmt.query_map(params![user_id, note_uid], row_to_vault_attachment_meta)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Every attachment row (with its reference-tracking state) for one
    /// account, used by the reference reconciler / retention sweeper.
    pub fn list_vault_attachment_refs_for_user(
        &self,
        user_id: &str,
    ) -> Result<Vec<VaultAttachmentReference>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT user_id, name, hash, size, note_uid, referenced, last_referenced_at
             FROM vault_attachments
             WHERE user_id = ?1
             ORDER BY name ASC",
        )?;
        let rows = stmt.query_map(params![user_id], row_to_vault_attachment_reference)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Every account that currently has at least one attachment row.
    pub fn list_vault_attachment_users(&self) -> Result<Vec<String>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT user_id FROM vault_attachments ORDER BY user_id ASC",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Update the reference state of one attachment row.
    pub fn set_vault_attachment_reference(
        &self,
        user_id: &str,
        name: &str,
        referenced: bool,
        last_referenced_at: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "UPDATE vault_attachments
             SET referenced = ?3, last_referenced_at = ?4
             WHERE user_id = ?1 AND name = ?2",
            params![user_id, name, if referenced { 1 } else { 0 }, last_referenced_at],
        )?;
        Ok(())
    }

    /// Bump a blob's `last_referenced_at` (monotonic, never moves backwards).
    pub fn touch_vault_attachment_blob(
        &self,
        hash: &str,
        size: i64,
        now: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "UPDATE vault_attachment_blobs
             SET last_referenced_at = MAX(last_referenced_at, ?3)
             WHERE hash = ?1 AND size = ?2",
            params![hash, size, now],
        )?;
        Ok(())
    }

    /// Delete attachment rows whose reference was lost at least `cutoff`
    /// seconds ago and any blob left with no rows at all whose own
    /// `last_referenced_at` is at or before `cutoff`.
    pub fn cleanup_vault_attachments(&self, cutoff: i64) -> Result<AttachmentCleanupReport, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let removed_attachments = tx.execute(
            "DELETE FROM vault_attachments
             WHERE referenced = 0 AND last_referenced_at <= ?1",
            params![cutoff],
        )?;
        let removed_blobs = tx.execute(
            "DELETE FROM vault_attachment_blobs
             WHERE last_referenced_at <= ?1
               AND NOT EXISTS (
                   SELECT 1 FROM vault_attachments a
                   WHERE a.hash = vault_attachment_blobs.hash
                     AND a.size = vault_attachment_blobs.size
               )",
            params![cutoff],
        )?;
        tx.commit()?;
        Ok(AttachmentCleanupReport {
            removed_attachments,
            removed_blobs,
        })
    }

    /// Snapshot JSON of every account (used by the all-account reference
    /// reconciler / retention sweeper).
    pub fn list_all_vault_snapshots(&self) -> Result<Vec<(String, String)>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT user_id, snapshot FROM vault_snapshots ORDER BY user_id ASC",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// `(owner_id, doc_id)` of every live share document that belongs to an
    /// account (revoked / expired / temporary shares excluded).
    pub fn list_live_share_docs(&self, now: i64) -> Result<Vec<(String, String)>, StoreError> {
        let conn = self.conn();
        let mut stmt = conn.prepare(
            "SELECT d.owner_id, s.doc_id
             FROM shares s
             JOIN documents d ON d.doc_id = s.doc_id
             WHERE s.revoked = 0
               AND s.doc_id NOT LIKE 'temp-%'
               AND (s.expires_at IS NULL OR s.expires_at > ?1)
               AND d.owner_id IS NOT NULL
             ORDER BY s.doc_id ASC",
        )?;
        let rows = stmt.query_map(params![now], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Size of the SQLite database in bytes (`page_count * page_size`).
    pub fn database_bytes(&self) -> Result<i64, StoreError> {
        let conn = self.conn();
        let page_count: i64 = conn.query_row("PRAGMA page_count", [], |row| row.get(0))?;
        let page_size: i64 = conn.query_row("PRAGMA page_size", [], |row| row.get(0))?;
        Ok(page_count.saturating_mul(page_size))
    }

    /// Number of distinct content-addressed blob rows in the global store
    /// (diagnostics / tests for cross-account de-duplication).
    pub fn count_vault_attachment_blobs(&self) -> Result<i64, StoreError> {
        let conn = self.conn();
        conn.query_row("SELECT COUNT(*) FROM vault_attachment_blobs", [], |row| row.get(0))
            .map_err(StoreError::from)
    }

    // ---- temporary single-document shares --------------------------------

    /// Insert the owner-side bookkeeping row for a temporary share.
    pub fn insert_temp_share(&self, record: &TempShareRecord) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO temp_shares
                 (doc_id, share_id, owner_token_hash, permission, title, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                record.doc_id,
                record.share_id,
                record.owner_token_hash,
                record.permission.as_str(),
                record.title,
                record.created_at,
                record.expires_at
            ],
        )?;
        Ok(())
    }

    /// Look up a temporary share by its document id.
    pub fn get_temp_share(&self, doc_id: &str) -> Result<Option<TempShareRecord>, StoreError> {
        let conn = self.conn();
        let row = conn
            .query_row(
                "SELECT doc_id, share_id, owner_token_hash, permission, title, created_at, expires_at
                 FROM temp_shares WHERE doc_id = ?1",
                params![doc_id],
                |row| {
                    let permission: String = row.get(3)?;
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        permission,
                        row.get::<_, String>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, i64>(6)?,
                    ))
                },
            )
            .optional()?;
        row.map(|(doc_id, share_id, owner_token_hash, permission, title, created_at, expires_at)| {
            Ok(TempShareRecord {
                doc_id,
                share_id,
                owner_token_hash,
                permission: Permission::parse(&permission).ok_or_else(|| {
                    StoreError::Corrupt(format!("unknown temp share permission: {permission}"))
                })?,
                title,
                created_at,
                expires_at,
            })
        })
        .transpose()
    }

    /// Temporary shares whose expiry is at or before `now`.
    pub fn expired_temp_shares(&self, now: i64) -> Result<Vec<TempShareRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT doc_id, share_id, owner_token_hash, permission, title, created_at, expires_at
             FROM temp_shares WHERE expires_at <= ?1",
        )?;
        let rows = statement.query_map(params![now], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, i64>(5)?,
                row.get::<_, i64>(6)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (doc_id, share_id, owner_token_hash, permission, title, created_at, expires_at) = row?;
            if let Some(permission) = Permission::parse(&permission) {
                out.push(TempShareRecord {
                    doc_id,
                    share_id,
                    owner_token_hash,
                    permission,
                    title,
                    created_at,
                    expires_at,
                });
            }
        }
        Ok(out)
    }

    /// Physically remove a temporary share: its bookkeeping row, the link share
    /// row, any comments and the document bytes. Returns whether anything was
    /// removed.
    pub fn purge_temp_share(&self, doc_id: &str) -> Result<bool, StoreError> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let mut removed = false;
        removed |= tx.execute("DELETE FROM temp_shares WHERE doc_id = ?1", params![doc_id])? > 0;
        removed |= tx.execute("DELETE FROM shares WHERE doc_id = ?1", params![doc_id])? > 0;
        removed |= tx.execute("DELETE FROM comments WHERE doc_id = ?1", params![doc_id])? > 0;
        removed |= tx.execute("DELETE FROM documents WHERE doc_id = ?1", params![doc_id])? > 0;
        tx.commit()?;
        Ok(removed)
    }

    // ---- accounts, devices, sessions and tokens --------------------------

    /// Insert a new account. A duplicate email surfaces as [`StoreError::Conflict`].
    pub fn create_user(
        &self,
        user_id: &str,
        email: &str,
        password_hash: &str,
        created_at: i64,
    ) -> Result<UserRecord, StoreError> {
        let conn = self.conn();
        let result = conn.execute(
            "INSERT INTO users (user_id, email, password_hash, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![user_id, email, password_hash, created_at],
        );
        match result {
            Ok(_) => Ok(UserRecord {
                user_id: user_id.to_string(),
                email: email.to_string(),
                password_hash: password_hash.to_string(),
                created_at,
                role: "user".to_string(),
                disabled: false,
                last_active_at: 0,
            }),
            Err(err) if is_unique_violation(&err) => Err(StoreError::Conflict(
                "an account with that email already exists".into(),
            )),
            Err(err) => Err(err.into()),
        }
    }

    /// Look up an account by its already-normalised email.
    pub fn get_user_by_email(&self, email: &str) -> Result<Option<UserRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT user_id, email, password_hash, created_at, role, disabled, last_active_at
                 FROM users WHERE email = ?1",
                params![email],
                row_to_user,
            )
            .optional()?)
    }

    /// Look up an account by id.
    pub fn get_user_by_id(&self, user_id: &str) -> Result<Option<UserRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT user_id, email, password_hash, created_at, role, disabled, last_active_at
                 FROM users WHERE user_id = ?1",
                params![user_id],
                row_to_user,
            )
            .optional()?)
    }

    /// Insert or refresh a device row. `created_at` is preserved on conflict;
    /// name, platform, IP digest and last-active follow the latest login.
    pub fn upsert_device(
        &self,
        user_id: &str,
        device_id: &str,
        name: &str,
        platform: &str,
        ip_digest: Option<&str>,
        now: i64,
    ) -> Result<DeviceRecord, StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO devices (user_id, device_id, name, platform, ip_digest, created_at, last_active_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
             ON CONFLICT(user_id, device_id) DO UPDATE SET
                 name           = excluded.name,
                 platform       = excluded.platform,
                 ip_digest      = excluded.ip_digest,
                 last_active_at = excluded.last_active_at",
            params![user_id, device_id, name, platform, ip_digest, now],
        )?;
        conn.query_row(
            "SELECT user_id, device_id, name, platform, ip_digest, created_at, last_active_at
             FROM devices WHERE user_id = ?1 AND device_id = ?2",
            params![user_id, device_id],
            row_to_device,
        )
        .map_err(StoreError::from)
    }

    /// Update only a device's activity timestamp and IP digest (used on refresh).
    pub fn touch_device(
        &self,
        user_id: &str,
        device_id: &str,
        ip_digest: Option<&str>,
        now: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "UPDATE devices SET last_active_at = ?3, ip_digest = COALESCE(?4, ip_digest)
             WHERE user_id = ?1 AND device_id = ?2",
            params![user_id, device_id, now, ip_digest],
        )?;
        Ok(())
    }

    /// One device, if it belongs to `user_id`.
    pub fn get_device(
        &self,
        user_id: &str,
        device_id: &str,
    ) -> Result<Option<DeviceRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT user_id, device_id, name, platform, ip_digest, created_at, last_active_at
                 FROM devices WHERE user_id = ?1 AND device_id = ?2",
                params![user_id, device_id],
                row_to_device,
            )
            .optional()?)
    }

    /// Every device of an account that still has a live session, most recently
    /// active first.
    ///
    /// A device row survives logout or a remote kick (the tokens only carry the
    /// `revoked` flag), so the registry alone would keep listing a signed-out
    /// device forever. Liveness is therefore decided by the session table in
    /// the same single statement: only devices with at least one non-revoked
    /// session are returned. A device that signs in again gets a fresh session
    /// and reappears; its `last_active_at` is only touched by refreshes, never
    /// by this listing.
    pub fn list_devices(&self, user_id: &str) -> Result<Vec<DeviceRecord>, StoreError> {
        let conn = self.conn();
        let mut statement = conn.prepare(
            "SELECT d.user_id, d.device_id, d.name, d.platform, d.ip_digest,
                    d.created_at, d.last_active_at
             FROM devices d
             WHERE d.user_id = ?1
               AND EXISTS (
                   SELECT 1 FROM sessions s
                   WHERE s.user_id = d.user_id
                     AND s.device_id = d.device_id
                     AND s.revoked = 0
               )
             ORDER BY d.last_active_at DESC, d.device_id ASC",
        )?;
        let rows = statement.query_map(params![user_id], row_to_device)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Create a session row for a device login.
    pub fn create_session(
        &self,
        session_id: &str,
        user_id: &str,
        device_id: &str,
        created_at: i64,
    ) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO sessions (session_id, user_id, device_id, created_at, revoked)
             VALUES (?1, ?2, ?3, ?4, 0)",
            params![session_id, user_id, device_id, created_at],
        )?;
        Ok(())
    }

    /// One session by id.
    pub fn get_session(&self, session_id: &str) -> Result<Option<SessionRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT session_id, user_id, device_id, created_at, revoked
                 FROM sessions WHERE session_id = ?1",
                params![session_id],
                row_to_session,
            )
            .optional()?)
    }

    /// Persist one access or refresh token (hash only).
    pub fn insert_token(&self, token: &NewToken) -> Result<(), StoreError> {
        let conn = self.conn();
        conn.execute(
            "INSERT INTO tokens (token_id, session_id, kind, token_hash, issued_at, expires_at, used, revoked)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0)",
            params![
                token.token_id,
                token.session_id,
                token.kind.as_str(),
                token.token_hash,
                token.issued_at,
                token.expires_at
            ],
        )?;
        Ok(())
    }

    /// Token row by its stored hash, regardless of state.
    pub fn get_token_by_hash(&self, token_hash: &str) -> Result<Option<TokenRecord>, StoreError> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT token_id, session_id, kind, token_hash, issued_at, expires_at, used, revoked
                 FROM tokens WHERE token_hash = ?1",
                params![token_hash],
                row_to_token,
            )
            .optional()?)
    }

    /// Consume a refresh token exactly once.
    ///
    /// Returns [`RefreshOutcome::Valid`] after atomically marking the token
    /// used. Presenting an already-used token is treated as theft: the whole
    /// device is revoked and [`RefreshOutcome::Reused`] is returned. All work
    /// happens under the connection lock so two concurrent refreshes cannot both
    /// win.
    pub fn consume_refresh_token(
        &self,
        token_hash: &str,
        now: i64,
    ) -> Result<RefreshOutcome, StoreError> {
        let conn = self.conn();
        let token: Option<TokenRecord> = conn
            .query_row(
                "SELECT token_id, session_id, kind, token_hash, issued_at, expires_at, used, revoked
                 FROM tokens WHERE token_hash = ?1",
                params![token_hash],
                row_to_token,
            )
            .optional()?;
        let Some(token) = token else {
            return Ok(RefreshOutcome::NotFound);
        };
        if token.kind != TokenKind::Refresh {
            return Ok(RefreshOutcome::Rejected);
        }
        let session: Option<SessionRecord> = conn
            .query_row(
                "SELECT session_id, user_id, device_id, created_at, revoked
                 FROM sessions WHERE session_id = ?1",
                params![token.session_id],
                row_to_session,
            )
            .optional()?;
        let Some(session) = session else {
            return Ok(RefreshOutcome::Rejected);
        };
        if token.revoked || session.revoked || token.expires_at <= now {
            return Ok(RefreshOutcome::Rejected);
        }
        if token.used {
            revoke_device_locked(&conn, &session.user_id, &session.device_id)?;
            return Ok(RefreshOutcome::Reused {
                user_id: session.user_id,
                device_id: session.device_id,
            });
        }
        conn.execute(
            "UPDATE tokens SET used = 1 WHERE token_id = ?1",
            params![token.token_id],
        )?;
        Ok(RefreshOutcome::Valid { token, session })
    }

    /// Revoke a single session and its tokens. Returns whether a live session
    /// was changed.
    pub fn revoke_session(&self, session_id: &str) -> Result<bool, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE sessions SET revoked = 1 WHERE session_id = ?1 AND revoked = 0",
            params![session_id],
        )?;
        conn.execute(
            "UPDATE tokens SET revoked = 1 WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(changed > 0)
    }

    /// Revoke every session (and its tokens) belonging to one device, returning
    /// the ids of the sessions that were live (so the caller can close their
    /// WebSocket sockets immediately).
    pub fn revoke_device_sessions(
        &self,
        user_id: &str,
        device_id: &str,
    ) -> Result<Vec<String>, StoreError> {
        let conn = self.conn();
        let revoked: Vec<String> = {
            let mut statement = conn.prepare(
                "SELECT session_id FROM sessions
                 WHERE user_id = ?1 AND device_id = ?2 AND revoked = 0",
            )?;
            let rows = statement.query_map(params![user_id, device_id], |row| row.get(0))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };
        revoke_device_locked(&conn, user_id, device_id)?;
        Ok(revoked)
    }

    /// Force every access token issued for `(user_id, device_id)` to expire now.
    ///
    /// A test/lifecycle aid: it lets a session test exercise the "expired access
    /// token closes the live socket" path without waiting out the 15-minute
    /// lifetime. It only moves access tokens' expiry; refresh tokens and the
    /// session row are untouched.
    pub fn expire_access_tokens_for_device(
        &self,
        user_id: &str,
        device_id: &str,
    ) -> Result<usize, StoreError> {
        let conn = self.conn();
        let changed = conn.execute(
            "UPDATE tokens SET expires_at = ?3
             WHERE kind = 'access' AND session_id IN (
                 SELECT session_id FROM sessions WHERE user_id = ?1 AND device_id = ?2
             )",
            params![user_id, device_id, now_unix()],
        )?;
        Ok(changed)
    }


    /// A keyed, non-reversible digest of a client IP address. The key is a
    /// per-database random secret, so the raw address is never stored and the
    /// digest cannot be reversed by enumerating the IPv4 space.
    pub fn ip_digest(&self, ip: &str) -> Result<String, StoreError> {
        let salt = self.server_salt()?;
        let mut hasher = Sha256::new();
        hasher.update(b"znotes-ip-digest-v1");
        hasher.update(&salt);
        hasher.update(ip.as_bytes());
        Ok(hex::encode(hasher.finalize()))
    }

    /// Ensure the persistent IP-digest salt exists (called once at open).
    fn ensure_server_salt(&self) -> Result<(), StoreError> {
        let conn = self.conn();
        let exists: Option<Vec<u8>> = conn
            .query_row(
                "SELECT value FROM server_secrets WHERE name = 'ip_digest_salt'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            let mut salt = [0u8; 32];
            getrandom::fill(&mut salt)
                .map_err(|e| StoreError::Corrupt(format!("randomness unavailable: {e}")))?;
            conn.execute(
                "INSERT OR IGNORE INTO server_secrets (name, value) VALUES ('ip_digest_salt', ?1)",
                params![&salt[..]],
            )?;
        }
        Ok(())
    }

    fn server_salt(&self) -> Result<Vec<u8>, StoreError> {
        let conn = self.conn();
        conn.query_row(
            "SELECT value FROM server_secrets WHERE name = 'ip_digest_salt'",
            [],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?
        .ok_or_else(|| StoreError::Corrupt("ip digest salt is missing".into()))
    }

    // ---- async wrappers (blocking SQLite work on the blocking pool) --------

    /// How many `get_share` lookups this store has served (tests only: proves
    /// the read path hit the liveness cache instead of the database).
    #[cfg(test)]
    pub fn share_lookup_count(&self) -> u64 {
        self.share_lookups.load(Ordering::Relaxed)
    }

    /// Async [`Store::ping`].
    pub async fn ping_async(self: &Arc<Self>) -> Result<(), StoreError> {
        let store = Arc::clone(self);
        spawn_blocking(move || store.ping()).await
    }
}

async fn spawn_blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, StoreError> + Send + 'static,
) -> Result<T, StoreError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|e| StoreError::Task(e.to_string()))?
}

fn row_to_vault_attachment_meta(row: &rusqlite::Row<'_>) -> rusqlite::Result<VaultAttachmentMeta> {
    Ok(VaultAttachmentMeta {
        name: row.get(0)?,
        hash: row.get(1)?,
        mime: row.get(2)?,
        size: row.get(3)?,
        note_uid: row.get(4)?,
        created_at: row.get(5)?,
    })
}

fn row_to_vault_attachment_reference(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<VaultAttachmentReference> {
    Ok(VaultAttachmentReference {
        user_id: row.get(0)?,
        name: row.get(1)?,
        hash: row.get(2)?,
        size: row.get(3)?,
        note_uid: row.get(4)?,
        referenced: row.get::<_, i64>(5)? != 0,
        last_referenced_at: row.get(6)?,
    })
}

fn row_to_share(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<ShareRecord, StoreError>> {
    let share_id: String = row.get(0)?;
    let doc_id: String = row.get(1)?;
    let token_hash: String = row.get(2)?;
    let permission_raw: String = row.get(3)?;
    let expires_at: Option<i64> = row.get(4)?;
    let revoked: i64 = row.get(5)?;
    let created_at: i64 = row.get(6)?;
    let Some(permission) = Permission::parse(&permission_raw) else {
        return Ok(Err(StoreError::Corrupt(format!(
            "unknown permission `{permission_raw}`"
        ))));
    };
    Ok(Ok(ShareRecord {
        share_id,
        doc_id,
        token_hash,
        permission,
        expires_at,
        revoked: revoked != 0,
        created_at,
    }))
}

/// An account row. `password_hash` is an Argon2id PHC string and is redacted
/// from `Debug` so a stray log cannot leak it.
#[derive(Clone, PartialEq, Eq)]
pub struct UserRecord {
    pub user_id: String,
    pub email: String,
    pub password_hash: String,
    pub created_at: i64,
    /// `"admin"` or `"user"` (admin is only a role: admins use every normal
    /// user feature identically plus the `/api/admin/*` APIs).
    pub role: String,
    /// Disabled accounts cannot log in, refresh tokens or call any API.
    pub disabled: bool,
    /// Last login / token refresh time (Unix seconds).
    pub last_active_at: i64,
}

impl UserRecord {
    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

impl fmt::Debug for UserRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UserRecord")
            .field("user_id", &self.user_id)
            .field("email", &self.email)
            .field("password_hash", &"<redacted>")
            .field("created_at", &self.created_at)
            .field("role", &self.role)
            .field("disabled", &self.disabled)
            .field("last_active_at", &self.last_active_at)
            .finish()
    }
}

/// A registered device belonging to an account. `ip_digest` is a keyed hash of
/// the last observed client IP — never the raw address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceRecord {
    pub user_id: String,
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub ip_digest: Option<String>,
    pub created_at: i64,
    pub last_active_at: i64,
}

/// A login session bound to one device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRecord {
    pub session_id: String,
    pub user_id: String,
    pub device_id: String,
    pub created_at: i64,
    pub revoked: bool,
}

/// Whether a token is a short-lived access token or a rotatable refresh token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    Access,
    Refresh,
}

impl TokenKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TokenKind::Access => "access",
            TokenKind::Refresh => "refresh",
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "access" => Some(TokenKind::Access),
            "refresh" => Some(TokenKind::Refresh),
            _ => None,
        }
    }
}

/// A token row. Only the hash is stored; `Debug` redacts it.
#[derive(Clone, PartialEq, Eq)]
pub struct TokenRecord {
    pub token_id: String,
    pub session_id: String,
    pub kind: TokenKind,
    pub token_hash: String,
    pub issued_at: i64,
    pub expires_at: i64,
    pub used: bool,
    pub revoked: bool,
}

impl fmt::Debug for TokenRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TokenRecord")
            .field("token_id", &self.token_id)
            .field("session_id", &self.session_id)
            .field("kind", &self.kind)
            .field("token_hash", &"<redacted>")
            .field("issued_at", &self.issued_at)
            .field("expires_at", &self.expires_at)
            .field("used", &self.used)
            .field("revoked", &self.revoked)
            .finish()
    }
}

/// A token to insert (hash already computed by `auth.rs`).
#[derive(Debug, Clone)]
pub struct NewToken {
    pub token_id: String,
    pub session_id: String,
    pub kind: TokenKind,
    pub token_hash: String,
    pub issued_at: i64,
    pub expires_at: i64,
}

/// Result of consuming a refresh token.
#[derive(Debug)]
pub enum RefreshOutcome {
    /// Fresh and unused; it has now been marked used.
    Valid {
        token: TokenRecord,
        session: SessionRecord,
    },
    /// No such token.
    NotFound,
    /// Revoked, expired or belonging to a revoked session.
    Rejected,
    /// The token was already used: treated as theft, the device was revoked.
    Reused { user_id: String, device_id: String },
}

/// Unix milliseconds as a SQLite `INTEGER` (clamped).
fn to_millis(ms: u64) -> i64 {
    i64::try_from(ms).unwrap_or(i64::MAX)
}

fn row_to_note_version(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteVersionRecord> {
    Ok(NoteVersionRecord {
        id: row.get(0)?,
        user_id: row.get(1)?,
        note_uid: row.get(2)?,
        markdown: row.get(3)?,
        author: row.get(4)?,
        device: row.get(5)?,
        created_at: row.get(6)?,
    })
}

fn row_to_comment(row: &rusqlite::Row<'_>) -> rusqlite::Result<CommentRecord> {
    let resolved: i64 = row.get(6)?;
    let deleted: i64 = row.get(7)?;
    let created_at_ms: i64 = row.get(8)?;
    let updated_at_ms: i64 = row.get(9)?;
    Ok(CommentRecord {
        id: row.get(0)?,
        parent_id: row.get(1)?,
        anchor: row.get(2)?,
        section: row.get(3)?,
        author: row.get(4)?,
        body: row.get(5)?,
        resolved: resolved != 0,
        deleted: deleted != 0,
        created_at_ms: u64::try_from(created_at_ms).unwrap_or(0),
        updated_at_ms: u64::try_from(updated_at_ms).unwrap_or(0),
    })
}

fn is_unique_violation(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(code, _) if code.code == rusqlite::ErrorCode::ConstraintViolation
    )
}

/// Revoke every session for `(user_id, device_id)` and its tokens. Caller holds
/// the connection lock.
fn revoke_device_locked(
    conn: &Connection,
    user_id: &str,
    device_id: &str,
) -> rusqlite::Result<usize> {
    let changed = conn.execute(
        "UPDATE sessions SET revoked = 1
         WHERE user_id = ?1 AND device_id = ?2 AND revoked = 0",
        params![user_id, device_id],
    )?;
    conn.execute(
        "UPDATE tokens SET revoked = 1
         WHERE session_id IN (
             SELECT session_id FROM sessions WHERE user_id = ?1 AND device_id = ?2
         )",
        params![user_id, device_id],
    )?;
    Ok(changed)
}

fn row_to_user(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserRecord> {
    Ok(UserRecord {
        user_id: row.get(0)?,
        email: row.get(1)?,
        password_hash: row.get(2)?,
        created_at: row.get(3)?,
        role: row.get(4)?,
        disabled: row.get::<_, i64>(5)? != 0,
        last_active_at: row.get(6)?,
    })
}

fn row_to_device(row: &rusqlite::Row<'_>) -> rusqlite::Result<DeviceRecord> {
    Ok(DeviceRecord {
        user_id: row.get(0)?,
        device_id: row.get(1)?,
        name: row.get(2)?,
        platform: row.get(3)?,
        ip_digest: row.get(4)?,
        created_at: row.get(5)?,
        last_active_at: row.get(6)?,
    })
}

fn row_to_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<SessionRecord> {
    let revoked: i64 = row.get(4)?;
    Ok(SessionRecord {
        session_id: row.get(0)?,
        user_id: row.get(1)?,
        device_id: row.get(2)?,
        created_at: row.get(3)?,
        revoked: revoked != 0,
    })
}

fn row_to_token(row: &rusqlite::Row<'_>) -> rusqlite::Result<TokenRecord> {
    let kind_raw: String = row.get(2)?;
    let Some(kind) = TokenKind::parse(&kind_raw) else {
        return Err(rusqlite::Error::FromSqlConversionFailure(
            2,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("unknown token kind `{kind_raw}`"),
            )),
        ));
    };
    let used: i64 = row.get(6)?;
    let revoked: i64 = row.get(7)?;
    Ok(TokenRecord {
        token_id: row.get(0)?,
        session_id: row.get(1)?,
        kind,
        token_hash: row.get(3)?,
        issued_at: row.get(4)?,
        expires_at: row.get(5)?,
        used: used != 0,
        revoked: revoked != 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_share(id: &str) -> NewShare {
        NewShare {
            share_id: id.to_string(),
            doc_id: "note-1".to_string(),
            token_hash: format!("hash-{id}"),
            permission: Permission::Read,
            expires_at: None,
            created_at: now_unix(),
        }
    }

    #[test]
    fn migrations_are_idempotent_and_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("znotes.sqlite");
        let store = Store::open_sqlite(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        drop(store);

        // Re-opening the same file must not fail or re-apply migrations.
        let store = Store::open_sqlite(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        assert_eq!(store.migrate().unwrap(), SCHEMA_VERSION);
        store.ping().unwrap();
    }

    #[test]
    fn migration_11_rebuilds_global_blob_store_and_keeps_existing_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.sqlite");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
                 CREATE TABLE server_secrets (name TEXT PRIMARY KEY, value BLOB NOT NULL);
                 CREATE TABLE users (
                     user_id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
                     password_hash TEXT NOT NULL, created_at INTEGER NOT NULL
                 );
                 CREATE TABLE devices (
                     user_id TEXT NOT NULL, device_id TEXT NOT NULL, name TEXT NOT NULL,
                     platform TEXT NOT NULL, ip_digest TEXT, created_at INTEGER NOT NULL,
                     last_active_at INTEGER NOT NULL, PRIMARY KEY (user_id, device_id)
                 );
                 CREATE TABLE vault_attachment_blobs (
                     hash TEXT PRIMARY KEY, data BLOB NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL
                 );
                 CREATE TABLE vault_attachments (
                     user_id TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, mime TEXT,
                     size INTEGER NOT NULL, note_uid TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
                     PRIMARY KEY (user_id, name)
                 );
                 INSERT INTO schema_migrations (version, applied_at) VALUES (10, 100);
                 INSERT INTO vault_attachment_blobs (hash, size, data, created_at) VALUES ('h1', 2, X'0102', 111);
                 INSERT INTO vault_attachments (user_id, name, hash, mime, size, note_uid, created_at, updated_at)
                     VALUES ('u1', 'a.png', 'h1', 'image/png', 2, 'n-1', 111, 222);",
            )
            .unwrap();
        }
        let store = Store::open_sqlite(&path).unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        let record = store.get_vault_attachment("u1", "a.png").unwrap().unwrap();
        assert_eq!(record.data, vec![1, 2]);
        assert_eq!(record.mime.as_deref(), Some("image/png"));
        assert_eq!(record.note_uid.as_deref(), Some("n-1"));
        let refs = store.list_vault_attachment_refs_for_user("u1").unwrap();
        assert_eq!(refs.len(), 1);
        assert!(!refs[0].referenced);
        assert_eq!(refs[0].last_referenced_at, 222);
        // The rebuilt blob table is keyed by (hash, size) and still globally
        // de-duplicates identical uploads for another account.
        {
            let conn = store.conn();
            let mut stmt = conn.prepare("PRAGMA table_info(vault_attachment_blobs)").unwrap();
            let pk_columns = stmt
                .query_map([], |row| Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?)))
                .unwrap()
                .filter_map(Result::ok)
                .filter(|(_, pk)| *pk > 0)
                .count();
            assert_eq!(pk_columns, 2);
        }
        let deduplicated = store
            .put_vault_attachment(&NewVaultAttachment {
                user_id: "u2",
                name: "copy.png",
                hash: "h1",
                mime: Some("image/png"),
                size: 2,
                note_uid: Some("n-2"),
                data: &[1, 2],
            })
            .unwrap();
        assert!(!deduplicated);
        assert_eq!(store.count_vault_attachment_blobs().unwrap(), 1);
        assert_eq!(store.get_vault_attachment("u2", "copy.png").unwrap().unwrap().data, vec![1, 2]);
    }

    #[test]
    fn ai_usage_rows_are_recorded_per_account_and_ordered() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
        store
            .create_user("u-alice", "alice@example.com", "hash", 0)
            .unwrap();
        store
            .create_user("u-bob", "bob@example.com", "hash", 0)
            .unwrap();
        let record = |created_at_ms: i64, total: u64| AiUsageRecord {
            created_at_ms,
            provider: "deepseek".into(),
            model: "deepseek-chat".into(),
            request_kind: "chat".into(),
            session_id: Some("sess".into()),
            prompt_tokens: 10,
            completion_tokens: 2,
            total_tokens: total,
        };
        store
            .record_ai_usage("u-alice", &record(2_000, 12))
            .unwrap();
        store
            .record_ai_usage("u-alice", &record(1_000, 0))
            .unwrap();
        store.record_ai_usage("u-bob", &record(1_500, 99)).unwrap();
        let alice = store.ai_usage_since("u-alice", 1_000).unwrap();
        assert_eq!(alice.len(), 2);
        assert_eq!(alice[0].created_at_ms, 1_000);
        // A zero total falls back to prompt + completion.
        assert_eq!(alice[0].total_tokens, 12);
        assert_eq!(alice[1].total_tokens, 12);
        assert!(store.ai_usage_since("u-alice", 1_501).unwrap().len() == 1);
        let bob = store.ai_usage_since("u-bob", 0).unwrap();
        assert_eq!(bob.len(), 1);
        assert_eq!(bob[0].total_tokens, 99);
        assert!(store.ai_usage_since("u-nobody", 0).unwrap().is_empty());
    }

    #[test]
    fn documents_roundtrip() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.load_doc("note-1").unwrap(), None);
        store.save_doc("note-1", &[1, 2, 3]).unwrap();
        assert_eq!(store.load_doc("note-1").unwrap(), Some(vec![1, 2, 3]));
        // Upsert replaces the previous merged state.
        store.save_doc("note-1", &[9]).unwrap();
        assert_eq!(store.load_doc("note-1").unwrap(), Some(vec![9]));
    }

    #[test]
    fn shares_roundtrip_and_revoke() {
        let store = Store::open_in_memory().unwrap();
        let share = sample_share("share-a");
        store.insert_share(&share).unwrap();

        let loaded = store.get_share("share-a").unwrap().expect("share exists");
        assert_eq!(loaded.doc_id, "note-1");
        assert_eq!(loaded.permission, Permission::Read);
        assert!(!loaded.revoked);
        assert_eq!(loaded.token_hash, "hash-share-a");

        assert!(store.revoke_share("share-a").unwrap());
        assert!(!store.revoke_share("share-a").unwrap());
        assert!(store.get_share("share-a").unwrap().unwrap().revoked);

        assert!(store.insert_share(&sample_share("share-b")).is_ok());
        assert_eq!(store.list_shares().unwrap().len(), 2);
    }

    #[test]
    fn debug_output_redacts_token_hash() {
        let record = ShareRecord {
            share_id: "s1".into(),
            doc_id: "note-1".into(),
            token_hash: "super-secret-hash".into(),
            permission: Permission::Write,
            expires_at: None,
            revoked: false,
            created_at: 0,
        };
        let debug = format!("{record:?}");
        assert!(!debug.contains("super-secret-hash"), "{debug}");
    }

    #[test]
    fn sqlite_urls_and_postgres_urls() {
        let store = Store::open("sqlite://:memory:").unwrap();
        store.ping().unwrap();
        let err = Store::open("postgres://localhost/znotes").unwrap_err();
        assert!(matches!(err, StoreError::Unsupported(_)));
    }

    #[test]
    fn comments_roundtrip_and_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("comments.sqlite");
        let root = CommentRecord::root("c1", vec![0, 0, 0, 4], "引言", "补充一下", "alice", 10);
        let reply = CommentRecord::reply("c2", "c1", "好的", "bob", 11);
        {
            let store = Store::open_sqlite(&path).unwrap();
            assert!(store
                .insert_comment("note-1", &root, Some("account:u-alice"))
                .unwrap());
            // Replaying the same id is a no-op, not a duplicate or an error.
            assert!(!store
                .insert_comment("note-1", &root, Some("account:u-alice"))
                .unwrap());
            assert!(store
                .insert_comment("note-1", &reply, Some("share:s1:bob"))
                .unwrap());
            assert_eq!(store.list_comments("note-1").unwrap().len(), 2);

            // The identity key is stored beside the row, tombstone included.
            assert_eq!(
                store.comment_author("note-1", "c1").unwrap(),
                Some(CommentAuthor {
                    author: "alice".to_string(),
                    key: Some("account:u-alice".to_string()),
                })
            );
            assert_eq!(
                store
                    .comment_author("note-1", "c2")
                    .unwrap()
                    .unwrap()
                    .key
                    .as_deref(),
                Some("share:s1:bob")
            );
            assert!(store.comment_author("note-1", "missing").unwrap().is_none());

            let resolved = store
                .set_comment_resolved("note-1", "c1", true, 20)
                .unwrap()
                .expect("row resolved");
            assert!(resolved.resolved);
            assert_eq!(resolved.updated_at_ms, 20);
            // The same id in another document is a different row.
            assert!(store
                .insert_comment("note-2", &root, Some("account:u-alice"))
                .unwrap());
            assert!(store.get_comment("note-2", "c1").unwrap().is_some());
        }

        let store = Store::open_sqlite(&path).unwrap();
        let listed = store.list_comments("note-1").unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed[0].resolved);
        assert_eq!(listed[1].parent_id.as_deref(), Some("c1"));
        assert_eq!(listed[1].body, "好的");
        assert_eq!(
            store
                .comment_author("note-1", "c1")
                .unwrap()
                .unwrap()
                .key
                .as_deref(),
            Some("account:u-alice")
        );

        // A tombstone leaves the snapshot but stays stored.
        assert!(store.delete_comment("note-1", "c2", 30).unwrap().is_some());
        assert_eq!(store.list_comments("note-1").unwrap().len(), 1);
        assert!(store.get_comment("note-1", "c2").unwrap().unwrap().deleted);
        assert_eq!(
            store
                .comment_author("note-1", "c2")
                .unwrap()
                .unwrap()
                .key
                .as_deref(),
            Some("share:s1:bob")
        );
        assert!(store
            .set_comment_resolved("note-1", "c2", true, 31)
            .unwrap()
            .is_none());
        assert!(store
            .delete_comment("note-1", "missing", 32)
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_comment_without_an_identity_key_reads_back_as_legacy() {
        // Migration 5 leaves the column NULL so pre-N89 rows can be recognised
        // and judged by their author name instead of a key they never had.
        let store = Store::open_in_memory().unwrap();
        let root = CommentRecord::root("legacy", vec![1], "正文", "旧评论", "alice", 10);
        assert!(store.insert_comment("note-1", &root, None).unwrap());
        let author = store.comment_author("note-1", "legacy").unwrap().unwrap();
        assert_eq!(author.author, "alice");
        assert_eq!(author.key, None);
    }
}
