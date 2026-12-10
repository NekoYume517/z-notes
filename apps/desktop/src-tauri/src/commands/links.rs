//! Tauri commands for wiki-link backlinks, unresolved links, completion and
//! rename repair (N17).
//!
//! Thin wrappers over [`znotes_core::index::backlinks`]. Every command opens the
//! vault's index database by path and translates the shared
//! [`znotes_core::tree::TreeError`] onto the unified [`AppError`] contract.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::index::backlinks::{self as core_links, Backlink, LinkCompletion, UnresolvedLink};

use super::tree::{map_open_error, map_tree_error};
use super::AppError;

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One note that links to the queried note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct BacklinkDto {
    pub note_id: i32,
    pub note_title: String,
    /// Raw `[[target]]` text used by the source link.
    pub target: String,
}

impl From<Backlink> for BacklinkDto {
    fn from(link: Backlink) -> Self {
        Self {
            note_id: link.note_id as i32,
            note_title: link.note_title,
            target: link.target,
        }
    }
}

/// An outgoing link whose target does not resolve to any note.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct UnresolvedLinkDto {
    pub target: String,
    pub block_uid: String,
}

impl From<UnresolvedLink> for UnresolvedLinkDto {
    fn from(link: UnresolvedLink) -> Self {
        Self {
            target: link.target,
            block_uid: link.block_uid,
        }
    }
}

/// A `[[` completion candidate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct LinkCompletionDto {
    pub note_id: i32,
    pub title: String,
}

/// One resolved note-to-note link, as the graph view consumes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct LinkEdgeDto {
    /// Note that contains the link.
    pub src_node_id: i32,
    /// Note the link resolves to.
    pub dst_node_id: i32,
}

impl From<LinkCompletion> for LinkCompletionDto {
    fn from(item: LinkCompletion) -> Self {
        Self {
            note_id: item.note_id as i32,
            title: item.title,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// List every resolved note-to-note link in the vault in one query.
///
/// The graph view needs the whole link set; calling [`list_backlinks`] once per
/// note would cost one `open_db` (PRAGMA + migration check) per note and block
/// the main thread for tens of seconds on a 10k-note vault.
#[tauri::command]
pub fn list_links(db_path: String) -> Result<Vec<LinkEdgeDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_links::list_all_links(&conn)
        .map(|rows| {
            rows.into_iter()
                .map(|(src_node_id, dst_node_id)| LinkEdgeDto {
                    src_node_id: src_node_id as i32,
                    dst_node_id: dst_node_id as i32,
                })
                .collect()
        })
        .map_err(map_tree_error)
}

/// List notes whose resolved links point at `note_id`.
#[tauri::command]
pub fn list_backlinks(db_path: String, note_id: i32) -> Result<Vec<BacklinkDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_links::backlinks(&conn, i64::from(note_id))
        .map(|rows| rows.into_iter().map(BacklinkDto::from).collect())
        .map_err(map_tree_error)
}

/// List outgoing links of `note_id` that do not resolve to a note yet.
#[tauri::command]
pub fn list_unresolved_links(
    db_path: String,
    note_id: i32,
) -> Result<Vec<UnresolvedLinkDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_links::unresolved_links(&conn, i64::from(note_id))
        .map(|rows| rows.into_iter().map(UnresolvedLinkDto::from).collect())
        .map_err(map_tree_error)
}

/// Fuzzy-match note titles for the `[[` autocomplete popup.
#[tauri::command]
pub fn complete_links(
    db_path: String,
    query: String,
    limit: u32,
) -> Result<Vec<LinkCompletionDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_links::complete(&conn, &query, limit)
        .map(|rows| rows.into_iter().map(LinkCompletionDto::from).collect())
        .map_err(map_tree_error)
}

/// Repair links that still spell `old_title` after a note was renamed.
///
/// Returns the number of link rows rewritten.
#[tauri::command]
pub fn retarget_links(
    db_path: String,
    note_id: i32,
    old_title: String,
) -> Result<u32, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let changed = core_links::retarget(&conn, &old_title, i64::from(note_id))
        .map_err(map_tree_error)?;
    Ok(u32::try_from(changed).unwrap_or(u32::MAX))
}

/// Collects the link commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        list_links,
        list_backlinks,
        list_unresolved_links,
        complete_links,
        retarget_links
    ]
}
