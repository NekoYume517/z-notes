//! Integration tests for autosave conflict detection and crash recovery (N14).
//!
//! These exercise the two guarantees the editor's autosave relies on:
//!
//! * a body write is rejected when the note moved on since it was read, and a
//!   successful write always advances the version stamp;
//! * draft snapshots are atomic, listable, and discarded once the content is
//!   safely saved.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier};
use std::time::Duration;

use rusqlite::Connection;
use tempfile::TempDir;
use znotes_core::recovery::{self, Draft, RecoveryError, DRAFT_FORMAT_VERSION};
use znotes_core::{db, note, tree};

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

struct Vault {
    _dir: TempDir,
    root: PathBuf,
    db_path: PathBuf,
    conn: Connection,
}

impl Vault {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let db_path = root.join(".znotes").join("index.db");
        let conn = db::open_db(&db_path).unwrap();
        Self {
            _dir: dir,
            root,
            db_path,
            conn,
        }
    }

    fn create_note(&self, title: &str, content: &str) -> i64 {
        note::create_note(&self.conn, None, title, Some(content))
            .unwrap()
            .node
            .id
    }

    fn draft_file(&self, note_id: i64) -> PathBuf {
        self.root
            .join(".znotes")
            .join("drafts")
            .join(format!("{note_id}.json"))
    }
}

fn dir_entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

fn body_of(vault: &Vault, note_id: i64) -> String {
    note::get_note(&vault.conn, note_id)
        .unwrap()
        .blocks
        .into_iter()
        .map(|block| block.content)
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn note_version(vault: &Vault, note_id: i64) -> String {
    note::get_note(&vault.conn, note_id)
        .unwrap()
        .node
        .updated_at
}

/* -------------------------------------------------------------------------- */
/* Versioned saves                                                             */
/* -------------------------------------------------------------------------- */

#[test]
fn save_body_roundtrips_and_advances_the_version() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    let before = note_version(&vault, id);

    let outcome =
        recovery::save_note_body(&vault.conn, id, "# 标题\n\n正文 **加粗**", Some(&before))
            .unwrap();

    assert!(
        outcome.version > before,
        "{} must be > {}",
        outcome.version,
        before
    );
    assert_eq!(body_of(&vault, id), "# 标题\n\n正文 **加粗**");
    assert_eq!(note_version(&vault, id), outcome.version);
    // The body is stored as one paragraph block, like create_note/import do.
    let blocks = note::get_note(&vault.conn, id).unwrap().blocks;
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0].block_type, "paragraph");
    assert_eq!(blocks[0].id, outcome.block_id);
}

#[test]
fn stale_version_is_a_conflict_and_writes_nothing() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    let stale = note_version(&vault, id);

    // Another writer (window, sync, …) saves first.
    recovery::save_note_body(&vault.conn, id, "外部修改", Some(&stale)).unwrap();
    let external = body_of(&vault, id);
    let external_version = note_version(&vault, id);

    let error = recovery::save_note_body(&vault.conn, id, "本地修改", Some(&stale)).unwrap_err();
    match error {
        RecoveryError::Conflict {
            note_id,
            expected,
            actual,
        } => {
            assert_eq!(note_id, id);
            assert_eq!(expected, stale);
            assert_eq!(actual, external_version);
        }
        other => panic!("expected a conflict, got {other:?}"),
    }

    // Nothing was overwritten.
    assert_eq!(body_of(&vault, id), external);
    assert_eq!(note_version(&vault, id), external_version);
}

#[test]
fn conflict_with_bogus_version_reports_the_current_one() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    let current = note_version(&vault, id);

    match recovery::save_note_body(&vault.conn, id, "x", Some("1999-01-01T00:00:00.000Z")) {
        Err(RecoveryError::Conflict { actual, .. }) => assert_eq!(actual, current),
        other => panic!("expected a conflict, got {other:?}"),
    }
}

#[test]
fn save_without_expected_version_is_unconditional() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    recovery::save_note_body(&vault.conn, id, "first", None).unwrap();
    recovery::save_note_body(&vault.conn, id, "second", None).unwrap();
    assert_eq!(body_of(&vault, id), "second");
}

#[test]
fn versions_are_strictly_increasing_within_the_same_millisecond() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    let mut previous = note_version(&vault, id);

    for round in 0..5 {
        let outcome =
            recovery::save_note_body(&vault.conn, id, &format!("body {round}"), Some(&previous))
                .unwrap();
        assert!(
            outcome.version > previous,
            "round {round}: {} is not greater than {previous}",
            outcome.version
        );
        previous = outcome.version;
    }
}

/* -------------------------------------------------------------------------- */
/* Cross-connection concurrency                                                */
/* -------------------------------------------------------------------------- */

#[test]
fn concurrent_saves_from_independent_connections_conflict() {
    let vault = Vault::new();
    let id = vault.create_note("并发", "初稿");
    let base = note_version(&vault, id);
    let db_path = vault.db_path.clone();

    // Two windows, each with its own connection to the same file, save the
    // note they both opened at `base`.
    let barrier = Arc::new(Barrier::new(2));
    let writers: Vec<_> = ["窗口 A", "窗口 B"]
        .into_iter()
        .map(|content| {
            let db_path = db_path.clone();
            let barrier = Arc::clone(&barrier);
            let base = base.clone();
            std::thread::spawn(move || {
                let conn = db::open_db(&db_path).unwrap();
                barrier.wait();
                recovery::save_note_body(&conn, id, content, Some(&base))
            })
        })
        .collect();

    let outcomes: Vec<_> = writers
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect();

    let mut saved = 0;
    let mut conflicted = 0;
    for outcome in &outcomes {
        match outcome {
            Ok(_) => saved += 1,
            Err(RecoveryError::Conflict {
                note_id,
                expected,
                actual,
            }) => {
                assert_eq!(*note_id, id);
                assert_eq!(expected, &base);
                assert_ne!(actual, &base);
                conflicted += 1;
            }
            // A `Sqlite`/busy error here is exactly the N14 defect: the loser
            // must be told about the conflict, not about a database failure.
            Err(other) => panic!("expected a success or a CONFLICT, got {other:?}"),
        }
    }
    assert_eq!(saved, 1, "exactly one writer wins");
    assert_eq!(conflicted, 1, "the other writer is told about the conflict");

    // The winner's body is intact; the loser overwrote nothing.
    let stored = body_of(&vault, id);
    assert!(
        stored == "窗口 A" || stored == "窗口 B",
        "unexpected body {stored:?}"
    );
    assert_eq!(
        note::get_note(&vault.conn, id).unwrap().blocks.len(),
        1,
        "a failed writer must not leave half-written blocks behind"
    );
}

#[test]
fn a_writer_blocked_by_a_live_transaction_waits_and_then_conflicts() {
    let vault = Vault::new();
    let id = vault.create_note("锁", "初稿");
    let base = note_version(&vault, id);
    let db_path = vault.db_path.clone();

    // The first writer holds the write lock with an uncommitted save.
    let mut first = db::open_db(&db_path).unwrap();
    let tx = db::begin_immediate(&mut first).unwrap();
    tx.execute(
        "UPDATE nodes SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = ?1",
        [id],
    )
    .unwrap();

    let second = {
        let db_path = db_path.clone();
        let base = base.clone();
        std::thread::spawn(move || {
            let conn = db::open_db(&db_path).unwrap();
            recovery::save_note_body(&conn, id, "后写者", Some(&base))
        })
    };

    // Let the second writer reach its transaction while the first still holds
    // the lock. A `DEFERRED` transaction read the old snapshot by now and its
    // lock upgrade fails with `SQLITE_BUSY_SNAPSHOT` the moment the commit
    // lands — an opaque `Sqlite` error. An `IMMEDIATE` transaction waits out
    // the lock and then sees the committed stamp, which is a conflict.
    std::thread::sleep(Duration::from_millis(250));
    tx.commit().unwrap();

    match second.join().unwrap() {
        Err(RecoveryError::Conflict { actual, .. }) => {
            assert_eq!(actual, "2999-01-01T00:00:00.000Z");
        }
        other => panic!("expected a CONFLICT, got {other:?}"),
    }

    // The blocked writer did not touch the note.
    assert_eq!(body_of(&vault, id), "初稿");
    assert_eq!(note_version(&vault, id), "2999-01-01T00:00:00.000Z");
}

#[test]
fn missing_or_non_note_nodes_are_not_found() {
    let vault = Vault::new();
    assert!(matches!(
        recovery::save_note_body(&vault.conn, 9_999, "x", None),
        Err(RecoveryError::NotFound(9_999))
    ));

    let folder = tree::create_node(&vault.conn, None, "folder", "文件夹").unwrap();
    assert!(matches!(
        recovery::save_note_body(&vault.conn, folder.id, "x", None),
        Err(RecoveryError::NotFound(_))
    ));
}

#[test]
fn save_refreshes_the_wiki_link_index() {
    let vault = Vault::new();
    let target = vault.create_note("Target", "目标");
    let source = vault.create_note("Source", "空的");

    recovery::save_note_body(&vault.conn, source, "see [[Target]]", None).unwrap();

    let (raw, resolved): (String, Option<i64>) = vault
        .conn
        .query_row(
            "SELECT l.target, l.dst_node_id FROM links l \
             JOIN blocks b ON b.id = l.src_block_id WHERE b.node_id = ?1",
            [source],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(raw, "Target");
    assert_eq!(resolved, Some(target));
}

/* -------------------------------------------------------------------------- */
/* Draft snapshots                                                             */
/* -------------------------------------------------------------------------- */

#[test]
fn draft_write_read_roundtrip_is_atomic() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    let draft = Draft::at(
        id,
        "2026-12-10T10:57:14.051Z",
        Some(note_version(&vault, id)),
        "第一行\n\"引用\" 与 emoji 🤖",
    );

    recovery::write_draft(&vault.root, &draft).unwrap();

    assert_eq!(
        recovery::read_draft(&vault.root, id).unwrap(),
        Some(draft.clone())
    );
    let file = vault.draft_file(id);
    assert!(file.exists());
    let text = fs::read_to_string(&file).unwrap();
    assert!(text.contains(&format!("\"version\": {DRAFT_FORMAT_VERSION}")));
    // No temp/backup debris next to the snapshot.
    assert_eq!(
        dir_entries(file.parent().unwrap()),
        vec![format!("{id}.json")]
    );
}

#[test]
fn draft_overwrites_the_previous_snapshot() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");

    recovery::write_draft(
        &vault.root,
        &Draft::at(
            id,
            "2026-12-10T10:00:00.000Z",
            None,
            "a much longer first snapshot",
        ),
    )
    .unwrap();
    recovery::write_draft(
        &vault.root,
        &Draft::at(id, "2026-12-10T10:00:05.000Z", None, "short"),
    )
    .unwrap();

    let stored = recovery::read_draft(&vault.root, id).unwrap().unwrap();
    assert_eq!(stored.content, "short");
    assert_eq!(stored.saved_at, "2026-12-10T10:00:05.000Z");
    assert_eq!(
        dir_entries(vault.draft_file(id).parent().unwrap()),
        vec![format!("{id}.json")]
    );
}

#[test]
fn discard_draft_removes_the_snapshot_and_is_idempotent() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    recovery::write_draft(&vault.root, &Draft::new(id, "unsaved", None)).unwrap();

    assert!(recovery::discard_draft(&vault.root, id).unwrap());
    assert_eq!(recovery::read_draft(&vault.root, id).unwrap(), None);
    assert!(!recovery::discard_draft(&vault.root, id).unwrap());
}

#[test]
fn invalid_note_id_is_rejected() {
    let vault = Vault::new();
    assert!(matches!(
        recovery::write_draft(&vault.root, &Draft::new(0, "x", None)),
        Err(RecoveryError::InvalidNoteId(0))
    ));
    assert!(matches!(
        recovery::read_draft(&vault.root, -3),
        Err(RecoveryError::InvalidNoteId(-3))
    ));
}

#[test]
fn drafts_do_not_touch_the_note() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "已保存");
    let before = (body_of(&vault, id), note_version(&vault, id));

    recovery::write_draft(&vault.root, &Draft::new(id, "草稿", None)).unwrap();

    assert_eq!((body_of(&vault, id), note_version(&vault, id)), before);
}

/* -------------------------------------------------------------------------- */
/* Startup recovery                                                            */
/* -------------------------------------------------------------------------- */

#[test]
fn list_drafts_flags_only_snapshots_newer_than_the_note() {
    let vault = Vault::new();
    let newer = vault.create_note("较新的草稿", "已保存");
    let stale = vault.create_note("过期的草稿", "已保存");

    recovery::write_draft(
        &vault.root,
        &Draft::at(newer, "2999-01-01T00:00:00.000Z", None, "崩溃前的编辑"),
    )
    .unwrap();
    recovery::write_draft(
        &vault.root,
        &Draft::at(stale, "1970-01-01T00:00:00.000Z", None, "更早的快照"),
    )
    .unwrap();

    let drafts = recovery::list_drafts(&vault.db_path).unwrap();
    assert_eq!(drafts.len(), 2);
    // Newest first.
    assert_eq!(drafts[0].note_id, newer);
    assert_eq!(drafts[0].title, "较新的草稿");
    assert_eq!(drafts[0].note_version, Some(note_version(&vault, newer)));
    assert!(drafts[0].newer_than_note);

    assert_eq!(drafts[1].note_id, stale);
    assert!(!drafts[1].newer_than_note);
}

#[test]
fn list_drafts_reports_orphan_snapshots_as_recoverable() {
    let vault = Vault::new();
    recovery::write_draft(
        &vault.root,
        &Draft::at(424_242, "2026-12-10T10:00:00.000Z", None, "只剩草稿"),
    )
    .unwrap();

    let drafts = recovery::list_drafts(&vault.db_path).unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].note_id, 424_242);
    assert_eq!(drafts[0].title, "");
    assert_eq!(drafts[0].note_version, None);
    assert!(drafts[0].newer_than_note);
}

#[test]
fn list_drafts_skips_corrupt_and_foreign_files() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    recovery::write_draft(&vault.root, &Draft::new(id, "ok", None)).unwrap();

    let dir = vault.draft_file(id).parent().unwrap().to_path_buf();
    fs::write(dir.join("notes.txt"), b"not a draft").unwrap();
    fs::write(dir.join("777.json"), b"{ corrupt").unwrap();
    fs::write(dir.join("not-a-number.json"), b"{}").unwrap();

    let drafts = recovery::list_drafts(&vault.db_path).unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].note_id, id);
}

#[test]
fn list_drafts_is_empty_without_a_drafts_directory() {
    let vault = Vault::new();
    assert!(!recovery::drafts_dir(&vault.root).exists());
    assert_eq!(recovery::list_drafts(&vault.db_path).unwrap(), Vec::new());
}

#[test]
fn save_clears_the_recovery_prompt() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    recovery::write_draft(&vault.root, &Draft::new(id, "未保存内容", None)).unwrap();

    // Mirrors the write command: save, then discard the snapshot.
    recovery::save_note_body(&vault.conn, id, "已保存内容", None).unwrap();
    assert!(recovery::discard_draft(&vault.root, id).unwrap());

    assert!(recovery::list_drafts(&vault.db_path).unwrap().is_empty());
    assert_eq!(body_of(&vault, id), "已保存内容");
}

#[test]
fn a_save_discards_the_snapshot_it_superseded() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");

    recovery::write_draft(
        &vault.root,
        &Draft::at(id, "1970-01-01T00:00:00.000Z", None, "旧快照"),
    )
    .unwrap();
    let saved = recovery::save_note_body(&vault.conn, id, "已保存", None).unwrap();

    assert!(recovery::discard_stale_draft(&vault.root, id, &saved.version).unwrap());
    assert_eq!(recovery::read_draft(&vault.root, id).unwrap(), None);

    // A snapshot stamped in the same millisecond as the save is covered by it
    // too (the rule is `saved_at <= save stamp`).
    recovery::write_draft(
        &vault.root,
        &Draft::at(id, saved.version.clone(), None, "同一毫秒"),
    )
    .unwrap();
    assert!(recovery::discard_stale_draft(&vault.root, id, &saved.version).unwrap());
    assert_eq!(recovery::read_draft(&vault.root, id).unwrap(), None);

    // No snapshot at all is not an error.
    assert!(!recovery::discard_stale_draft(&vault.root, id, &saved.version).unwrap());
}

#[test]
fn a_snapshot_written_during_the_save_survives_the_cleanup() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");

    let saved = recovery::save_note_body(&vault.conn, id, "已保存", None).unwrap();

    // The snapshot timer fired while the save was in flight: the editor had
    // typed more than the save carried, so this snapshot is the only copy.
    let newer = Draft::at(
        id,
        "2999-01-01T00:00:00.000Z",
        Some(saved.version.clone()),
        "保存期间的新输入",
    );
    recovery::write_draft(&vault.root, &newer).unwrap();

    assert!(!recovery::discard_stale_draft(&vault.root, id, &saved.version).unwrap());
    assert_eq!(recovery::read_draft(&vault.root, id).unwrap(), Some(newer));
    assert_eq!(body_of(&vault, id), "已保存");
}

#[test]
fn a_corrupt_snapshot_is_left_in_place_by_the_cleanup() {
    let vault = Vault::new();
    let id = vault.create_note("笔记", "初稿");
    let saved = recovery::save_note_body(&vault.conn, id, "已保存", None).unwrap();

    let path = vault.draft_file(id);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"{ not a draft").unwrap();

    // The timestamp cannot be compared, so the file is not deleted and the
    // error is reported to the (best-effort) caller.
    match recovery::discard_stale_draft(&vault.root, id, &saved.version) {
        Err(RecoveryError::Corrupt { path: reported, .. }) => assert_eq!(reported, path),
        other => panic!("expected a corrupt-draft error, got {other:?}"),
    }
    assert!(path.exists());
}

#[test]
fn vault_root_is_derived_from_the_index_path() {
    let vault = Vault::new();
    assert_eq!(recovery::vault_root_for_db(&vault.db_path), vault.root);
    assert_eq!(
        recovery::vault_root_for_db(vault.root.join("elsewhere.db")),
        vault.root
    );
    assert_eq!(
        recovery::draft_path(&vault.root, 12).unwrap(),
        vault.root.join(".znotes").join("drafts").join("12.json")
    );
}
