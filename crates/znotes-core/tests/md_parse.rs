//! Integration tests for Markdown metadata parsing (N7): frontmatter scalar
//! subset, wiki links / embeds / block references, and the heading outline.
//!
//! These tests exercise the public API (`parse_document` and the per-module
//! extractors) and cover the required edge cases: Chinese frontmatter,
//! preserved unknown fields, multiple aliases, embeds, block references,
//! nested/duplicate headings, CRLF, empty files and documents without
//! frontmatter.

use znotes_core::md::{parse_document, Frontmatter};
use znotes_core::parse_document as reexported_parse;

/// Build an owned `Vec<String>` from string literals for easy comparison.
fn s(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| item.to_string()).collect()
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

#[test]
fn parses_frontmatter_scalars_and_flow_tags() {
    let src = "---\n\
               title: 我的笔记\n\
               created: 2026-12-09\n\
               tags: [work, 中文]\n\
               aliases: [a, b]\n\
               ---\n\
               body\n";
    let doc = parse_document(src);

    assert!(doc.frontmatter.is_present());
    assert_eq!(doc.frontmatter.title.as_deref(), Some("我的笔记"));
    assert_eq!(doc.frontmatter.created.as_deref(), Some("2026-12-09"));
    assert_eq!(doc.frontmatter.tags, s(&["work", "中文"]));
    assert_eq!(doc.frontmatter.aliases, s(&["a", "b"]));
    assert!(doc.frontmatter.extra.is_empty());
    // Body begins right after the closing delimiter line.
    assert_eq!(&src[doc.frontmatter.body_start..], "body\n");
}

#[test]
fn parses_comma_string_tags() {
    let src = "---\ntags: work, weekly, 日报\n---\nx\n";
    let doc = parse_document(src);
    assert_eq!(doc.frontmatter.tags, s(&["work", "weekly", "日报"]));
}

#[test]
fn parses_block_sequence_tags_and_aliases() {
    let src = "---\n\
               tags:\n\
               \x20 - a\n\
               \x20 - b\n\
               aliases:\n\
               \x20 - 别名一\n\
               \x20 - 别名二\n\
               ---\n\
               x\n";
    let doc = parse_document(src);
    assert_eq!(doc.frontmatter.tags, s(&["a", "b"]));
    assert_eq!(doc.frontmatter.aliases, s(&["别名一", "别名二"]));
}

#[test]
fn preserves_unknown_fields_verbatim() {
    let src = "---\n\
               title: T\n\
               custom: hello\n\
               nested:\n\
               \x20 - p\n\
               \x20 - q\n\
               draft: true\n\
               ---\n\
               body\n";
    let doc = parse_document(src);

    assert_eq!(doc.frontmatter.title.as_deref(), Some("T"));
    // Unknown keys and their indented continuation lines are kept raw.
    assert_eq!(
        doc.frontmatter.extra,
        s(&[
            "custom: hello",
            "nested:",
            "  - p",
            "  - q",
            "draft: true",
        ])
    );
    // Unknown keys must not leak into the recognised fields.
    assert!(doc.frontmatter.tags.is_empty());
    assert!(doc.frontmatter.aliases.is_empty());
}

#[test]
fn parses_chinese_frontmatter() {
    let src = "---\n\
               title: 周报（第 3 周）\n\
               tags: 工作, 总结\n\
               aliases: 周报, 小结\n\
               created: 2026-12-09\n\
               ---\n\
               正文内容\n";
    let doc = parse_document(src);
    assert_eq!(doc.frontmatter.title.as_deref(), Some("周报（第 3 周）"));
    assert_eq!(doc.frontmatter.tags, s(&["工作", "总结"]));
    assert_eq!(doc.frontmatter.aliases, s(&["周报", "小结"]));
    assert_eq!(doc.frontmatter.created.as_deref(), Some("2026-12-09"));
    assert_eq!(
        doc.frontmatter.body(src),
        "正文内容\n",
        "body() should return everything after frontmatter"
    );
}

#[test]
fn parses_multiple_aliases() {
    let src = "---\naliases: 别名一, 别名二, 别名三\n---\nx\n";
    let doc = parse_document(src);
    assert_eq!(doc.frontmatter.aliases, s(&["别名一", "别名二", "别名三"]));
}

#[test]
fn handles_crlf_frontmatter_and_body() {
    let src = "---\r\ntitle: CRLF\r\ntags: [a, b]\r\n---\r\n# 标题\r\n正文\r\n";
    let doc = parse_document(src);

    assert!(doc.frontmatter.is_present());
    assert_eq!(doc.frontmatter.title.as_deref(), Some("CRLF"));
    assert_eq!(doc.frontmatter.tags, s(&["a", "b"]));

    // `body_start` points at the `#` of the first body line, with CRLF intact.
    let heading_at = src.find("# 标题").unwrap();
    assert_eq!(doc.frontmatter.body_start, heading_at);

    // The heading line is line 5 and its byte offset is the line start.
    assert_eq!(doc.outline.len(), 1);
    assert_eq!(doc.outline[0].level, 1);
    assert_eq!(doc.outline[0].text, "标题");
    assert_eq!(doc.outline[0].line, 5);
    assert_eq!(doc.outline[0].byte_offset, heading_at);
}

#[test]
fn no_frontmatter_treats_whole_file_as_body() {
    let src = "# 标题\n正文 [[a]]\n";
    let doc = parse_document(src);

    assert!(!doc.frontmatter.is_present());
    assert_eq!(doc.frontmatter.body_start, 0);
    assert!(doc.frontmatter.title.is_none());
    assert!(doc.frontmatter.tags.is_empty());
    assert!(doc.frontmatter.aliases.is_empty());
    // Body content is still parsed.
    assert_eq!(doc.outline.len(), 1);
    assert_eq!(doc.outline[0].text, "标题");
    assert_eq!(doc.links.len(), 1);
    assert_eq!(doc.links[0].target, "a");
}

#[test]
fn unclosed_frontmatter_is_treated_as_plain_body() {
    // An opening `---` with no closing delimiter must not swallow the file.
    let src = "---\ntitle: never closed\n# Still body\n";
    let doc = parse_document(src);
    assert!(!doc.frontmatter.is_present());
    assert_eq!(doc.frontmatter.body_start, 0);
    assert!(doc.frontmatter.title.is_none());
}

#[test]
fn empty_file_yields_empty_metadata() {
    let doc = parse_document("");

    assert!(!doc.frontmatter.is_present());
    assert_eq!(doc.frontmatter.body_start, 0);
    assert!(doc.frontmatter.title.is_none());
    assert!(doc.frontmatter.tags.is_empty());
    assert!(doc.frontmatter.aliases.is_empty());
    assert!(doc.frontmatter.extra.is_empty());
    assert!(doc.links.is_empty());
    assert!(doc.outline.is_empty());
}

#[test]
fn document_without_headings_has_empty_outline() {
    let src = "---\ntitle: 无标题\n---\n只有正文，没有标题。\n";
    let doc = parse_document(src);
    assert!(doc.outline.is_empty());
    assert_eq!(doc.frontmatter.title.as_deref(), Some("无标题"));
}

// ---------------------------------------------------------------------------
// Links, embeds, aliases, block references
// ---------------------------------------------------------------------------

#[test]
fn extracts_links_embeds_and_aliases() {
    let src = "[[a]] ![[img.png]] [[c|显示名]]";
    let doc = parse_document(src);

    assert_eq!(doc.links.len(), 3);

    assert_eq!(doc.links[0].target, "a");
    assert!(!doc.links[0].embed);
    assert!(doc.links[0].alias.is_none());
    assert_eq!(doc.links[0].start, src.find("[[a]]").unwrap());
    assert_eq!(doc.links[0].end, src.find("[[a]]").unwrap() + "[[a]]".len());

    assert_eq!(doc.links[1].target, "img.png");
    assert!(doc.links[1].embed);
    // An embed's span starts at the `!`.
    let embed_at = src.find("![[img.png]]").unwrap();
    assert_eq!(doc.links[1].start, embed_at);
    assert_eq!(doc.links[1].end, embed_at + "![[img.png]]".len());

    assert_eq!(doc.links[2].target, "c");
    assert_eq!(doc.links[2].alias.as_deref(), Some("显示名"));
}

#[test]
fn extracts_block_reference_and_heading_anchor() {
    let src = "[[note#^blk-1]] and [[note#小节]]";
    let doc = parse_document(src);

    assert_eq!(doc.links.len(), 2);

    assert_eq!(doc.links[0].target, "note");
    assert_eq!(doc.links[0].block.as_deref(), Some("blk-1"));
    assert!(doc.links[0].heading.is_none());
    assert!(doc.links[0].has_block());

    assert_eq!(doc.links[1].target, "note");
    assert_eq!(doc.links[1].heading.as_deref(), Some("小节"));
    assert!(doc.links[1].block.is_none());
    assert!(!doc.links[1].has_block());
}

#[test]
fn link_scan_skips_frontmatter_region() {
    // A `[[…]]` sequence inside an unknown frontmatter field must not be
    // reported as a body link.
    let src = "---\nnote: see [[hidden]]\n---\n[[real]]\n";
    let doc = parse_document(src);

    assert_eq!(doc.links.len(), 1);
    assert_eq!(doc.links[0].target, "real");
    // The frontmatter line is still preserved verbatim.
    assert_eq!(doc.frontmatter.extra, s(&["note: see [[hidden]]"]));
}

// ---------------------------------------------------------------------------
// Outline
// ---------------------------------------------------------------------------

#[test]
fn extracts_outline_levels_line_numbers_and_offsets() {
    let src = "# One\ntext\n## Two\n### Three\n## Two\n";
    let doc = parse_document(src);

    let levels: Vec<u8> = doc.outline.iter().map(|h| h.level).collect();
    let texts: Vec<&str> = doc.outline.iter().map(|h| h.text.as_str()).collect();
    let lines: Vec<usize> = doc.outline.iter().map(|h| h.line).collect();

    assert_eq!(levels, vec![1, 2, 3, 2]);
    assert_eq!(texts, vec!["One", "Two", "Three", "Two"]);
    assert_eq!(lines, vec![1, 3, 4, 5]);

    // Byte offsets point at each heading's source line, including the repeated
    // "Two" which occurs twice.
    assert_eq!(doc.outline[0].byte_offset, src.find("# One").unwrap());
    assert_eq!(doc.outline[1].byte_offset, src.find("## Two").unwrap());
    assert_eq!(doc.outline[2].byte_offset, src.find("### Three").unwrap());
    assert_eq!(doc.outline[3].byte_offset, src.rfind("## Two").unwrap());
}

#[test]
fn ignores_non_headings_and_indented_code() {
    let src = "#hashtag is not a heading\n    # indented code is not a heading\n####### seven is not\n# Real\n";
    let doc = parse_document(src);

    assert_eq!(doc.outline.len(), 1);
    assert_eq!(doc.outline[0].level, 1);
    assert_eq!(doc.outline[0].text, "Real");
    assert_eq!(doc.outline[0].line, 4);
}

#[test]
fn strips_trailing_closing_hashes() {
    let src = "## Title ##\n### Done ###\n";
    let doc = parse_document(src);

    assert_eq!(doc.outline.len(), 2);
    assert_eq!(doc.outline[0].text, "Title");
    assert_eq!(doc.outline[1].text, "Done");
}

// ---------------------------------------------------------------------------
// Whole-document parse + re-export sanity
// ---------------------------------------------------------------------------

#[test]
fn parse_document_combines_all_metadata() {
    let src = "---\n\
               title: 综合\n\
               tags: [a, b]\n\
               ---\n\
               # 第一章\n\
               见 [[note|别名]] 和 ![[图.png]]\n\
               ## 小节\n";
    let doc = parse_document(src);

    assert_eq!(doc.frontmatter.title.as_deref(), Some("综合"));
    assert_eq!(doc.frontmatter.tags, s(&["a", "b"]));
    assert_eq!(doc.outline.len(), 2);
    assert_eq!(doc.outline[1].level, 2);
    assert_eq!(doc.links.len(), 2);
    assert_eq!(doc.links[0].alias.as_deref(), Some("别名"));
    assert!(doc.links[1].embed);
}

#[test]
fn crate_root_reexports_parse_document_and_frontmatter() {
    // The crate root re-exports mirror the other modules' convenience API.
    let doc = reexported_parse("---\ntitle: R\n---\n");
    assert_eq!(doc.frontmatter.title.as_deref(), Some("R"));

    // `Frontmatter::default()` is the empty (no frontmatter) value.
    let empty = Frontmatter::default();
    assert!(!empty.is_present());
    assert_eq!(empty.body_start, 0);
}
