//! Tauri command for the paged note list (N9).
//!
//! This is the virtualization-friendly sibling of `commands::notes::list_notes`:
//! it returns the same rows but also carries the vault-wide `total`, which the
//! frontend needs to size a windowed list before every row is loaded. Paging and
//! ordering are delegated to `znotes_core::index::list`, which in turn reuses the
//! N8 cursor query.
//!
//! The wire command is `list_notes_page` to avoid clashing with the existing
//! `list_notes`.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::index::list::{self as core_list, ListFilter};
use znotes_core::note::NoteCursor;

use super::notes::{NoteCursorDto, NoteSummaryDto};
use super::tree::{map_open_error, map_tree_error};
use super::AppError;

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// The sort configuration for a paged note-list request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteListFilterDto {
    /// `updated` | `title` | `created` (blank defaults to `updated`).
    pub sort: String,
    /// Descending order when `true`.
    pub desc: bool,
}

/// The input for one paged note-list request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ListNotesPageInputDto {
    /// Sort column plus direction.
    pub filter: NoteListFilterDto,
    /// Cursor from the previous page; omit to start at the beginning.
    pub cursor: Option<NoteCursorDto>,
    /// Maximum rows to return (0 falls back to [`core_list::DEFAULT_PAGE_SIZE`]).
    pub limit: u32,
}

/// One page of the note list plus the total note count.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteListPageDto {
    /// Rows on this page, in the requested order.
    pub items: Vec<NoteSummaryDto>,
    /// Total number of notes in the vault (across all pages).
    pub total: u32,
    /// Cursor to request the following page, or `null` on the last page.
    pub next_cursor: Option<NoteCursorDto>,
}

/* -------------------------------------------------------------------------- */
/* Command                                                                     */
/* -------------------------------------------------------------------------- */

/// List one page of notes with the vault-wide total, ordered per `filter`.
#[tauri::command]
pub fn list_notes_page(
    db_path: String,
    page: ListNotesPageInputDto,
) -> Result<NoteListPageDto, AppError> {
    let filter = ListFilter::parse(&page.filter.sort, page.filter.desc).map_err(map_tree_error)?;
    let limit = if page.limit == 0 {
        core_list::DEFAULT_PAGE_SIZE
    } else {
        page.limit
    };
    let cursor = page.cursor.as_ref().map(NoteCursor::from);
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let result = core_list::list_notes(&conn, &filter, cursor.as_ref(), limit)
        .map_err(map_tree_error)?;
    Ok(NoteListPageDto {
        items: result.items.into_iter().map(NoteSummaryDto::from).collect(),
        total: result.total,
        next_cursor: result.next_cursor.map(NoteCursorDto::from),
    })
}

/// Collects the paged note-list command for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![list_notes_page]
}
