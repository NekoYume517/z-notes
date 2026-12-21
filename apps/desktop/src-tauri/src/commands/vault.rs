//! Tauri commands for opening (and initialising) a vault (N55).
//!
//! [`open_vault`] is the first backend call a fresh frontend makes: it resolves
//! the vault directory (the app-data default when no path is given), creates it
//! if needed, opens `<vault>/.znotes/index.db` through
//! [`znotes_core::db::open_db`] (which runs the migrations), and reports the
//! layout derived from `config.toml`. The resolved paths are remembered in
//! [`AppState`], so later calls can read them instead of re-deriving them.
//!
//! Opening the same vault twice is idempotent: `open_or_create` and `open_db`
//! both tolerate an existing directory and an up-to-date schema.
//!
//! N43 also makes the resolved vault reachable by the webview: `open_vault`
//! widens the asset-protocol scope to the vault root (the static scope in
//! `tauri.conf.json` only names the app-data default), and [`open_external`]
//! opens attachments with the OS default program after checking that the file
//! lies inside the open vault — the opener plugin's static capability scope
//! cannot follow a vault the user picked somewhere else.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use znotes_core::attachments::{
    basename as attachment_basename, read_attachment_bytes_for_path, AttachmentBytes,
};
use znotes_core::db::open_db;
use znotes_core::seed;
use znotes_core::vault::{Vault, VaultError};

use super::trash::spawn_startup_trash_cleanup;
use super::tree::map_open_error;
use super::{AppError, ErrorCode};
use crate::state::{AppState, VaultPaths};

/// Directory, relative to the app data directory, that holds the default vault.
pub const DEFAULT_VAULT_DIR: &str = "vault";

/// The layout of the currently open vault.
///
/// `notes_dir` and `capture_dir` are the vault-relative directories from
/// `config.toml` (defaults `notes` and `inbox`), not absolute paths: they are
/// what the frontend joins onto `vault_path` when it writes Markdown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct VaultInfoDto {
    /// Canonical vault root directory.
    pub vault_path: String,
    /// Absolute path to the index database (`<vault>/.znotes/index.db`).
    pub db_path: String,
    /// Default directory for user notes, relative to the vault.
    pub notes_dir: String,
    /// Quick-capture directory, relative to the vault.
    pub capture_dir: String,
}

impl VaultInfoDto {
    fn from_paths(paths: &VaultPaths) -> Self {
        Self {
            vault_path: paths.vault_path.to_string_lossy().into_owned(),
            db_path: paths.db_path.to_string_lossy().into_owned(),
            notes_dir: paths.notes_dir.clone(),
            capture_dir: paths.capture_dir.clone(),
        }
    }
}

/// One note attachment's bytes encoded for self-contained exports (HTML/PDF/
/// DOCX embed images as data URLs).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct NoteAttachmentDataDto {
    /// Stored attachment file name (basename of the cache path).
    pub filename: String,
    /// MIME type from the attachment row, or inferred from the file name.
    pub mime: String,
    /// Base64-encoded authoritative bytes (from `blobs`, cache fallback).
    pub base64: String,
}

/* -------------------------------------------------------------------------- */
/* Error mapping                                                               */
/* -------------------------------------------------------------------------- */

/// Map a core [`VaultError`] onto the shared [`AppError`] contract.
///
/// A vault that cannot be opened is a configuration/selection problem, so an
/// existing non-directory or an escaping path is `INVALID_QUERY`; filesystem
/// failures are `IO`, and a corrupt `config.toml` is `INTERNAL` because the
/// user cannot fix it from the UI.
pub(crate) fn map_vault_error(error: VaultError) -> AppError {
    match error {
        VaultError::NotFound(path) => AppError::new(
            ErrorCode::NotFound,
            format!("vault directory does not exist: {}", path.display()),
        ),
        VaultError::NotADirectory(path) => AppError::new(
            ErrorCode::InvalidQuery,
            format!("vault path is not a directory: {}", path.display()),
        ),
        VaultError::NotWritable(path) => AppError::new(
            ErrorCode::Io,
            format!("vault directory is not writable: {}", path.display()),
        ),
        VaultError::PathEscape(path) => AppError::new(
            ErrorCode::InvalidQuery,
            format!("path escapes the vault root: {}", path.display()),
        ),
        VaultError::Io(error) => {
            AppError::with_detail(ErrorCode::Io, "vault I/O error", error.to_string())
        }
        VaultError::ConfigParse(error) => AppError::with_detail(
            ErrorCode::Internal,
            "failed to parse config.toml",
            error.to_string(),
        ),
        VaultError::ConfigSerialize(error) => AppError::with_detail(
            ErrorCode::Internal,
            "failed to serialise config.toml",
            error.to_string(),
        ),
    }
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Open `path` (or the app-data default vault), initialise it if missing, and
/// make it the current vault.
///
/// Steps: resolve the directory → `create_dir_all` → [`Vault::open_or_create`]
/// → [`open_db`] on `<vault>/.znotes/index.db` (runs pending migrations) →
/// [`seed::seed_if_empty`] (writes the welcome/tutorial notes on a first open)
/// → load `config.toml` (falling back to defaults) → remember the layout in
/// [`AppState`]. Repeated calls for the same directory are idempotent.
#[tauri::command]
pub fn open_vault(
    app: AppHandle,
    state: State<'_, AppState>,
    path: Option<String>,
) -> Result<VaultInfoDto, AppError> {
    let root = resolve_vault_root(&app, path)?;
    std::fs::create_dir_all(&root).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to create the vault directory",
            error.to_string(),
        )
    })?;

    let vault = Vault::open_or_create(&root).map_err(map_vault_error)?;
    let db_path = vault.db_path();
    // `open_db` creates `.znotes/` and runs the migrations. N78 then seeds an
    // empty vault with the welcome/tutorial notes; a seeding failure is only
    // logged (it must never make opening the vault fail), and the connection
    // is dropped immediately after so the startup trash sweep can take the
    // write lock.
    let conn = open_db(&db_path).map_err(map_open_error)?;
    znotes_core::tree::repair_note_parents(&conn).map_err(super::tree::map_tree_error)?;
    if let Err(error) = seed::seed_if_empty(&conn) {
        eprintln!("vault seeding failed for `{}`: {error}", db_path.display());
    }
    // Notes always live inside a folder: ensure the root `默认` folder exists
    // and move legacy root-level notes (including seeded ones) into it.
    if let Err(error) = znotes_core::default_folder::adopt_root_notes(&conn) {
        eprintln!("default folder migration failed for `{}`: {error}", db_path.display());
    }
    drop(conn);
    // Earlier builds dropped attachment rows when a vault snapshot was applied
    // (blobs and cache files survived). Restore any missing rows from local
    // bytes now so images/attachments render and upload again. Failures are
    // logged and never block opening the vault.
    let repair_db = db_path.to_string_lossy().into_owned();
    if let Err(error) = super::attachment_sync::repair_local_attachments(&repair_db) {
        eprintln!(
            "attachment row repair failed for `{}`: {}",
            db_path.display(),
            error.message
        );
    }

    let config = vault.load_config().map_err(map_vault_error)?;
    let paths = VaultPaths {
        vault_path: vault.root().to_path_buf(),
        db_path,
        notes_dir: config.notes_dir,
        capture_dir: config.inbox_dir,
    };

    // The static scope in `tauri.conf.json` covers `$APPDATA/vault/**`, i.e.
    // the default vault. A vault the user typed in elsewhere (say `D:\Notes`)
    // is only reachable once its real root is added at runtime; without this
    // every inline image / PDF preview would answer 403.
    app.asset_protocol_scope()
        .allow_directory(&paths.vault_path, true)
        .map_err(|error| {
            AppError::with_detail(
                ErrorCode::Io,
                "failed to extend the asset protocol scope to the vault",
                error.to_string(),
            )
        })?;

    let info = VaultInfoDto::from_paths(&paths);
    let cleanup_db = paths.db_path.to_string_lossy().into_owned();
    state.set_vault(paths);

    // Load this vault's device-local MCP config and start the loopback MCP
    // server when it is enabled (disabled by default). A bind failure is
    // recorded in the runtime and surfaced on the settings page; it never
    // blocks opening the vault.
    super::mcp::on_vault_opened(&app, state.inner());

    // N44: now that the real index database is known, schedule the 30-day
    // trash retention sweep. It runs on a background thread and only logs
    // failures, so a slow or broken sweep never blocks opening the vault.
    spawn_startup_trash_cleanup(cleanup_db);

    Ok(info)
}

/// Resolve a caller-supplied attachment path against the open vault.
///
/// The canonical target must exist and lie inside the canonical vault root;
/// callers pass their own message for the outside-vault rejection so each
/// command can explain what it refused to do.
fn resolve_vault_file(
    state: &AppState,
    path: &str,
    outside_message: &str,
) -> Result<PathBuf, AppError> {
    let vault = state.vault().ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidQuery,
            "no vault is open, so no file can be opened",
        )
    })?;

    let target = std::fs::canonicalize(path).map_err(|error| {
        AppError::with_detail(
            ErrorCode::NotFound,
            format!("attachment does not exist: {path}"),
            error.to_string(),
        )
    })?;
    let root = std::fs::canonicalize(&vault.vault_path).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to resolve the vault root",
            error.to_string(),
        )
    })?;
    if !is_inside_vault(&target, &root) {
        return Err(AppError::new(ErrorCode::InvalidQuery, outside_message));
    }
    Ok(target)
}

/// Open a file with the OS default program, but only inside the open vault.
///
/// Attachment cards resolve their `asset:` URL back to a filesystem path and
/// hand it here. The opener plugin's webview command `open_path` is deliberately
/// not granted (`capabilities/default.json` only allows URLs): its static scope
/// cannot include a vault the user picked at runtime. This command calls the
/// plugin's Rust-side `open_path` API only after the app-owned check below, and
/// that check is the authority — the canonical target must lie inside the
/// canonical vault root.
#[tauri::command]
pub fn open_external(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), AppError> {
    resolve_vault_file(
        state.inner(),
        &path,
        "can only open files inside the open vault",
    )?;

    // Open the caller's spelling, not the `\\?\` canonical form Windows
    // returns: shell-association lookup expects a normal path.
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|error| {
            AppError::with_detail(
                ErrorCode::Io,
                "failed to open the file with the system default program",
                error.to_string(),
            )
        })
}

/* -------------------------------------------------------------------------- */
/* Attachment bytes sourced from the database                                  */
/* -------------------------------------------------------------------------- */

/// Split a path into non-empty components, keeping the original spelling.
fn path_components(value: &str) -> Vec<String> {
    let mut normalized = value.replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("//?/") {
        normalized = if let Some(unc) = rest.strip_prefix("UNC/") {
            format!("//{unc}")
        } else {
            rest.to_string()
        };
    }
    normalized
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(str::to_string)
        .collect()
}

/// Express a caller path inside `vault_root` as a `/`-separated relative path.
///
/// Works even when the file itself has been deleted (the cache is disposable),
/// so it cannot rely on canonicalizing the full target; components are
/// compared case-insensitively on Windows to mirror the filesystem.
fn vault_relative_path(vault_root: &Path, target: &Path) -> Option<String> {
    let root_parts = path_components(&vault_root.to_string_lossy());
    let target_parts = path_components(&target.to_string_lossy());
    if root_parts.is_empty() || target_parts.len() <= root_parts.len() {
        return None;
    }
    let prefix_matches = root_parts.iter().zip(target_parts.iter()).all(|(a, b)| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    });
    if !prefix_matches {
        return None;
    }
    let tail = &target_parts[root_parts.len()..];
    if tail.iter().any(|part| part == "..") {
        return None;
    }
    Some(tail.join("/"))
}

fn map_attachment_read_error(error: impl std::fmt::Display) -> AppError {
    AppError::with_detail(
        ErrorCode::Internal,
        "failed to read attachment bytes from the vault database",
        error.to_string(),
    )
}

/// Resolve an attachment's authoritative bytes from the database.
fn read_attachment_source(
    state: &AppState,
    path: &str,
) -> Result<(AttachmentBytes, VaultPaths), AppError> {
    let vault = state.vault().ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidQuery,
            "no vault is open, so no attachment can be read",
        )
    })?;
    let relative = vault_relative_path(&vault.vault_path, Path::new(path)).ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidQuery,
            "can only access attachments inside the open vault",
        )
    })?;
    let conn = open_db(&vault.db_path).map_err(map_open_error)?;
    let bytes = read_attachment_bytes_for_path(&conn, &vault.vault_path, &relative)
        .map_err(map_attachment_read_error)?
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::NotFound,
                format!("attachment bytes not found in the database: {relative}"),
            )
        })?;
    Ok((bytes, vault))
}

/// Turn a display filename into a safe single temp-file component.
fn sanitize_attachment_filename(requested: Option<&str>, fallback_path: &str) -> String {
    fn clean(raw: &str) -> String {
        let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
        let mut cleaned: String = base
            .chars()
            .map(|ch| {
                if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                {
                    '_'
                } else {
                    ch
                }
            })
            .collect();
        cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
        if cleaned.chars().count() > 160 {
            cleaned = cleaned.chars().take(160).collect();
        }
        if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
            String::new()
        } else {
            cleaned
        }
    }

    if let Some(name) = requested {
        let candidate = clean(name);
        if !candidate.is_empty() {
            return candidate;
        }
    }
    let fallback = clean(attachment_basename(fallback_path));
    if !fallback.is_empty() {
        fallback
    } else {
        "attachment".to_string()
    }
}

fn temp_key(hash: &str) -> &str {
    if hash.len() >= 16 && hash.is_ascii() {
        &hash[..16]
    } else if hash.is_empty() {
        "misc"
    } else {
        hash
    }
}

/// Read an attachment from the database and materialize it as a temp file.
fn extract_attachment_to_temp(
    state: &AppState,
    path: &str,
    filename: Option<&str>,
) -> Result<PathBuf, AppError> {
    let (resolved, _vault) = read_attachment_source(state, path)?;
    let temp_name = sanitize_attachment_filename(filename, &resolved.attachment.path);
    let dir = std::env::temp_dir()
        .join("znotes-attachments")
        .join(temp_key(&resolved.hash));
    std::fs::create_dir_all(&dir).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to create the temporary attachment folder",
            error.to_string(),
        )
    })?;
    let temp_path = dir.join(&temp_name);
    std::fs::write(&temp_path, &resolved.bytes).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to write the temporary attachment file",
            error.to_string(),
        )
    })?;
    Ok(temp_path)
}

/// Read an attachment from the database, materialize it in the OS temp folder
/// and reveal that extracted file in the system file manager.
///
/// Returns the extracted temp path so callers/tests can verify the database
/// source even after the disposable vault cache was deleted.
#[tauri::command]
pub fn reveal_external(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    filename: Option<String>,
) -> Result<String, AppError> {
    let temp_path = extract_attachment_to_temp(state.inner(), &path, filename.as_deref())?;
    app.opener()
        .reveal_item_in_dir(&temp_path)
        .map_err(|error| {
            AppError::with_detail(
                ErrorCode::Io,
                "failed to reveal the file in the system file manager",
                error.to_string(),
            )
        })?;
    Ok(temp_path.to_string_lossy().into_owned())
}

fn paths_refer_to_same_file(source: &Path, dest: &Path) -> bool {
    if source == dest {
        return true;
    }
    match (std::fs::canonicalize(source), std::fs::canonicalize(dest)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn export_attachment_to(state: &AppState, path: &str, dest: &str) -> Result<(), AppError> {
    let (resolved, _vault) = read_attachment_source(state, path)?;
    let dest = dest.trim();
    if dest.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "export destination is empty",
        ));
    }
    let dest_path = Path::new(dest);
    if paths_refer_to_same_file(Path::new(path), dest_path) {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "cannot export over the original attachment",
        ));
    }
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|error| {
                AppError::with_detail(
                    ErrorCode::Io,
                    "failed to create the export destination folder",
                    error.to_string(),
                )
            })?;
        }
    }
    std::fs::write(dest_path, &resolved.bytes).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to export the attachment",
            error.to_string(),
        )
    })
}

/// Export one attachment's database bytes to a user-chosen destination path.
///
/// The source lookup reads `blobs` (or the legacy cache fallback), never just
/// the disposable cache file. The destination comes from the native save
/// dialog and may be anywhere the user has permission to write.
#[tauri::command]
pub fn export_attachment(
    state: State<'_, AppState>,
    path: String,
    dest: String,
) -> Result<(), AppError> {
    export_attachment_to(state.inner(), &path, &dest)
}

/// Minimal percent-decoder for href path components (handles UTF-8 names
/// encoded by markdown-it). Returns `None` on malformed escapes.
fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = (bytes[index + 1] as char).to_digit(16)?;
            let low = (bytes[index + 2] as char).to_digit(16)?;
            out.push(((high << 4) | low) as u8);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Extract the stored attachment name from a canonical `assets/<name>` href,
/// ignoring the editor-only `#znotes-w=<px>` width fragment.
fn attachment_name_from_href(href: &str) -> Option<String> {
    let mut raw = href.trim();
    if let Some(index) = raw.rfind("#znotes-w=") {
        let suffix = &raw[index + "#znotes-w=".len()..];
        if !suffix.is_empty() && suffix.chars().all(|ch| ch.is_ascii_digit()) {
            raw = &raw[..index];
        }
    }
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("blob:")
        || lower.starts_with("asset:")
        || raw.starts_with('/')
        || raw.starts_with('\\')
    {
        return None;
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return None;
    }
    let normalized = raw.replace('\\', "/");
    let segments: Vec<&str> = normalized
        .split('/')
        .filter(|segment| !segment.is_empty() && *segment != ".")
        .collect();
    if segments.len() != 2 || segments[0] != "assets" {
        return None;
    }
    let name = segments[1];
    if name == "." || name == ".." || name.contains("..") || name.chars().any(char::is_control) {
        return None;
    }
    // Fallback for percent-encoded hrefs (e.g. from raw Markdown tokens).
    if name.contains('%') {
        if let Some(decoded) = percent_decode(name) {
            if !decoded.is_empty()
                && decoded != "."
                && decoded != ".."
                && !decoded.contains("..")
                && !decoded.chars().any(char::is_control)
            {
                return Some(decoded);
            }
        }
    }
    Some(name.to_string())
}

/// Read one note attachment's authoritative bytes for export embedding.
///
/// `href` is the Markdown reference (`assets/<name>`, optionally with a
/// `#znotes-w=` fragment). Bytes come from the `blobs` table first, falling
/// back to legacy/on-disk attachment storage.
#[tauri::command]
pub fn read_note_attachment_data(
    db_path: String,
    note_id: i32,
    href: String,
) -> Result<NoteAttachmentDataDto, AppError> {
    use base64::Engine as _;

    let name = attachment_name_from_href(&href).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "不支持的附件引用")
    })?;
    let conn = open_db(&db_path).map_err(map_open_error)?;
    let rows = znotes_core::db::attachments_for_node(&conn, i64::from(note_id))
        .map_err(super::tree::map_db_error)?;
    let row = rows
        .into_iter()
        .find(|row| {
            let stored = attachment_basename(&row.path);
            stored == name || stored.eq_ignore_ascii_case(&name)
        })
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, format!("附件不存在：{name}")))?;

    let mut bytes: Option<Vec<u8>> = None;
    if let Some(hash) = row.blob_hash.as_deref().filter(|hash| !hash.is_empty()) {
        if znotes_core::db::blob_exists(&conn, hash).unwrap_or(false) {
            bytes = znotes_core::db::blob_bytes(&conn, hash).unwrap_or(None);
        }
    }
    if bytes.is_none() && !row.hash.is_empty()
        && znotes_core::db::blob_exists(&conn, &row.hash).unwrap_or(false)
    {
        bytes = znotes_core::db::blob_bytes(&conn, &row.hash).unwrap_or(None);
    }
    let bytes = match bytes {
        Some(found) => found,
        None => {
            let vault_root = Path::new(&db_path)
                .parent()
                .and_then(Path::parent)
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from("."));
            read_attachment_bytes_for_path(&conn, &vault_root, &row.path)
                .map_err(map_attachment_read_error)?
                .map(|resolved| resolved.bytes)
                .ok_or_else(|| {
                    AppError::new(ErrorCode::NotFound, format!("附件内容不存在：{name}"))
                })?
        }
    };

    let mime = row
        .mime
        .clone()
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            znotes_core::attachments::mime_for_file_name(&name).map(str::to_string)
        })
        .unwrap_or_else(|| "application/octet-stream".to_string());
    Ok(NoteAttachmentDataDto {
        filename: name,
        mime,
        base64: base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

/// Whether `target` resolves to a path inside `root`.
///
/// Containment is decided on canonical paths, so `..`, a sibling directory
/// whose name merely shares the root's prefix (`vault-evil`), and a
/// symlink/junction that leaves the vault are all resolved *before* the
/// comparison. A path that cannot be canonicalized (missing, unreadable) is
/// treated as outside: opening it must fail rather than fall back to the
/// literal spelling.
pub(crate) fn is_inside_vault(target: &Path, root: &Path) -> bool {
    let Ok(target) = std::fs::canonicalize(target) else {
        return false;
    };
    let Ok(root) = std::fs::canonicalize(root) else {
        return false;
    };
    target.starts_with(&root)
}

/// The vault root a call targets: an explicit non-blank `path`, else
/// `<app data>/vault`.
fn resolve_vault_root(app: &AppHandle, path: Option<String>) -> Result<PathBuf, AppError> {
    if let Some(path) = path {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    // Test/dev override: point the app at an isolated vault for a whole run
    // without touching the real vault under the app-data directory. Normal
    // launches never set this variable.
    if let Ok(vault_dir) = std::env::var("ZNOTES_VAULT_DIR") {
        let trimmed = vault_dir.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    let app_data = app.path().app_data_dir().map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to resolve the app data directory",
            error.to_string(),
        )
    })?;
    Ok(app_data.join(DEFAULT_VAULT_DIR))
}

/* -------------------------------------------------------------------------- */
/* Static wiring checks                                                        */
/* -------------------------------------------------------------------------- */

/// These pin the parts of the vault/asset scope contract that live in config
/// files rather than in code: the Tauri config and the capability manifests.
/// They need no window, so they run in an ordinary `cargo test`.
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn read_json(relative: &str) -> Value {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(relative);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
        serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("failed to parse {}: {error}", path.display()))
    }

    fn strings(value: &Value) -> Vec<String> {
        value
            .as_array()
            .expect("expected an array")
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    }

    /// Every permission identifier in a capability `permissions` array.
    ///
    /// The Tauri schema allows an entry to be either a bare string
    /// (`"opener:allow-open-url"`) or an object carrying an `identifier` plus a
    /// narrowed scope (`{ "identifier": …, "allow": … }`). Scanning only the
    /// string entries would let an object-form path grant slip past the guard.
    fn permission_identifiers(permissions: &[Value]) -> Vec<String> {
        permissions
            .iter()
            .filter_map(|permission| {
                permission.as_str().map(str::to_owned).or_else(|| {
                    permission
                        .get("identifier")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                })
            })
            .collect()
    }

    /// `$APPDATA` is the app-specific data directory (it already includes the
    /// bundle identifier), i.e. exactly the parent of the default vault.
    fn default_vault_scope() -> String {
        format!("$APPDATA/{DEFAULT_VAULT_DIR}/**")
    }

    #[test]
    fn asset_protocol_statically_allows_the_default_vault() {
        let config = read_json("tauri.conf.json");
        let scope = &config["app"]["security"]["assetProtocol"]["scope"]["allow"];
        let patterns = strings(scope);
        assert!(
            patterns.contains(&default_vault_scope()),
            "assetProtocol.scope must include {} (got {patterns:?})",
            default_vault_scope()
        );
        assert_eq!(config["app"]["security"]["assetProtocol"]["enable"], Value::Bool(true));
    }

    #[test]
    fn default_capability_grants_a_minimal_opener_surface() {
        let capability = read_json("capabilities/default.json");
        let permissions = capability["permissions"]
            .as_array()
            .expect("permissions must be an array");

        let flat = permission_identifiers(permissions);
        assert!(!flat.contains(&"opener:default".to_string()), "{flat:?}");
        assert!(flat.contains(&"opener:allow-open-url".to_string()), "{flat:?}");
        assert!(flat.contains(&"opener:allow-default-urls".to_string()), "{flat:?}");
        assert!(
            flat.contains(&"dialog:allow-save".to_string()),
            "export uses the native save dialog: {flat:?}"
        );
        assert!(
            flat.contains(&"dialog:allow-open".to_string()),
            "import / folder export use the native open picker: {flat:?}"
        );
        assert!(
            !flat.contains(&"opener:allow-reveal-item-in-dir".to_string()),
            "{flat:?}"
        );
        // Local files go through `open_external` (vault checked at runtime), so
        // the plugin must not carry a path permission at all — a static scope
        // would both miss a custom vault and grant more than the app needs.
        assert!(
            !flat.contains(&"opener:allow-open-path".to_string()),
            "opener:allow-open-path has no caller and must stay removed: {flat:?}"
        );

        let description = capability["description"]
            .as_str()
            .expect("default capability needs a description");
        assert!(
            description.contains("open_external"),
            "description must name the runtime-checked command: {description}"
        );
    }

    #[test]
    fn permission_scan_sees_object_form_identifiers() {
        // A path grant expressed as an object (`identifier` + `allow`) must be
        // visible to the guard above; otherwise `opener:allow-open-path` could
        // be added in object form and the "no path scope" assertion would miss
        // it. This pins the scanner itself, independent of today's manifest.
        let permissions: Vec<Value> = serde_json::from_str(
            r#"[
                "opener:allow-open-url",
                { "identifier": "opener:allow-open-path", "allow": [{ "path": "**" }] }
            ]"#,
        )
        .expect("parse synthetic permissions");
        let flat = permission_identifiers(&permissions);
        assert!(flat.contains(&"opener:allow-open-url".to_string()), "{flat:?}");
        assert!(
            flat.contains(&"opener:allow-open-path".to_string()),
            "object-form identifiers must be scanned: {flat:?}"
        );
    }

    #[test]
    fn attachment_capability_description_matches_the_runtime_scope() {
        let capability = read_json("capabilities/attachments.json");
        let description = capability["description"]
            .as_str()
            .expect("attachments capability needs a description");
        assert!(
            description.contains("open_vault"),
            "description must name the runtime scope widening: {description}"
        );
    }

    /* ---------------------------------------------------------------------- */
    /* is_inside_vault                                                         */
    /* ---------------------------------------------------------------------- */

    /// A directory tree under the OS temp dir, removed on drop.
    struct TempTree(PathBuf);

    impl TempTree {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir()
                .join(format!("znotes-n43-vault-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create temp tree");
            Self(path)
        }

        fn dir(&self, relative: &str) -> PathBuf {
            let path = self.0.join(relative);
            std::fs::create_dir_all(&path).expect("create directory");
            path
        }

        fn file(&self, relative: &str) -> PathBuf {
            let path = self.0.join(relative);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).expect("create parent");
            }
            std::fs::write(&path, b"x").expect("write file");
            path
        }
    }

    impl Drop for TempTree {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn is_inside_vault_accepts_paths_inside_the_root() {
        let tree = TempTree::new("inside");
        let root = tree.dir("vault");
        let file = tree.file("vault/notes/paper.pdf");
        assert!(is_inside_vault(&file, &root));
        assert!(is_inside_vault(&root, &root), "the root is inside itself");
        // `..` that resolves back inside is fine.
        let round_trip = root.join("notes").join("..").join("notes").join("paper.pdf");
        assert!(is_inside_vault(&round_trip, &root));
    }

    #[test]
    fn is_inside_vault_rejects_a_sibling_with_the_same_prefix() {
        let tree = TempTree::new("sibling");
        let root = tree.dir("vault");
        let sibling = tree.file("vault-evil/secret.pdf");
        // A lexical `starts_with` would accept `...\vault-evil`; canonical
        // containment must not.
        assert!(!is_inside_vault(&sibling, &root));
        assert!(!is_inside_vault(&root.join("..").join("vault-evil"), &root));
    }

    #[test]
    fn is_inside_vault_rejects_a_dotdot_escape() {
        let tree = TempTree::new("dotdot");
        let root = tree.dir("vault");
        // Create the intermediate directory before building the escape. With
        // `vault/notes` missing, `canonicalize` fails on the missing component
        // and the test would pass without ever resolving the `..` — a false
        // positive that pins nothing about containment.
        tree.dir("vault/notes");
        let outside = tree.file("outside/secret.pdf");
        let escaped = root.join("notes").join("..").join("..").join("outside").join("secret.pdf");
        // The whole path resolves, and it resolves to the outside file: this is
        // a real escape, not a path canonicalization refused to read.
        assert_eq!(
            std::fs::canonicalize(&escaped).expect("escaped path resolves"),
            std::fs::canonicalize(&outside).expect("outside file resolves")
        );
        assert!(!is_inside_vault(&escaped, &root), "{}", escaped.display());
        assert!(!is_inside_vault(&outside, &root));
    }

    #[test]
    fn is_inside_vault_rejects_a_link_that_leaves_the_root() {
        let tree = TempTree::new("link");
        let root = tree.dir("vault");
        let outside = tree.dir("outside");
        let secret = tree.file("outside/secret.pdf");
        let link = root.join("escape");
        // A skipped link case would leave the symlink/junction escape
        // unpinned; fail loudly instead so a machine that cannot create the
        // link surfaces the gap.
        assert!(
            make_dir_link(&outside, &link),
            "could not create the directory link; refusing to skip the containment case"
        );
        assert!(!is_inside_vault(&link, &root));
        assert!(!is_inside_vault(&link.join("secret.pdf"), &root));
        assert!(!is_inside_vault(&secret, &root));
    }

    #[cfg(windows)]
    #[test]
    fn is_inside_vault_resolves_verbatim_spellings() {
        let tree = TempTree::new("verbatim");
        let root = tree.dir("vault");
        let file = tree.file("vault/notes/paper.pdf");
        // `\\?\` is the verbatim namespace Windows also uses for UNC paths;
        // canonicalization reports it, and it must still resolve as inside.
        let canonical = std::fs::canonicalize(&file).expect("canonicalize inside file");
        assert!(canonical.to_string_lossy().starts_with(r"\\?\"));
        assert!(is_inside_vault(&canonical, &root));

        // Build the verbatim spelling explicitly from a forward-slash path:
        // inside `\\?\` the separator is significant and must be a backslash.
        let spelling = file.to_string_lossy().replace('/', "\\");
        let prefixed = PathBuf::from(format!(r"\\?\{spelling}"));
        assert!(is_inside_vault(&prefixed, &root));

        // The verbatim spelling of an outside file must not compare as inside.
        let outside = tree.file("outside/secret.pdf");
        let outside_spelling = outside.to_string_lossy().replace('/', "\\");
        let outside_verbatim = PathBuf::from(format!(r"\\?\{outside_spelling}"));
        assert!(!is_inside_vault(&outside_verbatim, &root));
    }

    /// UNC spellings are a *form* check here, not real network access.
    ///
    /// This test environment has no reachable `\\server\share` (a loopback
    /// `C$` admin share is unavailable for normal access), so the spelling is
    /// exercised with its real `\\?\UNC\host\share\…` and `\\server\share\…`
    /// shapes but is not read over the network. The contract pinned is the
    /// fail-closed one: containment is decided on the canonical target, so a
    /// spelling that cannot be resolved is outside regardless of its text,
    /// and a spelling that resolves into another namespace is not treated as
    /// the local path it merely points at.
    #[cfg(windows)]
    #[test]
    fn is_inside_vault_treats_unc_spellings_as_form_checks_in_this_environment() {
        let tree = TempTree::new("unc");
        let root = tree.dir("vault");
        let file = tree.file("vault/notes/paper.pdf");
        let spelling = file.to_string_lossy().replace('/', "\\");
        let (drive, rest) = spelling
            .split_once(':')
            .unwrap_or_else(|| panic!("expected a drive-qualified temp path, got {spelling}"));

        // The real UNC form: `\\?\UNC\host\share\rest`.
        let verbatim_unc_spelling = format!(r"\\?\UNC\localhost\{drive}${rest}");
        assert!(verbatim_unc_spelling.starts_with(r"\\?\UNC\"));
        let verbatim_unc = PathBuf::from(&verbatim_unc_spelling);
        let canonical_root = std::fs::canonicalize(&root).expect("canonicalize vault root");
        match std::fs::canonicalize(&verbatim_unc) {
            // A `\\?\` UNC spelling can resolve lexically inside the UNC
            // namespace even when the share is unreachable. Containment must
            // follow that canonical target, never the spelling's text: a
            // target in a different namespace is outside the local root, and
            // an unresolvable spelling fails closed.
            Ok(resolved) => assert_eq!(
                is_inside_vault(&verbatim_unc, &root),
                resolved.starts_with(&canonical_root),
                "containment must follow the canonical target, not the UNC spelling"
            ),
            Err(_) => assert!(
                !is_inside_vault(&verbatim_unc, &root),
                "an unresolvable UNC spelling must fail closed: {verbatim_unc_spelling}"
            ),
        }

        // The plain `\\server\share` form of an outside location is outside
        // whether or not the server/share exists.
        let plain_unc = PathBuf::from(format!(r"\\znotes-no-such-host\no-such-share{rest}"));
        assert!(!is_inside_vault(&plain_unc, &root));

        // A UNC spelling can never smuggle in an outside path just because it
        // ends with the vault's textual path.
        let outside = tree.file("outside/secret.pdf");
        let outside_spelling = outside.to_string_lossy().replace('/', "\\");
        let (outside_drive, outside_rest) = outside_spelling
            .split_once(':')
            .expect("drive-qualified outside path");
        let outside_unc =
            PathBuf::from(format!(r"\\?\UNC\localhost\{outside_drive}${outside_rest}"));
        assert!(!is_inside_vault(&outside_unc, &root));
    }

    #[cfg(windows)]
    #[test]
    fn is_inside_vault_is_case_insensitive_on_windows() {
        let tree = TempTree::new("case");
        let root = tree.dir("vault");
        tree.file("vault/Notes/Paper.pdf");
        // Windows resolves the path case-insensitively; canonicalization then
        // reports the on-disk spelling, so the component comparison still lines
        // up even when the caller spells the root differently.
        let upper_root = PathBuf::from(root.to_string_lossy().to_uppercase());
        let upper_file = upper_root.join("NOTES").join("PAPER.PDF");
        assert!(is_inside_vault(&upper_file, &upper_root));
    }

    #[test]
    fn vault_relative_path_accepts_cache_paths_even_when_file_is_missing() {
        let tree = TempTree::new("rel");
        let root = tree.dir("vault");
        let cache_file = root
            .join(".znotes")
            .join("cache")
            .join("attachments")
            .join("7")
            .join("assets")
            .join("a.dll");
        // The disposable cache file does not exist; containment is lexical.
        assert_eq!(
            vault_relative_path(&root, &cache_file).as_deref(),
            Some(".znotes/cache/attachments/7/assets/a.dll")
        );
        let outside = tree.0.join("outside").join("secret.txt");
        assert!(vault_relative_path(&root, &outside).is_none());
        let escaped = root.join("notes").join("..").join("..").join("outside").join("x");
        assert!(vault_relative_path(&root, &escaped).is_none());
    }

    #[test]
    fn sanitize_attachment_filename_cleans_paths_and_illegal_characters() {
        assert_eq!(
            sanitize_attachment_filename(Some("report.pdf"), "assets/a.pdf"),
            "report.pdf"
        );
        assert_eq!(
            sanitize_attachment_filename(Some("../../evil.dll"), "assets/a.dll"),
            "evil.dll"
        );
        assert_eq!(
            sanitize_attachment_filename(Some("a<b>:c\".txt"), "assets/a.txt"),
            "a_b__c_.txt"
        );
        assert_eq!(
            sanitize_attachment_filename(Some(".."), "assets/fallback.bin"),
            "fallback.bin"
        );
        assert_eq!(
            sanitize_attachment_filename(None, ".znotes/cache/attachments/1/assets/out.zip"),
            "out.zip"
        );
        assert_eq!(sanitize_attachment_filename(Some("   "), "assets/.."), "attachment");
    }

    #[test]
    fn reads_cache_deleted_attachment_from_database_for_temp_extract_and_export() {
        let tree = TempTree::new("db-attachment");
        let root = tree.dir("vault");
        let vault = Vault::open_or_create(&root).expect("create vault");
        let db_path = vault.db_path();
        let conn = open_db(&db_path).expect("open db");
        let folder =
            znotes_core::tree::create_node(&conn, None, "folder", "默认").expect("folder");
        let note = znotes_core::note::create_note(&conn, Some(folder.id), "Note", None)
            .expect("note");
        let bytes = b"authoritative database attachment bytes".to_vec();
        let imported = znotes_core::attachments::import_attachment(
            &conn,
            &root,
            note.node.id,
            "notes",
            "report.dll",
            &bytes,
        )
        .expect("import");
        let cache_abs = root.join(&imported.attachment.path);
        std::fs::remove_file(&cache_abs).expect("delete disposable cache");
        assert!(!cache_abs.exists());

        let state = AppState::default();
        state.set_vault(VaultPaths {
            vault_path: root.clone(),
            db_path: db_path.clone(),
            notes_dir: "notes".to_string(),
            capture_dir: "inbox".to_string(),
        });
        let cache_str = cache_abs.to_string_lossy().into_owned();

        // Reveal path: bytes come from blobs and land in a temp file.
        let temp_path =
            extract_attachment_to_temp(&state, &cache_str, Some("report.dll")).expect("extract");
        assert_eq!(std::fs::read(&temp_path).expect("read temp"), bytes);
        assert!(temp_path.starts_with(std::env::temp_dir().join("znotes-attachments")));
        let _ = std::fs::remove_file(&temp_path);
        if let Some(parent) = temp_path.parent() {
            let _ = std::fs::remove_dir(parent);
        }

        // Export path: bytes come from blobs and are written to the chosen dest.
        let dest = tree.0.join("exported").join("copy.dll");
        export_attachment_to(&state, &cache_str, &dest.to_string_lossy()).expect("export");
        assert_eq!(std::fs::read(&dest).expect("read export"), bytes);

        // Same-path export still rejects.
        let error = export_attachment_to(&state, &cache_str, &cache_str)
            .expect_err("same path rejected");
        assert_eq!(error.code, ErrorCode::InvalidQuery);
    }

    #[test]
    fn reads_note_attachment_data_for_export_embedding() {
        use base64::Engine as _;

        let tree = TempTree::new("export-embed");
        let root = tree.dir("vault");
        let vault = Vault::open_or_create(&root).expect("create vault");
        let db_path = vault.db_path();
        let conn = open_db(&db_path).expect("open db");
        let folder =
            znotes_core::tree::create_node(&conn, None, "folder", "默认").expect("folder");
        let note = znotes_core::note::create_note(&conn, Some(folder.id), "Note", None)
            .expect("note");
        let other = znotes_core::note::create_note(&conn, Some(folder.id), "Other", None)
            .expect("other note");
        let bytes = b"\x89PNG\r\n\x1a\nfixture-image-bytes".to_vec();
        let imported = znotes_core::attachments::import_attachment(
            &conn,
            &root,
            note.node.id,
            "notes",
            "图表.png",
            &bytes,
        )
        .expect("import");
        std::fs::remove_file(root.join(&imported.attachment.path))
            .expect("delete disposable cache");
        let stored_name =
            znotes_core::attachments::basename(&imported.attachment.path).to_string();
        drop(conn);

        let href = format!("{}#znotes-w=240", imported.href);
        let dto = read_note_attachment_data(
            db_path.to_string_lossy().into_owned(),
            note.node.id as i32,
            href,
        )
        .expect("read attachment data");
        assert_eq!(dto.filename, stored_name);
        assert_eq!(dto.mime, "image/png");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(dto.base64.as_str())
            .expect("decode base64");
        assert_eq!(decoded, bytes);

        // Percent-encoded hrefs (as produced by markdown-it for non-ASCII
        // names) resolve through the Rust fallback as well.
        let encoded_name: String = stored_name
            .bytes()
            .map(|byte| format!("%{byte:02X}"))
            .collect();
        let encoded_dto = read_note_attachment_data(
            db_path.to_string_lossy().into_owned(),
            note.node.id as i32,
            format!("assets/{encoded_name}#znotes-w=240"),
        )
        .expect("read percent-encoded attachment data");
        assert_eq!(encoded_dto.filename, stored_name);
        assert_eq!(encoded_dto.base64, dto.base64);

        // External URLs are rejected; missing attachments and wrong notes 404.
        let external = read_note_attachment_data(
            db_path.to_string_lossy().into_owned(),
            note.node.id as i32,
            "https://example.com/a.png".to_string(),
        )
        .expect_err("external href");
        assert_eq!(external.code, ErrorCode::InvalidQuery);
        let traversal = read_note_attachment_data(
            db_path.to_string_lossy().into_owned(),
            note.node.id as i32,
            "../assets/a.png".to_string(),
        )
        .expect_err("traversal href");
        assert_eq!(traversal.code, ErrorCode::InvalidQuery);
        let missing = read_note_attachment_data(
            db_path.to_string_lossy().into_owned(),
            note.node.id as i32,
            "assets/missing.png".to_string(),
        )
        .expect_err("missing attachment");
        assert_eq!(missing.code, ErrorCode::NotFound);
        let wrong_note = read_note_attachment_data(
            db_path.to_string_lossy().into_owned(),
            other.node.id as i32,
            imported.href.clone(),
        )
        .expect_err("other note has no such attachment");
        assert_eq!(wrong_note.code, ErrorCode::NotFound);
    }

    #[cfg(unix)]
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).is_ok()
    }

    #[cfg(windows)]
    fn make_dir_link(target: &Path, link: &Path) -> bool {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status();
        matches!(status, Ok(status) if status.success()) && link.exists()
    }

    #[cfg(not(any(unix, windows)))]
    fn make_dir_link(_target: &Path, _link: &Path) -> bool {
        false
    }
}
