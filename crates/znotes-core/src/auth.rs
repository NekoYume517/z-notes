//! Client-side account session persistence.
//!
//! The self-hosted server keeps the authoritative session tables (users,
//! devices, sessions and token hashes). The *client* only needs to remember the
//! token pair it was issued, so that a restart resumes the signed-in state
//! without asking for the password again. This module owns that local copy.
//!
//! # Where it lives
//!
//! The session file is stored at `<vault>/.znotes/auth.toml`. `.znotes/` is the
//! application-private metadata directory — already home to `config.toml` and
//! the SQLite index — and is never part of the user's note tree, so neither the
//! note content nor a Markdown export can ever read it. Writes reuse the
//! crash-safe [`write_atomic`] path so a crash mid-write cannot truncate the
//! file the app reads on next launch.
//!
//! # Graceful degradation
//!
//! A missing, damaged or foreign-version file is treated as "not signed in"
//! (`Ok(None)`), never a hard error: a corrupt cache must not stop the app from
//! starting — the user simply signs in again. A genuine I/O failure (for
//! example permission denied) is surfaced so the caller can decide.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::atomic::write_atomic;
use crate::vault::{Vault, CONFIG_DIR};

/// File name of the persisted session, relative to [`CONFIG_DIR`].
pub const AUTH_FILE: &str = "auth.toml";
/// Current on-disk format version.
pub const AUTH_VERSION: u32 = 1;

/// A locally cached token pair plus the identity it belongs to.
///
/// This is exactly the material the server returns from `/api/auth/login` and
/// `/api/auth/refresh`, stamped with absolute Unix expiry deadlines so the
/// client can decide — without any network call — whether the pair is still
/// usable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionTokens {
    /// Account id the tokens belong to.
    pub user_id: String,
    /// Device id this login is bound to (see the server's device table).
    pub device_id: String,
    /// Short-lived bearer access token (`za1.…`).
    pub access_token: String,
    /// Rotatable refresh token (`zr1.…`).
    pub refresh_token: String,
    /// Absolute Unix expiry of the access token.
    pub access_expires_at: i64,
    /// Absolute Unix expiry of the refresh token. Once past, a fresh password
    /// login is required.
    pub refresh_expires_at: i64,
}

impl SessionTokens {
    /// Whether the refresh token has lapsed at `now`, i.e. the cached session
    /// can no longer be renewed without a fresh login.
    pub fn refresh_expired(&self, now: i64) -> bool {
        self.refresh_expires_at <= now
    }

    /// Whether the access token has lapsed at `now` (it can still be renewed
    /// with [`Self::refresh_token`] as long as the refresh token is alive).
    pub fn access_expired(&self, now: i64) -> bool {
        self.access_expires_at <= now
    }
}

/// Errors raised while reading, writing or clearing the local session file.
#[derive(Debug, Error)]
pub enum AuthStoreError {
    /// A filesystem operation on the session file failed.
    #[error("auth store io error at {}: {source}", path.display())]
    Io {
        /// Path that could not be read, written or removed.
        path: PathBuf,
        /// Underlying filesystem error.
        #[source]
        source: io::Error,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct AuthFile {
    version: u32,
    session: SessionTokens,
}

/// Persists the client's [`SessionTokens`] to a single TOML file.
///
/// Cheap to construct: opening is purely a path computation, and the file is
/// only touched on [`AuthStore::save`] / [`AuthStore::load`] /
/// [`AuthStore::clear`].
#[derive(Debug, Clone)]
pub struct AuthStore {
    path: PathBuf,
}

impl AuthStore {
    /// Build a store rooted at an explicit file path (used by tests and callers
    /// that keep the session outside a vault).
    pub fn at_path(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// The store inside a vault: `<vault>/.znotes/auth.toml`.
    pub fn in_vault(vault: &Vault) -> Self {
        Self {
            path: vault.root().join(CONFIG_DIR).join(AUTH_FILE),
        }
    }

    /// Where the session file is (or would be).
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Persist `tokens`, replacing any previous session atomically.
    ///
    /// Creates the parent `.znotes/` directory if necessary. The write is
    /// crash-safe: on failure the previous file (if any) is left untouched.
    pub fn save(&self, tokens: &SessionTokens) -> Result<(), AuthStoreError> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|source| AuthStoreError::Io {
                    path: self.path.clone(),
                    source,
                })?;
            }
        }
        let text = toml::to_string(&AuthFile {
            version: AUTH_VERSION,
            session: tokens.clone(),
        })
        .map_err(|error| AuthStoreError::Io {
            path: self.path.clone(),
            source: io::Error::new(io::ErrorKind::InvalidData, error.to_string()),
        })?;
        write_atomic(&self.path, text.as_bytes()).map_err(|source| AuthStoreError::Io {
            path: self.path.clone(),
            source,
        })
    }

    /// Read the cached session, if any.
    ///
    /// Returns `Ok(None)` when the file is missing **or** cannot be parsed (a
    /// damaged or newer-format file degrades to "not signed in" rather than an
    /// error). Only a real I/O failure is returned as [`AuthStoreError`].
    pub fn load(&self) -> Result<Option<SessionTokens>, AuthStoreError> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(text) => text,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(source) => {
                return Err(AuthStoreError::Io {
                    path: self.path.clone(),
                    source,
                })
            }
        };
        match toml::from_str::<AuthFile>(&text) {
            Ok(file) if file.version <= AUTH_VERSION => Ok(Some(file.session)),
            // Damaged, or written by a future build: behave as signed out.
            Ok(_) | Err(_) => Ok(None),
        }
    }

    /// Load the session only if it is still renewable at `now`.
    ///
    /// A lapsed refresh token means the cached login is dead: the file is
    /// cleared and `Ok(None)` is returned so the caller prompts for a fresh
    /// sign-in ("needs re-login"). The server-side revocation of a still-valid
    /// token is only observable on the next refresh attempt, at which point the
    /// caller should call [`AuthStore::clear`].
    pub fn load_active(&self, now: i64) -> Result<Option<SessionTokens>, AuthStoreError> {
        match self.load()? {
            Some(session) if !session.refresh_expired(now) => Ok(Some(session)),
            Some(_) => {
                self.clear()?;
                Ok(None)
            }
            None => Ok(None),
        }
    }

    /// Remove the cached session. Missing file is not an error (idempotent).
    pub fn clear(&self) -> Result<(), AuthStoreError> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(source) => Err(AuthStoreError::Io {
                path: self.path.clone(),
                source,
            }),
        }
    }
}
