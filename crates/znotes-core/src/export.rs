//! Whole-tree export to a Markdown directory + `assets/` mirror.
//!
//! The export format deliberately maps the database tree onto the filesystem
//! so the result is editable by any Markdown tool and re-importable by
//! [`crate::import`]:
//!
//! * a **folder** node becomes a directory (`<sort>-<slug(title)>`) that
//!   always contains an `_index.md`;
//! * a **leaf note** becomes a `.md` file whose frontmatter carries `title`,
//!   `type`, `uid`, `sort` and every attribute value, and whose body is the
//!   node's blocks joined in document order;
//! * a node that is a folder *or* is a non-folder with children gets an
//!   `_index.md` describing the node itself, so its type, uid, attributes and
//!   body survive the round-trip;
//! * attachments are copied next to the note into an `assets/` directory and
//!   are referenced by the relative paths already present in the note body.
//!
//! The file and directory names carry a zero-padded sort prefix so a plain
//! directory listing preserves sibling order. Titles are sanitised only for the
//! on-disk name — the authoritative title always lives in the frontmatter.
//!
//! ## Why a folder always gets `_index.md`
//!
//! The directory name is a sanitized slug, so it cannot carry the title
//! verbatim: `My Project (1)` becomes `0000-my-project-1`. If a folder with an
//! empty body and no attributes had no sidecar, [`crate::import`] would have
//! nothing but that slug to name it, and the title would come back as
//! `my-project-1`. Writing `_index.md` unconditionally makes the frontmatter
//! the single source of the title (and the type and uid), for empty folders
//! just as much as for populated ones; import already prefers the sidecar over
//! the directory name.
//!
//! ## Naming vs. the attachment directory rule
//!
//! Export names a folder `<sort>-<sanitized title>`; the attachment importer
//! places files under `<notes_dir>/<slug(ancestor)>/assets/` (see
//! [`crate::attachments::note_directory_from_titles`]). Both use
//! [`sanitize`] — which delegates to [`crate::attachments::slugify_component`]
//! — for the title part, so the same title can never produce two different
//! path components. The sort prefix is the one intentional difference: export
//! needs it to preserve sibling order in a plain file listing, and
//! [`crate::import`] strips it back off on the way in.
//!
//! Writing goes through [`crate::atomic::write_atomic`] (N6) so a crash mid
//! export never leaves a half-written note in the destination.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use thiserror::Error;

use crate::atomic::write_atomic;
use crate::db::{self, attr, block, Block, DbError, Node};
use crate::vault::{Vault, CONFIG_DIR};

/// Errors produced while exporting a tree.
#[derive(Debug, Error)]
pub enum ExportError {
    /// Underlying database failure.
    #[error("database error: {0}")]
    Db(#[from] DbError),
    /// Underlying SQLite failure from a raw query.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Filesystem failure while writing the export.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// The destination exists but is not a directory.
    #[error("export destination is not a directory: {0}")]
    NotADirectory(PathBuf),
    /// The destination lies inside a protected vault directory (`notes/` or
    /// `.znotes/`). Writing there would scatter export output into the live
    /// note tree or the private metadata dir.
    #[error("export destination is inside the vault: {0}")]
    DestinationInsideVault(PathBuf),
    /// The caller cancelled the export through the progress callback.
    #[error("export cancelled")]
    Cancelled,
    /// The node to export does not exist (or is soft-deleted).
    #[error("export node not found: {0}")]
    NodeNotFound(i64),
}

/// Summary of what an [`export_tree`] call produced.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ExportStats {
    /// Nodes visited (folders + notes).
    pub nodes: usize,
    /// Markdown files written (one per node — `_index.md` for folders, `.md`
    /// for leaves — so `files == nodes`).
    pub files: usize,
    /// Non-folder nodes among those written (the "real" notes).
    pub notes: usize,
    /// Folder nodes among those written.
    pub folders: usize,
    /// Attachment files copied into `assets/`.
    pub assets: usize,
    /// Attachments whose source bytes could not be read (skipped, not fatal).
    pub skipped: usize,
}

/// Where an export writes a top-level item when the destination already
/// exists. Only used by the single-node / subtree export: whole-tree export
/// keeps writing directly into the destination directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExportMode {
    /// Export directly inside the destination directory (`<dest>/<name>`).
    Direct,
    /// Export into a fresh sub-directory named `<title>导出` (or
    /// `<title>导出 (2)`, … when taken) inside the destination. The returned
    /// `out_dir` reports the chosen directory.
    Subfolder,
}

/// Like [`export_tree`], but the progress callback returns `false` to cancel.
///
/// Returning `false` stops the walk and yields [`ExportError::Cancelled`]; the
/// files written so far remain on disk.
pub fn export_tree_with_cancel<F>(
    conn: &Connection,
    dest: &Path,
    mut progress: F,
) -> Result<ExportStats, ExportError>
where
    F: FnMut(usize, usize) -> bool,
{
    if dest.exists() && !dest.is_dir() {
        return Err(ExportError::NotADirectory(dest.to_path_buf()));
    }
    fs::create_dir_all(dest)?;

    let total = count_active_nodes(conn)?;
    let mut state = ExportState {
        conn,
        vault_root: crate::attachments::vault_root_for_connection(conn),
        total,
        processed: 0,
        stats: ExportStats::default(),
    };
    export_children(&mut state, &mut progress, None, dest)?;
    Ok(state.stats)
}

/// Export the whole tree into a fresh `<label>导出` (or `… (2)`, …) directory
/// under `dest`, so exporting into an existing folder never mixes with or
/// overwrites the user's files. Returns the stats and the created directory.
pub fn export_tree_into_fresh_dir_with_cancel<F>(
    conn: &Connection,
    dest: &Path,
    label: &str,
    mut progress: F,
) -> Result<(ExportStats, PathBuf), ExportError>
where
    F: FnMut(usize, usize) -> bool,
{
    if dest.exists() && !dest.is_dir() {
        return Err(ExportError::NotADirectory(dest.to_path_buf()));
    }
    fs::create_dir_all(dest)?;
    let out = fresh_export_dir(dest, label)?;
    let total = count_active_nodes(conn)?;
    let mut state = ExportState {
        conn,
        vault_root: crate::attachments::vault_root_for_connection(conn),
        total,
        processed: 0,
        stats: ExportStats::default(),
    };
    export_children(&mut state, &mut progress, None, &out)?;
    Ok((state.stats, out))
}

/// Export a single note to an exact file path (`dest_file`, normally chosen
/// through the native save dialog). The note's Markdown is written to that
/// file and its attachments are copied next to it into `assets/`.
///
/// `dest_file` must not be an existing directory. The parent directory is
/// created when missing. `progress` is called once with `(1, 1)`.
pub fn export_note_file_with_cancel<F>(
    conn: &Connection,
    node_id: i64,
    dest_file: &Path,
    mut progress: F,
) -> Result<ExportStats, ExportError>
where
    F: FnMut(usize, usize) -> bool,
{
    let node = live_node(conn, node_id)?;
    if dest_file.is_dir() {
        return Err(ExportError::NotADirectory(dest_file.to_path_buf()));
    }
    if let Some(parent) = dest_file.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let mut state = ExportState {
        conn,
        vault_root: crate::attachments::vault_root_for_connection(conn),
        total: 1,
        processed: 0,
        stats: ExportStats::default(),
    };
    state.processed += 1;
    if !progress(state.processed, state.total) {
        return Err(ExportError::Cancelled);
    }
    state.stats.nodes += 1;
    if node.node_type == "folder" {
        state.stats.folders += 1;
    } else {
        state.stats.notes += 1;
    }
    let blocks = block::blocks_for_node(conn, node.id)?;
    let body = join_blocks(&blocks);
    let attrs = node_attributes(conn, node.id)?;
    let dir = dest_file.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    copy_attachments(&mut state, &node, dir)?;
    let content = render_markdown(&node, &body, &attrs);
    write_atomic(dest_file, content.as_bytes())?;
    state.stats.files += 1;
    Ok(state.stats)
}

/// Export the whole tree under `dest` as Markdown + `assets/`.
///
/// `progress` is called once per node with `(processed, total)` so the command
/// layer can surface a progress event. Use [`export_tree_with_cancel`] to stop
/// mid-way.
pub fn export_tree<F>(conn: &Connection, dest: &Path, progress: F) -> Result<ExportStats, ExportError>
where
    F: Fn(usize, usize),
{
    let mut wrapper = |processed: usize, total: usize| {
        progress(processed, total);
        true
    };
    export_tree_with_cancel(conn, dest, &mut wrapper)
}

/// Export one live node (a folder subtree or a single note) into `dest`.
///
/// `dest` is the user-chosen directory. With [`ExportMode::Subfolder`] the
/// content lands in a freshly named `<title>导出` directory under `dest` (so
/// exporting next to other files never mixes them, and repeated exports do
/// not overwrite each other); with [`ExportMode::Direct`] the node writes
/// straight into `dest` (a folder becomes `<dest>/<dir-name>/…`, a leaf note
/// `<dest>/<file-name>.md` + `assets/`). Returns the stats and the directory
/// that actually received the export.
pub fn export_node_with_cancel<F>(
    conn: &Connection,
    node_id: i64,
    dest: &Path,
    mode: ExportMode,
    mut progress: F,
) -> Result<(ExportStats, PathBuf), ExportError>
where
    F: FnMut(usize, usize) -> bool,
{
    let node = live_node(conn, node_id)?;
    if dest.exists() && !dest.is_dir() {
        return Err(ExportError::NotADirectory(dest.to_path_buf()));
    }
    fs::create_dir_all(dest)?;

    let (target_dir, is_leaf) = match mode {
        ExportMode::Direct => (dest.to_path_buf(), node.node_type != "folder" && active_child_count(conn, node.id)? == 0),
        ExportMode::Subfolder => (fresh_export_dir(dest, &node.title)?, false),
    };
    let total = count_subtree(conn, node.id)?;
    let mut state = ExportState {
        conn,
        vault_root: crate::attachments::vault_root_for_connection(conn),
        total,
        processed: 0,
        stats: ExportStats::default(),
    };

    if is_leaf {
        // Direct export of a single note: write `<dest>/<file>.md` + assets.
        state.processed += 1;
        if !progress(state.processed, state.total) {
            return Err(ExportError::Cancelled);
        }
        state.stats.nodes += 1;
        export_node(&mut state, &mut progress, &node, &target_dir)?;
        Ok((state.stats, target_dir))
    } else if matches!(mode, ExportMode::Subfolder) {
        // Wrap the node in the fresh directory: a folder keeps its own
        // `<dir-name>` inside it; a note becomes `_index.md` + children/assets.
        export_wrapped(&mut state, &mut progress, &node, &target_dir)?;
        Ok((state.stats, target_dir))
    } else {
        state.processed += 1;
        if !progress(state.processed, state.total) {
            return Err(ExportError::Cancelled);
        }
        state.stats.nodes += 1;
        export_node(&mut state, &mut progress, &node, &target_dir)?;
        Ok((state.stats, target_dir))
    }
}

/// Export `node` and its subtree, wrapped so the node itself always becomes a
/// directory with `_index.md` under `out_dir` (even a leaf note).
fn export_wrapped(
    state: &mut ExportState<'_>,
    progress: &mut dyn FnMut(usize, usize) -> bool,
    node: &Node,
    out_dir: &Path,
) -> Result<(), ExportError> {
    state.processed += 1;
    if !progress(state.processed, state.total) {
        return Err(ExportError::Cancelled);
    }
    state.stats.nodes += 1;
    let blocks = block::blocks_for_node(state.conn, node.id)?;
    let body = join_blocks(&blocks);
    let attrs = node_attributes(state.conn, node.id)?;
    let is_folder = node.node_type == "folder";
    if is_folder {
        state.stats.folders += 1;
    } else {
        state.stats.notes += 1;
    }
    // A folder keeps its own `<sort>-<slug>` directory inside the wrapper; a
    // note (leaf or not) is the `_index.md` of the wrapper directory itself,
    // with its children next to it.
    let node_dir = if is_folder {
        let dir = out_dir.join(dir_name_for(node));
        fs::create_dir_all(&dir)?;
        dir
    } else {
        out_dir.to_path_buf()
    };
    copy_attachments(state, node, &node_dir)?;
    write_note(state, node, &node_dir.join("_index.md"), &body, &attrs)?;
    export_children(state, progress, Some(node.id), &node_dir)?;
    Ok(())
}

/// Mutable state threaded through the recursive walk.
struct ExportState<'a> {
    conn: &'a Connection,
    /// Vault root of the open database, used to read vault-relative attachment
    /// paths. `None` for an in-memory database.
    vault_root: Option<PathBuf>,
    total: usize,
    processed: usize,
    stats: ExportStats,
}

/// Recurse into the children of `parent`, writing them under `dir`.
fn export_children(
    state: &mut ExportState<'_>,
    progress: &mut dyn FnMut(usize, usize) -> bool,
    parent: Option<i64>,
    dir: &Path,
) -> Result<(), ExportError> {
    let mut children = db::child_nodes(state.conn, parent)?;
    children.retain(|node| !node.deleted);

    for node in &children {
        state.processed += 1;
        if !progress(state.processed, state.total) {
            return Err(ExportError::Cancelled);
        }
        state.stats.nodes += 1;
        export_node(state, progress, node, dir)?;
    }
    Ok(())
}

/// Export a single node (and, recursively, its subtree) into `dir`.
fn export_node(
    state: &mut ExportState<'_>,
    progress: &mut dyn FnMut(usize, usize) -> bool,
    node: &Node,
    dir: &Path,
) -> Result<(), ExportError> {
    let blocks = block::blocks_for_node(state.conn, node.id)?;
    let body = join_blocks(&blocks);
    let attrs = node_attributes(state.conn, node.id)?;
    let has_children = active_child_count(state.conn, node.id)? > 0;
    let is_folder = node.node_type == "folder";

    if is_folder {
        state.stats.folders += 1;
    } else {
        state.stats.notes += 1;
    }

    if is_folder {
        // A folder always becomes a directory with a sidecar `_index.md`, even
        // when it has no body or attributes: the frontmatter is the only place
        // the real title survives. The directory name is a sanitized slug
        // (`my-project-1`), so without the sidecar an empty folder would come
        // back from import titled `my-project-1` instead of `My Project (1)`.
        let node_dir = dir.join(dir_name_for(node));
        fs::create_dir_all(&node_dir)?;
        copy_attachments(state, node, &node_dir)?;
        write_note(state, node, &node_dir.join("_index.md"), &body, &attrs)?;
        export_children(state, progress, Some(node.id), &node_dir)?;
    } else if !has_children {
        // Plain leaf note: a single `.md` file next to its assets.
        copy_attachments(state, node, dir)?;
        write_note(state, node, &dir.join(file_name_for(node)), &body, &attrs)?;
    } else {
        // A note that also has children: represent it as a directory with an
        // `_index.md` describing the node, plus its children alongside.
        let node_dir = dir.join(dir_name_for(node));
        fs::create_dir_all(&node_dir)?;
        copy_attachments(state, node, &node_dir)?;
        write_note(state, node, &node_dir.join("_index.md"), &body, &attrs)?;
        export_children(state, progress, Some(node.id), &node_dir)?;
    }
    Ok(())
}

/// Render `node` to a Markdown string and write it atomically to `path`.
fn write_note(
    state: &mut ExportState<'_>,
    node: &Node,
    path: &Path,
    body: &str,
    attrs: &[(String, String)],
) -> Result<(), ExportError> {
    let content = render_markdown(node, body, attrs);
    write_atomic(path, content.as_bytes())?;
    state.stats.files += 1;
    Ok(())
}

/// Build the on-disk Markdown for a node: a frontmatter block followed by the
/// joined body. The file always ends with exactly one newline.
fn render_markdown(node: &Node, body: &str, attrs: &[(String, String)]) -> String {
    let mut out = String::from("---\n");
    out.push_str(&format!("title: {}\n", one_line(&node.title)));
    out.push_str(&format!("type: {}\n", one_line(&node.node_type)));
    out.push_str(&format!("uid: {}\n", node.uid));
    out.push_str(&format!("sort: {}\n", node.sort));
    for (name, value) in attrs {
        out.push_str(&format!("{}: {}\n", one_line(name), one_line(value)));
    }
    out.push_str("---\n");

    let trimmed = body.trim_end_matches('\n');
    if !trimmed.is_empty() {
        out.push_str(trimmed);
        out.push('\n');
    }
    out
}

/// Copy every attachment of `node` into `<base_dir>/assets/`.
///
/// The authoritative bytes come from the `blobs` table. Only a row without a
/// blob (a legacy reference that has not been backfilled yet) falls back to its
/// recorded path: a relative path is read from the vault root when the database
/// is file-backed, otherwise from the process working directory. The cache file
/// is never the source of truth, so a deleted cache cannot make an export lossy.
fn copy_attachments(
    state: &mut ExportState<'_>,
    node: &Node,
    base_dir: &Path,
) -> Result<(), ExportError> {
    let attachments = db::attachments_for_node(state.conn, node.id)?;
    if attachments.is_empty() {
        return Ok(());
    }
    let assets_dir = base_dir.join("assets");
    fs::create_dir_all(&assets_dir)?;

    for attachment in attachments {
        let bytes = attachment
            .blob_hash
            .as_deref()
            .map(|hash| db::blob_bytes(state.conn, hash))
            .transpose()?
            .flatten();
        let bytes = match bytes {
            Some(bytes) => bytes,
            None => {
                let recorded = PathBuf::from(&attachment.path);
                let source = match (&state.vault_root, recorded.is_absolute()) {
                    (Some(root), false) => root.join(&recorded),
                    _ => recorded,
                };
                match fs::read(&source) {
                    Ok(bytes) => bytes,
                    Err(_) => {
                        // Neither a blob nor a readable file: skip, never fail.
                        state.stats.skipped += 1;
                        continue;
                    }
                }
            }
        };

        let name = crate::attachments::basename(&attachment.path).to_string();
        let name = if name.is_empty() {
            format!("{}.bin", attachment.uid)
        } else {
            name
        };
        write_atomic(&assets_dir.join(name), &bytes)?;
        state.stats.assets += 1;
    }
    Ok(())
}

/// Every `(name, value)` attribute pair of a node, ordered by attribute name.
fn node_attributes(conn: &Connection, node_id: i64) -> Result<Vec<(String, String)>, ExportError> {
    let values = attr::attribute_values(conn, node_id)?;
    let mut out = Vec::with_capacity(values.len());
    for value in values {
        let Some(raw) = value.value else {
            continue;
        };
        if let Some(attribute) = attr::get_attribute(conn, value.attribute_id)? {
            out.push((attribute.name, raw));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// Join block contents in document order with blank lines between blocks.
fn join_blocks(blocks: &[Block]) -> String {
    let mut parts = Vec::new();
    for block in blocks {
        let content = block.content.trim_end_matches('\n');
        if !content.trim().is_empty() {
            parts.push(content.to_string());
        }
    }
    parts.join("\n\n")
}

fn count_active_nodes(conn: &Connection) -> Result<usize, ExportError> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM nodes WHERE deleted = 0", [], |row| {
        row.get(0)
    })?;
    Ok(count as usize)
}

/// One live (non-deleted) node by id.
fn live_node(conn: &Connection, node_id: i64) -> Result<Node, ExportError> {
    match db::get_node(conn, node_id)? {
        Some(node) if !node.deleted => Ok(node),
        _ => Err(ExportError::NodeNotFound(node_id)),
    }
}

/// Number of live nodes in the subtree rooted at `node_id` (including it).
fn count_subtree(conn: &Connection, node_id: i64) -> Result<usize, ExportError> {
    fn walk(conn: &Connection, id: i64) -> Result<usize, ExportError> {
        let mut count = 1usize;
        for child in db::child_nodes(conn, Some(id))? {
            if !child.deleted {
                count += walk(conn, child.id)?;
            }
        }
        Ok(count)
    }
    walk(conn, node_id)
}

/// Pick a fresh `<title>导出` (then `… (2)`, `… (3)`, …) directory under
/// `dest`, creating it. Characters that are unsafe in a Windows folder name are
/// replaced, so any title yields a valid directory.
fn fresh_export_dir(dest: &Path, title: &str) -> Result<PathBuf, ExportError> {
    let base = sanitize_dir_label(title);
    let first = dest.join(format!("{base}导出"));
    if !first.exists() {
        fs::create_dir_all(&first)?;
        return Ok(first);
    }
    for index in 2..10_000u32 {
        let candidate = dest.join(format!("{base}导出 ({index})"));
        if !candidate.exists() {
            fs::create_dir_all(&candidate)?;
            return Ok(candidate);
        }
    }
    Err(ExportError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "no free export directory name",
    )))
}

/// Turn a node title into a safe directory-name fragment for `<title>导出`.
fn sanitize_dir_label(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|ch| match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        "未命名".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

fn active_child_count(conn: &Connection, id: i64) -> Result<usize, ExportError> {
    let mut children = db::child_nodes(conn, Some(id))?;
    children.retain(|node| !node.deleted);
    Ok(children.len())
}

/* -------------------------------------------------------------------------- */
/* Path guard                                                                  */
/* -------------------------------------------------------------------------- */

/// The vault root and resolved notes directory behind an open database.
struct VaultScope {
    /// Canonical vault root.
    root: PathBuf,
    /// Absolute, canonical notes directory (`<root>/<notes_dir>`).
    notes_dir: PathBuf,
}

/// Discover the vault scope of `conn`, or `None` for an in-memory / detached
/// database (which has no vault to be relative to, so no guard applies).
fn vault_scope(conn: &Connection) -> Option<VaultScope> {
    let root = crate::attachments::vault_root_for_connection(conn)?
        .canonicalize()
        .ok()?;
    let notes_rel = Vault::open(&root)
        .ok()
        .and_then(|vault| vault.load_config().ok())
        .map(|config| crate::attachments::normalize_dir(&config.notes_dir))
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| "notes".to_string());
    let notes_dir = resolve_for_check(&root.join(notes_rel));
    Some(VaultScope { root, notes_dir })
}

/// Canonicalize `path`, tolerating a not-yet-created tail by canonicalizing the
/// nearest existing ancestor and re-appending the missing components.
///
/// Export destinations usually do not exist yet, so a plain `canonicalize`
/// would fail; this still resolves symlinks in the part that does exist.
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

/// Refuse an export destination that lies inside the vault's `notes/` or
/// `.znotes/` directory, so an export can never overwrite the live note tree or
/// the private metadata store. A destination outside the vault (or with no
/// discoverable vault) is allowed.
///
/// This is the guard the IPC layer runs before [`export_tree_with_cancel`]; the
/// engine itself stays a plain filesystem walk so it remains usable from tests
/// and non-vault databases.
pub fn validate_export_destination(conn: &Connection, dest: &Path) -> Result<(), ExportError> {
    let Some(scope) = vault_scope(conn) else {
        return Ok(());
    };
    let dest_abs = resolve_for_check(dest);
    let protected = [scope.notes_dir, scope.root.join(CONFIG_DIR)];
    for dir in protected {
        if dest_abs.starts_with(&dir) {
            return Err(ExportError::DestinationInsideVault(dest.to_path_buf()));
        }
    }
    Ok(())
}

/// On-disk file name for a leaf note, including its sort prefix.
///
/// The `<sort>-<slug>` component comes from
/// [`crate::attachments::export_dir_component`] so export and the attachment
/// reconciler can never disagree about a note's directory.
fn file_name_for(node: &Node) -> String {
    format!(
        "{}.md",
        crate::attachments::export_dir_component(node.sort, &node.title)
    )
}

/// On-disk directory name for a folder / node with children.
fn dir_name_for(node: &Node) -> String {
    crate::attachments::export_dir_component(node.sort, &node.title)
}

/// Collapse a value to a single line so it fits a simple `key: value` entry.
fn one_line(value: &str) -> String {
    value.replace(['\n', '\r'], " ").trim().to_string()
}
