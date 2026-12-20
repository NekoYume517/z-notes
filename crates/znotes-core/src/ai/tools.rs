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
            "读取指定笔记的完整 Markdown 正文与元信息。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "笔记的数字 id" }
                },
                "required": ["note_id"],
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
            "修改已有笔记的正文：mode=replace 替换整篇正文，mode=append 在原文末尾追加内容；可选同时重命名标题。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "要修改的笔记 id" },
                    "mode": {
                        "type": "string",
                        "enum": ["replace", "append"],
                        "description": "replace 替换整篇正文（默认）；append 追加到末尾"
                    },
                    "content": { "type": "string", "description": "新的正文（replace）或追加内容（append）" },
                    "title": { "type": "string", "description": "新的标题（可选，不传则不改标题）" }
                },
                "required": ["note_id", "content"],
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

fn tool_read_note(conn: &Connection, args: &Value) -> ToolExecution {
    let Some(note_id) = arg_i64(args, "note_id") else {
        return failure("read_note", "缺少 note_id");
    };
    match note::get_note(conn, note_id) {
        Ok(note) => match note_markdown(conn, note_id) {
            Ok(markdown) => {
                let truncated = markdown.chars().count() > READ_NOTE_CHAR_LIMIT;
                let body: String = if truncated {
                    markdown.chars().take(READ_NOTE_CHAR_LIMIT).collect()
                } else {
                    markdown
                };
                let title = note.node.title.clone();
                success(
                    "read_note",
                    json!({
                        "ok": true,
                        "id": note.node.id,
                        "title": title,
                        "folder_id": note.node.parent_id,
                        "created_at": note.node.created_at,
                        "updated_at": note.node.updated_at,
                        "markdown": body,
                        "truncated": truncated,
                    }),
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
    let Some(note_id) = arg_i64(args, "note_id") else {
        return failure("update_note", "缺少 note_id");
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
        other => failure(other, format!("未知工具：{other}")),
    }
}
