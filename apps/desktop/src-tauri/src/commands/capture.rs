//! Tauri commands for the quick-capture window and daily notes (N26).
//!
//! Two entry points back the mini window and the "today's note" action:
//!
//! * [`capture_note`] — turn one blob of typed text into a new note in the
//!   configured capture folder (one capture = one note; see the reasoning in
//!   the body doc);
//! * [`open_daily_note`] — find-or-create the `YYYY-MM-DD` note for a date and
//!   return its id so the caller can open it.
//!
//! [`hide_capture`] lets the capture page dismiss its own window after a save
//! or on Esc without granting the webview any window-management capability:
//! the hide happens in Rust, keyed to the `capture` window label.
//!
//! The commands resolve the capture directory from the vault's `config.toml`
//! (via [`capture_dir`]) so the window follows a custom vault the same way the
//! rest of the app does.

use std::path::Path;

use tauri::{AppHandle, Manager, State};

use znotes_core::db::open_db;
use znotes_core::note as core_note;
use znotes_core::vault::Vault;

use super::notes::NoteDto;
use super::tree::{map_open_error, map_tree_error};
use super::{AppError, ErrorCode};
use crate::state::AppState;

/// The label of the mini capture window in `tauri.conf.json`.
pub const CAPTURE_WINDOW_LABEL: &str = "capture";

/// Longest capture title we derive from the first line, in characters.
const MAX_CAPTURE_TITLE_CHARS: usize = 80;

/// Create a note from `text` in the vault's capture/inbox folder.
///
/// **One capture = one note.** A quick capture is a discrete thought the user
/// wants filed immediately, so it becomes its own note (title = the first line,
/// body = the whole text) rather than being appended to that day's daily note:
/// appending would make every capture lose its own title and would silently
/// interleave unrelated thoughts. The daily note stays a separate, explicit
/// action ([`open_daily_note`]).
///
/// `db_path` is the index database; the capture page passes an empty string and
/// the command falls back to the vault currently open in [`AppState`], so it
/// never opens the wrong (default) vault in a second window.
#[tauri::command]
pub fn capture_note(
    state: State<'_, AppState>,
    text: String,
    db_path: String,
) -> Result<NoteDto, AppError> {
    let body = text.trim();
    if body.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "capture text must not be empty",
        ));
    }
    let db_path = resolve_db_path(&state, &db_path)?;
    let inbox = capture_dir(&super::attachments::vault_root(&db_path));
    let title = capture_title(body);

    let conn = open_db(&db_path).map_err(map_open_error)?;
    let folder = znotes_core::daily::ensure_inbox_folder(&conn, &inbox).map_err(map_tree_error)?;
    core_note::create_note(&conn, Some(folder), &title, Some(body))
        .map(NoteDto::from)
        .map_err(map_tree_error)
}

/// Find-or-create the daily note for `date` (`YYYY-MM-DD`) and return its id.
///
/// The note is placed in the capture/inbox folder and reused when it already
/// exists, so opening the same day repeatedly never duplicates it.
#[tauri::command]
pub fn open_daily_note(
    state: State<'_, AppState>,
    date: String,
    db_path: String,
) -> Result<i32, AppError> {
    let db_path = resolve_db_path(&state, &db_path)?;
    let inbox = capture_dir(&super::attachments::vault_root(&db_path));

    let conn = open_db(&db_path).map_err(map_open_error)?;
    let note = znotes_core::daily::ensure_daily_note(&conn, date.trim(), &inbox)
        .map_err(map_tree_error)?;
    i32::try_from(note.node.id)
        .map_err(|_| AppError::new(ErrorCode::Internal, "note id does not fit in an i32"))
}

/// Hide the mini capture window (Esc, or after a successful save).
#[tauri::command]
pub fn hide_capture(app: AppHandle) -> Result<(), AppError> {
    if let Some(window) = app.get_webview_window(CAPTURE_WINDOW_LABEL) {
        window.hide().map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "failed to hide the capture window", error.to_string())
        })?;
    }
    Ok(())
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/// Resolve the index database path: an explicit non-blank `db_path`, else the
/// vault currently open in [`AppState`].
fn resolve_db_path(state: &AppState, db_path: &str) -> Result<String, AppError> {
    let trimmed = db_path.trim();
    if !trimmed.is_empty() {
        return Ok(trimmed.to_string());
    }
    state
        .vault()
        .map(|vault| vault.db_path.to_string_lossy().into_owned())
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::InvalidQuery,
                "no vault is open, so a note cannot be captured",
            )
        })
}

/// The configured capture directory, falling back to `inbox`.
fn capture_dir(vault_root: &Path) -> String {
    Vault::open(vault_root)
        .ok()
        .and_then(|vault| vault.load_config().ok())
        .map(|config| config.inbox_dir.trim().to_string())
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| znotes_core::daily::DEFAULT_INBOX_DIR.to_string())
}

/// Derive a note title from capture text: the first non-empty line, with a
/// leading Markdown heading marker stripped, capped to a readable length. A
/// blank input (already rejected upstream) yields an empty string.
pub(crate) fn capture_title(text: &str) -> String {
    let first_line = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let stripped = first_line.trim_start_matches('#').trim();
    // A line that is *only* heading markers (`###`) would strip to nothing; fall
    // back to the raw line so the note still gets a valid, non-empty title.
    let title = if stripped.is_empty() { first_line } else { stripped };
    truncate_chars(title, MAX_CAPTURE_TITLE_CHARS)
}

/// Truncate `value` to at most `max` characters (Unicode scalar values), never
/// splitting a multi-byte character.
fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    value.chars().take(max).collect::<String>().trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_is_the_first_non_empty_line() {
        assert_eq!(capture_title("买牛奶"), "买牛奶");
        assert_eq!(capture_title("\n\n  买牛奶  \n第二行"), "买牛奶");
    }

    #[test]
    fn title_strips_a_leading_heading_marker() {
        assert_eq!(capture_title("## 周末计划"), "周末计划");
        // A line of only markers keeps the raw line instead of going empty.
        assert_eq!(capture_title("###"), "###");
    }

    #[test]
    fn title_is_capped_to_the_configured_length() {
        let long = "字".repeat(MAX_CAPTURE_TITLE_CHARS + 20);
        let title = capture_title(&long);
        assert_eq!(title.chars().count(), MAX_CAPTURE_TITLE_CHARS);
        // The slice is character-safe for multi-byte content.
        assert!(title.chars().all(|c| c == '字'));
    }

    #[test]
    fn empty_or_blank_text_has_no_title() {
        assert_eq!(capture_title(""), "");
        assert_eq!(capture_title("   \n\t\n"), "");
    }
}