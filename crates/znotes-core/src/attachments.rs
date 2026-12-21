//! Attachment import: store payloads in the database (`blobs`), materialize a
//! disposable cache copy, and hand the caller a relative-path reference (N16).
//!
//! ## Storage layout
//!
//! The `blobs` table (migration 7) is the single source of truth: each distinct
//! payload is stored once, keyed by its BLAKE3 hash, and an `attachments` row
//! records a per-note reference plus `blob_hash`. Bytes are also written to a
//! rebuildable cache under
//! `<vault>/.znotes/cache/attachments/<note_id>/assets/<slug>-<hash8>.<ext>`;
//! the row's `path` column records that vault-relative cache path.
//!
//! The reference returned to the caller (`href`) is always
//! `assets/<stored_name>`, relative to the note's cache directory. The desktop
//! command layer reports that cache directory as `noteDir`, so the editor's
//! asset resolver can render an attachment without knowing where the note
//! logically lives. Export reads the blob (falling back to a legacy file) and
//! writes the bytes next to the exported note.
//!
//! ## De-duplication
//!
//! The content hash is BLAKE3 over the exact bytes and `INSERT OR IGNORE` into
//! `blobs` reuses an existing payload. A second import of the same bytes for
//! the same note reuses its attachment row and only re-materializes the cache
//! file if it had been deleted. Another note that references the same bytes
//! gets its own cache copy (the cache directory is per note) but shares the one
//! blob, so the database never stores the payload twice.
//!
//! ## Directory rule
//!
//! The *logical* vault-relative directory of a note is a pure function of the
//! ancestor titles: `<notes_dir>/<slug(ancestor)>/…` (see
//! [`note_directory_from_titles`]). [`note_directory`] resolves it from the
//! database; [`crate::export`] mirrors the same nesting for its
//! `<sort>-<slug(title)>` directories (each carrying an `_index.md` with the
//! authoritative title). [`slugify_component`] is the one shared rule — both
//! modules call it, so a title can never produce two different directory
//! names. Attachment bytes no longer live there; the cache rule above is
//! independent of tree moves and renames.
//!
//! ## Repairs and backfill on open
//!
//! [`materialize_note_attachments`] reconciles a note's rows with the blob
//! store and rebuilds missing cache files. A legacy row (`blob_hash IS NULL`)
//! is first backfilled by reading its old file from the recorded path or the
//! note's historical `assets/` directory; only when no file exists is the row
//! skipped, so bytes are never dropped. The pass also rewrites stale
//! cross-directory `href`s to the canonical `assets/<basename>` spelling and
//! converts legacy HEIC/HEIF attachments to JPEG, so an opened note never
//! keeps HEIC in its body when a JPEG can be produced. It is idempotent,
//! tolerates missing files, and runs before the note is read by the desktop
//! command. The older [`normalize_note_attachments`] name is kept as an alias.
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
use crate::db::{self, Attachment, Block, DbError};
use crate::heic;
use crate::vault::{Vault, VaultError, CONFIG_DIR};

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

/// Outcome of one [`materialize_note_attachments`] pass (also returned by the
/// legacy [`normalize_note_attachments`] alias).
///
/// Every counter is `0` on a vault that is already consistent, so a caller can
/// treat an all-zero result as "nothing changed" (and the pass as idempotent).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NormalizedAttachments {
    /// Rows whose `path` was repointed at the note's cache directory (legacy
    /// rows are backfilled from disk at the same time). Rebuilding a deleted
    /// cache file does not count: the row already pointed at the cache.
    pub moved: usize,
    /// HEIC/HEIF rows converted to JPEG and stored as a new `.jpg` row.
    pub converted: usize,
    /// Blocks whose content changed because a stale `href` was rewritten.
    pub hrefs_updated: usize,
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

/// Vault-relative cache directory that materializes one note's attachments.
///
/// The value is `.znotes/cache/attachments/<note_id>` with `/` separators on
/// every platform. The desktop command layer returns it as `noteDir`, so the
/// editor resolves an `assets/<name>` href against it instead of the note's
/// logical place in the tree; moving or renaming the note therefore never
/// invalidates an attachment reference.
///
/// Everything under it is disposable: delete the directory at any time and
/// the next note open (or export) rewrites the bytes from the `blobs` table.
pub fn attachment_cache_dir(note_id: i64) -> String {
    format!("{CONFIG_DIR}/cache/attachments/{note_id}")
}

/// Vault-relative `assets/` directory inside a note's cache directory.
fn attachment_cache_assets_dir(note_id: i64) -> String {
    format!("{}/{}", attachment_cache_dir(note_id), ASSETS_DIR)
}

/// Vault-relative cache path for one stored file name.
fn attachment_cache_path(note_id: i64, name: &str) -> String {
    format!("{}/{}", attachment_cache_assets_dir(note_id), name)
}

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

/// The note's **logical** vault-relative directory (`notes/projects`, …).
///
/// The directory is `<notes_dir>/<ancestor slugs…>` — the place the note's file
/// and pre-v7 sibling `assets/` directory occupy, *not* including the note's
/// own title. For a root note this is simply `notes_dir` (default `notes`).
/// `/` separators are used throughout so the result is identical on every
/// platform.
///
/// Since v7 this is no longer where attachment bytes are written: the editor's
/// `noteDir` is [`attachment_cache_dir`] and export writes next to the exported
/// note. This function remains the shared rule for import validation and the
/// export directory layout, and [`materialize_note_attachments`] uses it to
/// locate legacy files for backfill.
pub fn note_directory(
    conn: &Connection,
    node_id: i64,
    notes_dir: &str,
) -> Result<String, AttachmentError> {
    let ancestors = ancestor_titles(conn, node_id)?;
    let refs: Vec<&str> = ancestors.iter().map(|(title, _)| title.as_str()).collect();
    Ok(note_directory_from_titles(notes_dir, &refs))
}

/// The two historical vault-relative directories a note's old files can live
/// under.
///
/// * the **importer** layout — `<notes_dir>/<slug(ancestor)>/…`, where
///   pre-v7 imports wrote sibling `assets/` files and where [`note_directory`]
///   points today;
/// * the **exporter** layout — `<notes_dir>/<sort>-<slug(ancestor)>/…`, the
///   directory [`crate::export`] writes to (the sort prefix keeps sibling order
///   in a plain file listing).
///
/// [`materialize_note_attachments`] and the orphan manager try both for legacy
/// note-relative rows — whether from an old import, an export/re-import
/// round-trip, or a row awaiting backfill. Since v7 new bytes live in `blobs`
/// and neither directory receives files any more.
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
/// The historical logical directory of a note (and of its pre-v7 attachments)
/// is `<notes_dir>/<slug(ancestor 1)>/…/<slug(ancestor n)>`, where the slug is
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

/// Write `bytes` to a note's cache file unless an identical file is present.
///
/// The cache is disposable, so this only ever fills a gap; an existing file is
/// left alone (a concurrent import may have just written it). The parent
/// directory is created on demand.
fn ensure_cache_file(
    vault: &Vault,
    note_id: i64,
    name: &str,
    bytes: &[u8],
) -> Result<PathBuf, AttachmentError> {
    let assets_rel = attachment_cache_assets_dir(note_id);
    let assets_abs = resolve_in_vault(vault, &assets_rel)?;
    fs::create_dir_all(&assets_abs)?;
    let target = assets_abs.join(name);
    if !target.is_file() {
        write_atomic(&target, bytes)?;
    }
    Ok(target)
}

/// Whether `name` is a safe single path component usable as a stored
/// attachment file name (mirrors the server's `valid_attachment_name`).
///
/// Rejects empty names, over-long names, surrounding whitespace, `.`/`..`,
/// any `..` substring, path separators, Windows-reserved characters and
/// control characters so the value can never escape the cache directory.
pub fn valid_stored_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 200 {
        return false;
    }
    if name.trim() != name {
        return false;
    }
    if name == "." || name == ".." || name.contains("..") {
        return false;
    }
    !name.chars().any(|ch| {
        ch.is_control()
            || matches!(
                ch,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            )
    })
}

/// Import `bytes` under an exact stored file name (used when syncing an
/// attachment downloaded from the server).
///
/// Unlike [`import_attachment`], the stored name is not re-generated from a
/// slug + hash prefix: Markdown synced from another device references
/// `assets/<stored_name>` verbatim, so the cache file and row must keep that
/// exact name. The blob is still content-addressed by BLAKE3. When the note
/// already has a row whose basename equals `stored_name`, that row is updated
/// in place instead of inserting a duplicate.
pub fn import_attachment_named(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    note_id: i64,
    stored_name: &str,
    mime: Option<&str>,
    bytes: &[u8],
) -> Result<ImportedAttachment, AttachmentError> {
    if !valid_stored_name(stored_name) {
        return Err(AttachmentError::InvalidName(stored_name.to_string()));
    }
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

    let vault = Vault::open(vault_root.as_ref())?;
    let hash = content_hash(bytes);
    let resolved_mime: Option<String> = mime
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| mime_for_file_name(stored_name).map(str::to_string));

    // The database is the source of truth: store the payload first.
    db::insert_blob(conn, &hash, resolved_mime.as_deref(), size as i64, bytes)?;

    // Materialize the cache copy at the exact stored name. Reuse an identical
    // file; overwrite a stale/partial one atomically.
    let assets_rel = attachment_cache_assets_dir(note_id);
    let assets_abs = resolve_in_vault(&vault, &assets_rel)?;
    fs::create_dir_all(&assets_abs)?;
    let target = assets_abs.join(stored_name);
    let existed = target.is_file()
        && fs::read(&target)
            .map(|existing| content_hash(&existing) == hash)
            .unwrap_or(false);
    if !existed {
        write_atomic(&target, bytes)?;
    }
    let cache_rel = attachment_cache_path(note_id, stored_name);

    // Keep an existing row for this exact stored name on the same note.
    let existing_row = db::attachments_for_node(conn, note_id)?
        .into_iter()
        .find(|row| basename(&row.path) == stored_name);
    if let Some(row) = existing_row {
        conn.execute(
            "UPDATE attachments SET hash = ?1, blob_hash = ?2, mime = ?3, size = ?4, path = ?5 \
             WHERE id = ?6",
            params![
                &hash,
                &hash,
                resolved_mime.as_deref(),
                size as i64,
                &cache_rel,
                row.id
            ],
        )?;
        let updated = db::get_attachment(conn, row.id)?
            .ok_or_else(|| AttachmentError::Sqlite(rusqlite::Error::QueryReturnedNoRows))?;
        return Ok(ImportedAttachment {
            href: format!("{ASSETS_DIR}/{stored_name}"),
            filename: stored_name.to_string(),
            kind: AttachmentKind::from_mime(updated.mime.as_deref()),
            attachment: updated,
            deduplicated: true,
        });
    }

    match insert_attachment(
        conn,
        note_id,
        &hash,
        Some(&hash),
        resolved_mime.as_deref(),
        size,
        &cache_rel,
    ) {
        Ok(row) => Ok(ImportedAttachment {
            href: format!("{ASSETS_DIR}/{stored_name}"),
            filename: stored_name.to_string(),
            kind: AttachmentKind::from_mime(row.mime.as_deref()),
            attachment: row,
            deduplicated: false,
        }),
        Err(err) => {
            if !existed {
                let _ = fs::remove_file(&target);
            }
            Err(err)
        }
    }
}

/// Import `bytes` as an attachment of `note_id`.
///
/// The payload is stored in `blobs` (de-duplicated by BLAKE3) and materialized
/// into the note's cache directory; the returned `href` is
/// `assets/<stored_name>`, relative to that cache directory. `note_dir` is the
/// note's *logical* directory (see [`note_directory`]); it is still validated
/// so a traversal attempt fails early, but it no longer determines where the
/// bytes are written — that is the per-note cache, independent of tree moves.
///
/// Rejects payloads over [`MAX_ATTACHMENT_BYTES`] and notes that do not exist
/// before touching the filesystem.
pub fn import_attachment(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    note_id: i64,
    note_dir: &str,
    file_name: &str,
    bytes: &[u8],
) -> Result<ImportedAttachment, AttachmentError> {
    // Reject an oversized payload before any HEIC decode: decoding is far more
    // expensive than the length check, and a converted JPEG is checked again
    // below because it can be larger than its HEIC source.
    let original_size = bytes.len() as u64;
    if original_size > MAX_ATTACHMENT_BYTES {
        return Err(AttachmentError::TooLarge {
            size: original_size,
            max: MAX_ATTACHMENT_BYTES,
        });
    }

    // HEIC/HEIF is not renderable in the editor's webview. Convert it to JPEG
    // *before* hashing and storing, so new paste/drop/Docmost imports never
    // write HEIC. A failed conversion keeps the original name and bytes; the
    // attachment must never be lost because a decoder hit an unsupported file.
    let mut jpeg_name = None;
    let mut jpeg_bytes = None;
    if heic::is_heic_file_name(file_name) {
        if let Some(converted) = heic::convert_heic_to_jpeg(bytes) {
            jpeg_name = Some(heic::jpeg_file_name(file_name));
            jpeg_bytes = Some(converted);
        }
    }
    let (file_name, bytes) = match (jpeg_name.as_deref(), jpeg_bytes.as_deref()) {
        (Some(name), Some(payload)) => (name, payload),
        _ => (file_name, bytes),
    };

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
    // Resolve once to reject traversal/symlink escapes before any lookup. The
    // logical directory is no longer a storage location, but rejecting `..`
    // keeps the command surface consistent.
    resolve_in_vault(&vault, &note_dir)?;

    let hash = content_hash(bytes);
    let mime = mime_for_file_name(file_name).map(str::to_string);

    // The database is the source of truth: store the payload first. A repeat
    // hash is a no-op and later references share this one row.
    db::insert_blob(conn, &hash, mime.as_deref(), size as i64, bytes)?;

    // 1) This note already references these exact bytes: reuse its row and
    //    re-materialize the cache file if it had been deleted. A legacy row
    //    (blob_hash NULL, old on-disk path) is upgraded here as well.
    if let Some(mut existing) = attachment_for_node_hash(conn, note_id, &hash)? {
        let name = basename(&existing.path).to_string();
        if !name.is_empty() {
            let cache_rel = attachment_cache_path(note_id, &name);
            ensure_cache_file(&vault, note_id, &name, bytes)?;
            if existing.blob_hash.as_deref() != Some(hash.as_str())
                || existing.path != cache_rel
                || existing.hash != hash
                || existing.size != size as i64
            {
                conn.execute(
                    "UPDATE attachments SET blob_hash = ?1, path = ?2, hash = ?3, size = ?4 \
                     WHERE id = ?5",
                    params![&hash, &cache_rel, &hash, size as i64, existing.id],
                )?;
                existing = db::get_attachment(conn, existing.id)?.ok_or_else(|| {
                    AttachmentError::Sqlite(rusqlite::Error::QueryReturnedNoRows)
                })?;
            }
            return Ok(ImportedAttachment {
                href: format!("{ASSETS_DIR}/{name}"),
                filename: name,
                kind: AttachmentKind::from_mime(existing.mime.as_deref()),
                attachment: existing,
                deduplicated: true,
            });
        }
    }

    // 2) New reference for this note: choose a cache-local file name (identical
    //    orphaned cache bytes are reused) and record the row.
    let assets_rel = attachment_cache_assets_dir(note_id);
    let assets_abs = resolve_in_vault(&vault, &assets_rel)?;
    fs::create_dir_all(&assets_abs)?;
    let stored_name = pick_stored_name(&assets_abs, file_name, &hash)?;
    let target = assets_abs.join(&stored_name);
    let existed = target.is_file()
        && fs::read(&target)
            .map(|existing| content_hash(&existing) == hash)
            .unwrap_or(false);
    if !existed {
        write_atomic(&target, bytes)?;
    }
    let stored_rel = attachment_cache_path(note_id, &stored_name);
    match insert_attachment(
        conn,
        note_id,
        &hash,
        Some(&hash),
        mime.as_deref(),
        size,
        &stored_rel,
    ) {
        Ok(row) => Ok(ImportedAttachment {
            href: format!("{ASSETS_DIR}/{stored_name}"),
            filename: stored_name,
            kind: AttachmentKind::from_mime(row.mime.as_deref()),
            attachment: row,
            deduplicated: existed,
        }),
        Err(err) => {
            // The cache is disposable, but do not leave a file that no row
            // knows about when the row itself failed to insert.
            if !existed {
                let _ = fs::remove_file(&target);
            }
            Err(err)
        }
    }
}

/// Whether a recorded path is written against the vault root.
///
/// Paths under the notes directory (`notes/…`) and under `.znotes/` (the
/// attachment cache) are vault-relative. Everything else — notably the legacy
/// `assets/<name>` spelling — is relative to the note's directory, so reading
/// it against the vault root could pick up an unrelated same-named file.
fn stored_path_is_vault_relative(stored: &str, notes_dir: &str) -> bool {
    let stored = normalize_dir(stored);
    let config = normalize_dir(CONFIG_DIR);
    if stored == config || stored.starts_with(&format!("{config}/")) {
        return true;
    }
    let notes = normalize_dir(notes_dir);
    !notes.is_empty() && (stored == notes || stored.starts_with(&format!("{notes}/")))
}

/// Read the bytes behind a legacy attachment row from whatever source still
/// exists: the recorded path (absolute or vault-relative), the note-relative
/// spelling under either historical directory, the note's sibling `assets/`,
/// and finally the cache file itself.
fn legacy_attachment_bytes(
    vault: &Vault,
    row: &Attachment,
    name: &str,
    notes_dir: &str,
    importer_dir: &str,
    exporter_dir: &str,
    cache_abs: &Path,
) -> Result<Option<Vec<u8>>, AttachmentError> {
    let recorded_is_absolute = Path::new(&row.path).is_absolute();
    if recorded_is_absolute || stored_path_is_vault_relative(&row.path, notes_dir) {
        if let Some(path) = existing_file(vault, &row.path) {
            return Ok(Some(fs::read(path)?));
        }
    }

    if !recorded_is_absolute {
        let recorded = normalize_dir(&row.path);
        if !recorded.is_empty() && !recorded.split('/').any(|part| part == "..") {
            for dir in [importer_dir, exporter_dir] {
                let joined = join_rel(dir, &recorded);
                if let Some(path) = existing_file(vault, &joined) {
                    return Ok(Some(fs::read(path)?));
                }
            }
        }
    }

    for dir in [importer_dir, exporter_dir] {
        let joined = join_rel(&join_rel(dir, ASSETS_DIR), name);
        if let Some(path) = existing_file(vault, &joined) {
            return Ok(Some(fs::read(path)?));
        }
    }

    if cache_abs.is_file() {
        return Ok(Some(fs::read(cache_abs)?));
    }
    Ok(None)
}

/// Reconcile one note's attachments with the blob store, rebuild its cache and
/// convert legacy HEIC/HEIF attachments to JPEG.
///
/// `notes_dir` is the configured notes directory (the same value
/// [`note_directory`] takes). For every `attachments` row of `note_id`:
///
/// 1. If `blob_hash` is `NULL`, the row is a pre-migration reference. Its bytes
///    are read from the recorded path or the note's historical `assets/`
///    directory (both the importer and exporter layouts), stored in `blobs`,
///    and the row is linked (`blob_hash`, canonical BLAKE3 `hash`, `size`). A
///    row whose bytes are nowhere on disk is skipped — never deleted, never an
///    error.
/// 2. The cache file `<vault>/.znotes/cache/attachments/<note_id>/assets/
///    <basename>` is rebuilt from the blob when missing, and the row's `path`
///    is repointed at it.
/// 3. Stale cross-directory `href`s in the note body are rewritten to the
///    canonical `assets/<basename>` reference. Both a `../…` spelling left by
///    an earlier move and the bare `assets/<basename>` form are covered.
/// 4. A row whose name is HEIC/HEIF is read from its blob and converted to
///    JPEG with [`crate::heic::convert_heic_to_jpeg`], stored through
///    [`import_attachment`], and the body's old `href` is replaced with the new
///    `.jpg` href. The old row and its unreferenced blob/cache file are
///    removed. A conversion failure leaves the HEIC row untouched.
///
/// All database changes happen in one `IMMEDIATE` transaction; cache writes are
/// not transactional, so a crash can leave an extra file, which the next pass
/// reuses. The whole pass is idempotent: a consistent vault changes nothing
/// and does not bump `nodes.updated_at`. The cache directory can be deleted at
/// any time; this function (run when a note opens) rebuilds it.
///
/// An unknown or soft-deleted note is [`AttachmentError::NoteNotFound`].
pub fn materialize_note_attachments(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    note_id: i64,
    notes_dir: &str,
) -> Result<NormalizedAttachments, AttachmentError> {
    db::get_node(conn, note_id)?
        .filter(|node| !node.deleted)
        .ok_or(AttachmentError::NoteNotFound(note_id))?;
    let vault = Vault::open(vault_root.as_ref())?;
    let tx = db::begin_immediate_unchecked(conn)?;
    let note_dir = note_directory(&tx, note_id, notes_dir)?;
    let (importer_dir, exporter_dir) = note_directory_variants(&tx, note_id, notes_dir)?;
    let rows = db::attachments_for_node(&tx, note_id)?;
    let mut blocks = db::block::blocks_for_node(&tx, note_id)?;
    let original_contents: Vec<String> = blocks.iter().map(|block| block.content.clone()).collect();

    /// One attachment row after the backfill/materialize phase.
    struct Planned {
        id: i64,
        /// Stored file name inside the note's cache `assets/` directory.
        name: String,
        /// Href spellings the old body might contain.
        old_hrefs: Vec<String>,
        /// Canonical local reference (`assets/<name>`).
        new_href: String,
        /// Blob that currently backs the row.
        blob_hash: String,
        /// Vault-relative cache path.
        cache_rel: String,
        /// Absolute cache path (already materialized).
        cache_abs: PathBuf,
    }

    let mut moved = 0usize;
    let mut plans: Vec<Planned> = Vec::new();
    for mut row in rows {
        let name = basename(&row.path).to_string();
        if name.is_empty() {
            continue;
        }
        let cache_rel = attachment_cache_path(note_id, &name);
        let cache_abs = resolve_in_vault(&vault, &cache_rel)?;

        // Resolve the blob. Trust the recorded link, then a hash that already
        // matches a blob (possible after a partial backfill), then the legacy
        // file on disk.
        let mut blob_hash = match row.blob_hash.as_deref() {
            Some(hash) if db::blob_exists(&tx, hash)? => Some(hash.to_string()),
            _ => None,
        };
        if blob_hash.is_none() && !row.hash.is_empty() && db::blob_exists(&tx, &row.hash)? {
            blob_hash = Some(row.hash.clone());
        }
        if blob_hash.is_none() {
            let Some(bytes) = legacy_attachment_bytes(
                &vault,
                &row,
                &name,
                notes_dir,
                &importer_dir,
                &exporter_dir,
                &cache_abs,
            )?
            else {
                // No blob and no file: keep the row untouched (never lose it).
                continue;
            };
            let hash = content_hash(&bytes);
            let mime = row
                .mime
                .clone()
                .or_else(|| mime_for_file_name(&name).map(str::to_string));
            db::insert_blob(&tx, &hash, mime.as_deref(), bytes.len() as i64, &bytes)?;
            tx.execute(
                "UPDATE attachments SET hash = ?1, size = ?2, blob_hash = ?3, mime = ?4 \
                 WHERE id = ?5",
                params![&hash, bytes.len() as i64, &hash, &mime, row.id],
            )?;
            row.hash = hash.clone();
            row.size = bytes.len() as i64;
            row.blob_hash = Some(hash.clone());
            row.mime = mime;
            blob_hash = Some(hash);
        }
        let blob_hash = blob_hash.expect("blob resolved above");

        // Rebuild the disposable cache file from the authoritative blob.
        if !cache_abs.is_file() {
            let Some(bytes) = db::blob_bytes(&tx, &blob_hash)? else {
                continue;
            };
            if let Some(parent) = cache_abs.parent() {
                fs::create_dir_all(parent)?;
            }
            write_atomic(&cache_abs, &bytes)?;
        }

        if normalize_dir(&row.path) != cache_rel {
            tx.execute(
                "UPDATE attachments SET path = ?1 WHERE id = ?2",
                params![&cache_rel, row.id],
            )?;
            moved += 1;
        }

        let mut old_hrefs = vec![
            relative_href(&note_dir, &row.path),
            format!("{ASSETS_DIR}/{name}"),
        ];
        old_hrefs.retain(|href| !href.is_empty());
        // Longest first: a `../…` variant contains the bare `assets/…` tail,
        // so replacing the shorter one first would leave the stale prefix.
        old_hrefs.sort_by_key(|href| std::cmp::Reverse(href.len()));
        old_hrefs.dedup();
        plans.push(Planned {
            id: row.id,
            name: name.clone(),
            old_hrefs,
            new_href: format!("{ASSETS_DIR}/{name}"),
            blob_hash,
            cache_rel,
            cache_abs,
        });
    }

    for plan in &plans {
        rewrite_hrefs(&mut blocks, &plan.old_hrefs, &plan.new_href);
        rewrite_stale_asset_hrefs(&mut blocks, &plan.name, &plan.new_href);
    }

    let mut converted = 0usize;
    for plan in &plans {
        if !heic::is_heic_file_name(&plan.name) {
            continue;
        }
        let Some(bytes) = db::blob_bytes(&tx, &plan.blob_hash)? else {
            continue;
        };
        let Some(jpeg) = heic::convert_heic_to_jpeg(&bytes) else {
            continue; // Unsupported/corrupt HEIC: keep the original row + cache.
        };
        let jpg_name = heic::jpeg_file_name(&plan.name);
        let imported = import_attachment(
            &tx,
            vault_root.as_ref(),
            note_id,
            &note_dir,
            &jpg_name,
            &jpeg,
        )?;

        let mut old_hrefs = plan.old_hrefs.clone();
        old_hrefs.push(plan.new_href.clone());
        rewrite_hrefs(&mut blocks, &old_hrefs, &imported.href);
        rewrite_stale_asset_hrefs(&mut blocks, &plan.name, &imported.href);

        tx.execute("DELETE FROM attachments WHERE id = ?1", [plan.id])?;
        // Drop the source blob only when no other row still references it.
        tx.execute(
            "DELETE FROM blobs WHERE hash = ?1 \
             AND NOT EXISTS (SELECT 1 FROM attachments WHERE blob_hash = ?1)",
            [&plan.blob_hash],
        )?;
        let still_referenced: i64 = tx.query_row(
            "SELECT COUNT(*) FROM attachments WHERE path = ?1",
            [&plan.cache_rel],
            |row| row.get(0),
        )?;
        if still_referenced == 0 {
            // Best-effort: the cache is disposable either way.
            let _ = fs::remove_file(&plan.cache_abs);
        }
        converted += 1;
    }

    let mut hrefs_updated = 0usize;
    for (block, original) in blocks.iter().zip(original_contents.iter()) {
        if block.content == *original {
            continue;
        }
        tx.execute(
            "UPDATE blocks SET content = ?1 WHERE id = ?2",
            params![&block.content, block.id],
        )?;
        hrefs_updated += 1;
    }

    if moved > 0 || converted > 0 || hrefs_updated > 0 {
        tx.execute(
            "UPDATE nodes SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') \
             WHERE id = ?1",
            [note_id],
        )?;
    }

    tx.commit()?;
    Ok(NormalizedAttachments {
        moved,
        converted,
        hrefs_updated,
    })
}

/// Backwards-compatible name for [`materialize_note_attachments`].
///
/// Older callers (and the desktop `get_note` command before this rework) used
/// "normalize" for the same reconciliation pass. The behavior is identical.
pub fn normalize_note_attachments(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    note_id: i64,
    notes_dir: &str,
) -> Result<NormalizedAttachments, AttachmentError> {
    materialize_note_attachments(conn, vault_root, note_id, notes_dir)
}

/// Authoritative bytes for one attachment, resolved from its vault path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentBytes {
    pub bytes: Vec<u8>,
    pub attachment: Attachment,
    /// Content hash used to key temporary extraction directories.
    pub hash: String,
}

/// Read an attachment's bytes for a vault-relative path (for example
/// `.znotes/cache/attachments/<note_id>/assets/<name>`).
///
/// The `blobs` table is the source of truth: when `blob_hash` (or a legacy
/// row's `hash`) points at a stored blob, those bytes win even if the
/// disposable cache file is gone. A legacy row without a blob falls back to
/// its recorded file or cache file under the vault root. Returns `Ok(None)`
/// when no attachment row matches or no bytes can be found.
pub fn read_attachment_bytes_for_path(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    relative_path: &str,
) -> Result<Option<AttachmentBytes>, AttachmentError> {
    let relative = normalize_dir(relative_path);
    if relative.is_empty() || relative.split('/').any(|part| part == "..") {
        return Err(AttachmentError::PathEscape(PathBuf::from(relative_path)));
    }
    let Some(row) = db::find_attachment_by_vault_path(conn, &relative)? else {
        return Ok(None);
    };

    let mut blob_hash = row.blob_hash.clone().filter(|hash| !hash.is_empty());
    if blob_hash.is_none() && !row.hash.is_empty() && db::blob_exists(conn, &row.hash)? {
        blob_hash = Some(row.hash.clone());
    }
    if let Some(hash) = blob_hash {
        if let Some(bytes) = db::blob_bytes(conn, &hash)? {
            return Ok(Some(AttachmentBytes {
                bytes,
                attachment: row,
                hash,
            }));
        }
    }

    // Legacy rows (or a missing blob): fall back to the recorded/cache file.
    let root = vault_root.as_ref();
    let vault = Vault::open(root)?;
    let name = basename(&row.path).to_string();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if !name.is_empty() {
        let cache_rel = attachment_cache_path(row.node_id, &name);
        if let Ok(path) = vault.resolve(&cache_rel) {
            candidates.push(path);
        }
    }
    let recorded = Path::new(&row.path);
    if recorded.is_absolute() {
        if let (Ok(canonical), Ok(canonical_root)) =
            (fs::canonicalize(recorded), fs::canonicalize(root))
        {
            if canonical.starts_with(&canonical_root) && canonical.is_file() {
                candidates.push(canonical);
            }
        }
    } else if let Ok(path) = vault.resolve(&row.path) {
        candidates.push(path);
    }
    if let Ok(path) = vault.resolve(&relative) {
        candidates.push(path);
    }
    for candidate in candidates {
        if candidate.is_file() {
            let bytes = fs::read(&candidate)?;
            let hash = content_hash(&bytes);
            return Ok(Some(AttachmentBytes {
                bytes,
                attachment: row,
                hash,
            }));
        }
    }
    Ok(None)
}

/// Replace every occurrence of each stale href in `blocks` with `new_href`.
fn rewrite_hrefs(blocks: &mut [Block], old_hrefs: &[String], new_href: &str) {
    for block in blocks {
        for old in old_hrefs {
            if old != new_href && !old.is_empty() && block.content.contains(old.as_str()) {
                block.content = block.content.replace(old.as_str(), new_href);
            }
        }
    }
}

/// Rewrite every link target that ends in `assets/<name>` to `new_href`.
///
/// A note that moved between folders can carry a `../old-folder/assets/<name>`
/// target. Once the row points at the per-note cache there is no stored old
/// directory to compute that spelling from, so this pass recognizes the stable
/// `assets/<name>` tail and strips whatever relative prefix precedes it. Text
/// that is already the canonical href is left byte-identical.
fn rewrite_stale_asset_hrefs(blocks: &mut [Block], name: &str, new_href: &str) {
    let needle = format!("{ASSETS_DIR}/{name}");
    for block in blocks {
        if !block.content.contains(&needle) {
            continue;
        }
        let mut out = String::with_capacity(block.content.len());
        let mut cursor = 0usize;
        while let Some(offset) = block.content[cursor..].find(&needle) {
            let index = cursor + offset;
            let mut start = index;
            while start > 0 {
                let ch = block.content[..start].chars().next_back().unwrap();
                if ch.is_alphanumeric()
                    || matches!(
                        ch,
                        '/' | '\\' | '.' | '_' | '-' | '~' | '%' | '@' | ':' | '+'
                    )
                {
                    start -= ch.len_utf8();
                } else {
                    break;
                }
            }
            out.push_str(&block.content[cursor..start]);
            out.push_str(new_href);
            cursor = index + needle.len();
        }
        out.push_str(&block.content[cursor..]);
        if out != block.content {
            block.content = out;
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
        &format!(
            "SELECT {} FROM attachments WHERE node_id = ?1 AND hash = ?2 ORDER BY id LIMIT 1",
            Attachment::COLUMNS
        ),
        params![node_id, hash],
        Attachment::from_row,
    )
    .optional()
}

fn insert_attachment(
    conn: &Connection,
    node_id: i64,
    hash: &str,
    blob_hash: Option<&str>,
    mime: Option<&str>,
    size: u64,
    path: &str,
) -> Result<Attachment, AttachmentError> {
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, blob_hash, mime, size, path) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![db::new_uid(), node_id, hash, blob_hash, mime, size as i64, path],
    )?;
    let id = conn.last_insert_rowid();
    db::get_attachment(conn, id)?
        .ok_or_else(|| AttachmentError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
}
