//! Integration tests for attachment import (N16).
//!
//! Each test runs against a fresh file-backed database inside a temporary
//! vault, exactly like the tree/note tests, so WAL mode, foreign keys and the
//! real vault containment checks are exercised.
//!
//! The contract under test:
//!
//! * paste/drop bytes are stored in the `blobs` table and materialized into
//!   `.znotes/cache/attachments/<note_id>/assets/`;
//! * identical bytes are de-duplicated by BLAKE3 at the blob level;
//! * the returned reference is `assets/<name>`, independent of the note's
//!   logical directory;
//! * the cache is disposable: deleting it and opening the note (materialize)
//!   rebuilds every file from the database;
//! * legacy rows without a blob are backfilled from their old files;
//! * image / PDF / audio / video attachments are classified for inline cards;
//! * oversized files are rejected with a typed error and nothing is written.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use tempfile::tempdir;

use znotes_core::attachments::{
    attachment_cache_dir, attachment_usage, content_hash, import_attachment,
    import_attachment_named, materialize_note_attachments, mime_for_file_name,
    normalize_note_attachments, note_directory, note_directory_from_titles,
    read_attachment_bytes_for_path, relative_href, slugify_component, valid_stored_name,
    AttachmentError, AttachmentKind, NormalizedAttachments, MAX_ATTACHMENT_BYTES,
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

fn count_blobs(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM blobs", [], |row| row.get(0))
        .unwrap()
}

fn blob_data(conn: &Connection, hash: &str) -> Option<Vec<u8>> {
    conn.query_row("SELECT data FROM blobs WHERE hash = ?1", [hash], |row| {
        row.get(0)
    })
    .ok()
}

/// Absolute path of a note's cache `assets/` directory.
fn cache_assets(fx: &Fixture, note_id: i64) -> PathBuf {
    fx.vault
        .join(attachment_cache_dir(note_id))
        .join("assets")
}

/// Absolute cache path of one stored attachment name.
fn cache_file(fx: &Fixture, note_id: i64, name: &str) -> PathBuf {
    cache_assets(fx, note_id).join(name)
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
fn cache_directory_is_vault_relative_and_note_scoped() {
    assert_eq!(attachment_cache_dir(42), ".znotes/cache/attachments/42");
}

#[test]
fn stores_bytes_in_blobs_and_materializes_a_cache_copy() {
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

    let hash = content_hash(&bytes);
    let hash8 = &hash[..8];
    let expected_name = format!("my-photo-1-{hash8}.png");
    let expected_rel = format!(
        "{}/assets/{expected_name}",
        attachment_cache_dir(note.node.id)
    );

    assert_eq!(imported.filename, expected_name);
    assert_eq!(imported.attachment.path, expected_rel);
    assert_eq!(imported.attachment.blob_hash.as_deref(), Some(hash.as_str()));
    assert_eq!(imported.attachment.node_id, note.node.id);
    assert_eq!(imported.attachment.mime.as_deref(), Some("image/png"));
    assert_eq!(imported.attachment.size, bytes.len() as i64);
    assert_eq!(imported.kind, AttachmentKind::Image);
    assert!(!imported.deduplicated);
    // The reference is relative to the note's cache directory, not the tree.
    assert_eq!(imported.href, format!("assets/{expected_name}"));
    assert!(!imported.href.starts_with('/'));

    // The database holds the authoritative bytes exactly once…
    assert_eq!(blob_data(&fx.conn, &hash).as_deref(), Some(bytes.as_slice()));
    assert_eq!(count_blobs(&fx.conn), 1);
    // …and the cache copy exists at the recorded path.
    let stored = fx.vault.join(&imported.attachment.path);
    assert_eq!(fs::read(stored).unwrap(), bytes);
    // Nothing is written into the note's logical directory any more.
    assert!(!fx.vault.join("notes/projects/assets").exists());
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
}

#[test]
fn reads_authoritative_blob_bytes_after_cache_file_deletion() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Cache gone", None).unwrap();
    let bytes = b"binary attachment payload".to_vec();
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "report.dll",
        &bytes,
    )
    .unwrap();
    let cache = fx.vault.join(&imported.attachment.path);
    fs::remove_file(&cache).unwrap();
    assert!(!cache.exists());

    let resolved = read_attachment_bytes_for_path(&fx.conn, &fx.vault, &imported.attachment.path)
        .unwrap()
        .expect("blob-backed attachment resolves without its cache file");
    assert_eq!(resolved.bytes, bytes);
    assert_eq!(resolved.attachment.id, imported.attachment.id);
    assert_eq!(resolved.attachment.blob_hash.as_deref(), Some(resolved.hash.as_str()));
    assert_eq!(resolved.hash, content_hash(&bytes));
}

#[test]
fn falls_back_to_legacy_file_when_blob_hash_is_null() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Legacy", None).unwrap();
    let legacy_rel = "notes/assets/legacy.txt";
    let legacy_abs = fx.vault.join(legacy_rel);
    fs::create_dir_all(legacy_abs.parent().unwrap()).unwrap();
    fs::write(&legacy_abs, b"legacy bytes").unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, blob_hash, mime, size, path) \
             VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6)",
            rusqlite::params![
                "legacy-attachment",
                note.node.id,
                "legacy-old-hash",
                "text/plain",
                12,
                legacy_rel
            ],
        )
        .unwrap();

    let resolved = read_attachment_bytes_for_path(&fx.conn, &fx.vault, legacy_rel)
        .unwrap()
        .expect("legacy file fallback");
    assert_eq!(resolved.bytes, b"legacy bytes");
    assert_eq!(resolved.attachment.blob_hash, None);
    assert_eq!(resolved.hash, content_hash(b"legacy bytes"));
}

#[test]
fn returns_none_when_no_attachment_row_or_bytes_exist() {
    let fx = fixture();
    assert!(read_attachment_bytes_for_path(
        &fx.conn,
        &fx.vault,
        ".znotes/cache/attachments/99/assets/missing.txt"
    )
    .unwrap()
    .is_none());
    assert!(read_attachment_bytes_for_path(
        &fx.conn,
        &fx.vault,
        "../outside.txt"
    )
    .is_err());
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
    // One blob, one cache copy.
    assert_eq!(count_blobs(&fx.conn), 1);
    assert_eq!(files_under(&cache_assets(&fx, note.node.id)).len(), 1);
}

#[test]
fn rematerializes_bytes_when_the_row_survives_but_the_cache_file_is_deleted() {
    // A same-note dedupe hit must not trust the cache alone. If the cache file
    // was deleted, re-importing identical bytes has to rewrite it so the
    // returned href points at a real file again.
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = sample_png();

    let first =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();
    let stored = fx.vault.join(&first.attachment.path);
    assert!(stored.is_file());

    fs::remove_file(&stored).unwrap();
    assert!(!stored.exists());
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);

    let again =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();

    assert!(again.deduplicated);
    assert_eq!(again.attachment.id, first.attachment.id);
    assert_eq!(again.attachment.path, first.attachment.path);
    // The cache is back and the href resolves to it; the blob was not duplicated.
    assert!(stored.is_file());
    assert_eq!(fs::read(&stored).unwrap(), bytes);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
    assert_eq!(count_blobs(&fx.conn), 1);
}

#[test]
fn lets_two_notes_share_one_blob_with_a_cache_copy_each() {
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
    // The cache is per note, so note B gets its own copy; the payload is shared.
    assert!(!second.deduplicated);
    assert_ne!(second.attachment.path, first.attachment.path);
    assert!(second.href.starts_with("assets/"), "href: {}", second.href);
    assert!(!second.href.contains(".."), "href: {}", second.href);
    assert_eq!(count_attachment_rows(&fx.conn, note_a.node.id), 1);
    assert_eq!(count_attachment_rows(&fx.conn, note_b.node.id), 1);
    assert_eq!(count_blobs(&fx.conn), 1);
    assert!(cache_file(&fx, note_a.node.id, &first.filename).is_file());
    assert!(cache_file(&fx, note_b.node.id, &second.filename).is_file());
    // Nothing is written into the notes tree.
    assert!(!fx.vault.join("notes").join("assets").exists());
}

#[test]
fn reuses_an_orphaned_cache_file_whose_row_is_gone() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = sample_png();
    let hash = content_hash(&bytes);
    let name = format!("arch-{}.png", &hash[..8]);
    fs::create_dir_all(cache_assets(&fx, note.node.id)).unwrap();
    fs::write(cache_file(&fx, note.node.id, &name), &bytes).unwrap();

    let imported =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "arch.png", &bytes).unwrap();

    assert!(imported.deduplicated);
    assert_eq!(imported.filename, name);
    assert_eq!(files_under(&cache_assets(&fx, note.node.id)).len(), 1);
    assert_eq!(count_blobs(&fx.conn), 1);
}

/* -------------------------------------------------------------------------- */
/* Materialization on open                                                     */
/* -------------------------------------------------------------------------- */

#[test]
fn materialize_rebuilds_a_deleted_cache_file_from_the_blob() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = sample_png();
    let imported =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "diagram.png", &bytes)
            .unwrap();
    let cache = fx.vault.join(&imported.attachment.path);
    assert!(cache.is_file());

    // The whole cache directory is disposable.
    fs::remove_dir_all(fx.vault.join(attachment_cache_dir(note.node.id))).unwrap();
    assert!(!cache.exists());

    // The alias runs the same pass; rebuilding a cache file is not a "move".
    let result = normalize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result, NormalizedAttachments::default());
    assert!(cache.is_file());
    assert_eq!(fs::read(&cache).unwrap(), bytes);
    assert_eq!(count_blobs(&fx.conn), 1);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
}

#[test]
fn materialize_does_not_depend_on_the_old_note_path_after_a_move() {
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
    let cache_rel = imported.attachment.path.clone();
    assert_eq!(
        cache_rel,
        format!(
            "{}/assets/{}",
            attachment_cache_dir(note.node.id),
            imported.filename
        )
    );

    // Move the note. The cache path is keyed by note id, so the href stays
    // valid; only a stale href left over from a previous layout needs repair.
    tree::move_node(&fx.conn, note.node.id, Some(folder_b.id)).unwrap();
    let dir_b = note_directory(&fx.conn, note.node.id, "notes").unwrap();
    assert_eq!(dir_b, "notes/b");
    let stale_href = format!("../a/assets/{}", imported.filename);
    fx.conn
        .execute(
            "UPDATE blocks SET content = ?1 WHERE node_id = ?2",
            rusqlite::params![format!("![pic]({stale_href})"), note.node.id],
        )
        .unwrap();

    // Delete the cache too: the pass must rebuild it without the old notes/a file.
    fs::remove_dir_all(fx.vault.join(attachment_cache_dir(note.node.id))).unwrap();

    let result = materialize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result.moved, 0);
    assert_eq!(result.converted, 0);
    assert_eq!(result.hrefs_updated, 1);

    let row = db::get_attachment(&fx.conn, imported.attachment.id)
        .unwrap()
        .expect("attachment row");
    assert_eq!(row.path, cache_rel);
    assert_eq!(row.blob_hash.as_deref(), Some(content_hash(&bytes).as_str()));
    assert!(fx.vault.join(&cache_rel).is_file());
    // The old logical directory never receives a file.
    assert!(!fx.vault.join("notes/a/assets").exists());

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
    let again = materialize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(again, NormalizedAttachments::default());
    let stamp_again: String = fx
        .conn
        .query_row(
            "SELECT updated_at FROM nodes WHERE id = ?1",
            [note.node.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(stamp_again, stamp);
}

#[test]
fn materialize_backfills_a_legacy_row_from_its_old_file() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Legacy", Some("![pic](assets/old.png)")).unwrap();

    // Pre-migration state: bytes live in the note's old assets/ directory and
    // the row has no blob link (and an older, non-BLAKE3 hash).
    let old_dir = fx.vault.join("notes").join("assets");
    fs::create_dir_all(&old_dir).unwrap();
    let bytes = sample_png();
    fs::write(old_dir.join("old.png"), &bytes).unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('att-legacy', ?1, 'fnv1a:legacy', 'image/png', 3, 'assets/old.png')",
            [note.node.id],
        )
        .unwrap();

    let result = materialize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result.moved, 1, "the row is repointed at the cache");
    assert_eq!(result.converted, 0);
    assert_eq!(result.hrefs_updated, 0, "the href is already canonical");

    let hash = content_hash(&bytes);
    let row = fx
        .conn
        .query_row(
            "SELECT id FROM attachments WHERE uid = 'att-legacy'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map(|id| db::get_attachment(&fx.conn, id).unwrap().expect("row"))
        .unwrap();
    assert_eq!(row.blob_hash.as_deref(), Some(hash.as_str()));
    assert_eq!(row.hash, hash);
    assert_eq!(row.size, bytes.len() as i64);
    assert_eq!(
        row.path,
        format!("{}/assets/old.png", attachment_cache_dir(note.node.id))
    );
    assert_eq!(blob_data(&fx.conn, &hash).as_deref(), Some(bytes.as_slice()));
    assert!(fx.vault.join(&row.path).is_file());

    // The old file is left in place; the database is now the source of truth.
    assert!(old_dir.join("old.png").is_file());
}

#[test]
fn materialize_does_not_read_a_legacy_note_relative_path_from_the_vault_root() {
    // `assets/pic.png` is relative to the note directory. A same-named file at
    // the vault root is unrelated and must never be backfilled as its bytes.
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let root_assets = fx.vault.join("assets");
    fs::create_dir_all(&root_assets).unwrap();
    fs::write(root_assets.join("pic.png"), b"wrong-file").unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('uid-root', ?1, 'hash-root', 'image/png', 10, 'assets/pic.png')",
            [note.node.id],
        )
        .unwrap();

    let result = materialize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result, NormalizedAttachments::default());
    assert_eq!(count_blobs(&fx.conn), 0);
    let row: (Option<String>, String) = fx
        .conn
        .query_row(
            "SELECT blob_hash, path FROM attachments WHERE uid = 'uid-root'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(row.0, None);
    assert_eq!(row.1, "assets/pic.png");
}

#[test]
fn materialize_does_not_error_when_every_file_is_missing() {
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

    let result = materialize_note_attachments(&fx.conn, &fx.vault, note.node.id, "notes").unwrap();
    assert_eq!(result, NormalizedAttachments::default());
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
    assert_eq!(count_blobs(&fx.conn), 0);
}

#[test]
fn usage_counts_distinct_blobs_not_cache_files() {
    let fx = fixture();
    let note_a = note::create_note(&fx.conn, None, "A", None).unwrap();
    let note_b = note::create_note(&fx.conn, None, "B", None).unwrap();
    let bytes = sample_png();

    let first =
        import_attachment(&fx.conn, &fx.vault, note_a.node.id, "notes", "shared.png", &bytes)
            .unwrap();
    import_attachment(
        &fx.conn,
        &fx.vault,
        note_b.node.id,
        "notes",
        "shared.png",
        &bytes,
    )
    .unwrap();
    assert_eq!(count_blobs(&fx.conn), 1);

    let usage = attachment_usage(&fx.conn).unwrap();
    assert_eq!(usage.total_count, 2, "two references");
    assert_eq!(
        usage.total_bytes,
        bytes.len() as u64,
        "the shared payload is counted once"
    );
    assert_eq!(usage.kinds.len(), 1);
    assert_eq!(usage.kinds[0].kind, "image");
    assert_eq!(usage.kinds[0].bytes, bytes.len() as u64);
    assert_eq!(usage.kinds[0].count, 2);
    assert_eq!(usage.top_notes.len(), 2);
    assert!(usage
        .top_notes
        .iter()
        .all(|note| note.bytes == bytes.len() as u64 && note.count == 1));

    // Deleting the disposable cache does not change the number.
    fs::remove_dir_all(fx.vault.join(attachment_cache_dir(note_a.node.id))).unwrap();
    fs::remove_dir_all(fx.vault.join(attachment_cache_dir(note_b.node.id))).unwrap();
    let after = attachment_usage(&fx.conn).unwrap();
    assert_eq!(after.total_bytes, usage.total_bytes);
    assert!(first.attachment.blob_hash.is_some());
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
    assert!(imported
        .attachment
        .path
        .starts_with(&format!("{}/assets/", attachment_cache_dir(note.node.id))));
    // Nothing may be written outside the vault's cache directory.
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

    // The logical directory is still the contract, but bytes go to the cache.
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
        .starts_with(&format!("{}/assets/", attachment_cache_dir(nested.node.id))));
    assert!(cache_file(&fx, nested.node.id, &imported.filename).is_file());
    assert!(!fx.vault.join("notes/my-project-1/周报-第3周/assets").exists());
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
    assert_eq!(row.blob_hash.as_deref(), Some(content_hash(b"hello").as_str()));
}
/* -------------------------------------------------------------------------- */
/* Named import (attachments synced from the server)                          */
/* -------------------------------------------------------------------------- */

#[test]
fn import_named_keeps_exact_stored_name_cache_blob_and_row() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Synced", None).unwrap();
    let bytes = sample_png();
    let name = "2c421e2feecf95fa944741385015703d-a8fa54b1.jpg";

    let imported = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note.node.id,
        name,
        Some("image/jpeg"),
        &bytes,
    )
    .unwrap();

    let hash = content_hash(&bytes);
    let expected_rel = format!("{}/assets/{name}", attachment_cache_dir(note.node.id));
    assert_eq!(imported.href, format!("assets/{name}"));
    assert_eq!(imported.filename, name);
    assert_eq!(imported.kind, AttachmentKind::Image);
    assert!(!imported.deduplicated);
    assert_eq!(imported.attachment.node_id, note.node.id);
    assert_eq!(imported.attachment.path, expected_rel);
    assert_eq!(imported.attachment.hash, hash);
    assert_eq!(imported.attachment.blob_hash.as_deref(), Some(hash.as_str()));
    assert_eq!(imported.attachment.size, bytes.len() as i64);
    assert_eq!(imported.attachment.mime.as_deref(), Some("image/jpeg"));
    assert_eq!(blob_data(&fx.conn, &hash).as_deref(), Some(bytes.as_slice()));
    assert_eq!(fs::read(cache_file(&fx, note.node.id, name)).unwrap(), bytes);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);

    // No MIME from the server: fall back to the extension table.
    let fallback = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "another-00000000.png",
        None,
        b"other-bytes",
    )
    .unwrap();
    assert_eq!(fallback.attachment.mime.as_deref(), Some("image/png"));
    assert_eq!(fallback.kind, AttachmentKind::Image);
}

#[test]
fn import_named_updates_the_existing_row_for_the_same_name() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Replace", None).unwrap();
    let name = "server-abc123.pdf";
    let first = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note.node.id,
        name,
        Some("application/pdf"),
        b"first revision",
    )
    .unwrap();
    let second = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note.node.id,
        name,
        Some("application/pdf"),
        b"second revised bytes",
    )
    .unwrap();

    assert!(second.deduplicated);
    assert_eq!(second.attachment.id, first.attachment.id);
    assert_eq!(second.attachment.hash, content_hash(b"second revised bytes"));
    assert_eq!(second.attachment.size, b"second revised bytes".len() as i64);
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 1);
    assert_eq!(
        fs::read(cache_file(&fx, note.node.id, name)).unwrap(),
        b"second revised bytes"
    );
    assert_eq!(
        blob_data(&fx.conn, &content_hash(b"second revised bytes")).as_deref(),
        Some(&b"second revised bytes"[..])
    );
}

#[test]
fn import_named_rejects_unsafe_names_without_writing_files() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Unsafe", None).unwrap();
    for bad in [
        "",
        "../x.png",
        "a/b.png",
        r"a\b.png",
        "..",
        "x..png",
        "bad\u{0001}.png",
        "a:b.png",
        "a|b.png",
        " trailing.png",
        "trailing.png ",
    ] {
        let err = import_attachment_named(&fx.conn, &fx.vault, note.node.id, bad, None, b"bytes")
            .unwrap_err();
        assert!(
            matches!(err, AttachmentError::InvalidName(_)),
            "expected InvalidName for {bad:?}, got {err:?}"
        );
    }
    assert!(!valid_stored_name(""));
    assert!(!valid_stored_name("../x.png"));
    assert!(valid_stored_name("2c421e2feecf95fa944741385015703d-a8fa54b1.jpg"));
    assert!(!fx.vault.join(attachment_cache_dir(note.node.id)).exists());
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 0);
    assert_eq!(count_blobs(&fx.conn), 0);
}

#[test]
fn import_named_rejects_missing_and_deleted_notes() {
    let fx = fixture();
    let err = import_attachment_named(&fx.conn, &fx.vault, 999_999, "x.png", None, b"bytes")
        .unwrap_err();
    assert!(matches!(err, AttachmentError::NoteNotFound(999_999)));

    let note = note::create_note(&fx.conn, None, "Deleted", None).unwrap();
    tree::delete_node(&fx.conn, &fx.vault.join(".znotes").join("index.db"), note.node.id)
        .unwrap();
    let err = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "x.png",
        None,
        b"bytes",
    )
    .unwrap_err();
    assert!(matches!(err, AttachmentError::NoteNotFound(_)));
    assert_eq!(count_attachment_rows(&fx.conn, note.node.id), 0);
}

#[test]
fn import_named_writes_a_per_note_cache_copy_for_each_note() {
    let fx = fixture();
    let note_a = note::create_note(&fx.conn, None, "A", None).unwrap();
    let note_b = note::create_note(&fx.conn, None, "B", None).unwrap();
    let name = "shared-00000000.png";
    let a = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note_a.node.id,
        name,
        Some("image/png"),
        b"same bytes",
    )
    .unwrap();
    let b = import_attachment_named(
        &fx.conn,
        &fx.vault,
        note_b.node.id,
        name,
        Some("image/png"),
        b"same bytes",
    )
    .unwrap();

    assert_eq!(a.attachment.path, format!(".znotes/cache/attachments/{}/assets/{name}", note_a.node.id));
    assert_eq!(b.attachment.path, format!(".znotes/cache/attachments/{}/assets/{name}", note_b.node.id));
    assert!(cache_file(&fx, note_a.node.id, name).is_file());
    assert!(cache_file(&fx, note_b.node.id, name).is_file());
    assert_eq!(count_attachment_rows(&fx.conn, note_a.node.id), 1);
    assert_eq!(count_attachment_rows(&fx.conn, note_b.node.id), 1);
    assert_eq!(count_blobs(&fx.conn), 1);
}
