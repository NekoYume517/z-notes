//! Integration tests for attachment import (N16).
//!
//! Each test runs against a fresh file-backed database inside a temporary
//! vault, exactly like the tree/note tests, so WAL mode, foreign keys and the
//! real vault containment checks are exercised.
//!
//! The contract under test:
//!
//! * paste/drop bytes land in `<note dir>/assets/` next to the note;
//! * identical bytes are de-duplicated by BLAKE3 (one file on disk);
//! * the returned reference is a relative path;
//! * image / PDF / audio / video attachments are classified for inline cards;
//! * oversized files are rejected with a typed error and nothing is written.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use tempfile::tempdir;

use znotes_core::attachments::{
    content_hash, import_attachment, mime_for_file_name, normalize_note_attachments,
    note_directory, note_directory_from_titles, relative_href, slugify_component, AttachmentError,
    AttachmentKind, NormalizedAttachments, MAX_ATTACHMENT_BYTES,
};
use znotes_core::db::{self, open_db};
use znotes_core::heic::{convert_heic_to_jpeg, is_heic_file_name, jpeg_file_name};
use znotes_core::note;
use znotes_core::tree;

/* -------------------------------------------------------------------------- */
/* Fixture                                                                     */
/* -------------------------------------------------------------------------- */

struct Fixture {
    _dir: tempfile::TempDir,
    vault: PathBuf,
    conn: Connection,
}

fn fixture() -> Fixture {
    let dir = tempdir().unwrap();
    let vault = dir.path().to_path_buf();
    let conn = open_db(vault.join(".znotes").join("index.db")).unwrap();
    Fixture {
        _dir: dir,
        vault,
        conn,
    }
}

/// A small but non-empty payload; the byte content is irrelevant to the importer.
fn sample_png() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
    bytes.extend_from_slice(b"znotes-attachment-fixture");
    bytes
}

fn count_attachment_rows(conn: &Connection, note_id: i64) -> i64 {
    conn.query_row(
        "SELECT COUNT(*) FROM attachments WHERE node_id = ?1",
        [note_id],
        |row| row.get(0),
    )
    .unwrap()
}

/// Every regular file under `dir`, recursively.
fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(files_under(&path));
            } else {
                out.push(path);
            }
        }
    }
    out
}

/* -------------------------------------------------------------------------- */
/* Hashing                                                                     */
/* -------------------------------------------------------------------------- */

#[test]
fn hashes_content_with_blake3() {
    // Official BLAKE3 test vectors.
    assert_eq!(
        content_hash(b""),
        "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"
    );
    assert_eq!(
        content_hash(b"abc"),
        "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85"
    );
    // Same bytes always hash the same; different bytes do not collide here.
    assert_eq!(content_hash(b"z-notes"), content_hash(b"z-notes"));
    assert_ne!(content_hash(b"z-notes"), content_hash(b"z-note"));
}

/* -------------------------------------------------------------------------- */
/* Import and relative references                                              */
/* -------------------------------------------------------------------------- */

#[test]
fn imports_into_the_notes_sibling_assets_directory() {
    let fx = fixture();
    let folder = tree::create_node(&fx.conn, None, "folder", "Projects").unwrap();
    let note = note::create_note(&fx.conn, Some(folder.id), "Roadmap", None).unwrap();

    let dir = note_directory(&fx.conn, note.node.id, "notes").unwrap();
    assert_eq!(dir, "notes/projects");

    let bytes = sample_png();
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        &dir,
        "My Photo (1).PNG",
        &bytes,
    )
    .unwrap();

    let hash8 = &content_hash(&bytes)[..8];
    let expected_name = format!("my-photo-1-{hash8}.png");
    let expected_rel = format!("notes/projects/assets/{expected_name}");

    assert_eq!(imported.filename, expected_name);
    assert_eq!(imported.attachment.path, expected_rel);
    assert_eq!(imported.attachment.node_id, note.node.id);
    assert_eq!(imported.attachment.mime.as_deref(), Some("image/png"));
    assert_eq!(imported.attachment.size, bytes.len() as i64);
    assert_eq!(imported.kind, AttachmentKind::Image);
    assert!(!imported.deduplicated);
    // The reference is relative to the note's directory, not the vault root.
    assert_eq!(imported.href, format!("assets/{expected_name}"));
    assert!(!imported.href.starts_with('/'));

    let stored = fx.vault.join("notes").join("projects").join("assets").join(&expected_name);
    assert_eq!(fs::read(stored).unwrap(), bytes);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
}

#[test]
fn deduplicates_identical_bytes_within_one_note() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = sample_png();

    let first =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();
    let second =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();

    assert!(!first.deduplicated);
    assert!(second.deduplicated);
    assert_eq!(second.attachment.id, first.attachment.id);
    assert_eq!(second.attachment.path, first.attachment.path);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
    // Only one copy of the bytes exists on disk.
    assert_eq!(files_under(&fx.vault.join("notes").join("assets")).len(), 1);
}

#[test]
fn rematerializes_bytes_when_the_row_survives_but_the_file_is_deleted() {
    // Regression: a same-note dedupe hit must not trust the row alone. If the
    // file was deleted outside the app, re-importing identical bytes has to
    // rewrite them so the returned href points at a real file again.
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = sample_png();

    let first =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();
    let stored = fx.vault.join(&first.attachment.path);
    assert!(stored.is_file());

    // Delete only the file; the attachment row stays in the database.
    fs::remove_file(&stored).unwrap();
    assert!(!stored.exists());
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);

    let again =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();

    assert!(again.deduplicated);
    assert_eq!(again.attachment.id, first.attachment.id);
    assert_eq!(again.attachment.path, first.attachment.path);
    // The bytes are back on disk and the href resolves to them.
    assert!(stored.is_file());
    assert_eq!(fs::read(&stored).unwrap(), bytes);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
    assert_eq!(files_under(&fx.vault.join("notes").join("assets")).len(), 1);
}

#[test]
fn copies_identical_bytes_next_to_a_note_in_another_directory() {
    let fx = fixture();
    let folder_a = tree::create_node(&fx.conn, None, "folder", "A").unwrap();
    let folder_b = tree::create_node(&fx.conn, None, "folder", "B").unwrap();
    let note_a = note::create_note(&fx.conn, Some(folder_a.id), "First", None).unwrap();
    let note_b = note::create_note(&fx.conn, Some(folder_b.id), "Second", None).unwrap();
    let bytes = sample_png();

    let dir_a = note_directory(&fx.conn, note_a.node.id, "notes").unwrap();
    let dir_b = note_directory(&fx.conn, note_b.node.id, "notes").unwrap();
    assert_eq!(dir_a, "notes/a");
    assert_eq!(dir_b, "notes/b");

    let first =
        import_attachment(&fx.conn, &fx.vault, note_a.node.id, &dir_a, "arch.png", &bytes).unwrap();
    let second =
        import_attachment(&fx.conn, &fx.vault, note_b.node.id, &dir_b, "arch.png", &bytes).unwrap();

    assert!(!first.deduplicated);
    // A cross-directory dedupe would produce a `../` href the editor rejects,
    // so note B gets its own copy next to it.
    assert!(!second.deduplicated);
    assert_ne!(second.attachment.path, first.attachment.path);
    assert!(second.href.starts_with("assets/"), "href: {}", second.href);
    assert!(!second.href.contains(".."), "href: {}", second.href);
    assert_eq!(count_attachment_rows(&fx.conn, note_a.node.id), 1);
    assert_eq!(count_attachment_rows(&fx.conn, note_b.node.id), 1);
    assert_eq!(files_under(&fx.vault.join("notes")).len(), 2);
}

#[test]
fn reuses_an_orphaned_file_whose_row_is_gone() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = sample_png();
    let hash = content_hash(&bytes);
    let dir = fx.vault.join("notes").join("assets");
    fs::create_dir_all(&dir).unwrap();
    let name = format!("arch-{}.png", &hash[..8]);
    fs::write(dir.join(&name), &bytes).unwrap();

    let imported =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "arch.png", &bytes).unwrap();

    assert!(imported.deduplicated);
    assert_eq!(imported.filename, name);
    assert_eq!(files_under(&fx.vault.join("notes")).len(), 1);
}

/* -------------------------------------------------------------------------- */
/* Normalization on open                                                       */
/* -------------------------------------------------------------------------- */

#[test]
fn normalizes_a_moved_notes_attachments_and_rewrites_stale_hrefs() {
    let fx = fixture();
    let folder_a = tree::create_node(&fx.conn, None, "folder", "A").unwrap();
    let folder_b = tree::create_node(&fx.conn, None, "folder", "B").unwrap();
    let note = note::create_note(&fx.conn, Some(folder_a.id), "Moved", Some("")).unwrap();
    let dir_a = note_directory(&fx.conn, note.node.id, "notes").unwrap();
    assert_eq!(dir_a, "notes/a");

    let bytes = sample_png();
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        &dir_a,
        "photo.png",
        &bytes,
    )
    .unwrap();
    let old_rel = imported.attachment.path.clone();
    assert_eq!(old_rel, format!("notes/a/assets/{}", imported.filename));

    // Move the note to folder B. Its attachment row and bytes stay under
    // notes/a, which is exactly the state a Docmost import + tree move leaves.
    tree::move_node(&fx.conn, note.node.id, Some(folder_b.id)).unwrap();
    let dir_b = note_directory(&fx.conn, note.node.id, "notes").unwrap();
    assert_eq!(dir_b, "notes/b");
    let stale_href = relative_href(&dir_b, &old_rel);
    assert_eq!(stale_href, format!("../a/assets/{}", imported.filename));
    fx.conn
        .execute(
            "UPDATE blocks SET content = ?1 WHERE node_id = ?2",
            rusqlite::params![format!("![pic]({stale_href})"), note.node.id],
        )
        .unwrap();

    let result = normalize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result.moved, 1);
    assert_eq!(result.converted, 0);
    assert_eq!(result.hrefs_updated, 1);

    // The file is copied next to the note and the row follows it. The old
    // copy is deliberately kept: another note may still reference that path.
    let expected_rel = format!("notes/b/assets/{}", imported.filename);
    let row = db::get_attachment(&fx.conn, imported.attachment.id)
        .unwrap()
        .expect("attachment row");
    assert_eq!(row.path, expected_rel);
    assert_eq!(fs::read(fx.vault.join(&expected_rel)).unwrap(), bytes);
    assert!(fx.vault.join(&old_rel).is_file());

    let content: String = fx
        .conn
        .query_row(
            "SELECT content FROM blocks WHERE node_id = ?1",
            [note.node.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(content, format!("![pic](assets/{})", imported.filename));

    // Idempotent: a second pass changes nothing, including updated_at.
    let stamp: String = fx
        .conn
        .query_row(
            "SELECT updated_at FROM nodes WHERE id = ?1",
            [note.node.id],
            |row| row.get(0),
        )
        .unwrap();
    let again = normalize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(again, NormalizedAttachments::default());
    assert_eq!(
        db::get_attachment(&fx.conn, imported.attachment.id)
            .unwrap()
            .expect("attachment row")
            .path,
        expected_rel
    );
    assert_eq!(
        fx.conn
            .query_row(
                "SELECT content FROM blocks WHERE node_id = ?1",
                [note.node.id],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
        format!("![pic](assets/{})", imported.filename)
    );
    let stamp_again: String = fx
        .conn
        .query_row(
            "SELECT updated_at FROM nodes WHERE id = ?1",
            [note.node.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stamp_again, stamp);
    assert_eq!(files_under(&fx.vault.join("notes/b/assets")).len(), 1);
}

#[test]
fn normalization_does_not_error_when_every_file_is_missing() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Gone", Some("")).unwrap();
    // A row whose file was deleted outside the app: no copy, no error.
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('att-gone', ?1, 'hash', 'image/png', 3, 'notes/assets/gone.png')",
            [note.node.id],
        )
        .unwrap();

    let result = normalize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result, NormalizedAttachments::default());
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
}

/* -------------------------------------------------------------------------- */
/* HEIC / HEIF                                                                 */
/* -------------------------------------------------------------------------- */

#[test]
fn recognises_heic_names_and_rejects_undecodable_bytes() {
    assert!(is_heic_file_name("IMG_0001.HEIC"));
    assert!(is_heic_file_name("portrait.Heif"));
    assert!(!is_heic_file_name("photo.jpg"));
    assert!(!is_heic_file_name("heic"));
    assert!(!is_heic_file_name("IMG_0001.heic.jpg"));

    assert_eq!(jpeg_file_name("IMG_0001.HEIC"), "IMG_0001.jpg");
    assert_eq!(jpeg_file_name("photo"), "photo.jpg");
    assert_eq!(jpeg_file_name(".heic"), ".heic.jpg");

    // Garbage input is reported as "cannot convert", never a panic.
    assert!(convert_heic_to_jpeg(b"").is_none());
    assert!(convert_heic_to_jpeg(b"definitely not a HEIC file").is_none());
}

#[test]
fn keeps_undecodable_heic_bytes_under_the_original_name() {
    // A failed conversion must not lose the attachment: the bytes are stored
    // with their original .heic name and MIME type.
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "HEIC", Some("")).unwrap();
    let bytes = b"not a real heic payload".to_vec();
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "IMG_0001.heic",
        &bytes,
    )
    .unwrap();
    assert!(
        imported.filename.ends_with(".heic"),
        "{}",
        imported.filename
    );
    assert_eq!(imported.attachment.mime.as_deref(), Some("image/heic"));
    assert_eq!(
        fs::read(fx.vault.join(&imported.attachment.path)).unwrap(),
        bytes
    );
}

/// Real-sample conversion check.
///
/// Point `ZNOTES_HEIC_SAMPLE` at an actual HEIC/HEIF file (never committed to
/// the repository) and run:
///
/// ```text
/// cargo test --offline -p znotes-core --test attachments -- --ignored
/// ```
#[test]
#[ignore = "requires ZNOTES_HEIC_SAMPLE to point at a real HEIC/HEIF sample"]
fn converts_a_real_heic_sample_to_jpeg() {
    let Ok(sample) = std::env::var("ZNOTES_HEIC_SAMPLE") else {
        eprintln!("ZNOTES_HEIC_SAMPLE is not set; skipping");
        return;
    };
    let bytes = fs::read(&sample).expect("read HEIC sample");
    let jpeg = convert_heic_to_jpeg(&bytes).expect("convert HEIC sample");
    assert!(jpeg.starts_with(&[0xFF, 0xD8]), "not a JPEG: {jpeg:?}");
    assert!(jpeg.len() > 2);
}

/* -------------------------------------------------------------------------- */
/* Kind classification                                                         */
/* -------------------------------------------------------------------------- */

#[test]
fn classifies_images_pdfs_audio_and_video() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Media", None).unwrap();

    let cases = [
        ("pixel.png", AttachmentKind::Image),
        ("paper.pdf", AttachmentKind::Pdf),
        ("voice.mp3", AttachmentKind::Audio),
        ("clip.mp4", AttachmentKind::Video),
        ("bundle.zip", AttachmentKind::File),
    ];
    for (index, (name, expected)) in cases.iter().enumerate() {
        // Distinct payloads so each one is a fresh file.
        let bytes = format!("payload-{index}").into_bytes();
        let imported =
            import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", name, &bytes).unwrap();
        assert_eq!(imported.kind, *expected, "kind for {name}");
        assert_eq!(
            AttachmentKind::from_mime(imported.attachment.mime.as_deref()),
            *expected
        );
    }

    assert_eq!(
        mime_for_file_name("clip.MP4"),
        Some("video/mp4"),
        "extensions are case-insensitive"
    );
    assert_eq!(mime_for_file_name("mystery.xyz"), None);
    assert_eq!(
        AttachmentKind::from_mime(Some("application/pdf")),
        AttachmentKind::Pdf
    );
    assert_eq!(
        AttachmentKind::from_mime(Some("audio/ogg")),
        AttachmentKind::Audio
    );
    assert_eq!(
        AttachmentKind::from_mime(Some("video/webm")),
        AttachmentKind::Video
    );
    assert_eq!(AttachmentKind::from_mime(None), AttachmentKind::File);
}

/* -------------------------------------------------------------------------- */
/* Names                                                                       */
/* -------------------------------------------------------------------------- */

#[test]
fn slugifies_names_and_strips_paths() {
    assert_eq!(slugify_component("My Photo (1)"), "my-photo-1");
    assert_eq!(slugify_component("架构 图"), "架构-图");
    assert_eq!(slugify_component("!!!"), "file");
    assert_eq!(slugify_component("CON"), "_con");
    assert!(slugify_component(&"a".repeat(200)).chars().count() <= 48);

    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Names", None).unwrap();
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "../../evil.png",
        b"not really a png",
    )
    .unwrap();
    assert!(imported.filename.starts_with("evil-"));
    assert!(imported.attachment.path.starts_with("notes/assets/"));
    // Nothing may be written outside the vault's notes directory.
    assert!(!fx.vault.parent().unwrap().join("evil.png").exists());
}

#[test]
fn rejects_an_empty_file_name() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Names", None).unwrap();
    let error =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "   ", b"x").unwrap_err();
    assert!(matches!(error, AttachmentError::InvalidName(_)));
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 0);
}

/* -------------------------------------------------------------------------- */
/* Limits and safety                                                           */
/* -------------------------------------------------------------------------- */

#[test]
fn rejects_oversized_files_without_writing_anything() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Big", None).unwrap();
    let bytes = vec![0u8; MAX_ATTACHMENT_BYTES as usize + 1];

    let error =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "huge.bin", &bytes)
            .unwrap_err();
    match error {
        AttachmentError::TooLarge { size, max } => {
            assert_eq!(size, MAX_ATTACHMENT_BYTES + 1);
            assert_eq!(max, MAX_ATTACHMENT_BYTES);
        }
        other => panic!("expected TooLarge, got {other:?}"),
    }
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 0);
    assert!(!fx.vault.join("notes").join("assets").exists());
}

#[test]
fn rejects_traversal_in_the_note_directory() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Safe", None).unwrap();
    let error =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "../outside", "x.png", b"bytes")
            .unwrap_err();
    assert!(matches!(error, AttachmentError::PathEscape(_)));
    assert!(!fx.vault.parent().unwrap().join("outside").exists());
}

#[test]
fn rejects_unknown_notes() {
    let fx = fixture();
    let error = import_attachment(&fx.conn, &fx.vault, 424242, "notes", "x.png", b"bytes")
        .unwrap_err();
    assert!(matches!(error, AttachmentError::NoteNotFound(424242)));
}

/* -------------------------------------------------------------------------- */
/* Directory and relative-path helpers                                         */
/* -------------------------------------------------------------------------- */

#[test]
fn computes_the_notes_directory_from_the_tree() {
    let fx = fixture();
    let root = note::create_note(&fx.conn, None, "Root Note", None).unwrap();
    let a = tree::create_node(&fx.conn, None, "folder", "A").unwrap();
    let b = tree::create_node(&fx.conn, Some(a.id), "folder", "B").unwrap();
    let child = note::create_note(&fx.conn, Some(b.id), "Child", None).unwrap();

    assert_eq!(note_directory(&fx.conn, root.node.id, "notes").unwrap(), "notes");
    assert_eq!(note_directory(&fx.conn, child.node.id, "notes").unwrap(), "notes/a/b");
}

#[test]
fn directory_rule_is_a_pure_function_of_ancestor_titles() {
    // The rule the command layer exposes as `noteDir`: root-first ancestor
    // titles, slugged, under the configured notes directory.
    assert_eq!(note_directory_from_titles("notes", &[]), "notes");
    assert_eq!(
        note_directory_from_titles("notes", &["My Project (1)", "周报 第3周"]),
        "notes/my-project-1/周报-第3周"
    );
    // A non-default notes directory is honoured and normalized.
    assert_eq!(
        note_directory_from_titles("vault\\notes\\", &["A"]),
        "vault/notes/a"
    );
    // Empty notes_dir means the vault root itself.
    assert_eq!(note_directory_from_titles("", &["A"]), "a");
}

#[test]
fn database_lookup_and_the_pure_rule_agree() {
    // This is the N48 contract: the directory the editor is told (`noteDir`)
    // is exactly the directory the importer wrote the bytes into.
    let fx = fixture();
    let a = tree::create_node(&fx.conn, None, "folder", "My Project (1)").unwrap();
    let b = tree::create_node(&fx.conn, Some(a.id), "folder", "周报 第3周").unwrap();
    let nested = note::create_note(&fx.conn, Some(b.id), "Child", None).unwrap();
    let root = note::create_note(&fx.conn, None, "Root", None).unwrap();

    let from_db = note_directory(&fx.conn, nested.node.id, "notes").unwrap();
    let from_rule =
        note_directory_from_titles("notes", &["My Project (1)", "周报 第3周"]);
    assert_eq!(from_db, from_rule);
    assert_eq!(from_db, "notes/my-project-1/周报-第3周");

    let root_dir = note_directory(&fx.conn, root.node.id, "notes").unwrap();
    assert_eq!(root_dir, note_directory_from_titles("notes", &[]));

    // The imported file lands under exactly that directory.
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        nested.node.id,
        &from_db,
        "diagram.png",
        b"payload",
    )
    .unwrap();
    assert!(imported
        .attachment
        .path
        .starts_with("notes/my-project-1/周报-第3周/assets/"));
    assert!(fx
        .vault
        .join("notes/my-project-1/周报-第3周/assets")
        .join(&imported.filename)
        .is_file());
}

#[test]
fn deleted_or_unknown_notes_have_no_directory() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Gone", None).unwrap();
    let id = note.node.id;

    assert!(matches!(
        note_directory(&fx.conn, 424242, "notes"),
        Err(AttachmentError::NoteNotFound(424242))
    ));

    // Soft-deleting the note removes it from the directory lookup.
    fx.conn
        .execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [id])
        .unwrap();
    assert!(matches!(
        note_directory(&fx.conn, id, "notes"),
        Err(AttachmentError::NoteNotFound(_))
    ));
}

#[test]
fn export_and_attachment_directories_share_the_title_rule() {
    // Export names a folder `<sort>-<slug(title)>`; the attachment directory
    // is `<notes_dir>/<slug(ancestor)>`. Both title parts come from
    // `slugify_component`, so a title maps to one path component in both
    // layouts (the sort prefix is the deliberate difference). This checks the
    // real exporter and importer rather than re-running the slug on both
    // sides.
    let fx = fixture();
    let folder = tree::create_node(&fx.conn, None, "folder", "My Project (1)").unwrap();
    let note = note::create_note(&fx.conn, Some(folder.id), "Roadmap", None).unwrap();
    let dir = note_directory(&fx.conn, note.node.id, "notes").unwrap();
    assert_eq!(dir, "notes/my-project-1");
    assert_eq!(dir, format!("notes/{}", slugify_component("My Project (1)")));

    // Unicode, punctuation and reserved names agree too. A whitespace-only
    // title is left out here: export trims frontmatter values, so it comes
    // back empty by design (it slugs to `file` on disk either way).
    for title in ["周报（第 3 周）", "a/b:c*d?e", "CON", ".."] {
        tree::create_node(&fx.conn, Some(folder.id), "folder", title).unwrap();
    }

    let work = tempfile::tempdir().unwrap();
    let dest = work.path().join("out");
    znotes_core::export::export_tree(&fx.conn, &dest, |_, _| {}).unwrap();

    // The folder directory on disk is the sort prefix plus the same slug the
    // attachment rule produced above.
    assert!(dest.join("0000-my-project-1").is_dir());
    let mut exported: Vec<String> = fs::read_dir(dest.join("0000-my-project-1"))
        .unwrap()
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    exported.sort();
    let mut expected: Vec<String> = ["周报（第 3 周）", "a/b:c*d?e", "CON", ".."]
        .iter()
        .enumerate()
        .map(|(index, title)| format!("{:04}-{}", index + 1, slugify_component(title)))
        .collect();
    expected.sort();
    assert_eq!(exported, expected);

    // Importing the same tree restores every original title, including the
    // slug-unsafe ones, from the `_index.md` frontmatter.
    let mut imported = znotes_core::db::open_db(":memory:").unwrap();
    znotes_core::import::import_tree(&mut imported, &dest, |_, _| {}).unwrap();
    let mut titles: Vec<String> = imported
        .prepare("SELECT title FROM nodes WHERE type = 'folder' AND deleted = 0")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    titles.sort();
    let mut wanted: Vec<String> = [
        "My Project (1)",
        "周报（第 3 周）",
        "a/b:c*d?e",
        "CON",
        "..",
    ]
    .iter()
    .map(|title| title.to_string())
    .collect();
    wanted.sort();
    assert_eq!(titles, wanted);
}

#[test]
fn renders_portable_relative_hrefs() {
    assert_eq!(
        relative_href("notes/projects", "notes/projects/assets/x.png"),
        "assets/x.png"
    );
    assert_eq!(
        relative_href("notes/b", "notes/a/assets/x.png"),
        "../a/assets/x.png"
    );
    assert_eq!(relative_href("", "assets/x.png"), "assets/x.png");
    assert_eq!(relative_href("notes", "notes/assets/x.png"), "assets/x.png");
}

#[test]
fn prints_attachment_metadata_for_debugging() {
    // The DB row must be readable through the generic accessor after import.
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Meta", None).unwrap();
    let imported =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "x.txt", b"hello").unwrap();
    let row = db::get_attachment(&fx.conn, imported.attachment.id)
        .unwrap()
        .expect("attachment row");
    assert_eq!(row.hash, content_hash(b"hello"));
    assert_eq!(row.path, imported.attachment.path);
}