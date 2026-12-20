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

use crate::ai::images::{
    extract_image_targets, image_data_url, is_remote_url, normalized_image_mime, strip_content_suffix,
    target_basename,
};
use crate::ai::protocol::validate_image_data_url;
use crate::attachments::{
    basename as attachment_basename, read_attachment_bytes_for_path, vault_root_for_connection,
};
use crate::db::block::blocks_for_node;
use crate::db::{self, Attachment, Node};
use crate::index::query::{self as core_query, QueryPage};
use crate::note;
use crate::recovery;
use crate::search::SearchOptions;
use crate::tree;

/// Default number of lines returned by `read_note` when `limit` is omitted.
/// Long notes are read in small numbered slices (like a code editor's Read).
pub const READ_NOTE_DEFAULT_LINES: usize = 120;
/// Maximum number of lines a single `read_note` call returns; larger limits
/// are clamped and reported via `limit_clamped`.
pub const READ_NOTE_MAX_LINES: usize = 400;
/// Maximum matches returned by one `search_note` call.
pub const SEARCH_NOTE_MAX_MATCHES: usize = 200;
/// Maximum characters of a single line shown in search / diff snippets.
const LINE_PREVIEW_CHARS: usize = 240;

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
    /// Image data URLs (`data:image/...;base64,...`) returned by image tools
    /// such as `view_note_image`. The agent loop injects these into the next
    /// model request as multimodal user content.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
}

/// Chinese display name for a tool (used in summaries and the UI).
pub fn tool_display_name(name: &str) -> &'static str {
    match name {
        "list_folders" => "查看文件夹",
        "list_notes" => "查看笔记列表",
        "search_notes" => "检索笔记",
        "search_note" => "搜索笔记",
        "get_note_outline" => "查看大纲",
        "read_note" => "读取笔记范围",
        "create_note" => "创建笔记",
        "update_note" => "修改笔记",
        "edit_note" => "编辑笔记补丁",
        "replace_in_note" => "替换笔记内容",
        "view_note_image" => "查看图片",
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
            "在笔记库中全文检索（标题、正文、标签、附件 OCR），返回匹配的笔记 id、标题与匹配片段。用于跨笔记定位，之后用 get_note_outline / search_note / read_note 查看具体内容。",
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
            "search_note",
            "在单篇笔记内按行搜索（类似编辑器内查找/grep）：query 为普通文本（默认不区分大小写），regex=true 时按正则表达式匹配；case_sensitive=true 区分大小写；context 为匹配行前后附带的上下文行数（0-3，默认 1）。返回匹配总数、每个匹配的行号/列号/该行文本与上下文。定位后再用 read_note 读取附近行、用 edit_note 精确修改。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "笔记的数字 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" },
                    "query": { "type": "string", "description": "要搜索的文本或正则表达式" },
                    "regex": { "type": "boolean", "description": "是否把 query 当作正则表达式（默认 false）" },
                    "case_sensitive": { "type": "boolean", "description": "是否区分大小写（默认 false）" },
                    "context": { "type": "integer", "description": "每个匹配前后附带的上下文行数（0-3，默认 1）" },
                    "limit": { "type": "integer", "description": "最多返回的匹配数，默认 50，最大 200" }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        ),
        tool(
            "get_note_outline",
            "返回指定笔记的标题大纲：每个 Markdown 标题的层级、标题文本、起始行号与结束行号，以及笔记的总行数与总字符数。用于在长笔记中快速了解结构，决定 read_note 的 offset/limit。",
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
            "read_note",
            "分段读取指定笔记的 Markdown 正文（带行号）。用 offset（起始行，从 1 开始，默认 1）和 limit（读取行数，默认 120，最大 400）读取小范围；返回带行号的 content、total_lines、start_line/end_line 与 truncated（后面还有内容时为 true，可用 offset=end_line+1 继续读）。长笔记不要整篇读取，先用 get_note_outline 或 search_note 定位，只读需要的行。正文中的图片只返回 Markdown 引用文本；需要查看图片画面时调用 view_note_image。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "笔记的数字 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" },
                    "offset": { "type": "integer", "description": "起始行号，从 1 开始，默认 1" },
                    "limit": { "type": "integer", "description": "读取行数，默认 120，最大 400" }
                },
                "additionalProperties": false
            }),
        ),
        tool(
            "view_note_image",
            "查看笔记中的一张图片内容（把笔记附件库里的本地图片作为图片内容提供给你）。参数：note_id 或 uid；图片用 href（Markdown 图片引用里的地址或文件名，如 assets/xxx.jpg）或 index（按在笔记中出现的顺序，从 1 开始）指定。read_note 只返回 Markdown 图片引用文本，不会附带图片画面；当用户询问图片内容或 read_note 提示存在图片时，必须调用本工具查看图片后再回答，不要只说看不到图片。支持 PNG、JPEG、WebP、GIF，单张上限 4 MB。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "笔记的数字 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" },
                    "href": { "type": "string", "description": "Markdown 中的图片引用地址或文件名（如 assets/xxx.jpg）" },
                    "index": { "type": "integer", "description": "第几张图片，按在笔记中出现的顺序从 1 开始" }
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
            "修改已有笔记的正文：mode=replace 替换整篇正文，mode=append 在原文末尾追加内容；可选同时重命名标题。注意 replace 会整篇覆盖，长笔记局部修改请优先使用 edit_note。",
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
            "edit_note",
            "精确编辑笔记的局部内容（补丁式替换）：把 old_string 替换为 new_string，old_string 必须与笔记原文完全一致（包含空白和换行）。默认要求 old_string 在范围内唯一匹配；找不到或多处匹配时返回错误、候选行号与上下文，请补充更多上下文，或用 heading / start_line+end_line 缩小范围，或 replace_all=true 替换范围内全部匹配。new_string 为空字符串表示删除。修改后返回变更行号与 diff。修改长笔记优先使用本工具，不要整篇重写。",
            json!({
                "type": "object",
                "properties": {
                    "note_id": { "type": "integer", "description": "要修改的笔记 id" },
                    "uid": { "type": "string", "description": "笔记的稳定 uid（与 note_id 二选一）" },
                    "old_string": { "type": "string", "description": "要替换的原文（必须与笔记完全一致，含空白/换行）" },
                    "new_string": { "type": "string", "description": "替换后的新文本（空字符串表示删除）" },
                    "replace_all": { "type": "boolean", "description": "替换范围内全部匹配（默认 false，只允许唯一匹配）" },
                    "heading": { "type": "string", "description": "只在指定标题（不含 # 号的标题文本）的章节内查找（可选）" },
                    "start_line": { "type": "integer", "description": "限定查找范围的起始行（从 1 开始，含，可选）" },
                    "end_line": { "type": "integer", "description": "限定查找范围的结束行（含，可选；不传则到笔记末尾）" }
                },
                "required": ["old_string", "new_string"],
                "additionalProperties": false
            }),
        ),
        tool(
            "replace_in_note",
            "在笔记中按旧文本精确查找并替换为新文本（兼容工具；新调用优先使用 edit_note）。默认要求唯一匹配；多处匹配时用 occurrence（第几处，从 1 开始）或 all=true（全部替换），也可用 heading（只在指定标题的章节内查找）或 paragraph（只在第 N 段内查找）限定范围。找不到或多处匹配时会返回错误和候选位置。",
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
            "在隔离的 JavaScript 沙箱（Web Worker，无 DOM/本地存储/本地文件访问）中执行一段异步 JS 代码，适合批量搜索替换、解析网页结果并写回笔记等复杂任务。用 return 返回结果，console.log 输出日志。沙箱提供：fetch(url, options)（仅 http/https，桌面端经本地代理绕过 CORS；返回 {status, ok, headers, text(), json()}）、notes.search(query, opts)、notes.read(idOrUid, {offset, limit})（返回带行号的 content、total_lines、truncated）、notes.replace(idOrUid, oldText, newText, opts)、notes.update(idOrUid, content, opts)、notes.create({title, content, folder_id})、notes.listFolders()、notes.listNotes(opts)。限制：执行超时 10 秒，输出与返回值有长度上限。安全提示：执行前请确认用户意图；notes 修改会真实写入笔记（可撤销/进历史），不要执行删除性、破坏性或泄露隐私的代码。",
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
        images: Vec::new(),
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
        images: Vec::new(),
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

/// Split Markdown into lines the same way `str::lines` does (LF / CRLF aware,
/// no trailing empty line for a final newline).
fn markdown_lines(markdown: &str) -> Vec<&str> {
    markdown.lines().collect()
}

/// Truncate a single line for previews, appending `…` when cut.
fn truncate_line(text: &str, limit: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// Format `lines` as `  12\ttext` rows starting at 1-based `start_line`.
fn format_numbered_lines(lines: &[&str], start_line: usize) -> String {
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| format!("{:>4}\t{}", start_line + index, line))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Context lines before / after `line_index` (0-based), each truncated.
fn line_context(lines: &[&str], line_index: usize, context: usize) -> (Vec<String>, Vec<String>) {
    let before_start = line_index.saturating_sub(context);
    let before: Vec<String> = if line_index > before_start {
        lines[before_start..line_index]
            .iter()
            .map(|line| truncate_line(line, LINE_PREVIEW_CHARS))
            .collect()
    } else {
        Vec::new()
    };
    let after_end = (line_index + 1 + context).min(lines.len());
    let after: Vec<String> = if after_end > line_index + 1 {
        lines[line_index + 1..after_end]
            .iter()
            .map(|line| truncate_line(line, LINE_PREVIEW_CHARS))
            .collect()
    } else {
        Vec::new()
    };
    (before, after)
}

/// Byte range covering lines `start_line..=end_line` (1-based, inclusive).
/// Returns `None` when the range does not exist in `markdown`.
fn line_byte_range(markdown: &str, start_line: usize, end_line: usize) -> Option<(usize, usize)> {
    if start_line == 0 || end_line < start_line {
        return None;
    }
    let mut offset = 0usize;
    let mut start = None;
    let mut end = None;
    for (index, line) in markdown.split_inclusive('\n').enumerate() {
        let number = index + 1;
        if number == start_line {
            start = Some(offset);
        }
        offset += line.len();
        if number == end_line {
            end = Some(offset);
        }
    }
    match (start, end) {
        (Some(start), Some(end)) => Some((start, end)),
        _ => None,
    }
}

/// Find the attachment row of a note that matches a Markdown image target
/// (basename exact, or after stripping the importer's content-hash suffix).
fn find_note_attachment_row(conn: &Connection, note_id: i64, target: &str) -> Option<Attachment> {
    let wanted = target_basename(target);
    if wanted.is_empty() {
        return None;
    }
    let wanted_stripped = strip_content_suffix(&wanted);
    let rows = db::attachments_for_node(conn, note_id).ok()?;
    for row in rows {
        let base = attachment_basename(&row.path).to_lowercase();
        if base == wanted || strip_content_suffix(&base) == wanted_stripped {
            return Some(row);
        }
    }
    None
}

/// Read the bytes for an attachment row: database blob first, then the
/// disposable cache file / recorded legacy path under the vault root.
fn attachment_row_bytes(conn: &Connection, row: &Attachment) -> Option<Vec<u8>> {
    let mut blob_hash = row.blob_hash.clone().filter(|hash| !hash.is_empty());
    if blob_hash.is_none()
        && !row.hash.is_empty()
        && db::blob_exists(conn, &row.hash).unwrap_or(false)
    {
        blob_hash = Some(row.hash.clone());
    }
    if let Some(hash) = blob_hash {
        if let Ok(Some(bytes)) = db::blob_bytes(conn, &hash) {
            return Some(bytes);
        }
    }
    let root = vault_root_for_connection(conn)?;
    read_attachment_bytes_for_path(conn, root, &row.path)
        .ok()
        .flatten()
        .map(|attachment| attachment.bytes)
}

fn target_file_name(target: &str) -> &str {
    target.rsplit(['/', '\\']).next().unwrap_or(target)
}

/// Resolve one Markdown image target into a data URL (when possible) plus a
/// metadata object describing the outcome.
fn resolve_note_image(
    conn: &Connection,
    note_id: i64,
    target: &str,
    include_images: bool,
) -> (Option<String>, Value, Option<String>) {
    let href = target.trim().to_string();
    let display_name = target_file_name(&href).to_string();
    let mut meta = json!({
        "href": href,
        "filename": display_name,
        "attached": false,
    });
    if href.starts_with("data:image/") {
        if !include_images {
            let reason = "当前模型标记为不支持图片（supports_images=false），未附带图片内容".to_string();
            meta["reason"] = json!(reason);
            return (None, meta, Some(reason));
        }
        if validate_image_data_url(&href).is_ok() {
            meta["attached"] = json!(true);
            return (Some(href), meta, None);
        }
        let reason = "内联图片数据无效或过大".to_string();
        meta["reason"] = json!(reason);
        return (None, meta, Some(reason));
    }
    if is_remote_url(&href) {
        let reason = "远程图片未读取（仅支持笔记附件中的本地图片）".to_string();
        meta["reason"] = json!(reason);
        return (None, meta, Some(reason));
    }
    if !include_images {
        let reason = "当前模型标记为不支持图片（supports_images=false），未附带图片内容".to_string();
        meta["reason"] = json!(reason);
        return (None, meta, Some(reason));
    }
    let Some(row) = find_note_attachment_row(conn, note_id, &href) else {
        let reason = format!("未找到图片对应的笔记附件：{display_name}");
        meta["reason"] = json!(reason);
        return (None, meta, Some(reason));
    };
    let stored_name = attachment_basename(&row.path).to_string();
    meta["filename"] = json!(stored_name);
    let Some(mime) = normalized_image_mime(row.mime.as_deref(), &stored_name) else {
        let reason = "不支持的图片格式（仅支持 PNG、JPEG、WebP、GIF）".to_string();
        meta["reason"] = json!(reason);
        return (None, meta, Some(reason));
    };
    meta["mime"] = json!(mime);
    let Some(bytes) = attachment_row_bytes(conn, &row) else {
        let reason = "无法读取图片字节（附件文件或数据库记录缺失）".to_string();
        meta["reason"] = json!(reason);
        return (None, meta, Some(reason));
    };
    meta["size"] = json!(bytes.len());
    match image_data_url(mime, &bytes) {
        Ok(url) => {
            meta["attached"] = json!(true);
            (Some(url), meta, None)
        }
        Err(reason) => {
            meta["reason"] = json!(reason);
            (None, meta, Some(reason))
        }
    }
}

fn image_ref_list(targets: &[String]) -> Vec<Value> {
    targets
        .iter()
        .enumerate()
        .map(|(index, href)| {
            json!({
                "index": index + 1,
                "href": href,
                "filename": target_file_name(href),
            })
        })
        .collect()
}

fn tool_view_note_image(conn: &Connection, args: &Value, include_images: bool) -> ToolExecution {
    let name = "view_note_image";
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure(name, error),
    };
    let note = match note::get_note(conn, note_id) {
        Ok(note) => note,
        Err(error) => return failure(name, error.to_string()),
    };
    let markdown = match note_markdown(conn, note_id) {
        Ok(markdown) => markdown,
        Err(error) => return failure(name, error),
    };
    let targets = extract_image_targets(&markdown);
    let title = note.node.title.clone();
    let display_title = if title.trim().is_empty() { "未命名" } else { title.as_str() };
    if targets.is_empty() {
        return failure_with_details(
            name,
            format!("笔记《{display_title}》中没有图片引用"),
            json!({ "id": note_id, "title": title, "images": [] }),
        );
    }
    let href_arg = ["href", "image", "src", "target", "filename", "name"]
        .iter()
        .find_map(|key| arg_str(args, key))
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let index_arg = arg_i64(args, "index")
        .or_else(|| arg_i64(args, "image_index"))
        .or_else(|| arg_i64(args, "which"));
    let target = if let Some(href) = href_arg {
        let normalized = href.split(['#', '?']).next().unwrap_or(&href).trim().to_string();
        targets
            .iter()
            .find(|item| {
                item.eq_ignore_ascii_case(&normalized)
                    || target_basename(item) == target_basename(&normalized)
                    || strip_content_suffix(&target_basename(item))
                        == strip_content_suffix(&target_basename(&normalized))
            })
            .cloned()
            .unwrap_or(normalized)
    } else if let Some(index) = index_arg {
        if index < 1 || index as usize > targets.len() {
            return failure_with_details(
                name,
                format!("index={index} 超出范围（这篇笔记共有 {} 张图片）", targets.len()),
                json!({ "id": note_id, "title": title, "images": image_ref_list(&targets) }),
            );
        }
        targets[(index - 1) as usize].clone()
    } else if targets.len() == 1 {
        targets[0].clone()
    } else {
        return failure_with_details(
            name,
            format!(
                "这篇笔记有 {} 张图片，请用 href 或 index（1 到 {}）指定要查看哪一张",
                targets.len(),
                targets.len()
            ),
            json!({ "id": note_id, "title": title, "images": image_ref_list(&targets) }),
        );
    };
    let (data_url, meta, error) = resolve_note_image(conn, note_id, &target, include_images);
    let mut payload = json!({
        "ok": error.is_none(),
        "id": note_id,
        "title": title,
        "href": target,
        "filename": meta["filename"],
        "mime": meta["mime"],
        "size": meta["size"],
        "attached": meta["attached"],
        "image_count": targets.len(),
        "images": image_ref_list(&targets),
    });
    if let Some(reason) = error {
        payload["ok"] = json!(false);
        payload["error"] = json!(reason);
        payload["reason"] = json!(reason);
        let mut execution = failure_with_details(name, reason, payload);
        execution.note_id = Some(note_id);
        return execution;
    }
    payload["hint"] = json!(
        "图片内容已作为下一条用户消息的图片附件提供给你；请直接查看图片内容并回答，不要声称看不到图片。"
    );
    let filename = meta["filename"].as_str().unwrap_or("图片");
    let mut execution = success(
        name,
        payload,
        format!("查看笔记《{display_title}》图片：{filename}"),
        false,
        Some(note_id),
        None,
    );
    if let Some(url) = data_url {
        execution.images.push(url);
    }
    execution
}

fn tool_read_note(conn: &Connection, args: &Value) -> ToolExecution {
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure("read_note", error),
    };
    let offset_arg = arg_i64(args, "offset").or_else(|| arg_i64(args, "start_line"));
    let limit_arg = arg_i64(args, "limit");
    let offset = match offset_arg.unwrap_or(1) {
        value if value < 1 => {
            return failure_with_details(
                "read_note",
                "offset 必须是从 1 开始的行号",
                json!({ "offset": value }),
            );
        }
        value => value as usize,
    };
    if let Some(limit) = limit_arg {
        if limit < 1 {
            return failure_with_details(
                "read_note",
                "limit 必须大于 0",
                json!({ "limit": limit }),
            );
        }
    }
    match note::get_note(conn, note_id) {
        Ok(note) => match note_markdown(conn, note_id) {
            Ok(markdown) => {
                let lines = markdown_lines(&markdown);
                let total_lines = lines.len();
                let total_chars = markdown.chars().count();
                let title = note.node.title.clone();
                let display_title = if title.trim().is_empty() { "未命名" } else { title.as_str() };
                if total_lines == 0 {
                    if offset > 1 {
                        return failure_with_details(
                            "read_note",
                            format!("起始行 {offset} 超出范围（这篇笔记为空，共 0 行）"),
                            json!({ "total_lines": 0, "offset": offset }),
                        );
                    }
                    return success(
                        "read_note",
                        json!({
                            "ok": true,
                            "id": note.node.id,
                            "title": title,
                            "folder_id": note.node.parent_id,
                            "created_at": note.node.created_at,
                            "updated_at": note.node.updated_at,
                            "total_lines": 0,
                            "total_chars": 0,
                            "offset": 1,
                            "limit": READ_NOTE_DEFAULT_LINES,
                            "start_line": 0,
                            "end_line": 0,
                            "truncated": false,
                            "content": "",
                        }),
                        format!("读取笔记《{display_title}》（空笔记）"),
                        false,
                        Some(note.node.id),
                        None,
                    );
                }
                if offset > total_lines {
                    return failure_with_details(
                        "read_note",
                        format!("起始行 {offset} 超出范围（共 {total_lines} 行）"),
                        json!({ "total_lines": total_lines, "offset": offset }),
                    );
                }
                let requested_limit = limit_arg.unwrap_or(READ_NOTE_DEFAULT_LINES as i64).max(1) as usize;
                let limit = requested_limit.min(READ_NOTE_MAX_LINES);
                let limit_clamped = requested_limit > READ_NOTE_MAX_LINES;
                let start_index = offset - 1;
                let end_index = (start_index + limit).min(total_lines);
                let end_line = end_index; // 1-based inclusive line number
                let truncated = end_index < total_lines;
                let numbered = format_numbered_lines(&lines[start_index..end_index], offset);
                let mut payload = json!({
                    "ok": true,
                    "id": note.node.id,
                    "title": title,
                    "folder_id": note.node.parent_id,
                    "created_at": note.node.created_at,
                    "updated_at": note.node.updated_at,
                    "total_lines": total_lines,
                    "total_chars": total_chars,
                    "offset": offset,
                    "limit": limit,
                    "start_line": offset,
                    "end_line": end_line,
                    "truncated": truncated,
                    "content": numbered,
                });
                if limit_clamped {
                    payload["limit_clamped"] = json!(true);
                }
                if truncated {
                    let next_offset = end_line + 1;
                    payload["next_offset"] = json!(next_offset);
                    payload["hint"] = json!(format!(
                        "仅显示第 {offset}–{end_line} 行（共 {total_lines} 行）。继续读取请用 offset={next_offset}；定位内容可用 search_note 或 get_note_outline；局部修改请用 edit_note（old_string/new_string），不要用 update_note 整篇覆盖未读内容。"
                    ));
                }
                let range_text = lines[start_index..end_index].join("\n");
                let image_targets = extract_image_targets(&range_text);
                if !image_targets.is_empty() {
                    let refs: Vec<Value> = image_targets
                        .iter()
                        .enumerate()
                        .map(|(index, href)| {
                            json!({
                                "index": index + 1,
                                "href": href,
                                "filename": target_file_name(href),
                            })
                        })
                        .collect();
                    payload["images"] = json!(refs);
                    payload["image_hint"] = json!(format!(
                        "读取范围内有 {} 个图片引用（见 images）。read_note 只返回 Markdown 图片引用文本，不包含图片画面；需要查看图片内容时请调用 view_note_image（note_id 或 uid + href 或 index，index 从 1 开始）。",
                        image_targets.len()
                    ));
                }
                let range_label = if offset == end_line {
                    format!("第 {offset} 行")
                } else {
                    format!("第 {offset}–{end_line} 行")
                };
                let summary = if truncated || offset > 1 {
                    format!("读取笔记《{display_title}》（{range_label}，共 {total_lines} 行）")
                } else {
                    format!("读取笔记《{display_title}》（共 {total_lines} 行）")
                };
                success(
                    "read_note",
                    payload,
                    summary,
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

fn tool_search_note(conn: &Connection, args: &Value) -> ToolExecution {
    let name = "search_note";
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure(name, error),
    };
    let query = arg_str(args, "query").unwrap_or_default();
    if query.is_empty() {
        return failure(name, "搜索内容不能为空");
    }
    let regex_mode = args.get("regex").and_then(Value::as_bool).unwrap_or(false);
    let case_sensitive = args.get("case_sensitive").and_then(Value::as_bool).unwrap_or(false);
    let context = arg_i64(args, "context").unwrap_or(1).clamp(0, 3) as usize;
    let limit = arg_i64(args, "limit").unwrap_or(50).clamp(1, SEARCH_NOTE_MAX_MATCHES as i64) as usize;
    let pattern = if regex_mode {
        query.clone()
    } else {
        regex::escape(&query)
    };
    let compiled = match regex::RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .multi_line(true)
        .build()
    {
        Ok(regex) => regex,
        Err(error) => {
            return failure_with_details(
                name,
                format!("正则表达式无效：{error}"),
                json!({ "query": query, "regex": regex_mode }),
            );
        }
    };
    let note = match note::get_note(conn, note_id) {
        Ok(note) => note,
        Err(error) => return failure(name, error.to_string()),
    };
    let markdown = match note_markdown(conn, note_id) {
        Ok(markdown) => markdown,
        Err(error) => return failure(name, error),
    };
    let lines = markdown_lines(&markdown);
    let mut match_count = 0usize;
    let mut matches: Vec<Value> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        for found in compiled.find_iter(line) {
            match_count += 1;
            if matches.len() >= limit {
                continue;
            }
            let column = line[..found.start()].chars().count() + 1;
            let end_column = line[..found.end()].chars().count() + 1;
            let (before, after) = line_context(&lines, index, context);
            matches.push(json!({
                "line": index + 1,
                "column": column,
                "end_column": end_column,
                "text": truncate_line(line, LINE_PREVIEW_CHARS),
                "before": before,
                "after": after,
            }));
        }
    }
    let returned = matches.len();
    let title = note.node.title.clone();
    let display_title = if title.trim().is_empty() { "未命名" } else { title.as_str() };
    let mut payload = json!({
        "ok": true,
        "id": note.node.id,
        "title": title,
        "query": query,
        "regex": regex_mode,
        "case_sensitive": case_sensitive,
        "total_lines": lines.len(),
        "match_count": match_count,
        "returned": returned,
        "truncated": match_count > returned,
        "matches": matches,
    });
    if match_count > returned {
        payload["hint"] = json!(format!(
            "只显示前 {returned} 处匹配（共 {match_count} 处），可用更精确的 query、regex=true 或 case_sensitive=true 缩小范围。"
        ));
    }
    success(
        name,
        payload,
        format!("搜索笔记《{display_title}》「{query}」：{match_count} 处匹配"),
        false,
        Some(note.node.id),
        None,
    )
}

fn tool_get_note_outline(conn: &Connection, args: &Value) -> ToolExecution {
    let name = "get_note_outline";
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure(name, error),
    };
    let note = match note::get_note(conn, note_id) {
        Ok(note) => note,
        Err(error) => return failure(name, error.to_string()),
    };
    let markdown = match note_markdown(conn, note_id) {
        Ok(markdown) => markdown,
        Err(error) => return failure(name, error),
    };
    let lines = markdown_lines(&markdown);
    let total_lines = lines.len();
    let total_chars = markdown.chars().count();
    let headings = heading_lines(&markdown);
    let line_numbers: Vec<usize> = headings
        .iter()
        .map(|heading| markdown[..heading.line_start].matches('\n').count() + 1)
        .collect();
    let outline: Vec<Value> = headings
        .iter()
        .enumerate()
        .map(|(index, heading)| {
            let line = line_numbers[index];
            let end_line = headings
                .iter()
                .enumerate()
                .skip(index + 1)
                .find(|(_, next)| next.level <= heading.level)
                .map(|(next_index, _)| line_numbers[next_index].saturating_sub(1).max(line))
                .unwrap_or(total_lines);
            json!({
                "line": line,
                "end_line": end_line,
                "level": heading.level,
                "title": heading.text,
            })
        })
        .collect();
    let title = note.node.title.clone();
    let display_title = if title.trim().is_empty() { "未命名" } else { title.as_str() };
    let mut payload = json!({
        "ok": true,
        "id": note.node.id,
        "title": title,
        "total_lines": total_lines,
        "total_chars": total_chars,
        "heading_count": outline.len(),
        "headings": outline,
    });
    if headings.is_empty() {
        payload["hint"] = json!(
            "这篇笔记没有 Markdown 标题。可用 search_note 按关键词定位行号，再用 read_note(offset, limit) 分段读取。"
        );
    }
    success(
        name,
        payload,
        format!("查看笔记《{display_title}》大纲（{} 个标题，共 {total_lines} 行）", headings.len()),
        false,
        Some(note.node.id),
        None,
    )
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
        images: Vec::new(),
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
    // Clamp to a UTF-8 char boundary so callers may pass `end - 1` safely.
    let mut index = byte_offset.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    let before = &text[..index];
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

/// Fuzzy candidate lines for a zero-match `edit_note`: lines in scope that
/// contain the first line of `old_string` (or a short prefix of it).
fn edit_fuzzy_candidates(
    markdown: &str,
    old: &str,
    scope_start: usize,
    scope_end: usize,
    max: usize,
) -> Vec<Value> {
    let lines = markdown_lines(markdown);
    let mut needles: Vec<String> = Vec::new();
    let first_line = old.lines().next().unwrap_or("").trim();
    if !first_line.is_empty() {
        let chars: Vec<char> = first_line.chars().collect();
        for size in [chars.len(), 24, 12, 8, 4] {
            if size >= 4 && size <= chars.len() {
                let needle: String = chars[..size].iter().collect();
                let lower = needle.to_lowercase();
                if !needles.contains(&lower) {
                    needles.push(lower);
                }
            }
        }
    }
    if needles.is_empty() {
        for token in old.split(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '(' | ')' | '[' | ']' | '{' | '}' | ',' | ';' | '"' | '\'' | '`'
                )
        }) {
            let token = token.trim();
            if token.chars().count() >= 4 {
                let lower = token.to_lowercase();
                if !needles.contains(&lower) {
                    needles.push(lower);
                }
            }
        }
    }
    if needles.is_empty() {
        return Vec::new();
    }
    let mut candidates = Vec::new();
    let mut offset = 0usize;
    for (index, raw) in markdown.split_inclusive('\n').enumerate() {
        let line_start = offset;
        offset += raw.len();
        let line_end = offset;
        if line_end <= scope_start || line_start >= scope_end {
            continue;
        }
        let lower = raw.to_lowercase();
        if needles.iter().any(|needle| lower.contains(needle)) {
            let text = raw.trim_end_matches(['\n', '\r']);
            let (before, after) = line_context(&lines, index, 1);
            candidates.push(json!({
                "line": index + 1,
                "text": truncate_line(text, LINE_PREVIEW_CHARS),
                "before": before,
                "after": after,
            }));
            if candidates.len() >= max {
                break;
            }
        }
    }
    candidates
}

/// Short outline (line / level / title) included in zero-match errors so the
/// model can navigate long notes without a full read.
fn heading_brief(markdown: &str) -> Vec<Value> {
    heading_lines(markdown)
        .into_iter()
        .take(20)
        .map(|heading| {
            let line = markdown[..heading.line_start].matches('\n').count() + 1;
            json!({ "line": line, "level": heading.level, "title": heading.text })
        })
        .collect()
}

fn match_candidates_for_edit(
    markdown: &str,
    absolute_matches: &[usize],
    needle_len: usize,
    scope_label: &str,
) -> Value {
    let lines = markdown_lines(markdown);
    let list: Vec<Value> = absolute_matches
        .iter()
        .take(20)
        .enumerate()
        .map(|(index, absolute)| {
            let (line, column) = line_col_at(markdown, *absolute);
            let (before, after) = line_context(&lines, line.saturating_sub(1), 1);
            json!({
                "occurrence": index + 1,
                "line": line,
                "column": column,
                "snippet": snippet_around(markdown, *absolute, *absolute + needle_len, 40),
                "text": truncate_line(
                    lines.get(line.saturating_sub(1)).copied().unwrap_or(""),
                    LINE_PREVIEW_CHARS
                ),
                "before": before,
                "after": after,
            })
        })
        .collect();
    json!({
        "occurrences": absolute_matches.len(),
        "scope": scope_label,
        "matches": list,
        "matches_truncated": absolute_matches.len() > 20,
    })
}

/// Build a compact unified-diff style hunk for one replacement: up to two
/// lines of context before/after, removed old lines (`-`) and added new lines (`+`).
fn edit_diff(
    old_markdown: &str,
    new_markdown: &str,
    old_start: usize,
    old_text: &str,
    new_start: usize,
    new_text: &str,
) -> String {
    const CONTEXT: usize = 2;
    const LINE_LIMIT: usize = 300;
    let old_lines = markdown_lines(old_markdown);
    let new_lines = markdown_lines(new_markdown);
    let old_first = line_col_at(old_markdown, old_start).0;
    let old_last = if old_text.is_empty() {
        old_first.saturating_sub(1)
    } else {
        line_col_at(old_markdown, old_start + old_text.len() - 1).0
    };
    let new_first = line_col_at(new_markdown, new_start).0;
    let new_last = if new_text.is_empty() {
        new_first.saturating_sub(1)
    } else {
        line_col_at(new_markdown, new_start + new_text.len() - 1).0
    };
    let old_count = if old_last >= old_first {
        old_last - old_first + 1
    } else {
        0
    };
    let new_count = if new_last >= new_first {
        new_last - new_first + 1
    } else {
        0
    };
    let mut out: Vec<String> = vec![format!(
        "@@ -{old_first},{old_count} +{new_first},{new_count} @@"
    )];
    let before_start = old_first.saturating_sub(1).saturating_sub(CONTEXT);
    for line in old_lines
        .iter()
        .take(old_first.saturating_sub(1))
        .skip(before_start)
    {
        out.push(format!(" {}", truncate_line(line, LINE_LIMIT)));
    }
    if old_count > 0 {
        for line in old_lines.iter().skip(old_first - 1).take(old_count) {
            out.push(format!("-{}", truncate_line(line, LINE_LIMIT)));
        }
    }
    if new_count > 0 {
        for line in new_lines.iter().skip(new_first - 1).take(new_count) {
            out.push(format!("+{}", truncate_line(line, LINE_LIMIT)));
        }
    }
    let after_start = new_last.max(new_first.saturating_sub(1));
    for line in new_lines.iter().skip(after_start).take(CONTEXT) {
        out.push(format!(" {}", truncate_line(line, LINE_LIMIT)));
    }
    out.join("\n")
}

fn tool_edit_note(conn: &Connection, args: &Value) -> ToolExecution {
    let name = "edit_note";
    let note_id = match resolve_note_id(conn, args) {
        Ok(id) => id,
        Err(error) => return failure(name, error),
    };
    let Some(old_string) = arg_str(args, "old_string") else {
        return failure(name, "缺少 old_string");
    };
    if old_string.is_empty() {
        return failure(name, "old_string 不能为空");
    }
    let Some(new_string) = arg_str(args, "new_string") else {
        return failure(name, "缺少 new_string");
    };
    if old_string == new_string {
        return failure(name, "old_string 与 new_string 相同，无需修改");
    }
    let replace_all = args
        .get("replace_all")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let heading = arg_str(args, "heading")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let start_line = arg_i64(args, "start_line").or_else(|| arg_i64(args, "line"));
    let end_line = arg_i64(args, "end_line");
    if heading.is_some() && (start_line.is_some() || end_line.is_some()) {
        return failure(name, "heading 与 start_line/end_line 只能指定一个");
    }
    if start_line.is_none() && end_line.is_some() {
        return failure(name, "指定 end_line 时必须同时指定 start_line");
    }
    if let Some(value) = start_line {
        if value < 1 {
            return failure(name, "start_line 必须是从 1 开始的行号");
        }
    }
    if let Some(value) = end_line {
        if value < 1 {
            return failure(name, "end_line 必须是从 1 开始的行号");
        }
    }

    let existing = match note::get_note(conn, note_id) {
        Ok(note) => note,
        Err(error) => return failure(name, error.to_string()),
    };
    let markdown = match note_markdown(conn, note_id) {
        Ok(markdown) => markdown,
        Err(error) => return failure(name, error),
    };
    let total_lines = markdown_lines(&markdown).len();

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
    } else if let Some(start) = start_line {
        let start = start as usize;
        let end = end_line.unwrap_or(total_lines as i64) as usize;
        if start > total_lines {
            return failure_with_details(
                name,
                format!("start_line {start} 超出范围（共 {total_lines} 行）"),
                json!({ "total_lines": total_lines, "start_line": start }),
            );
        }
        if end > total_lines {
            return failure_with_details(
                name,
                format!("end_line {end} 超出范围（共 {total_lines} 行）"),
                json!({ "total_lines": total_lines, "end_line": end }),
            );
        }
        if end < start {
            return failure(name, "end_line 不能小于 start_line");
        }
        let Some((start_byte, end_byte)) = line_byte_range(&markdown, start, end) else {
            return failure_with_details(
                name,
                format!("行范围 {start}–{end} 无效（共 {total_lines} 行）"),
                json!({ "total_lines": total_lines }),
            );
        };
        let label = if start == end {
            format!("第 {start} 行")
        } else {
            format!("第 {start}–{end} 行")
        };
        (start_byte, end_byte, label)
    } else {
        (0, markdown.len(), "整篇笔记".to_string())
    };

    let scope = &markdown[scope_start..scope_end];
    let absolute_matches: Vec<usize> = scope
        .match_indices(&old_string)
        .map(|(offset, _)| scope_start + offset)
        .collect();
    if absolute_matches.is_empty() {
        let candidates = edit_fuzzy_candidates(&markdown, &old_string, scope_start, scope_end, 8);
        let headings = heading_brief(&markdown);
        return failure_with_details(
            name,
            format!(
                "在{scope_label}中未找到 old_string（共 {total_lines} 行）。请确认原文与空白/换行完全一致；可先用 search_note 或 read_note(offset, limit) 核对，也可用 heading 或 start_line/end_line 限定范围"
            ),
            json!({
                "occurrences": 0,
                "scope": scope_label,
                "total_lines": total_lines,
                "candidates": candidates,
                "headings": headings,
            }),
        );
    }
    let selected: Vec<usize> = if replace_all || absolute_matches.len() == 1 {
        absolute_matches.clone()
    } else {
        return failure_with_details(
            name,
            format!(
                "在{scope_label}中共找到 {} 处匹配，请提供更多上下文使 old_string 唯一，或设置 replace_all=true，或用 heading / start_line+end_line 缩小范围",
                absolute_matches.len()
            ),
            match_candidates_for_edit(&markdown, &absolute_matches, old_string.len(), &scope_label),
        );
    };

    let mut new_markdown =
        String::with_capacity(markdown.len() + selected.len() * new_string.len());
    let mut last = 0usize;
    for absolute in &selected {
        new_markdown.push_str(&markdown[last..*absolute]);
        new_markdown.push_str(&new_string);
        last = absolute + old_string.len();
    }
    new_markdown.push_str(&markdown[last..]);

    let first_old = selected[0];
    let before_snippet = snippet_around(&markdown, first_old, first_old + old_string.len(), 40);
    let after_snippet = snippet_around(
        &new_markdown,
        first_old,
        first_old + new_string.len(),
        40,
    );
    let diff = edit_diff(
        &markdown,
        &new_markdown,
        first_old,
        &old_string,
        first_old,
        &new_string,
    );
    let mut changed_lines: Vec<Value> = Vec::new();
    let mut byte_delta: isize = 0;
    for absolute in &selected {
        let old_line = line_col_at(&markdown, *absolute).0;
        let shifted = (*absolute as isize + byte_delta).max(0) as usize;
        let new_line = line_col_at(&new_markdown, shifted.min(new_markdown.len())).0;
        changed_lines.push(json!({ "old_line": old_line, "new_line": new_line }));
        byte_delta += new_string.len() as isize - old_string.len() as isize;
    }
    let changed_lines_truncated = changed_lines.len() > 50;
    if changed_lines_truncated {
        changed_lines.truncate(50);
    }
    let old_start_line = line_col_at(&markdown, first_old).0;
    let shifted_first = first_old; // the first replacement starts at the same byte offset
    let new_start_line = line_col_at(&new_markdown, shifted_first.min(new_markdown.len())).0;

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
    let mut payload = json!({
        "ok": true,
        "id": note_id,
        "title": title,
        "replaced": replaced,
        "occurrences": absolute_matches.len(),
        "scope": scope_label,
        "old_start_line": old_start_line,
        "new_start_line": new_start_line,
        "changed_lines": changed_lines,
        "before": before_snippet,
        "after": after_snippet,
        "diff": diff,
        "updated_at": final_node.updated_at,
        "chars": new_markdown.chars().count(),
        "total_lines": markdown_lines(&new_markdown).len(),
    });
    if changed_lines_truncated {
        payload["changed_lines_truncated"] = json!(true);
    }
    success(
        name,
        payload,
        format!("编辑笔记《{title}》（第 {old_start_line} 行，替换 {replaced} 处）"),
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
    execute_tool_with_options(conn, name, arguments, true)
}

/// Like [`execute_tool`], with `include_images` controlling whether image
/// tools may return image data URLs (false when the configured model is
/// marked as not supporting images).
pub fn execute_tool_with_options(
    conn: &Connection,
    name: &str,
    arguments: &str,
    include_images: bool,
) -> ToolExecution {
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
        "search_note" => tool_search_note(conn, &args),
        "get_note_outline" => tool_get_note_outline(conn, &args),
        "read_note" => tool_read_note(conn, &args),
        "view_note_image" => tool_view_note_image(conn, &args, include_images),
        "create_note" => tool_create_note(conn, &args),
        "update_note" => tool_update_note(conn, &args),
        "edit_note" => tool_edit_note(conn, &args),
        "replace_in_note" => tool_replace_in_note(conn, &args),
        "run_javascript" => failure(
            "run_javascript",
            "run_javascript 需要在客户端沙箱中执行（当前调用环境不支持）",
        ),
        other => failure(other, format!("未知工具：{other}")),
    }
}
