//! Import a Markdown directory back into the database tree.
//!
//! [`import_tree`] walks a directory produced by [`crate::export::export_tree`]
//! (or any similar hand-written Markdown folder) and rebuilds the `nodes` tree:
//!
//! * a directory becomes a folder node — its title and sort come from the
//!   `<sort>-<title>` name, unless the directory contains an `_index.md`, in
//!   which case that file describes the node itself (preserving its real type,
//!   uid and attributes). The frontmatter `title` wins over the directory name
//!   whenever it is present, because the name is only a sanitized slug
//!   (`0000-my-project-1` for the title `My Project (1)`);
//! * a `.md` file becomes a note node; its frontmatter supplies `title`,
//!   `type`, `uid`, `sort` and attribute values, and its body becomes a block;
//! * referenced images (`![alt](relative/path)` and `![[file]]`) are ingested
//!   into the `blobs` table (see the storage section below) and their links are
//!   rewritten to the stored `assets/<name>` href.
//!
//! ## Attachment storage
//!
//! Referenced files are ingested through
//! [`crate::attachments::import_attachment`]: the bytes go into the `blobs`
//! table, a rebuildable cache copy is written under
//! `.znotes/cache/attachments/<note_id>/assets/`, and the body's image link is
//! rewritten to the returned `assets/<stored_name>` href. The database, not the
//! imported directory, is therefore the source of truth after import; the
//! original files can be moved or deleted.
//!
//! The vault root is discovered from the open database
//! ([`crate::attachments::vault_root_for_connection`], i.e. `<vault>/.znotes/`)
//! and the notes directory from the vault config. An in-memory database has no
//! vault to cache into; that compatibility path still records the bytes in
//! `blobs` but keeps the historical note-relative `path` and body link, so
//! tests and non-vault consumers behave as before.
//!
//! The frontmatter reader here is a tiny, dedicated `key: value` parser (not
//! YAML) that pairs with the writer in `export` so a round-trip is byte-stable.
//! The parser understands `---`-delimited blocks and treats unrecognised keys
//! as attributes, which is exactly what export writes.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use thiserror::Error;

use crate::attachments::{self, normalize_dir, AttachmentError};
use crate::db::{self, attr, DbError};
use crate::vault::{Vault, CONFIG_DIR};

/// Errors produced while importing a tree.
#[derive(Debug, Error)]
pub enum ImportError {
    /// Underlying database failure.
    #[error("database error: {0}")]
    Db(#[from] DbError),
    /// Underlying SQLite failure from a raw query.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Filesystem failure while reading the source tree.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// The source path is not a directory (or Markdown file) we can import.
    #[error("import source is not a directory: {0}")]
    NotADirectory(PathBuf),
    /// The requested parent folder does not exist (or is not a live folder).
    #[error("import destination folder does not exist: {0}")]
    ParentNotFound(i64),
    /// A single file was offered that is neither Markdown nor a Docmost zip.
    #[error("import source is not a Markdown file or Docmost export: {0}")]
    UnsupportedFile(PathBuf),
    /// The source directory lies inside the vault (its root, `notes/`,
    /// `.znotes/`, or the default `export/` dir). Importing it would duplicate
    /// the live subtree and turn `.znotes/` into garbage folder nodes.
    #[error("import source is inside the vault: {0}")]
    SourceInsideVault(PathBuf),
    /// The source contained no Markdown files to import.
    #[error("no Markdown files found in the import source")]
    NoMarkdownFiles,
    /// The source is a zip/folder without a Docmost manifest.
    #[error("not a Docmost export: missing docmost-metadata.json")]
    NotDocmost,
    /// Attachment ingestion (blob storage, cache write) failed.
    #[error("attachment error: {0}")]
    Attachment(#[from] AttachmentError),
    /// The caller cancelled the import through the progress callback.
    #[error("import cancelled")]
    Cancelled,
}

/// Summary of what an [`import_tree`] call produced.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ImportStats {
    /// Nodes created (folders + notes).
    pub nodes: usize,
    /// Markdown files consumed.
    pub files: usize,
    /// Blocks created (non-empty bodies).
    pub blocks: usize,
    /// Attachments registered.
    pub assets: usize,
}

/// Outcome of an import that also reports where the imported rows landed.
///
/// `node_ids` holds the top-level nodes created by the call (the folders /
/// notes a destination folder received), so the UI can jump to the first one.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportOutcome {
    pub stats: ImportStats,
    pub node_ids: Vec<i64>,
}

/// Import the Markdown tree rooted at `src` into the database.
///
/// `progress` is called once per Markdown file with `(processed, total)`.
pub fn import_tree<F>(conn: &mut Connection, src: &Path, progress: F) -> Result<ImportStats, ImportError>
where
    F: Fn(usize, usize),
{
    let mut wrapper = |processed: usize, total: usize| {
        progress(processed, total);
        true
    };
    Ok(import_tree_with_cancel(conn, src, &mut wrapper)?.stats)
}

/// Like [`import_tree`], but the progress callback returns `false` to cancel.
///
/// The source directory's children become root-level nodes (the historical
/// whole-vault import); use [`import_tree_into`] to land them inside a folder.
pub fn import_tree_with_cancel<F>(
    conn: &mut Connection,
    src: &Path,
    mut progress: F,
) -> Result<ImportOutcome, ImportError>
where
    F: FnMut(usize, usize) -> bool,
{
    if !src.is_dir() {
        return Err(ImportError::NotADirectory(src.to_path_buf()));
    }
    let total = count_markdown_files(src)?;
    if total == 0 {
        return Err(ImportError::NoMarkdownFiles);
    }
    let mut state = ImportState {
        store_base: store_base(conn),
        conn,
        root: src.to_path_buf(),
        total,
        processed: 0,
        stats: ImportStats::default(),
    };
    let mut roots = Vec::new();
    import_dir(&mut state, &mut progress, src, None, true, &mut roots)?;
    Ok(ImportOutcome {
        stats: state.stats,
        node_ids: roots,
    })
}

/// Import the children of the Markdown directory `src` directly into the
/// folder `parent` (`None` = root level). The source directory itself is not
/// turned into a node; its folders and notes become children of `parent`.
pub fn import_tree_into<F>(
    conn: &mut Connection,
    src: &Path,
    parent: Option<i64>,
    mut progress: F,
) -> Result<ImportOutcome, ImportError>
where
    F: FnMut(usize, usize) -> bool,
{
    if !src.is_dir() {
        return Err(ImportError::NotADirectory(src.to_path_buf()));
    }
    ensure_parent_folder(conn, parent)?;
    let total = count_markdown_files(src)?;
    if total == 0 {
        return Err(ImportError::NoMarkdownFiles);
    }
    let mut state = ImportState {
        store_base: store_base(conn),
        conn,
        root: src.to_path_buf(),
        total,
        processed: 0,
        stats: ImportStats::default(),
    };
    let mut roots = Vec::new();
    import_dir(&mut state, &mut progress, src, parent, true, &mut roots)?;
    Ok(ImportOutcome {
        stats: state.stats,
        node_ids: roots,
    })
}

/// Import one or more Markdown files into the folder `parent` (`None` = root
/// level). Each file becomes a note directly under `parent`; attachments are
/// resolved relative to the file's own directory (falling back to the import
/// root, i.e. the first file's directory's common parent). Non-Markdown paths
/// are ignored; when none of the files is a readable `.md` file the call fails
/// with [`ImportError::NoMarkdownFiles`].
pub fn import_files_into<F>(
    conn: &mut Connection,
    files: &[PathBuf],
    parent: Option<i64>,
    mut progress: F,
) -> Result<ImportOutcome, ImportError>
where
    F: FnMut(usize, usize) -> bool,
{
    ensure_parent_folder(conn, parent)?;
    let markdown: Vec<&PathBuf> = files
        .iter()
        .filter(|path| is_markdown_file(path))
        .collect();
    if markdown.is_empty() {
        return Err(ImportError::NoMarkdownFiles);
    }
    let root = markdown
        .first()
        .and_then(|path| path.parent())
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let mut state = ImportState {
        store_base: store_base(conn),
        conn,
        root,
        total: markdown.len(),
        processed: 0,
        stats: ImportStats::default(),
    };
    let mut ids = Vec::with_capacity(markdown.len());
    for path in markdown {
        if !path.is_file() {
            continue;
        }
        let id = import_note_file(&mut state, &mut progress, path, parent)?;
        ids.push(id);
    }
    if ids.is_empty() {
        return Err(ImportError::NoMarkdownFiles);
    }
    Ok(ImportOutcome {
        stats: state.stats,
        node_ids: ids,
    })
}

/// A path counts as a Markdown file when it is a file whose name ends with
/// `.md` or `.markdown` (case-insensitive).
pub fn is_markdown_file(path: &Path) -> bool {
    path.is_file()
        && path
            .file_name()
            .map(|name| is_markdown_name(&name.to_string_lossy()))
            .unwrap_or(false)
}

/// Whether `name` is a `.md` / `.markdown` file name (case-insensitive).
pub fn is_markdown_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown")
}

/// Make sure a non-null `parent` is a live folder before inserting into it.
pub fn ensure_parent_folder(conn: &Connection, parent: Option<i64>) -> Result<(), ImportError> {
    let Some(id) = parent else {
        return Ok(());
    };
    match db::get_node(conn, id)? {
        Some(node) if node.node_type == "folder" && !node.deleted => Ok(()),
        _ => Err(ImportError::ParentNotFound(id)),
    }
}

/// Mutable state threaded through the recursive walk.
struct ImportState<'a> {
    conn: &'a mut Connection,
    /// Where attachment rows are recorded from (the vault, when discoverable).
    store_base: Option<StoreBase>,
    root: PathBuf,
    total: usize,
    processed: usize,
    stats: ImportStats,
}

/// The vault root and notes directory an import can store attachments in.
struct StoreBase {
    /// Canonical vault root.
    root: PathBuf,
    /// Normalized notes directory (default `notes`), used to resolve a note's
    /// logical directory for [`crate::attachments::import_attachment`].
    notes_dir: String,
}

/// Resolve the vault root behind `conn` and its configured notes directory.
///
/// Returns `None` for an in-memory database (no vault to cache into) or a
/// vault whose config cannot be read; import then keeps the legacy
/// note-relative path and stores bytes only in `blobs`.
fn store_base(conn: &Connection) -> Option<StoreBase> {
    let root = crate::attachments::vault_root_for_connection(conn)?.canonicalize().ok()?;
    let notes_dir = Vault::open(&root)
        .ok()
        .and_then(|vault| vault.load_config().ok())
        .map(|config| normalize_dir(&config.notes_dir))
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| "notes".to_string());
    Some(StoreBase { root, notes_dir })
}

/* -------------------------------------------------------------------------- */
/* Path guard                                                                  */
/* -------------------------------------------------------------------------- */

/// Canonicalize `path`, tolerating a not-yet-created tail by canonicalizing the
/// nearest existing ancestor and re-appending the missing components.
fn resolve_for_check(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    if let Ok(canonical) = absolute.canonicalize() {
        return canonical;
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor: &Path = &absolute;
    while let Some(parent) = cursor.parent() {
        if let Some(name) = cursor.file_name() {
            suffix.push(name.to_os_string());
        }
        if let Ok(canonical) = parent.canonicalize() {
            let mut result = canonical;
            for part in suffix.iter().rev() {
                result.push(part);
            }
            return result;
        }
        cursor = parent;
    }
    absolute
}

/// Refuse an import source that lies inside the vault: the vault root itself,
/// the configured `notes/` directory, `.znotes/`, or the default `export/`
/// directory. Importing any of those duplicates the live tree (or ingests the
/// private metadata dir as ordinary folders). Outside-the-vault sources (and a
/// database with no discoverable vault) are allowed.
///
/// This is the guard the IPC layer runs before [`import_tree_with_cancel`]; the
/// engine itself stays a plain directory walk so it remains usable from tests
/// and non-vault databases.
pub fn validate_import_source(conn: &Connection, src: &Path) -> Result<(), ImportError> {
    let Some(base) = store_base(conn) else {
        return Ok(());
    };
    let src_abs = resolve_for_check(src);
    if src_abs == base.root {
        return Err(ImportError::SourceInsideVault(src.to_path_buf()));
    }
    let forbidden = [
        resolve_for_check(&base.root.join(&base.notes_dir)),
        resolve_for_check(&base.root.join(CONFIG_DIR)),
        resolve_for_check(&base.root.join("export")),
    ];
    for dir in forbidden {
        if src_abs.starts_with(&dir) {
            return Err(ImportError::SourceInsideVault(src.to_path_buf()));
        }
    }
    Ok(())
}

/// Walk one directory, creating its node (unless it is the root) and then its
/// children. Returns the id of the node created for `dir` (or `None` at root);
/// the ids of `dir`'s direct children are appended to `roots` when `collect`
/// is set (the top-level rows of an import).
fn import_dir(
    state: &mut ImportState<'_>,
    progress: &mut dyn FnMut(usize, usize) -> bool,
    dir: &Path,
    parent: Option<i64>,
    is_root: bool,
    roots: &mut Vec<i64>,
) -> Result<Option<i64>, ImportError> {
    let self_id = if is_root {
        // The root directory itself is not a node: its children land directly
        // in `parent` (the root level for a whole-tree import, or the chosen
        // destination folder for `import_tree_into`).
        parent
    } else {
        let index = dir.join("_index.md");
        let id = if index.is_file() {
            import_note_file(state, progress, &index, parent)?
        } else {
            create_folder_node(state, dir, parent)?
        };
        Some(id)
    };
    let collect = is_root;

    let mut entries = list_entries(dir)?;
    entries.sort();
    for entry in entries {
        let name = entry
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        let child_id = if entry.is_dir() {
            if name.eq_ignore_ascii_case("assets") {
                continue;
            }
            import_dir(state, progress, &entry, self_id, false, &mut Vec::new())?
        } else if is_markdown_name(&name) && name != "_index.md" {
            Some(import_note_file(state, progress, &entry, self_id)?)
        } else {
            None
        };
        if collect {
            if let Some(id) = child_id {
                roots.push(id);
            }
        }
    }
    Ok(self_id)
}

/// Read a `.md` file and create a node + block + attachment rows for it.
fn import_note_file(
    state: &mut ImportState<'_>,
    progress: &mut dyn FnMut(usize, usize) -> bool,
    path: &Path,
    parent: Option<i64>,
) -> Result<i64, ImportError> {
    state.processed += 1;
    if !progress(state.processed, state.total) {
        return Err(ImportError::Cancelled);
    }

    let text = fs::read_to_string(path)?;
    let (pairs, body) = split_frontmatter(&text);

    let title = pair_value(&pairs, "title").unwrap_or_else(|| fallback_title(path));
    // The app only knows two node kinds: `note` and `folder`. Every reader
    // that opens or lists notes (`note::get_note`, `list_notes`, search, tags,
    // the default-folder migration, the front-end tree) requires `type = 'note'`,
    // so an imported Markdown file must never land as any other type. Only a
    // folder's `_index.md` sidecar (written by export with `type: folder`)
    // keeps `folder`; a missing type, the legacy `page` default (older exports
    // and older importers wrote it), `note`, or any unknown value all become
    // `note`. Otherwise the row shows up in the tree but opening it fails with
    // `note <id> not found`.
    let node_type = if pair_value(&pairs, "type")
        .map(|value| value.trim().eq_ignore_ascii_case("folder"))
        .unwrap_or(false)
    {
        "folder"
    } else {
        "note"
    };
    let uid = pair_value(&pairs, "uid");
    let sort = pair_value(&pairs, "sort")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or_else(|| sort_from_name(path));

    let node_id = insert_node(state.conn, parent, node_type, &title, sort, uid.as_deref())?;
    state.stats.nodes += 1;
    state.stats.files += 1;

    for (key, value) in &pairs {
        if is_reserved(key) {
            continue;
        }
        set_attribute(state.conn, node_id, key, value)?;
    }

    // Ingest every referenced file before writing the body, so the stored
    // href can point at the name the attachment store actually chose.
    let mut rewritten: Option<String> = None;
    let mut seen: HashSet<String> = HashSet::new();
    for target in image_targets(body) {
        if !seen.insert(target.clone()) {
            continue;
        }
        match register_attachment(state, node_id, path, &target) {
            Ok(Some(href)) => {
                state.stats.assets += 1;
                if href != target {
                    let body_text = rewritten.get_or_insert_with(|| body.to_string());
                    if body_text.contains(&target) {
                        *body_text = body_text.replace(&target, &href);
                    }
                }
            }
            Ok(None) => {}
            // An oversized file keeps its original link; the rest of the
            // import continues (the same rule Docmost imports use).
            Err(ImportError::Attachment(AttachmentError::TooLarge { .. })) => {}
            Err(error) => return Err(error),
        }
    }

    let body = rewritten.as_deref().unwrap_or(body);
    let trimmed = body.trim_end_matches('\n');
    if !trimmed.trim().is_empty() {
        insert_block(state.conn, node_id, trimmed)?;
        state.stats.blocks += 1;
    }

    Ok(node_id)
}

/// Create a folder node named after `dir` (the `<sort>-<title>` convention).
fn create_folder_node(
    state: &mut ImportState<'_>,
    dir: &Path,
    parent: Option<i64>,
) -> Result<i64, ImportError> {
    let name = dir
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (sort, title) = parse_prefixed_name(&name);
    let sort = sort.unwrap_or(0);
    let title = if title.is_empty() { "untitled".to_string() } else { title };
    let node_id = insert_node(state.conn, parent, "folder", &title, sort, None)?;
    state.stats.nodes += 1;
    Ok(node_id)
}

/// Insert a node, reusing the supplied `uid` when present (and falling back to a
/// fresh uid if it collides).
fn insert_node(
    conn: &Connection,
    parent: Option<i64>,
    node_type: &str,
    title: &str,
    sort: i64,
    uid: Option<&str>,
) -> Result<i64, ImportError> {
    let uid = uid
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(db::new_uid);
    let result = conn.execute(
        "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![uid, parent, node_type, title, sort],
    );
    match result {
        Ok(_) => Ok(conn.last_insert_rowid()),
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            let fresh = db::new_uid();
            conn.execute(
                "INSERT INTO nodes (uid, parent_id, type, title, sort) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![fresh, parent, node_type, title, sort],
            )?;
            Ok(conn.last_insert_rowid())
        }
        Err(err) => Err(ImportError::Sqlite(err)),
    }
}

/// Insert a single paragraph block holding the note body.
fn insert_block(conn: &Connection, node_id: i64, content: &str) -> Result<(), ImportError> {
    conn.execute(
        "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
         VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
        params![db::new_uid(), node_id, content],
    )?;
    Ok(())
}

/// Upsert an attribute value, creating the attribute definition (as `text`)
/// if it does not exist yet.
fn set_attribute(
    conn: &Connection,
    node_id: i64,
    name: &str,
    value: &str,
) -> Result<(), ImportError> {
    let attribute_id = match attr::get_attribute_by_name(conn, name)? {
        Some(attribute) => attribute.id,
        None => {
            conn.execute(
                "INSERT INTO attributes (uid, name, type, options) VALUES (?1, ?2, 'text', '[]')",
                params![db::new_uid(), name],
            )?;
            conn.last_insert_rowid()
        }
    };
    conn.execute(
        "INSERT INTO node_attr_values (node_id, attribute_id, value) VALUES (?1, ?2, ?3) \
         ON CONFLICT(node_id, attribute_id) DO UPDATE SET value = excluded.value",
        params![node_id, attribute_id, value],
    )?;
    Ok(())
}

/// Register an attachment for an image reference found in `body`.
///
/// `target` is resolved relative to the note's directory (falling back to the
/// import root). With a file-backed vault the bytes go through
/// [`crate::attachments::import_attachment`] (blob + cache) and the returned
/// href replaces the old link. Without a discoverable vault the bytes are still
/// stored in `blobs`, but the legacy note-relative path is kept so in-memory
/// databases and external folders keep working.
///
/// Returns the href the body should use, or `None` when the reference is
/// external or its file is missing.
fn register_attachment(
    state: &mut ImportState<'_>,
    node_id: i64,
    note_path: &Path,
    target: &str,
) -> Result<Option<String>, ImportError> {
    let normalized = normalize_target(target);
    if normalized.is_empty() {
        return Ok(None);
    }

    let note_dir = note_path.parent().unwrap_or(&state.root);
    let candidates = [note_dir.join(&normalized), state.root.join(&normalized)];
    let Some(source) = candidates.iter().find(|candidate| candidate.is_file()) else {
        return Ok(None);
    };

    let bytes = fs::read(source)?;
    if let Some(base) = &state.store_base {
        let file_name = source
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| attachments::basename(&normalized).to_string());
        let logical_dir = attachments::note_directory(state.conn, node_id, &base.notes_dir)?;
        let imported = attachments::import_attachment(
            state.conn,
            &base.root,
            node_id,
            &logical_dir,
            &file_name,
            &bytes,
        )?;
        return Ok(Some(imported.href));
    }

    // No vault: keep the historical note-relative path and body spelling, but
    // still make the database the source of truth for the bytes.
    let hash = attachments::content_hash(&bytes);
    let existing: i64 = state.conn.query_row(
        "SELECT COUNT(*) FROM attachments WHERE node_id = ?1 AND hash = ?2",
        params![node_id, hash],
        |row| row.get(0),
    )?;
    if existing > 0 {
        return Ok(Some(normalized));
    }
    let mime = attachments::mime_for_file_name(&normalized);
    db::insert_blob(state.conn, &hash, mime, bytes.len() as i64, &bytes)?;
    state.conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, blob_hash, mime, size, path) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            db::new_uid(),
            node_id,
            hash,
            hash,
            mime,
            bytes.len() as i64,
            normalized
        ],
    )?;
    Ok(Some(normalized))
}

/* -------------------------------------------------------------------------- */
/* Frontmatter parsing                                                         */
/* -------------------------------------------------------------------------- */

/// Split a document into `(key, value)` frontmatter pairs and the body slice.
///
/// Returns no pairs and the whole text as the body when there is no
/// `---`-delimited block (or it is unterminated).
fn split_frontmatter(text: &str) -> (Vec<(String, String)>, &str) {
    let scan = if text.starts_with('\u{feff}') {
        '\u{feff}'.len_utf8()
    } else {
        0
    };
    let rest = &text[scan..];

    let (first, after_first) = match next_line(rest, 0) {
        Some(value) => value,
        None => return (Vec::new(), text),
    };
    if first.trim_end() != "---" {
        return (Vec::new(), text);
    }

    let mut pairs = Vec::new();
    let mut cursor = after_first;
    while let Some((line, next)) = next_line(rest, cursor) {
        let marker = line.trim_end();
        if marker == "---" || marker == "..." {
            let body_start = scan + next;
            return (pairs, &text[body_start..]);
        }
        let trimmed = line.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            if let Some(colon) = line.find(':') {
                let key = line[..colon].trim();
                if !key.is_empty() {
                    let value = unquote(line[colon + 1..].trim());
                    pairs.push((key.to_string(), value));
                }
            }
        }
        cursor = next;
    }

    // Unterminated block: treat the whole file as body.
    (Vec::new(), text)
}

/// Return `(line_without_terminator, offset_of_next_line)` starting at `pos`.
fn next_line(text: &str, pos: usize) -> Option<(&str, usize)> {
    if pos >= text.len() {
        return None;
    }
    match text[pos..].find('\n') {
        Some(rel) => {
            let end = pos + rel;
            let line = text[pos..end].strip_suffix('\r').unwrap_or(&text[pos..end]);
            Some((line, end + 1))
        }
        None => {
            let line = text[pos..].strip_suffix('\r').unwrap_or(&text[pos..]);
            Some((line, text.len()))
        }
    }
}

/// Strip one pair of matching surrounding quotes from a scalar.
fn unquote(value: &str) -> String {
    let bytes = value.as_bytes();
    if bytes.len() >= 2 {
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            return value[1..value.len() - 1].to_string();
        }
    }
    value.to_string()
}

fn pair_value(pairs: &[(String, String)], key: &str) -> Option<String> {
    pairs
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.clone())
}

fn is_reserved(key: &str) -> bool {
    matches!(key, "title" | "type" | "uid" | "sort")
}

/* -------------------------------------------------------------------------- */
/* Image scanning & helpers                                                    */
/* -------------------------------------------------------------------------- */

/// Collect the targets of Markdown image links (`![alt](target ...)`) and wiki
/// embeds (`![[target]]`) found in `body`.
fn image_targets(body: &str) -> Vec<String> {
    let mut targets = Vec::new();
    let bytes = body.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i + 1 < len {
        if bytes[i] == b'!' && bytes[i + 1] == b'[' {
            // Markdown image: ![...](target)
            if let Some(close) = body[i + 2..].find("](") {
                let rel_start = i + 2 + close + 2;
                if let Some(paren) = body[rel_start..].find(')') {
                    let inner = &body[rel_start..rel_start + paren];
                    if let Some(target) = first_token(inner) {
                        targets.push(target);
                    }
                    i = rel_start + paren + 1;
                    continue;
                }
            }
            // Wiki embed: ![[target]]
            if i + 2 < len && bytes[i + 2] == b'[' {
                if let Some(rel) = body[i + 3..].find("]]") {
                    let inner = &body[i + 3..i + 3 + rel];
                    let target = inner.split('|').next().unwrap_or(inner);
                    let target = target.split('#').next().unwrap_or(target).trim();
                    if !target.is_empty() {
                        targets.push(target.to_string());
                    }
                    i = i + 3 + rel + 2;
                    continue;
                }
            }
        }
        i += 1;
    }
    targets
}

/// Take the target out of `alt "title"` style link contents.
fn first_token(inner: &str) -> Option<String> {
    let inner = inner.trim();
    let inner = inner.strip_prefix('<').and_then(|rest| rest.split('>').next()).unwrap_or(inner);
    let token = inner.split_whitespace().next().unwrap_or("").trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// Normalise an image reference into a relative path, or return empty string
/// for external / absolute references we should not register.
fn normalize_target(target: &str) -> String {
    let target = target.trim();
    if target.is_empty()
        || target.starts_with('#')
        || target.starts_with("//")
        || target.starts_with("data:")
        || target.starts_with("mailto:")
    {
        return String::new();
    }
    let lower = target.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return String::new();
    }
    target.strip_prefix("./").unwrap_or(target).to_string()
}

/// List directory entries, ignoring unreadable ones.
fn list_entries(dir: &Path) -> Result<Vec<PathBuf>, ImportError> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        out.push(entry.path());
    }
    Ok(out)
}

/// Count `.md` / `.markdown` files under `dir`, skipping any `assets/` subtree.
fn count_markdown_files(dir: &Path) -> Result<usize, ImportError> {
    let mut count = 0;
    for entry in list_entries(dir)? {
        let name = entry
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        if entry.is_dir() {
            if !name.eq_ignore_ascii_case("assets") {
                count += count_markdown_files(&entry)?;
            }
        } else if is_markdown_name(&name) {
            count += 1;
        }
    }
    Ok(count)
}

/// Fallback title for a note without frontmatter: the filename stem, minus any
/// `<sort>-` prefix.
fn fallback_title(path: &Path) -> String {
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (_, title) = parse_prefixed_name(&stem);
    if title.is_empty() {
        "untitled".to_string()
    } else {
        title
    }
}

/// Sort value encoded in a `<sort>-<title>` filename, if present.
fn sort_from_name(path: &Path) -> i64 {
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    parse_prefixed_name(&stem).0.unwrap_or(0)
}

/// Decode a `<sort>-<title>` name into `(Some(sort), title)` or `(None, name)`.
fn parse_prefixed_name(name: &str) -> (Option<i64>, String) {
    if let Some((prefix, rest)) = name.split_once('-') {
        if !prefix.is_empty() && prefix.bytes().all(|byte| byte.is_ascii_digit()) {
            if let Ok(sort) = prefix.parse::<i64>() {
                return (Some(sort), rest.to_string());
            }
        }
    }
    (None, name.to_string())
}
