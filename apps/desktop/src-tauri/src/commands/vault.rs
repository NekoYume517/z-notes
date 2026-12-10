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

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State};

use znotes_core::db::open_db;
use znotes_core::vault::{Vault, VaultError};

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
/// load `config.toml` (falling back to defaults) → remember the layout in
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
    // `open_db` creates `.znotes/` and runs the migrations; the connection is
    // dropped immediately so the startup trash sweep can take the write lock.
    drop(open_db(&db_path).map_err(map_open_error)?);

    let config = vault.load_config().map_err(map_vault_error)?;
    let paths = VaultPaths {
        vault_path: vault.root().to_path_buf(),
        db_path,
        notes_dir: config.notes_dir,
        capture_dir: config.inbox_dir,
    };
    let info = VaultInfoDto::from_paths(&paths);
    state.set_vault(paths);
    Ok(info)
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
    let app_data = app.path().app_data_dir().map_err(|error| {
        AppError::with_detail(
            ErrorCode::Io,
            "failed to resolve the app data directory",
            error.to_string(),
        )
    })?;
    Ok(app_data.join(DEFAULT_VAULT_DIR))
}
