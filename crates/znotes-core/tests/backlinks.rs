//! Integration tests for N17 backlinks, unresolved links, completion and
//! rename repair.
//!
//! Every case runs against a freshly migrated, file-backed database so the
//! schema (indexes, foreign keys, `UNIQUE(src_block_id, target)`) matches
//! production. Links are produced through [`backlinks::reindex_block`], which
//! is the same path the editor uses, rather than by hand-inserting rows.

use rusqlite::Connection;
use tempfile::tempdir;
use znotes_core::db::open_db;
use znotes_core::index::backlinks;
use znotes_core::md;
use znotes_core::note;

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

/// Create a note and index its first block's body, returning the note id.
fn note_with_body(conn: &Connection, title: &str, body: &str) -> i64 {
    let note = note::create_note(conn, None, title, Some(body)).unwrap();
    let block_id = note.blocks[0].id;
    backlinks::reindex_block(conn, block_id, body).unwrap();
    note.node.id
}

#[test]
fn backlinks_list_sources_that_resolve_to_the_note() {
    let (_dir, conn) = temp_db();
    let target = note_with_body(&conn, "目标笔记", "正文");
    let source = note_with_body(&conn, "来源笔记", "参见 [[目标笔记]] 与 [[目标笔记|显示名]]。");
    // A note that only points elsewhere must not appear.
    note_with_body(&conn, "无关笔记", "[[别的笔记]]");

    let links = backlinks::backlinks(&conn, target).unwrap();
    assert_eq!(links.len(), 1, "one distinct source note");
    assert_eq!(links[0].note_id, source);
    assert_eq!(links[0].note_title, "来源笔记");
    assert_eq!(links[0].target, "目标笔记");

    // A non-existent destination has no backlinks.
    assert!(backlinks::backlinks(&conn, 9999).unwrap().is_empty());
}

#[test]
fn unresolved_links_separate_out_unknown_targets() {
    let (_dir, conn) = temp_db();
    let exists = note_with_body(&conn, "已存在", "正文");
    let source = note_with_body(
        &conn,
        "混合链接",
        "[[已存在]] 和 [[尚未创建]] 以及 [[尚未创建]]。",
    );

    // The resolved link gives the destination a backlink.
    assert_eq!(backlinks::backlinks(&conn, exists).unwrap().len(), 1);

    let unresolved = backlinks::unresolved_links(&conn, source).unwrap();
    assert_eq!(unresolved.len(), 1, "duplicate targets collapse");
    assert_eq!(unresolved[0].target, "尚未创建");

    let report = backlinks::report(&conn, source).unwrap();
    assert_eq!(report.note_id, source);
    assert_eq!(report.unresolved.len(), 1);

    // The resolved destination itself has no unresolved outgoing links.
    assert!(backlinks::unresolved_links(&conn, exists).unwrap().is_empty());
}

#[test]
fn renaming_a_note_repairs_links_in_bulk() {
    let (_dir, conn) = temp_db();
    let old = note::create_note(&conn, None, "旧标题", Some("正文")).unwrap();
    let _source = note_with_body(&conn, "引用者", "[[旧标题]] 与 [[旧标题#小节]]，另见 [[无关]]");
    // The heading variant shares the same target, so the two collapse into one
    // distinct row.
    assert_eq!(backlinks::retarget(&conn, "旧标题", old.node.id).unwrap(), 1);
    assert_eq!(backlinks::backlinks(&conn, old.node.id).unwrap().len(), 1);

    // Rename the note, then a later note still spells the old title and so
    // lands in the unresolved bucket.
    note::update_note_title(&conn, old.node.id, "新标题").unwrap();
    let later = note_with_body(&conn, "后来者", "[[旧标题]]");
    assert_eq!(backlinks::unresolved_links(&conn, later).unwrap().len(), 1);
    assert_eq!(backlinks::backlinks(&conn, old.node.id).unwrap().len(), 1);

    let repaired = backlinks::retarget(&conn, "旧标题", old.node.id).unwrap();
    assert_eq!(repaired, 2, "both the original and the later link are rewritten");
    // No dangling rows left for that title, and both sources now resolve.
    let still_unresolved: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM links WHERE target = '旧标题' AND dst_node_id IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(still_unresolved, 0);
    assert!(backlinks::unresolved_links(&conn, later).unwrap().is_empty());
    assert_eq!(backlinks::backlinks(&conn, old.node.id).unwrap().len(), 2);

    // An empty title is rejected rather than wiping every link.
    assert!(backlinks::retarget(&conn, "  ", old.node.id).is_err());
}

#[test]
fn aliases_are_parsed_and_still_resolve_to_the_target() {
    let (_dir, conn) = temp_db();
    let target = note_with_body(&conn, "原始标题", "正文");
    let source_body = "跳转到 [[原始标题|显示名称]]。";
    let source = note_with_body(&conn, "别名引用", source_body);

    // N7 parse keeps the display alias separate from the target.
    let doc = md::parse_document(source_body);
    assert_eq!(doc.links.len(), 1);
    assert_eq!(doc.links[0].target, "原始标题");
    assert_eq!(doc.links[0].alias.as_deref(), Some("显示名称"));

    // The link resolves by target, so it still contributes a backlink.
    let links = backlinks::backlinks(&conn, target).unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].note_id, source);
    assert_eq!(links[0].target, "原始标题");

    // No unresolved rows: the target matched despite the alias.
    assert!(backlinks::unresolved_links(&conn, source).unwrap().is_empty());
}

#[test]
fn completion_ranks_exact_prefix_and_fuzzy_matches() {
    let (_dir, conn) = temp_db();
    for title in ["项目计划", "项目", "年度项目总结", "其他"] {
        note::create_note(&conn, None, title, None).unwrap();
    }

    // Exact match wins; prefix and substring follow.
    let hits = backlinks::complete(&conn, "项目", 10).unwrap();
    let titles: Vec<&str> = hits.iter().map(|hit| hit.title.as_str()).collect();
    assert_eq!(titles[0], "项目");
    assert!(titles.contains(&"项目计划"));
    assert!(titles.contains(&"年度项目总结"));
    assert!(!titles.contains(&"其他"));

    // A fuzzy subsequence still finds the longer title.
    let fuzzy = backlinks::complete(&conn, "项总", 10).unwrap();
    assert!(fuzzy.iter().any(|hit| hit.title == "年度项目总结"));

    // Empty query lists recent notes; limit is honoured.
    assert_eq!(backlinks::complete(&conn, "", 2).unwrap().len(), 2);

    // Score tiers are ordered as documented.
    assert_eq!(backlinks::score_title("项目", "项目"), Some(0));
    assert_eq!(backlinks::score_title("项目计划", "项目"), Some(1));
    assert_eq!(backlinks::score_title("年度项目", "项目"), Some(2));
    assert_eq!(backlinks::score_title("立项总结", "项结"), Some(3));
    assert_eq!(backlinks::score_title("无关", "项目"), None);
}

#[test]
fn reindexing_a_block_replaces_its_links() {
    let (_dir, conn) = temp_db();
    note::create_note(&conn, None, "甲", None).unwrap();
    let note = note::create_note(&conn, None, "乙", Some("[[甲]]")).unwrap();
    let block = note.blocks[0].id;

    assert_eq!(backlinks::reindex_block(&conn, block, "[[甲]]").unwrap(), 1);
    // Rewriting the body drops the stale edge.
    assert_eq!(
        backlinks::reindex_block(&conn, block, "没有链接了").unwrap(),
        0
    );
    let count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM links WHERE src_block_id = ?1",
            [block],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn list_all_links_returns_every_resolved_edge_once() {
    let (_dir, conn) = temp_db();
    let a = note_with_body(&conn, "甲", "正文");
    let c = note_with_body(&conn, "丙", "[[甲]]");
    // Both targets already exist, so the edges resolve when indexed.
    let b = note_with_body(&conn, "乙", "[[甲]] 与 [[丙]]");
    // A dangling target contributes no edge, but its note still exists.
    note_with_body(&conn, "丁", "[[尚未创建]]");

    // One row per resolved edge, ordered by (source, target).
    let mut expected = vec![(b, a), (b, c), (c, a)];
    expected.sort_unstable();
    assert_eq!(backlinks::list_all_links(&conn).unwrap(), expected);
}

#[test]
fn list_all_links_drops_self_links_and_duplicate_pairs() {
    let (_dir, conn) = temp_db();
    note_with_body(&conn, "自指", "[[自指]] 与 [[自指|别名]]");
    assert!(
        backlinks::list_all_links(&conn).unwrap().is_empty(),
        "a note linking to itself is not an edge"
    );

    let target = note_with_body(&conn, "目标", "正文");
    let source = note_with_body(&conn, "来源", "[[目标]]");
    // A second block in the same note pointing at the same target is one pair.
    conn.execute(
        "INSERT INTO blocks (uid, node_id, type, sort, content) \
         VALUES ('extra-block', ?1, 'paragraph', 1, '')",
        [source],
    )
    .unwrap();
    let block: i64 = conn
        .query_row(
            "SELECT id FROM blocks WHERE uid = 'extra-block'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    backlinks::reindex_block(&conn, block, "[[目标]]").unwrap();

    assert_eq!(
        backlinks::list_all_links(&conn).unwrap(),
        vec![(source, target)]
    );
}

#[test]
fn list_all_links_excludes_deleted_notes_on_either_side() {
    let (_dir, conn) = temp_db();
    let target = note_with_body(&conn, "目标", "正文");
    let source = note_with_body(&conn, "来源", "[[目标]]");

    assert_eq!(
        backlinks::list_all_links(&conn).unwrap(),
        vec![(source, target)]
    );

    // A soft-deleted source contributes no outgoing edge.
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [source])
        .unwrap();
    assert!(backlinks::list_all_links(&conn).unwrap().is_empty());

    // Restore the source, then soft-delete the target.
    conn.execute("UPDATE nodes SET deleted = 0 WHERE id = ?1", [source])
        .unwrap();
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [target])
        .unwrap();
    assert!(backlinks::list_all_links(&conn).unwrap().is_empty());
}

#[test]
fn list_all_links_is_empty_for_an_empty_vault() {
    let (_dir, conn) = temp_db();
    assert!(backlinks::list_all_links(&conn).unwrap().is_empty());

    note::create_note(&conn, None, "无链接", Some("正文")).unwrap();
    assert!(backlinks::list_all_links(&conn).unwrap().is_empty());
}


#[test]
fn outlinks_lists_resolved_and_unresolved_targets() {
    let (_dir, conn) = temp_db();
    let alpha = note_with_body(&conn, "阿尔法", "正文");
    let beta = note_with_body(&conn, "贝塔", "正文");
    let source = note_with_body(
        &conn,
        "出链来源",
        "看 [[贝塔]]、[[阿尔法]] 和 [[不存在]]，重复 [[贝塔]] 与 [[阿尔法#小节]]。",
    );

    let out = backlinks::outlinks(&conn, source).unwrap();
    assert_eq!(out.len(), 3, "duplicates collapse, one row per target");
    let alpha_row = out.iter().find(|row| row.target == "阿尔法").unwrap();
    assert_eq!(alpha_row.note_id, Some(alpha));
    assert_eq!(alpha_row.note_title.as_deref(), Some("阿尔法"));
    assert!(!alpha_row.block_uid.is_empty());
    let beta_row = out.iter().find(|row| row.target == "贝塔").unwrap();
    assert_eq!(beta_row.note_id, Some(beta));
    let missing = out.iter().find(|row| row.target == "不存在").unwrap();
    assert_eq!(missing.note_id, None);
    assert_eq!(missing.note_title, None);

    // A destination without any outgoing links yields an empty list.
    assert!(backlinks::outlinks(&conn, alpha).unwrap().is_empty());
    assert!(backlinks::outlinks(&conn, 9999).unwrap().is_empty());
}

#[test]
fn outlinks_skips_self_links_and_treats_deleted_targets_as_unresolved() {
    let (_dir, conn) = temp_db();
    let target = note_with_body(&conn, "目标", "正文");
    let source = note_with_body(&conn, "来源", "[[来源]] [[目标]]");

    let out = backlinks::outlinks(&conn, source).unwrap();
    assert_eq!(out.len(), 1, "self-link omitted");
    assert_eq!(out[0].target, "目标");
    assert_eq!(out[0].note_id, Some(target));

    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [target])
        .unwrap();
    let out = backlinks::outlinks(&conn, source).unwrap();
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].note_id, None);
    assert_eq!(out[0].note_title, None);
}

#[test]
fn unlinked_mentions_lists_plain_mentions_outside_wiki_links() {
    let (_dir, conn) = temp_db();
    let target = note_with_body(&conn, "项目计划", "正文");

    let plain = note_with_body(&conn, "周记", "今天讨论了 项目计划 的进度，还没建链接。");
    let linked = note_with_body(&conn, "链接笔记", "参见 [[项目计划]]。");
    let mixed = note_with_body(&conn, "混合", "先看 [[别的]]，再谈 项目计划 的细节");
    note_with_body(&conn, "无关", "别的内容");
    let gone = note_with_body(&conn, "已删", "提到 项目计划");
    conn.execute("UPDATE nodes SET deleted = 1 WHERE id = ?1", [gone])
        .unwrap();

    let mentions = backlinks::unlinked_mentions(&conn, target).unwrap();
    let ids: Vec<i64> = mentions.iter().map(|row| row.note_id).collect();
    assert!(ids.contains(&plain));
    assert!(ids.contains(&mixed));
    assert!(!ids.contains(&linked), "already a backlink");
    assert!(!ids.contains(&gone), "deleted note excluded");
    assert!(!ids.contains(&target), "self excluded");
    assert_eq!(mentions.len(), 2);

    let row = mentions.iter().find(|row| row.note_id == plain).unwrap();
    assert_eq!(row.note_title, "周记");
    assert!(row.snippet.contains("项目计划"));
    assert!(row.snippet.contains("进度"));
}

#[test]
fn unlinked_mentions_ignore_case_and_only_match_outside_links() {
    let (_dir, conn) = temp_db();
    let target = note_with_body(&conn, "Roadmap", "正文");
    let lower = note_with_body(&conn, "小写提及", "the roadmap is here");
    let only_link = note_with_body(&conn, "链接", "see [[roadmap]]");
    let link_alias = note_with_body(&conn, "别名链接", "see [[Roadmap|路线图]]");

    let mentions = backlinks::unlinked_mentions(&conn, target).unwrap();
    assert_eq!(mentions.len(), 1);
    assert_eq!(mentions[0].note_id, lower);
    assert!(!mentions.iter().any(|row| row.note_id == only_link));
    assert!(!mentions.iter().any(|row| row.note_id == link_alias));
}

#[test]
fn unlinked_mentions_is_empty_for_missing_or_untitled_notes() {
    let (_dir, conn) = temp_db();
    assert!(backlinks::unlinked_mentions(&conn, 9999).unwrap().is_empty());
    let blank = note_with_body(&conn, "临时标题", "正文");
    conn.execute("UPDATE nodes SET title = '   ' WHERE id = ?1", [blank])
        .unwrap();
    note_with_body(&conn, "其他", "随便");
    assert!(backlinks::unlinked_mentions(&conn, blank).unwrap().is_empty());
}
