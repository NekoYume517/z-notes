//! Import a Docmost space export (N97).
//!
//! A Docmost export is a page tree plus a `docmost-metadata.json` manifest:
//!
//! ```text
//! 日记-space-export/
//! ├─ docmost-metadata.json          # page ids, parents, positions, timestamps
//! ├─ 2026年.md                      # a page (also a folder when it has children)
//! ├─ 2026年/
//! │  ├─ 3月.md
//! │  ├─ 3月/
//! │  │  ├─ 3月3日.md
//! │  │  └─ files/<uuid>/pic.png     # attachments for pages in this directory
//! ```
//!
//! The export exists both as a directory and as a `.zip` with the same
//! layout; both are accepted. Docmost page markdown starts with an H1 that
//! repeats the page title, so that first heading is removed before the body is
//! stored (the title is the note's own title).
//!
//! ## Mapping
//!
//! * a page without children becomes a note (`type = note`, sub-type `text`);
//! * a page with children becomes a folder. If that page also has body text,
//!   the text is kept in a child note named `正文`, so nothing is dropped;
//! * all text is stored as one paragraph block holding the whole Markdown
//!   body — the same shape the editor itself saves, so headings, lists and
//!   quotes survive the first open;
//! * `createdAt` / `updatedAt` from the manifest are written to the node, so
//!   "recently updated" keeps the real order instead of the import time;
//! * `icon` is preserved when present;
//! * attachment links (`files/<uuid>/<name>`) are copied into the note's
//!   sibling `assets/` directory through [`crate::attachments::import_attachment`]
//!   and rewritten to the returned relative href, so images display and the
//!   bytes live inside the vault.
//!
//! Unknown links (external URLs, missing files) are left untouched. A file
//! larger than the attachment limit is also left as a plain link; it never
//! aborts the rest of the import.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde::Deserialize;
use zip::ZipArchive;

use crate::attachments::{
    self, import_attachment as store_attachment, normalize_dir, AttachmentError, AttachmentKind,
    MAX_ATTACHMENT_BYTES,
};
use crate::db;
use crate::import::{ImportError, ImportOutcome, ImportStats};
use crate::vault::Vault;

/// Manifest file that distinguishes a Docmost export from an ordinary folder.
pub const METADATA_FILE: &str = "docmost-metadata.json";

/// Bounds that keep a hostile archive from exhausting memory.
const MAX_ZIP_ENTRIES: usize = 20_000;
const MAX_ZIP_UNCOMPRESSED: u64 = 1024 * 1024 * 1024;
/// One entry may exceed the attachment limit only enough to report "too large".
const MAX_ENTRY_BYTES: u64 = MAX_ATTACHMENT_BYTES + 8 * 1024 * 1024;

/// True when `path` is a Docmost export directory or `.zip`.
pub fn is_docmost_export(path: &Path) -> bool {
    Source::open(path).is_ok_and(|source| source.has(METADATA_FILE))
}

/// Import a Docmost export, keeping every page as a note or folder.
pub fn import_docmost(
    conn: &mut Connection,
    vault_root: Option<&Path>,
    src: &Path,
) -> Result<ImportStats, ImportError> {
    import_docmost_with_cancel(conn, vault_root, src, |_, _| true)
}

/// Like [`import_docmost`], with progress and cancellation.
///
/// `progress` receives `(processed_pages, total_pages)` and returns `false` to
/// cancel. Cancelling leaves already-imported pages in place, matching the
/// existing Markdown importer.
pub fn import_docmost_with_cancel<F>(
    conn: &mut Connection,
    vault_root: Option<&Path>,
    src: &Path,
    mut progress: F,
) -> Result<ImportStats, ImportError>
where
    F: FnMut(usize, usize) -> bool,
{
    import_docmost_into_with_cancel(conn, vault_root, src, None, &mut progress)
        .map(|outcome| outcome.stats)
}

/// Like [`import_docmost_with_cancel`], but lands the top-level imported
/// pages inside `parent` (`None` = root level) instead of the root, returning
/// the ids of those top-level nodes alongside the stats.
pub fn import_docmost_into_with_cancel(
    conn: &mut Connection,
    vault_root: Option<&Path>,
    src: &Path,
    parent: Option<i64>,
    mut progress: impl FnMut(usize, usize) -> bool,
) -> Result<ImportOutcome, ImportError> {
    let source = Source::open(src)?;
    let pages = load_pages(&source)?;
    let children = build_children(&pages);
    let roots = children.get(&None).cloned().unwrap_or_default();
    let total = pages.len();

    let mut importer = Importer {
        conn,
        source,
        vault_root: vault_root.map(Path::to_path_buf),
        notes_dir: notes_dir_for(vault_root),
        pages,
        children,
        visited: HashSet::new(),
        stats: ImportStats::default(),
        processed: 0,
        total,
    };

    let mut node_ids = Vec::with_capacity(roots.len());
    for (index, root) in roots.iter().enumerate() {
        if let Some(id) = importer.import_page(root, parent, index as i64, &mut progress)? {
            node_ids.push(id);
        }
    }
    Ok(ImportOutcome {
        stats: importer.stats,
        node_ids,
    })
}

/* -------------------------------------------------------------------------- */
/* Source (directory or zip)                                                   */
/* -------------------------------------------------------------------------- */

enum Source {
    Directory(PathBuf),
    Zip {
        archive: RefCell<ZipArchive<File>>,
        index: HashMap<String, usize>,
    },
}

impl Source {
    fn open(path: &Path) -> Result<Self, ImportError> {
        if path.is_dir() {
            if !path.join(METADATA_FILE).is_file() {
                return Err(ImportError::NotDocmost);
            }
            return Ok(Source::Directory(path.to_path_buf()));
        }
        if !path.is_file() {
            return Err(ImportError::NotADirectory(path.to_path_buf()));
        }

        let file = File::open(path)?;
        let mut archive = ZipArchive::new(file).map_err(zip_error)?;
        let mut index = HashMap::new();
        let mut total_size = 0u64;
        for position in 0..archive.len() {
            let entry = archive.by_index(position).map_err(zip_error)?;
            if entry.is_dir() {
                continue;
            }
            total_size = total_size.saturating_add(entry.size());
            if total_size > MAX_ZIP_UNCOMPRESSED {
                return Err(invalid("Docmost 导出包解压后超过 1GB"));
            }
            if let Some(name) = normalize_path(entry.name()) {
                index.insert(name, position);
            }
            if index.len() > MAX_ZIP_ENTRIES {
                return Err(invalid("Docmost 导出包文件过多"));
            }
        }
        if !index.contains_key(METADATA_FILE) {
            return Err(ImportError::NotDocmost);
        }
        Ok(Source::Zip {
            archive: RefCell::new(archive),
            index,
        })
    }

    fn has(&self, relative: &str) -> bool {
        match self {
            Source::Directory(root) => root.join(relative).is_file(),
            Source::Zip { index, .. } => index.contains_key(relative),
        }
    }

    fn read(&self, relative: &str) -> Result<Option<Vec<u8>>, ImportError> {
        match self {
            Source::Directory(root) => {
                let path = root.join(relative);
                if !path.is_file() {
                    return Ok(None);
                }
                Ok(Some(fs::read(path)?))
            }
            Source::Zip { archive, index } => {
                let Some(&position) = index.get(relative) else {
                    return Ok(None);
                };
                let mut archive = archive.borrow_mut();
                let mut entry = archive.by_index(position).map_err(zip_error)?;
                if entry.size() > MAX_ENTRY_BYTES {
                    return Ok(None);
                }
                let mut bytes = Vec::with_capacity(entry.size() as usize);
                entry.read_to_end(&mut bytes)?;
                Ok(Some(bytes))
            }
        }
    }
}

fn zip_error(error: zip::result::ZipError) -> ImportError {
    invalid(&format!("Docmost 导出包无法读取：{error}"))
}

fn invalid(message: &str) -> ImportError {
    ImportError::Io(io::Error::new(io::ErrorKind::InvalidData, message))
}

/* -------------------------------------------------------------------------- */
/* Manifest                                                                    */
/* -------------------------------------------------------------------------- */

#[derive(Deserialize)]
struct Manifest {
    #[serde(default)]
    pages: HashMap<String, ManifestPage>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestPage {
    icon: Option<String>,
    position: Option<String>,
    parent_path: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

#[derive(Clone)]
struct Page {
    path: String,
    title: String,
    body: String,
    parent: Option<String>,
    icon: Option<String>,
    position: String,
    created_at: Option<String>,
    updated_at: Option<String>,
}

fn load_pages(source: &Source) -> Result<HashMap<String, Page>, ImportError> {
    let raw = source.read(METADATA_FILE)?.ok_or(ImportError::NotDocmost)?;
    let manifest: Manifest = serde_json::from_slice(&raw)
        .map_err(|error| invalid(&format!("Docmost 元数据无法解析：{error}")))?;

    let mut pages = HashMap::new();
    for (key, info) in manifest.pages {
        let Some(path) = normalize_path(&percent_decode(&key)) else {
            continue;
        };
        if !path.ends_with(".md") {
            continue;
        }
        let title = page_title(&path);
        let raw_body = source
            .read(&path)?
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        let parent = info
            .parent_path
            .as_deref()
            .map(percent_decode)
            .and_then(|parent| normalize_path(&parent))
            .filter(|parent| parent != &path);
        pages.insert(
            path.clone(),
            Page {
                body: strip_leading_title(&raw_body, &title),
                path,
                title,
                parent,
                icon: info.icon,
                position: info.position.unwrap_or_default(),
                created_at: info.created_at,
                updated_at: info.updated_at,
            },
        );
    }

    if pages.is_empty() {
        return Err(ImportError::NoMarkdownFiles);
    }
    Ok(pages)
}

/// Group pages by parent (None = root) and order each group by Docmost's
/// fractional `position`, falling back to the title.
fn build_children(pages: &HashMap<String, Page>) -> HashMap<Option<String>, Vec<String>> {
    let mut children: HashMap<Option<String>, Vec<String>> = HashMap::new();
    for page in pages.values() {
        let parent = page
            .parent
            .as_ref()
            .filter(|parent| pages.contains_key(*parent))
            .cloned();
        children.entry(parent).or_default().push(page.path.clone());
    }
    for siblings in children.values_mut() {
        siblings.sort_by(|left, right| {
            let left = &pages[left];
            let right = &pages[right];
            left.position
                .cmp(&right.position)
                .then_with(|| left.title.cmp(&right.title))
        });
    }
    children
}

/* -------------------------------------------------------------------------- */
/* Import                                                                      */
/* -------------------------------------------------------------------------- */

/// Everything one inserted node needs; kept as a struct so callers stay
/// readable and clippy's argument-count rule stays satisfied.
struct NodeInput<'a> {
    parent: Option<i64>,
    node_type: &'a str,
    note_type: &'a str,
    title: &'a str,
    sort: i64,
    icon: Option<&'a str>,
    page: &'a Page,
}

struct Importer<'a> {
    conn: &'a mut Connection,
    source: Source,
    vault_root: Option<PathBuf>,
    notes_dir: String,
    pages: HashMap<String, Page>,
    children: HashMap<Option<String>, Vec<String>>,
    visited: HashSet<String>,
    stats: ImportStats,
    processed: usize,
    total: usize,
}

impl Importer<'_> {
    /// Import one page (and its children) under `parent`. Returns the id of
    /// the node created for the page, if any.
    fn import_page(
        &mut self,
        path: &str,
        parent: Option<i64>,
        sort: i64,
        progress: &mut dyn FnMut(usize, usize) -> bool,
    ) -> Result<Option<i64>, ImportError> {
        if !self.visited.insert(path.to_string()) {
            return Ok(None);
        }
        self.processed += 1;
        if !progress(self.processed, self.total) {
            return Err(ImportError::Cancelled);
        }

        let Some(page) = self.pages.get(path).cloned() else {
            return Ok(None);
        };
        self.stats.files += 1;
        let children = self
            .children
            .get(&Some(page.path.clone()))
            .cloned()
            .unwrap_or_default();

        if children.is_empty() {
            return self
                .create_note(parent, &page.title, sort, &page, &page.path)
                .map(Some);
        }

        // A page with child pages becomes a folder. Its own text (if any) is
        // kept in a `正文` note so the folder never silently drops content.
        let folder = self.create_node(NodeInput {
            parent,
            node_type: "folder",
            note_type: "text",
            title: &page.title,
            sort,
            icon: page.icon.as_deref(),
            page: &page,
        })?;
        if !page.body.trim().is_empty() {
            self.create_note(Some(folder), "正文", -1, &page, &page.path)?;
        }
        for (index, child) in children.iter().enumerate() {
            self.import_page(child, Some(folder), index as i64, progress)?;
        }
        Ok(Some(folder))
    }

    fn create_note(
        &mut self,
        parent: Option<i64>,
        title: &str,
        sort: i64,
        page: &Page,
        source_path: &str,
    ) -> Result<i64, ImportError> {
        let node_id = self.create_node(NodeInput {
            parent,
            node_type: "note",
            note_type: "text",
            title,
            sort,
            icon: None,
            page,
        })?;
        let body = self.rewrite_body(node_id, source_path, &page.body)?;
        // Match the editor's own save shape: no trailing newline, but keep
        // hard-break trailing spaces.
        let body = body.trim_end_matches(['\n', '\r']);
        if !body.trim().is_empty() {
            self.insert_block(node_id, body)?;
            self.stats.blocks += 1;
        }
        Ok(node_id)
    }

    fn create_node(&mut self, input: NodeInput<'_>) -> Result<i64, ImportError> {
        let title = input.title.trim();
        let title = if title.is_empty() { "未命名" } else { title };
        let created = input
            .page
            .created_at
            .as_deref()
            .filter(|value| is_iso(value));
        let updated = input
            .page
            .updated_at
            .as_deref()
            .filter(|value| is_iso(value));
        self.conn.execute(
            "INSERT INTO nodes \
             (uid, parent_id, type, note_type, title, sort, icon, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, \
                     COALESCE(?8, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), \
                     COALESCE(?9, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))",
            params![
                db::new_uid(),
                input.parent,
                input.node_type,
                input.note_type,
                title,
                input.sort,
                input.icon,
                created,
                updated
            ],
        )?;
        self.stats.nodes += 1;
        Ok(self.conn.last_insert_rowid())
    }

    fn insert_block(&mut self, node_id: i64, content: &str) -> Result<(), ImportError> {
        self.conn.execute(
            "INSERT INTO blocks (uid, node_id, parent_block_id, type, sort, content, props) \
             VALUES (?1, ?2, NULL, 'paragraph', 0, ?3, '{}')",
            params![db::new_uid(), node_id, content],
        )?;
        Ok(())
    }

    fn rewrite_body(
        &mut self,
        node_id: i64,
        page_path: &str,
        body: &str,
    ) -> Result<String, ImportError> {
        if body.is_empty() {
            return Ok(String::new());
        }
        let page_dir = page_path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
        rewrite_links(body, |target, is_image| {
            self.import_attachment(node_id, page_dir, target, is_image)
        })
    }

    /// Copy one referenced file into the note's `assets/` directory and return
    /// the rewritten relative href, or `None` to leave the original link.
    fn import_attachment(
        &mut self,
        node_id: i64,
        page_dir: &str,
        target: &str,
        is_image: bool,
    ) -> Result<Option<String>, ImportError> {
        let target = target.trim();
        if target.is_empty() || is_external(target) {
            return Ok(None);
        }
        let Some(vault_root) = self.vault_root.as_deref() else {
            return Ok(None);
        };
        let target = target.split(['#', '?']).next().unwrap_or(target);
        let decoded = percent_decode(target);
        let resolved = if let Some(absolute) = decoded.strip_prefix('/') {
            normalize_path(absolute)
        } else if page_dir.is_empty() {
            normalize_path(&decoded)
        } else {
            normalize_path(&format!("{page_dir}/{decoded}"))
        };
        let Some(resolved) = resolved else {
            return Ok(None);
        };
        let Some(bytes) = self.source.read(&resolved)? else {
            return Ok(None);
        };
        let Some(file_name) = resolved.rsplit('/').next().filter(|name| !name.is_empty()) else {
            return Ok(None);
        };
        let note_dir = attachments::note_directory(self.conn, node_id, &self.notes_dir)
            .map_err(attachment_error)?;
        match store_attachment(self.conn, vault_root, node_id, &note_dir, file_name, &bytes) {
            Ok(imported) => {
                self.stats.assets += 1;
                // A plain link to a non-image file becomes an attachment card
                // when the MIME type rides in the title slot; images keep the
                // ordinary `![alt](href)` spelling.
                if is_image || imported.kind == AttachmentKind::Image {
                    Ok(Some(imported.href))
                } else if let Some(mime) = imported
                    .attachment
                    .mime
                    .as_deref()
                    .filter(|m| !m.is_empty())
                {
                    Ok(Some(format!("{} \"{}\"", imported.href, mime)))
                } else {
                    Ok(Some(imported.href))
                }
            }
            // Oversized files are left as links; the rest of the import goes on.
            Err(AttachmentError::TooLarge { .. }) => Ok(None),
            Err(error) => Err(attachment_error(error)),
        }
    }
}

fn attachment_error(error: AttachmentError) -> ImportError {
    ImportError::Io(io::Error::other(error.to_string()))
}

/* -------------------------------------------------------------------------- */
/* Link rewriting                                                              */
/* -------------------------------------------------------------------------- */

/// Rewrite every `[text](target)` / `![alt](target)` target through `resolve`.
///
/// `resolve` returns `None` to keep the original target. The scanner is
/// deliberately small: Docmost emits inline links only, and a target may be
/// followed by an optional quoted title (`![x](path "title")`).
fn rewrite_links<F>(body: &str, mut resolve: F) -> Result<String, ImportError>
where
    F: FnMut(&str, bool) -> Result<Option<String>, ImportError>,
{
    let mut out = String::with_capacity(body.len());
    let mut cursor = 0usize;
    while let Some(offset) = body[cursor..].find("](") {
        let open = cursor + offset;
        // `](` starts a link; an immediately preceding `[` marks its opening
        // bracket, and a `!` before that makes it an image.
        let is_image = body[..open]
            .rfind('[')
            .is_some_and(|bracket| bracket > 0 && body.as_bytes()[bracket - 1] == b'!');
        out.push_str(&body[cursor..open + 2]);
        let target_start = open + 2;
        let Some(close_offset) = body[target_start..].find(')') else {
            out.push_str(&body[target_start..]);
            return Ok(out);
        };
        let close = target_start + close_offset;
        let raw = &body[target_start..close];
        let (leading, target, trailing) = split_target(raw);
        match resolve(target, is_image)? {
            Some(replacement) => out.push_str(&replacement),
            None => {
                out.push_str(leading);
                out.push_str(target);
                out.push_str(trailing);
            }
        }
        out.push(')');
        cursor = close + 1;
    }
    out.push_str(&body[cursor..]);
    Ok(out)
}

/// Split `path "title"` / `<path>` into `(leading, target, trailing)`.
fn split_target(raw: &str) -> (&str, &str, &str) {
    if let Some(inner) = raw.strip_prefix('<') {
        if let Some((target, _rest)) = inner.split_once('>') {
            let trailing = &raw[1 + target.len()..];
            return ("<", target, trailing);
        }
    }
    match raw.find(char::is_whitespace) {
        Some(index) => ("", &raw[..index], &raw[index..]),
        None => ("", raw, ""),
    }
}

fn is_external(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("mailto:")
        || lower.starts_with('#')
}

/* -------------------------------------------------------------------------- */
/* Path / text helpers                                                         */
/* -------------------------------------------------------------------------- */

fn notes_dir_for(vault_root: Option<&Path>) -> String {
    vault_root
        .and_then(|root| Vault::open(root).ok())
        .and_then(|vault| vault.load_config().ok())
        .map(|config| normalize_dir(&config.notes_dir))
        .filter(|dir| !dir.is_empty())
        .unwrap_or_else(|| "notes".to_string())
}

/// Collapse `//`, drop `.` and refuse `..`; return `None` for an empty path.
fn normalize_path(raw: &str) -> Option<String> {
    let normalized = raw.replace('\\', "/");
    let mut parts = Vec::new();
    for part in normalized.split('/') {
        match part {
            "" | "." => continue,
            ".." => return None,
            _ => parts.push(part),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

/// Decode `%XX` escapes (UTF-8) in Docmost's URL-encoded metadata keys.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push(high * 16 + low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn page_title(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let title = name.strip_suffix(".md").unwrap_or(name).trim();
    if title.is_empty() {
        "未命名".to_string()
    } else {
        title.to_string()
    }
}

/// Remove the leading `# Title` line (Docmost repeats the file name as H1).
fn strip_leading_title(body: &str, title: &str) -> String {
    let mut offset = 0usize;
    for line in body.split_inclusive('\n') {
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if trimmed.is_empty() {
            offset += line.len();
            continue;
        }
        if let Some(heading) = trimmed.strip_prefix("# ") {
            if same_title(heading.trim(), title.trim()) {
                return body[offset + line.len()..]
                    .trim_start_matches(['\r', '\n'])
                    .to_string();
            }
        }
        break;
    }
    body.to_string()
}

/// Match the H1 against the file title, tolerating Docmost's ` (1)` suffix on
/// duplicate page names.
fn same_title(heading: &str, title: &str) -> bool {
    if heading == title {
        return true;
    }
    let Some((base, suffix)) = title.rsplit_once(" (") else {
        return false;
    };
    let digits = suffix.strip_suffix(')').unwrap_or("");
    !digits.is_empty() && digits.chars().all(|ch| ch.is_ascii_digit()) && base == heading
}

/// Docmost emits `2026-03-02T13:46:58.243Z`, the same shape SQLite writes.
fn is_iso(value: &str) -> bool {
    value.len() >= 20
        && value.as_bytes().get(4) == Some(&b'-')
        && value.as_bytes().get(10) == Some(&b'T')
}
