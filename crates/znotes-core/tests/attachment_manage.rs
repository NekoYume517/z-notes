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
    attachment_usage, cleanup_orphans, content_hash, duplicate_groups, find_orphan_attachments,
    import_attachment, list_attachments, AttachmentError, AttachmentFilter, AttachmentKind,
    NoteAttachmentUsage, UntrackedFile, ATTACHMENT_USAGE_TOP_NOTES, DEFAULT_ATTACHMENT_PAGE_SIZE,
};
use znotes_core::db::open_db;
use znotes_core::export::export_tree;
use znotes_core::import::import_tree;
use znotes_core::note;
use znotes_core::vault::{Config, Vault};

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
fn dry_run_reports_without_deleting_and_real_cleanup_keeps_rows() {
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

    let stray = fx.vault.join("notes").join("assets").join("stray.bin");
    fs::write(&stray, b"stray").unwrap();

    // Rehearsal: every list is populated, nothing is removed.
    let rehearsal = cleanup_orphans(&fx.conn, &fx.vault, true).unwrap();
    assert!(rehearsal.dry_run);
    assert!(rehearsal.removed.is_empty());
    assert!(rehearsal.failed.is_empty());
    assert_eq!(rehearsal.untracked.len(), 1);
    assert_eq!(rehearsal.missing.len(), 1);
    assert!(stray.is_file(), "dry run must not delete the file");
    assert_eq!(count_rows(&fx.conn), 1);

    // Real run: the untracked file goes, the missing-file row stays.
    let cleaned = cleanup_orphans(&fx.conn, &fx.vault, false).unwrap();
    assert!(!cleaned.dry_run);
    assert_eq!(cleaned.removed, vec!["notes/assets/stray.bin".to_string()]);
    assert!(cleaned.failed.is_empty());
    assert!(!stray.exists());
    assert_eq!(cleaned.missing.len(), 1);
    assert_eq!(cleaned.missing[0].id, gone.attachment.id);
    // A row whose file is gone is reported, never deleted automatically.
    assert_eq!(count_rows(&fx.conn), 1);

    // Nothing is left to remove, but the missing row is still reported.
    let again = cleanup_orphans(&fx.conn, &fx.vault, false).unwrap();
    assert!(again.removed.is_empty());
    assert!(again.untracked.is_empty());
    assert_eq!(again.missing.len(), 1);
}

#[test]
fn export_then_import_reports_no_orphans_and_cleanup_deletes_nothing() {
    let fx = fixture();
    // The note body references a note-relative `assets/…` path, which is what
    // `import_tree` records in the attachments table.
    let source_note = note::create_note(
        &fx.conn,
        None,
        "Inbox",
        Some("![pic](assets/pic.png)"),
    )
    .unwrap();

    // Export reads the recorded path from the filesystem, so the source row
    // points at an absolute file outside the vault (N16 stores vault-relative
    // paths; both are valid attachment paths).
    let source_dir = tempdir().unwrap();
    let source_file = source_dir.path().join("pic.png");
    let payload = b"\x89PNG\r\n\x1a\nexport-bytes";
    fs::write(&source_file, payload).unwrap();
    fx.conn
        .execute(
            "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
             VALUES (?1, ?2, ?3, 'image/png', ?4, ?5)",
            params![
                "uid-export-source",
                source_note.node.id,
                content_hash(payload),
                payload.len() as i64,
                source_file.to_string_lossy().to_string()
            ],
        )
        .unwrap();

    // Exporting into the configured notes directory puts the asset at
    // `<vault>/notes/assets/pic.png`, i.e. exactly where the imported note's
    // note-relative `assets/pic.png` resolves.
    let dest = fx.vault.join("notes");
    export_tree(&fx.conn, &dest, |_, _| {}).unwrap();
    assert!(dest.join("assets").join("pic.png").is_file());

    let mut imported = open_db(fx.vault.join(".znotes").join("import.db")).unwrap();
    let stats = import_tree(&mut imported, &dest, |_, _| {}).unwrap();
    assert_eq!(stats.assets, 1, "import must register the exported asset");

    // The imported row stores `assets/pic.png` (note-relative); it must resolve
    // against the note directory, not be reported as missing/untracked.
    let stored: String = imported
        .query_row("SELECT path FROM attachments", [], |row| row.get(0))
        .unwrap();
    assert_eq!(stored, "assets/pic.png");

    let report = find_orphan_attachments(&imported, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(report.untracked.is_empty(), "untracked: {:?}", report.untracked);
    assert!(report.is_empty());

    let cleaned = cleanup_orphans(&imported, &fx.vault, false).unwrap();
    assert!(cleaned.removed.is_empty(), "cleanup deleted {:?}", cleaned.removed);
    assert!(cleaned.failed.is_empty());
    assert!(
        dest.join("assets").join("pic.png").is_file(),
        "cleanup must not delete a referenced file"
    );
}

#[test]
fn rejects_a_notes_dir_that_would_scan_the_whole_vault() {
    let fx = fixture();
    note::create_note(&fx.conn, None, "Inbox", None).unwrap();

    let mut config = Config::default();
    config.notes_dir = ".".to_string();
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
    let imported = import_attachment(
        &fx.conn,
        &fx.vault,
        note.node.id,
        "notes",
        "shot.png",
        b"case-bytes",
    )
    .unwrap();

    // Rename `assets` to `Assets`: on Windows the recorded `assets/…` path still
    // exists (case-insensitive), but the raw string keys would differ.
    let assets = fx.vault.join("notes").join("assets");
    let renamed = fx.vault.join("notes").join("Assets");
    fs::rename(&assets, &renamed).unwrap();
    assert!(fx.vault.join(&imported.attachment.path).is_file());

    let report = find_orphan_attachments(&fx.conn, &fx.vault).unwrap();
    assert!(report.missing.is_empty(), "missing: {:?}", report.missing);
    assert!(
        report.untracked.is_empty(),
        "a case-only rename must stay tracked, got {:?}",
        report.untracked
    );

    let cleaned = cleanup_orphans(&fx.conn, &fx.vault, false).unwrap();
    assert!(cleaned.removed.is_empty(), "cleanup deleted {:?}", cleaned.removed);
    assert!(renamed.join(&imported.filename).is_file());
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
    assert!(cleanup_orphans(&fx.conn, &fx.vault, false)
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
    let cleanup = cleanup_orphans(&fx.conn, &fx.vault, false);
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

    // The importer de-duplicates bytes on disk: two rows, one stored path.
    assert_eq!(second.attachment.path, first.attachment.path);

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
        group.paths,
        vec![first.attachment.path.clone()],
        "one shared stored path is still a mergeable duplicate group"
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
