//! Vault directory validation, path containment, and `config.toml` I/O.
//!
//! A [`Vault`] owns a canonical root directory. All paths handed to it are
//! treated as *vault-relative* and are validated so they can never resolve
//! outside the root: `..` components and absolute paths are rejected, and the
//! nearest existing ancestor is canonicalized to catch symlink escapes.

use std::io;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::atomic::write_atomic;

/// Application-private metadata directory inside a vault.
pub const CONFIG_DIR: &str = ".znotes";
/// Config file name, relative to [`CONFIG_DIR`].
pub const CONFIG_FILE: &str = "config.toml";
/// Index database file name, relative to [`CONFIG_DIR`].
pub const DB_FILE: &str = "index.db";

/// Errors produced while opening a vault or reading/writing its config.
#[derive(Debug, Error)]
pub enum VaultError {
    /// The directory does not exist.
    #[error("vault directory does not exist: {0}")]
    NotFound(PathBuf),
    /// The path exists but is not a directory.
    #[error("vault path is not a directory: {0}")]
    NotADirectory(PathBuf),
    /// The directory exists but cannot be written to.
    #[error("vault directory is not writable: {0}")]
    NotWritable(PathBuf),
    /// A path attempted to escape the vault root.
    #[error("path escapes the vault root: {0}")]
    PathEscape(PathBuf),
    /// Underlying I/O failure.
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    /// Failed to parse `config.toml`.
    #[error("failed to parse config.toml: {0}")]
    ConfigParse(#[from] toml::de::Error),
    /// Failed to serialize the config to TOML.
    #[error("failed to serialize config: {0}")]
    ConfigSerialize(#[from] toml::ser::Error),
}

/// Workspace settings persisted in `<vault>/.znotes/config.toml`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    /// Schema/format version, for future migrations.
    pub version: u32,
    /// Directory for quick-capture notes, relative to the vault root.
    pub inbox_dir: String,
    /// Default directory for user notes, relative to the vault root.
    pub notes_dir: String,
    /// Autosave debounce interval for the editor, in milliseconds.
    pub autosave_interval_ms: u64,
    /// UI theme preference (`system`, `light`, `dark`).
    pub theme: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: 1,
            inbox_dir: "inbox".to_string(),
            notes_dir: "notes".to_string(),
            autosave_interval_ms: 5_000,
            theme: "system".to_string(),
        }
    }
}

/// An opened, validated vault rooted at a canonical directory.
#[derive(Debug, Clone)]
pub struct Vault {
    root: PathBuf,
    canonical_root: PathBuf,
}

impl Vault {
    /// Open and validate an existing vault directory.
    ///
    /// The path must exist, be a directory, and be writable.
    pub fn open(root: impl AsRef<Path>) -> Result<Self, VaultError> {
        let root = root.as_ref();
        let meta = match std::fs::metadata(root) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(VaultError::NotFound(root.to_path_buf()));
            }
            Err(err) => return Err(VaultError::Io(err)),
        };
        if !meta.is_dir() {
            return Err(VaultError::NotADirectory(root.to_path_buf()));
        }

        let canonical_root = root.canonicalize().map_err(VaultError::Io)?;
        let vault = Vault {
            root: canonical_root.clone(),
            canonical_root,
        };
        vault.ensure_writable()?;
        Ok(vault)
    }

    /// Create the directory if needed, then open and validate it.
    pub fn open_or_create(root: impl AsRef<Path>) -> Result<Self, VaultError> {
        let root = root.as_ref();
        if !root.exists() {
            std::fs::create_dir_all(root)?;
        }
        Self::open(root)
    }

    fn ensure_writable(&self) -> Result<(), VaultError> {
        // A temp file in the root proves the directory accepts new entries.
        let probe = tempfile::NamedTempFile::new_in(&self.root)
            .map_err(|_| VaultError::NotWritable(self.root.clone()))?;
        drop(probe);
        Ok(())
    }

    /// The canonical vault root.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve a vault-relative path, rejecting traversal and absolute escapes.
    ///
    /// Returns the joined path (not canonicalized, so it is valid even before
    /// the file exists), guaranteed to live under the vault root.
    pub fn resolve(&self, rel: impl AsRef<Path>) -> Result<PathBuf, VaultError> {
        let rel = rel.as_ref();
        let mut out = PathBuf::new();
        for component in rel.components() {
            match component {
                Component::Normal(part) => out.push(part),
                // An explicit `.` is harmless; skip it.
                Component::CurDir => {}
                // `..`, rooted paths, and Windows prefixes escape the vault.
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(VaultError::PathEscape(rel.to_path_buf()));
                }
            }
        }

        if out.as_os_str().is_empty() {
            return Ok(self.root.clone());
        }

        let candidate = self.root.join(&out);
        self.assert_within_root(&candidate)?;
        Ok(candidate)
    }

    /// Ensure `candidate` cannot escape the root via a symlinked ancestor.
    fn assert_within_root(&self, candidate: &Path) -> Result<(), VaultError> {
        let mut existing = candidate;
        while !existing.exists() {
            match existing.parent() {
                Some(parent) if parent.starts_with(&self.root) => existing = parent,
                _ => return Err(VaultError::PathEscape(candidate.to_path_buf())),
            }
        }
        let canonical = existing.canonicalize().map_err(VaultError::Io)?;
        if !canonical.starts_with(&self.canonical_root) {
            return Err(VaultError::PathEscape(candidate.to_path_buf()));
        }
        Ok(())
    }

    /// Absolute path to `config.toml`.
    pub fn config_path(&self) -> PathBuf {
        self.root.join(CONFIG_DIR).join(CONFIG_FILE)
    }

    /// Absolute path to the index database (`<vault>/.znotes/index.db`).
    ///
    /// The parent directory is not created here; [`crate::db::open_db`] does
    /// that when it opens the database.
    pub fn db_path(&self) -> PathBuf {
        self.root.join(CONFIG_DIR).join(DB_FILE)
    }

    /// Load the config, falling back to [`Config::default`] when the file does
    /// not exist yet.
    pub fn load_config(&self) -> Result<Config, VaultError> {
        match std::fs::read_to_string(self.config_path()) {
            Ok(text) => Ok(toml::from_str(&text)?),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(Config::default()),
            Err(err) => Err(VaultError::Io(err)),
        }
    }

    /// Write the config atomically, creating `.znotes/` if necessary.
    pub fn save_config(&self, config: &Config) -> Result<(), VaultError> {
        std::fs::create_dir_all(self.root.join(CONFIG_DIR))?;
        let text = toml::to_string_pretty(config)?;
        write_atomic(&self.config_path(), text.as_bytes())?;
        Ok(())
    }
}
