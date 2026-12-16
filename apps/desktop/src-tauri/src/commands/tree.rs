//! Tauri commands for the database-backed page tree (N8).
//!
//! Thin wrappers over `znotes_core::tree`: each opens the vault's index
//! database by path, runs the core operation, and translates
//! [`znotes_core::tree::TreeError`] onto the shared [`AppError`] contract.
//!
//! Wire types live here (not in the Tauri-free core crate) because they need
//! `specta::Type` for binding generation.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::{open_db, DbError};
use znotes_core::tree::{self as core_tree, TreeEntry, TreeError};

use super::views::NodeDto;
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One node in a flattened, depth-first tree listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct TreeEntryDto {
    pub node: NodeDto,
    /// Nesting level (`0` for a root), for indentation in the frontend.
    pub depth: i32,
}

impl From<TreeEntry> for TreeEntryDto {
    fn from(entry: TreeEntry) -> Self {
        Self {
            node: NodeDto::from(entry.node),
            depth: entry.depth,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

/// Map a core [`TreeError`] onto the shared [`AppError`] contract.
pub(crate) fn map_tree_error(error: TreeError) -> AppError {
    match error {
        TreeError::Invalid(message) => AppError::new(ErrorCode::InvalidQuery, message),
        TreeError::NotFound(what) => AppError::new(ErrorCode::NotFound, format!("{what} not found")),
        TreeError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        TreeError::Db(error) => map_db_error(error),
        TreeError::Trash(error) => super::trash::map_trash_error(error),
    }
}

pub(crate) fn map_db_error(error: DbError) -> AppError {
    match error {
        DbError::Io(io) => AppError::with_detail(ErrorCode::Io, "database I/O error", io.to_string()),
        other => AppError::with_detail(ErrorCode::Internal, "database error", other.to_string()),
    }
}

pub(crate) fn map_open_error(error: DbError) -> AppError {
    AppError::with_detail(
        ErrorCode::Io,
        "failed to open the index database",
        error.to_string(),
    )
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// List the whole non-deleted tree in depth-first order with each node's depth.
#[tauri::command]
pub fn list_tree(db_path: String) -> Result<Vec<TreeEntryDto>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let entries = core_tree::list_tree(&conn).map_err(map_tree_error)?;
    Ok(entries.into_iter().map(TreeEntryDto::from).collect())
}

/// Create a node under `parent_id` (`None` for a root) and return it.
///
/// Notes cannot live at the root, so a note created without a parent is routed
/// to the vault's root `默认` folder.
#[tauri::command]
pub fn create_node(
    db_path: String,
    parent_id: Option<i32>,
    node_type: String,
    title: String,
) -> Result<NodeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let parent_id = parent_id.map(i64::from);
    let parent_id = if node_type.trim() == "note" && parent_id.is_none() {
        Some(
            znotes_core::default_folder::ensure_default_folder(&conn)
                .map_err(map_tree_error)?
                .id,
        )
    } else {
        parent_id
    };
    core_tree::create_node(&conn, parent_id, &node_type, &title)
        .map(NodeDto::from)
        .map_err(map_tree_error)
}

/// Rename a node and return the updated row.
#[tauri::command]
pub fn rename_node(db_path: String, id: i32, title: String) -> Result<NodeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tree::rename_node(&conn, i64::from(id), &title)
        .map(NodeDto::from)
        .map_err(map_tree_error)
}

/// Set a node's creation timestamp (UTC ISO-8601) and return the updated row.
#[tauri::command]
pub fn set_node_created_at(
    db_path: String,
    id: i32,
    created_at: String,
) -> Result<NodeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tree::set_node_created_at(&conn, i64::from(id), &created_at)
        .map(NodeDto::from)
        .map_err(map_tree_error)
}

/// Move a node under a new parent (`None` for the root) and return it.
///
/// Notes cannot be moved to the root level; folder moves to the root are fine.
#[tauri::command]
pub fn move_node(
    db_path: String,
    id: i32,
    new_parent_id: Option<i32>,
) -> Result<NodeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let id = i64::from(id);
    if new_parent_id.is_none() {
        let node = core_tree::get_node(&conn, id).map_err(map_tree_error)?;
        if node.node_type == "note" {
            return Err(AppError::new(
                ErrorCode::InvalidQuery,
                "根目录不能放置笔记，请选择文件夹",
            ));
        }
    }
    core_tree::move_node(&conn, id, new_parent_id.map(i64::from))
        .map(NodeDto::from)
        .map_err(map_tree_error)
}

/// Set a node's sort position among its siblings and return it.
#[tauri::command]
pub fn reorder_node(db_path: String, id: i32, new_sort: i32) -> Result<NodeDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tree::reorder_node(&conn, i64::from(id), i64::from(new_sort))
        .map(NodeDto::from)
        .map_err(map_tree_error)
}

/// Move a node and its whole subtree into the trash (soft delete).
///
/// Returns whether the node was moved there; `false` means it did not exist or
/// was already trashed. Nothing is destroyed: `list_trash` shows the item and
/// `restore_trash` brings it back.
#[tauri::command]
pub fn delete_node(db_path: String, id: i32) -> Result<bool, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tree::delete_node(&conn, &db_path, i64::from(id)).map_err(map_tree_error)
}

/// Collects the tree commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        list_tree,
        create_node,
        rename_node,
        set_node_created_at,
        move_node,
        reorder_node,
        delete_node
    ]
}
