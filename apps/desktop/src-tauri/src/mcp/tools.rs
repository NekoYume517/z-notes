//! Note tools exposed over the local MCP channel.
//!
//! Every tool runs against the vault's SQLite database through the same core
//! APIs the desktop UI uses (`tree`, `note`, `recovery`, `index::query`,
//! `tags`), so an edit made by an external agent gets the same block layout,
//! link re-indexing, inline-tag sync and `updated_at` bump as a save from the
//! editor. The module is pure (no HTTP, no Tauri) so it is fully unit-testable.

use std::collections::HashMap;

use rusqlite::Connection;
use serde_json::{json, Value};
use znotes_core::db::block::blocks_for_node;
use znotes_core::db::{open_db, Node};
use znotes_core::index::query as core_query;
use znotes_core::note;
use znotes_core::recovery::{self, RecoveryError};
use znotes_core::search::SearchOptions;
use znotes_core::tags as core_tags;
use znotes_core::tree;

/// Maximum characters of numbered content returned by one `read_note` call.
pub const READ_NOTE_CHAR_LIMIT: usize = 60_000;
/// Default number of lines returned by `read_note`.
pub const READ_NOTE_DEFAULT_LINES: usize = 200;
/// Maximum number of lines returned by one `read_note` call.
pub const READ_NOTE_MAX_LINES: usize = 2000;

/// Tools that mutate the vault (rejected in read-only mode).
pub const MUTATING_TOOLS: [&str; 6] = [
    "create_note",
    "update_note",
    "rename_note",
    "move_note",
    "add_tag",
    "remove_tag",
];

/// Every tool name this server exposes.
pub const TOOL_NAMES: [&str; 13] = [
    "list_folders",
    "get_tree",
    "list_notes",
    "search_notes",
    "read_note",
    "get_note_outline",
    "list_tags",
    "create_note",
    "update_note",
    "rename_note",
    "move_note",
    "add_tag",
    "remove_tag",
];

/// Whether `name` is one of the exposed tools.
pub fn is_known_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

/// Whether `name` mutates the vault.
pub fn is_mutating_tool(name: &str) -> bool {
    MUTATING_TOOLS.contains(&name)
}

/// Outcome of one tool invocation.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutcome {
    /// False when the tool reported an error (`isError: true`).
    pub ok: bool,
    /// JSON payload serialized into the MCP text content.
    pub payload: Value,
    /// True when the vault changed and the UI must be refreshed.
    pub mutated: bool,
    /// Note ids touched by a mutation.
    pub note_ids: Vec<i64>,
    /// Note uids touched by a mutation.
    pub note_uids: Vec<String>,
    /// Node uids removed by a mutation (unused today, kept for the event shape).
    pub removed_uids: Vec<String>,
}

impl ToolOutcome {
    fn ok(payload: Value) -> Self {
        Self {
            ok: payload
                .get("ok")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            payload,
            mutated: false,
            note_ids: Vec::new(),
            note_uids: Vec::new(),
            removed_uids: Vec::new(),
        }
    }

    fn mutated(mut self, note_id: i64, uid: String) -> Self {
        self.mutated = true;
        self.note_ids = vec![note_id];
        self.note_uids = vec![uid];
        self
    }

    fn failure(message: impl Into<String>, extra: Value) -> Self {
        Self::failure_with_code("tool_error", message, extra)
    }

    fn failure_with_code(code: &str, message: impl Into<String>, extra: Value) -> Self {
        let message = message.into();
        let mut payload = json!({ "ok": false, "code": code, "error": message });
        if let (Some(target), Some(extra_map)) = (payload.as_object_mut(), extra.as_object()) {
            for (key, value) in extra_map {
                target.insert(key.clone(), value.clone());
            }
        }
        Self {
            ok: false,
            payload,
            mutated: false,
            note_ids: Vec::new(),
            note_uids: Vec::new(),
            removed_uids: Vec::new(),
        }
    }
}

/// Result of dispatching one tool call.
#[derive(Debug, Clone, PartialEq)]
pub enum ToolCall {
    Outcome(ToolOutcome),
    UnknownTool,
}

/// Preview row for the settings page tool list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolPreview {
    pub name: String,
    pub description: String,
    pub read_only: bool,
}

/* -------------------------------------------------------------------------- */
/* Tool catalogue                                                              */
/* -------------------------------------------------------------------------- */

fn tool_def(name: &str, description: &str, input_schema: Value, read_only: bool) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": input_schema,
        "annotations": {
            "readOnlyHint": read_only,
            "destructiveHint": false,
            "idempotentHint": read_only,
            "openWorldHint": false,
        }
    })
}

fn object(pairs: Vec<(&str, Value)>) -> Value {
    let mut map = serde_json::Map::new();
    for (key, value) in pairs {
        map.insert(key.to_string(), value);
    }
    Value::Object(map)
}

fn schema(properties: Value, required: &[&str]) -> Value {
    let mut map = serde_json::Map::new();
    map.insert("type".to_string(), json!("object"));
    map.insert("properties".to_string(), properties);
    if !required.is_empty() {
        map.insert("required".to_string(), json!(required));
    }
    map.insert("additionalProperties".to_string(), json!(false));
    Value::Object(map)
}

fn note_ref_props(mut extra: Vec<(&'static str, Value)>) -> Value {
    extra.push((
        "note_id",
        json!({ "type": "integer", "description": "笔记的数字 id（与 uid、title 三选一）" }),
    ));
    extra.push((
        "uid",
        json!({ "type": "string", "description": "笔记的稳定 uid（与 note_id、title 三选一）" }),
    ));
    extra.push((
        "title",
        json!({ "type": "string", "description": "笔记标题精确匹配（标题唯一时可用；与 note_id、uid 三选一）" }),
    ));
    object(extra)
}

/// MCP `tools/list` entries: name, description, JSON Schema and annotations.
pub fn tool_definitions() -> Vec<Value> {
    vec![
        tool_def(
            "list_folders",
            "列出笔记库中的所有文件夹（id、标题、完整路径、父级）。创建或移动笔记需要目标文件夹 id 时先调用它。",
            schema(object(vec![]), &[]),
            true,
        ),
        tool_def(
            "get_tree",
            "返回笔记库的完整目录树（文件夹与笔记，含层级深度、父级、排序与更新时间）。需要整体了解结构时使用；笔记很多时可改用 list_folders + list_notes。",
            schema(object(vec![]), &[]),
            true,
        ),
        tool_def(
            "list_notes",
            "按最近更新（或创建时间、标题）列出笔记，可按文件夹筛选，返回 id、uid、标题、所属文件夹路径与时间。",
            schema(
                object(vec![
                    ("folder_id", json!({ "type": "integer", "description": "只列出该文件夹直属的笔记（可选）" })),
                    ("folder_path", json!({ "type": "string", "description": "按文件夹路径筛选，如「默认」或「默认 / 子目录」（可选）" })),
                    ("limit", json!({ "type": "integer", "description": "返回数量，默认 20，最大 100" })),
                    ("sort", json!({ "type": "string", "enum": ["updated", "created", "title"], "description": "排序方式，默认 updated（最近更新在前）" })),
                ]),
                &[],
            ),
            true,
        ),
        tool_def(
            "search_notes",
            "全文检索笔记（标题、正文、标签、附件），返回匹配的笔记 id、uid、标题、命中类型与带 [ ] 高亮标记的片段。支持手写语法：\"精确短语\"、-排除词、tag:标签、path:目录。",
            schema(
                object(vec![
                    ("query", json!({ "type": "string", "description": "搜索关键词、短语或手写查询语法（不能为空）" })),
                    ("limit", json!({ "type": "integer", "description": "返回数量，默认 10，最大 50" })),
                    ("sort", json!({ "type": "string", "enum": ["relevance", "updated", "created"], "description": "排序方式，默认 relevance（相关度）" })),
                    ("fields", json!({
                        "type": "array",
                        "items": { "type": "string", "enum": ["title", "body", "tag", "attachment"] },
                        "description": "限定匹配范围（可选，默认全部）"
                    })),
                ]),
                &["query"],
            ),
            true,
        ),
        tool_def(
            "read_note",
            "读取笔记正文（Markdown），按行返回带行号的 content 以及未编号的原始片段 markdown。长笔记请用 offset（起始行，从 1 开始）与 limit（行数，默认 200，最大 2000）分段读取；单次最多返回约 60,000 字符。",
            schema(
                note_ref_props(vec![
                    ("offset", json!({ "type": "integer", "description": "起始行号，从 1 开始，默认 1" })),
                    ("limit", json!({ "type": "integer", "description": "读取行数，默认 200，最大 2000" })),
                ]),
                &[],
            ),
            true,
        ),
        tool_def(
            "get_note_outline",
            "返回笔记的标题大纲（1–6 级标题文本与所在行号），不返回正文，适合先了解长笔记结构再按行读取。",
            schema(note_ref_props(vec![]), &[]),
            true,
        ),
        tool_def(
            "list_tags",
            "列出笔记库中的全部标签（层级路径、名称、颜色与笔记数量）。",
            schema(object(vec![]), &[]),
            true,
        ),
        tool_def(
            "create_note",
            "在指定文件夹中新建笔记（未指定文件夹时放入「默认」文件夹）。content 为 Markdown 正文，可为空。返回新笔记的 id、uid、标题与所在文件夹。",
            schema(
                object(vec![
                    ("title", json!({ "type": "string", "description": "新笔记标题（不能为空）" })),
                    ("content", json!({ "type": "string", "description": "Markdown 正文（可选，默认空）" })),
                    ("folder_id", json!({ "type": "integer", "description": "目标文件夹 id（可选，默认「默认」文件夹）" })),
                    ("folder_path", json!({ "type": "string", "description": "目标文件夹路径，如「默认 / 项目」（可选，与 folder_id 二选一）" })),
                ]),
                &["title"],
            ),
            false,
        ),
        tool_def(
            "update_note",
            "修改已有笔记。两种方式二选一：① 局部替换：提供 old_string 与 new_string（精确匹配，含空白与换行），默认要求全文唯一匹配，多处匹配会报错并给出行号候选，可设置 replace_all=true 全部替换；② 整篇修改：mode=replace 替换正文、append 追加到末尾、prepend 插到开头，并配合 content。可同时提供 title 重命名，以及 expected_updated_at 做乐观并发校验。",
            schema(
                note_ref_props(vec![
                    ("old_string", json!({ "type": "string", "description": "要查找的原始文本（精确匹配，含空白与换行）" })),
                    ("new_string", json!({ "type": "string", "description": "替换后的新文本（空字符串表示删除）" })),
                    ("replace_all", json!({ "type": "boolean", "description": "是否替换全部匹配，默认 false（仅唯一匹配时替换）" })),
                    ("mode", json!({ "type": "string", "enum": ["replace", "append", "prepend"], "description": "整篇修改方式：replace 替换、append 追加、prepend 前置（与 content 搭配）" })),
                    ("content", json!({ "type": "string", "description": "mode 对应的正文内容" })),
                    ("title", json!({ "type": "string", "description": "同时修改笔记标题（可选）" })),
                    ("expected_updated_at", json!({ "type": "string", "description": "期望的当前 updated_at；不一致时拒绝修改（可选）" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "rename_note",
            "修改笔记标题（不修改正文）。",
            schema(
                note_ref_props(vec![(
                    "title",
                    json!({ "type": "string", "description": "新的笔记标题（不能为空）" }),
                )]),
                &["title"],
            ),
            false,
        ),
        tool_def(
            "move_note",
            "把笔记移动到另一个文件夹（笔记不能放在根目录，必须指定文件夹）。",
            schema(
                note_ref_props(vec![
                    ("folder_id", json!({ "type": "integer", "description": "目标文件夹 id" })),
                    ("folder_path", json!({ "type": "string", "description": "目标文件夹路径，如「默认 / 子目录」" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "add_tag",
            "给笔记添加标签（标签不存在时自动创建），返回笔记当前的标签列表。",
            schema(
                note_ref_props(vec![(
                    "tag",
                    json!({ "type": "string", "description": "标签路径，如「工作/项目」" }),
                )]),
                &["tag"],
            ),
            false,
        ),
        tool_def(
            "remove_tag",
            "从笔记上移除标签，返回笔记当前的标签列表。",
            schema(
                note_ref_props(vec![(
                    "tag",
                    json!({ "type": "string", "description": "要移除的标签路径" }),
                )]),
                &["tag"],
            ),
            false,
        ),
    ]
}

/// Name / description / read-only flag of every tool (settings page preview).
pub fn tool_previews() -> Vec<ToolPreview> {
    tool_definitions()
        .into_iter()
        .map(|definition| ToolPreview {
            name: definition
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            description: definition
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            read_only: definition
                .pointer("/annotations/readOnlyHint")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
        .collect()
}

/* -------------------------------------------------------------------------- */
/* Argument helpers                                                            */
/* -------------------------------------------------------------------------- */

fn arg_i64(args: &Value, key: &str) -> Option<i64> {
    args.get(key).and_then(|value| {
        value
            .as_i64()
            .or_else(|| {
                value
                    .as_f64()
                    .filter(|number| number.fract() == 0.0)
                    .map(|number| number as i64)
            })
            .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
    })
}

fn arg_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn present(args: &Value, key: &str) -> bool {
    args.get(key).map(|value| !value.is_null()).unwrap_or(false)
}

/* -------------------------------------------------------------------------- */
/* Database helpers                                                            */
/* -------------------------------------------------------------------------- */

/// Render a note's stored blocks as Markdown (single paragraph blocks hold the
/// whole body; legacy multi-block notes are joined with blank lines).
fn note_markdown(conn: &Connection, note_id: i64) -> Result<String, String> {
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

struct ResolveError {
    message: String,
    candidates: Value,
}

fn resolve_note(conn: &Connection, args: &Value) -> Result<Node, ResolveError> {
    if let Some(note_id) = arg_i64(args, "note_id") {
        return match tree::get_node(conn, note_id) {
            Ok(node) if node.node_type == "note" => Ok(node),
            Ok(_) => Err(ResolveError {
                message: format!("节点 {note_id} 不是笔记"),
                candidates: Value::Null,
            }),
            Err(_) => Err(ResolveError {
                message: format!("未找到 id 为 {note_id} 的笔记"),
                candidates: Value::Null,
            }),
        };
    }
    if let Some(uid) = arg_str(args, "uid")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let found: Option<i64> = conn
            .query_row(
                "SELECT id FROM nodes WHERE uid = ?1 AND type = 'note' AND deleted = 0",
                [&uid],
                |row| row.get(0),
            )
            .ok();
        return match found {
            Some(id) => tree::get_node(conn, id).map_err(|error| ResolveError {
                message: error.to_string(),
                candidates: Value::Null,
            }),
            None => Err(ResolveError {
                message: format!("未找到 uid 为 {uid} 的笔记"),
                candidates: Value::Null,
            }),
        };
    }
    if let Some(title) = arg_str(args, "title")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let mut statement = conn
            .prepare(
                "SELECT id, title FROM nodes \
                 WHERE type = 'note' AND deleted = 0 AND lower(trim(title)) = lower(trim(?1)) \
                 ORDER BY id",
            )
            .map_err(|error| ResolveError {
                message: error.to_string(),
                candidates: Value::Null,
            })?;
        let rows: Vec<(i64, String)> = statement
            .query_map([&title], |row| Ok((row.get(0)?, row.get(1)?)))
            .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
            .map_err(|error| ResolveError {
                message: error.to_string(),
                candidates: Value::Null,
            })?;
        if rows.is_empty() {
            return Err(ResolveError {
                message: format!("未找到标题为「{title}」的笔记"),
                candidates: Value::Null,
            });
        }
        if rows.len() > 1 {
            let candidates: Vec<Value> = rows
                .iter()
                .map(|(id, title)| json!({ "note_id": id, "title": title }))
                .collect();
            let ids: Vec<String> = rows.iter().map(|(id, _)| id.to_string()).collect();
            return Err(ResolveError {
                message: format!(
                    "找到 {} 篇标题为「{title}」的笔记，请改用 note_id 或 uid（候选 id：{}）",
                    rows.len(),
                    ids.join("、")
                ),
                candidates: Value::Array(candidates),
            });
        }
        return tree::get_node(conn, rows[0].0).map_err(|error| ResolveError {
            message: error.to_string(),
            candidates: Value::Null,
        });
    }
    Err(ResolveError {
        message: "缺少笔记标识：请提供 note_id、uid 或 title 之一".to_string(),
        candidates: Value::Null,
    })
}

fn resolve_failure(error: ResolveError) -> ToolOutcome {
    let extra = if error.candidates.is_null() {
        json!({})
    } else {
        json!({ "candidates": error.candidates })
    };
    ToolOutcome::failure(error.message, extra)
}

fn folder_paths(conn: &Connection) -> Result<(Vec<Node>, HashMap<i64, String>), String> {
    let entries = tree::list_tree(conn).map_err(|error| error.to_string())?;
    let folders: Vec<Node> = entries
        .into_iter()
        .filter(|entry| entry.node.node_type == "folder")
        .map(|entry| entry.node)
        .collect();
    let by_id: HashMap<i64, Node> = folders
        .iter()
        .map(|folder| (folder.id, folder.clone()))
        .collect();
    let mut paths = HashMap::new();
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

fn folder_path_for(paths: &HashMap<i64, String>, folder_id: Option<i64>) -> String {
    folder_id
        .and_then(|id| paths.get(&id).cloned())
        .unwrap_or_default()
}

fn find_folder_by_path(conn: &Connection, raw: &str) -> Result<Node, String> {
    let trimmed = raw.trim().trim_start_matches('/');
    let cleaned = trimmed
        .strip_prefix("主目录 / ")
        .or_else(|| trimmed.strip_prefix("根目录 / "))
        .or_else(|| trimmed.strip_prefix("主目录/"))
        .or_else(|| trimmed.strip_prefix("根目录/"))
        .unwrap_or(trimmed)
        .trim();
    if cleaned.is_empty() || cleaned == "主目录" || cleaned == "根目录" {
        return Err("根目录不能放置笔记，请选择文件夹".to_string());
    }
    let (folders, paths) = folder_paths(conn)?;
    let lower = cleaned.to_lowercase();
    if let Some(folder) = folders
        .iter()
        .find(|folder| paths.get(&folder.id).map(|path| path.to_lowercase()) == Some(lower.clone()))
    {
        return Ok(folder.clone());
    }
    let title_matches: Vec<&Node> = folders
        .iter()
        .filter(|folder| folder.title.trim().eq_ignore_ascii_case(cleaned))
        .collect();
    if title_matches.len() == 1 {
        return Ok(title_matches[0].clone());
    }
    let mut candidates: Vec<String> = paths.values().cloned().collect();
    candidates.sort();
    Err(format!(
        "未找到文件夹「{raw}」。可用文件夹：{}",
        if candidates.is_empty() {
            "（暂无文件夹）".to_string()
        } else {
            candidates.join("、")
        }
    ))
}

fn require_folder_node(conn: &Connection, folder_id: i64) -> Result<Node, String> {
    match tree::get_node(conn, folder_id) {
        Ok(node) if node.node_type == "folder" => Ok(node),
        Ok(_) => Err(format!("节点 {folder_id} 不是文件夹")),
        Err(_) => Err(format!("未找到文件夹 id {folder_id}")),
    }
}

fn target_folder(conn: &Connection, args: &Value) -> Result<Option<Node>, String> {
    if let Some(id) = arg_i64(args, "folder_id") {
        return require_folder_node(conn, id).map(Some);
    }
    if let Some(path) = arg_str(args, "folder_path")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return find_folder_by_path(conn, &path).map(Some);
    }
    Ok(None)
}

/* -------------------------------------------------------------------------- */
/* Read tools                                                                  */
/* -------------------------------------------------------------------------- */

fn tool_list_folders(conn: &Connection) -> ToolOutcome {
    let result = (|| -> Result<Value, String> {
        let (folders, paths) = folder_paths(conn)?;
        let list: Vec<Value> = folders
            .iter()
            .map(|folder| {
                json!({
                    "id": folder.id,
                    "uid": folder.uid,
                    "title": folder.title,
                    "path": folder_path_for(&paths, Some(folder.id)),
                    "parent_id": folder.parent_id,
                    "created_at": folder.created_at,
                    "updated_at": folder.updated_at,
                })
            })
            .collect();
        Ok(json!({ "ok": true, "folders": list, "count": list.len() }))
    })();
    match result {
        Ok(payload) => ToolOutcome::ok(payload),
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

fn tool_get_tree(conn: &Connection) -> ToolOutcome {
    let result = (|| -> Result<Value, String> {
        let entries = tree::list_tree(conn).map_err(|error| error.to_string())?;
        let (_, paths) = folder_paths(conn)?;
        let nodes: Vec<Value> = entries
            .iter()
            .map(|entry| {
                let node = &entry.node;
                json!({
                    "id": node.id,
                    "uid": node.uid,
                    "title": node.title,
                    "node_type": node.node_type,
                    "parent_id": node.parent_id,
                    "depth": entry.depth,
                    "sort": node.sort,
                    "folder_path": folder_path_for(&paths, node.parent_id),
                    "created_at": node.created_at,
                    "updated_at": node.updated_at,
                })
            })
            .collect();
        Ok(json!({ "ok": true, "nodes": nodes, "count": nodes.len() }))
    })();
    match result {
        Ok(payload) => ToolOutcome::ok(payload),
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

fn tool_list_notes(conn: &Connection, args: &Value) -> ToolOutcome {
    let result = (|| -> Result<Value, String> {
        let folder_filter = match target_folder(conn, args)? {
            Some(folder) => Some(folder.id),
            None => None,
        };
        let limit = arg_i64(args, "limit").unwrap_or(20).clamp(1, 100);
        let sort = arg_str(args, "sort")
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "updated".to_string());
        let order = match sort.as_str() {
            "updated" => "updated_at DESC, id DESC",
            "created" => "created_at DESC, id DESC",
            "title" => "title COLLATE NOCASE ASC, id ASC",
            other => {
                return Err(format!(
                    "不支持的 sort「{other}」（可用 updated、created、title）"
                ))
            }
        };
        let (_, paths) = folder_paths(conn)?;
        let sql = format!(
            "SELECT id, uid, parent_id, title, created_at, updated_at FROM nodes \
             WHERE type = 'note' AND deleted = 0 AND (?1 IS NULL OR parent_id = ?1) \
             ORDER BY {order} LIMIT ?2"
        );
        let mut statement = conn.prepare(&sql).map_err(|error| error.to_string())?;
        let rows = statement
            .query_map(rusqlite::params![folder_filter, limit], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            })
            .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
            .map_err(|error| error.to_string())?;
        let notes: Vec<Value> = rows
            .into_iter()
            .map(|(id, uid, parent_id, title, created_at, updated_at)| {
                json!({
                    "id": id,
                    "uid": uid,
                    "title": title,
                    "folder_id": parent_id,
                    "folder_path": folder_path_for(&paths, parent_id),
                    "created_at": created_at,
                    "updated_at": updated_at,
                })
            })
            .collect();
        Ok(json!({
            "ok": true,
            "notes": notes,
            "count": notes.len(),
            "folder_id": folder_filter,
            "sort": sort,
        }))
    })();
    match result {
        Ok(payload) => ToolOutcome::ok(payload),
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

fn tool_search_notes(conn: &Connection, args: &Value) -> ToolOutcome {
    let query = arg_str(args, "query").unwrap_or_default().trim().to_string();
    if query.is_empty() {
        return ToolOutcome::failure("搜索关键词 query 不能为空", json!({}));
    }
    let limit = arg_i64(args, "limit").unwrap_or(10).clamp(1, 50) as u32;
    let sort = arg_str(args, "sort").filter(|value| !value.trim().is_empty());
    let fields: Option<Vec<String>> = args.get("fields").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    });
    let options = match SearchOptions::parse(sort.as_deref(), fields.as_deref()) {
        Ok(options) => options,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    match core_query::search_notes_with_options(conn, &query, limit, None, &options) {
        Ok(page) => {
            let hits: Vec<Value> = page
                .items
                .iter()
                .map(|hit| {
                    let targets: Vec<Value> = hit
                        .targets
                        .iter()
                        .map(|target| json!({ "snippet": target.snippet, "anchor": target.anchor }))
                        .collect();
                    json!({
                        "id": hit.node_id,
                        "uid": hit.uid,
                        "title": hit.title,
                        "matched": hit.matched.as_str(),
                        "snippet": hit.snippet,
                        "targets": targets,
                        "rank": hit.rank,
                    })
                })
                .collect();
            ToolOutcome::ok(json!({
                "ok": true,
                "query": query,
                "mode": page.mode.as_str(),
                "has_more": page.has_more,
                "next_cursor": page.next_cursor,
                "hits": hits,
                "count": hits.len(),
            }))
        }
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

/// Byte ranges of the lines in `markdown` (trailing `\r` excluded, no phantom
/// final line after a trailing newline).
fn line_ranges(markdown: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let bytes = markdown.as_bytes();
    let mut start = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'\n' {
            let mut end = index;
            if end > start && bytes[end - 1] == b'\r' {
                end -= 1;
            }
            ranges.push((start, end));
            start = index + 1;
        }
    }
    if start < bytes.len() {
        ranges.push((start, bytes.len()));
    }
    ranges
}

fn tool_read_note(conn: &Connection, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let markdown = match note_markdown(conn, node.id) {
        Ok(markdown) => markdown,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let offset = arg_i64(args, "offset").unwrap_or(1);
    if offset < 1 {
        return ToolOutcome::failure("offset 必须是从 1 开始的整数", json!({}));
    }
    let limit_raw = arg_i64(args, "limit").unwrap_or(READ_NOTE_DEFAULT_LINES as i64);
    if limit_raw < 1 {
        return ToolOutcome::failure("limit 必须大于 0", json!({}));
    }
    let limit = (limit_raw as usize).min(READ_NOTE_MAX_LINES);
    let ranges = line_ranges(&markdown);
    let total_lines = ranges.len();
    let start_index = (offset - 1) as usize;
    if total_lines > 0 && start_index >= total_lines {
        return ToolOutcome::failure(
            format!("offset {offset} 超出范围（共 {total_lines} 行）"),
            json!({ "total_lines": total_lines }),
        );
    }
    if total_lines == 0 && start_index > 0 {
        return ToolOutcome::failure(
            format!("offset {offset} 超出范围（笔记为空）"),
            json!({ "total_lines": 0 }),
        );
    }
    let width = total_lines.max(1).to_string().len();
    let mut numbered = String::new();
    let mut returned = 0usize;
    let mut chars = 0usize;
    let mut truncated_by_chars = false;
    let end_index = total_lines.min(start_index.saturating_add(limit));
    for (index, &(start, end)) in ranges
        .iter()
        .enumerate()
        .take(end_index)
        .skip(start_index)
    {
        let text = &markdown[start..end];
        let cost = text.chars().count() + width + 3;
        if returned > 0 && chars + cost > READ_NOTE_CHAR_LIMIT {
            truncated_by_chars = true;
            break;
        }
        if returned > 0 {
            numbered.push('\n');
        }
        numbered.push_str(&format!(
            "{:>width$}| {}",
            index + 1,
            text,
            width = width
        ));
        chars += cost;
        returned += 1;
    }
    let raw_start = if start_index < total_lines {
        ranges[start_index].0
    } else {
        markdown.len()
    };
    let raw_end = if returned > 0 {
        ranges[start_index + returned - 1].1
    } else {
        raw_start
    };
    let raw = &markdown[raw_start..raw_end];
    let has_more = start_index + returned < total_lines || truncated_by_chars;
    let (_, paths) = match folder_paths(conn) {
        Ok(value) => value,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let tags = core_tags::note_tags(conn, node.id).unwrap_or_default();
    let mut payload = json!({
        "ok": true,
        "id": node.id,
        "uid": node.uid,
        "title": node.title,
        "folder_id": node.parent_id,
        "folder_path": folder_path_for(&paths, node.parent_id),
        "created_at": node.created_at,
        "updated_at": node.updated_at,
        "tags": tags,
        "total_lines": total_lines,
        "total_chars": markdown.chars().count(),
        "offset": offset,
        "limit": limit,
        "returned_lines": returned,
        "has_more": has_more,
        "truncated": has_more,
        "content": numbered,
        "markdown": raw,
    });
    if has_more {
        payload["hint"] = json!(format!(
            "还有更多内容，请用 offset={} 继续读取（每次最多 {} 行 / {} 字符）",
            offset + returned as i64,
            READ_NOTE_MAX_LINES,
            READ_NOTE_CHAR_LIMIT
        ));
    }
    ToolOutcome::ok(payload)
}

/// Headings of a Markdown document: `(line_number, level, text)`.
fn heading_lines(markdown: &str) -> Vec<(usize, usize, String)> {
    let mut headings = Vec::new();
    let mut fence: Option<String> = None;
    for (index, line) in markdown.lines().enumerate() {
        let trimmed = line.trim();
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
        headings.push((index + 1, hashes, text));
    }
    headings
}

fn tool_get_note_outline(conn: &Connection, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let markdown = match note_markdown(conn, node.id) {
        Ok(markdown) => markdown,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let headings: Vec<Value> = heading_lines(&markdown)
        .into_iter()
        .map(|(line, level, text)| json!({ "line": line, "level": level, "text": text }))
        .collect();
    let total_lines = line_ranges(&markdown).len();
    ToolOutcome::ok(json!({
        "ok": true,
        "id": node.id,
        "uid": node.uid,
        "title": node.title,
        "total_lines": total_lines,
        "headings": headings,
        "count": headings.len(),
    }))
}

fn tool_list_tags(conn: &Connection, db_path: &str) -> ToolOutcome {
    let result = (|| -> Result<Value, String> {
        let path = core_tags::tags_path_for_db(db_path);
        let registry = core_tags::TagRegistry::load(&path).map_err(|error| error.to_string())?;
        let counts = core_tags::tag_counts(conn).map_err(|error| error.to_string())?;
        let tags: Vec<Value> = registry
            .flat_tree(&counts)
            .into_iter()
            .map(|entry| {
                json!({
                    "path": entry.path,
                    "name": entry.name,
                    "depth": entry.depth,
                    "color": entry.color,
                    "count": entry.count,
                })
            })
            .collect();
        Ok(json!({ "ok": true, "tags": tags, "count": tags.len() }))
    })();
    match result {
        Ok(payload) => ToolOutcome::ok(payload),
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

/* -------------------------------------------------------------------------- */
/* Mutation tools                                                              */
/* -------------------------------------------------------------------------- */

fn tool_create_note(conn: &Connection, args: &Value) -> ToolOutcome {
    let title = arg_str(args, "title").unwrap_or_default().trim().to_string();
    if title.is_empty() {
        return ToolOutcome::failure("笔记标题 title 不能为空", json!({}));
    }
    let content = arg_str(args, "content").unwrap_or_default();
    let folder = match target_folder(conn, args) {
        Ok(Some(folder)) => folder,
        Ok(None) => match znotes_core::default_folder::ensure_default_folder(conn) {
            Ok(folder) => folder,
            Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
        },
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    match note::create_note(conn, Some(folder.id), &title, Some(&content)) {
        Ok(created) => {
            let (_, paths) = match folder_paths(conn) {
                Ok(value) => value,
                Err(error) => return ToolOutcome::failure(error, json!({})),
            };
            let payload = json!({
                "ok": true,
                "id": created.node.id,
                "uid": created.node.uid,
                "title": created.node.title,
                "folder_id": created.node.parent_id,
                "folder_path": folder_path_for(&paths, created.node.parent_id),
                "created_at": created.node.created_at,
                "updated_at": created.node.updated_at,
            });
            ToolOutcome::ok(payload).mutated(created.node.id, created.node.uid)
        }
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

fn line_col_at(text: &str, byte_offset: usize) -> (usize, usize) {
    let before = &text[..byte_offset.min(text.len())];
    let line = before.matches('\n').count() + 1;
    let line_start = before.rfind('\n').map(|index| index + 1).unwrap_or(0);
    let column = before[line_start..].chars().count() + 1;
    (line, column)
}

fn snippet_around(text: &str, byte_start: usize, byte_end: usize, radius_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    let start_char = text[..byte_start.min(text.len())].chars().count();
    let end_char = text[..byte_end.min(text.len())].chars().count();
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

fn match_candidates(markdown: &str, old: &str, offsets: &[usize]) -> Vec<Value> {
    offsets
        .iter()
        .take(10)
        .enumerate()
        .map(|(index, offset)| {
            let (line, column) = line_col_at(markdown, *offset);
            json!({
                "occurrence": index + 1,
                "line": line,
                "column": column,
                "snippet": snippet_around(markdown, *offset, *offset + old.len(), 40),
            })
        })
        .collect()
}

fn not_found_candidates(markdown: &str, old: &str) -> Vec<Value> {
    let needles: Vec<String> = old
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .take(3)
        .collect();
    let mut candidates = Vec::new();
    for (index, line) in markdown.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let matches = needles
            .iter()
            .any(|needle| trimmed.to_lowercase().contains(&needle.to_lowercase()));
        if matches {
            let mut text: String = trimmed.chars().take(120).collect();
            if trimmed.chars().count() > 120 {
                text.push('…');
            }
            candidates.push(json!({ "line": index + 1, "text": text }));
            if candidates.len() >= 5 {
                break;
            }
        }
    }
    candidates
}

fn tool_update_note(conn: &Connection, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let markdown = match note_markdown(conn, node.id) {
        Ok(markdown) => markdown,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let expected = arg_str(args, "expected_updated_at")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(expected) = &expected {
        if expected != &node.updated_at {
            return ToolOutcome::failure_with_code(
                "conflict",
                format!(
                    "笔记已被修改：当前版本为 {}，请求基于 {}",
                    node.updated_at, expected
                ),
                json!({
                    "current_updated_at": node.updated_at,
                    "expected_updated_at": expected,
                }),
            );
        }
    }
    let new_title = match args.get("title").and_then(Value::as_str) {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                return ToolOutcome::failure("标题 title 不能为空", json!({}));
            }
            Some(trimmed)
        }
        None => None,
    };

    let mut replaced_info: Option<(usize, usize)> = None;
    let action: &str;
    let new_markdown = if present(args, "old_string") {
        let Some(old) = arg_str(args, "old_string") else {
            return ToolOutcome::failure("old_string 必须是字符串", json!({}));
        };
        let Some(new) = arg_str(args, "new_string") else {
            return ToolOutcome::failure(
                "缺少 new_string（空字符串表示删除匹配的文本）",
                json!({}),
            );
        };
        if old.is_empty() {
            return ToolOutcome::failure("old_string 不能为空", json!({}));
        }
        if old == new {
            return ToolOutcome::failure("old_string 与 new_string 相同，无需修改", json!({}));
        }
        let replace_all = arg_bool(args, "replace_all").unwrap_or(false);
        let offsets: Vec<usize> = markdown
            .match_indices(&old)
            .map(|(offset, _)| offset)
            .collect();
        if offsets.is_empty() {
            let candidates = not_found_candidates(&markdown, &old);
            return ToolOutcome::failure(
                "未找到要替换的文本 old_string；请先 read_note 确认原文（精确匹配，包含空白与换行）",
                json!({ "occurrences": 0, "candidates": candidates }),
            );
        }
        if offsets.len() > 1 && !replace_all {
            let candidates = match_candidates(&markdown, &old, &offsets);
            return ToolOutcome::failure(
                format!(
                    "old_string 找到 {} 处匹配，请提供更长的上下文，或设置 replace_all=true 全部替换",
                    offsets.len()
                ),
                json!({
                    "occurrences": offsets.len(),
                    "candidates": candidates,
                    "hint": "设置 replace_all=true 可替换全部匹配",
                }),
            );
        }
        let selected: &[usize] = if replace_all {
            &offsets
        } else {
            &offsets[..1]
        };
        let mut out = String::with_capacity(markdown.len() + selected.len() * new.len());
        let mut last = 0usize;
        for offset in selected {
            out.push_str(&markdown[last..*offset]);
            out.push_str(&new);
            last = offset + old.len();
        }
        out.push_str(&markdown[last..]);
        replaced_info = Some((selected.len(), offsets.len()));
        action = "replace_text";
        out
    } else if present(args, "mode") || present(args, "content") {
        let mode = arg_str(args, "mode")
            .unwrap_or_else(|| "replace".to_string())
            .trim()
            .to_ascii_lowercase();
        let Some(content) = arg_str(args, "content") else {
            return ToolOutcome::failure("缺少 content", json!({}));
        };
        match mode.as_str() {
            "replace" => {
                action = "replace";
                content
            }
            "append" => {
                action = "append";
                if markdown.trim().is_empty() {
                    content
                } else {
                    format!("{}\n\n{}", markdown.trim_end(), content)
                }
            }
            "prepend" => {
                action = "prepend";
                if markdown.trim().is_empty() {
                    content
                } else {
                    format!("{}\n\n{}", content.trim_end(), markdown)
                }
            }
            other => {
                return ToolOutcome::failure(
                    format!("不支持的 mode「{other}」（可用 replace、append、prepend）"),
                    json!({}),
                )
            }
        }
    } else {
        return ToolOutcome::failure(
            "需要提供 old_string 与 new_string 进行局部替换，或提供 mode 与 content 修改正文",
            json!({}),
        );
    };

    if let Err(error) = recovery::save_note_body(conn, node.id, &new_markdown, expected.as_deref())
    {
        return match error {
            RecoveryError::Conflict { actual, .. } => ToolOutcome::failure_with_code(
                "conflict",
                format!("笔记已被修改：当前版本为 {actual}"),
                json!({ "current_updated_at": actual }),
            ),
            other => ToolOutcome::failure(format!("保存失败：{other}"), json!({})),
        };
    }
    if let Some(title) = new_title {
        if title != node.title {
            if let Err(error) = tree::rename_node(conn, node.id, &title) {
                return ToolOutcome::failure(format!("正文已保存，但重命名失败：{error}"), json!({}));
            }
        }
    }
    let updated = match tree::get_node(conn, node.id) {
        Ok(node) => node,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    let mut payload = json!({
        "ok": true,
        "id": updated.id,
        "uid": updated.uid,
        "title": updated.title,
        "action": action,
        "updated_at": updated.updated_at,
        "chars": new_markdown.chars().count(),
    });
    if let Some((replaced, occurrences)) = replaced_info {
        payload["replaced"] = json!(replaced);
        payload["occurrences"] = json!(occurrences);
    }
    ToolOutcome::ok(payload).mutated(updated.id, updated.uid)
}

fn tool_rename_note(conn: &Connection, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let title = arg_str(args, "title")
        .or_else(|| arg_str(args, "new_title"))
        .unwrap_or_default()
        .trim()
        .to_string();
    if title.is_empty() {
        return ToolOutcome::failure("新标题 title 不能为空", json!({}));
    }
    match tree::rename_node(conn, node.id, &title) {
        Ok(updated) => ToolOutcome::ok(json!({
            "ok": true,
            "id": updated.id,
            "uid": updated.uid,
            "title": updated.title,
            "updated_at": updated.updated_at,
        }))
        .mutated(updated.id, updated.uid),
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

fn tool_move_note(conn: &Connection, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let folder = match target_folder(conn, args) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            return ToolOutcome::failure(
                "缺少目标文件夹：请提供 folder_id 或 folder_path（笔记不能放在根目录）",
                json!({}),
            )
        }
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    match tree::move_node(conn, node.id, Some(folder.id)) {
        Ok(moved) => {
            let (_, paths) = match folder_paths(conn) {
                Ok(value) => value,
                Err(error) => return ToolOutcome::failure(error, json!({})),
            };
            ToolOutcome::ok(json!({
                "ok": true,
                "id": moved.id,
                "uid": moved.uid,
                "title": moved.title,
                "folder_id": moved.parent_id,
                "folder_path": folder_path_for(&paths, moved.parent_id),
                "updated_at": moved.updated_at,
            }))
            .mutated(moved.id, moved.uid)
        }
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

fn tool_add_tag(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let raw = arg_str(args, "tag").unwrap_or_default().trim().to_string();
    if raw.is_empty() {
        return ToolOutcome::failure("标签 tag 不能为空", json!({}));
    }
    let normalized = match core_tags::normalize_tag(&raw) {
        Ok(tag) => tag,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    let registry_path = core_tags::tags_path_for_db(db_path);
    let mut registry = match core_tags::TagRegistry::load(&registry_path) {
        Ok(registry) => registry,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    if !registry.contains(&normalized) {
        if let Err(error) = registry.create(&normalized, None) {
            return ToolOutcome::failure(error.to_string(), json!({}));
        }
        if let Err(error) = registry.save(&registry_path) {
            return ToolOutcome::failure(error.to_string(), json!({}));
        }
    }
    match core_tags::assign_tag(conn, node.id, &normalized) {
        Ok(tags) => ToolOutcome::ok(json!({
            "ok": true,
            "id": node.id,
            "uid": node.uid,
            "tag": normalized,
            "tags": tags,
        }))
        .mutated(node.id, node.uid),
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

fn tool_remove_tag(conn: &Connection, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let raw = arg_str(args, "tag").unwrap_or_default().trim().to_string();
    if raw.is_empty() {
        return ToolOutcome::failure("标签 tag 不能为空", json!({}));
    }
    let normalized = match core_tags::normalize_tag(&raw) {
        Ok(tag) => tag,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    match core_tags::unassign_tag(conn, node.id, &normalized) {
        Ok(tags) => ToolOutcome::ok(json!({
            "ok": true,
            "id": node.id,
            "uid": node.uid,
            "tag": normalized,
            "tags": tags,
        }))
        .mutated(node.id, node.uid),
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

/* -------------------------------------------------------------------------- */
/* Dispatch                                                                    */
/* -------------------------------------------------------------------------- */

/// Execute one tool call against `db_path`.
pub fn execute(db_path: &str, read_only: bool, name: &str, args: &Value) -> ToolCall {
    if !is_known_tool(name) {
        return ToolCall::UnknownTool;
    }
    if !args.is_object() {
        return ToolCall::Outcome(ToolOutcome::failure(
            "工具参数必须是 JSON 对象",
            json!({}),
        ));
    }
    if read_only && is_mutating_tool(name) {
        return ToolCall::Outcome(ToolOutcome::failure_with_code(
            "read_only",
            "MCP 通道当前为只读模式，不能创建或修改笔记、标签（可在 Z-Notes 设置 → MCP 通道改为可读写）",
            json!({}),
        ));
    }
    let conn = match open_db(db_path) {
        Ok(conn) => conn,
        Err(error) => {
            return ToolCall::Outcome(ToolOutcome::failure(
                format!("无法打开笔记库数据库：{error}"),
                json!({}),
            ))
        }
    };
    let outcome = match name {
        "list_folders" => tool_list_folders(&conn),
        "get_tree" => tool_get_tree(&conn),
        "list_notes" => tool_list_notes(&conn, args),
        "search_notes" => tool_search_notes(&conn, args),
        "read_note" => tool_read_note(&conn, args),
        "get_note_outline" => tool_get_note_outline(&conn, args),
        "list_tags" => tool_list_tags(&conn, db_path),
        "create_note" => tool_create_note(&conn, args),
        "update_note" => tool_update_note(&conn, args),
        "rename_note" => tool_rename_note(&conn, args),
        "move_note" => tool_move_note(&conn, args),
        "add_tag" => tool_add_tag(&conn, db_path, args),
        "remove_tag" => tool_remove_tag(&conn, args),
        _ => return ToolCall::UnknownTool,
    };
    ToolCall::Outcome(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TestVault {
        root: PathBuf,
        db_path: PathBuf,
    }

    impl TestVault {
        fn new(name: &str) -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "znotes-mcp-tools-{name}-{}-{stamp}",
                std::process::id()
            ));
            std::fs::create_dir_all(root.join(".znotes")).unwrap();
            let db_path = root.join(".znotes").join("index.db");
            // Run migrations and create the default folder.
            let conn = open_db(&db_path).unwrap();
            znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
            Self { root, db_path }
        }

        fn db(&self) -> String {
            self.db_path.to_string_lossy().into_owned()
        }

        fn call(&self, name: &str, args: Value) -> ToolOutcome {
            match execute(&self.db(), false, name, &args) {
                ToolCall::Outcome(outcome) => outcome,
                ToolCall::UnknownTool => panic!("unknown tool {name}"),
            }
        }

        fn call_readonly(&self, name: &str, args: Value) -> ToolOutcome {
            match execute(&self.db(), true, name, &args) {
                ToolCall::Outcome(outcome) => outcome,
                ToolCall::UnknownTool => panic!("unknown tool {name}"),
            }
        }
    }

    impl Drop for TestVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn tool_catalogue_lists_every_tool_with_schema_and_annotations() {
        let definitions = tool_definitions();
        assert_eq!(definitions.len(), TOOL_NAMES.len());
        let names: Vec<&str> = definitions
            .iter()
            .filter_map(|definition| definition.get("name").and_then(Value::as_str))
            .collect();
        for expected in TOOL_NAMES {
            assert!(names.contains(&expected), "missing tool {expected}");
        }
        for definition in &definitions {
            assert!(definition.get("description").and_then(Value::as_str).is_some());
            assert_eq!(
                definition.pointer("/inputSchema/type").and_then(Value::as_str),
                Some("object")
            );
            let name = definition["name"].as_str().unwrap();
            let read_only = definition
                .pointer("/annotations/readOnlyHint")
                .and_then(Value::as_bool)
                .unwrap();
            assert_eq!(read_only, !is_mutating_tool(name), "{name}");
        }
        let previews = tool_previews();
        assert_eq!(previews.len(), TOOL_NAMES.len());
        assert!(previews.iter().any(|preview| preview.name == "read_note" && preview.read_only));
        assert!(previews.iter().any(|preview| preview.name == "update_note" && !preview.read_only));
    }

    #[test]
    fn list_folders_tree_and_list_notes_describe_the_vault() {
        let vault = TestVault::new("list");
        let folders = vault.call("list_folders", json!({}));
        assert!(folders.ok);
        assert_eq!(folders.payload["folders"][0]["title"], "默认");
        assert_eq!(folders.payload["folders"][0]["path"], "默认");
        let default_id = folders.payload["folders"][0]["id"].as_i64().unwrap();

        let created = vault.call(
            "create_note",
            json!({ "title": "第一篇", "content": "# 标题\n\n正文内容" }),
        );
        assert!(created.ok, "{:?}", created.payload);
        assert_eq!(created.payload["folder_id"].as_i64(), Some(default_id));
        assert_eq!(created.payload["folder_path"], "默认");
        assert!(created.mutated);
        assert_eq!(created.note_ids.len(), 1);
        let note_id = created.payload["id"].as_i64().unwrap();

        let tree = vault.call("get_tree", json!({}));
        assert!(tree.ok);
        let nodes = tree.payload["nodes"].as_array().unwrap();
        assert!(nodes.iter().any(|node| node["id"].as_i64() == Some(note_id)
            && node["node_type"] == "note"
            && node["folder_path"] == "默认"));

        let listed = vault.call("list_notes", json!({ "folder_id": default_id, "limit": 5 }));
        assert!(listed.ok);
        assert_eq!(listed.payload["count"], 1);
        assert_eq!(listed.payload["notes"][0]["title"], "第一篇");
        assert_eq!(listed.payload["notes"][0]["folder_path"], "默认");

        let by_path = vault.call("list_notes", json!({ "folder_path": "默认" }));
        assert_eq!(by_path.payload["count"], 1);
        let bad_sort = vault.call("list_notes", json!({ "sort": "nope" }));
        assert!(!bad_sort.ok);
    }

    #[test]
    fn read_note_numbers_lines_and_pages_with_offset_and_limit() {
        let vault = TestVault::new("read");
        let created = vault.call(
            "create_note",
            json!({ "title": "长文", "content": "# 标题\n\n第一段\n第二段\n第三段\n第四段" }),
        );
        let note_id = created.payload["id"].as_i64().unwrap();
        let full = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(full.ok);
        assert_eq!(full.payload["total_lines"], 6);
        assert_eq!(full.payload["returned_lines"], 6);
        assert_eq!(full.payload["has_more"], false);
        let content = full.payload["content"].as_str().unwrap();
        assert!(content.starts_with("1| # 标题"));
        assert!(content.contains("\n3| 第一段"));
        assert_eq!(full.payload["markdown"], "# 标题\n\n第一段\n第二段\n第三段\n第四段");
        assert_eq!(full.payload["title"], "长文");

        let page = vault.call("read_note", json!({ "note_id": note_id, "offset": 4, "limit": 2 }));
        assert!(page.ok);
        assert_eq!(page.payload["offset"], 4);
        assert_eq!(page.payload["returned_lines"], 2);
        assert_eq!(page.payload["has_more"], true);
        assert_eq!(page.payload["markdown"], "第二段\n第三段");
        assert!(page.payload["content"].as_str().unwrap().contains("4| 第二段"));
        assert!(page.payload["hint"].as_str().unwrap().contains("offset=6"));

        let last = vault.call("read_note", json!({ "note_id": note_id, "offset": 6 }));
        assert_eq!(last.payload["markdown"], "第四段");
        assert_eq!(last.payload["has_more"], false);

        let by_title = vault.call("read_note", json!({ "title": "长文", "limit": 1 }));
        assert!(by_title.ok);
        assert_eq!(by_title.payload["returned_lines"], 1);

        let out_of_range = vault.call("read_note", json!({ "note_id": note_id, "offset": 99 }));
        assert!(!out_of_range.ok);
        assert_eq!(out_of_range.payload["total_lines"], 6);

        let bad_offset = vault.call("read_note", json!({ "note_id": note_id, "offset": 0 }));
        assert!(!bad_offset.ok);
    }

    #[test]
    fn outline_lists_headings_and_skips_code_fences() {
        let vault = TestVault::new("outline");
        let content = "# 一级\n\n正文\n\n## 二级\n\n```\n# 不是标题\n```\n\n### 三级\n";
        let created = vault.call("create_note", json!({ "title": "大纲", "content": content }));
        let note_id = created.payload["id"].as_i64().unwrap();
        let outline = vault.call("get_note_outline", json!({ "note_id": note_id }));
        assert!(outline.ok);
        assert_eq!(outline.payload["count"], 3);
        let headings = outline.payload["headings"].as_array().unwrap();
        assert_eq!(headings[0]["text"], "一级");
        assert_eq!(headings[0]["level"], 1);
        assert_eq!(headings[0]["line"], 1);
        assert_eq!(headings[1]["text"], "二级");
        assert_eq!(headings[1]["level"], 2);
        assert_eq!(headings[2]["text"], "三级");
        assert_eq!(headings[2]["level"], 3);
        assert_eq!(headings[2]["line"], 11);
    }

    #[test]
    fn search_notes_uses_the_full_text_index() {
        let vault = TestVault::new("search");
        vault.call(
            "create_note",
            json!({ "title": "项目计划", "content": "本周需要完成接口设计与评审，关键接口是同步接口。" }),
        );
        vault.call("create_note", json!({ "title": "购物清单", "content": "牛奶、鸡蛋" }));
        let hits = vault.call("search_notes", json!({ "query": "接口" }));
        assert!(hits.ok, "{:?}", hits.payload);
        assert_eq!(hits.payload["count"], 1);
        assert_eq!(hits.payload["hits"][0]["title"], "项目计划");
        assert_eq!(hits.payload["hits"][0]["matched"], "body");
        let blank = vault.call("search_notes", json!({ "query": "   " }));
        assert!(!blank.ok);
    }

    #[test]
    fn update_note_replaces_unique_text_and_reports_multiple_matches() {
        let vault = TestVault::new("update");
        let created = vault.call(
            "create_note",
            json!({ "title": "草稿", "content": "# 草稿\n\n旧句子。\n\n重复。\n\n重复。" }),
        );
        let note_id = created.payload["id"].as_i64().unwrap();

        let replaced = vault.call(
            "update_note",
            json!({ "note_id": note_id, "old_string": "旧句子", "new_string": "新句子" }),
        );
        assert!(replaced.ok, "{:?}", replaced.payload);
        assert_eq!(replaced.payload["action"], "replace_text");
        assert_eq!(replaced.payload["replaced"], 1);
        assert!(replaced.mutated);
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(read.payload["markdown"].as_str().unwrap().contains("新句子"));

        let ambiguous = vault.call(
            "update_note",
            json!({ "note_id": note_id, "old_string": "重复。", "new_string": "唯一。" }),
        );
        assert!(!ambiguous.ok);
        assert_eq!(ambiguous.payload["occurrences"], 2);
        let candidates = ambiguous.payload["candidates"].as_array().unwrap();
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0]["line"], 5);
        assert!(candidates[0]["snippet"].as_str().unwrap().contains("重复。"));

        let all = vault.call(
            "update_note",
            json!({ "note_id": note_id, "old_string": "重复。", "new_string": "唯一。", "replace_all": true }),
        );
        assert!(all.ok);
        assert_eq!(all.payload["replaced"], 2);
        let after = vault.call("read_note", json!({ "note_id": note_id }));
        let markdown = after.payload["markdown"].as_str().unwrap();
        assert!(!markdown.contains("重复。"));
        assert_eq!(markdown.matches("唯一。").count(), 2);

        let missing = vault.call(
            "update_note",
            json!({ "note_id": note_id, "old_string": "不存在的文字", "new_string": "x" }),
        );
        assert!(!missing.ok);
        assert_eq!(missing.payload["occurrences"], 0);
        assert!(missing.payload["candidates"].is_array());
    }

    #[test]
    fn update_note_modes_rename_and_expected_version_conflict() {
        let vault = TestVault::new("modes");
        let created = vault.call("create_note", json!({ "title": "记录", "content": "第一段" }));
        let note_id = created.payload["id"].as_i64().unwrap();
        let first_version = created.payload["updated_at"].as_str().unwrap().to_string();

        let appended = vault.call(
            "update_note",
            json!({ "note_id": note_id, "mode": "append", "content": "第二段", "title": "记录（改）" }),
        );
        assert!(appended.ok);
        assert_eq!(appended.payload["action"], "append");
        assert_eq!(appended.payload["title"], "记录（改）");
        let second_version = appended.payload["updated_at"].as_str().unwrap().to_string();
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert_eq!(read.payload["markdown"], "第一段\n\n第二段");

        let prepended = vault.call(
            "update_note",
            json!({ "note_id": note_id, "mode": "prepend", "content": "零" }),
        );
        assert!(prepended.ok);
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert_eq!(read.payload["markdown"], "零\n\n第一段\n\n第二段");

        let conflict = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "mode": "replace",
                "content": "覆盖",
                "expected_updated_at": first_version,
            }),
        );
        assert!(!conflict.ok);
        assert_eq!(conflict.payload["code"], "conflict");
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(read.payload["markdown"].as_str().unwrap().contains("第一段"));

        let stale_but_current = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "mode": "replace",
                "content": "整篇替换",
                "expected_updated_at": second_version,
            }),
        );
        // The prepend advanced the version, so the older second_version is stale too.
        assert!(!stale_but_current.ok);
        assert_eq!(stale_but_current.payload["code"], "conflict");

        let replaced = vault.call(
            "update_note",
            json!({ "note_id": note_id, "mode": "replace", "content": "整篇替换" }),
        );
        assert!(replaced.ok);
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert_eq!(read.payload["markdown"], "整篇替换");
    }

    #[test]
    fn rename_and_move_note_update_the_tree_and_reject_root() {
        let vault = TestVault::new("move");
        let created = vault.call("create_note", json!({ "title": "待移动", "content": "内容" }));
        let note_id = created.payload["id"].as_i64().unwrap();

        let renamed = vault.call("rename_note", json!({ "note_id": note_id, "title": "已重命名" }));
        assert!(renamed.ok);
        assert_eq!(renamed.payload["title"], "已重命名");

        // Create a subfolder through the core tree API (no create_folder tool).
        let conn = open_db(&vault.db_path).unwrap();
        let sub = tree::create_node(&conn, None, "folder", "项目").unwrap();
        drop(conn);

        let moved = vault.call(
            "move_note",
            json!({ "note_id": note_id, "folder_path": "项目" }),
        );
        assert!(moved.ok, "{:?}", moved.payload);
        assert_eq!(moved.payload["folder_id"].as_i64(), Some(sub.id));
        assert_eq!(moved.payload["folder_path"], "项目");

        let missing_target = vault.call("move_note", json!({ "note_id": note_id }));
        assert!(!missing_target.ok);
        let root_target = vault.call(
            "move_note",
            json!({ "note_id": note_id, "folder_path": "主目录" }),
        );
        assert!(!root_target.ok);
        assert!(root_target.payload["error"]
            .as_str()
            .unwrap()
            .contains("根目录"));
        let note_target = vault.call("move_note", json!({ "note_id": note_id, "folder_id": note_id }));
        assert!(!note_target.ok);

        let uid = created.payload["uid"].as_str().unwrap().to_string();
        let by_uid = vault.call("rename_note", json!({ "uid": uid, "title": "再次改名" }));
        assert!(by_uid.ok, "{:?}", by_uid.payload);
        assert_eq!(by_uid.payload["title"], "再次改名");
    }

    #[test]
    fn tags_can_be_listed_added_and_removed() {
        let vault = TestVault::new("tags");
        let created = vault.call("create_note", json!({ "title": "标签笔记", "content": "正文" }));
        let note_id = created.payload["id"].as_i64().unwrap();

        let added = vault.call("add_tag", json!({ "note_id": note_id, "tag": "工作/项目" }));
        assert!(added.ok, "{:?}", added.payload);
        assert_eq!(added.payload["tag"], "工作/项目");
        assert!(added.payload["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tag| tag == "工作/项目"));

        let listed = vault.call("list_tags", json!({}));
        assert!(listed.ok);
        assert!(listed.payload["tags"]
            .as_array()
            .unwrap()
            .iter()
            .any(|tag| tag["path"] == "工作/项目" && tag["count"] == 1));

        let removed = vault.call("remove_tag", json!({ "note_id": note_id, "tag": "工作/项目" }));
        assert!(removed.ok);
        assert!(removed.payload["tags"].as_array().unwrap().is_empty());
    }

    #[test]
    fn read_only_mode_rejects_every_mutating_tool_but_allows_reads() {
        let vault = TestVault::new("readonly");
        let created = vault.call("create_note", json!({ "title": "只读测试", "content": "原文" }));
        let note_id = created.payload["id"].as_i64().unwrap();

        for (name, args) in [
            ("create_note", json!({ "title": "新笔记" })),
            ("update_note", json!({ "note_id": note_id, "mode": "replace", "content": "改" })),
            ("rename_note", json!({ "note_id": note_id, "title": "改名" })),
            ("move_note", json!({ "note_id": note_id, "folder_path": "默认" })),
            ("add_tag", json!({ "note_id": note_id, "tag": "x" })),
            ("remove_tag", json!({ "note_id": note_id, "tag": "x" })),
        ] {
            let outcome = vault.call_readonly(name, args);
            assert!(!outcome.ok, "{name} should be rejected in read-only mode");
            assert_eq!(outcome.payload["code"], "read_only", "{name}");
            assert!(!outcome.mutated);
        }
        let read = vault.call_readonly("read_note", json!({ "note_id": note_id }));
        assert!(read.ok);
        assert_eq!(read.payload["markdown"], "原文");
        assert!(vault.call_readonly("list_folders", json!({})).ok);
        assert!(vault.call_readonly("search_notes", json!({ "query": "原文" })).ok);
    }

    #[test]
    fn unknown_tool_and_missing_note_reference_are_reported() {
        let vault = TestVault::new("errors");
        assert_eq!(
            execute(&vault.db(), false, "nope", &json!({})),
            ToolCall::UnknownTool
        );
        let missing = vault.call("read_note", json!({}));
        assert!(!missing.ok);
        assert!(missing.payload["error"].as_str().unwrap().contains("note_id"));
        let not_found = vault.call("read_note", json!({ "note_id": 9999 }));
        assert!(!not_found.ok);
        let bad_args = match execute(&vault.db(), false, "read_note", &json!([1, 2])) {
            ToolCall::Outcome(outcome) => outcome,
            ToolCall::UnknownTool => panic!("known tool"),
        };
        assert!(!bad_args.ok);
    }
}
