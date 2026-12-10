//! Daily notes and the capture inbox folder (N26).
//!
//! The database tree is the source of truth for notes, so a "daily note" is a
//! `nodes` row of type `note` titled `YYYY-MM-DD`. This module gives it two
//! guarantees:
//!
//! * **one note per day** — [`ensure_daily_note`] finds the existing note for a
//!   date and reuses it, so opening the same day twice never produces a second
//!   note;
//! * **capture placement** — the note lives under a root folder named after the
//!   configured `inbox_dir` (default `inbox`), which is also where the quick
//!   capture command writes new notes. The folder is created on first use and
//!   reused afterwards.
//!
//! The functions here are Tauri-free: callers pass a plain
//! [`rusqlite::Connection`] opened through [`crate::db::open_db`].

use rusqlite::{params, Connection, OptionalExtension};

use crate::note::{create_note, get_note, Note};
use crate::tree::{create_node, TreeError, TreeResult};

/// Folder title used when the configured capture directory is blank.
pub const DEFAULT_INBOX_DIR: &str = "inbox";

/// Find-or-create the root folder that holds captured and daily notes.
///
/// `inbox_dir` is the vault-relative capture directory from `config.toml`
/// (`inbox` by default). Its trimmed value becomes the folder's title; the
/// first non-deleted root `folder` node with that title is reused, otherwise a
/// new root folder is appended. `inbox_dir` is treated as a single folder name
/// (nested capture paths are not split into a chain).
pub fn ensure_inbox_folder(conn: &Connection, inbox_dir: &str) -> TreeResult<i64> {
    let title = inbox_dir.trim();
    let title = if title.is_empty() {
        DEFAULT_INBOX_DIR
    } else {
        title
    };
    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM nodes \
             WHERE parent_id IS NULL AND type = 'folder' AND title = ?1 AND deleted = 0 \
             ORDER BY sort, id LIMIT 1",
            [title],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        return Ok(id);
    }
    let folder = create_node(conn, None, "folder", title)?;
    Ok(folder.id)
}

/// Ensure the daily note for `date` (`YYYY-MM-DD`) exists and return it.
///
/// The note is looked up among the inbox folder's notes by title. When one
/// exists it is returned unchanged (reuse); otherwise a new, empty note titled
/// `date` is created under the inbox folder. A malformed date is rejected with
/// [`TreeError::Invalid`].
pub fn ensure_daily_note(conn: &Connection, date: &str, inbox_dir: &str) -> TreeResult<Note> {
    validate_date(date)?;
    let folder = ensure_inbox_folder(conn, inbox_dir)?;
    if let Some(node_id) = find_note_in_folder(conn, folder, date)? {
        return get_note(conn, node_id);
    }
    create_note(conn, Some(folder), date, None)
}

/// The id of the live note titled `title` directly under `folder`, if any.
fn find_note_in_folder(
    conn: &Connection,
    folder: i64,
    title: &str,
) -> TreeResult<Option<i64>> {
    let id: Option<i64> = conn
        .query_row(
            "SELECT id FROM nodes \
             WHERE parent_id = ?1 AND type = 'note' AND title = ?2 AND deleted = 0 \
             ORDER BY id LIMIT 1",
            params![folder, title],
            |row| row.get(0),
        )
        .optional()?;
    Ok(id)
}

/// Reject anything that is not a real calendar date spelled `YYYY-MM-DD`.
///
/// Only the shape and the month/day ranges are checked: no timezone or clock is
/// involved. This keeps a stray `2026-13-40` from silently becoming a note
/// title that no daily-note lookup will ever match again.
pub fn validate_date(date: &str) -> TreeResult<()> {
    let bytes = date.as_bytes();
    let shaped = bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit);
    if !shaped {
        return Err(invalid_date(date));
    }
    let year: i32 = date[..4].parse().map_err(|_| invalid_date(date))?;
    let month: u32 = date[5..7].parse().map_err(|_| invalid_date(date))?;
    let day: u32 = date[8..10].parse().map_err(|_| invalid_date(date))?;
    let month_length = days_in_month(year, month);
    if month_length == 0 || day == 0 || day > month_length {
        return Err(invalid_date(date));
    }
    Ok(())
}

fn invalid_date(date: &str) -> TreeError {
    TreeError::Invalid(format!("date `{date}` must be a valid YYYY-MM-DD"))
}

/// Days in `month` of `year` (Gregorian leap rules), or `0` for a bad month.
fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn is_leap_year(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_calendar_dates() {
        assert!(validate_date("2026-12-11").is_ok());
        assert!(validate_date("2024-02-29").is_ok(), "2024 is a leap year");
        assert!(validate_date("2026-02-28").is_ok());
        assert!(validate_date("2026-12-1").is_err(), "day must be zero-padded");
        assert!(validate_date("2026-02-29").is_err(), "2026 is not a leap year");
        assert!(validate_date("2026-13-01").is_err());
        assert!(validate_date("2026-12-32").is_err());
        assert!(validate_date("2026-00-10").is_err());
        assert!(validate_date("not-a-date").is_err());
    }
}