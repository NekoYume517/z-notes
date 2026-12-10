//! Versioned, idempotent schema migrations.
//!
//! The [`schema_version`] table records each applied migration. [`migrate`]
//! applies every migration newer than the recorded version inside a single
//! transaction, so a crash leaves the database at the previous version rather
//! than half-migrated. Running it twice is a no-op.

use rusqlite::Connection;

use super::schema::{SCHEMA_V1, SCHEMA_V2};
use super::DbError;

/// The newest schema version this build understands.
pub const LATEST_VERSION: u32 = 2;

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

    Ok(version)
}
