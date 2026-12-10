//! Integration tests for opening a vault and saving a note's block set (N55).
//!
//! The desktop `open_vault` command is a thin wrapper over the pieces exercised
//! here: [`znotes_core::vault::Vault::open_or_create`] plus
//! [`znotes_core::db::open_db`] (which migrates), and
//! [`znotes_core::note::save_note`] for the transactional block replace.

use rusqlite::Connection;
use tempfile::TempDir;
use znotes_core::db::block::BlockInput;
use znotes_core::{db, note, tree};

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

struct Fixture {
    _dir: TempDir,
    conn: Connection,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join(".znotes").join("index.db");
        let conn = db::open_db(&db_path).unwrap();
        Self { _dir: dir, conn }
    }

    fn create_note(&self, title: &str) -> i64 {
        note::create_note(&self.conn, None, title, Some("initial body"))
            .unwrap()
            .node
            .id
    }
}

fn block(block_type: &str, sort: i64, content: &str) -> BlockInput {
    BlockInput::new(None, block_type, sort, content)
}

/* -------------------------------------------------------------------------- */
/* Vault initialisation                                                        */
/* -------------------------------------------------------------------------- */

#[test]
fn opening_an_empty_directory_initialises_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("nested").join("vault");
    assert!(!root.exists());

    let vault = znotes_core::vault::Vault::open_or_create(&root).unwrap();
    assert!(root.is_dir(), "open_or_create must create the directory");
    assert_eq!(vault.root().to_path_buf(), root.canonicalize().unwrap());

    let db_path = vault.db_path();
    assert_eq!(db_path, vault.root().join(".znotes").join("index.db"));
    assert!(!db_path.exists());

    let conn = db::open_db(&db_path).unwrap();
    assert!(db_path.is_file(), "open_db must create index.db");
    assert_eq!(
        db::current_version(&conn).unwrap(),
        db::LATEST_VERSION,
        "opening an empty vault must migrate to the newest schema"
    );
}

#[test]
fn reopening_the_same_vault_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("vault");

    let first = znotes_core::vault::Vault::open_or_create(&root).unwrap();
    let first_conn = db::open_db(first.db_path()).unwrap();
    let note_id = note::create_note(&first_conn, None, "kept", Some("body"))
        .unwrap()
        .node
        .id;
    drop(first_conn);

    let second = znotes_core::vault::Vault::open_or_create(&root).unwrap();
    assert_eq!(second.root(), first.root());

    let second_conn = db::open_db(second.db_path()).unwrap();
    assert_eq!(
        db::current_version(&second_conn).unwrap(),
        db::LATEST_VERSION
    );
    let reloaded = note::get_note(&second_conn, note_id).unwrap();
    assert_eq!(reloaded.node.title, "kept");
}

/* -------------------------------------------------------------------------- */
/* Saving                                                                      */
/* -------------------------------------------------------------------------- */

#[test]
fn save_replaces_blocks_and_keeps_content_and_order() {
    let fx = Fixture::new();
    let note_id = fx.create_note("doc");

    let mut heading = block("heading", 0, "Title");
    heading.props = r#"{"level":1}"#.to_string();
    let mut keep_uid = block("paragraph", 1, "first");
    keep_uid.uid = Some("stable-uid-1".to_string());
    let blocks = vec![
        heading,
        keep_uid,
        block("code", 2, "fn main() {}"),
        block("paragraph", 3, "tail"),
    ];

    let saved = note::save_note(&fx.conn, note_id, &blocks).unwrap();
    let contents: Vec<&str> = saved.blocks.iter().map(|b| b.content.as_str()).collect();
    assert_eq!(contents, ["Title", "first", "fn main() {}", "tail"]);

    let types: Vec<&str> = saved.blocks.iter().map(|b| b.block_type.as_str()).collect();
    assert_eq!(types, ["heading", "paragraph", "code", "paragraph"]);
    assert_eq!(saved.blocks[0].props, r#"{"level":1}"#);
    assert_eq!(saved.blocks[1].props, "{}");
    assert_eq!(saved.blocks[1].uid, "stable-uid-1");

    // get_note agrees with the returned note: the write landed.
    let reread = note::get_note(&fx.conn, note_id).unwrap();
    assert_eq!(
        reread
            .blocks
            .iter()
            .map(|b| b.content.as_str())
            .collect::<Vec<_>>(),
        contents
    );

    // A second save replaces instead of appending, and a retained uid stays.
    let saved_again = note::save_note(
        &fx.conn,
        note_id,
        &[BlockInput {
            uid: Some("stable-uid-1".to_string()),
            ..block("paragraph", 0, "only")
        }],
    )
    .unwrap();
    assert_eq!(saved_again.blocks.len(), 1);
    assert_eq!(saved_again.blocks[0].uid, "stable-uid-1");
    assert_eq!(saved_again.blocks[0].content, "only");
}

#[test]
fn save_maps_parent_ids_onto_the_new_rows() {
    let fx = Fixture::new();
    let note_id = fx.create_note("nested");
    let old = note::get_note(&fx.conn, note_id).unwrap().blocks[0].clone();

    let mut parent = block("paragraph", 0, "parent");
    parent.uid = Some(old.uid.clone());
    let mut child = block("paragraph", 0, "child");
    child.parent_block_id = Some(old.id);
    let blocks = vec![parent, child];

    let saved = note::save_note(&fx.conn, note_id, &blocks).unwrap();
    assert_eq!(saved.blocks.len(), 2);
    let parent = &saved.blocks[0];
    let child = &saved.blocks[1];
    assert_eq!(child.parent_block_id, Some(parent.id));
    assert_ne!(parent.id, old.id);
}

#[test]
fn save_rejects_a_parent_outside_the_note() {
    let fx = Fixture::new();
    let note_id = fx.create_note("bad parent");

    let mut orphan = block("paragraph", 0, "orphan");
    orphan.parent_block_id = Some(9_999);
    let error = note::save_note(&fx.conn, note_id, &[orphan]).unwrap_err();
    assert!(
        matches!(error, tree::TreeError::Invalid(_)),
        "got {error:?}"
    );

    // The failed save rolled back: the original body is still there.
    let note = note::get_note(&fx.conn, note_id).unwrap();
    assert_eq!(note.blocks.len(), 1);
    assert_eq!(note.blocks[0].content, "initial body");
}

#[test]
fn save_advances_updated_at() {
    let fx = Fixture::new();
    let note_id = fx.create_note("versioned");
    let before = note::get_note(&fx.conn, note_id).unwrap().node.updated_at;

    let saved = note::save_note(&fx.conn, note_id, &[block("paragraph", 0, "v2")]).unwrap();
    assert!(
        saved.node.updated_at > before,
        "updated_at must advance ({before} -> {})",
        saved.node.updated_at
    );
}

#[test]
fn empty_block_list_clears_the_note() {
    let fx = Fixture::new();
    let note_id = fx.create_note("will empty");

    let saved = note::save_note(&fx.conn, note_id, &[]).unwrap();
    assert!(saved.blocks.is_empty());
    assert!(note::get_note(&fx.conn, note_id).unwrap().blocks.is_empty());
}

#[test]
fn save_rejects_missing_deleted_and_non_note_ids() {
    let fx = Fixture::new();
    let blocks = [block("paragraph", 0, "x")];

    let missing = note::save_note(&fx.conn, 9_999, &blocks).unwrap_err();
    assert!(
        matches!(missing, tree::TreeError::NotFound(_)),
        "got {missing:?}"
    );

    let deleted_id = fx.create_note("deleted");
    fx.conn
        .execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [deleted_id])
        .unwrap();
    let deleted = note::save_note(&fx.conn, deleted_id, &blocks).unwrap_err();
    assert!(
        matches!(deleted, tree::TreeError::NotFound(_)),
        "got {deleted:?}"
    );

    let folder = tree::create_node(&fx.conn, None, "folder", "Folder").unwrap();
    let not_a_note = note::save_note(&fx.conn, folder.id, &blocks).unwrap_err();
    assert!(
        matches!(not_a_note, tree::TreeError::NotFound(_)),
        "got {not_a_note:?}"
    );
}
