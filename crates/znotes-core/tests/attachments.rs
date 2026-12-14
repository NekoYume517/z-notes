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
    content_hash, import_attachment, mime_for_file_name, note_directory,
    note_directory_from_titles, relative_href, slugify_component, AttachmentError, AttachmentKind,
    MAX_ATTACHMENT_BYTES,
};
use znotes_core::db::{self, open_db};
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