//! Integration tests for the attachment manager (N19).
//!
//! Each test runs against a fresh file-backed database inside a temporary
//! vault, exactly like the attachment import tests, so the manager is exercised
//! against the real schema, the real importer and a real `assets/` directory.
//!
//! The contract under test:
//!
//! * the list exposes every contract field (`id`, `uid`, `node_id`, `filename`,
//!   `mime`, `size`, `hash`, `path`, `created_at`) and filters by note, kind and
//!   size range with offset/limit pagination;
//! * orphan detection finds rows whose file is gone and files with no row;
//! * duplicate grouping collects rows that share one content hash;
//! * a dry-run cleanup reports but deletes nothing; a real cleanup removes disk
//!   orphans while leaving the missing-file rows in the database.

use std::fs;
use std::path::PathBuf;

use rusqlite::{params, Connection};
use tempfile::tempdir;

use znotes_core::attachments::{
    attachment_cache_dir, attachment_usage, cleanup_orphans, cleanup_orphans_with, content_hash,
    duplicate_groups, find_orphan_attachments, import_attachment, list_attachments,
    AttachmentError, AttachmentFilter, AttachmentKind, CleanupOptions, NoteAttachmentUsage,
    UntrackedFile, ATTACHMENT_USAGE_TOP_NOTES, DEFAULT_ATTACHMENT_PAGE_SIZE,
};
use znotes_core::db::{self, open_db};
use znotes_core::export::export_tree;
use znotes_core::import::import_tree;
use znotes_core::vault::{Config, Vault};
use znotes_core::{note, trash, tree};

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

/// Import `name` with a payload of `size` distinct bytes, returning the row id.
fn import(fx: &Fixture, note_id: i64, name: &str, size: usize) -> i64 {
    let byte = name.as_bytes()[0];
    let bytes = vec![byte; size];
    import_attachment(&fx.conn, &fx.vault, note_id, "notes", name, &bytes)
        .unwrap()
        .attachment
        .id
}

fn count_rows(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM attachments", [], |row| row.get(0))
        .unwrap()
}

/// Insert an attachment row pointing at an absolute source file, so `export`
/// can copy its bytes. Used where the row must predate an export.
/// Detach a row from its blob and delete the blob, simulating a pre-migration
/// row whose on-disk file has gone missing. A blob-backed row is always
/// considered tracked (the cache is rebuildable), so "missing" only applies to
/// a row that has no payload in the database either.
fn make_row_file_missing(fx: &Fixture, attachment_id: i64, hash: &str) {
    fx.conn
        .execute(
            "UPDATE attachments SET blob_hash = NULL WHERE id = ?1",
            [attachment_id],
        )
        .unwrap();
    fx.conn
        .execute("DELETE FROM blobs WHERE hash = ?1", [hash])
        .unwrap();
}

fn insert_absolute_attachment(conn: &Connection, node_id: i64, source: &std::path::Path) {
    let payload = fs::read(source).unwrap();
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, ?3, 'image/png', ?4, ?5)",
        params![
            db::new_uid(),
            node_id,
            content_hash(&payload),
            payload.len() as i64,
            source.to_string_lossy().to_string()
        ],
    )
    .unwrap();
}

/* -------------------------------------------------------------------------- */
/* Listing                                                                     */
/* -------------------------------------------------------------------------- */

#[test]
fn lists_every_contract_field() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();
    let bytes = b"\x89PNG\r\n\x1a\npayload".to_vec();
    let imported =
        import_attachment(&fx.conn, &fx.vault, note.node.id, "notes", "shot.png", &bytes)
            .unwrap();

    let page = list_attachments(
        &fx.conn,
        &AttachmentFilter {
            node_id: Some(note.node.id),
            ..Default::default()
        },
    )
    .unwrap();

    assert_eq!(page.total, 1);
    assert_eq!(page.offset, 0);
    assert_eq!(page.limit, DEFAULT_ATTACHMENT_PAGE_SIZE);
    assert!(!page.has_more);
    let entry = &page.items[0];
    assert_eq!(entry.id, imported.attachment.id);
    assert_eq!(entry.uid, imported.attachment.uid);
    assert_eq!(entry.node_id, note.node.id);
    assert_eq!(entry.hash, content_hash(&bytes));
    assert_eq!(entry.mime.as_deref(), Some("image/png"));
    assert_eq!(entry.size, bytes.len() as i64);
    assert_eq!(entry.path, imported.attachment.path);
    assert!(entry.path.ends_with(&entry.filename));
    assert_eq!(entry.filename, imported.filename);
    assert!(!entry.created_at.is_empty());
}

#[test]
fn filters_by_note_kind_and_size() {
    let fx = fixture();
    let note_a = note::create_note(&fx.conn, None, "A", None).unwrap();
    let note_b = note::create_note(&fx.conn, None, "B", None).unwrap();

    // Distinct sizes 4/8/12/16/20 and one attachment of each kind family.
    let png = import(&fx, note_a.node.id, "a.png", 4);
    let pdf = import(&fx, note_a.node.id, "b.pdf", 8);
    let zip = import(&fx, note_a.node.id, "c.zip", 12);
    let mp3 = import(&fx, note_a.node.id, "d.mp3", 16);
    let mp4 = import(&fx, note_b.node.id, "e.mp4", 20);

    let ids = |filter: AttachmentFilter| -> Vec<i64> {
        list_attachments(&fx.conn, &filter)
            .unwrap()
            .items
            .into_iter()
            .map(|entry| entry.id)
            .collect()
    };

    assert_eq!(
        ids(AttachmentFilter {
            node_id: Some(note_a.node.id),
            ..Default::default()
        }),
        vec![png, pdf, zip, mp3]
    );
    assert_eq!(
        ids(AttachmentFilter {
            node_id: Some(note_b.node.id),
            ..Default::default()
        }),
        vec![mp4]
    );

    let by_kind = |kind: AttachmentKind| -> Vec<i64> {
        ids(AttachmentFilter {
            kind: Some(kind),
            ..Default::default()
        })
    };
    assert_eq!(by_kind(AttachmentKind::Image), vec![png]);
    assert_eq!(by_kind(AttachmentKind::Pdf), vec![pdf]);
    assert_eq!(by_kind(AttachmentKind::File), vec![zip]);
    assert_eq!(by_kind(AttachmentKind::Audio), vec![mp3]);
    assert_eq!(by_kind(AttachmentKind::Video), vec![mp4]);

    // Size is inclusive on both ends.
    let sized = list_attachments(
        &fx.conn,
        &AttachmentFilter {
            min_size: Some(9),
            max_size: Some(17),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        sized.items.iter().map(|entry| entry.id).collect::<Vec<_>>(),
        vec![zip, mp3]
    );
    assert_eq!(sized.total, 2);
}

#[test]
fn pages_through_the_filtered_result() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Many", None).unwrap();
    for index in 0..5 {
        import(&fx, note.node.id, &format!("file{index}.png"), 4 + index);
    }

    let page = |offset: u32, limit: u32| {
        list_attachments(
            &fx.conn,
            &AttachmentFilter {
                offset,
                limit,
                ..Default::default()
            },
        )
        .unwrap()
    };

    let first = page(0, 2);
    assert_eq!(first.total, 5);
    assert_eq!(first.items.len(), 2);
    assert!(first.has_more);
    assert_eq!(first.limit, 2);

    let second = page(2, 2);
    assert_eq!(second.total, 5);
    assert_eq!(second.items.len(), 2);
    assert!(second.has_more);

    let last = page(4, 2);
    assert_eq!(last.total, 5);
    assert_eq!(last.items.len(), 1);
    assert!(!last.has_more);

    // Pages are contiguous and ordered by id: no row is skipped or repeated.
    let all: Vec<i64> = [first, second, last]
        .iter()
        .flat_map(|page| page.items.iter().map(|entry| entry.id))
        .collect();
    let expected: Vec<i64> = list_attachments(&fx.conn, &AttachmentFilter::default())
        .unwrap()
        .items
        .iter()
        .map(|entry| entry.id)
        .collect();
    assert_eq!(all, expected);

    // An unspecified limit resolves to the default page size.
    assert_eq!(page(0, 0).limit, DEFAULT_ATTACHMENT_PAGE_SIZE);
}

/* -------------------------------------------------------------------------- */
/* Orphans                                                                     */
/* -------------------------------------------------------------------------- */

#[test]
fn finds_rows_without_files_and_files_without_rows() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    let gone = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "gone.png",
        b"gone-bytes",
    )
    .unwrap();
    fs::remove_file(fx.vault.join(&gone.attachment.path)).unwrap();
    make_row_file_missing(&fx, gone.attachment.id, &content_hash(b"gone-bytes"));

    let kept = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "kept.png",
        b"kept-bytes",
    )
    .unwrap();
    assert!(fx.vault.join(&kept.attachment.path).is_file());

    let stray_path = fx.vault.join("notes").join("assets").join("stray.bin");
    fs::create_dir_all(stray_path.parent().unwrap()).unwrap();
    fs::write(&stray_path, b"stray").unwrap();

    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();

    assert_eq!(report.missing.len(), 1);
    assert_eq!(report.missing[0].id, gone.attachment.id);
    assert_eq!(report.missing[0].path, gone.attachment.path);

    assert_eq!(
        report.untracked,
        vec![UntrackedFile {
            path: "notes/assets/stray.bin".to_string(),
            size: 5,
        }]
    );
    assert!(!report.is_empty());
    // The tracked file is neither missing nor untracked.
    assert!(report
        .missing
        .iter()
        .all(|entry| entry.id != kept.attachment.id));
    assert!(report
        .untracked
        .iter()
        .all(|file| !file.path.ends_with(&kept.filename)));

    // An empty vault/database reconciles to an empty report.
    let clean = fixture();
    note::create_note(&clean.conn, None, "Empty", None).unwrap();
    assert!(find_orphan_attachments(&clean.conn, &clean.vault)
        .unwrap()
        .is_empty());
}

#[test]
fn cleanup_is_read_only_by_default_and_forced_cleanup_keeps_rows() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    let gone = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "gone.png",
        b"gone-bytes",
    )
    .unwrap();
    fs::remove_file(fx.vault.join(&gone.attachment.path)).unwrap();
    make_row_file_missing(&fx, gone.attachment.id, &content_hash(b"gone-bytes"));

    let stray = fx.vault.join("notes").join("assets").join("stray.bin");
    fs::create_dir_all(stray.parent().unwrap()).unwrap();
    fs::write(&stray, b"stray").unwrap();

    // The default call is a suggestion list: every field is populated but the
    // disk is untouched, even though there is a real deletion candidate.
    let rehearsal = cleanup_orphans(&fx.conn, &fx.vault).unwrap();
    assert!(rehearsal.dry_run, "the default call must be a dry run");
    assert!(rehearsal.removed.is_empty());
    assert!(rehearsal.failed.is_empty());
    assert_eq!(rehearsal.untracked.len(), 1);
    assert_eq!(rehearsal.missing.len(), 1);
    assert!(stray.is_file(), "the default call must not delete the file");
    assert_eq!(count_rows(&fx.conn), 1);

    // Explicit force: the untracked file goes, the missing-file row stays.
    let cleaned = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(!cleaned.dry_run);
    assert_eq!(cleaned.removed, vec!["notes/assets/stray.bin".to_string()]);
    assert!(cleaned.failed.is_empty());
    assert!(!stray.exists());
    assert_eq!(cleaned.missing.len(), 1);
    assert_eq!(cleaned.missing[0].id, gone.attachment.id);
    // A row whose file is gone is reported, never deleted automatically.
    assert_eq!(count_rows(&fx.conn), 1);

    // Nothing is left to remove, but the missing row is still reported.
    let again = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(again.removed.is_empty());
    assert!(again.untracked.is_empty());
    assert_eq!(again.missing.len(), 1);
}

#[test]
fn export_then_import_reports_no_orphans_and_cleanup_deletes_nothing() {
    let fx = fixture();
    // A root-level note whose body references `assets/…` next to it.
    let source_note = note::create_note(
        &fx.conn,
        None,
        "Inbox",
        Some("![pic](assets/pic.png)"),
    )
    .unwrap();

    // Export reads the recorded path from the filesystem, so the source row
    // points at an absolute file outside the vault.
    let source_dir = tempdir().unwrap();
    let source_file = source_dir.path().join("pic.png");
    fs::write(&source_file, b"\x89PNG\r\n\x1a\nexport-bytes").unwrap();
    insert_absolute_attachment(&fx.conn, source_note.node.id, &source_file);

    // Export to an ordinary external directory: the note and its asset land
    // there as Markdown + `assets/`.
    let work = tempdir().unwrap();
    let dest = work.path().join("out");
    export_tree(&fx.conn, &dest, |_, _| {}).unwrap();
    assert!(dest.join("assets").join("pic.png").is_file());

    let mut imported = open_db(fx.vault.join(".znotes").join("import.db")).unwrap();
    let stats = import_tree(&mut imported, &dest, |_, _| {}).unwrap();
    assert_eq!(stats.assets, 1, "import must register the exported asset");

    // Import stores the bytes in `blobs` and materializes the per-note cache;
    // the exported directory is no longer referenced afterwards.
    let (stored, blob_hash, note_id): (String, Option<String>, i64) = imported
        .query_row(
            "SELECT path, blob_hash, node_id FROM attachments",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert!(blob_hash.is_some(), "import must link the blob");
    assert!(
        stored.starts_with(&format!("{}/assets/", attachment_cache_dir(note_id))),
        "row path is a cache path, got {stored}"
    );
    let blob_count: i64 = imported
        .query_row("SELECT COUNT(*) FROM blobs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(blob_count, 1);

    // No row resolves to the exported source directory any more, so nothing
    // under the live vault's notes tree is involved.
    let report = find_orphan_attachments(&imported, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(report.untracked.is_empty(), "untracked: {:?}", report.untracked);
    assert!(report.is_empty());

    let cleaned = cleanup_orphans_with(&imported, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(cleaned.removed.is_empty(), "cleanup deleted {:?}", cleaned.removed);
    assert!(cleaned.failed.is_empty());
    assert!(
        dest.join("assets").join("pic.png").is_file(),
        "the external export source is untouched"
    );
}

#[test]
fn nested_folder_export_then_import_reports_no_orphans() {
    let fx = fixture();
    let folder = tree::create_node(&fx.conn, None, "folder", "Project").unwrap();
    let nested = note::create_note(
        &fx.conn,
        Some(folder.id),
        "Nested",
        Some("![pic](assets/pic.png)"),
    )
    .unwrap();

    let source_dir = tempdir().unwrap();
    let source_file = source_dir.path().join("pic.png");
    fs::write(&source_file, b"\x89PNG\r\n\x1a\nnested-bytes").unwrap();
    insert_absolute_attachment(&fx.conn, nested.node.id, &source_file);

    // Export writes the sort-prefixed `<dest>/0000-project/` folder.
    let work = tempdir().unwrap();
    let dest = work.path().join("out");
    export_tree(&fx.conn, &dest, |_, _| {}).unwrap();
    let exported = dest.join("0000-project").join("assets").join("pic.png");
    assert!(exported.is_file(), "export puts the asset under the prefixed folder");

    let mut imported = open_db(fx.vault.join(".znotes").join("import.db")).unwrap();
    let stats = import_tree(&mut imported, &dest, |_, _| {}).unwrap();
    assert_eq!(stats.assets, 1, "import must register the nested asset");

    let (stored, note_id): (String, i64) = imported
        .query_row("SELECT path, node_id FROM attachments", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert!(
        stored.starts_with(&format!("{}/assets/", attachment_cache_dir(note_id))),
        "row path is a cache path, got {stored}"
    );
    assert!(fx.vault.join(&stored).is_file());

    let report = find_orphan_attachments(&imported, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(report.untracked.is_empty(), "untracked: {:?}", report.untracked);
    assert!(report.is_empty());

    // Even a forced cleanup removes nothing: the blob is tracked.
    let cleaned = cleanup_orphans_with(&imported, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(cleaned.removed.is_empty(), "cleanup deleted {:?}", cleaned.removed);
    assert!(cleaned.failed.is_empty());
    assert!(exported.is_file());
}

#[test]
fn legacy_note_relative_rows_still_resolve_in_exported_directories() {
    let fx = fixture();
    let folder = tree::create_node(&fx.conn, None, "folder", "Project").unwrap();
    let nested = note::create_note(&fx.conn, Some(folder.id), "Nested", None).unwrap();

    // Old import rows recorded `assets/pic.png` relative to the note file,
    // while the export wrote the note into a sort-prefixed directory.
    let file = fx
        .vault
        .join("notes")
        .join("0000-project")
        .join("assets")
        .join("pic.png");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"legacy-bytes").unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('uid-legacy', ?1, 'hash-legacy', 'image/png', 12, 'assets/pic.png')",
            params![nested.node.id],
        )
        .unwrap();

    // The row still resolves (exporter-layout candidate), so it is neither
    // missing nor its file untracked.
    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(report.untracked.is_empty(), "untracked: {:?}", report.untracked);

    let cleaned = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(cleaned.removed.is_empty(), "cleanup deleted {:?}", cleaned.removed);
    assert!(file.is_file());
}

/// N65: a legacy note-relative attachment row must keep resolving while its
/// note (and its ancestors) sit in the trash.
///
/// The row and the file both survive a soft delete, so the reconciler has to
/// reconstruct the directory the note occupied *before* the delete. Otherwise
/// the row is reported missing, its file becomes untracked, and a forced
/// cleanup deletes bytes that restoring the note still needs.
#[test]
fn soft_deleted_notes_keep_legacy_attachment_rows_tracked() {
    let fx = fixture();
    let folder = tree::create_node(&fx.conn, None, "folder", "Project").unwrap();
    let nested = note::create_note(&fx.conn, Some(folder.id), "Nested", None).unwrap();

    // Old import rows recorded `assets/pic.png` relative to the note file; the
    // importer layout puts it under `notes/project/assets/`.
    let file = fx
        .vault
        .join("notes")
        .join("project")
        .join("assets")
        .join("pic.png");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"legacy-bytes").unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('uid-trashed', ?1, 'hash-trashed', 'image/png', 12, 'assets/pic.png')",
            params![nested.node.id],
        )
        .unwrap();

    // Trash the whole folder, which soft-deletes the note and its ancestor.
    let db_path = fx.vault.join(".znotes").join("index.db");
    assert!(tree::delete_node(&fx.conn, &db_path, folder.id).unwrap());

    // The historical directory still resolves, so neither direction is a
    // orphan and a forced cleanup keeps the file.
    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(report.untracked.is_empty(), "untracked: {:?}", report.untracked);

    let cleaned = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(
        cleaned.removed.is_empty(),
        "cleanup deleted a file the trash still needs: {:?}",
        cleaned.removed
    );
    assert!(file.is_file());

    // Restoring brings the note back to the same directory, still clean.
    trash::restore_node(&fx.conn, &db_path, &folder.uid).unwrap();
    let row: String = fx
        .conn
        .query_row("SELECT path FROM attachments", [], |row| row.get(0))
        .unwrap();
    assert_eq!(row, "assets/pic.png");
    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(report.untracked.is_empty(), "untracked: {:?}", report.untracked);
    assert!(file.is_file());
}

#[test]
fn a_vault_root_copy_does_not_mask_a_missing_note_relative_file() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    // A legacy note-relative row: the file it means is `notes/assets/pic.png`,
    // and it does not exist.
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('uid-root-copy', ?1, 'hash-root-copy', 'image/png', 8, 'assets/pic.png')",
            params![note.node.id],
        )
        .unwrap();

    // A same-named copy exists only at the vault root, outside the note's
    // directory and outside the `assets/` scan scope.
    let root_copy = fx.vault.join("assets").join("pic.png");
    fs::create_dir_all(root_copy.parent().unwrap()).unwrap();
    fs::write(&root_copy, b"root-copy").unwrap();

    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert_eq!(
        report.missing.len(),
        1,
        "the note-relative file is missing; a root copy must not hide it"
    );
    assert_eq!(report.missing[0].path, "assets/pic.png");
    assert!(
        report.untracked.is_empty(),
        "the root copy is outside the scan scope: {:?}",
        report.untracked
    );

    // The root copy is not a deletion candidate either (out of scope).
    let cleaned = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(cleaned.removed.is_empty());
    assert!(root_copy.is_file());
}

#[test]
fn rejects_a_notes_dir_that_would_scan_the_whole_vault() {
    let fx = fixture();
    note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    let mut config = Config {
        notes_dir: ".".to_string(),
        ..Default::default()
    };
    Vault::open(&fx.vault).unwrap().save_config(&config).unwrap();

    let error = find_orphan_attachments(&fx.conn, &fx.vault).unwrap_err();
    assert!(
        matches!(error, AttachmentError::PathEscape(_)),
        "notes_dir='.' must be refused, got {error}"
    );

    // An absolute notes directory is refused for the same reason.
    config.notes_dir = fx.vault.join("notes").to_string_lossy().to_string();
    Vault::open(&fx.vault).unwrap().save_config(&config).unwrap();
    let error = find_orphan_attachments(&fx.conn, &fx.vault).unwrap_err();
    assert!(
        matches!(error, AttachmentError::PathEscape(_)),
        "an absolute notes_dir must be refused, got {error}"
    );

    // `..` cannot widen the scan either.
    config.notes_dir = "../outside".to_string();
    Vault::open(&fx.vault).unwrap().save_config(&config).unwrap();
    let error = find_orphan_attachments(&fx.conn, &fx.vault).unwrap_err();
    assert!(
        matches!(error, AttachmentError::PathEscape(_)),
        "a notes_dir with `..` must be refused, got {error}"
    );
}

#[cfg(windows)]
#[test]
fn tracked_matching_is_case_insensitive_on_windows() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    // A pre-migration row whose file lives in the note-dir `assets/` folder.
    let assets = fx.vault.join("notes").join("assets");
    fs::create_dir_all(&assets).unwrap();
    fs::write(assets.join("shot.png"), b"case-bytes").unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('uid-case', ?1, 'hash-case', 'image/png', 10, 'notes/assets/shot.png')",
            params![note.node.id],
        )
        .unwrap();

    // Rename `assets` to `Assets`: on Windows the recorded `assets/…` path still
    // exists (case-insensitive), but the raw string keys would differ.
    let renamed = fx.vault.join("notes").join("Assets");
    fs::rename(&assets, &renamed).unwrap();
    assert!(fx.vault.join("notes/assets/shot.png").is_file());

    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(
        report.untracked.is_empty(),
        "a case-only rename must stay tracked, got {:?}",
        report.untracked
    );

    let cleaned = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true }).unwrap();
    assert!(cleaned.removed.is_empty(), "cleanup deleted {:?}", cleaned.removed);
    assert!(renamed.join("shot.png").is_file());
}

#[cfg(windows)]
#[test]
fn tracked_matching_folds_unicode_to_nfc_on_windows() {
    let fx = fixture();
    let note = note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    // The bytes live under a decomposed (NFD) name on disk; the row records the
    // composed (NFC) spelling.
    let assets = fx.vault.join("notes").join("assets");
    fs::create_dir_all(&assets).unwrap();
    let decomposed = "cafe\u{301}.png";
    fs::write(assets.join(decomposed), b"nfc-bytes").unwrap();

    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES ('uid-nfc', ?1, 'hash-nfc', 'image/png', 9, 'notes/assets/café.png')",
            params![note.node.id],
        )
        .unwrap();

    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(
        report.untracked.is_empty(),
        "NFC/NFD spellings must fold to one tracked file, got {:?}",
        report.untracked
    );
    assert!(cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true })
        .unwrap()
        .removed
        .is_empty());
    assert!(assets.join(decomposed).is_file());
}

#[cfg(windows)]
#[test]
fn refuses_a_notes_junction_pointing_outside_the_vault() {
    let fx = fixture();
    let outside = tempdir().unwrap();
    let outside_assets = outside.path().join("assets");
    fs::create_dir_all(&outside_assets).unwrap();
    let leak = outside_assets.join("leak.txt");
    fs::write(&leak, b"do not delete").unwrap();

    let junction = fx.vault.join("notes");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junction)
        .arg(outside.path())
        .status()
        .unwrap();
    assert!(status.success(), "mklink /J failed");

    // The scan base is now a junction outside the vault: refuse it instead of
    // walking (and later deleting) external files.
    let report = find_orphan_attachments(&fx.conn, &fx.vault);
    assert!(report.is_err(), "a junction notes dir must be refused");
    let cleanup = cleanup_orphans_with(&fx.conn, &fx.vault, CleanupOptions { force: true });
    assert!(cleanup.is_err(), "cleanup must refuse the junction");
    assert!(leak.is_file(), "the external file must survive");

    // Remove the junction (not its target) so the temp dirs can be cleaned up.
    let _ = fs::remove_dir(&junction);
}

/* -------------------------------------------------------------------------- */
/* Duplicates                                                                  */
/* -------------------------------------------------------------------------- */

#[test]
fn groups_rows_that_share_one_content_hash() {
    let fx = fixture();
    let note_a = note::create_note(&fx.conn, None, "A", None).unwrap();
    let note_b = note::create_note(&fx.conn, None, "B", None).unwrap();
    let note_c = note::create_note(&fx.conn, None, "C", None).unwrap();

    let bytes = b"shared-payload".to_vec();
    let first = import_attachment(
        &fx.conn,
        &fx.vault,
        note_a.node.id,
        "notes",
        "shared.png",
        &bytes,
    )
    .unwrap();
    let second = import_attachment(
        &fx.conn,
        &fx.vault,
        note_b.node.id,
        "notes",
        "shared.png",
        &bytes,
    )
    .unwrap();
    // Different content must not join the group.
    import_attachment(
        &fx.conn,
        &fx.vault,
        note_c.node.id,
        "notes",
        "unique.png",
        b"other-payload",
    )
    .unwrap();

    // The blob is shared, while each note keeps its own cache copy.
    assert_ne!(second.attachment.path, first.attachment.path);
    assert_eq!(second.attachment.blob_hash, first.attachment.blob_hash);

    let groups = duplicate_groups(&fx.conn).unwrap();
    assert_eq!(groups.len(), 1);
    let group = &groups[0];
    assert_eq!(group.hash, content_hash(&bytes));
    assert_eq!(group.size, bytes.len() as i64);
    assert_eq!(
        group.attachments.iter().map(|row| row.id).collect::<Vec<_>>(),
        vec![first.attachment.id, second.attachment.id]
    );
    assert_eq!(
        group.paths.len(),
        2,
        "one blob, two per-note cache paths: {:?}",
        group.paths
    );

    // A vault with no repeated content has no duplicate groups.
    let fx2 = fixture();
    let note = note::create_note(&fx2.conn, None, "Solo", None).unwrap();
    import_attachment(&fx2.conn, &fx2.vault, note.node.id, "notes", "one.png", b"one")
        .unwrap();
    assert!(duplicate_groups(&fx2.conn).unwrap().is_empty());
}

/* -------------------------------------------------------------------------- */
/* Usage                                                                       */
/* -------------------------------------------------------------------------- */

#[test]
fn aggregates_bytes_by_kind_and_top_notes() {
    let fx = fixture();
    let note_a = note::create_note(&fx.conn, None, "A", None).unwrap();
    let note_b = note::create_note(&fx.conn, None, "B", None).unwrap();
    let note_c = note::create_note(&fx.conn, None, "C", None).unwrap();

    // A: image 4 + pdf 8 (two rows); B: file 12; C: video 16.
    import(&fx, note_a.node.id, "a.png", 4);
    import(&fx, note_a.node.id, "b.pdf", 8);
    import(&fx, note_b.node.id, "c.zip", 12);
    import(&fx, note_c.node.id, "d.mp4", 16);

    let usage = attachment_usage(&fx.conn).unwrap();
    assert_eq!(usage.total_count, 4);
    assert_eq!(usage.total_bytes, 40);

    let kinds: Vec<(&str, u64, u32)> = usage
        .kinds
        .iter()
        .map(|entry| (entry.kind.as_str(), entry.bytes, entry.count))
        .collect();
    assert_eq!(
        kinds,
        vec![
            ("image", 4, 1),
            ("pdf", 8, 1),
            ("video", 16, 1),
            ("file", 12, 1),
        ],
        "kinds follow image/pdf/audio/video/file order and only present kinds appear"
    );

    // Largest first; a bytes tie is broken by row count, then node id.
    let top: Vec<NoteAttachmentUsage> = usage.top_notes.clone();
    assert_eq!(
        top.iter().map(|entry| entry.node_id).collect::<Vec<_>>(),
        vec![note_c.node.id, note_a.node.id, note_b.node.id]
    );
    assert_eq!(
        top.iter().map(|entry| entry.title.as_str()).collect::<Vec<_>>(),
        vec!["C", "A", "B"]
    );
    assert_eq!(top[1].bytes, 12);
    assert_eq!(top[1].count, 2);
    assert!(usage.top_notes.len() <= ATTACHMENT_USAGE_TOP_NOTES);

    // An empty table aggregates to zero, not an error.
    let empty = fixture();
    let usage = attachment_usage(&empty.conn).unwrap();
    assert_eq!(usage.total_count, 0);
    assert_eq!(usage.total_bytes, 0);
    assert!(usage.kinds.is_empty());
    assert!(usage.top_notes.is_empty());
}
