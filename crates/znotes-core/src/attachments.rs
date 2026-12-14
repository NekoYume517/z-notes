//! Attachment import: paste/drop files into the note's sibling `assets/`
//! directory, de-duplicate them by BLAKE3 content hash, and hand the caller a
//! relative-path reference (N16).
//!
//! ## Storage layout
//!
//! Bytes live on disk under the vault; the database stores metadata only
//! (`attachments` table, whose `path` column is vault-relative). A file
//! imported for a note whose vault-relative directory is `notes/projects` is
//! stored as `notes/projects/assets/<slug>-<hash8>.<ext>`. The reference
//! returned to the caller (`href`) is relative to the note's directory, e.g.
//! `assets/<slug>-<hash8>.<ext>`, so it survives moving or copying the vault.
//!
//! ## De-duplication
//!
//! The content hash is BLAKE3 over the exact bytes. When an attachment row with
//! the same hash already points at a file that still exists **inside the same
//! note directory**, the bytes are reused: no second copy is written, the
//! caller receives the existing path as a relative href and
//! `deduplicated: true`. A file in another note directory is not reused,
//! because the resulting `../…` href is rejected by the editor's vault
//! containment rule and the image would not render; an identical local copy is
//! written instead. If the recorded file has since
//! been deleted outside the app, the same path is re-materialized from the
//! incoming bytes so the returned href never dangles (the row itself, and thus
//! the dedupe decision, is kept). A row is still inserted for the importing
//! note when it differs from the row that owned the file, so reference tracking
//! stays per note.
//!
//! ## Directory rule
//!
//! The vault-relative directory a note's files live in is a pure function of
//! the ancestor titles: `<notes_dir>/<slug(ancestor)>/…` (see
//! [`note_directory_from_titles`]). [`note_directory`] resolves it from the
//! database; [`crate::export`] mirrors the same nesting for its
//! `<sort>-<slug(title)>` directories (each carrying an `_index.md` with the
//! authoritative title). [`slugify_component`] is the one shared rule — both
//! modules call it, so a title can never produce two different directory
//! names.
//!
//! ## Limits
//!
//! Files larger than [`MAX_ATTACHMENT_BYTES`] are rejected with
//! [`AttachmentError::TooLarge`] before anything is written; the command layer
//! maps that to the stable `TOO_LARGE` code so the UI can prompt the user.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use thiserror::Error;

use crate::atomic::write_atomic;
use crate::db::{self, Attachment, DbError};
use crate::vault::{Vault, VaultError};

/// Attachment management: filtered listing, orphan detection/cleanup and
/// content-duplicate grouping (N19).
pub mod manage;

pub use manage::{
    attachment_usage, cleanup_orphans, cleanup_orphans_with, duplicate_groups,
    find_orphan_attachments, list_attachments, AttachmentEntry, AttachmentFilter,
    AttachmentKindUsage, AttachmentList, AttachmentUsage, CleanupFailure, CleanupOptions,
    CleanupOutcome, DuplicateGroup, NoteAttachmentUsage, OrphanReport, UntrackedFile,
    ATTACHMENT_USAGE_TOP_NOTES, DEFAULT_ATTACHMENT_PAGE_SIZE, MAX_ATTACHMENT_PAGE_SIZE,
};

/// Files larger than this are rejected (50 MiB).
pub const MAX_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;

/// Directory, next to the note, that holds imported attachment bytes.
pub const ASSETS_DIR: &str = "assets";

/// Upper bound for one slug component (keeps full paths well short of the
/// Windows `MAX_PATH` budget).
const MAX_SLUG_CHARS: usize = 48;

/// How an imported attachment should be rendered in the editor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachmentKind {
    /// Inline image preview.
    Image,
    /// PDF card.
    Pdf,
    /// Audio card.
    Audio,
    /// Video card.
    Video,
    /// Generic file chip.
    File,
}

impl AttachmentKind {
    /// Classify by MIME type; anything unknown is a generic file.
    pub fn from_mime(mime: Option<&str>) -> Self {
        let mime = mime.unwrap_or("").trim().to_ascii_lowercase();
        if mime == "application/pdf" {
            AttachmentKind::Pdf
        } else if mime.starts_with("image/") {
            AttachmentKind::Image
        } else if mime.starts_with("audio/") {
            AttachmentKind::Audio
        } else if mime.starts_with("video/") {
            AttachmentKind::Video
        } else {
            AttachmentKind::File
        }
    }

    /// Stable wire spelling (`image` | `pdf` | `audio` | `video` | `file`).
    pub fn as_str(self) -> &'static str {
        match self {
            AttachmentKind::Image => "image",
            AttachmentKind::Pdf => "pdf",
            AttachmentKind::Audio => "audio",
            AttachmentKind::Video => "video",
            AttachmentKind::File => "file",
        }
    }
}

/// Errors produced while importing an attachment.
#[derive(Debug, Error)]
pub enum AttachmentError {
    /// The payload exceeds [`MAX_ATTACHMENT_BYTES`].
    #[error("attachment is too large: {size} bytes (limit {max} bytes)")]
    TooLarge { size: u64, max: u64 },
    /// The target note does not exist (or is deleted).
    #[error("note not found: {0}")]
    NoteNotFound(i64),
    /// The supplied file name cannot produce a safe stored name.
    #[error("invalid attachment file name: {0}")]
    InvalidName(String),
    /// A path component tried to leave the vault.
    #[error("attachment path escapes the vault root: {0}")]
    PathEscape(PathBuf),
    /// Vault validation failed (missing, unwritable, …).
    #[error("vault error: {0}")]
    Vault(#[from] VaultError),
    /// Underlying filesystem failure.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// Database-layer failure.
    #[error("database error: {0}")]
    Db(#[from] DbError),
    /// Raw SQL failure.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
}

/// Result of one successful [`import_attachment`] call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedAttachment {
    /// The `attachments` row this import produced (or reused for this note).
    pub attachment: Attachment,
    /// Reference relative to the note's directory, e.g. `assets/x-1a2b3c4d.png`.
    pub href: String,
    /// Stored file name (basename of [`Attachment::path`]).
    pub filename: String,
    /// How the editor should render the attachment.
    pub kind: AttachmentKind,
    /// Whether an existing row/path was reused instead of creating a new one.
    ///
    /// The bytes may still have been rewritten if the recorded file had been
    /// deleted outside the app.
    pub deduplicated: bool,
}

/* -------------------------------------------------------------------------- */
/* Hashing, names and MIME                                                     */
/* -------------------------------------------------------------------------- */

/// BLAKE3 content hash rendered as lowercase hex.
///
/// This is the hash persisted in `attachments.hash` and the basis of content
/// de-duplication. It is stable across platforms and build modes.
pub fn content_hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// The final path component of `file_name` (both `/` and `\` are separators).
pub fn basename(file_name: &str) -> &str {
    file_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(file_name)
        .trim()
}

/// Lowercase extension of `file_name`, or an empty string when there is none.
fn extension_of(file_name: &str) -> String {
    match basename(file_name).rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Best-effort MIME type from a file extension.
///
/// Returns `None` for extensions the app has no opinion about; the attachment
/// is then stored without a MIME type and rendered as a generic file.
pub fn mime_for_file_name(file_name: &str) -> Option<&'static str> {
    let ext = extension_of(file_name);
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "opus" => "audio/opus",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "ogv" => "video/ogg",
        "txt" | "md" => "text/plain",
        "json" => "application/json",
        "csv" => "text/csv",
        "zip" => "application/zip",
        _ => return None,
    };
    Some(mime)
}

/// Turn arbitrary text into one safe path component.
///
/// Unicode alphanumerics are kept (lowercased); every other run of characters
/// collapses to a single `-`. The result is capped at [`MAX_SLUG_CHARS`] and
/// never collides with a reserved Windows device name.
///
/// This is the single on-disk naming rule for *directories* in the vault
/// (attachments, export, note directories). See [`note_directory`] and
/// [`crate::export`] for the two consumers that must agree.
pub fn slugify_component(raw: &str) -> String {
    let mut out = String::new();
    let mut pending_dash = false;
    for ch in raw.chars() {
        if out.chars().count() >= MAX_SLUG_CHARS {
            break;
        }
        if ch.is_alphanumeric() {
            if pending_dash && !out.is_empty() {
                out.push('-');
            }
            pending_dash = false;
            for lower in ch.to_lowercase() {
                if out.chars().count() >= MAX_SLUG_CHARS {
                    break;
                }
                out.push(lower);
            }
        } else {
            pending_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        return "file".to_string();
    }
    if is_windows_device_name(&trimmed) {
        format!("_{trimmed}")
    } else {
        trimmed
    }
}

/// Zero-padded sort prefix used by [`crate::export`] for file and directory
/// names (`0000-`, `0001-`; negative sorts become `n<abs>` and are capped at
/// 9999).
///
/// This lives here, next to [`slugify_component`], because the orphan
/// reconciler in [`manage`] has to reconstruct the directory a note was
/// exported to in order to resolve legacy note-relative attachment rows.
pub fn export_sort_prefix(sort: i64) -> String {
    if sort < 0 {
        format!("n{}", sort.unsigned_abs().min(9999))
    } else {
        format!("{:04}", sort.min(9999))
    }
}

/// The `<sort>-<slug(title)>` component export uses for a folder or note.
///
/// Export and the attachment reconciler must agree on this exactly; both call
/// this function so a title can never produce two different directory names.
pub fn export_dir_component(sort: i64, title: &str) -> String {
    format!("{}-{}", export_sort_prefix(sort), slugify_component(title))
}

fn is_windows_device_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(lower.as_str(), "con" | "prn" | "aux" | "nul") {
        return true;
    }
    let bytes = lower.as_bytes();
    if bytes.len() == 4 {
        let (prefix, digit) = bytes.split_at(3);
        return (prefix == b"com" || prefix == b"lpt")
            && digit[0].is_ascii_digit()
            && digit[0] != b'0';
    }
    false
}

/// Split a display file name into a slugged stem and a sanitized extension.
fn split_stem_ext(file_name: &str) -> Result<(String, String), AttachmentError> {
    let base = basename(file_name);
    if base.is_empty() || base == "." || base == ".." {
        return Err(AttachmentError::InvalidName(file_name.to_string()));
    }
    let (stem_raw, ext_raw) = match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, ext),
        _ => (base, ""),
    };
    let stem = slugify_component(stem_raw);
    let ext: String = ext_raw
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(10)
        .collect::<String>()
        .to_ascii_lowercase();
    Ok((stem, ext))
}

/// Render `<slug>-<hash prefix>.<ext>` for a stored attachment.
fn render_stored_name(stem: &str, ext: &str, hash_prefix: &str) -> String {
    if ext.is_empty() {
        format!("{stem}-{hash_prefix}")
    } else {
        format!("{stem}-{hash_prefix}.{ext}")
    }
}

/// Pick the stored name for `bytes` inside `dir`.
///
/// Starts with the 8-character hash suffix from the design (`<slug>-<hash8>`).
/// If a file with that name already exists with *identical* bytes it is reused;
/// otherwise the hash suffix grows (16, then 32 hex chars) and, as a last
/// resort, a counter is appended so nothing is ever overwritten blindly.
fn pick_stored_name(
    dir: &Path,
    file_name: &str,
    hash: &str,
) -> Result<String, AttachmentError> {
    let (stem, ext) = split_stem_ext(file_name)?;
    for prefix_len in [8usize, 16, 32] {
        let prefix = &hash[..hash.len().min(prefix_len)];
        let name = render_stored_name(&stem, &ext, prefix);
        let candidate = dir.join(&name);
        if !candidate.exists() {
            return Ok(name);
        }
        if fs::read(&candidate)
            .map(|existing| content_hash(&existing) == hash)
            .unwrap_or(false)
        {
            return Ok(name);
        }
    }
    for counter in 2..=9999u32 {
        let base = render_stored_name(&stem, &ext, &hash[..hash.len().min(8)]);
        let name = if ext.is_empty() {
            format!("{base}-{counter}")
        } else {
            // Insert the counter before the extension.
            let (stem_part, ext_part) = base.rsplit_once('.').unwrap_or((&base, ""));
            if ext_part.is_empty() {
                format!("{stem_part}-{counter}")
            } else {
                format!("{stem_part}-{counter}.{ext_part}")
            }
        };
        if !dir.join(&name).exists() {
            return Ok(name);
        }
    }
    Err(AttachmentError::InvalidName(format!(
        "cannot find a free name for {file_name}"
    )))
}

/* -------------------------------------------------------------------------- */
/* Directory and relative-path helpers                                         */
/* -------------------------------------------------------------------------- */

/// Normalize a vault-relative directory to `/`-separated form without `.`
/// components. `..` is preserved so [`Vault::resolve`] can reject it.
pub fn normalize_dir(dir: &str) -> String {
    dir.replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/")
}

/// Join a normalized directory and a file name with `/`.
fn join_rel(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// Whether a stored path can be expressed without escaping `from_dir`.
///
/// The editor rejects `..` hrefs, so a de-duplication hit in another directory
/// must not be reused: the caller writes a local copy instead.
fn href_stays_inside(from_dir: &str, to: &str) -> bool {
    if Path::new(to).is_absolute() {
        return false;
    }
    !relative_href(from_dir, to).starts_with("..")
}

/// Express `to` (vault-relative, or absolute) relative to `from_dir`.
///
/// The result always uses `/` separators and never a leading slash, so it can
/// be written into Markdown as a portable relative reference.
pub fn relative_href(from_dir: &str, to: &str) -> String {
    let to_path = Path::new(to);
    if to_path.is_absolute() {
        return to.replace('\\', "/");
    }
    let from_normalized = normalize_dir(from_dir);
    let to_normalized = normalize_dir(to);
    let from: Vec<&str> = from_normalized
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let target: Vec<&str> = to_normalized
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    let common = from
        .iter()
        .zip(target.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let mut parts: Vec<String> = vec!["..".to_string(); from.len() - common];
    parts.extend(target[common..].iter().map(|part| (*part).to_string()));
    if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    }
}

/// Vault-relative directory that owns a note's sibling `assets/` directory.
///
/// The directory is `<notes_dir>/<ancestor slugs…>` — the logical directory
/// containing the note file, *not* including the note's own title. For a root
/// note this is simply `notes_dir` (default `notes`). `/` separators are used
/// throughout so the result is identical on every platform.
///
/// This is the database-backed wrapper around the pure rule in
/// [`note_directory_from_titles`]; it is the one function the command layer
/// (and therefore the editor's `noteDir`) calls.
pub fn note_directory(
    conn: &Connection,
    node_id: i64,
    notes_dir: &str,
) -> Result<String, AttachmentError> {
    let ancestors = ancestor_titles(conn, node_id)?;
    let refs: Vec<&str> = ancestors.iter().map(|(title, _)| title.as_str()).collect();
    Ok(note_directory_from_titles(notes_dir, &refs))
}

/// The two vault-relative directories a note's files can live under.
///
/// * the **importer** layout — `<notes_dir>/<slug(ancestor)>/…`, the directory
///   [`import_attachment`] writes to and [`note_directory`] returns;
/// * the **exporter** layout — `<notes_dir>/<sort>-<slug(ancestor)>/…`, the
///   directory [`crate::export`] writes to (the sort prefix keeps sibling order
///   in a plain file listing).
///
/// The attachment reconciler tries both for legacy note-relative rows so a
/// vault that was exported and re-imported before the import path baseline was
/// fixed is still recognized. New import rows store vault-relative paths and
/// need neither.
///
/// This is a **historical** lookup: unlike [`note_directory`], a soft-deleted
/// node and soft-deleted ancestors are accepted (N65). A trashed note keeps
/// its rows and its files on disk, and a legacy `assets/x.png` row still means
/// the directory the note occupied when it was deleted. Rejecting the delete
/// flag here used to make such rows look missing and their files untracked, so
/// a forced cleanup could delete bytes that a restore then needed. Only the
/// directory names are computed — no note content is read or returned.
pub fn note_directory_variants(
    conn: &Connection,
    node_id: i64,
    notes_dir: &str,
) -> Result<(String, String), AttachmentError> {
    let ancestors = ancestor_titles_including_deleted(conn, node_id)?;
    let refs: Vec<&str> = ancestors.iter().map(|(title, _)| title.as_str()).collect();
    let importer = note_directory_from_titles(notes_dir, &refs);

    let mut parts: Vec<String> = Vec::new();
    let root = normalize_dir(notes_dir);
    if !root.is_empty() {
        parts.push(root);
    }
    parts.extend(
        ancestors
            .iter()
            .map(|(title, sort)| export_dir_component(*sort, title)),
    );
    Ok((importer, parts.join("/")))
}

/// Ancestor `(title, sort)` pairs of a live node, ordered root-first.
fn ancestor_titles(conn: &Connection, node_id: i64) -> Result<Vec<(String, i64)>, AttachmentError> {
    let node = db::get_node(conn, node_id)?
        .filter(|node| !node.deleted)
        .ok_or(AttachmentError::NoteNotFound(node_id))?;
    collect_ancestor_titles(conn, node.parent_id)
}

/// Ancestor `(title, sort)` pairs of a node that may itself be soft-deleted,
/// ordered root-first.
///
/// Only [`note_directory_variants`] uses this, to reconstruct where a trashed
/// note's legacy attachment rows used to live. Deleted ancestors are walked
/// through as well: trashing a folder marks its whole subtree deleted, but the
/// directory the snapshot will be restored into is unchanged. A row that has
/// been hard-deleted is still [`AttachmentError::NoteNotFound`] — there is no
/// history to reconstruct.
fn ancestor_titles_including_deleted(
    conn: &Connection,
    node_id: i64,
) -> Result<Vec<(String, i64)>, AttachmentError> {
    let node = db::get_node(conn, node_id)?.ok_or(AttachmentError::NoteNotFound(node_id))?;
    collect_ancestor_titles(conn, node.parent_id)
}

/// Walk `parent_id` up to the root, collecting each ancestor's title and sort.
fn collect_ancestor_titles(
    conn: &Connection,
    parent_id: Option<i64>,
) -> Result<Vec<(String, i64)>, AttachmentError> {
    let mut titles: Vec<(String, i64)> = Vec::new();
    let mut current = parent_id;
    let mut guard = 0usize;
    while let Some(parent_id) = current {
        guard += 1;
        if guard > 256 {
            return Err(AttachmentError::InvalidName(
                "note ancestry is too deep or cyclic".to_string(),
            ));
        }
        let parent = db::get_node(conn, parent_id)?.ok_or(AttachmentError::NoteNotFound(parent_id))?;
        titles.push((parent.title, parent.sort));
        current = parent.parent_id;
    }
    titles.reverse();
    Ok(titles)
}

/// The on-disk directory rule, as a pure function of the ancestor titles.
///
/// Every directory a note's files can land in is
/// `<notes_dir>/<slug(ancestor 1)>/…/<slug(ancestor n)>`, where the slug is
/// [`slugify_component`]. `titles` is ordered root-first and must *not*
/// include the note's own title.
///
/// This is the rule that [`crate::export`] must mirror for the folders it
/// writes. Export names a folder `<sort>-<slug(title)>` — the same slug as
/// here, with a sort prefix so a plain file listing keeps sibling order — and
/// always writes an `_index.md` whose frontmatter carries the real title, so
/// the slug never becomes the imported title. A folder titled `My Project (1)`
/// is therefore `my-project-1` here and `0000-my-project-1` on disk, with the
/// title `My Project (1)` restored from the sidecar on import.
/// `tests/attachments.rs` pins both halves of that contract.
pub fn note_directory_from_titles(notes_dir: &str, titles: &[&str]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let root = normalize_dir(notes_dir);
    if !root.is_empty() {
        parts.push(root);
    }
    parts.extend(titles.iter().map(|title| slugify_component(title)));
    parts.join("/")
}

/* -------------------------------------------------------------------------- */
/* Import                                                                      */
/* -------------------------------------------------------------------------- */

/// Import `bytes` as an attachment of `note_id`.
///
/// `note_dir` is the vault-relative directory of the note (see
/// [`note_directory`]); files are written under `<note_dir>/assets/`. The
/// returned href is relative to `note_dir`.
///
/// Rejects payloads over [`MAX_ATTACHMENT_BYTES`] and notes that do not exist
/// before touching the filesystem. De-duplicates by BLAKE3 hash as described in
/// the module docs.
pub fn import_attachment(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    note_id: i64,
    note_dir: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<ImportedAttachment, AttachmentError> {
    let size = bytes.len() as u64;
    if size > MAX_ATTACHMENT_BYTES {
        return Err(AttachmentError::TooLarge {
            size,
            max: MAX_ATTACHMENT_BYTES,
        });
    }

    db::get_node(conn, note_id)?
        .filter(|node| !node.deleted)
        .ok_or(AttachmentError::NoteNotFound(note_id))?;
    // Validate the name up front: a bad name must fail before any write.
    split_stem_ext(file_name)?;

    let note_dir = normalize_dir(note_dir);
    let vault = Vault::open(vault_root.as_ref())?;
    // Resolve once to reject traversal/symlink escapes before any lookup.
    resolve_in_vault(&vault, &note_dir)?;

    let hash = content_hash(bytes);
    let mime = mime_for_file_name(file_name).map(str::to_string);

    // 1) This note already references these exact bytes. The recorded file may
    //    sit in another directory if the note was moved since; that href would
    //    escape the editor's base, so fall through and write a local copy.
    if let Some(existing) = attachment_for_node_hash(conn, note_id, &hash)? {
        if href_stays_inside(&note_dir, &existing.path) {
            // The row says the bytes are here, but they may have been removed
            // outside the app since. Reuse the recorded path but make sure the
            // file exists again, so a `deduplicated: true` result never points
            // at a missing file.
            if existing_file(&vault, &existing.path).is_none() {
                let target = resolve_stored_path(&vault, &existing.path)?;
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                write_atomic(&target, bytes)?;
            }
            return Ok(ImportedAttachment {
                href: relative_href(&note_dir, &existing.path),
                filename: basename(&existing.path).to_string(),
                kind: AttachmentKind::from_mime(existing.mime.as_deref()),
                attachment: existing,
                deduplicated: true,
            });
        }
    }

    // 2) Another row stores these bytes inside the same note directory: reuse
    //    the path (content de-duplication), but track the reference per note.
    if let Some(existing) = attachment_for_hash(conn, &hash)? {
        if existing_file(&vault, &existing.path).is_some()
            && href_stays_inside(&note_dir, &existing.path)
        {
            let reused_mime = existing.mime.as_deref().or(mime.as_deref());
            let row = insert_attachment(conn, note_id, &hash, reused_mime, size, &existing.path)?;
            return Ok(ImportedAttachment {
                href: relative_href(&note_dir, &row.path),
                filename: basename(&row.path).to_string(),
                kind: AttachmentKind::from_mime(row.mime.as_deref()),
                attachment: row,
                deduplicated: true,
            });
        }
    }

    // 3) New content: write it next to the note and record the metadata.
    let assets_rel = join_rel(&note_dir, ASSETS_DIR);
    let assets_abs = resolve_in_vault(&vault, &assets_rel)?;
    fs::create_dir_all(&assets_abs)?;
    let stored_name = pick_stored_name(&assets_abs, file_name, &hash)?;
    let target = assets_abs.join(&stored_name);
    let existed = target.exists();
    if !existed {
        write_atomic(&target, bytes)?;
    }
    let stored_rel = join_rel(&assets_rel, &stored_name);
    match insert_attachment(conn, note_id, &hash, mime.as_deref(), size, &stored_rel) {
        Ok(row) => Ok(ImportedAttachment {
            href: relative_href(&note_dir, &row.path),
            filename: stored_name,
            kind: AttachmentKind::from_mime(row.mime.as_deref()),
            attachment: row,
            deduplicated: existed,
        }),
        Err(err) => {
            // Do not leave an unreferenced file behind when the row fails.
            if !existed {
                let _ = fs::remove_file(&target);
            }
            Err(err)
        }
    }
}

/// The vault root that owns an open database, when the connection is backed by
/// a file under `<vault>/.znotes/`.
///
/// Used by import (to record vault-relative attachment paths) and export (to
/// read such paths) without threading the vault root through their signatures.
/// An in-memory database (or any database outside a `.znotes/` directory) has
/// no discoverable vault root and yields `None`.
pub fn vault_root_for_connection(conn: &Connection) -> Option<PathBuf> {
    let mut stmt = conn.prepare("PRAGMA database_list").ok()?;
    let files: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(2))
        .ok()?
        .collect::<rusqlite::Result<Vec<_>>>()
        .ok()?;
    for file in files {
        if file.is_empty() {
            continue;
        }
        let Some(parent) = Path::new(&file).parent() else {
            continue;
        };
        let is_config_dir = parent
            .file_name()
            .and_then(|name| name.to_str())
            .map(|name| name.eq_ignore_ascii_case(crate::vault::CONFIG_DIR))
            .unwrap_or(false);
        if is_config_dir {
            return parent.parent().map(Path::to_path_buf);
        }
    }
    None
}

/// Resolve a vault-relative path, surfacing traversal as the dedicated
/// [`AttachmentError::PathEscape`] variant.
fn resolve_in_vault(vault: &Vault, rel: &str) -> Result<PathBuf, AttachmentError> {
    match vault.resolve(rel) {
        Ok(path) => Ok(path),
        Err(VaultError::PathEscape(path)) => Err(AttachmentError::PathEscape(path)),
        Err(err) => Err(AttachmentError::Vault(err)),
    }
}

/// Resolve a stored attachment path to an absolute path.
///
/// Rows normally store a vault-relative path, but absolute paths are tolerated
/// (they are honoured as-is, matching [`existing_file`]).
fn resolve_stored_path(vault: &Vault, stored: &str) -> Result<PathBuf, AttachmentError> {
    if Path::new(stored).is_absolute() {
        Ok(PathBuf::from(stored))
    } else {
        resolve_in_vault(vault, stored)
    }
}

/// Resolve a stored attachment path to an existing file, if it is there.
fn existing_file(vault: &Vault, stored: &str) -> Option<PathBuf> {
    let path = Path::new(stored);
    if path.is_absolute() {
        path.is_file().then(|| path.to_path_buf())
    } else {
        vault
            .resolve(stored)
            .ok()
            .filter(|candidate| candidate.is_file())
    }
}

fn attachment_for_node_hash(
    conn: &Connection,
    node_id: i64,
    hash: &str,
) -> Result<Option<Attachment>, rusqlite::Error> {
    conn.query_row(
        "SELECT id, uid, node_id, hash, mime, size, path, created_at FROM attachments \
         WHERE node_id = ?1 AND hash = ?2 ORDER BY id LIMIT 1",
        params![node_id, hash],
        Attachment::from_row,
    )
    .optional()
}

fn attachment_for_hash(
    conn: &Connection,
    hash: &str,
) -> Result<Option<Attachment>, rusqlite::Error> {
    conn.query_row(
        "SELECT id, uid, node_id, hash, mime, size, path, created_at FROM attachments \
         WHERE hash = ?1 ORDER BY id LIMIT 1",
        params![hash],
        Attachment::from_row,
    )
    .optional()
}

fn insert_attachment(
    conn: &Connection,
    node_id: i64,
    hash: &str,
    mime: Option<&str>,
    size: u64,
    path: &str,
) -> Result<Attachment, AttachmentError> {
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![db::new_uid(), node_id, hash, mime, size as i64, path],
    )?;
    let id = conn.last_insert_rowid();
    db::get_attachment(conn, id)?
        .ok_or_else(|| AttachmentError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
}