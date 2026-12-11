//! Tauri commands for note sub-types and type switching (N84).
//!
//! Thin wrappers over [`znotes_core::db::node_type`]. The UI needs three things
//! from the backend:
//!
//! * the stored type of the open note (to show the badge and menu selection);
//! * the outcome of a switch, including any lossy-switch warnings and the
//!   *migrated* note body, so the editor can refresh its blocks and the note
//!   list in one round trip instead of reading the note again;
//! * the shared [`AppError`] envelope for every failure.
//!
//! The core already owns the content migration and the whiteboard guard; this
//! module only maps the wire spellings and the error categories.

use serde::{Deserialize, Serialize};
use specta::Type;

use znotes_core::db::node_type::{self as core_type, NoteType, NoteTypeError, SwitchWarning};
use znotes_core::db::open_db;
use znotes_core::note as core_note;

use super::notes::NoteDto;
use super::tree::{map_db_error, map_open_error, map_tree_error};
use super::{AppError, ErrorCode};

/* -------------------------------------------------------------------------- */
/* Wire types                                                                  */
/* -------------------------------------------------------------------------- */

/// One warning a lossy switch returns, so the UI can explain what changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SwitchWarningDto {
    /// Stable machine-readable key (`order_lost`).
    pub code: String,
    /// Human sentence shown in the confirmation / result notice.
    pub message: String,
}

impl From<SwitchWarning> for SwitchWarningDto {
    fn from(warning: SwitchWarning) -> Self {
        Self {
            code: warning.code,
            message: warning.message,
        }
    }
}

/// The result of a real switch: the types, warnings, and refreshed note.
///
/// `note` is read after the switch transaction committed, so its blocks are the
/// migrated representation the target view renders. Returning it saves the
/// frontend a second `get_note` call and guarantees the badge, the blocks and
/// the list all describe the same committed state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct SetNoteTypeResultDto {
    /// The type the note had before the switch.
    pub from: String,
    /// The type the note has now.
    pub to: String,
    /// Lossy-switch warnings (empty for lossless switches).
    pub warnings: Vec<SwitchWarningDto>,
    /// The note after the switch, with its migrated blocks.
    pub note: NoteDto,
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

/// Map a core [`NoteTypeError`] onto the shared [`AppError`] contract.
pub(crate) fn map_note_type_error(error: NoteTypeError) -> AppError {
    match error {
        NoteTypeError::Invalid(message) => AppError::new(ErrorCode::InvalidQuery, message),
        NoteTypeError::NotFound(what) => {
            AppError::new(ErrorCode::NotFound, format!("{what} not found"))
        }
        NoteTypeError::Sqlite(error) => {
            AppError::with_detail(ErrorCode::Internal, "database error", error.to_string())
        }
        NoteTypeError::Db(error) => map_db_error(error),
        NoteTypeError::Blocks(error) => AppError::with_detail(
            ErrorCode::Internal,
            "failed to migrate note blocks",
            error.to_string(),
        ),
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Read a note's stored sub-type (`text`, `task`, `board`, `whiteboard`, `table`).
#[tauri::command]
pub fn get_note_type(db_path: String, id: i32) -> Result<String, AppError> {
    let conn = open_db(&db_path).map_err(map_open_error)?;
    core_type::get_note_type(&conn, i64::from(id))
        .map(|note_type| note_type.as_str().to_string())
        .map_err(map_note_type_error)
}

/// Switch a note's sub-type, migrating its blocks and returning the result.
///
/// A lossy switch (for example task → board grouping tasks by status) succeeds
/// and reports the warning(s); the UI asks for confirmation before calling this
/// when its local rules say the switch is lossy. The whiteboard guard is
/// enforced by the core and comes back as [`ErrorCode::InvalidQuery`] — the
/// note is left untouched in that case.
#[tauri::command]
pub fn set_note_type(
    db_path: String,
    id: i32,
    note_type: String,
) -> Result<SetNoteTypeResultDto, AppError> {
    let target = NoteType::parse(&note_type).map_err(map_note_type_error)?;
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let outcome =
        core_type::switch_note_type(&conn, i64::from(id), target).map_err(map_note_type_error)?;
    let note = core_note::get_note(&conn, i64::from(id)).map_err(map_tree_error)?;
    Ok(SetNoteTypeResultDto {
        from: outcome.from.as_str().to_string(),
        to: outcome.to.as_str().to_string(),
        warnings: outcome
            .warnings
            .into_iter()
            .map(SwitchWarningDto::from)
            .collect(),
        note: NoteDto::from(note),
    })
}

#[cfg(test)]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use znotes_core::db::block::BlockInput;
    use znotes_core::db::open_db;
    use znotes_core::note::{create_note, save_note};

    /// A throwaway database directory with a file-backed index inside it.
    fn temp_db_path() -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("znotes-notetype-{}-{stamp}", std::process::id()))
            .join(".znotes")
            .join("index.db")
    }

    fn block(block_type: &str, sort: i64, content: &str) -> BlockInput {
        BlockInput::new(None, block_type, sort, content)
    }

    #[test]
    fn invalid_switches_map_to_invalid_query() {
        let error = map_note_type_error(NoteTypeError::Invalid("no".into()));
        assert_eq!(error.code, ErrorCode::InvalidQuery);
        assert_eq!(error.message, "no");
    }

    #[test]
    fn missing_note_maps_to_not_found() {
        let error = map_note_type_error(NoteTypeError::NotFound("note 9".into()));
        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "note 9 not found");
    }

    #[test]
    fn set_note_type_returns_the_migrated_note_and_warning() {
        let db_path = temp_db_path();
        let id = {
            let conn = open_db(&db_path).unwrap();
            let note = create_note(&conn, None, "看板", Some("seed")).unwrap();
            let id = note.node.id;
            let mut todo = block("task", 0, "todo");
            todo.props = r#"{"checked":false}"#.into();
            let mut done = block("task", 1, "done");
            done.props = r#"{"checked":true}"#.into();
            save_note(&conn, id, &[todo.clone(), done.clone()]).unwrap();
            core_type::set_note_type(&conn, id, NoteType::Task).unwrap();
            id
        };

        let result = set_note_type(
            db_path.to_string_lossy().to_string(),
            id as i32,
            "board".into(),
        )
        .unwrap();
        assert_eq!(result.from, "task");
        assert_eq!(result.to, "board");
        assert_eq!(result.warnings.len(), 1);
        assert_eq!(result.warnings[0].code, "order_lost");
        // The returned body is the migrated order: todo column then done.
        let contents: Vec<&str> = result
            .note
            .blocks
            .iter()
            .map(|block| block.content.as_str())
            .collect();
        assert_eq!(contents, vec!["todo", "done"]);

        assert_eq!(
            get_note_type(db_path.to_string_lossy().to_string(), id as i32).unwrap(),
            "board"
        );
        if let Some(dir) = db_path.parent().and_then(|p| p.parent()) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn whiteboard_switch_without_headings_is_rejected() {
        let db_path = temp_db_path();
        let id = {
            let conn = open_db(&db_path).unwrap();
            let note = create_note(&conn, None, "无标题", Some("seed")).unwrap();
            let id = note.node.id;
            save_note(&conn, id, &[block("paragraph", 0, "body")]).unwrap();
            id
        };

        let error = set_note_type(
            db_path.to_string_lossy().to_string(),
            id as i32,
            "whiteboard".into(),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidQuery);
        // The note is still text after the rejected switch.
        assert_eq!(
            get_note_type(db_path.to_string_lossy().to_string(), id as i32).unwrap(),
            "text"
        );
        if let Some(dir) = db_path.parent().and_then(|p| p.parent()) {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}
