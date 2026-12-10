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

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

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
    state.set_vault(paths);
    Ok(info)
}

/// Open a file with the OS default program, but only inside the open vault.
///
/// Attachment cards resolve their `asset:` URL back to a filesystem path and
/// hand it here. `tauri-plugin-opener`'s `open_path` command enforces the
/// static scope from `capabilities/default.json`, which cannot include a vault
/// the user picked at runtime; the app-owned check below is the authority
/// instead: the canonical target must lie inside the canonical vault root.
#[tauri::command]
pub fn open_external(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), AppError> {
    let vault = state.vault().ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidQuery,
            "no vault is open, so no file can be opened",
        )
    })?;

    let target = std::fs::canonicalize(&path).map_err(|error| {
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
    if !target.starts_with(&root) {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "can only open files inside the open vault",
        ));
    }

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

        let flat: Vec<String> = permissions
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        assert!(!flat.contains(&"opener:default".to_string()), "{flat:?}");
        assert!(flat.contains(&"opener:allow-open-url".to_string()), "{flat:?}");
        assert!(flat.contains(&"opener:allow-default-urls".to_string()), "{flat:?}");
        assert!(
            !flat.contains(&"opener:allow-reveal-item-in-dir".to_string()),
            "{flat:?}"
        );

        let open_path = permissions
            .iter()
            .find(|entry| entry["identifier"] == "opener:allow-open-path")
            .expect("opener:allow-open-path must stay scoped");
        let allowed: Vec<String> = open_path["allow"]
            .as_array()
            .expect("scoped permission needs allow entries")
            .iter()
            .filter_map(|entry| entry["path"].as_str().map(str::to_owned))
            .collect();
        assert!(allowed.contains(&default_vault_scope()), "{allowed:?}");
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
}
