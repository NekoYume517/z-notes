//! Attachment manager: listing/filtering, orphan detection and content
//! duplicate grouping (N19).
//!
//! The importer (N16) owns the write path; this module is the read/repair
//! surface the attachment manager UI needs:
//!
//! * [`list_attachments`] — filter the `attachments` table by note, kind
//!   (`image` / `pdf` / `audio` / `video` / `file`), size range, and page it
//!   with `offset` + `limit` while returning the full match count.
//! * [`find_orphan_attachments`] — reconcile the database against the disk.
//!   The two orphan directions are kept separate because their remedies are
//!   different:
//!   * **missing** — a row exists but its file does not (report only; a row can
//!     be re-materialized by a later import, so nothing is deleted);
//!   * **untracked** — a file lives in an `assets/` directory with no row
//!     (deletable, since nothing references it).
//! * [`cleanup_orphans`] — the reconciliation action. It is **read-only by
//!   default**: it returns the same lists as
//!   [`find_orphan_attachments`] and deletes nothing. Removal requires an
//!   explicit [`CleanupOptions::force`] through [`cleanup_orphans_with`], and
//!   even then only files that no row resolves to are touched. Rows whose file
//!   went missing are *never* removed automatically, only reported.
//! * [`duplicate_groups`] — group rows by content hash so the UI can show
//!   "same content, several references" groups.
//! * [`attachment_usage`] — aggregate bytes and row counts overall, by kind and
//!   by the notes that reference the most bytes. Bytes count each distinct
//!   blob once (the database footprint), never the rebuildable cache files.
//!
//! ## Blobs vs. cache
//!
//! Since schema v7 the authoritative bytes live in `blobs` and a row's
//! `blob_hash` links to them. A blob-backed row is always reported as tracked:
//! its cache file (under `.znotes/cache/attachments/…`) is disposable and
//! rebuilt on the next note open, so deleting the cache is not an orphan.
//!
//! A row without a blob is a pre-migration reference whose file still lives on
//! disk; the path-shape rules below decide whether it is missing or tracked.
//!
//! ## Path bases
//!
//! A legacy row's `path` is read against a base inferred from its shape:
//!
//! * **vault-relative** — the attachment cache (`.znotes/cache/attachments/…`)
//!   and the historical importer paths under the configured notes directory
//!   (`notes/0000-project/assets/x.png`) are resolved against the vault root
//!   **only**, so a same-named copy elsewhere can never hide a missing file.
//! * **note-relative (legacy)** — older import rows store `assets/x.png`. They
//!   are resolved against the note's directory in both the importer layout
//!   (slugged ancestors) and the exporter layout (sort-prefixed ancestors), so
//!   data imported before the baseline fix is still recognized. The lookup is
//!   historical: a soft-deleted note (or deleted ancestors) still yields the
//!   directory it occupied, because the row and its file survive in the trash
//!   and must not be reported missing — or deleted by a forced cleanup — while
//!   a restore could still need them (N65).
//! * **absolute** — honoured as-is.
//!
//! The shape rule is deliberately strict: the vault-root fallback that the
//! previous revision applied to every relative path is gone, because it turned
//! `notes/inbox/assets/x.png` (missing) into "tracked" merely because
//! `assets/x.png` happened to exist at the vault root.
//!
//! ## Disk scope and safety
//!
//! The importer's directory rule is `<notes_dir>/<slugged ancestors…>/assets/`
//! (see [`crate::attachments`]'s module docs), so the reconciliation scan only
//! looks inside directories literally named `assets` under the configured
//! notes directory. That avoids flagging the `.znotes/` database, config files
//! or an unrelated export directory as orphans. A notes directory that would
//! widen the scan to the whole vault (`notes_dir = "."`, an absolute path, a
//! `..` component) is rejected with [`AttachmentError::PathEscape`] rather than
//! scanned.
//!
//! Deletes only ever target files inside a note `assets/` directory, are
//! guarded by an explicit [`CleanupOptions::force`], and are additionally
//! resolved through [`Vault::resolve`] and canonicalized so the cleanup refuses
//! anything whose canonical path is not inside the vault root (a
//! junction/symlink cannot redirect a delete outside).
//!
//! Matching keys are normalized per platform: separators are unified
//! everywhere; Windows also folds case and normalizes to NFC, because its
//! filesystems are case-insensitive and `assets` vs `Assets` is one directory.
//! Other platforms stay case-sensitive.
//!
//! Every function takes the open database connection and the vault root;
//! opening the database and locating the vault root stay command-layer
//! concerns (N19's Tauri commands do exactly that).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection};
use serde::{Deserialize, Serialize};

use crate::attachments::{basename, normalize_dir, AttachmentError, AttachmentKind, ASSETS_DIR};
use crate::db::Attachment;
use crate::vault::{Vault, VaultError};

/// Rows returned when the caller does not ask for a page size.
pub const DEFAULT_ATTACHMENT_PAGE_SIZE: u32 = 100;

/// Upper bound for one page, so a bad request cannot load the whole table.
pub const MAX_ATTACHMENT_PAGE_SIZE: u32 = 1_000;

/* -------------------------------------------------------------------------- */
/* Listing                                                                     */
/* -------------------------------------------------------------------------- */

/// How the attachment list should be narrowed and paged.
///
/// `offset`/`limit` page the *filtered* result; `total` in
/// [`AttachmentList`] always counts every match, not just the page. A `limit`
/// of `0` means [`DEFAULT_ATTACHMENT_PAGE_SIZE`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AttachmentFilter {
    /// Only attachments referenced by this note.
    pub node_id: Option<i64>,
    /// Only attachments rendered as this kind (derived from the MIME type).
    pub kind: Option<AttachmentKind>,
    /// Minimum size in bytes (inclusive).
    pub min_size: Option<u64>,
    /// Maximum size in bytes (inclusive).
    pub max_size: Option<u64>,
    /// Rows to skip from the start of the filtered result.
    pub offset: u32,
    /// Maximum rows in the page (`0` → [`DEFAULT_ATTACHMENT_PAGE_SIZE`]).
    pub limit: u32,
}

impl AttachmentFilter {
    /// The page size this filter resolves to, clamped to
    /// [`MAX_ATTACHMENT_PAGE_SIZE`].
    pub fn effective_limit(&self) -> u32 {
        match self.limit {
            0 => DEFAULT_ATTACHMENT_PAGE_SIZE,
            limit => limit.min(MAX_ATTACHMENT_PAGE_SIZE),
        }
    }
}

/// One attachment row plus the display file name derived from its path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentEntry {
    pub id: i64,
    pub uid: String,
    pub node_id: i64,
    /// Content hash (BLAKE3 for imports).
    pub hash: String,
    pub mime: Option<String>,
    /// Size in bytes.
    pub size: i64,
    /// Vault-relative cache path (or a legacy on-disk path before backfill).
    pub path: String,
    /// Hash of the `blobs` row holding the authoritative bytes; `None` for a
    /// legacy row that has not been backfilled yet.
    pub blob_hash: Option<String>,
    /// Final path component of [`Self::path`].
    pub filename: String,
    pub created_at: String,
}

impl From<Attachment> for AttachmentEntry {
    fn from(row: Attachment) -> Self {
        Self {
            filename: basename(&row.path).to_string(),
            id: row.id,
            uid: row.uid,
            node_id: row.node_id,
            hash: row.hash,
            mime: row.mime,
            size: row.size,
            path: row.path,
            blob_hash: row.blob_hash,
            created_at: row.created_at,
        }
    }
}

/// One page of the filtered attachment list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentList {
    /// Rows on this page, ordered by id.
    pub items: Vec<AttachmentEntry>,
    /// Number of rows matching the filter across all pages.
    pub total: u32,
    /// Offset this page started at.
    pub offset: u32,
    /// Effective page size.
    pub limit: u32,
    /// Whether another page exists after this one.
    pub has_more: bool,
}

/// The `WHERE` clause fragment (without `WHERE`) for a kind filter.
fn kind_predicate(kind: AttachmentKind) -> &'static str {
    match kind {
        AttachmentKind::Image => "mime LIKE 'image/%'",
        AttachmentKind::Pdf => "mime = 'application/pdf'",
        AttachmentKind::Audio => "mime LIKE 'audio/%'",
        AttachmentKind::Video => "mime LIKE 'video/%'",
        AttachmentKind::File => {
            "(mime IS NULL OR mime = '' OR (mime NOT LIKE 'image/%' \
             AND mime NOT LIKE 'audio/%' AND mime NOT LIKE 'video/%' \
             AND mime <> 'application/pdf'))"
        }
    }
}

/// Build the shared `WHERE` clause and positional parameters for a filter.
fn filter_sql(filter: &AttachmentFilter) -> (String, Vec<Value>) {
    let mut sql = String::from(" WHERE 1 = 1");
    let mut params: Vec<Value> = Vec::new();
    if let Some(node_id) = filter.node_id {
        sql.push_str(" AND node_id = ?");
        params.push(Value::Integer(node_id));
    }
    if let Some(kind) = filter.kind {
        sql.push_str(" AND ");
        sql.push_str(kind_predicate(kind));
    }
    if let Some(min_size) = filter.min_size {
        sql.push_str(" AND size >= ?");
        params.push(Value::Integer(min_size.min(i64::MAX as u64) as i64));
    }
    if let Some(max_size) = filter.max_size {
        sql.push_str(" AND size <= ?");
        params.push(Value::Integer(max_size.min(i64::MAX as u64) as i64));
    }
    (sql, params)
}

/// List attachments matching `filter`, one page at a time.
///
/// Rows are ordered by id (stable insertion order) so paging never duplicates
/// or skips a row while the page size stays within
/// [`MAX_ATTACHMENT_PAGE_SIZE`].
pub fn list_attachments(
    conn: &Connection,
    filter: &AttachmentFilter,
) -> Result<AttachmentList, AttachmentError> {
    let (where_sql, params) = filter_sql(filter);

    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM attachments{where_sql}"),
        params_from_iter(params.iter()),
        |row| row.get(0),
    )?;

    let limit = filter.effective_limit();
    let mut page_params = params;
    page_params.push(Value::Integer(i64::from(limit)));
    page_params.push(Value::Integer(i64::from(filter.offset)));

    let sql = format!(
        "SELECT {} FROM attachments{where_sql} ORDER BY id LIMIT ? OFFSET ?",
        Attachment::COLUMNS
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(page_params.iter()), Attachment::from_row)?;
    let items: Vec<AttachmentEntry> = rows
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(AttachmentEntry::from)
        .collect();

    let total = u32::try_from(total).unwrap_or(u32::MAX);
    let page_end = u64::from(filter.offset) + items.len() as u64;
    Ok(AttachmentList {
        has_more: page_end < u64::from(total),
        items,
        total,
        offset: filter.offset,
        limit,
    })
}

/* -------------------------------------------------------------------------- */
/* Orphans                                                                     */
/* -------------------------------------------------------------------------- */

/// A file found on disk under an `assets/` directory with no database row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UntrackedFile {
    /// Vault-relative path with `/` separators.
    pub path: String,
    /// Size in bytes.
    pub size: u64,
}

/// The two orphan directions found by [`find_orphan_attachments`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrphanReport {
    /// Rows whose stored file is missing on disk (never auto-deleted).
    pub missing: Vec<AttachmentEntry>,
    /// Files under `assets/` with no row.
    pub untracked: Vec<UntrackedFile>,
}

impl OrphanReport {
    /// Whether the report is empty (vault and database agree).
    pub fn is_empty(&self) -> bool {
        self.missing.is_empty() && self.untracked.is_empty()
    }
}

/// Outcome of [`cleanup_orphans`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupOutcome {
    /// Whether this was a rehearsal (nothing was deleted).
    pub dry_run: bool,
    /// Files with no row (would be / were deleted).
    pub untracked: Vec<UntrackedFile>,
    /// Rows whose file is missing (reported only, never deleted).
    pub missing: Vec<AttachmentEntry>,
    /// Vault-relative paths actually removed (empty for a dry run).
    pub removed: Vec<String>,
    /// Files that could not be removed, with the reason.
    pub failed: Vec<CleanupFailure>,
}

/// One untracked file that could not be deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupFailure {
    pub path: String,
    pub reason: String,
}

/// Every attachment row, ordered by id.
fn all_attachments(conn: &Connection) -> Result<Vec<AttachmentEntry>, AttachmentError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {} FROM attachments ORDER BY id",
        Attachment::COLUMNS
    ))?;
    let rows = stmt.query_map([], Attachment::from_row)?;
    Ok(rows
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .map(AttachmentEntry::from)
        .collect())
}

/// Normalize a path to `/`-separated form.
fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// Unicode NFC normalization of `input` on Windows, identity elsewhere.
///
/// Windows compares names by UTF-16 code units, so a composed and a decomposed
/// spelling of the same character are different names there; folding both to
/// NFC keeps one file from being reported as two. The API is called directly
/// through `kernel32` so normalizing paths does not pull a large Unicode table
/// into the default build.
#[cfg(windows)]
fn nfc_normalize(input: &str) -> String {
    use std::os::windows::ffi::OsStrExt;

    const NORMALIZATION_FORM_C: u32 = 1;
    extern "system" {
        fn NormalizeString(
            form: u32,
            source: *const u16,
            source_len: i32,
            destination: *mut u16,
            destination_len: i32,
        ) -> i32;
    }

    let wide: Vec<u16> = std::ffi::OsStr::new(input).encode_wide().collect();
    if wide.is_empty() {
        return String::new();
    }
    let needed = unsafe {
        NormalizeString(
            NORMALIZATION_FORM_C,
            wide.as_ptr(),
            wide.len() as i32,
            std::ptr::null_mut(),
            0,
        )
    };
    if needed == 0 {
        return input.to_string();
    }
    let capacity = needed.unsigned_abs() as usize;
    let mut buffer = vec![0u16; capacity];
    let written = unsafe {
        NormalizeString(
            NORMALIZATION_FORM_C,
            wide.as_ptr(),
            wide.len() as i32,
            buffer.as_mut_ptr(),
            capacity as i32,
        )
    };
    if written <= 0 || written as usize > buffer.len() {
        return input.to_string();
    }
    buffer.truncate(written as usize);
    String::from_utf16_lossy(&buffer)
}

#[cfg(not(windows))]
fn nfc_normalize(input: &str) -> String {
    input.to_string()
}

/// The comparison key used to match a row's path against a disk file.
///
/// Separators are unified to `/` everywhere. Windows also folds case and
/// normalizes to NFC (its filesystems are case-insensitive but not
/// normalization-insensitive), so `assets` and `Assets` are the same tracked
/// file. Other platforms stay case-sensitive and byte-exact.
fn path_key(raw: &str) -> String {
    let unified = nfc_normalize(&raw.replace('\\', "/"));
    #[cfg(windows)]
    {
        unified.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        unified
    }
}

/// The key for an absolute path, relative to the vault root when it lives
/// inside it.
fn absolute_key(vault_root: &Path, path: &Path) -> String {
    match path.strip_prefix(vault_root) {
        Ok(relative) => path_key(&normalize_path(relative)),
        Err(_) => path_key(&normalize_path(path)),
    }
}

/// Whether a stored path is written against the vault root.
///
/// Producers that record a vault-relative path write it under the configured
/// notes directory (`notes/…`) or, since migration 7, under the attachment
/// cache (`.znotes/cache/attachments/…`); those prefixes are the shape test.
/// Paths that do not start with either are legacy note-relative rows and must
/// not be read against the vault root: doing so would let an unrelated
/// same-named file at the vault root mask a missing real file.
fn is_vault_relative(stored: &str, notes_dir: &str) -> bool {
    let stored_key = path_key(&normalize_dir(stored));
    let config_key = path_key(crate::vault::CONFIG_DIR);
    if stored_key == config_key || stored_key.starts_with(&format!("{config_key}/")) {
        return true;
    }
    let notes = normalize_dir(notes_dir);
    if notes.is_empty() {
        return false;
    }
    let notes_key = path_key(&notes);
    stored_key == notes_key || stored_key.starts_with(&format!("{notes_key}/"))
}

/// Every filesystem location a stored attachment path could mean.
///
/// The baseline is inferred from the path shape ([`is_vault_relative`]):
///
/// * a vault-relative path resolves against the vault root only;
/// * a legacy note-relative path resolves against the note's directory in both
///   the importer layout (slugged ancestors) and the exporter layout
///   (sort-prefixed ancestors), or not at all when the note is gone;
/// * an absolute path is used as-is.
///
/// There is intentionally no catch-all vault-root reading for relative paths.
fn candidate_paths(
    vault_root: &Path,
    directories: Option<&(String, String)>,
    notes_dir: &str,
    stored: &str,
) -> Vec<PathBuf> {
    let path = Path::new(stored);
    if path.is_absolute() {
        return vec![path.to_path_buf()];
    }

    let normalized = normalize_dir(stored);
    if normalized.is_empty() {
        return Vec::new();
    }

    let mut candidates = Vec::new();
    if is_vault_relative(&normalized, notes_dir) {
        if let Some(candidate) = safe_join(vault_root, &normalized) {
            candidates.push(candidate);
        }
        return candidates;
    }

    if let Some((importer, exporter)) = directories {
        for dir in [importer, exporter] {
            let relative = format!("{}/{}", dir.trim_end_matches('/'), normalized);
            if let Some(candidate) = safe_join(vault_root, &relative) {
                if !candidates.contains(&candidate) {
                    candidates.push(candidate);
                }
            }
        }
    }
    candidates
}

/// Per-note cache of the note's vault-relative directories, so a vault with
/// many rows does not walk the same ancestry once per attachment.
///
/// Each entry is `(importer, exporter)` — see
/// [`crate::attachments::note_directory_variants`].
struct NoteDirectories<'a> {
    conn: &'a Connection,
    notes_dir: String,
    cache: HashMap<i64, Option<(String, String)>>,
}

impl<'a> NoteDirectories<'a> {
    fn new(conn: &'a Connection, notes_dir: String) -> Self {
        Self {
            conn,
            notes_dir,
            cache: HashMap::new(),
        }
    }

    /// The note's directories, or `None` when no node row exists any more (a
    /// legacy note-relative row then has no candidate and is reported
    /// missing). A soft-deleted note still resolves: its files stay on disk
    /// while it sits in the trash, so the rows must keep counting them as
    /// tracked (N65).
    fn get(&mut self, node_id: i64) -> Option<(String, String)> {
        if let Some(cached) = self.cache.get(&node_id) {
            return cached.clone();
        }
        let directories =
            crate::attachments::note_directory_variants(self.conn, node_id, &self.notes_dir).ok();
        self.cache.insert(node_id, directories.clone());
        directories
    }
}

/// Join a normalized relative directory under the vault root, refusing
/// absolute paths and `..` components.
fn safe_join(vault_root: &Path, relative: &str) -> Option<PathBuf> {
    let mut path = vault_root.to_path_buf();
    for part in normalize_dir(relative).split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || Path::new(part).is_absolute() || part.contains(':') {
            return None;
        }
        path.push(part);
    }
    Some(path)
}

/// The configured notes directory, falling back to `notes`.
fn notes_directory(vault: &Vault) -> String {
    vault
        .load_config()
        .ok()
        .map(|config| config.notes_dir.trim().to_string())
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| "notes".to_string())
}

/// Map a vault error onto the attachment error surface, keeping the dedicated
/// `PathEscape` variant the command layer already knows about.
fn map_vault_error(error: VaultError) -> AttachmentError {
    match error {
        VaultError::PathEscape(path) => AttachmentError::PathEscape(path),
        other => AttachmentError::Vault(other),
    }
}

/// Recursively collect every file inside `dir` as an untracked candidate.
fn collect_files(vault_root: &Path, dir: &Path, out: &mut Vec<UntrackedFile>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if is_dir {
            collect_files(vault_root, &path, out);
            continue;
        }
        let is_file = entry.file_type().map(|kind| kind.is_file()).unwrap_or(false);
        if !is_file {
            continue;
        }
        let relative = match path.strip_prefix(vault_root) {
            Ok(relative) => normalize_path(relative),
            Err(_) => continue,
        };
        let size = entry.metadata().map(|meta| meta.len()).unwrap_or(0);
        out.push(UntrackedFile {
            path: relative,
            size,
        });
    }
}

/// Walk `dir` under the notes root, descending into every directory literally
/// named `assets` and collecting its files.
fn collect_asset_directories(vault_root: &Path, dir: &Path, out: &mut Vec<UntrackedFile>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if !is_dir {
            continue;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.eq_ignore_ascii_case(ASSETS_DIR) {
            collect_files(vault_root, &path, out);
        } else {
            collect_asset_directories(vault_root, &path, out);
        }
    }
}

/// Every file on disk that lives in a note `assets/` directory.
///
/// The scan base is the configured notes directory. A `notes_dir` that
/// normalizes to the vault root (`.`, `./`, an absolute path or a path with
/// `..`) is refused instead of scanning the whole vault — that would report
/// `.znotes/` and an export directory as untracked. The base is resolved
/// through [`Vault::resolve`] and canonicalized, so a junction/symlink that
/// points outside the vault is refused rather than followed.
fn disk_asset_files(vault: &Vault) -> Result<Vec<UntrackedFile>, AttachmentError> {
    let notes = notes_directory(vault);
    let normalized = normalize_dir(&notes);
    if normalized.is_empty()
        || Path::new(&notes).is_absolute()
        || normalized.split('/').any(|part| part == "..")
    {
        return Err(AttachmentError::PathEscape(PathBuf::from(notes)));
    }

    let base = vault.resolve(&normalized).map_err(map_vault_error)?;
    if !base.exists() {
        return Ok(Vec::new());
    }
    let canonical = base.canonicalize()?;
    if !canonical.starts_with(vault.root()) {
        return Err(AttachmentError::PathEscape(base));
    }

    let mut files = Vec::new();
    collect_asset_directories(vault.root(), &base, &mut files);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// Find both orphan directions between the database and the vault's disk.
///
/// * `missing`: rows whose stored file does not exist under any reading that
///   its path shape allows (see the module docs);
/// * `untracked`: files under an `assets/` directory that no row resolves to.
///
/// The scan is read-only; use [`cleanup_orphans`] to act on the report.
pub fn find_orphan_attachments(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
) -> Result<OrphanReport, AttachmentError> {
    let vault = Vault::open(vault_root.as_ref())?;
    let vault_root = vault.root();
    let notes_dir = notes_directory(&vault);

    let rows = all_attachments(conn)?;
    let disk = disk_asset_files(&vault)?;
    let disk_keys: BTreeSet<String> = disk.iter().map(|file| path_key(&file.path)).collect();

    let mut directories = NoteDirectories::new(conn, notes_dir.clone());
    let mut tracked = BTreeSet::new();
    let mut missing = Vec::new();
    for row in rows {
        // A blob-backed row is tracked even when its cache file is gone: the
        // database holds the authoritative bytes and every note open rebuilds
        // the cache. The cache lives under `.znotes/`, outside the scan scope,
        // so it never shows up as an untracked note asset either.
        let blob_backed = match row.blob_hash.as_deref() {
            Some(hash) => crate::db::blob_exists(conn, hash)?,
            None => false,
        };
        if blob_backed {
            continue;
        }

        let note_dirs = directories.get(row.node_id);
        let candidates = candidate_paths(vault_root, note_dirs.as_ref(), &notes_dir, &row.path);
        let mut exists = false;
        for candidate in &candidates {
            let key = absolute_key(vault_root, candidate);
            // A scanned disk file whose *normalized* key matches also counts:
            // that is what makes a case- or Unicode-normalization-only
            // difference (Windows) still resolve to the same file.
            if candidate.is_file() || disk_keys.contains(&key) {
                tracked.insert(key);
                exists = true;
            }
        }
        if !exists {
            missing.push(row);
        }
    }

    let untracked = disk
        .into_iter()
        .filter(|file| !tracked.contains(&path_key(&file.path)))
        .collect();

    Ok(OrphanReport { missing, untracked })
}

/// Remove one untracked file after proving it is inside the vault.
///
/// Both the resolution (via [`Vault::resolve`], which rejects `..` and symlink
/// ancestors) and an explicit `canonicalize` check run before the delete, so a
/// junction that redirects a seemingly vault-relative path outside the root is
/// refused rather than deleted through.
fn remove_untracked(vault: &Vault, path: &str) -> Result<(), String> {
    let target = vault.resolve(path).map_err(|error| error.to_string())?;
    let canonical = target
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !canonical.starts_with(vault.root()) {
        return Err(format!(
            "refusing to delete a file outside the vault: {}",
            canonical.display()
        ));
    }
    fs::remove_file(&canonical).map_err(|error| error.to_string())
}

/// Consent flags for [`cleanup_orphans_with`].
///
/// The default ([`CleanupOptions::default`]) deletes nothing: it is the
/// read-only "suggest a cleanup" request the UI should make first.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupOptions {
    /// Explicit consent to remove the reported files.
    ///
    /// Only set this after the user has seen and confirmed the suggestion list
    /// from [`cleanup_orphans`]. Even then, only files that no database row
    /// resolves to and that live in a note `assets/` directory are removed.
    pub force: bool,
}

/// Report orphan reconciliation **without touching the disk**.
///
/// This is the default entry point precisely because cleanup is destructive:
/// it returns the same suggestion lists [`find_orphan_attachments`] would and
/// leaves `removed` empty. Deletion requires [`cleanup_orphans_with`] with
/// [`CleanupOptions::force`].
pub fn cleanup_orphans(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
) -> Result<CleanupOutcome, AttachmentError> {
    cleanup_orphans_with(conn, vault_root, CleanupOptions::default())
}

/// Reconcile the vault against the database, deleting untracked files only when
/// `options.force` is set.
///
/// A forced run removes exactly the files in the returned `untracked` list:
/// each is inside a note `assets/` directory, resolves to no database row under
/// any supported path baseline, and is re-checked to lie inside the vault
/// (canonicalized) before the delete. Rows whose file is missing are reported
/// in `missing` and left in place (nothing is ever deleted from the database).
pub fn cleanup_orphans_with(
    conn: &Connection,
    vault_root: impl AsRef<Path>,
    options: CleanupOptions,
) -> Result<CleanupOutcome, AttachmentError> {
    let vault = Vault::open(vault_root.as_ref())?;
    let report = find_orphan_attachments(conn, vault.root())?;

    let mut removed = Vec::new();
    let mut failed = Vec::new();
    if options.force {
        for file in &report.untracked {
            match remove_untracked(&vault, &file.path) {
                Ok(()) => removed.push(file.path.clone()),
                Err(reason) => failed.push(CleanupFailure {
                    path: file.path.clone(),
                    reason,
                }),
            }
        }
    }

    Ok(CleanupOutcome {
        dry_run: !options.force,
        untracked: report.untracked,
        missing: report.missing,
        removed,
        failed,
    })
}

/* -------------------------------------------------------------------------- */
/* Duplicates                                                                  */
/* -------------------------------------------------------------------------- */

/// Rows sharing one content hash, i.e. one payload referenced several times.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DuplicateGroup {
    /// Content hash shared by every row in the group.
    pub hash: String,
    /// Payload size in bytes.
    pub size: i64,
    /// Distinct stored paths in the group (sorted).
    pub paths: Vec<String>,
    /// Every row in the group, ordered by id.
    pub attachments: Vec<AttachmentEntry>,
}

/// Group the attachment table by content hash, keeping groups with more than
/// one row.
///
/// Two rows with the same hash but the same path are the normal cross-note
/// reference case (the importer stores one row per note and one copy on disk);
/// two rows with different paths mean the same bytes were stored twice and are
/// safe to merge onto one path. Groups are ordered by hash for stable UI
/// rendering.
pub fn duplicate_groups(conn: &Connection) -> Result<Vec<DuplicateGroup>, AttachmentError> {
    let mut hash_stmt = conn.prepare(
        "SELECT hash FROM attachments GROUP BY hash HAVING COUNT(*) > 1 ORDER BY hash",
    )?;
    let hashes: Vec<String> = hash_stmt
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut groups = Vec::with_capacity(hashes.len());
    for hash in hashes {
        let mut stmt = conn.prepare(&format!(
            "SELECT {} FROM attachments WHERE hash = ?1 ORDER BY id",
            Attachment::COLUMNS
        ))?;
        let rows: Vec<AttachmentEntry> = stmt
            .query_map(params![hash], Attachment::from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .into_iter()
            .map(AttachmentEntry::from)
            .collect();
        if rows.len() < 2 {
            continue;
        }
        let size = rows.first().map(|row| row.size).unwrap_or(0);
        let paths: Vec<String> = rows
            .iter()
            .map(|row| row.path.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        groups.push(DuplicateGroup {
            hash,
            size,
            paths,
            attachments: rows,
        });
    }
    Ok(groups)
}

/* -------------------------------------------------------------------------- */
/* Usage                                                                       */
/* -------------------------------------------------------------------------- */

/// How many notes [`attachment_usage`] reports as the largest consumers.
pub const ATTACHMENT_USAGE_TOP_NOTES: usize = 10;

/// Bytes and row count for one attachment kind.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentKindUsage {
    /// Stable wire spelling (`image` | `pdf` | `audio` | `video` | `file`).
    pub kind: String,
    /// Total bytes of the rows of this kind.
    pub bytes: u64,
    /// Number of rows of this kind.
    pub count: u32,
}

/// Bytes and row count one note owns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteAttachmentUsage {
    /// The note that references the attachments.
    pub node_id: i64,
    /// Current title of the note (empty when the row is gone).
    pub title: String,
    /// Total bytes referenced by the note.
    pub bytes: u64,
    /// Number of attachment rows the note references.
    pub count: u32,
}

/// Aggregate attachment usage for the manager's storage overview.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentUsage {
    /// Bytes stored in the database, counting each distinct blob once.
    pub total_bytes: u64,
    /// Number of attachment rows (references, not payloads).
    pub total_count: u32,
    /// Per-kind totals, in the fixed `image`, `pdf`, `audio`, `video`, `file`
    /// order; only kinds with at least one row are present. Bytes count each
    /// distinct blob once within its kind.
    pub kinds: Vec<AttachmentKindUsage>,
    /// The notes with the most referenced bytes, largest first, capped at
    /// [`ATTACHMENT_USAGE_TOP_NOTES`]. A blob shared by several notes counts
    /// once per note (that is the note's referenced footprint).
    pub top_notes: Vec<NoteAttachmentUsage>,
}

/// Aggregate attachment bytes/counts overall, by kind, and by note.
///
/// Since migration 7 the bytes live in `blobs`, so this reflects the database:
/// total bytes sum each distinct blob once (two notes sharing one payload add
/// it once, not twice). Legacy rows that have not been backfilled yet have no
/// blob; they contribute their recorded row size instead, so the overview never
/// silently drops them. Cache files are never stat'd — deleting the cache does
/// not change these numbers.
pub fn attachment_usage(conn: &Connection) -> Result<AttachmentUsage, AttachmentError> {
    let mut stmt = conn.prepare(
        "SELECT a.node_id, COALESCE(n.title, ''), a.mime, COALESCE(b.size, a.size), \
                COALESCE(a.blob_hash, 'row:' || a.id) \
         FROM attachments a LEFT JOIN nodes n ON n.id = a.node_id \
         LEFT JOIN blobs b ON b.hash = a.blob_hash ORDER BY a.id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;

    const KINDS: [AttachmentKind; 5] = [
        AttachmentKind::Image,
        AttachmentKind::Pdf,
        AttachmentKind::Audio,
        AttachmentKind::Video,
        AttachmentKind::File,
    ];

    let mut total_bytes = 0u64;
    let mut total_count = 0u64;
    let mut total_seen: HashSet<String> = HashSet::new();
    let mut kind_bytes = [0u64; 5];
    let mut kind_counts = [0u32; 5];
    let mut kind_seen: [HashSet<String>; 5] = Default::default();
    let mut notes: HashMap<i64, (String, u64, u32, HashSet<String>)> = HashMap::new();

    for row in rows {
        let (node_id, title, mime, size, blob_key) = row?;
        let size = size.max(0) as u64;
        total_count += 1;
        if total_seen.insert(blob_key.clone()) {
            total_bytes += size;
        }

        let kind = AttachmentKind::from_mime(mime.as_deref());
        let index = KINDS
            .iter()
            .position(|candidate| *candidate == kind)
            .unwrap_or(4);
        kind_counts[index] += 1;
        if kind_seen[index].insert(blob_key.clone()) {
            kind_bytes[index] += size;
        }

        let entry = notes
            .entry(node_id)
            .or_insert_with(|| (title, 0, 0, HashSet::new()));
        entry.2 += 1;
        if entry.3.insert(blob_key) {
            entry.1 += size;
        }
    }

    let kinds = KINDS
        .iter()
        .enumerate()
        .filter(|(index, _)| kind_counts[*index] > 0)
        .map(|(index, kind)| AttachmentKindUsage {
            kind: kind.as_str().to_string(),
            bytes: kind_bytes[index],
            count: kind_counts[index],
        })
        .collect();

    let mut top_notes: Vec<NoteAttachmentUsage> = notes
        .into_iter()
        .map(|(node_id, (title, bytes, count, _seen))| NoteAttachmentUsage {
            node_id,
            title,
            bytes,
            count,
        })
        .collect();
    top_notes.sort_by(|a, b| {
        b.bytes
            .cmp(&a.bytes)
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.node_id.cmp(&b.node_id))
    });
    top_notes.truncate(ATTACHMENT_USAGE_TOP_NOTES);

    Ok(AttachmentUsage {
        total_bytes,
        total_count: u32::try_from(total_count).unwrap_or(u32::MAX),
        kinds,
        top_notes,
    })
}
