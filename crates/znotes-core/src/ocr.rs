//! Optional attachment OCR (feature `ocr`).
//!
//! Extracts searchable text from image/PDF attachments and mirrors it into a
//! full-text index. This module is compiled only when the `ocr` Cargo feature is
//! on; a default build never pulls it nor any OCR/decoding dependency.
//!
//! ## Injectable engine
//!
//! Actual recognition lives behind [`OcrEngine`]. The pipeline
//! ([`extract_text`] / [`extract_and_index`]) is engine-agnostic: callers inject
//! any implementation, which keeps the acceptance tests deterministic with a
//! fake engine and lets a real recogniser live in a separate feature.
//!
//! * `ocr-ocrs` provides [`default_engine`]'s real pixel recogniser (`ocrs` +
//!   `rten` + `image`). It is deliberately *not* part of `ocr`, so the light
//!   build stays free of the heavy neural stack.
//! * Engines are run on a worker thread with a wall-clock budget
//!   ([`DEFAULT_OCR_TIMEOUT`]); a hung engine yields [`OcrError::Timeout`] and
//!   never blocks the caller forever.
//!
//! ## Degradation
//!
//! [`extract_text`] always returns an explicit typed error when nothing can be
//! recognised: a missing engine, an engine error and a timeout are all surfaced
//! rather than flattened to an empty string. [`extract_and_index`] propagates
//! that error too, unless the file carried its own embedded text: a PNG whose
//! `tEXt`/`zTXt`/`iTXt` chunks were already read, or a PDF text layer, is still
//! returned (and therefore still indexed) even when the engine fails or times
//! out — a broken recogniser never discards text the file itself carried. In
//! that embedded-fallback case the summary carries a `note` explaining that the
//! image recognition failed but the document text was kept.
//!
//! A caller must therefore not treat `Ok(OcrSummary { indexed: false, .. })` as
//! a normal outcome for a raster image that should have been recognised: a
//! genuine engine failure with nothing to fall back on is an `Err`, and the
//! command layer maps it to a user-visible error. `EngineUnavailable` (no model
//! files) is kept distinct so the command layer can route it to its dedicated
//! "models not installed" message. Nothing in this module panics on bad input
//! and OCR is never on the note-save path, so a broken attachment cannot block
//! a save.
//!
//! ## Index layout and global retrieval (N47)
//!
//! Recognised text is **not** written into the note indexes (`nodes_fts` /
//! `blocks_fts`, N11/N57): an attachment is not a block, so writing OCR text
//! there would either corrupt the note's document tree or be wiped by the next
//! note save (`replace_blocks` deletes every block of a node). Instead the text
//! is bridged into full-text retrieval through a dedicated pair of tables:
//! `attachment_text` stores one row per attachment and `attachment_text_fts`
//! mirrors it via triggers (external-content pattern, matching the mirror
//! tables described in `db::schema`). [`search`] reads that FTS table, so every
//! recognised character is immediately queryable on its own, and a caller that
//! wants attachment hits beside note hits can join `attachment_text` back to
//! the owning note through `attachments.uid` → `attachments.node_id`. This is
//! the "attachment_text bridge": the text lives in an FTS5 index (never lost to
//! a block save) while the note document stays untouched.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::Connection;

use crate::OcrSummary;

/// Wall-clock budget for a single engine call.
pub const DEFAULT_OCR_TIMEOUT: Duration = Duration::from_secs(10);

/// File families the pipeline knows how to route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OcrFormat {
    Pdf,
    Png,
    Jpeg,
    Bmp,
    Gif,
    Webp,
    Tiff,
    Unknown,
}

impl OcrFormat {
    /// Raster formats whose text has to come from a pixel recogniser.
    pub fn is_raster(self) -> bool {
        matches!(
            self,
            OcrFormat::Png
                | OcrFormat::Jpeg
                | OcrFormat::Bmp
                | OcrFormat::Gif
                | OcrFormat::Webp
                | OcrFormat::Tiff
        )
    }
}

/// One file handed to an engine.
#[derive(Debug)]
pub struct OcrRequest<'a> {
    /// Path the bytes were read from.
    pub path: &'a Path,
    /// Raw file bytes (already read; the engine does not need to hit disk).
    pub bytes: &'a [u8],
    /// Format the pipeline detected for this file.
    pub format: OcrFormat,
}

/// A text recogniser the pipeline can be driven with.
///
/// Implementations must not panic on malformed input; returning
/// [`OcrError::Engine`] is the supported failure mode. The pipeline executes
/// this on a worker thread, so errors (including panics) are converted into
/// typed results rather than unwinding the caller.
pub trait OcrEngine: Send + Sync {
    /// Recognise text in `request`; empty output means "nothing found".
    fn recognize(&self, request: &OcrRequest<'_>) -> Result<String, OcrError>;
}

/// Errors raised by the OCR module.
#[derive(Debug, thiserror::Error)]
pub enum OcrError {
    /// The attachment file could not be read.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// The file type is not something the pipeline can route.
    #[error("unsupported file type: {0}")]
    Unsupported(String),
    /// The index database rejected a read or write.
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    /// No recognition engine was supplied for this build.
    #[error("ocr engine unavailable: {0}")]
    EngineUnavailable(String),
    /// The engine failed to load or run.
    #[error("ocr engine error: {0}")]
    Engine(String),
    /// The engine did not finish within its budget.
    #[error("ocr engine timed out after {0:?}")]
    Timeout(Duration),
}

/// One attachment full-text hit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OcrHit {
    /// Stable attachment identifier the text belongs to.
    pub attachment_uid: String,
    /// Source path recorded when the text was indexed.
    pub path: String,
    /// Snippet of matched text around the query terms.
    pub snippet: String,
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/// Extract text from `path` with a caller-supplied engine.
///
/// The pipeline reads the file, routes by detected format and runs the engine
/// under [`DEFAULT_OCR_TIMEOUT`]. A PDF with an embedded text layer is answered
/// from the layer without invoking the engine. A PNG blends its `tEXt`/`iTXt`
/// chunks with the recognised text, and keeps those chunks even if the engine
/// then fails. Other raster formats go through the engine alone. IO failures
/// yield [`OcrError::Io`], unknown types [`OcrError::Unsupported`], and a
/// stalled engine [`OcrError::Timeout`]. Never panics.
pub fn extract_text(
    engine: Arc<dyn OcrEngine>,
    path: impl AsRef<Path>,
) -> Result<String, OcrError> {
    extract_text_with_timeout(engine, path, DEFAULT_OCR_TIMEOUT)
}

/// Same as [`extract_text`] with an explicit wall-clock budget.
pub fn extract_text_with_timeout(
    engine: Arc<dyn OcrEngine>,
    path: impl AsRef<Path>,
    timeout: Duration,
) -> Result<String, OcrError> {
    let path = path.as_ref().to_path_buf();
    match extract_routed(engine, &path, timeout)? {
        ExtractOutcome::Text(text) => Ok(text),
        // The engine failed, but the file carried embedded text worth keeping.
        ExtractOutcome::EmbeddedFallback { text, .. } => Ok(text),
    }
}

/// The result of routing one file through extraction.
///
/// Kept separate from the public [`extract_text`] string result so
/// [`extract_and_index`] can tell a clean recognition from a degraded one that
/// fell back to embedded text, and annotate the summary accordingly.
enum ExtractOutcome {
    /// Recognition finished (or was not needed): `text` is authoritative.
    Text(String),
    /// The engine failed (error, timeout or panic) but the file carried its own
    /// embedded text, which is preserved. `error` records why the engine failed.
    EmbeddedFallback { text: String, error: OcrError },
}

/// Route `path` by detected format and run the engine under `timeout`.
fn extract_routed(
    engine: Arc<dyn OcrEngine>,
    path: &Path,
    timeout: Duration,
) -> Result<ExtractOutcome, OcrError> {
    let bytes = std::fs::read(path)?;
    let format = detect_format(path, &bytes);

    match format {
        OcrFormat::Pdf => {
            let layer = extract_pdf_text(&bytes);
            if !layer.trim().is_empty() {
                return Ok(ExtractOutcome::Text(layer));
            }
            run_engine(engine, path.to_path_buf(), bytes, format, timeout).map(ExtractOutcome::Text)
        }
        OcrFormat::Png => {
            let embedded = extract_png_text(&bytes);
            match run_engine(engine, path.to_path_buf(), bytes, format, timeout) {
                Ok(recognised) => Ok(ExtractOutcome::Text(merge_text(embedded, recognised))),
                // The recogniser failed (error, timeout or panic), but the PNG
                // carried its own tEXt/zTXt/iTXt text. Keep that text instead of
                // dropping the whole result; only a PNG with no embedded text
                // surfaces the engine error.
                Err(error) => {
                    if embedded.trim().is_empty() {
                        Err(error)
                    } else {
                        Ok(ExtractOutcome::EmbeddedFallback {
                            text: embedded,
                            error,
                        })
                    }
                }
            }
        }
        OcrFormat::Unknown => Err(OcrError::Unsupported(extension_of(path))),
        // Every remaining format is a raster image: recognition is engine-only.
        _ => {
            run_engine(engine, path.to_path_buf(), bytes, format, timeout).map(ExtractOutcome::Text)
        }
    }
}

/// Extract embedded text without a recognition engine.
///
/// PDFs yield their text layer and PNGs their `tEXt`/`zTXt`/`iTXt` chunks.
/// Other raster formats return an empty string: without an engine there is no
/// pixel recogniser. Unknown types are [`OcrError::Unsupported`]. Never panics.
pub fn extract_embedded_text(path: impl AsRef<Path>) -> Result<String, OcrError> {
    let path = path.as_ref();
    let bytes = std::fs::read(path)?;
    match detect_format(path, &bytes) {
        OcrFormat::Pdf => Ok(extract_pdf_text(&bytes)),
        OcrFormat::Png => Ok(extract_png_text(&bytes)),
        OcrFormat::Unknown => Err(OcrError::Unsupported(extension_of(path))),
        // Without an engine other raster formats yield no text.
        _ => Ok(String::new()),
    }
}

/// Ensure the attachment full-text tables and sync triggers exist.
///
/// Idempotent (`IF NOT EXISTS` throughout), so it is safe to call on every
/// write and search against a freshly opened database.
pub fn ensure_fts(conn: &Connection) -> Result<(), OcrError> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS attachment_text (
            id             INTEGER PRIMARY KEY AUTOINCREMENT,
            attachment_uid TEXT    NOT NULL UNIQUE,
            path           TEXT    NOT NULL DEFAULT '',
            content        TEXT    NOT NULL DEFAULT ''
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS attachment_text_fts USING fts5(
            content,
            content='attachment_text',
            content_rowid='id',
            tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS attachment_text_ai AFTER INSERT ON attachment_text BEGIN
            INSERT INTO attachment_text_fts(rowid, content) VALUES (new.id, new.content);
        END;
        CREATE TRIGGER IF NOT EXISTS attachment_text_ad AFTER DELETE ON attachment_text BEGIN
            INSERT INTO attachment_text_fts(attachment_text_fts, rowid, content)
            VALUES ('delete', old.id, old.content);
        END;
        CREATE TRIGGER IF NOT EXISTS attachment_text_au AFTER UPDATE ON attachment_text BEGIN
            INSERT INTO attachment_text_fts(attachment_text_fts, rowid, content)
            VALUES ('delete', old.id, old.content);
            INSERT INTO attachment_text_fts(rowid, content) VALUES (new.id, new.content);
        END;
        "#,
    )?;
    Ok(())
}

/// Insert or replace the indexed text for one attachment.
pub fn index_text(
    conn: &Connection,
    attachment_uid: &str,
    path: &str,
    text: &str,
) -> Result<(), OcrError> {
    ensure_fts(conn)?;
    conn.execute(
        "INSERT INTO attachment_text (attachment_uid, path, content) VALUES (?1, ?2, ?3) \
         ON CONFLICT(attachment_uid) DO UPDATE SET path = excluded.path, content = excluded.content",
        rusqlite::params![attachment_uid, path, text],
    )?;
    Ok(())
}

/// Extract `file_path` and index the result under `attachment_uid`.
///
/// When `engine` is `None` (no recogniser compiled in), embedded text is still
/// indexed. A PNG's embedded text is indexed even if the engine then fails or
/// times out; the summary then carries a `note` saying the image recognition
/// failed but the document text was kept. A genuine engine failure with no
/// embedded text to fall back on is returned as an [`OcrError`] rather than an
/// empty success, so the caller can show the reason. Database failures are
/// surfaced. Never panics, and never touches the note save path.
pub fn extract_and_index(
    engine: Option<Arc<dyn OcrEngine>>,
    conn: &Connection,
    attachment_uid: &str,
    file_path: &Path,
) -> Result<OcrSummary, OcrError> {
    extract_and_index_with_timeout(engine, conn, attachment_uid, file_path, DEFAULT_OCR_TIMEOUT)
}

/// [`extract_and_index`] with an explicit engine budget.
pub fn extract_and_index_with_timeout(
    engine: Option<Arc<dyn OcrEngine>>,
    conn: &Connection,
    attachment_uid: &str,
    file_path: &Path,
    timeout: Duration,
) -> Result<OcrSummary, OcrError> {
    ensure_fts(conn)?;

    let extracted = match engine {
        Some(engine) => extract_routed(engine, file_path, timeout),
        None => extract_embedded_text(file_path).map(ExtractOutcome::Text),
    };

    // A genuine engine failure is *reported*, not swallowed into an empty
    // success: a raster image that could not be recognised with nothing to fall
    // back on returns the typed error so the command layer can surface it.
    // `EngineUnavailable` stays distinct so the "models not installed" path is
    // preserved. Embedded text, when present, is kept and annotated.
    let (text, note) = match extracted {
        Ok(ExtractOutcome::Text(text)) => (text, None),
        Ok(ExtractOutcome::EmbeddedFallback { text, error }) => {
            (text, Some(engine_failure_note(&error)))
        }
        // `EngineUnavailable` (models missing) and `Engine` / `Timeout` / `Io`
        // alike are surfaced; the command layer routes the former to its
        // dedicated "models not installed" message and the rest to a generic
        // extraction error.
        Err(error) => return Err(error),
    };

    if text.trim().is_empty() {
        return Ok(OcrSummary::default());
    }

    let path_str = file_path.to_string_lossy().to_string();
    index_text(conn, attachment_uid, &path_str, &text)?;
    Ok(OcrSummary {
        chars: text.chars().count(),
        indexed: true,
        note,
    })
}

/// The explanation attached to a summary whose text was kept despite a failed
/// engine: the file's embedded text survives even though pixel recognition did
/// not run to completion.
fn engine_failure_note(error: &OcrError) -> String {
    match error {
        OcrError::Timeout(_) => "图片识别超时，已保留文档内文本".to_string(),
        _ => "图片识别失败，已保留文档内文本".to_string(),
    }
}

/// Search the attachment full-text index.
///
/// `query` uses FTS5 match syntax; callers passing raw user input should quote
/// it. Returns the best matches first.
pub fn search(conn: &Connection, query: &str, limit: usize) -> Result<Vec<OcrHit>, OcrError> {
    ensure_fts(conn)?;
    let mut stmt = conn.prepare(
        "SELECT a.attachment_uid, a.path, \
                snippet(attachment_text_fts, 0, '[', ']', '…', 12) \
         FROM attachment_text_fts \
         JOIN attachment_text a ON a.id = attachment_text_fts.rowid \
         WHERE attachment_text_fts MATCH ?1 \
         ORDER BY rank LIMIT ?2",
    )?;
    let rows = stmt.query_map(rusqlite::params![query, limit as i64], |row| {
        Ok(OcrHit {
            attachment_uid: row.get(0)?,
            path: row.get(1)?,
            snippet: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// One attachment-derived candidate for [`search_bridge`], resolved to the note
/// that owns the attachment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AttachmentHit {
    /// Note id (`attachments.node_id`) that owns the matched attachment.
    pub node_id: i64,
    /// Stable note uid.
    pub uid: String,
    /// Note title.
    pub title: String,
    /// Snippet of the attachment text around the first match, with `[` `]`
    /// markers.
    pub snippet: String,
}

/// Bridge attachment OCR text into note-level retrieval (N47).
///
/// The note search indexes `nodes_fts`/`blocks_fts`, which never contain OCR
/// text (an attachment is not a block). This function resolves OCR text the
/// other way round: it finds every live note that owns an attachment whose
/// extracted text contains **all** of `terms` (case-insensitive substring) and
/// returns one [`AttachmentHit`] per note, with a snippet around the first
/// match.
///
/// It is deliberately additive: it reads the `attachment_text` table (created
/// by [`ensure_fts`]) and joins `attachment_text.attachment_uid` →
/// `attachments.uid` → `attachments.node_id`, so a caller that owns the note
/// search engine can merge these as body-tier hits without this module reaching
/// into `search`. Results are ordered by note id and capped at `limit`.
pub fn search_bridge(
    conn: &Connection,
    terms: &[String],
    limit: usize,
) -> Result<Vec<AttachmentHit>, OcrError> {
    let terms: Vec<&str> = terms
        .iter()
        .map(String::as_str)
        .filter(|term| !term.trim().is_empty())
        .collect();
    if terms.is_empty() || limit == 0 {
        return Ok(Vec::new());
    }
    ensure_fts(conn)?;

    let mut sql = String::from(
        "SELECT a.node_id, n.uid, n.title, t.content \
         FROM attachment_text t \
         JOIN attachments a ON a.uid = t.attachment_uid \
         JOIN nodes n ON n.id = a.node_id \
         WHERE n.deleted = 0 AND n.type = 'note'",
    );
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    for term in &terms {
        values.push(rusqlite::types::Value::Text(format!(
            "%{}%",
            escape_like(term)
        )));
        sql.push_str(&format!(
            " AND t.content LIKE ?{} ESCAPE '\\'",
            values.len()
        ));
    }
    sql.push_str(" ORDER BY a.node_id");
    sql.push_str(&format!(" LIMIT {}", limit as i64));

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(values.iter()))?;
    let mut seen: HashSet<i64> = HashSet::new();
    let mut out: Vec<AttachmentHit> = Vec::new();
    while let Some(row) = rows.next()? {
        let node_id: i64 = row.get(0)?;
        let uid: String = row.get(1)?;
        let title: String = row.get(2)?;
        let content: String = row.get(3)?;
        if !seen.insert(node_id) {
            continue;
        }
        out.push(AttachmentHit {
            node_id,
            uid,
            title,
            snippet: attachment_snippet(&content, &terms),
        });
        if out.len() >= limit {
            break;
        }
    }
    Ok(out)
}

/// Escape `LIKE` wildcards so a literal `%`, `_` or `\` in a term is not a
/// pattern character.
fn escape_like(term: &str) -> String {
    let mut out = String::with_capacity(term.len());
    for ch in term.chars() {
        if matches!(ch, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Build a short `[` `]`-marked snippet around the first match of any term.
///
/// Windowed to [`SNIPPET_TARGET`] characters with [`SNIPPET_LEAD`] characters of
/// context before the match, and never splits a multi-byte character.
fn attachment_snippet(text: &str, terms: &[&str]) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.is_empty() {
        return String::new();
    }
    let lowered = flat.to_lowercase();
    let first_char = terms
        .iter()
        .filter_map(|term| lowered.find(&term.to_lowercase()))
        .min()
        .map(|byte_pos| flat[..byte_pos].chars().count())
        .unwrap_or(0);

    let total_chars = flat.chars().count();
    let lead = first_char.saturating_sub(SNIPPET_LEAD);
    let window: String = flat.chars().skip(lead).take(SNIPPET_TARGET).collect();
    let trailing = total_chars > lead + SNIPPET_TARGET;

    let lower_window = window.to_lowercase();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for term in terms {
        let needle = term.to_lowercase();
        if needle.is_empty() {
            continue;
        }
        let mut from = 0;
        while let Some(offset) = lower_window[from..].find(&needle) {
            let start = from + offset;
            let end = start + needle.len();
            if window.is_char_boundary(start) && window.is_char_boundary(end) {
                spans.push((start, end));
            }
            from = end;
        }
    }
    spans.sort_unstable_by_key(|(start, _)| *start);

    let mut out = String::new();
    if lead > 0 {
        out.push('…');
    }
    let mut cursor = 0;
    for (start, end) in spans {
        if start < cursor || !window.is_char_boundary(start) || !window.is_char_boundary(end) {
            continue;
        }
        out.push_str(&window[cursor..start]);
        out.push('[');
        out.push_str(&window[start..end]);
        out.push(']');
        cursor = end;
    }
    out.push_str(&window[cursor..]);
    if trailing {
        out.push('…');
    }
    out
}

/// Characters kept before the first match, and the total snippet width.
const SNIPPET_LEAD: usize = 40;
const SNIPPET_TARGET: usize = 160;

/// The best engine this build can supply.
///
/// With `ocr-ocrs` this is the real pixel recogniser; otherwise `None`, which
/// makes [`extract_and_index`] fall back to embedded text only.
pub fn default_engine() -> Option<Arc<dyn OcrEngine>> {
    #[cfg(feature = "ocr-ocrs")]
    {
        Some(Arc::new(ocrs_engine::OcrsEngine))
    }
    #[cfg(not(feature = "ocr-ocrs"))]
    {
        None
    }
}

/// What OCR capability this build can actually offer at runtime.
///
/// Unlike [`ocr_available`](crate::ocr_available), which only reports whether
/// the `ocr` feature is compiled in, this distinguishes a build with a real
/// pixel recogniser from one whose recogniser is present but has no model files
/// on disk. The command layer uses it to surface an actionable "models not
/// installed" error instead of silently returning an empty result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineStatus {
    /// `ocr` without `ocr-ocrs`: pixel recognition is unavailable, but PDF text
    /// layers and PNG metadata are still extracted.
    EmbeddedOnly,
    /// `ocr-ocrs` is compiled in and both model files are present.
    Ready,
    /// `ocr-ocrs` is compiled in but the model files are missing. Carries the
    /// directory that was checked (so the error can name it).
    ModelsMissing(String),
}

/// Report which OCR capability this build can offer right now.
///
/// Returns [`EngineStatus::EmbeddedOnly`] when the neural engine is not
/// compiled in, [`EngineStatus::Ready`] when `ocr-ocrs` is present and its
/// model files exist, and [`EngineStatus::ModelsMissing`] when the engine is
/// compiled in but the model files are absent from [`model_dir`].
pub fn engine_status() -> EngineStatus {
    #[cfg(feature = "ocr-ocrs")]
    {
        match models_status() {
            Ok(()) => EngineStatus::Ready,
            Err(dir) => EngineStatus::ModelsMissing(dir),
        }
    }
    #[cfg(not(feature = "ocr-ocrs"))]
    {
        EngineStatus::EmbeddedOnly
    }
}

/// Directory the `ocr-ocrs` engine reads its model files from.
#[cfg(feature = "ocr-ocrs")]
fn model_dir() -> PathBuf {
    std::env::var_os("ZNOTES_OCR_MODELS")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("models"))
}

/// Whether both `ocr-ocrs` model files are present; `Err(dir)` names the
/// directory checked when they are missing.
#[cfg(feature = "ocr-ocrs")]
fn models_status() -> Result<(), String> {
    let dir = model_dir();
    if dir.join("text-detection.onnx").exists() && dir.join("text-recognition.onnx").exists() {
        Ok(())
    } else {
        Err(dir.display().to_string())
    }
}

/* -------------------------------------------------------------------------- */
/* Engine plumbing                                                             */
/* -------------------------------------------------------------------------- */

/// Run one engine call on a worker thread, bounded by `timeout`.
///
/// A panic inside the engine closes the channel and is reported as
/// [`OcrError::Engine`], never unwound into the caller. A timed-out worker is
/// abandoned (detached) so the caller returns immediately.
fn run_engine(
    engine: Arc<dyn OcrEngine>,
    path: PathBuf,
    bytes: Vec<u8>,
    format: OcrFormat,
    timeout: Duration,
) -> Result<String, OcrError> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .name("znotes-ocr".into())
        .spawn(move || {
            let request = OcrRequest {
                path: &path,
                bytes: &bytes,
                format,
            };
            let _ = tx.send(engine.recognize(&request));
        })
        .map_err(|err| OcrError::Engine(format!("cannot start OCR worker: {err}")))?;

    match rx.recv_timeout(timeout) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => Err(OcrError::Timeout(timeout)),
        Err(RecvTimeoutError::Disconnected) => Err(OcrError::Engine(
            "OCR worker exited without a result".into(),
        )),
    }
}

/* -------------------------------------------------------------------------- */
/* Format detection                                                            */
/* -------------------------------------------------------------------------- */

const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

fn detect_format(path: &Path, bytes: &[u8]) -> OcrFormat {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "pdf" => OcrFormat::Pdf,
        "png" => OcrFormat::Png,
        "jpg" | "jpeg" => OcrFormat::Jpeg,
        "bmp" => OcrFormat::Bmp,
        "gif" => OcrFormat::Gif,
        "webp" => OcrFormat::Webp,
        "tif" | "tiff" => OcrFormat::Tiff,
        _ if bytes.starts_with(b"%PDF") => OcrFormat::Pdf,
        _ if bytes.starts_with(PNG_SIG) => OcrFormat::Png,
        _ => OcrFormat::Unknown,
    }
}

fn extension_of(path: &Path) -> String {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

/// Combine embedded and recognised text without repeating identical content.
fn merge_text(embedded: String, recognised: String) -> String {
    let embedded = embedded.trim();
    let recognised = recognised.trim();
    match (embedded.is_empty(), recognised.is_empty()) {
        (true, true) => String::new(),
        (false, true) => embedded.to_string(),
        (true, false) => recognised.to_string(),
        (false, false) if embedded == recognised => recognised.to_string(),
        (false, false) => format!("{embedded}\n{recognised}"),
    }
}

/* -------------------------------------------------------------------------- */
/* PDF text-layer extraction                                                   */
/* -------------------------------------------------------------------------- */

fn extract_pdf_text(bytes: &[u8]) -> String {
    let mut collected = String::new();
    for stream in pdf_streams(bytes) {
        let data = inflate(stream).unwrap_or_else(|| stream.to_vec());
        let text = pdf_content_text(&data);
        if !text.trim().is_empty() {
            collected.push_str(&text);
            collected.push('\n');
        }
    }
    if collected.trim().is_empty() {
        // Fallback: some minimal PDFs put text outside a `stream` block.
        collected = pdf_content_text(bytes);
    }
    collected.trim().to_string()
}

/// Slice out the bytes of every `stream ... endstream` segment.
fn pdf_streams(bytes: &[u8]) -> Vec<&[u8]> {
    let needle = b"stream";
    let mut out = Vec::new();
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            // Skip the "stream" inside "endstream".
            if i > 0 && bytes[i - 1] == b'd' {
                i += needle.len();
                continue;
            }
            let mut j = i + needle.len();
            if j < bytes.len() && bytes[j] == b'\r' {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'\n' {
                j += 1;
            }
            let start = j;
            if let Some(rel) = find_sub(&bytes[start..], b"endstream") {
                out.push(&bytes[start..start + rel]);
            }
            i = start;
        }
        i += 1;
    }
    out
}

/// Pull text strings out of a PDF content stream (`Tj`, `TJ`, `'`, `"`).
fn pdf_content_text(bytes: &[u8]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => {
                let (s, next) = read_pdf_string(bytes, i);
                i = next;
                let mut j = i;
                while j < bytes.len() && is_ws(bytes[j]) {
                    j += 1;
                }
                if op_at(bytes, j, b"Tj")
                    || op_at(bytes, j, b"TJ")
                    || op_at(bytes, j, b"'")
                    || op_at(bytes, j, b"\"")
                {
                    if !s.is_empty() {
                        parts.push(s);
                    }
                    i = j;
                }
            }
            b'[' => {
                let (s, next) = read_pdf_array_text(bytes, i);
                i = next;
                let mut j = i;
                while j < bytes.len() && is_ws(bytes[j]) {
                    j += 1;
                }
                if op_at(bytes, j, b"TJ") {
                    if !s.is_empty() {
                        parts.push(s);
                    }
                    i = j;
                }
            }
            _ => i += 1,
        }
    }
    parts.join(" ")
}

/// Read a `(...)` literal string starting at `start`, decoding escapes.
fn read_pdf_string(bytes: &[u8], start: usize) -> (String, usize) {
    let mut out = String::new();
    let mut i = start + 1;
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'\\' {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'b' => out.push('\u{8}'),
                b'f' => out.push('\u{c}'),
                b'(' => out.push('('),
                b')' => out.push(')'),
                b'\\' => out.push('\\'),
                b'\n' => {}
                b'0'..=b'7' => {
                    let mut val: u32 = 0;
                    let mut n = 0;
                    while n < 3 && i < bytes.len() && (b'0'..=b'7').contains(&bytes[i]) {
                        val = val * 8 + (bytes[i] - b'0') as u32;
                        i += 1;
                        n += 1;
                    }
                    if let Some(ch) = char::from_u32(val) {
                        out.push(ch);
                    }
                    continue;
                }
                other => out.push(other as char),
            }
            i += 1;
        } else if c == b')' {
            return (out, i + 1);
        } else {
            out.push(c as char);
            i += 1;
        }
    }
    (out, i)
}

/// Read `[ (a) 10 (b) ]` arrays, concatenating the contained strings.
fn read_pdf_array_text(bytes: &[u8], start: usize) -> (String, usize) {
    let mut parts: Vec<String> = Vec::new();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'(' => {
                let (s, next) = read_pdf_string(bytes, i);
                parts.push(s);
                i = next;
            }
            b']' => return (parts.join(" "), i + 1),
            _ => i += 1,
        }
    }
    (parts.join(" "), i)
}

/* -------------------------------------------------------------------------- */
/* PNG embedded text                                                           */
/* -------------------------------------------------------------------------- */

fn extract_png_text(bytes: &[u8]) -> String {
    if bytes.len() < PNG_SIG.len() || &bytes[..PNG_SIG.len()] != PNG_SIG {
        return String::new();
    }
    let mut out: Vec<String> = Vec::new();
    let mut i = PNG_SIG.len();
    while i + 8 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]) as usize;
        let kind = [bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]];
        let data_start = i + 8;
        let data_end = data_start + len;
        if data_end + 4 > bytes.len() {
            break;
        }
        let data = &bytes[data_start..data_end];
        match &kind {
            b"tEXt" => {
                if let Some(p) = find_nul(data) {
                    out.push(latin1(&data[p + 1..]));
                }
            }
            b"zTXt" => {
                if let Some(p) = find_nul(data) {
                    if p + 2 <= data.len() {
                        if let Some(raw) = inflate(&data[p + 2..]) {
                            out.push(latin1(&raw));
                        }
                    }
                }
            }
            b"iTXt" => {
                if let Some(text) = parse_itxt(data) {
                    out.push(text);
                }
            }
            b"IEND" => break,
            _ => {}
        }
        i = data_end + 4;
    }
    out.into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Parse an `iTXt` chunk body: `keyword\0 compflag compmethod langtag\0 translated\0 text`.
fn parse_itxt(data: &[u8]) -> Option<String> {
    let p = find_nul(data)?;
    let rest = &data[p + 1..];
    if rest.len() < 2 {
        return None;
    }
    let compressed = rest[0] == 1;
    let after = &rest[2..];
    let q = find_nul(after)?;
    let after2 = &after[q + 1..];
    let r = find_nul(after2)?;
    let text = &after2[r + 1..];
    if compressed {
        inflate(text).map(|raw| latin1(&raw))
    } else {
        Some(String::from_utf8_lossy(text).into_owned())
    }
}

/* -------------------------------------------------------------------------- */
/* Optional heavy engine (`ocr-ocrs`)                                          */
/* -------------------------------------------------------------------------- */

#[cfg(feature = "ocr-ocrs")]
mod ocrs_engine {
    use super::{OcrEngine, OcrError, OcrRequest};

    /// Real pixel recogniser backed by the `ocrs` neural models.
    ///
    /// Model files (`text-detection.onnx`, `text-recognition.onnx`) are read
    /// from `$ZNOTES_OCR_MODELS`, falling back to `models/` relative to the
    /// process working directory. Missing models are reported as
    /// [`OcrError::EngineUnavailable`] and degrade in the pipeline; the command
    /// layer probes [`super::engine_status`] first so it can surface an
    /// actionable "models not installed" message instead of an empty result.
    pub(super) struct OcrsEngine;

    impl OcrEngine for OcrsEngine {
        fn recognize(&self, request: &OcrRequest<'_>) -> Result<String, OcrError> {
            if let Err(dir) = super::models_status() {
                return Err(OcrError::EngineUnavailable(format!(
                    "OCR model files not found in {dir}"
                )));
            }
            let dir = super::model_dir();
            let detection_path = dir.join("text-detection.onnx");
            let recognition_path = dir.join("text-recognition.onnx");

            let detection = rten::Model::load_file(&detection_path)
                .map_err(|e| OcrError::Engine(e.to_string()))?;
            let recognition = rten::Model::load_file(&recognition_path)
                .map_err(|e| OcrError::Engine(e.to_string()))?;
            let engine = ocrs::OcrEngine::new(ocrs::OcrEngineParams {
                detection_model: Some(detection),
                recognition_model: Some(recognition),
                ..Default::default()
            })
            .map_err(|e| OcrError::Engine(e.to_string()))?;

            let img = image::load_from_memory(request.bytes)
                .map_err(|e| OcrError::Engine(e.to_string()))?
                .into_rgb8();
            let source = ocrs::ImageSource::from_bytes(img.as_raw(), img.dimensions())
                .map_err(|e| OcrError::Engine(e.to_string()))?;
            let input = engine
                .prepare_input(source)
                .map_err(|e| OcrError::Engine(e.to_string()))?;
            engine
                .get_text(&input)
                .map_err(|e| OcrError::Engine(e.to_string()))
        }
    }
}

/* -------------------------------------------------------------------------- */
/* Small byte helpers                                                          */
/* -------------------------------------------------------------------------- */

fn is_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n' | b'\x0c' | 0)
}

fn op_at(bytes: &[u8], j: usize, op: &[u8]) -> bool {
    j + op.len() <= bytes.len() && &bytes[j..j + op.len()] == op
}

fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    (0..=hay.len() - needle.len()).find(|&i| &hay[i..i + needle.len()] == needle)
}

fn find_nul(data: &[u8]) -> Option<usize> {
    data.iter().position(|&b| b == 0)
}

fn latin1(data: &[u8]) -> String {
    data.iter().map(|&b| b as char).collect()
}

/// zlib-inflate `data`, returning `None` if it is not valid zlib.
fn inflate(data: &[u8]) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut decoder = flate2::read::ZlibDecoder::new(data);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).ok().map(|_| out)
}
