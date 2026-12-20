//! Versioned, idempotent schema migrations.
//!
//! The [`schema_version`] table records each applied migration. [`migrate`]
//! applies every migration newer than the recorded version inside a single
//! transaction, so a crash leaves the database at the previous version rather
//! than half-migrated. Running it twice is a no-op.

use rusqlite::Connection;

use super::schema::{
    SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8,
    SCHEMA_V9, SCHEMA_V10,
};
use super::DbError;

/// The newest schema version this build understands.
pub const LATEST_VERSION: u32 = 10;

/// Bootstrap DDL for the version ledger itself.
const VERSION_TABLE: &str = r#"
CREATE TABLE IF NOT EXISTS schema_version (
    version    INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
"#;

/// Read the highest applied migration version (`0` for an empty database).
pub fn current_version(conn: &Connection) -> Result<u32, DbError> {
    conn.execute_batch(VERSION_TABLE)?;
    let version: u32 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_version",
        [],
        |row| row.get(0),
    )?;
    Ok(version)
}

/// Bring the database up to [`LATEST_VERSION`] and return the resulting
/// version.
///
/// Idempotent: when the database is already current nothing is executed. A
/// database from a newer build is rejected instead of being silently
/// downgraded.
pub fn migrate(conn: &mut Connection) -> Result<u32, DbError> {
    conn.execute_batch(VERSION_TABLE)?;
    // Migration 3's triggers call `cjk_bigrams()`, and its backfill calls it
    // directly. Register it before any schema statement runs so both a fresh
    // database and an upgraded one can execute the DDL below.
    crate::search::bigram::register(conn)?;
    let mut version = current_version(conn)?;

    if version > LATEST_VERSION {
        return Err(DbError::SchemaTooNew {
            found: version,
            supported: LATEST_VERSION,
        });
    }

    if version < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V1)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [1u32],
        )?;
        tx.commit()?;
        version = 1;
    }

    if version < 2 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V2)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [2u32],
        )?;
        tx.commit()?;
        version = 2;
    }

    if version < 3 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V3)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [3u32],
        )?;
        tx.commit()?;
        version = 3;
    }

    if version < 4 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V4)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [4u32],
        )?;
        tx.commit()?;
        version = 4;
    }

    if version < 5 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V5)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [5u32],
        )?;
        tx.commit()?;
        version = 5;
    }

    if version < 6 {
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V6)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [6u32],
        )?;
        tx.commit()?;
        version = 6;
    }

    if version < 7 {
        // Structure only: no bytes move and no existing row is rewritten.
        // `blob_hash` stays NULL on old rows and is backfilled lazily when a
        // note is opened (see `attachments::materialize_note_attachments`).
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V7)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [7u32],
        )?;
        tx.commit()?;
        version = 7;
    }

    if version < 8 {
        // Semantic embedding cache: append-only, no existing row changes.
        // Kept so vaults touched by an experimental semantic-graph build stay
        // readable after that feature is rolled back out of the app bundle.
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V8)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [8u32],
        )?;
        tx.commit()?;
        version = 8;
    }

    if version < 9 {
        // Data fix: legacy Markdown imports/exports stored notes as `page`,
        // which no note reader accepts. Rewrite those rows to `note` (see
        // `SCHEMA_V9`); `folder` and other types stay unchanged. Idempotent.
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V9)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [9u32],
        )?;
        tx.commit()?;
        version = 9;
    }

    if version < 10 {
        // AI usage accounting table (append-only, no existing row changes).
        let tx = conn.transaction()?;
        tx.execute_batch(SCHEMA_V10)?;
        tx.execute(
            "INSERT OR IGNORE INTO schema_version (version) VALUES (?1)",
            [10u32],
        )?;
        tx.commit()?;
        version = 10;
    }

    Ok(version)
}
