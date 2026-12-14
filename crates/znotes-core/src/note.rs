//! Database-backed note CRUD and cursor-paginated listing (N8).
//!
//! A note is a `nodes` row with `type = 'note'`; its body is the ordered set of
//! `blocks` rows that reference it. This module owns the write path the schema
//! layer left open:
//!
//! * [`create_note`] — insert a node plus its first paragraph block atomically.
//! * [`get_note`] — read a note together with its blocks.
//! * [`save_note`] — replace a note's whole block set in one transaction.
//! * [`update_note_title`] — rename the node.
//! * [`list_notes`] — cursor-paginated summaries ordered by `updated`, `title`
//!   or `created`.
//!
//! There is deliberately no Markdown import/export here (that is N34) and no
//! disk mapping: the database is the single source of truth.

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::db::block::{replace_blocks, BlockInput, SaveBlocksError};
use crate::db::{self, Block, Node};
use crate::db::node_type::NoteType;
use crate::tree::{TreeError, TreeResult};

/// A note and its ordered content blocks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Note {
    pub node: Node,
    pub blocks: Vec<Block>,
}

/// The lightweight projection used by the note list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteSummary {
    pub id: i64,
    pub uid: String,
    pub parent_id: Option<i64>,
    pub title: String,
    pub sort: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// Which column the note list is ordered by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteSort {
    /// Most-recently edited first (the default list order).
    Updated,
    /// Alphabetical by title.
    Title,
    /// Creation order.
    Created,
}

impl NoteSort {
    /// Parse the wire spelling (`updated`, `title`, `created`).
    pub fn parse(raw: &str) -> TreeResult<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "updated" => Ok(NoteSort::Updated),
            "title" => Ok(NoteSort::Title),
            "created" => Ok(NoteSort::Created),
            other => Err(TreeError::Invalid(format!(
                "unsupported note sort `{other}` (expected updated, title or created)"
            ))),
        }
    }

    fn column(self) -> &'static str {
        match self {
            NoteSort::Updated => "updated_at",
            NoteSort::Title => "title",
            NoteSort::Created => "created_at",
        }
    }
}

/// A stable pagination cursor: the sort value and id of the last row already
/// returned. Requesting the next page passes this back unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteCursor {
    pub sort_value: String,
    pub id: i64,
}

/// The parameters of one note-list page request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteQuery {
    pub sort: NoteSort,
    /// Descending order (newest / reverse-alphabetical first) when `true`.
    pub desc: bool,
    /// Maximum rows to return (must be `1..=MAX_LIMIT`).
    pub limit: u32,
    /// Resume point from a previous page; `None` starts at the beginning.
    pub cursor: Option<NoteCursor>,
}

/// The largest page size [`list_notes`] honours.
pub const MAX_LIMIT: u32 = 200;

/// One page of the note list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotePage {
    pub notes: Vec<NoteSummary>,
    /// Cursor to request the following page, or `None` at the end.
    pub next_cursor: Option<NoteCursor>,
    pub has_more: bool,
}

/// Create a note under `parent_id` with an initial paragraph block.
///
/// The node and its first block are inserted inside one transaction so a
/// failure cannot leave a note without a body. A blank title is rejected.
pub fn create_note(
    conn: &Connection,
    parent_id: Option<i64>,
    title: &str,
    content: Option<&str>,
) -> TreeResult<Note> {
    create_typed_note(conn, parent_id, title, content, NoteType::Text)
}

/// Persist the kind in the initial insert. No conversion or intermediate note.
pub fn create_typed_note(
    conn: &Connection,
    parent_id: Option<i64>,
    title: &str,
    content: Option<&str>,
    kind: NoteType,
) -> TreeResult<Note> {
    if let Some(parent) = parent_id {
        crate::tree::require_folder(conn, parent)?;
    }
    let title = title.trim();
    if title.is_empty() {
        return Err(TreeError::Invalid("note title must not be empty".into()));
    }
    let sort = next_note_sort(conn, parent_id)?;
    let node_uid = db::new_uid();
    let block_uid = db::new_uid();
    let body = content.unwrap_or("");

    // N59: make sure the body FTS triggers truncate oversized content before
    // the first block is written, otherwise the whole 5 MB body is indexed.
    crate::index::body::ensure_index_truncation(conn)?;

    let tx = conn.unchecked_transaction()?;
    tx.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort, note_type) \
         VALUES (?1, ?2, 'note', ?3, ?4, ?5)",
        params![node_uid, parent_id, title, sort, kind.as_str()],
    )?;
    let node_id = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
        params![block_uid, node_id, body],
    )?;
    tx.commit()?;

    get_note(conn, node_id)
}

/// Read a note (its node plus blocks). Yields [`TreeError::NotFound`] when the
/// id is missing, soft-deleted, or not a note.
pub fn get_note(conn: &Connection, id: i64) -> TreeResult<Note> {
    let node = crate::tree::get_node(conn, id)?;
    if node.node_type != "note" {
        return Err(TreeError::NotFound(format!("note {id}")));
    }
    let blocks = db::block::blocks_for_node(conn, id)?;
    Ok(Note { node, blocks })
}

/// Replace a note's whole block set with `blocks`, in array order.
///
/// The editor saves a document as a whole, so this is a wholesale replace: all
/// existing blocks of `id` are deleted and the supplied rows inserted inside one
/// transaction. `type`, `content`, `props`, `sort` and `parent_block_id` are kept
/// as given, and an input `uid` is reused so wiki links keep resolving (see
/// [`replace_blocks`] for the parent-id mapping).
///
/// The node's `updated_at` is advanced with the same SQLite stamp shape
/// [`crate::recovery::save_note_body`] writes, and strictly past its previous
/// value, so the N14 version check (`expected_mtime` vs `nodes.updated_at`)
/// still detects a stale editor after a block save.
///
/// Deleting the old block rows cascades to their `links` rows, so after the
/// save commits this rebuilds the note's outgoing-link index block by block
/// (the same repair [`crate::recovery::save_note_body`] does). An unchanged
/// body therefore keeps exactly the links it had before the save.
///
/// A missing, soft-deleted or non-note id is [`TreeError::NotFound`]; a block
/// tree that cannot be stored (parent outside the note, duplicate uid, a uid
/// owned by another note, or a cyclic parent chain) is [`TreeError::Invalid`].
pub fn save_note(conn: &Connection, id: i64, blocks: &[BlockInput]) -> TreeResult<Note> {
    // Validates existence, `type = 'note'` and the soft-delete flag.
    get_note(conn, id)?;

    // N59: install/refresh the truncating FTS triggers *before* the transaction
    // below; the replace deletes the old rows (whose index entries must be
    // replayed with the same prefix the triggers now use) and inserts new ones.
    crate::index::body::ensure_index_truncation(conn)?;

    let tx = conn.unchecked_transaction()?;

    let current: String =
        tx.query_row("SELECT updated_at FROM nodes WHERE id = ?1", [id], |row| {
            row.get(0)
        })?;
    // Strictly increasing, same `%Y-%m-%dT%H:%M:%fZ` shape as recovery.rs.
    let next: String = tx.query_row(
        "SELECT CASE \
             WHEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') > ?1 \
             THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
             ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ?1, '+0.001 seconds') \
         END",
        [&current],
        |row| row.get(0),
    )?;
    tx.execute(
        "UPDATE nodes SET updated_at = ?1 WHERE id = ?2",
        params![next, id],
    )?;

    replace_blocks(&tx, id, blocks).map_err(map_save_blocks_error)?;

    tx.commit()?;

    let note = get_note(conn, id)?;
    // The replace above deleted the old rows, and `links` rows cascade with
    // them, so the note's outgoing links must be rebuilt from the bodies now
    // stored. The save is already committed: a reindex failure cannot roll it
    // back, so it is ignored here exactly like `recovery::save_note_body`.
    for block in &note.blocks {
        let _ = crate::index::backlinks::reindex_block(conn, block.id, &block.content);
    }

    // N79: an inline `#tag` in the new body becomes a real tag assignment.
    // Best-effort like the reindex above — the save is already durable, so a
    // tag-sync hiccup must not report the save as failed.
    let text = note
        .blocks
        .iter()
        .map(|block| block.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let _ = crate::tags::sync_inline_tags(conn, id, &text);

    Ok(note)
}

fn map_save_blocks_error(error: SaveBlocksError) -> TreeError {
    match error {
        SaveBlocksError::Invalid(message) => TreeError::Invalid(message),
        SaveBlocksError::Sqlite(error) => TreeError::Sqlite(error),
    }
}

/// Rename a note's node, stamping `updated_at`. Returns the full note.
pub fn update_note_title(conn: &Connection, id: i64, title: &str) -> TreeResult<Note> {
    get_note(conn, id)?;
    let title = title.trim();
    if title.is_empty() {
        return Err(TreeError::Invalid("note title must not be empty".into()));
    }
    conn.execute(
        "UPDATE nodes SET title = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
         WHERE id = ?2",
        params![title, id],
    )?;
    get_note(conn, id)
}

/// List one page of notes.
///
/// Ordering is by the chosen column and then id (the tie-breaker that makes the
/// cursor stable), in the requested direction. The cursor is exclusive: the
/// next page continues immediately after the last row of the previous page.
pub fn list_notes(conn: &Connection, query: &NoteQuery) -> TreeResult<NotePage> {
    if query.limit == 0 {
        return Err(TreeError::Invalid("limit must be greater than 0".into()));
    }
    if query.limit > MAX_LIMIT {
        return Err(TreeError::Invalid(format!(
            "limit must not exceed {MAX_LIMIT}"
        )));
    }

    let column = query.sort.column();
    let direction = if query.desc { "DESC" } else { "ASC" };
    let comparison = if query.desc { "<" } else { ">" };
    let fetch = i64::from(query.limit) + 1;

    let base = "SELECT id, uid, parent_id, title, sort, created_at, updated_at \
                FROM nodes WHERE deleted = 0 AND type = 'note'";

    let notes: Vec<NoteSummary> = match &query.cursor {
        Some(cursor) => {
            let sql = format!(
                "{base} AND ({column} {comparison} ?1 OR ({column} = ?1 AND id {comparison} ?2)) \
                 ORDER BY {column} {direction}, id {direction} LIMIT ?3"
            );
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![cursor.sort_value, cursor.id, fetch], map_summary)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        }
        None => {
            let sql =
                format!("{base} ORDER BY {column} {direction}, id {direction} LIMIT ?1");
            let mut stmt = conn.prepare(&sql)?;
            let rows = stmt
                .query_map(params![fetch], map_summary)?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        }
    };

    let has_more = notes.len() > query.limit as usize;
    let mut notes = notes;
    if has_more {
        notes.truncate(query.limit as usize);
    }
    let next_cursor = if has_more {
        notes.last().map(|summary| NoteCursor {
            sort_value: sort_value(query.sort, summary),
            id: summary.id,
        })
    } else {
        None
    };

    Ok(NotePage {
        notes,
        next_cursor,
        has_more,
    })
}

fn sort_value(sort: NoteSort, summary: &NoteSummary) -> String {
    match sort {
        NoteSort::Updated => summary.updated_at.clone(),
        NoteSort::Title => summary.title.clone(),
        NoteSort::Created => summary.created_at.clone(),
    }
}

fn map_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteSummary> {
    Ok(NoteSummary {
        id: row.get(0)?,
        uid: row.get(1)?,
        parent_id: row.get(2)?,
        title: row.get(3)?,
        sort: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

/// Next sort value for a note created under `parent_id`.
fn next_note_sort(conn: &Connection, parent_id: Option<i64>) -> TreeResult<i64> {
    let next: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort), -1) + 1 FROM nodes WHERE parent_id IS ?1",
        [parent_id],
        |row| row.get(0),
    )?;
    Ok(next)
}
