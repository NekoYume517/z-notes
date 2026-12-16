//! Tauri commands for note CRUD and cursor-paginated listing (N8).
//!
//! Thin wrappers over `znotes_core::note`. Errors reuse the tree error mapping
//! because both modules share [`znotes_core::tree::TreeError`].
//!
//! N48 adds [`note_directory`]: the base every attachment `href` in a note's
//! body is relative to. Since attachment bytes live in the database and are
//! materialized into a rebuildable cache, this returns the note's **cache**
//! directory (`.znotes/cache/attachments/<id>`, see
//! [`znotes_core::attachments::attachment_cache_dir`]) rather than the note's
//! logical place in the tree. The editor's `noteDir` therefore keeps resolving
//! `assets/<name>` after the note is moved or renamed.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::block::BlockInput;
use znotes_core::db::{open_db, Block};
use znotes_core::note::{self as core_note, Note, NoteCursor, NotePage, NoteQuery, NoteSort, NoteSummary};

use super::attachments::{map_attachment_error, notes_dir, vault_root};
use super::tree::{map_open_error, map_tree_error};
use super::views::NodeDto;
use super::AppError;

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One content block of a note as exposed to the UI.
///
/// Every field a [`SaveBlockDto`] can carry is mirrored here so a
/// `get_note → edit → save_note` round trip is lossless: `props` keeps the
/// heading level, task state or code language, and `parent_block_id` keeps the
/// nesting instead of flattening it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteBlockDto {
    pub id: i32,
    pub uid: String,
    pub block_type: String,
    pub sort: i32,
    pub content: String,
    /// JSON object of block-specific properties (`{}` when empty).
    pub props: String,
    /// Rowid of the parent block within the same note; `None` for top level.
    pub parent_block_id: Option<i32>,
}

impl From<Block> for NoteBlockDto {
    fn from(block: Block) -> Self {
        Self {
            id: block.id as i32,
            uid: block.uid,
            block_type: block.block_type,
            sort: block.sort as i32,
            content: block.content,
            props: block.props,
            parent_block_id: block.parent_block_id.map(|parent| parent as i32),
        }
    }
}

/// One block supplied to [`save_note`].
///
/// This is deliberately not [`NoteBlockDto`]: a save describes the desired
/// document, so `sort` and `props` may be omitted (the array index and `{}`
/// stand in) and `id` is advisory because a wholesale replace allocates new
/// rowids. Pass the existing `uid` to keep a block's identity (links reference
/// it); omit it for a block the backend should mint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SaveBlockDto {
    /// Rowid of the stored block this row replaces, if any (ids are re-assigned).
    pub id: Option<i32>,
    /// Stable uid to keep; omit to let the backend allocate one.
    pub uid: Option<String>,
    pub block_type: String,
    /// Position within the note; omit to use the array index.
    pub sort: Option<i32>,
    pub content: String,
    /// JSON object of block-specific properties; omit for `{}`.
    pub props: Option<String>,
    /// Rowid of the parent block within the same note.
    pub parent_block_id: Option<i32>,
}

impl SaveBlockDto {
    /// Convert to the core input, defaulting `sort` to `index` and props to `{}`.
    fn into_input(self, index: usize) -> BlockInput {
        BlockInput {
            uid: self.uid,
            parent_block_id: self.parent_block_id.map(i64::from),
            block_type: self.block_type,
            sort: self.sort.map(i64::from).unwrap_or(index as i64),
            content: self.content,
            props: self.props.unwrap_or_else(|| "{}".to_string()),
        }
    }
}

/// A note: its node plus ordered blocks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteDto {
    pub node: NodeDto,
    pub blocks: Vec<NoteBlockDto>,
}

impl From<Note> for NoteDto {
    fn from(note: Note) -> Self {
        Self {
            node: NodeDto::from(note.node),
            blocks: note.blocks.into_iter().map(NoteBlockDto::from).collect(),
        }
    }
}

/// A note-list row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteSummaryDto {
    pub id: i32,
    pub uid: String,
    pub parent_id: Option<i32>,
    pub title: String,
    pub sort: i32,
    pub created_at: String,
    pub updated_at: String,
}

impl From<NoteSummary> for NoteSummaryDto {
    fn from(summary: NoteSummary) -> Self {
        Self {
            id: summary.id as i32,
            uid: summary.uid,
            parent_id: summary.parent_id.map(|parent| parent as i32),
            title: summary.title,
            sort: summary.sort as i32,
            created_at: summary.created_at,
            updated_at: summary.updated_at,
        }
    }
}

/// Opaque pagination cursor echoed back by the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteCursorDto {
    pub sort_value: String,
    pub id: i32,
}

impl From<NoteCursor> for NoteCursorDto {
    fn from(cursor: NoteCursor) -> Self {
        Self {
            sort_value: cursor.sort_value,
            id: cursor.id as i32,
        }
    }
}

impl From<&NoteCursorDto> for NoteCursor {
    fn from(dto: &NoteCursorDto) -> Self {
        Self {
            sort_value: dto.sort_value.clone(),
            id: i64::from(dto.id),
        }
    }
}

/// One page of the note list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NotePageDto {
    pub notes: Vec<NoteSummaryDto>,
    pub next_cursor: Option<NoteCursorDto>,
    pub has_more: bool,
}

impl From<NotePage> for NotePageDto {
    fn from(page: NotePage) -> Self {
        Self {
            notes: page.notes.into_iter().map(NoteSummaryDto::from).collect(),
            next_cursor: page.next_cursor.map(NoteCursorDto::from),
            has_more: page.has_more,
        }
    }
}

/// The input for one note-list page request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct ListNotesInputDto {
    /// `updated` | `title` | `created` (blank defaults to `updated`).
    pub sort: String,
    pub desc: bool,
    pub limit: u32,
    /// Cursor from the previous page; omit to start at the beginning.
    pub cursor: Option<NoteCursorDto>,
}

impl ListNotesInputDto {
    fn to_query(&self) -> Result<NoteQuery, AppError> {
        let sort = NoteSort::parse(&self.sort).map_err(map_tree_error)?;
        Ok(NoteQuery {
            sort,
            desc: self.desc,
            limit: self.limit,
            cursor: self.cursor.as_ref().map(NoteCursor::from),
        })
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Create a note under `parent_id` and return it.
///
/// Notes cannot live at the root: a `None` parent is routed to the vault's
/// root `默认` folder (created when missing).
#[tauri::command]
pub fn create_note(
    db_path: String,
    parent_id: Option<i32>,
    title: String,
    content: Option<String>,
    note_type: Option<String>,
) -> Result<NoteDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let kind = znotes_core::db::node_type::NoteType::parse(note_type.as_deref().unwrap_or("text"))
        .map_err(super::notetype::map_note_type_error)?;
    let parent_id = match parent_id {
        Some(id) => Some(i64::from(id)),
        None => Some(
            znotes_core::default_folder::ensure_default_folder(&conn)
                .map_err(map_tree_error)?
                .id,
        ),
    };
    core_note::create_typed_note(&conn, parent_id, &title, content.as_deref(), kind)
        .map(NoteDto::from)
        .map_err(map_tree_error)
}

/// Read a note together with its blocks.
///
/// Before reading, the note's attachment rows are linked to their blobs
/// (backfilling legacy rows from disk), missing cache files are rebuilt, stale
/// hrefs are rewritten and legacy HEIC/HEIF files are converted to JPEG
/// ([`znotes_core::attachments::materialize_note_attachments`]). The pass is
/// best-effort: a failure is logged and the note is still returned, because an
/// attachment repair must never make the note unopenable.
#[tauri::command]
pub fn get_note(db_path: String, id: i32) -> Result<NoteDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let root = vault_root(&db_path);
    let dir = notes_dir(&root);
    if let Err(error) =
        znotes_core::attachments::materialize_note_attachments(&conn, &root, i64::from(id), &dir)
    {
        eprintln!(
            "get_note({id}): attachment materialization failed: {}",
            map_attachment_error(error)
        );
    }
    core_note::get_note(&conn, i64::from(id))
        .map(NoteDto::from)
        .map_err(map_tree_error)
}

/// Replace a note's whole block set and return the stored note.
///
/// The replace runs in one transaction: on any error the previous body is left
/// untouched. `sort` defaults to the array position, `props` to `{}`; an input
/// `uid` is kept so wiki links survive the save. The node's `updated_at` is
/// advanced, which is the stamp the N14 versioned save expects back.
#[tauri::command]
pub fn save_note(db_path: String, id: i32, blocks: Vec<SaveBlockDto>) -> Result<NoteDto, AppError> {
    let inputs: Vec<BlockInput> = blocks
        .into_iter()
        .enumerate()
        .map(|(index, block)| block.into_input(index))
        .collect();
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_note::save_note(&conn, i64::from(id), &inputs)
        .map(NoteDto::from)
        .map_err(map_tree_error)
}

/// Rename a note and return the updated note.
#[tauri::command]
pub fn update_note_title(db_path: String, id: i32, title: String) -> Result<NoteDto, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_note::update_note_title(&conn, i64::from(id), &title)
        .map(NoteDto::from)
        .map_err(map_tree_error)
}

/// List one page of notes, ordered by `sort` and continued from `cursor`.
#[tauri::command]
pub fn list_notes(db_path: String, page: ListNotesInputDto) -> Result<NotePageDto, AppError> {
    let query = page.to_query()?;
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_note::list_notes(&conn, &query)
        .map(NotePageDto::from)
        .map_err(map_tree_error)
}

/// The vault-relative base directory of a note's attachment hrefs.
///
/// Since attachments are stored in the database and materialized into a cache,
/// this is `.znotes/cache/attachments/<id>` — independent of the note's
/// position or title. The editor resolves `assets/x.png` against it, and
/// [`znotes_core::attachments::materialize_note_attachments`] (run by
/// [`get_note`]) guarantees the file exists there before the note is shown.
/// The cache can be deleted at any time; opening the note rebuilds it.
///
/// Export no longer depends on this directory: it writes each attachment next
/// to the exported note from the `blobs` table.
#[tauri::command]
pub fn note_directory(db_path: String, id: i32) -> Result<String, AppError> {
    // Keep the open/migrate check so a bad database still surfaces here.
    let _conn = open_db(&db_path).map_err(map_open_error)?;
    Ok(znotes_core::attachments::attachment_cache_dir(i64::from(id)))
}

/// Collects the note commands for the shared tauri-specta builder.
pub fn collect() -> tauri_specta::Commands<tauri::Wry> {
    tauri_specta::collect_commands![
        create_note,
        get_note,
        save_note,
        update_note_title,
        list_notes,
        note_directory
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored_block() -> Block {
        Block {
            id: 7,
            uid: "block-uid".to_string(),
            node_id: 3,
            parent_block_id: Some(2),
            block_type: "heading".to_string(),
            sort: 1,
            content: "Title".to_string(),
            props: r#"{"level":2}"#.to_string(),
            created_at: "2026-12-10T00:00:00.000Z".to_string(),
            updated_at: "2026-12-10T00:00:00.000Z".to_string(),
        }
    }

    #[test]
    fn note_block_dto_keeps_props_and_parent() {
        let dto = NoteBlockDto::from(stored_block());
        assert_eq!(dto.props, r#"{"level":2}"#);
        assert_eq!(dto.parent_block_id, Some(2));
        assert_eq!(dto.block_type, "heading");
    }

    #[test]
    fn save_block_dto_defaults_to_array_index_and_empty_props() {
        let input = SaveBlockDto {
            id: None,
            uid: None,
            block_type: "paragraph".into(),
            sort: None,
            content: "body".into(),
            props: None,
            parent_block_id: None,
        }
        .into_input(4);
        assert_eq!(input.sort, 4);
        assert_eq!(input.props, "{}");
    }
}
