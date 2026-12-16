//! Default folder for notes.
//!
//! Notes always live inside a folder — the root level only holds folders. Every
//! vault has a root folder titled [`DEFAULT_FOLDER_TITLE`] (`默认`) that owns
//! quick-capture notes and any note created or restored without a parent. On
//! open, [`adopt_root_notes`] creates that folder when missing and moves every
//! legacy root-level note (trashed rows included) into it, preserving their
//! relative order.

use rusqlite::{params, Connection, OptionalExtension};

use crate::db::Node;
use crate::tree::{self, TreeResult};

/// Title of the root folder that holds notes without an explicit folder.
pub const DEFAULT_FOLDER_TITLE: &str = "默认";

/// The live root folder titled `默认`, if one exists.
pub fn find_default_folder(conn: &Connection) -> TreeResult<Option<Node>> {
    let id: Option<i64> = conn
        .query_row(
            "SELECT id FROM nodes \
             WHERE parent_id IS NULL AND type = 'folder' AND title = ?1 AND deleted = 0 \
             ORDER BY sort, id LIMIT 1",
            [DEFAULT_FOLDER_TITLE],
            |row| row.get(0),
        )
        .optional()?;
    match id {
        Some(id) => Ok(Some(tree::get_node(conn, id)?)),
        None => Ok(None),
    }
}

/// Find the root `默认` folder, creating it when missing.
pub fn ensure_default_folder(conn: &Connection) -> TreeResult<Node> {
    if let Some(folder) = find_default_folder(conn)? {
        return Ok(folder);
    }
    tree::create_node(conn, None, "folder", DEFAULT_FOLDER_TITLE)
}

/// Move every root-level note into the `默认` folder and return how many moved.
///
/// Soft-deleted notes are moved too, so a later restore lands inside the
/// default folder instead of the forbidden root level. The notes keep their
/// relative order and are appended after any notes already in the folder.
/// Idempotent: a vault without root notes is left untouched (the folder is
/// still ensured).
pub fn adopt_root_notes(conn: &Connection) -> TreeResult<usize> {
    let folder = ensure_default_folder(conn)?;
    let root_notes: Vec<i64> = {
        let mut stmt = conn.prepare(
            "SELECT id FROM nodes \
             WHERE parent_id IS NULL AND type = 'note' \
             ORDER BY sort, id",
        )?;
        let ids = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        ids
    };
    if root_notes.is_empty() {
        return Ok(0);
    }

    let tx = conn.unchecked_transaction()?;
    let mut sort: i64 = tx.query_row(
        "SELECT COALESCE(MAX(sort), -1) + 1 FROM nodes WHERE parent_id = ?1",
        [folder.id],
        |row| row.get(0),
    )?;
    for id in &root_notes {
        tx.execute(
            "UPDATE nodes SET parent_id = ?1, sort = ?2 WHERE id = ?3",
            params![folder.id, sort, id],
        )?;
        sort += 1;
    }
    tx.commit()?;
    Ok(root_notes.len())
}
