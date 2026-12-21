//! Z-Notes core library.
//!
//! This crate hosts the storage-facing building blocks shared by the Tauri
//! command layer: crash-safe atomic file writes and vault directory
//! validation plus `config.toml` I/O. It intentionally depends only on the
//! standard library and a few small, general-purpose crates (no async runtime
//! and no Tauri types).

pub mod ai;
pub mod atomic;
pub mod attachments;
pub mod auth;
pub mod daily;
pub mod db;
pub mod default_folder;
pub mod docmost;
pub mod export;
pub mod heic;
pub mod import;
pub mod index;
pub mod md;
pub mod note;
/// Optional attachment OCR module (image/PDF text extraction + FTS indexing).
/// Compiled only when the `ocr` Cargo feature is enabled; the default build
/// never includes it.
#[cfg(feature = "ocr")]
pub mod ocr;
pub mod recovery;
pub mod search;
pub mod seed;
pub mod storage_usage;
pub mod sync_state;
pub mod tags;
pub mod transport;
pub mod trash;
pub mod tree;
pub mod vault;

pub use atomic::{write_atomic, write_atomic_with};
pub use auth::{AuthStore, AuthStoreError, SessionTokens};
pub use daily::{ensure_daily_note, ensure_inbox_folder, DEFAULT_INBOX_DIR};
pub use db::node_type::{
    NoteType, NoteTypeError, NoteTypeResult, SwitchOutcome, SwitchPlan, SwitchWarning, NOTE_TYPES,
};
pub use db::whiteboard::{
    sections_of, Section, WhiteboardCard, WhiteboardEdge, WhiteboardLayout, WhiteboardViewport,
};
pub use attachments::{
    import_attachment, note_directory, normalize_note_attachments, AttachmentError,
    AttachmentKind, ImportedAttachment, NormalizedAttachments, MAX_ATTACHMENT_BYTES,
};
pub use heic::{convert_heic_to_jpeg, is_heic_file_name, jpeg_file_name};
pub use index::backlinks::{Backlink, BacklinkReport, LinkCompletion, LinkContext, UnresolvedLink};
pub use md::{parse_document, Frontmatter, Heading, Link, ParsedDocument};
pub use note::{Note, NoteCursor, NotePage, NoteQuery, NoteSort, NoteSummary};
pub use recovery::{Draft, DraftSummary, RecoveryError, SaveOutcome};
pub use sync_state::{
    backoff_delay, FlushReport, IllegalTransition, PendingOp, SyncEvent, SyncOutbox, SyncPhase,
    SyncQueue, SyncState, SyncStoreError, SyncTransport, Transition, MAX_BACKOFF_SECS,
    OUTBOX_VERSION,
};
pub use transport::{
    connection_attempt_event, parse_server_url, Scheme, ServerEndpoint, UrlError, DEFAULT_WS_PORT,
    DEFAULT_WSS_PORT, SYNC_PATH,
};
pub use tags::{TagDef, TagEntry, TagError, TagNode, TagRegistry, TagResult};
pub use tree::{TreeEntry, TreeError, TreeResult};
pub use vault::{Config, Vault, VaultError};

/// Summary of an OCR indexing pass.
///
/// Defined unconditionally (independent of the `ocr` feature) so the Tauri
/// command layer can name it in any build; only the OCR-enabled build ever
/// produces a non-empty result.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OcrSummary {
    /// Number of extracted characters (`0` when nothing was recognised).
    pub chars: usize,
    /// Whether non-empty text was written to the attachment full-text index.
    pub indexed: bool,
    /// Optional human-readable note when the text was kept but recognition was
    /// degraded (e.g. the pixel engine failed but the file's embedded text was
    /// preserved). `None` on a clean pass.
    pub note: Option<String>,
}

/// Whether this build includes the optional OCR module.
///
/// `false` in the default build, which lets the desktop command return a
/// "not enabled" error without any compile-time feature checks of its own.
pub const fn ocr_available() -> bool {
    cfg!(feature = "ocr")
}

/// Extract text from `file_path` and, when the `ocr` feature is enabled, write
/// it into the attachment full-text index on `conn`.
///
/// Returns `None` when the build has no OCR support, so callers can surface a
/// "not enabled" error without naming the feature-gated module. When OCR is
/// enabled the pipeline uses whatever engine this build offers (the real neural
/// recogniser under `ocr-ocrs`, otherwise embedded text only); a genuine
/// extraction failure is returned as `Err` (a message the caller can surface)
/// rather than an empty success, and never panics. OCR never sits on the
/// note-save path.
pub fn ocr_index_attachment(
    conn: &rusqlite::Connection,
    attachment_uid: &str,
    file_path: &std::path::Path,
) -> Option<Result<OcrSummary, String>> {
    #[cfg(feature = "ocr")]
    {
        Some(
            ocr::extract_and_index(ocr::default_engine(), conn, attachment_uid, file_path)
                .map_err(|err| err.to_string()),
        )
    }
    #[cfg(not(feature = "ocr"))]
    {
        let _ = (conn, attachment_uid, file_path);
        None
    }
}
