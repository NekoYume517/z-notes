//! Optional attachment OCR (feature `ocr`).
//!
//! Extracts searchable text from image and PDF attachments and writes it into a
//! full-text index so attachments join the same search surface as notes and
//! blocks. This module is only compiled when the `ocr` Cargo feature is on; the
//! default build never pulls it (nor any OCR/decoding dependency).
//!
//! ## Scope
//!
//! The lightweight `ocr` feature ships a small, dependency-cheap extractor:
//!
//! * **PDF** — text-layer extraction. Content streams are inflated (zlib via
//!   `flate2`) and `Tj`/`TJ`/`'`/`"` text operators are parsed. This is a
//!   *minimal* implementation: it reads embedded text layers only; scanned
//!   image-only PDFs need a real engine (see below).
//! * **PNG** — embedded `tEXt`/`zTXt`/`iTXt` text chunks.
//! * Other raster images — with `ocr-ocrs` enabled, a real `ocrs` engine is
//!   used if model files are available; otherwise extraction degrades to an
//!   empty result.
//!
//! A heavier, pure-Rust neural engine (`ocrs`) is available only behind the
//! explicit `ocr-ocrs` feature, which is *not* part of `ocr`, so the default
//! and plain `ocr` builds stay light. It expects model files (`text-detection.onnx`
//! and `text-recognition.onnx`) in `$ZNOTES_OCR_MODELS` (falling back to a
//! relative `models/` directory).
//!
//! ## Degradation
//!
//! [`extract_text`] reports typed errors and never panics. [`extract_and_index`]
//! swallows extraction failures into an empty, un-indexed [`OcrSummary`] so a
//! malformed attachment can never abort a batch or crash the caller.
//!
//! ## Index layout
//!
//! Text is stored in the plain `attachment_text` table and mirrored into an
//! FTS5 table `attachment_text_fts` by triggers (external-content pattern, the
//! same shape described for `nodes`/`blocks` in `db::schema`). Search reads the
//! FTS table, so OCR text is immediately queryable.

use std::path::Path;

use rusqlite::Connection;

use crate::OcrSummary;

/// Errors raised by the OCR module.
#[derive(Debug, thiserror::Error)]
pub enum OcrError {
    /// The attachment file could not be read.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// The file type is not something this module knows how to read.
    #[error("unsupported file type: {0}")]
    Unsupported(String),
    /// The index database rejected a read or write.
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    /// A real OCR engine failed to load or run (`ocr-ocrs` only).
    #[cfg(feature = "ocr-ocrs")]
    #[error("ocr engine error: {0}")]
    Engine(String),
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

/// Extract text from an attachment at `path`.
///
/// Dispatches on the file extension and returns the recognisable text (possibly
/// empty when nothing was found). Unknown extensions yield
/// [`OcrError::Unsupported`]; IO failures yield [`OcrError::Io`]. Never panics.
pub fn extract_text(path: impl AsRef<Path>) -> Result<String, OcrError> {
    let path = path.as_ref();
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "pdf" => Ok(extract_pdf_text(&std::fs::read(path)?)),
        "png" => Ok(extract_png_text(&std::fs::read(path)?)),
        "jpg" | "jpeg" | "bmp" | "gif" | "webp" | "tif" | "tiff" => {
            #[cfg(feature = "ocr-ocrs")]
            {
                if let Ok(text) = extract_image_with_ocrs(path) {
                    if !text.trim().is_empty() {
                        return Ok(text);
                    }
                }
            }
            // No embedded-text extractor for these formats in the light build.
            Ok(String::new())
        }
        other => Err(OcrError::Unsupported(other.to_string())),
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
/// Extraction failures degrade to an empty, un-indexed summary; database
/// failures are surfaced as [`OcrError::Db`]. Never panics.
pub fn extract_and_index(
    conn: &Connection,
    attachment_uid: &str,
    file_path: &Path,
) -> Result<OcrSummary, OcrError> {
    ensure_fts(conn)?;

    let text = match extract_text(file_path) {
        Ok(text) => text,
        // Degrade: a bad attachment contributes no index entry but never aborts.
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
    const SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 8 || &bytes[..8] != SIG {
        return String::new();
    }
    let mut out: Vec<String> = Vec::new();
    let mut i = 8;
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
fn extract_image_with_ocrs(path: &Path) -> Result<String, OcrError> {
    let dir = std::env::var_os("ZNOTES_OCR_MODELS")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("models"));
    let detection_path = dir.join("text-detection.onnx");
    let recognition_path = dir.join("text-recognition.onnx");
    if !detection_path.exists() || !recognition_path.exists() {
        return Err(OcrError::Engine(format!(
            "OCR model files not found in {}",
            dir.display()
        )));
    }

    let detection =
        rten::Model::load_file(&detection_path).map_err(|e| OcrError::Engine(e.to_string()))?;
    let recognition =
        rten::Model::load_file(&recognition_path).map_err(|e| OcrError::Engine(e.to_string()))?;
    let engine = ocrs::OcrEngine::new(ocrs::OcrEngineParams {
        detection_model: Some(detection),
        recognition_model: Some(recognition),
        ..Default::default()
    })
    .map_err(|e| OcrError::Engine(e.to_string()))?;

    let img = image::open(path)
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
