//! Tauri command for full-text search (N11).
//!
//! A thin wrapper over [`znotes_core::index::query`], which in turn drives the
//! dual-index engine in [`znotes_core::search`]. The command opens the vault's
//! index database by path, runs the query, and translates the core error onto
//! the shared [`AppError`] contract.
//!
//! The wire shape is deliberately flat — `search(db_path, query, limit, cursor)`
//! rather than a nested request object — because the command palette calls it
//! on every keystroke and the frontend should not have to build a DTO for a
//! one-word query.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::index::query::{self as core_query, QueryPage};
use znotes_core::search::{SearchHit, SearchOptions, SearchTarget};

use super::tree::{map_open_error, map_tree_error};
use super::AppError;

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One match inside a note: a snippet around the matched span.
///
/// A body hit can carry several targets (every matching block, in document
/// order); title, tag and attachment hits carry a single target.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SearchTargetDto {
    /// Snippet around the matched span; matched text is wrapped in `[` `]`.
    pub snippet: String,
    /// Zero-based index of the highlighted span inside `snippet` that this
    /// target is anchored to, counting the rendered `[...]` spans in order.
    /// A window's leading context can contain other matches before the anchor,
    /// so this is where a caller must jump to open this target. Title / tag /
    /// attachment targets always use `0`.
    pub anchor: u32,
}

impl From<SearchTarget> for SearchTargetDto {
    fn from(target: SearchTarget) -> Self {
        Self {
            snippet: target.snippet,
            anchor: target.anchor as u32,
        }
    }
}

/// Which part of a note matched (`title` | `tag` | `body` | `attachment`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SearchHitDto {
    /// Note id.
    pub node_id: i32,
    /// Stable node uid.
    pub uid: String,
    pub title: String,
    /// `title` | `tag` | `body` | `attachment`.
    pub matched: String,
    /// Snippet around the matched span; matched text is wrapped in `[` `]`.
    pub snippet: String,
    /// Every matched target in the note: one per matching block in document
    /// order for body hits (at most `MAX_TARGETS`), a single entry for
    /// title / tag / attachment hits.
    pub targets: Vec<SearchTargetDto>,
    /// BM25 score (lower is better); `0` for tag hits and for multi-term hits
    /// (which are ordered by tier and note id).
    pub rank: f64,
}

impl From<SearchHit> for SearchHitDto {
    fn from(hit: SearchHit) -> Self {
        Self {
            node_id: hit.node_id as i32,
            uid: hit.uid,
            title: hit.title,
            matched: hit.matched.as_str().to_string(),
            snippet: hit.snippet,
            targets: hit.targets.into_iter().map(SearchTargetDto::from).collect(),
            rank: hit.rank,
        }
    }
}

/// One page of ranked search results.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SearchPageDto {
    /// Ranked hits: title matches first, then tags, then body matches.
    pub items: Vec<SearchHitDto>,
    /// Whether another page exists.
    pub has_more: bool,
    /// Offset cursor for the next page; `null` on the last page.
    pub next_cursor: Option<String>,
    /// The index that answered the query (`prefix` | `bigram` | `substring`).
    pub mode: String,
}

impl From<QueryPage> for SearchPageDto {
    fn from(page: QueryPage) -> Self {
        Self {
            items: page.items.into_iter().map(SearchHitDto::from).collect(),
            has_more: page.has_more,
            next_cursor: page.next_cursor,
            mode: page.mode.as_str().to_string(),
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Command                                                                     */
/* -------------------------------------------------------------------------- */

/// Search notes by title, body and tags.
///
/// A blank query returns an empty page (so the palette can call this on every
/// keystroke); `limit = 0` uses the core default of 50, and the core caps the
/// page at 200. `cursor` is the `next_cursor` echoed back from the previous
/// page.
///
/// `sort` picks the result order: `relevance` (the default), `updated` or
/// `created`. `fields` limits which tiers may produce hits: any subset of
/// `title`, `body`, `tag`, `attachment`; omitted or empty means all of them.
/// Both are optional so callers that only search keep the original behaviour.
#[tauri::command]
pub fn search(
    db_path: String,
    query: String,
    limit: u32,
    cursor: Option<String>,
    sort: Option<String>,
    fields: Option<Vec<String>>,
) -> Result<SearchPageDto, AppError> {
    let options = SearchOptions::parse(sort.as_deref(), fields.as_deref())
        .map_err(map_tree_error)?;
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let page = core_query::search_notes_with_options(
        &conn,
        &query,
        limit,
        cursor.as_deref(),
        &options,
    )
    .map_err(map_tree_error)?;
    Ok(SearchPageDto::from(page))
}

/// Collects the search command for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![search]
}
