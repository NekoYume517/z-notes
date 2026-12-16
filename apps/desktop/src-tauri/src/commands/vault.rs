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

    // N44: now that the real index database is known, schedule the 30-day
    // trash retention sweep. It runs on a background thread and only logs
    // failures, so a slow or broken sweep never blocks opening the vault.
    spawn_startup_trash_cleanup(cleanup_db);

    Ok(info)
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
    if !is_inside_vault(&target, &root) {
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
