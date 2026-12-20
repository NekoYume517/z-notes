//! Built-in note tools the AI assistant can call from the Rust layer.
//!
//! Every tool runs directly against the open vault's SQLite connection:
//! reading, searching (the existing FTS engine), creating and updating notes
//! all reuse the same core APIs the UI uses (`tree`, `note`, `recovery`,
//! `index::query`), so an AI edit gets the same block layout, link reindexing,
//! inline-tag sync and `updated_at` bump as a save from the editor.
//!
//! The module is pure (no HTTP, no Tauri), which keeps the agent loop fully
//! testable with a mock transport.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::db::block::blocks_for_node;
use crate::db::Node;
use crate::index::query::{self as core_query, QueryPage};
use crate::note;
use crate::recovery;
use crate::search::SearchOptions;
use crate::tree;

/// Maximum characters of a note body returned by `read_note` (the rest is
/// reported as truncated so the model can ask for targeted searches instead).
pub const READ_NOTE_CHAR_LIMIT: usize = 60_000;

/// Structured result of one tool invocation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolExecution {
    /// Whether the tool succeeded.
    pub ok: bool,
    /// JSON string returned to the model as the `tool` message content.
    pub content: String,
    /// Short human-readable summary for the UI tool card.
    pub summary: String,
    /// True for tools that changed the vault (create / update).
    pub mutated: bool,
    /// Note id touched by the call, when applicable.
    pub note_id: Option<i64>,
    /// New note id created by `create_note`.
    pub created_note_id: Option<i64>,
    /// All note ids touched by this call (e.g. a JS batch touching several
    /// notes). Empty for read-only tools.
    #[serde(default)]
    pub note_ids: Vec<i64>,
}

/// Chinese display name for a tool (used in summaries and the UI).
pub fn tool_display_name(name: &str) -> &'static str {
    match name {
        "list_folders" => "查看文件夹",
        "list_notes" => "查看笔记列表",
        "search_notes" => "检索笔记",
        "read_note" => "读取笔记",
        "create_note" => "创建笔记",
        "update_note" => "修改笔记",
        "replace_in_note" => "替换笔记内容",
        "run_javascript" => "执行代码",
        _ => "调用工具",
    }
}

/// OpenAI `tools` array describing every built-in tool.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        tool(
            "list_folders",
            "列出笔记库中的所有文件夹（含 id、名称与完整路径）。在需要选择创建/移动笔记的目标文件夹时调用。",
            json!({
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }),
        ),
        tool(
            "list_notes",
            "列出笔记库中的笔记（按最近更新排序）。可按文件夹筛选，返回 id、标题、所属文件夹与更新时间。",
            json!({
                "type": "object",
                "properties": {
                    "folder_id": { "type": "integer", "description": "只列出该文件夹内的笔记（可选）" },
                    "limit": { "type": "integer", "description": "返回数量，默认 20，最大 50" }
                },
                "additionalProperties": false
            }),
        ),
        tool(
            "search_notes",
            "在笔记库中全文检索（标题、正文、标签、附件 OCR），返回匹配的笔记 id、标题与匹配片段。",
            json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "搜索关键词或短语" },
                    "limit": { "type": "integer", "description": "返回数量，默认 8，最大 20" }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        ),
        tool(
            "read_note",
            "读取指定笔记的 Markdown 正文与元信息。正文超过 60,000 字符时会截断（truncated=true）；需要修改长笔记的局部内容时请使用 replace_in_note，无需先读完整篇。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "笔记的数字 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" }
                },
                "additionalProperties": false
            }),
        ),
        tool(
            "create_note",
            "在指定文件夹中新建一篇笔记（未指定文件夹时放入「默认」文件夹）。返回新笔记的 id、标题与文件夹。",
            json!({
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "新笔记的标题（不能为空）" },
                    "content": { "type": "string", "description": "笔记正文（Markdown），可为空" },
                    "folder_id": { "type": "integer", "description": "目标文件夹 id（可选，默认「默认」文件夹）" }
                },
                "required": ["title"],
                "additionalProperties": false
            }),
        ),
        tool(
            "update_note",
            "修改已有笔记的正文：mode=replace 替换整篇正文，mode=append 在原文末尾追加内容；可选同时重命名标题。注意 replace 会整篇覆盖，长笔记局部修改请改用 replace_in_note。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "要修改的笔记 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" },
                    "mode": {
                        "type": "string",
                        "enum": ["replace", "append"],
                        "description": "replace 替换整篇正文（默认）；append 追加到末尾"
                    },
                    "content": { "type": "string", "description": "新的正文（replace）或追加内容（append）" },
                    "title": { "type": "string", "description": "新的标题（可选，不传则不改标题）" }
                },
                "required": ["content"],
                "additionalProperties": false
            }),
        ),
        tool(
            "replace_in_note",
            "在笔记中按旧文本精确查找并替换为新文本（不需要先读完整篇，适合长笔记的局部修改）。默认要求唯一匹配；多处匹配时用 occurrence（第几处，从 1 开始）或 all=true（全部替换），也可用 heading（只在指定标题的章节内查找）或 paragraph（只在第 N 段内查找）限定范围。找不到或多处匹配时会返回错误和候选位置。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "要修改的笔记 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" },
                    "old_text": { "type": "string", "description": "要查找的原始文本（精确匹配，包含空白/换行）" },
                    "new_text": { "type": "string", "description": "替换后的新文本（空字符串表示删除）" },
                    "occurrence": { "type": "integer", "description": "只替换第几处匹配（从 1 开始，可选）" },
                    "all": { "type": "boolean", "description": "替换范围内全部匹配（可选，默认 false）" },
                    "heading": { "type": "string", "description": "只在指定标题（不含 # 号的标题文本）的章节内查找（可选）" },
                    "paragraph": { "type": "integer", "description": "只在第 N 段（按空行分块，从 1 开始）内查找（可选）" }
                },
                "required": ["old_text", "new_text"],
                "additionalProperties": false
            }),
        ),
        tool(
            "run_javascript",
            "在隔离的 JavaScript 沙箱（Web Worker，无 DOM/本地存储/本地文件访问）中执行一段异步 JS 代码，适合批量搜索替换、解析网页结果并写回笔记等复杂任务。用 return 返回结果，console.log 输出日志。沙箱提供：fetch(url, options)（仅 http/https，桌面端经本地代理绕过 CORS；返回 {status, ok, headers, text(), json()}）、notes.search(query, opts)、notes.read(idOrUid)、notes.replace(idOrUid, oldText, newText, opts)、notes.update(idOrUid, content, opts)、notes.create({title, content, folder_id})、notes.listFolders()、notes.listNotes(opts)。限制：执行超时 10 秒，输出与返回值有长度上限。安全提示：执行前请确认用户意图；notes 修改会真实写入笔记（可撤销/进历史），不要执行删除性、破坏性或泄露隐私的代码。",
            json!({
                "type": "object",
                "properties": {
                    "code": { "type": "string", "description": "要执行的 JavaScript 代码（支持 await 与 return）" }
                },
                "required": ["code"],
                "additionalProperties": false
            }),
        ),
    ]
}

fn tool(name: &str, description: &str, parameters: Value) -> Value {
    json!({
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": parameters,
        }
    })
}

fn failure(name: &str, message: impl Into<String>) -> ToolExecution {
    let message = message.into();
    let content = json!({ "ok": false, "error": message }).to_string();
    ToolExecution {
        ok: false,
        content,
        summary: format!("{}失败：{message}", tool_display_name(name)),
        mutated: false,
        note_id: None,
        created_note_id: None,
        note_ids: Vec::new(),
    }
}

fn success(name: &str, payload: Value, summary: String, mutated: bool, note_id: Option<i64>, created: Option<i64>) -> ToolExecution {
    let _ = name;
    ToolExecution {
        ok: true,
        content: payload.to_string(),
        summary,
        mutated,
        note_id,
        created_note_id: created,
        note_ids: note_id.into_iter().chain(created).collect(),
    }
}

fn arg_i64(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_f64().map(|n| n as i64))
            .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
    })
}

fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Render a note's stored blocks as Markdown (single paragraph blocks hold the
/// whole body; legacy multi-block notes are joined with blank lines).
pub fn note_markdown(conn: &Connection, note_id: i64) -> Result<String, String> {
    let blocks = blocks_for_node(conn, note_id).map_err(|error| error.to_string())?;
    let mut parts: Vec<String> = blocks
        .into_iter()
        .filter(|block| block.parent_block_id.is_none())
        .map(|block| block.content)
        .collect();
    if parts.len() == 1 {
        return Ok(parts.remove(0));
    }
    Ok(parts.join("\n\n"))
}

fn folder_paths(conn: &Connection) -> Result<(Vec<Node>, std::collections::HashMap<i64, String>), String> {
    let entries = tree::list_tree(conn).map_err(|error| error.to_string())?;
    let folders: Vec<Node> = entries
        .into_iter()
        .filter(|entry| entry.node.node_type == "folder")
        .map(|entry| entry.node)
        .collect();
    let mut by_id: std::collections::HashMap<i64, Node> = std::collections::HashMap::new();
    for folder in &folders {
        by_id.insert(folder.id, folder.clone());
    }
    let mut paths = std::collections::HashMap::new();
    for folder in &folders {
        let mut names = Vec::new();
        let mut cursor = Some(folder.id);
        let mut guard = 0;
        while let Some(id) = cursor {
            guard += 1;
            if guard > 64 {
                break;
            }
            let Some(node) = by_id.get(&id) else {
                break;
            };
            names.push(if node.title.trim().is_empty() {
                "未命名".to_string()
            } else {
                node.title.clone()
            });
            cursor = node.parent_id;
        }
        names.reverse();
        paths.insert(folder.id, names.join(" / "));
    }
    Ok((folders, paths))
}

fn tool_list_folders(conn: &Connection) -> ToolExecution {
    match folder_paths(conn) {
        Ok((folders, paths)) => {
            let list: Vec<Value> = folders
                .iter()
                .map(|folder| {
                    json!({
                        "id": folder.id,
                        "title": folder.title,
                        "path": paths.get(&folder.id).cloned().unwrap_or_default(),
                    })
                })
                .collect();
            let count = list.len();
            success(
                "list_folders",
                json!({ "ok": true, "folders": list }),
                format!("查看文件夹（{count} 个）"),
                false,
                None,
                None,
            )
        }
        Err(error) => failure("list_folders", error),
    }
}

fn tool_list_notes(conn: &Connection, args: &Value) -> ToolExecution {
    let folder_id = arg_i64(args, "folder_id");
    let limit = arg_i64(args, "limit").unwrap_or(20).clamp(1, 50);
    let (_, paths) = match folder_paths(conn) {
        Ok(value) => value,
        Err(error) => return failure("list_notes", error),
    };
    let result = (|| -> Result<Vec<Value>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT id, parent_id, title, updated_at FROM nodes \
                 WHERE type = 'note' AND deleted = 0 AND (?1 IS NULL OR parent_id = ?1) \
                 ORDER BY updated_at DESC, id DESC LIMIT ?2",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![folder_id, limit], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        let mut notes = Vec::new();
        for row in rows {
            let (id, parent_id, title, updated_at) = row.map_err(|error| error.to_string())?;
            notes.push(json!({
                "id": id,
                "title": title,
                "folder_id": parent_id,
                "folder_path": parent_id.and_then(|id| paths.get(&id).cloned()).unwrap_or_default(),
                "updated_at": updated_at,
            }));
        }
        Ok(notes)
    })();
    match result {
        Ok(notes) => {
            let count = notes.len();
            success(
                "list_notes",
                json!({ "ok": true, "notes": notes }),
                format!("查看笔记列表（{count} 篇）"),
                false,
                None,
                None,
            )
        }
        Err(error) => failure("list_notes", error),
    }
}

fn tool_search_notes(conn: &Connection, args: &Value) -> ToolExecution {
    let query = arg_str(args, "query").unwrap_or_default();
    let query = query.trim().to_string();
    if query.is_empty() {
        return failure("search_notes", "搜索关键词不能为空");
    }
    let limit = arg_i64(args, "limit").unwrap_or(8).clamp(1, 20) as u32;
    let page: Result<QueryPage, _> =
        core_query::search_notes_with_options(conn, &query, limit, None, &SearchOptions::default());
    match page {
        Ok(page) => {
            let hits: Vec<Value> = page
                .items
                .iter()
                .map(|hit| {
                    let snippet = hit
                        .targets
                        .first()
                        .map(|target| target.snippet.clone())
                        .unwrap_or_else(|| hit.snippet.clone());
                    json!({
                        "id": hit.node_id,
                        "title": hit.title,
                        "matched": hit.matched.as_str(),
                        "snippet": snippet,
                    })
                })
                .collect();
            let count = hits.len();
            success(
                "search_notes",
                json!({ "ok": true, "query": query, "hits": hits }),
                format!("检索「{query}」：{count} 条结果"),
                false,
                None,
                None,
            )
        }
        Err(error) => failure("search_notes", error.to_string()),
    }
}

fn resolve_note_id(conn: &Connection, args: &Value) -> Result<i64, String> {
    if let Some(note_id) = arg_i64(args, "note_id") {
        return Ok(note_id);
    }
    if let Some(uid) = arg_str(args, "uid").map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        let found: Option<i64> = conn
            .query_row(
                "SELECT id FROM nodes WHERE uid = ?1 AND type = 'note' AND deleted = 0",
                [&uid],
                |row| row.get(0),
            )
            .ok();
        return found.ok_or_else(|| format!("未找到 uid 为 {uid} 的笔记"));
    }
    Err("缺少 note_id 或 uid".to_string())
}

fn tool_read_note(conn: &Connection, args: &Value) -> ToolExecution {
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure("read_note", error),
    };
    match note::get_note(conn, note_id) {
        Ok(note) => match note_markdown(conn, note_id) {
            Ok(markdown) => {
                let total_chars = markdown.chars().count();
                let truncated = total_chars > READ_NOTE_CHAR_LIMIT;
                let body: String = if truncated {
                    markdown.chars().take(READ_NOTE_CHAR_LIMIT).collect()
                } else {
                    markdown
                };
                let title = note.node.title.clone();
                let mut payload = json!({
                    "ok": true,
                    "id": note.node.id,
                    "title": title,
                    "folder_id": note.node.parent_id,
                    "created_at": note.node.created_at,
                    "updated_at": note.node.updated_at,
                    "markdown": body,
                    "truncated": truncated,
                    "total_chars": total_chars,
                    "shown_chars": if truncated { READ_NOTE_CHAR_LIMIT } else { total_chars },
                });
                if truncated {
                    payload["hint"] = json!(
                        "正文已截断，未显示后面的内容。修改长笔记的局部内容请使用 replace_in_note（按 old_text 精确替换，可指定 occurrence/all/heading/paragraph），不要用 update_note 的 replace 整篇覆盖，以免丢失未读内容。"
                    );
                }
                success(
                    "read_note",
                    payload,
                    format!("读取笔记《{}》", if title.trim().is_empty() { "未命名" } else { &title }),
                    false,
                    Some(note.node.id),
                    None,
                )
            }
            Err(error) => failure("read_note", error),
        },
        Err(error) => failure("read_note", error.to_string()),
    }
}

fn tool_create_note(conn: &Connection, args: &Value) -> ToolExecution {
    let title = arg_str(args, "title").unwrap_or_default();
    let title = title.trim().to_string();
    if title.is_empty() {
        return failure("create_note", "笔记标题不能为空");
    }
    let content = arg_str(args, "content").unwrap_or_default();
    let folder_id = match arg_i64(args, "folder_id") {
        Some(id) => Some(id),
        None => match crate::default_folder::ensure_default_folder(conn) {
            Ok(folder) => Some(folder.id),
            Err(error) => return failure("create_note", error.to_string()),
        },
    };
    match note::create_note(conn, folder_id, &title, Some(&content)) {
        Ok(note) => {
            let id = note.node.id;
            success(
                "create_note",
                json!({
                    "ok": true,
                    "id": id,
                    "title": note.node.title,
                    "folder_id": note.node.parent_id,
                }),
                format!("创建笔记《{title}》"),
                true,
                Some(id),
                Some(id),
            )
        }
        Err(error) => failure("create_note", error.to_string()),
    }
}

fn tool_update_note(conn: &Connection, args: &Value) -> ToolExecution {
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure("update_note", error),
    };
    let mode = arg_str(args, "mode").unwrap_or_else(|| "replace".to_string());
    let mode = if mode.eq_ignore_ascii_case("append") {
        "append"
    } else {
        "replace"
    };
    let Some(content) = arg_str(args, "content") else {
        return failure("update_note", "缺少 content");
    };
    let existing = match note::get_note(conn, note_id) {
        Ok(note) => note,
        Err(error) => return failure("update_note", error.to_string()),
    };
    let old_markdown = match note_markdown(conn, note_id) {
        Ok(markdown) => markdown,
        Err(error) => return failure("update_note", error),
    };
    let new_markdown = if mode == "append" {
        if old_markdown.trim().is_empty() {
            content
        } else {
            format!("{}\n\n{}", old_markdown.trim_end(), content)
        }
    } else {
        content
    };
    if let Err(error) = recovery::save_note_body(conn, note_id, &new_markdown, None) {
        return failure("update_note", error.to_string());
    }
    let new_title = arg_str(args, "title")
        .map(|title| title.trim().to_string())
        .filter(|title| !title.is_empty());
    if let Some(title) = &new_title {
        if title != &existing.node.title {
            if let Err(error) = tree::rename_node(conn, note_id, title) {
                return failure("update_note", error.to_string());
            }
        }
    }
    let final_node = crate::db::get_node(conn, note_id)
        .ok()
        .flatten()
        .unwrap_or(existing.node.clone());
    let action = if mode == "append" { "追加" } else { "替换" };
    success(
        "update_note",
        json!({
            "ok": true,
            "id": note_id,
            "title": final_node.title,
            "mode": mode,
            "updated_at": final_node.updated_at,
            "chars": new_markdown.chars().count(),
        }),
        format!("修改笔记《{}》（{action}正文）", if final_node.title.trim().is_empty() { "未命名" } else { &final_node.title }),
        true,
        Some(note_id),
        None,
    )
}

fn failure_with_details(name: &str, message: impl Into<String>, details: Value) -> ToolExecution {
    let message = message.into();
    let mut payload = json!({ "ok": false, "error": message });
    if let (Some(target), Some(extra)) = (payload.as_object_mut(), details.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
    ToolExecution {
        ok: false,
        content: payload.to_string(),
        summary: format!("{}失败：{message}", tool_display_name(name)),
        mutated: false,
        note_id: None,
        created_note_id: None,
        note_ids: Vec::new(),
    }
}

/// Byte ranges of blank-line separated blocks (respecting fenced code blocks),
/// with trailing whitespace trimmed. Used by `replace_in_note`'s `paragraph`.
fn paragraph_ranges(markdown: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut block_start: Option<usize> = None;
    let mut fence: Option<String> = None;
    let mut offset = 0usize;
    for line in markdown.split_inclusive('\n') {
        let line_start = offset;
        let line_end = offset + line.len();
        let without_nl = line.trim_end_matches(['\n', '\r']);
        let trimmed = without_nl.trim();
        let is_fence = trimmed.starts_with("```") || trimmed.starts_with("~~~");
        if let Some(marker) = fence.clone() {
            if block_start.is_none() {
                block_start = Some(line_start);
            }
            if is_fence && trimmed.starts_with(marker.as_str()) {
                fence = None;
            }
        } else if is_fence {
            fence = Some(trimmed.chars().take(3).collect());
            if block_start.is_none() {
                block_start = Some(line_start);
            }
        } else if trimmed.is_empty() {
            if let Some(start) = block_start.take() {
                let mut end = line_start;
                let bytes = markdown.as_bytes();
                while end > start && bytes[end - 1].is_ascii_whitespace() {
                    end -= 1;
                }
                if end > start {
                    ranges.push((start, end));
                }
            }
        } else if block_start.is_none() {
            block_start = Some(line_start);
        }
        offset = line_end;
    }
    if let Some(start) = block_start.take() {
        let mut end = markdown.len();
        let bytes = markdown.as_bytes();
        while end > start && bytes[end - 1].is_ascii_whitespace() {
            end -= 1;
        }
        if end > start {
            ranges.push((start, end));
        }
    }
    ranges
}

struct HeadingLine {
    line_start: usize,
    level: usize,
    text: String,
}

fn heading_lines(markdown: &str) -> Vec<HeadingLine> {
    let mut headings = Vec::new();
    let mut fence: Option<String> = None;
    let mut offset = 0usize;
    for line in markdown.split_inclusive('\n') {
        let line_start = offset;
        offset += line.len();
        let trimmed = line.trim_end_matches(['\n', '\r']).trim();
        let is_fence = trimmed.starts_with("```") || trimmed.starts_with("~~~");
        if let Some(marker) = fence.clone() {
            if is_fence && trimmed.starts_with(marker.as_str()) {
                fence = None;
            }
            continue;
        }
        if is_fence {
            fence = Some(trimmed.chars().take(3).collect());
            continue;
        }
        let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
        if !(1..=6).contains(&hashes) {
            continue;
        }
        let rest = &trimmed[hashes..];
        if !(rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t')) {
            continue;
        }
        let text = rest.trim().trim_end_matches('#').trim().to_string();
        headings.push(HeadingLine {
            line_start,
            level: hashes,
            text,
        });
    }
    headings
}

fn heading_section_range(markdown: &str, wanted: &str) -> Result<(usize, usize, String), (String, Vec<String>)> {
    let needle = wanted.trim().trim_start_matches('#').trim();
    if needle.is_empty() {
        return Err(("heading 不能为空".to_string(), Vec::new()));
    }
    let headings = heading_lines(markdown);
    let found = headings
        .iter()
        .position(|heading| heading.text == needle)
        .or_else(|| {
            let lower = needle.to_lowercase();
            headings
                .iter()
                .position(|heading| heading.text.to_lowercase() == lower)
        });
    let Some(index) = found else {
        let candidates: Vec<String> = headings
            .iter()
            .filter(|heading| !heading.text.trim().is_empty())
            .take(20)
            .map(|heading| heading.text.clone())
            .collect();
        return Err((
            format!("未找到标题「{needle}」"),
            candidates,
        ));
    };
    let target = &headings[index];
    let end = headings
        .iter()
        .skip(index + 1)
        .find(|heading| heading.level <= target.level)
        .map(|heading| heading.line_start)
        .unwrap_or(markdown.len());
    Ok((target.line_start, end, target.text.clone()))
}

fn char_index_at(text: &str, byte_offset: usize) -> usize {
    text[..byte_offset].chars().count()
}

fn line_col_at(text: &str, byte_offset: usize) -> (usize, usize) {
    let before = &text[..byte_offset];
    let line = before.matches('\n').count() + 1;
    let line_start = before.rfind('\n').map(|index| index + 1).unwrap_or(0);
    let col = before[line_start..].chars().count() + 1;
    (line, col)
}

fn snippet_around(text: &str, byte_start: usize, byte_end: usize, radius_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    let start_char = char_index_at(text, byte_start);
    let end_char = char_index_at(text, byte_end);
    let from = start_char.saturating_sub(radius_chars);
    let to = (end_char + radius_chars).min(chars.len());
    let mut out = String::new();
    if from > 0 {
        out.push('…');
    }
    out.extend(chars[from..to].iter());
    if to < chars.len() {
        out.push('…');
    }
    out.replace('\n', "\\n")
}

fn tool_replace_in_note(conn: &Connection, args: &Value) -> ToolExecution {
    let name = "replace_in_note";
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure(name, error),
    };
    let Some(old_text) = arg_str(args, "old_text") else {
        return failure(name, "缺少 old_text");
    };
    if old_text.is_empty() {
        return failure(name, "old_text 不能为空");
    }
    let Some(new_text) = arg_str(args, "new_text") else {
        return failure(name, "缺少 new_text");
    };
    if old_text == new_text {
        return failure(name, "old_text 与 new_text 相同，无需替换");
    }
    let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
    let occurrence = arg_i64(args, "occurrence");
    if all && occurrence.is_some() {
        return failure(name, "all 与 occurrence 不能同时使用");
    }
    if let Some(value) = occurrence {
        if value < 1 {
            return failure(name, "occurrence 必须是从 1 开始的整数");
        }
    }
    let heading = arg_str(args, "heading").map(|value| value.trim().to_string()).filter(|value| !value.is_empty());
    let paragraph = arg_i64(args, "paragraph");
    if heading.is_some() && paragraph.is_some() {
        return failure(name, "heading 与 paragraph 只能指定一个");
    }

    let existing = match note::get_note(conn, note_id) {
        Ok(note) => note,
        Err(error) => return failure(name, error.to_string()),
    };
    let markdown = match note_markdown(conn, note_id) {
        Ok(markdown) => markdown,
        Err(error) => return failure(name, error),
    };

    let (scope_start, scope_end, scope_label) = if let Some(wanted) = heading.as_deref() {
        match heading_section_range(&markdown, wanted) {
            Ok((start, end, matched)) => (start, end, format!("标题「{matched}」")),
            Err((message, candidates)) => {
                return failure_with_details(
                    name,
                    message,
                    json!({ "heading_candidates": candidates }),
                );
            }
        }
    } else if let Some(index) = paragraph {
        let ranges = paragraph_ranges(&markdown);
        if index < 1 || index as usize > ranges.len() {
            return failure_with_details(
                name,
                format!("段落编号 {index} 超出范围（共 {} 段）", ranges.len()),
                json!({ "paragraph_count": ranges.len() }),
            );
        }
        let (start, end) = ranges[(index - 1) as usize];
        (start, end, format!("第 {index} 段"))
    } else {
        (0, markdown.len(), "整篇笔记".to_string())
    };

    let scope = &markdown[scope_start..scope_end];
    let offsets: Vec<usize> = scope.match_indices(&old_text).map(|(offset, _)| offset).collect();
    if offsets.is_empty() {
        return failure_with_details(
            name,
            format!("在{scope_label}中未找到要替换的文本"),
            json!({ "occurrences": 0, "scope": scope_label }),
        );
    }
    let candidate_payload = |offsets: &[usize]| -> Value {
        let list: Vec<Value> = offsets
            .iter()
            .take(10)
            .enumerate()
            .map(|(index, offset)| {
                let absolute = scope_start + *offset;
                let (line, column) = line_col_at(&markdown, absolute);
                json!({
                    "occurrence": index + 1,
                    "line": line,
                    "column": column,
                    "snippet": snippet_around(&markdown, absolute, absolute + old_text.len(), 40),
                })
            })
            .collect();
        json!({
            "occurrences": offsets.len(),
            "scope": scope_label,
            "matches": list,
            "matches_truncated": offsets.len() > 10,
        })
    };

    let selected: Vec<usize> = if all {
        offsets.clone()
    } else if let Some(value) = occurrence {
        let index = (value - 1) as usize;
        if index >= offsets.len() {
            return failure_with_details(
                name,
                format!(
                    "在{scope_label}中共找到 {} 处匹配，occurrence={value} 超出范围",
                    offsets.len()
                ),
                candidate_payload(&offsets),
            );
        }
        vec![offsets[index]]
    } else if offsets.len() == 1 {
        vec![offsets[0]]
    } else {
        return failure_with_details(
            name,
            format!(
                "在{scope_label}中共找到 {} 处匹配，请用 occurrence（第几处）或 all=true 指定，或用 heading / paragraph 缩小范围",
                offsets.len()
            ),
            candidate_payload(&offsets),
        );
    };

    let first_old_abs = scope_start + selected[0];
    let before_snippet = snippet_around(&markdown, first_old_abs, first_old_abs + old_text.len(), 40);

    let mut new_markdown = String::with_capacity(
        markdown.len() + selected.len() * new_text.len(),
    );
    new_markdown.push_str(&markdown[..scope_start]);
    let mut last = 0usize;
    for offset in &selected {
        new_markdown.push_str(&scope[last..*offset]);
        new_markdown.push_str(&new_text);
        last = offset + old_text.len();
    }
    new_markdown.push_str(&scope[last..]);
    new_markdown.push_str(&markdown[scope_end..]);

    let first_new_abs = scope_start
        + selected[0]
        + selected
            .iter()
            .take_while(|offset| **offset < selected[0])
            .count()
            .saturating_mul(0);
    // The first replacement's position in the new document shifts only by the
    // earlier replacements inside the same scope (there are none before the
    // first selected offset), so its absolute byte offset is unchanged.
    let after_snippet = snippet_around(
        &new_markdown,
        first_new_abs,
        first_new_abs + new_text.len(),
        40,
    );

    if let Err(error) = recovery::save_note_body(conn, note_id, &new_markdown, None) {
        return failure(name, error.to_string());
    }
    let final_node = crate::db::get_node(conn, note_id)
        .ok()
        .flatten()
        .unwrap_or(existing.node.clone());
    let title = if final_node.title.trim().is_empty() {
        "未命名".to_string()
    } else {
        final_node.title.clone()
    };
    let replaced = selected.len();
    success(
        name,
        json!({
            "ok": true,
            "id": note_id,
            "title": title,
            "replaced": replaced,
            "occurrences": offsets.len(),
            "scope": scope_label,
            "before": before_snippet,
            "after": after_snippet,
            "updated_at": final_node.updated_at,
            "chars": new_markdown.chars().count(),
        }),
        format!("替换笔记《{title}》（{replaced} 处）"),
        true,
        Some(note_id),
        None,
    )
}

/// Execute one tool call by name with a raw JSON argument string.
///
/// Unknown tools and malformed arguments return a failed [`ToolExecution`]
/// whose `content` is a JSON error object the model can recover from; this
/// function never panics on model output.
pub fn execute_tool(conn: &Connection, name: &str, arguments: &str) -> ToolExecution {
    let args: Value = if arguments.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str::<Value>(arguments) {
            Ok(value) if value.is_object() => value,
            Ok(_) => return failure(name, "工具参数必须是 JSON 对象"),
            Err(error) => return failure(name, format!("工具参数不是合法 JSON：{error}")),
        }
    };
    match name {
        "list_folders" => tool_list_folders(conn),
        "list_notes" => tool_list_notes(conn, &args),
        "search_notes" => tool_search_notes(conn, &args),
        "read_note" => tool_read_note(conn, &args),
        "create_note" => tool_create_note(conn, &args),
        "update_note" => tool_update_note(conn, &args),
        "replace_in_note" => tool_replace_in_note(conn, &args),
        "run_javascript" => failure(
            "run_javascript",
            "run_javascript 需要在客户端沙箱中执行（当前调用环境不支持）",
        ),
        other => failure(other, format!("未知工具：{other}")),
    }
}
