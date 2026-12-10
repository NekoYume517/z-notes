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
//! Engine missing, engine error and timeout all degrade to an explicit typed
//! error from [`extract_text`], and to an empty, un-indexed [`OcrSummary`] from
//! [`extract_and_index`]. Nothing in this module panics on bad input and OCR is
//! never on the note-save path, so a broken attachment cannot block a save.
//!
//! ## Index layout
//!
//! Text is stored in `attachment_text` and mirrored into the FTS5 table
//! `attachment_text_fts` by triggers (external-content pattern, matching the
//! mirror tables described in `db::schema`). [`search`] reads the FTS table, so
//! recognised text is immediately queryable.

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
/// from the layer without invoking the engine. Raster formats always go through
/// the engine. IO failures yield [`OcrError::Io`], unknown types
/// [`OcrError::Unsupported`], and a stalled engine [`OcrError::Timeout`]. Never
/// panics.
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
    let bytes = std::fs::read(&path)?;
    let format = detect_format(&path, &bytes);

    match format {
        OcrFormat::Pdf => {
            let layer = extract_pdf_text(&bytes);
            if !layer.trim().is_empty() {
                return Ok(layer);
            }
            run_engine(engine, path, bytes, format, timeout)
        }
        OcrFormat::Png => {
            let embedded = extract_png_text(&bytes);
            let recognised = run_engine(engine, path, bytes, format, timeout)?;
            Ok(merge_text(embedded, recognised))
        }
        OcrFormat::Unknown => Err(OcrError::Unsupported(extension_of(&path))),
        // Every remaining format is a raster image: recognition is engine-only.
        _ => run_engine(engine, path, bytes, format, timeout),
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
/// indexed. Any extraction failure, including a missing engine, an engine
/// error and a timeout, degrades to an empty, un-indexed [`OcrSummary`]; only
/// database failures are surfaced. Never panics, and never touches the note
/// save path.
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
        Some(engine) => extract_text_with_timeout(engine, file_path, timeout),
        None => extract_embedded_text(file_path),
    };

    // Degrade: a bad attachment/engine contributes no index entry but never
    // aborts the caller.
    let text = match extracted {
        Ok(text) => text,
        Err(_) => return Ok(OcrSummary::default()),
    };

    if text.trim().is_empty() {
        return Ok(OcrSummary::default());
    }

    let path_str = file_path.to_string_lossy().to_string();
    index_text(conn, attachment_uid, &path_str, &text)?;
    Ok(OcrSummary {
        chars: text.chars().count(),
        indexed: true,
    })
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
    use std::path::PathBuf;

    use super::{OcrEngine, OcrError, OcrRequest};

    /// Real pixel recogniser backed by the `ocrs` neural models.
    ///
    /// Model files (`text-detection.onnx`, `text-recognition.onnx`) are read
    /// from `$ZNOTES_OCR_MODELS`, falling back to `models/` relative to the
    /// process working directory. Missing models are reported as
    /// [`OcrError::EngineUnavailable`] and degrade in the pipeline.
    pub(super) struct OcrsEngine;

    impl OcrEngine for OcrsEngine {
        fn recognize(&self, request: &OcrRequest<'_>) -> Result<String, OcrError> {
            let dir = std::env::var_os("ZNOTES_OCR_MODELS")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("models"));
            let detection_path = dir.join("text-detection.onnx");
            let recognition_path = dir.join("text-recognition.onnx");
            if !detection_path.exists() || !recognition_path.exists() {
                return Err(OcrError::EngineUnavailable(format!(
                    "OCR model files not found in {}",
                    dir.display()
                )));
            }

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
