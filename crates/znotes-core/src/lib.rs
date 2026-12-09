//! Z-Notes core library.
//!
//! This crate hosts the storage-facing building blocks shared by the Tauri
//! command layer: crash-safe atomic file writes and vault directory
//! validation plus `config.toml` I/O. It intentionally depends only on the
//! standard library and a few small, general-purpose crates (no async runtime
//! and no Tauri types).

pub mod atomic;
pub mod db;
pub mod export;
pub mod import;
pub mod index;
pub mod md;
pub mod note;
pub mod tags;
pub mod tree;
pub mod vault;

pub use atomic::{write_atomic, write_atomic_with};
pub use index::backlinks::{Backlink, BacklinkReport, LinkCompletion, UnresolvedLink};
pub use md::{parse_document, Frontmatter, Heading, Link, ParsedDocument};
pub use note::{Note, NoteCursor, NotePage, NoteQuery, NoteSort, NoteSummary};
pub use tags::{TagDef, TagEntry, TagError, TagNode, TagRegistry, TagResult};
pub use tree::{TreeEntry, TreeError, TreeResult};
pub use vault::{Config, Vault, VaultError};
