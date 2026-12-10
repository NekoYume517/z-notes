//! Integration tests for opening a vault and saving a note's block set (N55).
//!
//! The desktop `open_vault` command is a thin wrapper over the pieces exercised
//! here: [`znotes_core::vault::Vault::open_or_create`] plus
//! [`znotes_core::db::open_db`] (which migrates), and
//! [`znotes_core::note::save_note`] for the transactional block replace.

use rusqlite::Connection;
use tempfile::TempDir;
use znotes_core::db::block::BlockInput;
use znotes_core::{db, index::backlinks, note, tree};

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

/* -------------------------------------------------------------------------- */
/* Link index and block shape                                                  */
/* -------------------------------------------------------------------------- */

fn as_input(block: &znotes_core::db::Block) -> BlockInput {
    BlockInput {
        uid: Some(block.uid.clone()),
        parent_block_id: block.parent_block_id,
        block_type: block.block_type.clone(),
        sort: block.sort,
        content: block.content.clone(),
        props: block.props.clone(),
    }
}

#[test]
fn saving_an_unchanged_body_keeps_its_outgoing_links() {
    let fx = Fixture::new();
    let target_id = fx.create_note("目标笔记");
    let source_id = fx.create_note("来源笔记");

    let first = note::save_note(
        &fx.conn,
        source_id,
        &[block("paragraph", 0, "参见 [[目标笔记]]。")],
    )
    .unwrap();
    let links = backlinks::backlinks(&fx.conn, target_id).unwrap();
    assert_eq!(links.len(), 1, "the first save indexes its outgoing link");
    assert_eq!(links[0].note_id, source_id);

    // Save the identical document (same uid, same content) once more: the
    // wholesale replace deletes the old rows, so links only survive if the save
    // rebuilds this note's link index.
    let same: Vec<BlockInput> = first.blocks.iter().map(as_input).collect();
    let second = note::save_note(&fx.conn, source_id, &same).unwrap();
    assert_eq!(second.blocks[0].uid, first.blocks[0].uid);

    let links = backlinks::backlinks(&fx.conn, target_id).unwrap();
    assert_eq!(
        links.len(),
        1,
        "an unchanged save must keep the note's backlink"
    );
    assert_eq!(links[0].note_id, source_id);
    assert_eq!(links[0].target, "目标笔记");

    // Editing the body drops the old target and indexes the new one.
    let edited: Vec<BlockInput> = second
        .blocks
        .iter()
        .map(|stored| BlockInput {
            content: "改为 [[新目标]]。".to_string(),
            ..as_input(stored)
        })
        .collect();
    note::save_note(&fx.conn, source_id, &edited).unwrap();
    assert!(backlinks::backlinks(&fx.conn, target_id)
        .unwrap()
        .is_empty());
    let unresolved = backlinks::unresolved_links(&fx.conn, source_id).unwrap();
    assert_eq!(unresolved.len(), 1);
    assert_eq!(unresolved[0].target, "新目标");
}

#[test]
fn get_then_save_round_trips_props_and_nesting() {
    let fx = Fixture::new();
    let note_id = fx.create_note("nested");
    let old = note::get_note(&fx.conn, note_id).unwrap().blocks[0].clone();

    let mut parent = block("heading", 0, "Heading");
    parent.uid = Some(old.uid.clone());
    parent.props = r#"{"level":2}"#.to_string();
    let mut child = block("task", 1, "nested task");
    child.parent_block_id = Some(old.id);
    child.props = r#"{"checked":false}"#.to_string();

    let saved = note::save_note(&fx.conn, note_id, &[parent, child]).unwrap();
    assert_eq!(saved.blocks[0].props, r#"{"level":2}"#);
    assert_eq!(saved.blocks[1].props, r#"{"checked":false}"#);
    assert_eq!(saved.blocks[1].parent_block_id, Some(saved.blocks[0].id));

    // Emulate the frontend's `get_note → save_note` round trip: convert every
    // stored block back into an input without dropping props or the parent.
    let fetched = note::get_note(&fx.conn, note_id).unwrap();
    let inputs: Vec<BlockInput> = fetched.blocks.iter().map(as_input).collect();
    let resaved = note::save_note(&fx.conn, note_id, &inputs).unwrap();

    assert_eq!(resaved.blocks.len(), 2);
    assert_eq!(resaved.blocks[0].block_type, "heading");
    assert_eq!(resaved.blocks[0].props, r#"{"level":2}"#);
    assert_eq!(resaved.blocks[1].block_type, "task");
    assert_eq!(resaved.blocks[1].props, r#"{"checked":false}"#);
    assert_eq!(resaved.blocks[1].content, "nested task");
    assert_eq!(
        resaved.blocks[1].parent_block_id,
        Some(resaved.blocks[0].id),
        "nesting must not be flattened by a get → save round trip"
    );
}

#[test]
fn save_rejects_a_self_referencing_block() {
    let fx = Fixture::new();
    let note_id = fx.create_note("self parent");
    let old = note::get_note(&fx.conn, note_id).unwrap().blocks[0].clone();

    let mut looping = block("paragraph", 0, "self");
    looping.uid = Some(old.uid.clone());
    looping.parent_block_id = Some(old.id);

    let error = note::save_note(&fx.conn, note_id, &[looping]).unwrap_err();
    assert!(
        matches!(error, tree::TreeError::Invalid(_)),
        "got {error:?}"
    );

    // The rejected save rolled back to the previous body.
    let stored = note::get_note(&fx.conn, note_id).unwrap();
    assert_eq!(stored.blocks.len(), 1);
    assert_eq!(stored.blocks[0].content, "initial body");
}

#[test]
fn save_rejects_a_two_node_parent_cycle() {
    let fx = Fixture::new();
    let note_id = fx.create_note("cycle");

    // Store two siblings first so the next save can point them at each other
    // using the rowids the caller last read.
    let first = note::save_note(
        &fx.conn,
        note_id,
        &[
            BlockInput {
                uid: Some("cycle-a".to_string()),
                ..block("paragraph", 0, "a")
            },
            BlockInput {
                uid: Some("cycle-b".to_string()),
                ..block("paragraph", 1, "b")
            },
        ],
    )
    .unwrap();
    let a_old = first.blocks.iter().find(|b| b.uid == "cycle-a").unwrap().id;
    let b_old = first.blocks.iter().find(|b| b.uid == "cycle-b").unwrap().id;

    let a = BlockInput {
        uid: Some("cycle-a".to_string()),
        parent_block_id: Some(b_old),
        ..block("paragraph", 0, "a")
    };
    let b = BlockInput {
        uid: Some("cycle-b".to_string()),
        parent_block_id: Some(a_old),
        ..block("paragraph", 1, "b")
    };
    let error = note::save_note(&fx.conn, note_id, &[a, b]).unwrap_err();
    assert!(
        matches!(error, tree::TreeError::Invalid(_)),
        "got {error:?}"
    );

    // The failed save left the previous two-block body in place.
    let stored = note::get_note(&fx.conn, note_id).unwrap();
    assert_eq!(stored.blocks.len(), 2);
}

#[test]
fn save_rejects_a_uid_owned_by_another_note_and_rolls_back() {
    let fx = Fixture::new();
    let owner_id = fx.create_note("owner");
    let other_id = fx.create_note("other");
    let owned = note::get_note(&fx.conn, owner_id).unwrap().blocks[0].clone();

    let mut stolen = block("paragraph", 0, "stolen");
    stolen.uid = Some(owned.uid.clone());

    let error = note::save_note(&fx.conn, other_id, &[stolen]).unwrap_err();
    assert!(
        matches!(error, tree::TreeError::Invalid(_)),
        "a cross-note uid conflict must be invalid input, got {error:?}"
    );

    // Both notes are untouched: the rejected save rolled back.
    let untouched = note::get_note(&fx.conn, other_id).unwrap();
    assert_eq!(untouched.blocks.len(), 1);
    assert_eq!(untouched.blocks[0].content, "initial body");
    assert_eq!(note::get_note(&fx.conn, owner_id).unwrap().blocks.len(), 1);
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
