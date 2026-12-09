//! Paged note-list query (N9).
//!
//! This module is the read-side companion to N8's cursor pagination in
//! [`crate::note::list_notes`]. It reuses that query unchanged for the page
//! window and adds the one thing a virtualized list needs up front: the total
//! number of notes, so the UI can size its scrollbar and decide whether to keep
//! fetching.
//!
//! The contract is intentionally narrow:
//!
//! ```text
//! list_notes(conn, filter, cursor, limit) -> Page { items, total, next_cursor }
//! ```
//!
//! * `filter` carries the sort column (`updated` / `title` / `created`) and the
//!   direction.
//! * `cursor` is the opaque resume point returned by the previous page.
//! * `limit` caps the rows in `items`; `total` is always the full count, even on
//!   later pages, so the frontend never has to recompute it.
//!
//! The default first-screen page size is [`DEFAULT_PAGE_SIZE`] (120 rows), which
//! is what the desktop shell requests on open.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::note::{self, NoteCursor, NoteQuery, NoteSort, NoteSummary};
use crate::tree::TreeResult;

/// Rows fetched for the first screen by default.
pub const DEFAULT_PAGE_SIZE: u32 = 120;

/// The sort configuration for a note-list page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListFilter {
    /// Column the list is ordered by.
    pub sort: NoteSort,
    /// Descending order (newest / reverse-alphabetical first) when `true`.
    pub desc: bool,
}

impl Default for ListFilter {
    fn default() -> Self {
        Self {
            sort: NoteSort::Updated,
            desc: true,
        }
    }
}

impl ListFilter {
    /// Build a filter from the wire spelling of the sort key.
    pub fn parse(sort: &str, desc: bool) -> TreeResult<Self> {
        Ok(Self {
            sort: NoteSort::parse(sort)?,
            desc,
        })
    }
}

/// One page of the note list plus the total number of notes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Page {
    /// The rows on this page, in the requested order.
    pub items: Vec<NoteSummary>,
    /// Total number of notes in the vault (across all pages).
    pub total: u32,
    /// Cursor to request the following page, or `None` when this is the last.
    pub next_cursor: Option<NoteCursor>,
}

/// Count every live note.
///
/// `deleted = 0 AND type = 'note'` is served by the `idx_nodes_type` index, so
/// this stays a cheap index scan no matter how large the vault grows.
pub fn count_notes(conn: &Connection) -> TreeResult<u32> {
    let total: i64 = conn.query_row(
        "SELECT COUNT(*) FROM nodes WHERE deleted = 0 AND type = 'note'",
        [],
        |row| row.get(0),
    )?;
    Ok(u32::try_from(total).unwrap_or(u32::MAX))
}

/// List one page of notes, ordered per `filter` and continued from `cursor`.
///
/// The paging itself is delegated to [`crate::note::list_notes`] so both the
/// note-list command and this one share a single ordering/cursor implementation;
/// this layer only wraps the result with the total count.
pub fn list_notes(
    conn: &Connection,
    filter: &ListFilter,
    cursor: Option<&NoteCursor>,
    limit: u32,
) -> TreeResult<Page> {
    let query = NoteQuery {
        sort: filter.sort,
        desc: filter.desc,
        limit,
        cursor: cursor.cloned(),
    };
    let page = note::list_notes(conn, &query)?;
    let total = count_notes(conn)?;
    Ok(Page {
        items: page.notes,
        total,
        next_cursor: page.next_cursor,
    })
}
