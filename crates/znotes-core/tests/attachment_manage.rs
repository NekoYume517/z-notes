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

use rusqlite::Connection;
use tempfile::tempdir;

use znotes_core::attachments::{
    cleanup_orphans, content_hash, duplicate_groups, find_orphan_attachments, import_attachment,
    list_attachments, AttachmentFilter, AttachmentKind, UntrackedFile,
    DEFAULT_ATTACHMENT_PAGE_SIZE,
};
use znotes_core::db::open_db;
use znotes_core::note;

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
