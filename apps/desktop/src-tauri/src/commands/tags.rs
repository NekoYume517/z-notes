//! Tauri commands for the hierarchical tag system and tag × folder filtering
//! (N18).
//!
//! Thin wrappers over [`znotes_core::tags`]. Tag definitions and colours live
//! in `tags.json` beside the index database (`<vault>/.znotes/tags.json`), while
//! assignments and cross-filtering run against the index database. Every
//! command returns the shared [`AppError`] envelope.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::open_db;
use znotes_core::tags::{
    self as core_tags, TagEntry, TagError, TagMatchMode, TagRegistry,
};

use super::tree::{map_db_error, map_open_error};
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One flattened tag-tree row, depth-first with an indentation depth.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct TagEntryDto {
    /// Canonical hierarchical path (`work/projects`).
    pub path: String,
    /// Last path segment, for display.
    pub name: String,
    /// Nesting level (`0` for a root).
    pub depth: i32,
    /// Optional `#rrggbb` colour from `tags.json`.
    pub color: Option<String>,
    /// Number of notes tagged with this tag or any descendant.
    pub count: i32,
}

impl From<TagEntry> for TagEntryDto {
    fn from(entry: TagEntry) -> Self {
        Self {
            path: entry.path,
            name: entry.name,
            depth: entry.depth,
            color: entry.color,
            count: entry.count as i32,
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

/// Map a core [`TagError`] onto the shared [`AppError`] contract.
pub(crate) fn map_tag_error(error: TagError) -> AppError {
    match error {
        TagError::Invalid(message) => AppError::new(ErrorCode::InvalidQuery, message),
        TagError::NotFound(what) => AppError::new(ErrorCode::NotFound, format!("{what} not found")),
        TagError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        TagError::Db(error) => map_db_error(error),
        TagError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "tags.json I/O error", error.to_string())
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

fn load_registry(db_path: &str) -> Result<TagRegistry, AppError> {
    let path = core_tags::tags_path_for_db(db_path);
    TagRegistry::load(&path).map_err(map_tag_error)
}

/// Recompute the flattened tag listing (with counts) after a mutation.
fn list_entries(
    db_path: &str,
    registry: &TagRegistry,
) -> Result<Vec<TagEntryDto>, AppError> {
    let conn = open_db(db_path).map_err(map_open_error)?;
    let counts = core_tags::tag_counts(&conn).map_err(map_tag_error)?;
    Ok(registry
        .flat_tree(&counts)
        .into_iter()
        .map(TagEntryDto::from)
        .collect())
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// List the whole tag tree in depth-first order with per-tag note counts.
#[tauri::command]
pub fn list_tags(db_path: String) -> Result<Vec<TagEntryDto>, AppError> {
    let registry = load_registry(&db_path)?;
    list_entries(&db_path, &registry)
}

/// Define a new tag (optionally coloured) and return the updated tree.
#[tauri::command]
pub fn create_tag(
    db_path: String,
    path: String,
    color: Option<String>,
) -> Result<Vec<TagEntryDto>, AppError> {
    let mut registry = load_registry(&db_path)?;
    registry.create(&path, color).map_err(map_tag_error)?;
    registry
        .save(core_tags::tags_path_for_db(&db_path))
        .map_err(map_tag_error)?;
    list_entries(&db_path, &registry)
}

/// Rename a tag (and its descendants), rewriting stored assignments.
#[tauri::command]
pub fn rename_tag(
    db_path: String,
    old_path: String,
    new_path: String,
) -> Result<Vec<TagEntryDto>, AppError> {
    let mut registry = load_registry(&db_path)?;
    let mapping = registry.rename(&old_path, &new_path).map_err(map_tag_error)?;
    registry
        .save(core_tags::tags_path_for_db(&db_path))
        .map_err(map_tag_error)?;

    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tags::rename_assignments(&conn, &mapping).map_err(map_tag_error)?;
    drop(conn);
    list_entries(&db_path, &registry)
}

/// Delete a tag and its descendants, removing them from every note.
#[tauri::command]
pub fn delete_tag(db_path: String, path: String) -> Result<Vec<TagEntryDto>, AppError> {
    let mut registry = load_registry(&db_path)?;
    let removed = registry.delete(&path).map_err(map_tag_error)?;
    registry
        .save(core_tags::tags_path_for_db(&db_path))
        .map_err(map_tag_error)?;

    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tags::delete_assignments(&conn, &removed).map_err(map_tag_error)?;
    drop(conn);
    list_entries(&db_path, &registry)
}

/// Assign a tag to a note (creating the tag definition if needed). Returns the
/// note's updated tag set.
#[tauri::command]
pub fn assign_tag(
    db_path: String,
    note_id: i32,
    tag: String,
) -> Result<Vec<String>, AppError> {
    let mut registry = load_registry(&db_path)?;
    let normalised = core_tags::normalize_tag(&tag).map_err(map_tag_error)?;
    if !registry.contains(&normalised) {
        registry
            .create(&normalised, None)
            .map_err(map_tag_error)?;
        registry
            .save(core_tags::tags_path_for_db(&db_path))
            .map_err(map_tag_error)?;
    }
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tags::assign_tag(&conn, i64::from(note_id), &normalised).map_err(map_tag_error)
}

/// Remove a tag from a note. Returns the note's updated tag set.
#[tauri::command]
pub fn unassign_tag(
    db_path: String,
    note_id: i32,
    tag: String,
) -> Result<Vec<String>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tags::unassign_tag(&conn, i64::from(note_id), &tag).map_err(map_tag_error)
}

/// Read the tags assigned to one note.
#[tauri::command]
pub fn list_note_tags(db_path: String, note_id: i32) -> Result<Vec<String>, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_tags::note_tags(&conn, i64::from(note_id)).map_err(map_tag_error)
}

/// Intersect a tag selection with a folder subtree and return matching note ids.
///
/// `node_id` limits the search to that node's subtree; omit it to search the
/// whole vault. A selected tag also matches its descendants. `mode` combines
/// multiple selected tags: `"all"` (default) requires every tag (AND), `"any"`
/// matches notes carrying at least one of them (OR).
#[tauri::command]
pub fn cross_filter_tags(
    db_path: String,
    tags: Vec<String>,
    node_id: Option<i32>,
    mode: Option<String>,
) -> Result<Vec<i32>, AppError> {
    let match_mode = match mode.as_deref().map(str::trim).unwrap_or("all") {
        "" | "all" | "and" => TagMatchMode::All,
        "any" | "or" => TagMatchMode::Any,
        other => {
            return Err(map_tag_error(TagError::Invalid(format!(
                "unknown tag match mode `{other}` (expected `all` or `any`)"
            ))))
        }
    };
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let ids = core_tags::cross_filter_with_mode(&conn, &tags, node_id.map(i64::from), match_mode)
        .map_err(map_tag_error)?;
    Ok(ids.into_iter().map(|id| id as i32).collect())
}

/// Collects the tag commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        list_tags,
        create_tag,
        rename_tag,
        delete_tag,
        assign_tag,
        unassign_tag,
        list_note_tags,
        cross_filter_tags
    ]
}
