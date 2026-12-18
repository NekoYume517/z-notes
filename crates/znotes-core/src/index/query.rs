//! Paged full-text query read model (N11).
//!
//! [`crate::search`] owns routing, MATCH compilation and the tiered merge. This
//! module is the `index`-level read model the command layer consumes — the
//! search counterpart of [`crate::index::list`] — so the IPC surface never
//! reaches into the engine directly.
//!
//! ```text
//! search_notes(conn, query, limit, cursor) -> QueryPage { items, has_more, next_cursor, mode }
//! ```

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::search::{self, MatchKind, SearchHit, SearchMode, SearchOptions};
use crate::tree::TreeResult;

/// One page of ranked search results.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueryPage {
    /// Ranked hits: title matches first, then tags, then body matches.
    pub items: Vec<SearchHit>,
    /// Whether another page exists.
    pub has_more: bool,
    /// Offset cursor to request the next page, or `None` at the end.
    pub next_cursor: Option<String>,
    /// The index that answered this query (`prefix` / `bigram` / `substring`).
    pub mode: SearchMode,
}

/// Search the vault and return one page.
///
/// `limit = 0` falls back to [`search::DEFAULT_LIMIT`]; the engine rejects
/// limits above [`search::MAX_LIMIT`]. A blank query returns an empty page.
pub fn search_notes(
    conn: &Connection,
    query: &str,
    limit: u32,
    cursor: Option<&str>,
) -> TreeResult<QueryPage> {
    search_notes_with_options(conn, query, limit, cursor, &SearchOptions::default())
}

/// [`search_notes`] with explicit ordering and matched-field options.
pub fn search_notes_with_options(
    conn: &Connection,
    query: &str,
    limit: u32,
    cursor: Option<&str>,
    options: &SearchOptions,
) -> TreeResult<QueryPage> {
    let page = search::search_with_options(conn, query, limit, cursor, options)?;
    Ok(QueryPage {
        items: page.hits,
        has_more: page.has_more,
        next_cursor: page.next_cursor,
        mode: page.mode,
    })
}

/// Convenience predicate used by the UI: whether a hit matched in the title.
pub fn is_title_hit(hit: &SearchHit) -> bool {
    hit.matched == MatchKind::Title
}
