use super::*;
use crate::store::Store;
use crate::vault::{load_locked, lock, save_locked};
use serde_json::json;

fn sample_snapshot() -> VaultSnapshot {
    VaultSnapshot {
        version: 0,
        folders: vec![
            VaultFolder {
                uid: "f-default".into(),
                parent_uid: None,
                title: "默认".into(),
                sort: 0,
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
            VaultFolder {
                uid: "f-work".into(),
                parent_uid: None,
                title: "工作".into(),
                sort: 1,
                created_at: "2026-01-01T00:00:00.000Z".into(),
            },
        ],
        notes: vec![VaultNote {
            uid: "n-1".into(),
            parent_uid: Some("f-default".into()),
            title: "笔记一".into(),
            note_type: "text".into(),
            icon: None,
            sort: 0,
            created_at: "2026-01-01T00:00:00.000Z".into(),
            updated_at: "2026-01-02T00:00:00.000Z".into(),
            markdown: "# 标题\n\n第一段 alpha\n\n- 项目 alpha\n- 项目 beta\n".into(),
            tags: vec!["工作".into()],
            attributes: Map::new(),
            attribution: Map::new(),
        }],
        preferences: None,
    }
}

fn setup() -> (ToolContext, i64) {
    let store = Store::open_in_memory().unwrap();
    store.create_user("u1", "u1@example.com", "hash", 0).unwrap();
    let state = Arc::new(AppState::new(Arc::new(store), None, 1024 * 1024));
    {
        let _guard = lock();
        let mut snapshot = sample_snapshot();
        save_locked(state.as_ref(), "u1", &mut snapshot).unwrap();
    }
    let id = state
        .store
        .resolve_vault_node_id("u1", "n-1", false)
        .unwrap();
    let ctx = ToolContext {
        state,
        user_id: "u1".into(),
        actor: Actor {
            author: "u1@example.com".into(),
            device: "测试浏览器".into(),
        },
    };
    (ctx, id)
}

fn call(ctx: &ToolContext, name: &str, args: Value) -> ToolExecution {
    execute_tool(ctx, name, &args.to_string())
}

fn payload(execution: &ToolExecution) -> Value {
    serde_json::from_str(&execution.content).unwrap()
}

fn current_snapshot(ctx: &ToolContext) -> VaultSnapshot {
    let _guard = lock();
    load_locked(ctx.state.as_ref(), "u1").unwrap().0
}

#[test]
fn reads_ranged_numbered_lines_and_outline() {
    let (ctx, id) = setup();
    let first = call(&ctx, "read_note", json!({ "uid": "n-1", "offset": 1, "limit": 2 }));
    assert!(first.ok, "{}", first.content);
    let body = payload(&first);
    assert_eq!(body["ok"], true);
    assert_eq!(body["id"], id);
    assert_eq!(body["total_lines"], 6);
    assert_eq!(body["start_line"], 1);
    assert_eq!(body["end_line"], 2);
    assert_eq!(body["truncated"], true);
    assert_eq!(body["next_offset"], 3);
    assert!(body["content"].as_str().unwrap().starts_with("   1\t# 标题\n   2\t"));
    assert_eq!(first.note_id, Some(id));

    let rest = call(&ctx, "read_note", json!({ "note_id": id, "offset": 3, "limit": 50 }));
    let rest_body = payload(&rest);
    assert_eq!(rest_body["end_line"], 6);
    assert_eq!(rest_body["truncated"], false);
    assert!(rest_body.get("next_offset").is_none());
    assert!(rest_body["content"].as_str().unwrap().contains("第一段 alpha"));

    let out_of_range = call(&ctx, "read_note", json!({ "uid": "n-1", "offset": 99 }));
    assert!(!out_of_range.ok);
    assert_eq!(payload(&out_of_range)["total_lines"], 6);

    let too_small = call(&ctx, "read_note", json!({ "uid": "n-1", "offset": 0 }));
    assert!(!too_small.ok);
    assert!(too_small.summary.contains("offset"));

    let outline = call(&ctx, "get_note_outline", json!({ "uid": "n-1" }));
    let outline_body = payload(&outline);
    assert_eq!(outline_body["heading_count"], 1);
    assert_eq!(outline_body["headings"][0]["line"], 1);
    assert_eq!(outline_body["headings"][0]["end_line"], 6);
    assert_eq!(outline_body["headings"][0]["level"], 1);
    assert_eq!(outline_body["headings"][0]["title"], "标题");

    let missing = call(&ctx, "read_note", json!({ "note_id": 999 }));
    assert!(!missing.ok);
    assert!(missing.content.contains("not found"));
}

#[test]
fn search_note_supports_literal_case_and_regex() {
    let (ctx, id) = setup();
    let literal = call(&ctx, "search_note", json!({ "uid": "n-1", "query": "alpha" }));
    let body = payload(&literal);
    assert_eq!(body["match_count"], 2);
    assert_eq!(body["matches"][0]["line"], 3);
    assert_eq!(body["matches"][1]["line"], 5);
    assert_eq!(body["returned"], 2);

    let regex = call(
        &ctx,
        "search_note",
        json!({ "uid": "n-1", "query": "^- 项目", "regex": true }),
    );
    let regex_body = payload(&regex);
    assert_eq!(regex_body["match_count"], 2);
    assert_eq!(regex_body["matches"][0]["line"], 5);

    let case_sensitive = call(
        &ctx,
        "search_note",
        json!({ "uid": "n-1", "query": "ALPHA", "case_sensitive": true }),
    );
    assert_eq!(payload(&case_sensitive)["match_count"], 0);

    let limited = call(
        &ctx,
        "search_note",
        json!({ "uid": "n-1", "query": "alpha", "limit": 1, "context": 0 }),
    );
    let limited_body = payload(&limited);
    assert_eq!(limited_body["match_count"], 2);
    assert_eq!(limited_body["returned"], 1);
    assert_eq!(limited_body["truncated"], true);

    let invalid = call(
        &ctx,
        "search_note",
        json!({ "uid": "n-1", "query": "(", "regex": true }),
    );
    assert!(!invalid.ok);
    assert!(invalid.summary.contains("搜索笔记失败"));

    let by_id = call(&ctx, "search_note", json!({ "note_id": id, "query": "beta" }));
    assert_eq!(payload(&by_id)["matches"][0]["line"], 6);
}

#[test]
fn search_notes_searches_titles_tags_and_bodies() {
    let (ctx, _id) = setup();
    let title = payload(&call(&ctx, "search_notes", json!({ "query": "笔记" })));
    assert_eq!(title["hits"][0]["matched"], "title");
    let tag = payload(&call(&ctx, "search_notes", json!({ "query": "工作" })));
    assert_eq!(tag["hits"][0]["matched"], "tag");
    assert_eq!(tag["hits"][0]["snippet"], "工作");
    let body = payload(&call(&ctx, "search_notes", json!({ "query": "项目" })));
    assert_eq!(body["hits"][0]["matched"], "body");
    assert!(body["hits"][0]["snippet"].as_str().unwrap().contains("项目"));

    let empty = call(&ctx, "search_notes", json!({ "query": "   " }));
    assert!(!empty.ok);
}

#[test]
fn lists_folders_and_notes_with_paths() {
    let (ctx, id) = setup();
    let folders = payload(&call(&ctx, "list_folders", json!({})));
    let list = folders["folders"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["title"], "默认");
    assert_eq!(list[0]["path"], "默认");
    assert_eq!(list[1]["path"], "工作");
    let work_id = list[1]["id"].as_i64().unwrap();

    let notes = payload(&call(&ctx, "list_notes", json!({})));
    let rows = notes["notes"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], id);
    assert_eq!(rows[0]["title"], "笔记一");
    assert_eq!(rows[0]["folder_path"], "默认");

    let in_work = payload(&call(&ctx, "list_notes", json!({ "folder_id": work_id })));
    assert_eq!(in_work["notes"].as_array().unwrap().len(), 0);
    let in_default = payload(&call(
        &ctx,
        "list_notes",
        json!({ "folder_id": list[0]["id"] }),
    ));
    assert_eq!(in_default["notes"].as_array().unwrap().len(), 1);
}

#[test]
fn edit_note_handles_unique_multi_and_zero_matches_and_persists() {
    let (ctx, id) = setup();
    let multi = call(
        &ctx,
        "edit_note",
        json!({ "uid": "n-1", "old_string": "alpha", "new_string": "beta" }),
    );
    assert!(!multi.ok);
    let multi_body = payload(&multi);
    assert_eq!(multi_body["occurrences"], 2);
    assert_eq!(multi_body["matches"].as_array().unwrap().len(), 2);
    assert_eq!(multi_body["matches"][0]["line"], 3);
    assert_eq!(multi_body["matches"][1]["line"], 5);

    let zero = call(
        &ctx,
        "edit_note",
        json!({ "uid": "n-1", "old_string": "不存在的文本", "new_string": "x" }),
    );
    assert!(!zero.ok);
    let zero_body = payload(&zero);
    assert_eq!(zero_body["occurrences"], 0);
    assert!(zero_body["candidates"].is_array());
    assert!(zero_body["headings"].is_array());
    assert!(zero_body["headings"][0]["title"] == "标题");

    // Selecting a single line narrows the scope so plain "alpha" is unique.
    let scoped = call(
        &ctx,
        "edit_note",
        json!({ "uid": "n-1", "old_string": "alpha", "new_string": "gamma", "start_line": 3, "end_line": 3 }),
    );
    assert!(scoped.ok, "{}", scoped.content);
    let scoped_body = payload(&scoped);
    assert_eq!(scoped_body["replaced"], 1);
    assert_eq!(scoped_body["occurrences"], 1);
    assert_eq!(scoped_body["old_start_line"], 3);
    assert!(scoped_body["diff"].as_str().unwrap().contains("-第一段 alpha"));
    assert!(scoped_body["diff"].as_str().unwrap().contains("+第一段 gamma"));
    assert!(scoped.mutated);
    assert_eq!(scoped.note_id, Some(id));
    assert_eq!(scoped.note_ids, vec![id]);

    let snapshot = current_snapshot(&ctx);
    assert!(snapshot.notes[0].markdown.contains("第一段 gamma"));
    assert!(snapshot.notes[0].markdown.contains("- 项目 alpha"));
    assert!(snapshot.notes[0].updated_at.as_str() > "2026-01-02T00:00:00.000Z");
    assert!(!snapshot.notes[0].attribution.is_empty());
    assert!(snapshot.version >= 2);

    // replace_all replaces both remaining "项目" occurrences in one patch.
    let all = call(
        &ctx,
        "edit_note",
        json!({ "note_id": id, "old_string": "项目", "new_string": "任务", "replace_all": true }),
    );
    assert!(all.ok, "{}", all.content);
    assert_eq!(payload(&all)["replaced"], 2);
    let snapshot = current_snapshot(&ctx);
    assert!(!snapshot.notes[0].markdown.contains("项目"));
    assert_eq!(snapshot.notes[0].markdown.matches("任务").count(), 2);

    // Heading scope restricts the search to that section.
    let heading_scope = call(
        &ctx,
        "edit_note",
        json!({ "uid": "n-1", "old_string": "第一段 gamma", "new_string": "第一段 delta", "heading": "标题" }),
    );
    assert!(heading_scope.ok, "{}", heading_scope.content);
    let missing_heading = call(
        &ctx,
        "edit_note",
        json!({ "uid": "n-1", "old_string": "x", "new_string": "y", "heading": "不存在" }),
    );
    assert!(!missing_heading.ok);
    assert!(payload(&missing_heading)["heading_candidates"].is_array());
}

#[test]
fn create_note_defaults_to_default_folder_and_update_renames_and_appends() {
    let (ctx, _id) = setup();
    let created = call(
        &ctx,
        "create_note",
        json!({ "title": "新笔记", "content": "# 新笔记\n\n正文" }),
    );
    assert!(created.ok, "{}", created.content);
    let created_body = payload(&created);
    let new_id = created_body["id"].as_i64().unwrap();
    assert!(new_id > 0);
    assert_eq!(created.created_note_id, Some(new_id));
    assert_eq!(created.note_ids, vec![new_id]);
    assert!(created.mutated);
    let default_folder_id = ctx
        .state
        .store
        .resolve_vault_node_id("u1", "f-default", true)
        .unwrap();
    assert_eq!(created_body["folder_id"], default_folder_id);

    let snapshot = current_snapshot(&ctx);
    assert_eq!(snapshot.notes.len(), 2);
    let note = snapshot
        .notes
        .iter()
        .find(|note| note.uid != "n-1")
        .unwrap();
    assert_eq!(note.parent_uid.as_deref(), Some("f-default"));
    assert_eq!(note.title, "新笔记");
    assert_eq!(note.markdown, "# 新笔记\n\n正文");
    assert_eq!(note.note_type, "text");
    assert!(!note.attribution.is_empty());

    // update_note append + rename.
    let updated = call(
        &ctx,
        "update_note",
        json!({ "note_id": new_id, "mode": "append", "content": "追加内容", "title": "改名后的笔记" }),
    );
    assert!(updated.ok, "{}", updated.content);
    let updated_body = payload(&updated);
    assert_eq!(updated_body["title"], "改名后的笔记");
    assert_eq!(updated_body["mode"], "append");
    let snapshot = current_snapshot(&ctx);
    let note = snapshot
        .notes
        .iter()
        .find(|note| note.uid != "n-1")
        .unwrap();
    assert_eq!(note.title, "改名后的笔记");
    assert_eq!(note.markdown, "# 新笔记\n\n正文\n\n追加内容");

    // Explicit folder_id places the note in that folder.
    let work_folder_id = ctx
        .state
        .store
        .resolve_vault_node_id("u1", "f-work", true)
        .unwrap();
    let in_work = call(
        &ctx,
        "create_note",
        json!({ "title": "工作笔记", "content": "工作内容", "folder_id": work_folder_id }),
    );
    assert!(in_work.ok, "{}", in_work.content);
    assert_eq!(payload(&in_work)["folder_id"], work_folder_id);
    let snapshot = current_snapshot(&ctx);
    let work = snapshot
        .notes
        .iter()
        .find(|note| note.title == "工作笔记")
        .unwrap();
    assert_eq!(work.parent_uid.as_deref(), Some("f-work"));

    let missing_folder = call(
        &ctx,
        "create_note",
        json!({ "title": "x", "folder_id": -999 }),
    );
    assert!(!missing_folder.ok);
    let blank_title = call(&ctx, "create_note", json!({ "title": "  " }));
    assert!(!blank_title.ok);
}

#[test]
fn replace_in_note_supports_occurrence_paragraph_and_heading_scopes() {
    let (ctx, id) = setup();
    let ambiguous = call(
        &ctx,
        "replace_in_note",
        json!({ "uid": "n-1", "old_text": "项目", "new_text": "任务" }),
    );
    assert!(!ambiguous.ok);
    assert_eq!(payload(&ambiguous)["occurrences"], 2);

    let occurrence = call(
        &ctx,
        "replace_in_note",
        json!({ "uid": "n-1", "old_text": "项目", "new_text": "任务", "occurrence": 2 }),
    );
    assert!(occurrence.ok, "{}", occurrence.content);
    assert_eq!(payload(&occurrence)["replaced"], 1);
    let snapshot = current_snapshot(&ctx);
    assert!(snapshot.notes[0].markdown.contains("- 项目 alpha"));
    assert!(snapshot.notes[0].markdown.contains("- 任务 beta"));

    let bad_occurrence = call(
        &ctx,
        "replace_in_note",
        json!({ "uid": "n-1", "old_text": "项目", "new_text": "x", "occurrence": 9 }),
    );
    assert!(!bad_occurrence.ok);
    assert_eq!(payload(&bad_occurrence)["occurrences"], 1);

    // Paragraph 3 is the bullet list block.
    let paragraph = call(
        &ctx,
        "replace_in_note",
        json!({ "note_id": id, "old_text": "项目", "new_text": "条目", "paragraph": 3 }),
    );
    assert!(paragraph.ok, "{}", paragraph.content);
    assert_eq!(payload(&paragraph)["scope"], "第 3 段");

    let heading = call(
        &ctx,
        "replace_in_note",
        json!({ "uid": "n-1", "old_text": "第一段 alpha", "new_text": "第一段 omega", "heading": "标题" }),
    );
    assert!(heading.ok, "{}", heading.content);
    assert_eq!(payload(&heading)["scope"], "标题「标题」");
    let missing_heading = call(
        &ctx,
        "replace_in_note",
        json!({ "uid": "n-1", "old_text": "x", "new_text": "y", "heading": "无此标题" }),
    );
    assert!(!missing_heading.ok);
    assert!(payload(&missing_heading)["heading_candidates"].is_array());
}

fn put_attachment(
    ctx: &ToolContext,
    user_id: &str,
    name: &str,
    mime: Option<&str>,
    data: &[u8],
) {
    let hash = blake3::hash(data).to_hex().to_string();
    ctx.state
        .store
        .put_vault_attachment(&crate::store::NewVaultAttachment {
            user_id,
            name,
            hash: &hash,
            mime,
            size: data.len() as i64,
            note_uid: Some("n-1"),
            data,
        })
        .unwrap();
}

fn replace_note_body(ctx: &ToolContext, old: &str, new: &str) {
    let replaced = call(
        ctx,
        "edit_note",
        json!({ "uid": "n-1", "old_string": old, "new_string": new }),
    );
    assert!(replaced.ok, "{}", replaced.content);
}

#[test]
fn read_note_hints_images_and_view_note_image_reads_server_attachments() {
    let (ctx, id) = setup();
    replace_note_body(
        &ctx,
        "# 标题\n\n第一段 alpha\n\n- 项目 alpha\n- 项目 beta\n",
        "# 九九乘法表\n\n最后一行：\n\n![乘法表](assets/table-1234abcd.png)\n",
    );
    let read = call(&ctx, "read_note", json!({ "uid": "n-1" }));
    assert!(read.ok, "{}", read.content);
    assert!(read.images.is_empty());
    let read_body = payload(&read);
    assert_eq!(read_body["images"][0]["href"], "assets/table-1234abcd.png");
    let hint = read_body["image_hint"].as_str().unwrap();
    assert!(hint.contains("view_note_image"));
    assert!(hint.contains("服务器"));
    assert!(read_body["content"]
        .as_str()
        .unwrap()
        .contains("![乘法表](assets/table-1234abcd.png)"));
    assert_eq!(tool_display_name("view_note_image"), "查看图片");

    let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\nfake-png-body";
    put_attachment(&ctx, "u1", "table-1234abcd.png", Some("image/png"), png_bytes);

    // Success: attachment bytes become a data URL for the next user message.
    let view = call(
        &ctx,
        "view_note_image",
        json!({ "uid": "n-1", "href": "assets/table-1234abcd.png" }),
    );
    assert!(view.ok, "{}", view.content);
    assert_eq!(view.summary, "查看笔记《笔记一》图片：table-1234abcd.png");
    assert_eq!(view.note_id, Some(id));
    assert_eq!(view.images.len(), 1);
    assert!(view.images[0].starts_with("data:image/png;base64,"));
    let view_body = payload(&view);
    assert_eq!(view_body["ok"], true);
    assert_eq!(view_body["attached"], true);
    assert_eq!(view_body["mime"], "image/png");
    assert_eq!(view_body["size"], png_bytes.len());
    assert_eq!(view_body["filename"], "table-1234abcd.png");
    assert_eq!(view_body["href"], "assets/table-1234abcd.png");
    assert_eq!(view_body["image_count"], 1);
    assert!(view_body["hint"].as_str().unwrap().contains("图片附件"));

    // Bare filename and index selection also resolve the same attachment.
    let by_name = call(
        &ctx,
        "view_note_image",
        json!({ "uid": "n-1", "href": "table-1234abcd.png" }),
    );
    assert!(by_name.ok, "{}", by_name.content);
    assert_eq!(by_name.images, view.images);
    let by_index = call(&ctx, "view_note_image", json!({ "uid": "n-1", "index": 1 }));
    assert!(by_index.ok, "{}", by_index.content);
    assert_eq!(by_index.images, view.images);

    // MIME falls back to the file extension when the record has none.
    put_attachment(&ctx, "u1", "photo.jpg", None, b"\xff\xd8\xffjpeg");
    replace_note_body(
        &ctx,
        "![乘法表](assets/table-1234abcd.png)",
        "![照片](assets/photo.jpg)",
    );
    let jpeg = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(jpeg.ok, "{}", jpeg.content);
    let jpeg_body = payload(&jpeg);
    assert_eq!(jpeg_body["mime"], "image/jpeg");
    assert!(jpeg.images[0].starts_with("data:image/jpeg;base64,"));

    // include_images=false refuses to attach image content.
    let no_images = execute_tool_with_options(
        &ctx,
        "view_note_image",
        &json!({ "uid": "n-1" }).to_string(),
        false,
    );
    assert!(!no_images.ok);
    assert!(no_images.images.is_empty());
    assert!(payload(&no_images)["reason"]
        .as_str()
        .unwrap()
        .contains("supports_images=false"));
    assert!(no_images.summary.contains("supports_images=false"));

    // Missing attachment -> clear Chinese reason, note id still reported.
    replace_note_body(
        &ctx,
        "![照片](assets/photo.jpg)",
        "![缺失](assets/missing.png)",
    );
    let missing = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(!missing.ok);
    assert!(missing.images.is_empty());
    assert_eq!(missing.note_id, Some(id));
    let missing_body = payload(&missing);
    assert_eq!(missing_body["attached"], false);
    let missing_reason = missing_body["reason"].as_str().unwrap();
    assert!(missing_reason.contains("未找到图片对应的笔记附件"));
    assert!(missing_reason.contains("missing.png"));
    assert!(missing_reason.contains("尚未同步到服务器"));

    // Another account's attachment is not readable.
    ctx.state
        .store
        .create_user("u2", "u2@example.com", "hash", 0)
        .unwrap();
    put_attachment(&ctx, "u2", "missing.png", Some("image/png"), png_bytes);
    let foreign = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(!foreign.ok);
    assert!(payload(&foreign)["reason"]
        .as_str()
        .unwrap()
        .contains("未找到图片对应的笔记附件"));

    // Non-image attachment -> unsupported format.
    put_attachment(&ctx, "u1", "doc.pdf", Some("application/pdf"), b"%PDF-1.4");
    replace_note_body(
        &ctx,
        "![缺失](assets/missing.png)",
        "![文档](assets/doc.pdf)",
    );
    let pdf = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(!pdf.ok);
    let pdf_reason = payload(&pdf)["reason"].as_str().unwrap().to_string();
    assert!(pdf_reason.contains("不支持的图片格式"));

    // Oversized image (> 4 MB) -> too-large reason.
    let big = vec![0u8; 4 * 1024 * 1024 + 1];
    put_attachment(&ctx, "u1", "big.png", Some("image/png"), &big);
    replace_note_body(&ctx, "![文档](assets/doc.pdf)", "![大图](assets/big.png)");
    let oversized = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(!oversized.ok);
    assert!(oversized.images.is_empty());
    let oversized_reason = payload(&oversized)["reason"].as_str().unwrap().to_string();
    assert!(oversized_reason.contains("图片过大"));
    assert!(oversized_reason.contains("4 MB"));

    // Empty attachment bytes -> clear error.
    put_attachment(&ctx, "u1", "empty.png", Some("image/png"), b"");
    replace_note_body(&ctx, "![大图](assets/big.png)", "![空图](assets/empty.png)");
    let empty = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(!empty.ok);
    assert!(payload(&empty)["reason"]
        .as_str()
        .unwrap()
        .contains("图片内容为空"));

    // Remote URLs are not fetched.
    replace_note_body(
        &ctx,
        "![空图](assets/empty.png)",
        "![远程](https://example.com/a.png)",
    );
    let remote = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(!remote.ok);
    assert!(payload(&remote)["reason"]
        .as_str()
        .unwrap()
        .contains("远程图片未读取"));

    // Inline data URL images work even on the server.
    let inline = "data:image/png;base64,iVBORw0KGgo=";
    replace_note_body(
        &ctx,
        "![远程](https://example.com/a.png)",
        &format!("![内联]({inline})"),
    );
    let view = call(&ctx, "view_note_image", json!({ "uid": "n-1" }));
    assert!(view.ok, "{}", view.content);
    assert_eq!(view.images, vec![inline.to_string()]);

    // No image references -> friendly failure.
    let plain = call(
        &ctx,
        "create_note",
        json!({ "title": "纯文本", "content": "没有图片" }),
    );
    assert!(plain.ok);
    let plain_id = payload(&plain)["id"].as_i64().unwrap();
    let none = call(&ctx, "view_note_image", json!({ "note_id": plain_id }));
    assert!(!none.ok);
    assert!(payload(&none)["error"].as_str().unwrap().contains("没有图片"));
    let plain_read = call(&ctx, "read_note", json!({ "note_id": plain_id }));
    assert!(plain_read.ok);
    assert!(plain_read.images.is_empty());
    assert!(payload(&plain_read).get("images").is_none());
}
