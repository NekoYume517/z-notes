//! Integration tests for the optional OCR module (feature `ocr`).
//!
//! The whole file is compiled out when the `ocr` feature is off, so a default
//! `cargo test` never references the feature-gated module.
#![cfg(feature = "ocr")]

use std::path::PathBuf;

use tempfile::tempdir;
use znotes_core::db::open_db;
use znotes_core::ocr::{extract_and_index, extract_text, index_text, search, OcrError};

/// Write `bytes` to `<dir>/<name>` and return the path.
fn write_file(dir: &std::path::Path, name: &str, bytes: &[u8]) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, bytes).unwrap();
    path
}

/// A minimal PDF whose content stream carries a `(Hello OCR) Tj` text operator.
fn sample_pdf() -> Vec<u8> {
    b"%PDF-1.4\n\
      1 0 obj\n\
      << /Length 44 >>\n\
      stream\n\
      BT /F1 24 Tf 72 700 Td (Hello OCR) Tj ET\n\
      endstream\n\
      endobj\n\
      %%EOF\n"
        .to_vec()
}

/// A PNG-signature buffer with a single `tEXt` chunk carrying `Hello PNG OCR`.
fn sample_png() -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let text = b"Comment\0Hello PNG OCR";
    out.extend_from_slice(&(text.len() as u32).to_be_bytes());
    out.extend_from_slice(b"tEXt");
    out.extend_from_slice(text);
    out.extend_from_slice(&[0, 0, 0, 0]); // CRC ignored by the extractor
    out
}

#[test]
fn extracts_text_from_pdf_text_layer() {
    let dir = tempdir().unwrap();
    let path = write_file(dir.path(), "doc.pdf", &sample_pdf());
    let text = extract_text(&path).unwrap();
    assert!(
        text.contains("Hello OCR"),
        "expected PDF text layer to be extracted, got {text:?}"
    );
}

#[test]
fn extracts_embedded_text_from_png() {
    let dir = tempdir().unwrap();
    let path = write_file(dir.path(), "pic.png", &sample_png());
    let text = extract_text(&path).unwrap();
    assert_eq!(text, "Hello PNG OCR");
}

#[test]
fn indexes_extracted_text_into_fts() {
    let dir = tempdir().unwrap();
    let pdf = write_file(dir.path(), "doc.pdf", &sample_pdf());
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();

    let summary = extract_and_index(&conn, "att-1", &pdf).unwrap();
    assert!(summary.indexed, "non-empty extraction should be indexed");
    assert!(summary.chars > 0);

    let hits = search(&conn, "Hello", 10).unwrap();
    assert_eq!(hits.len(), 1, "expected exactly one FTS hit");
    assert_eq!(hits[0].attachment_uid, "att-1");
    assert!(
        hits[0].snippet.contains("Hello"),
        "snippet should mark the match, got {:?}",
        hits[0].snippet
    );
}

#[test]
fn indexing_replaces_previous_content() {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();

    index_text(&conn, "att-2", "a.txt", "obsolete token").unwrap();
    index_text(&conn, "att-2", "a.txt", "fresh content").unwrap();

    assert!(
        search(&conn, "obsolete", 10).unwrap().is_empty(),
        "old content must be removed on replace"
    );
    assert_eq!(search(&conn, "fresh", 10).unwrap().len(), 1);
}

#[test]
fn extract_and_index_degrades_without_panicking() {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    let missing = dir.path().join("does-not-exist.pdf");

    let summary = extract_and_index(&conn, "att-3", &missing).unwrap();
    assert!(!summary.indexed, "missing file must not be indexed");
    assert_eq!(summary.chars, 0);
}

#[test]
fn unsupported_extension_returns_typed_error() {
    let dir = tempdir().unwrap();
    let path = write_file(dir.path(), "notes.xyz", b"whatever");

    match extract_text(&path) {
        Err(OcrError::Unsupported(ext)) => assert_eq!(ext, "xyz"),
        other => panic!("expected Unsupported error, got {other:?}"),
    }
}
