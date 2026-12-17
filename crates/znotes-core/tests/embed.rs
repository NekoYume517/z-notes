//! Integration tests for wiki embeds (`![[…]]`) resolution.

use rusqlite::{params, Connection};
use tempfile::tempdir;
use znotes_core::db::open_db;
use znotes_core::index::embed;
use znotes_core::note;

fn temp_db() -> (tempfile::TempDir, Connection) {
    let dir = tempdir().unwrap();
    let conn = open_db(dir.path().join(".znotes").join("index.db")).unwrap();
    (dir, conn)
}

fn note_with_body(conn: &Connection, title: &str, body: &str) -> i64 {
    note::create_note(conn, None, title, Some(body))
        .unwrap()
        .node
        .id
}

fn insert_attachment(conn: &Connection, note_id: i64, stored: &str, mime: Option<&str>, size: i64) {
    let path = format!(".znotes/cache/attachments/{note_id}/assets/{stored}");
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            znotes_core::db::new_uid(),
            note_id,
            "abc123",
            mime,
            size,
            path
        ],
    )
    .unwrap();
}

#[test]
fn parse_embed_target_handles_raw_brackets_alias_heading_and_block() {
    let raw = embed::parse_embed_target("![[Note Title|显示名]]");
    assert_eq!(raw.target, "Note Title");
    assert_eq!(raw.alias.as_deref(), Some("显示名"));
    assert_eq!(raw.heading, None);
    assert_eq!(raw.block, None);

    let heading = embed::parse_embed_target("[[Note#Some Heading]]");
    assert_eq!(heading.target, "Note");
    assert_eq!(heading.heading.as_deref(), Some("Some Heading"));
    assert_eq!(heading.block, None);

    let block = embed::parse_embed_target("![[Note#^blk-1]]");
    assert_eq!(block.target, "Note");
    assert_eq!(block.heading, None);
    assert_eq!(block.block.as_deref(), Some("blk-1"));

    // A bare inner target is accepted as well.
    let bare = embed::parse_embed_target("  Note  ");
    assert_eq!(bare.target, "Note");
}

#[test]
fn embeds_a_note_excerpt_case_insensitively_and_includes_updated_at() {
    let (_dir, conn) = temp_db();
    let source = note_with_body(&conn, "来源", "正文");
    let target = note_with_body(&conn, "Alpha Note", "第一段内容。\n\n第二段内容。");

    let resolved = embed::resolve_embed(&conn, source, "![[alpha note]]").unwrap();
    assert_eq!(resolved.kind, "note");
    assert_eq!(resolved.note_id, Some(target));
    assert_eq!(resolved.title, "Alpha Note");
    assert_eq!(resolved.excerpt, "第一段内容。\n\n第二段内容。");
    assert!(resolved.updated_at.is_some());
    assert!(resolved.attachment.is_none());
}

#[test]
fn heading_anchor_returns_only_that_section() {
    let (_dir, conn) = temp_db();
    let source = note_with_body(&conn, "来源", "正文");
    let body = "# 总览\n开头\n\n## 小节一\n内容一\n\n### 子小节\n子内容\n\n## 小节二\n内容二\n";
    note_with_body(&conn, "文档", body);

    let resolved = embed::resolve_embed(&conn, source, "![[文档#小节一]]").unwrap();
    assert_eq!(resolved.kind, "note");
    assert_eq!(resolved.heading.as_deref(), Some("小节一"));
    assert_eq!(resolved.excerpt, "内容一\n\n### 子小节\n子内容");

    // Missing headings fall back to the note excerpt.
    let fallback = embed::resolve_embed(&conn, source, "![[文档#不存在]]").unwrap();
    assert_eq!(fallback.kind, "note");
    assert!(fallback.excerpt.contains("总览"));
}

#[test]
fn block_anchor_returns_the_paragraph_tagged_with_the_id() {
    let (_dir, conn) = temp_db();
    let source = note_with_body(&conn, "来源", "正文");
    note_with_body(
        &conn,
        "文档",
        "第一段。\n\n被引用的段落内容 ^blk-42\n\n最后一段。",
    );

    let resolved = embed::resolve_embed(&conn, source, "![[文档#^blk-42]]").unwrap();
    assert_eq!(resolved.kind, "note");
    assert_eq!(resolved.block.as_deref(), Some("blk-42"));
    assert_eq!(resolved.excerpt, "被引用的段落内容");

    // Unknown block ids fall back to the note excerpt rather than failing.
    let missing_block = embed::resolve_embed(&conn, source, "![[文档#^nope]]").unwrap();
    assert_eq!(missing_block.kind, "note");
    assert!(missing_block.excerpt.contains("第一段"));
}

#[test]
fn deleted_or_unknown_targets_are_missing() {
    let (_dir, conn) = temp_db();
    let source = note_with_body(&conn, "来源", "正文");
    let deleted = note_with_body(&conn, "已删除", "内容");
    conn.execute(
        "UPDATE nodes SET deleted = 1 WHERE id = ?1",
        params![deleted],
    )
    .unwrap();

    let missing = embed::resolve_embed(&conn, source, "![[没有这篇]]").unwrap();
    assert_eq!(missing.kind, "missing");
    assert_eq!(missing.target, "没有这篇");
    assert_eq!(missing.title, "没有这篇");
    assert!(missing.note_id.is_none());

    let gone = embed::resolve_embed(&conn, source, "![[已删除]]").unwrap();
    assert_eq!(gone.kind, "missing");
    assert_eq!(gone.note_id, None);

    let empty = embed::resolve_embed(&conn, source, "![[]]").unwrap();
    assert_eq!(empty.kind, "missing");
}

#[test]
fn matches_source_note_attachments_by_stored_or_original_name() {
    let (_dir, conn) = temp_db();
    let source = note_with_body(&conn, "来源", "正文");
    insert_attachment(&conn, source, "photo-1a2b3c4d.png", Some("image/png"), 2048);
    insert_attachment(
        &conn,
        source,
        "report-9f8e7d6c.pdf",
        None,
        4096,
    );

    let image = embed::resolve_embed(&conn, source, "![[photo.png]]").unwrap();
    assert_eq!(image.kind, "attachment");
    let att = image.attachment.expect("attachment details");
    assert_eq!(att.href, "assets/photo-1a2b3c4d.png");
    assert_eq!(att.filename, "photo-1a2b3c4d.png");
    assert_eq!(att.mime.as_deref(), Some("image/png"));
    assert_eq!(att.size, 2048);
    assert_eq!(att.attachment_kind, "image");

    // Exact stored name works; missing MIME is inferred from the extension.
    let pdf = embed::resolve_embed(&conn, source, "![[report-9f8e7d6c.pdf]]").unwrap();
    assert_eq!(pdf.kind, "attachment");
    let pdf_att = pdf.attachment.unwrap();
    assert_eq!(pdf_att.mime.as_deref(), Some("application/pdf"));
    assert_eq!(pdf_att.attachment_kind, "pdf");

    // Attachments of other notes are not resolved from this note.
    let other = note_with_body(&conn, "其他", "正文");
    insert_attachment(&conn, other, "foreign-abcdef12.png", Some("image/png"), 10);
    let foreign = embed::resolve_embed(&conn, source, "![[foreign.png]]").unwrap();
    assert_eq!(foreign.kind, "missing");
}

#[test]
fn note_titles_win_over_attachment_names() {
    let (_dir, conn) = temp_db();
    let source = note_with_body(&conn, "来源", "正文");
    note_with_body(&conn, "photo.png", "同名笔记");
    insert_attachment(&conn, source, "photo-1a2b3c4d.png", Some("image/png"), 10);

    let resolved = embed::resolve_embed(&conn, source, "![[photo.png]]").unwrap();
    assert_eq!(resolved.kind, "note");
    assert_eq!(resolved.excerpt, "同名笔记");
}
