//! Integration tests for the optional OCR module (feature `ocr`).
//!
//! The enabled module is compiled only with the feature, so a default
//! `cargo test` never references the feature-gated API; the disabled module
//! documents and exercises that gate instead.

#[cfg(feature = "ocr")]
mod with_ocr {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use tempfile::tempdir;
    use znotes_core::db::open_db;
    use znotes_core::ocr::{
        engine_status, extract_and_index, extract_and_index_with_timeout, extract_text,
        extract_text_with_timeout, index_text, search, search_bridge, EngineStatus, OcrEngine,
        OcrError, OcrRequest,
    };

    /// A 1x1 RGB PNG: the pipeline must treat it as a real raster image rather
    /// than only looking for metadata chunks.
    const TINY_PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, //
        0, 0, 0, 13, b'I', b'H', b'D', b'R', //
        0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, //
        0x1F, 0x15, 0xC4, 0x89, //
        0, 0, 0, 10, b'I', b'D', b'A', b'T', //
        0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, //
        0x0D, 0x0A, 0x2D, 0xB4, //
        0, 0, 0, 0, b'I', b'E', b'N', b'D', //
        0xAE, 0x42, 0x60, 0x82,
    ];

    struct FakeEngine {
        text: &'static str,
    }

    impl OcrEngine for FakeEngine {
        fn recognize(&self, request: &OcrRequest<'_>) -> Result<String, OcrError> {
            assert!(
                request.format.is_raster(),
                "the fake pixel engine only handles raster input, got {:?}",
                request.format
            );
            Ok(self.text.to_string())
        }
    }

    struct FailingEngine;

    impl OcrEngine for FailingEngine {
        fn recognize(&self, _request: &OcrRequest<'_>) -> Result<String, OcrError> {
            Err(OcrError::Engine("fake engine failure".into()))
        }
    }

    struct SleepyEngine(Duration);

    impl OcrEngine for SleepyEngine {
        fn recognize(&self, _request: &OcrRequest<'_>) -> Result<String, OcrError> {
            std::thread::sleep(self.0);
            Ok("too late".into())
        }
    }

    struct PanicEngine;

    impl OcrEngine for PanicEngine {
        fn recognize(&self, _request: &OcrRequest<'_>) -> Result<String, OcrError> {
            panic!("fake engine panicked");
        }
    }

    fn write_file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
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

    /// A PNG-signature buffer with one `tEXt` chunk carrying `Caption from chunk`.
    fn png_with_text(text: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&(text.len() as u32).to_be_bytes());
        out.extend_from_slice(b"tEXt");
        out.extend_from_slice(text);
        out.extend_from_slice(&[0, 0, 0, 0]); // CRC is ignored by the extractor
        out
    }

    fn open_index(dir: &Path) -> rusqlite::Connection {
        open_db(dir.join(".znotes").join("index.db")).unwrap()
    }

    /// Path 1: a recognised raster image must land in the FTS index and be
    /// found by a search.
    #[test]
    fn recognised_image_text_is_indexed_and_searchable() {
        let dir = tempdir().unwrap();
        let image = write_file(dir.path(), "scan.png", TINY_PNG);
        let conn = open_index(dir.path());
        let engine: Arc<dyn OcrEngine> = Arc::new(FakeEngine {
            text: "Invoice number 42",
        });

        let text = extract_text(engine.clone(), &image).unwrap();
        assert_eq!(text, "Invoice number 42");

        let summary = extract_and_index(Some(engine), &conn, "att-1", &image).unwrap();
        assert!(summary.indexed, "non-empty recognition must be indexed");
        assert_eq!(summary.chars, "Invoice number 42".chars().count());

        let hits = search(&conn, "Invoice", 10).unwrap();
        assert_eq!(hits.len(), 1, "expected exactly one FTS hit");
        assert_eq!(hits[0].attachment_uid, "att-1");
        assert!(
            hits[0].snippet.contains("Invoice"),
            "snippet should mark the match, got {:?}",
            hits[0].snippet
        );
    }

    /// Path 2: an engine that errors is reported (not swallowed into an empty
    /// success) when there is no embedded text to fall back on, and the database
    /// stays usable for ordinary note writes.
    #[test]
    fn engine_error_is_reported_without_blocking_saves() {
        let dir = tempdir().unwrap();
        let image = write_file(dir.path(), "scan.png", TINY_PNG);
        let conn = open_index(dir.path());
        let engine: Arc<dyn OcrEngine> = Arc::new(FailingEngine);

        let err = extract_text(engine.clone(), &image).unwrap_err();
        assert!(matches!(err, OcrError::Engine(_)), "got {err:?}");

        // No embedded text → the failure is surfaced, not degraded to empty ok.
        let err = extract_and_index(Some(engine), &conn, "att-2", &image).unwrap_err();
        assert!(matches!(err, OcrError::Engine(_)), "got {err:?}");
        assert!(search(&conn, "Invoice", 10).unwrap().is_empty());

        // OCR is off the save path: a failed pass leaves note writes working.
        conn.execute(
            "INSERT INTO nodes (uid, type, title) VALUES (?1, 'page', ?2)",
            ("n1", "Still saves"),
        )
        .unwrap();
        let count: i64 = conn
            .query_row("SELECT count(*) FROM nodes", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    /// Path 3a: a missing engine degrades to embedded text / empty result.
    #[test]
    fn missing_engine_degrades_to_empty_or_embedded_text() {
        let dir = tempdir().unwrap();
        let conn = open_index(dir.path());

        let image = write_file(dir.path(), "scan.png", TINY_PNG);
        let raster = extract_and_index(None, &conn, "att-3", &image).unwrap();
        assert!(!raster.indexed);
        assert_eq!(raster.chars, 0);

        // PDF text layers are still searchable without any engine.
        let pdf = write_file(dir.path(), "doc.pdf", &sample_pdf());
        let embedded = extract_and_index(None, &conn, "att-4", &pdf).unwrap();
        assert!(embedded.indexed);
        assert_eq!(search(&conn, "Hello", 10).unwrap().len(), 1);
    }

    /// Path 3b: a hung engine times out, both directly and through indexing.
    #[test]
    fn engine_timeout_degrades_without_hanging() {
        let dir = tempdir().unwrap();
        let image = write_file(dir.path(), "scan.png", TINY_PNG);
        let conn = open_index(dir.path());
        let engine: Arc<dyn OcrEngine> = Arc::new(SleepyEngine(Duration::from_millis(500)));
        let budget = Duration::from_millis(20);

        let started = Instant::now();
        let err = extract_text_with_timeout(engine.clone(), &image, budget).unwrap_err();
        assert!(matches!(err, OcrError::Timeout(_)), "got {err:?}");
        assert!(
            started.elapsed() < Duration::from_millis(400),
            "the pipeline must return before the engine finishes"
        );

        // A timeout with no embedded fallback is surfaced, not an empty success.
        let err = extract_and_index_with_timeout(Some(engine), &conn, "att-5", &image, budget)
            .unwrap_err();
        assert!(matches!(err, OcrError::Timeout(_)), "got {err:?}");
    }

    /// An engine that panics is contained by the worker boundary.
    #[test]
    fn engine_panic_is_contained() {
        let dir = tempdir().unwrap();
        let image = write_file(dir.path(), "scan.png", TINY_PNG);
        let engine: Arc<dyn OcrEngine> = Arc::new(PanicEngine);

        let err = extract_text(engine, &image).unwrap_err();
        assert!(matches!(err, OcrError::Engine(_)), "got {err:?}");
    }

    /// Unknown extensions are typed, not silently empty.
    #[test]
    fn unsupported_extension_returns_typed_error() {
        let dir = tempdir().unwrap();
        let path = write_file(dir.path(), "notes.xyz", b"whatever");
        let engine: Arc<dyn OcrEngine> = Arc::new(FakeEngine { text: "unused" });

        match extract_text(engine, &path) {
            Err(OcrError::Unsupported(ext)) => assert_eq!(ext, "xyz"),
            other => panic!("expected Unsupported error, got {other:?}"),
        }
    }

    /// Embedded PNG metadata is preserved alongside pixel recognition.
    #[test]
    fn png_metadata_is_merged_with_recognised_text() {
        let dir = tempdir().unwrap();
        let path = write_file(
            dir.path(),
            "pic.png",
            &png_with_text(b"Comment\0Caption from chunk"),
        );
        let engine: Arc<dyn OcrEngine> = Arc::new(FakeEngine { text: "Pixel text" });

        let text = extract_text(engine, &path).unwrap();
        assert!(text.contains("Caption from chunk"), "got {text:?}");
        assert!(text.contains("Pixel text"), "got {text:?}");
    }

    /// Re-indexing replaces previous content rather than appending it.
    #[test]
    fn indexing_replaces_previous_content() {
        let dir = tempdir().unwrap();
        let conn = open_index(dir.path());

        index_text(&conn, "att-6", "a.txt", "obsolete token").unwrap();
        index_text(&conn, "att-6", "a.txt", "fresh content").unwrap();

        assert!(
            search(&conn, "obsolete", 10).unwrap().is_empty(),
            "old content must be removed on replace"
        );
        assert_eq!(search(&conn, "fresh", 10).unwrap().len(), 1);
    }

    /// N47: a failing engine must not discard text the PNG carried itself.
    #[test]
    fn png_embedded_text_survives_engine_error() {
        let dir = tempdir().unwrap();
        let path = write_file(
            dir.path(),
            "pic.png",
            &png_with_text(b"Comment\0Caption from chunk"),
        );
        let conn = open_index(dir.path());
        let engine: Arc<dyn OcrEngine> = Arc::new(FailingEngine);

        // Direct extraction keeps the embedded chunk instead of erroring.
        let text = extract_text(engine.clone(), &path).unwrap();
        assert_eq!(text, "Caption from chunk");

        // And indexing the same file persists it so it becomes searchable, with
        // a note explaining that the image recognition failed but the embedded
        // text was kept.
        let summary = extract_and_index(Some(engine), &conn, "att-err", &path).unwrap();
        assert!(summary.indexed, "embedded text must be indexed despite the engine error");
        assert_eq!(summary.chars, "Caption from chunk".chars().count());
        assert_eq!(
            summary.note.as_deref(),
            Some("图片识别失败，已保留文档内文本"),
            "a degraded pass must explain why"
        );
        assert_eq!(search(&conn, "Caption", 10).unwrap().len(), 1);

        // A PNG with no embedded text still surfaces the engine error.
        let bare = write_file(dir.path(), "bare.png", TINY_PNG);
        let err = extract_text(Arc::new(FailingEngine), &bare).unwrap_err();
        assert!(matches!(err, OcrError::Engine(_)), "got {err:?}");
    }

    /// N47: a timed-out engine also must not discard the PNG's embedded text.
    #[test]
    fn png_embedded_text_survives_engine_timeout() {
        let dir = tempdir().unwrap();
        let path = write_file(
            dir.path(),
            "pic.png",
            &png_with_text(b"Comment\0Caption from chunk"),
        );
        let engine: Arc<dyn OcrEngine> = Arc::new(SleepyEngine(Duration::from_millis(500)));

        let text =
            extract_text_with_timeout(engine, &path, Duration::from_millis(20)).unwrap();
        assert_eq!(text, "Caption from chunk");
    }

    /// N47: the command layer distinguishes "embedded only" from "ready".
    #[test]
    fn engine_status_is_embedded_only_without_ocr_ocrs() {
        // These tests build with `ocr` but not `ocr-ocrs`, so there is no pixel
        // recogniser: the module reports embedded-only capability.
        assert_eq!(engine_status(), EngineStatus::EmbeddedOnly);
    }

    /// N47: OCR text reaches note-level retrieval through the attachment_text
    /// bridge, mapping a matching attachment to the note that owns it.
    #[test]
    fn ocr_text_is_reachable_from_note_search_via_bridge() {
        let dir = tempdir().unwrap();
        let conn = open_index(dir.path());

        // A live note (whose own title does NOT contain the query term) and one
        // attachment whose OCR text will match.
        conn.execute(
            "INSERT INTO nodes (uid, type, title) VALUES ('node-1', 'note', 'Scanned doc')",
            [],
        )
        .unwrap();
        let node_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('att-1', ?1, 'hash', 'image/png', 128, 'notes/assets/scan.png')",
            [node_id],
        )
        .unwrap();

        let image = write_file(dir.path(), "scan.png", TINY_PNG);
        let engine: Arc<dyn OcrEngine> = Arc::new(FakeEngine {
            text: "Invoice number 42",
        });
        let summary = extract_and_index(Some(engine), &conn, "att-1", &image).unwrap();
        assert!(summary.indexed);

        // The OCR text lives only in `attachment_text`, never as a block.
        let block_rows: i64 = conn
            .query_row("SELECT count(*) FROM blocks", [], |row| row.get(0))
            .unwrap();
        assert_eq!(block_rows, 0, "OCR text must not create a block");

        // Single-term bridge hit resolves to the owning note.
        let hits = search_bridge(&conn, &["Invoice".to_string()], 10).unwrap();
        assert_eq!(hits.len(), 1, "expected one bridged hit");
        assert_eq!(hits[0].node_id, node_id);
        assert_eq!(hits[0].uid, "node-1");
        assert_eq!(hits[0].title, "Scanned doc");
        assert!(
            hits[0].snippet.contains("[Invoice]"),
            "snippet should mark the match, got {:?}",
            hits[0].snippet
        );

        // Every term must appear for a multi-term bridge hit.
        let both = search_bridge(&conn, &["Invoice".into(), "42".into()], 10).unwrap();
        assert_eq!(both.len(), 1);
        let none = search_bridge(&conn, &["Invoice".into(), "absent".into()], 10).unwrap();
        assert!(none.is_empty());
    }

    /// N47 (rework): OCR text written for an attachment is reachable through the
    /// **main** `search()` entry point — not just the bridge helper — as an
    /// attachment-tier hit on the owning note, and is marked as such.
    #[test]
    fn ocr_text_is_returned_by_main_search_as_attachment_hit() {
        use znotes_core::search::{self as note_search, MatchKind as NoteMatchKind};

        let dir = tempdir().unwrap();
        let conn = open_index(dir.path());

        conn.execute(
            "INSERT INTO nodes (uid, type, title) VALUES ('node-9', 'note', 'Meeting notes')",
            [],
        )
        .unwrap();
        let node_id = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('att-9', ?1, 'h', 'image/png', 64, 'notes/assets/receipt.png')",
            [node_id],
        )
        .unwrap();

        // Write OCR text for the attachment through the real pipeline.
        let image = write_file(dir.path(), "receipt.png", TINY_PNG);
        let engine: Arc<dyn OcrEngine> = Arc::new(FakeEngine {
            text: "Receipt total 128 yuan",
        });
        let summary = extract_and_index(Some(engine), &conn, "att-9", &image).unwrap();
        assert!(summary.indexed);

        // The main search entry point finds the owning note via the OCR text.
        let page = note_search::search(&conn, "Receipt", 10, None).unwrap();
        assert_eq!(page.hits.len(), 1, "expected the OCR hit through search()");
        let hit = &page.hits[0];
        assert_eq!(hit.node_id, node_id);
        assert_eq!(
            hit.matched,
            NoteMatchKind::Attachment,
            "hit should be marked as an attachment match"
        );
        assert_eq!(hit.matched.as_str(), "attachment");
        assert!(
            hit.snippet.contains("[Receipt]"),
            "snippet should mark the match, got {:?}",
            hit.snippet
        );

        // A note with both a body hit and an OCR hit is returned once, at the
        // earlier body tier — the attachment source never duplicates it.
        conn.execute(
            "INSERT INTO blocks (uid, node_id, type, content) \
             VALUES ('blk-9', ?1, 'paragraph', 'Receipt total 128 yuan and body text')",
            [node_id],
        )
        .unwrap();
        let page = note_search::search(&conn, "Receipt", 10, None).unwrap();
        assert_eq!(page.hits.len(), 1, "the note must appear exactly once");
        assert_eq!(page.hits[0].matched, NoteMatchKind::Body);

        // A term that matches nothing yields no attachment source either.
        let miss = note_search::search(&conn, "absolutelyabsentterm", 10, None).unwrap();
        assert!(miss.hits.is_empty());
    }
}

/// Without the `ocr` feature `znotes_core::ocr` is not compiled at all (it is
/// `#[cfg(feature = "ocr")]` in `lib.rs`), so referencing the engine,
/// pipeline, index or search API here would be a compile error. This test runs
/// in the default `cargo test -p znotes-core` build and pins the availability
/// probe the command layer relies on.
#[cfg(not(feature = "ocr"))]
mod without_ocr {
    #[test]
    fn ocr_api_is_absent_without_the_feature() {
        assert!(!znotes_core::ocr_available());
    }
}
