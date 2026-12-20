//! Built-in note tools for the server-side AI assistant.
//!
//! The desktop assistant executes its tools in Rust against the local SQLite
//! vault. The browser assistant runs on the server, so these tools operate on
//! the account's whole-vault snapshot instead, with the same names, argument
//! shapes, result payloads and error hints as
//! `znotes_core::ai::tools` (search → outline → ranged read → precise patch).
//!
//! Snapshot edits go through [`crate::vault`]: every call takes the process
//! vault lock, loads the freshest snapshot, applies the change under that lock
//! and persists it with [`crate::vault::save_locked_by`], so the normal
//! attribution, history versioning, `note-<id>` projection and realtime
//! broadcast all happen exactly like an RPC or desktop edit.
//!
//! Read tools map snapshot note/folder uids to the stable web-editor ids the
//! browser shell already uses (`vault_node_ids`), so the AI panel's active note
//! context and its "notes mutated" refresh line up with the editor.

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::history::Actor;
use crate::vault::{VaultFolder, VaultNote, VaultSnapshot};
use crate::AppState;

/// Default number of lines returned by `read_note` when `limit` is omitted.
pub const READ_NOTE_DEFAULT_LINES: usize = 120;
/// Maximum number of lines a single `read_note` call returns.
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
    /// True for tools that changed the vault (create / edit / update).
    pub mutated: bool,
    /// Note id touched by the call, when applicable.
    pub note_id: Option<i64>,
    /// New note id created by `create_note`.
    pub created_note_id: Option<i64>,
    /// Every note id touched by this call.
    #[serde(default)]
    pub note_ids: Vec<i64>,
}

/// Context one agent turn executes tool calls in.
#[derive(Clone)]
pub struct ToolContext {
    pub state: Arc<AppState>,
    pub user_id: String,
    pub actor: Actor,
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
        _ => "调用工具",
    }
}

/// OpenAI `tools` array describing every server-side note tool.
///
/// `run_javascript` is desktop-only (it runs in the desktop frontend's Web
/// Worker sandbox), so it is not advertised to the model here.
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
            "在笔记库中全文检索（标题、正文、标签），返回匹配的笔记 id、标题与匹配片段。用于跨笔记定位，之后用 get_note_outline / search_note / read_note 查看具体内容。",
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
            "分段读取指定笔记的 Markdown 正文（带行号）。用 offset（起始行，从 1 开始，默认 1）和 limit（读取行数，默认 120，最大 400）读取小范围；返回带行号的 content、total_lines、start_line/end_line 与 truncated（后面还有内容时为 true，可用 offset=end_line+1 继续读）。长笔记不要整篇读取，先用 get_note_outline 或 search_note 定位，只读需要的行。",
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

fn success(
    payload: Value,
    summary: String,
    mutated: bool,
    note_id: Option<i64>,
    created: Option<i64>,
) -> ToolExecution {
    let mut note_ids = Vec::new();
    if let Some(id) = note_id {
        note_ids.push(id);
    }
    if let Some(id) = created {
        if !note_ids.contains(&id) {
            note_ids.push(id);
        }
    }
    ToolExecution {
        ok: true,
        content: payload.to_string(),
        summary,
        mutated,
        note_id,
        created_note_id: created,
        note_ids,
    }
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

fn display_title(title: &str) -> &str {
    if title.trim().is_empty() {
        "未命名"
    } else {
        title
    }
}

/* -------------------------------------------------------------------------- */
/* Snapshot access helpers                                                    */
/* -------------------------------------------------------------------------- */

struct ResolvedNote {
    index: usize,
    id: i64,
}

fn note_id_for(ctx: &ToolContext, uid: &str) -> i64 {
    match ctx.state.store.resolve_vault_node_id(&ctx.user_id, uid, false) {
        Ok(id) => id,
        Err(error) => {
            tracing::warn!(error = %error, "resolving note id failed");
            0
        }
    }
}

fn folder_id_for(ctx: &ToolContext, uid: &str) -> i64 {
    match ctx.state.store.resolve_vault_node_id(&ctx.user_id, uid, true) {
        Ok(id) => id,
        Err(error) => {
            tracing::warn!(error = %error, "resolving folder id failed");
            0
        }
    }
}

fn folder_paths(snapshot: &VaultSnapshot) -> HashMap<String, String> {
    let by_uid: HashMap<&str, &VaultFolder> = snapshot
        .folders
        .iter()
        .map(|folder| (folder.uid.as_str(), folder))
        .collect();
    let mut paths = HashMap::new();
    for folder in &snapshot.folders {
        let mut names = Vec::new();
        let mut cursor = Some(folder.uid.as_str());
        let mut guard = 0;
        while let Some(uid) = cursor {
            guard += 1;
            if guard > 64 {
                break;
            }
            let Some(node) = by_uid.get(uid) else {
                break;
            };
            names.push(if node.title.trim().is_empty() {
                "未命名".to_string()
            } else {
                node.title.clone()
            });
            cursor = node.parent_uid.as_deref();
        }
        names.reverse();
        paths.insert(folder.uid.clone(), names.join(" / "));
    }
    paths
}

fn resolve_note(
    ctx: &ToolContext,
    snapshot: &VaultSnapshot,
    args: &Value,
) -> Result<ResolvedNote, String> {
    if let Some(note_id) = arg_i64(args, "note_id") {
        let uid = ctx
            .state
            .store
            .vault_uid_for_id(&ctx.user_id, note_id)
            .map_err(|error| error.to_string())?
            .ok_or_else(|| format!("note {note_id} not found"))?;
        let index = snapshot
            .notes
            .iter()
            .position(|note| note.uid == uid)
            .ok_or_else(|| format!("note {note_id} not found"))?;
        return Ok(ResolvedNote {
            index,
            id: note_id,
        });
    }
    if let Some(uid) = arg_str(args, "uid")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let index = snapshot
            .notes
            .iter()
            .position(|note| note.uid == uid)
            .ok_or_else(|| format!("未找到 uid 为 {uid} 的笔记"))?;
        let id = note_id_for(ctx, &uid);
        return Ok(ResolvedNote { index, id });
    }
    Err("缺少 note_id 或 uid".to_string())
}

fn with_snapshot_read(
    ctx: &ToolContext,
    name: &str,
    f: impl FnOnce(&VaultSnapshot) -> ToolExecution,
) -> ToolExecution {
    let _guard = crate::vault::lock();
    match crate::vault::load_locked(ctx.state.as_ref(), &ctx.user_id) {
        Ok((snapshot, _exists)) => f(&snapshot),
        Err(error) => failure(name, format!("读取笔记库失败：{error}")),
    }
}

fn with_snapshot_mutation(
    ctx: &ToolContext,
    name: &str,
    f: impl FnOnce(&mut VaultSnapshot) -> (ToolExecution, bool),
) -> ToolExecution {
    let _guard = crate::vault::lock();
    let (mut snapshot, _exists) = match crate::vault::load_locked(ctx.state.as_ref(), &ctx.user_id) {
        Ok(pair) => pair,
        Err(error) => return failure(name, format!("读取笔记库失败：{error}")),
    };
    let (execution, mutated) = f(&mut snapshot);
    if mutated {
        if let Err(error) = crate::vault::save_locked_by(
            ctx.state.as_ref(),
            &ctx.user_id,
            &mut snapshot,
            Some(&ctx.actor.author),
            Some(&ctx.actor.device),
        ) {
            return failure(name, format!("保存笔记失败：{error}"));
        }
    }
    execution
}

/* -------------------------------------------------------------------------- */
/* Text helpers (ported from znotes_core::ai::tools)                          */
/* -------------------------------------------------------------------------- */

fn markdown_lines(markdown: &str) -> Vec<&str> {
    markdown.lines().collect()
}

fn truncate_line(text: &str, limit: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn format_numbered_lines(lines: &[&str], start_line: usize) -> String {
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| format!("{:>4}\t{}", start_line + index, line))
        .collect::<Vec<_>>()
        .join("\n")
}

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

fn heading_section_range(
    markdown: &str,
    wanted: &str,
) -> Result<(usize, usize, String), (String, Vec<String>)> {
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
        return Err((format!("未找到标题「{needle}」"), candidates));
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
    let mut index = byte_offset.min(text.len());
    while index > 0 && !text.is_char_boundary(index) {
        index -= 1;
    }
    text[..index].chars().count()
}

fn line_col_at(text: &str, byte_offset: usize) -> (usize, usize) {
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

/* -------------------------------------------------------------------------- */
/* Read tools                                                                 */
/* -------------------------------------------------------------------------- */

fn tool_list_folders(ctx: &ToolContext, snapshot: &VaultSnapshot) -> ToolExecution {
    let paths = folder_paths(snapshot);
    let list: Vec<Value> = snapshot
        .folders
        .iter()
        .map(|folder| {
            json!({
                "id": folder_id_for(ctx, &folder.uid),
                "title": folder.title,
                "path": paths.get(&folder.uid).cloned().unwrap_or_default(),
            })
        })
        .collect();
    let count = list.len();
    success(
        json!({ "ok": true, "folders": list }),
        format!("查看文件夹（{count} 个）"),
        false,
        None,
        None,
    )
}

fn tool_list_notes(ctx: &ToolContext, snapshot: &VaultSnapshot, args: &Value) -> ToolExecution {
    let folder_id = arg_i64(args, "folder_id");
    let limit = arg_i64(args, "limit").unwrap_or(20).clamp(1, 50) as usize;
    let paths = folder_paths(snapshot);
    let filter_uid: Option<String> = match folder_id {
        Some(id) => ctx
            .state
            .store
            .vault_uid_for_id(&ctx.user_id, id)
            .ok()
            .flatten(),
        None => None,
    };
    let mut rows: Vec<(i64, &VaultNote)> = snapshot
        .notes
        .iter()
        .filter(|note| match folder_id {
            Some(_) => filter_uid.is_some() && note.parent_uid.as_deref() == filter_uid.as_deref(),
            None => true,
        })
        .map(|note| (note_id_for(ctx, &note.uid), note))
        .collect();
    rows.sort_by(|a, b| {
        b.1.updated_at
            .cmp(&a.1.updated_at)
            .then_with(|| b.0.cmp(&a.0))
    });
    rows.truncate(limit);
    let notes: Vec<Value> = rows
        .into_iter()
        .map(|(id, note)| {
            let parent_id = note.parent_uid.as_deref().map(|uid| folder_id_for(ctx, uid));
            let folder_path = note
                .parent_uid
                .as_ref()
                .and_then(|uid| paths.get(uid).cloned())
                .unwrap_or_default();
            json!({
                "id": id,
                "title": note.title,
                "folder_id": parent_id,
                "folder_path": folder_path,
                "updated_at": note.updated_at,
            })
        })
        .collect();
    let count = notes.len();
    success(
        json!({ "ok": true, "notes": notes }),
        format!("查看笔记列表（{count} 篇）"),
        false,
        None,
        None,
    )
}

/// Case-insensitive substring search returning the character index of the
/// match in `haystack`.
fn find_ci(haystack: &str, needle_lower: &str) -> Option<usize> {
    if needle_lower.is_empty() {
        return Some(0);
    }
    let lower = haystack.to_lowercase();
    let byte_index = lower.find(needle_lower)?;
    Some(lower[..byte_index].chars().count())
}

fn content_snippet(markdown: &str, char_index: usize, needle_chars: usize) -> String {
    let chars: Vec<char> = markdown.chars().collect();
    let start = char_index.saturating_sub(40);
    let end = (char_index + needle_chars + 80).min(chars.len());
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(chars[start..end].iter());
    if end < chars.len() {
        out.push('…');
    }
    out.replace(['\r', '\n'], " ")
}

fn tool_search_notes(ctx: &ToolContext, snapshot: &VaultSnapshot, args: &Value) -> ToolExecution {
    let query = arg_str(args, "query").unwrap_or_default();
    let query = query.trim().to_string();
    if query.is_empty() {
        return failure("search_notes", "搜索关键词不能为空");
    }
    let limit = arg_i64(args, "limit").unwrap_or(8).clamp(1, 20) as usize;
    let needle = query.to_lowercase();
    let needle_chars = query.chars().count();

    struct Hit<'a> {
        note: &'a VaultNote,
        score: u8,
        matched: &'static str,
        snippet: String,
    }
    let mut hits: Vec<Hit> = Vec::new();
    for note in &snapshot.notes {
        if find_ci(&note.title, &needle).is_some() {
            hits.push(Hit {
                note,
                score: 0,
                matched: "title",
                snippet: note.title.clone(),
            });
            continue;
        }
        if let Some(tag) = note
            .tags
            .iter()
            .find(|tag| tag.to_lowercase().contains(&needle))
        {
            hits.push(Hit {
                note,
                score: 1,
                matched: "tag",
                snippet: tag.clone(),
            });
            continue;
        }
        if let Some(index) = find_ci(&note.markdown, &needle) {
            hits.push(Hit {
                note,
                score: 2,
                matched: "body",
                snippet: content_snippet(&note.markdown, index, needle_chars),
            });
        }
    }
    hits.sort_by(|a, b| {
        a.score
            .cmp(&b.score)
            .then_with(|| b.note.updated_at.cmp(&a.note.updated_at))
            .then_with(|| b.note.uid.cmp(&a.note.uid))
    });
    hits.truncate(limit);
    let count = hits.len();
    let output: Vec<Value> = hits
        .into_iter()
        .map(|hit| {
            json!({
                "id": note_id_for(ctx, &hit.note.uid),
                "title": hit.note.title,
                "matched": hit.matched,
                "snippet": hit.snippet,
            })
        })
        .collect();
    success(
        json!({ "ok": true, "query": query, "hits": output }),
        format!("检索「{query}」：{count} 条结果"),
        false,
        None,
        None,
    )
}

fn tool_read_note(ctx: &ToolContext, snapshot: &VaultSnapshot, args: &Value) -> ToolExecution {
    let resolved = match resolve_note(ctx, snapshot, args) {
        Ok(value) => value,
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
    let note = &snapshot.notes[resolved.index];
    let folder_id = note.parent_uid.as_deref().map(|uid| folder_id_for(ctx, uid));
    let markdown = note.markdown.clone();
    let lines = markdown_lines(&markdown);
    let total_lines = lines.len();
    let total_chars = markdown.chars().count();
    let title = note.title.clone();
    let display = display_title(&title).to_string();
    if total_lines == 0 {
        if offset > 1 {
            return failure_with_details(
                "read_note",
                format!("起始行 {offset} 超出范围（这篇笔记为空，共 0 行）"),
                json!({ "total_lines": 0, "offset": offset }),
            );
        }
        return success(
            json!({
                "ok": true,
                "id": resolved.id,
                "title": title,
                "folder_id": folder_id,
                "created_at": note.created_at,
                "updated_at": note.updated_at,
                "total_lines": 0,
                "total_chars": 0,
                "offset": 1,
                "limit": READ_NOTE_DEFAULT_LINES,
                "start_line": 0,
                "end_line": 0,
                "truncated": false,
                "content": "",
            }),
            format!("读取笔记《{display}》（空笔记）"),
            false,
            Some(resolved.id),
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
    let end_line = end_index;
    let truncated = end_index < total_lines;
    let numbered = format_numbered_lines(&lines[start_index..end_index], offset);
    let mut payload = json!({
        "ok": true,
        "id": resolved.id,
        "title": title,
        "folder_id": folder_id,
        "created_at": note.created_at,
        "updated_at": note.updated_at,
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
    let range_label = if offset == end_line {
        format!("第 {offset} 行")
    } else {
        format!("第 {offset}–{end_line} 行")
    };
    let summary = if truncated || offset > 1 {
        format!("读取笔记《{display}》（{range_label}，共 {total_lines} 行）")
    } else {
        format!("读取笔记《{display}》（共 {total_lines} 行）")
    };
    success(payload, summary, false, Some(resolved.id), None)
}

fn tool_search_note(ctx: &ToolContext, snapshot: &VaultSnapshot, args: &Value) -> ToolExecution {
    let name = "search_note";
    let resolved = match resolve_note(ctx, snapshot, args) {
        Ok(value) => value,
        Err(error) => return failure(name, error),
    };
    let query = arg_str(args, "query").unwrap_or_default();
    if query.is_empty() {
        return failure(name, "搜索内容不能为空");
    }
    let regex_mode = args.get("regex").and_then(Value::as_bool).unwrap_or(false);
    let case_sensitive = args
        .get("case_sensitive")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let context = arg_i64(args, "context").unwrap_or(1).clamp(0, 3) as usize;
    let limit = arg_i64(args, "limit")
        .unwrap_or(50)
        .clamp(1, SEARCH_NOTE_MAX_MATCHES as i64) as usize;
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
    let note = &snapshot.notes[resolved.index];
    let markdown = note.markdown.clone();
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
    let title = note.title.clone();
    let display = display_title(&title).to_string();
    let mut payload = json!({
        "ok": true,
        "id": resolved.id,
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
        payload,
        format!("搜索笔记《{display}》「{query}」：{match_count} 处匹配"),
        false,
        Some(resolved.id),
        None,
    )
}

fn tool_get_note_outline(ctx: &ToolContext, snapshot: &VaultSnapshot, args: &Value) -> ToolExecution {
    let name = "get_note_outline";
    let resolved = match resolve_note(ctx, snapshot, args) {
        Ok(value) => value,
        Err(error) => return failure(name, error),
    };
    let note = &snapshot.notes[resolved.index];
    let markdown = note.markdown.clone();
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
    let title = note.title.clone();
    let display = display_title(&title).to_string();
    let mut payload = json!({
        "ok": true,
        "id": resolved.id,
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
        payload,
        format!("查看笔记《{display}》大纲（{} 个标题，共 {total_lines} 行）", headings.len()),
        false,
        Some(resolved.id),
        None,
    )
}

/* -------------------------------------------------------------------------- */
/* Mutation tools                                                             */
/* -------------------------------------------------------------------------- */

fn new_note_uid(snapshot: &VaultSnapshot) -> String {
    for _ in 0..32 {
        let mut bytes = [0u8; 8];
        if getrandom::fill(&mut bytes).is_ok() {
            let uid = format!("n-{}", hex::encode(bytes));
            if !snapshot.notes.iter().any(|note| note.uid == uid) {
                return uid;
            }
        }
    }
    let mut index = snapshot.notes.len();
    loop {
        let uid = format!("n-ai-{index}");
        if !snapshot.notes.iter().any(|note| note.uid == uid) {
            return uid;
        }
        index += 1;
    }
}

fn tool_create_note(
    ctx: &ToolContext,
    snapshot: &mut VaultSnapshot,
    args: &Value,
) -> (ToolExecution, bool) {
    let title = arg_str(args, "title").unwrap_or_default().trim().to_string();
    if title.is_empty() {
        return (failure("create_note", "笔记标题不能为空"), false);
    }
    let content = arg_str(args, "content").unwrap_or_default();
    let now = crate::vault::iso_now();
    let folder_uid = match arg_i64(args, "folder_id") {
        Some(id) => {
            let uid = ctx
                .state
                .store
                .vault_uid_for_id(&ctx.user_id, id)
                .ok()
                .flatten()
                .filter(|uid| snapshot.folders.iter().any(|folder| &folder.uid == uid));
            match uid {
                Some(uid) => uid,
                None => return (failure("create_note", format!("未找到文件夹 {id}")), false),
            }
        }
        None => crate::vault::ensure_default_folder(snapshot, &now),
    };
    let uid = new_note_uid(snapshot);
    let sort = snapshot
        .notes
        .iter()
        .map(|note| note.sort)
        .max()
        .unwrap_or(-1)
        .saturating_add(1);
    snapshot.notes.push(VaultNote {
        uid: uid.clone(),
        parent_uid: Some(folder_uid.clone()),
        title: title.clone(),
        note_type: "text".to_string(),
        icon: None,
        sort,
        created_at: now.clone(),
        updated_at: now,
        markdown: content,
        tags: Vec::new(),
        attributes: Map::new(),
        attribution: Map::new(),
    });
    let id = note_id_for(ctx, &uid);
    let folder_id = folder_id_for(ctx, &folder_uid);
    let execution = success(
        json!({
            "ok": true,
            "id": id,
            "title": title,
            "folder_id": folder_id,
        }),
        format!("创建笔记《{title}》"),
        true,
        Some(id),
        Some(id),
    );
    (execution, true)
}

fn tool_update_note(
    ctx: &ToolContext,
    snapshot: &mut VaultSnapshot,
    args: &Value,
) -> (ToolExecution, bool) {
    let resolved = match resolve_note(ctx, snapshot, args) {
        Ok(value) => value,
        Err(error) => return (failure("update_note", error), false),
    };
    let mode = arg_str(args, "mode").unwrap_or_else(|| "replace".to_string());
    let mode = if mode.eq_ignore_ascii_case("append") {
        "append"
    } else {
        "replace"
    };
    let Some(content) = arg_str(args, "content") else {
        return (failure("update_note", "缺少 content"), false);
    };
    let index = resolved.index;
    let old_markdown = snapshot.notes[index].markdown.clone();
    let old_title = snapshot.notes[index].title.clone();
    let old_updated = snapshot.notes[index].updated_at.clone();
    let new_markdown = if mode == "append" {
        if old_markdown.trim().is_empty() {
            content
        } else {
            format!("{}\n\n{}", old_markdown.trim_end(), content)
        }
    } else {
        content
    };
    let new_title = arg_str(args, "title")
        .map(|title| title.trim().to_string())
        .filter(|title| !title.is_empty());
    let title_changed = new_title.as_deref().is_some_and(|title| title != old_title);
    let body_changed = new_markdown != old_markdown;
    let changed = body_changed || title_changed;
    let mut updated_at = old_updated;
    if changed {
        let note = &mut snapshot.notes[index];
        if body_changed {
            note.markdown = new_markdown.clone();
        }
        if title_changed {
            if let Some(title) = new_title {
                note.title = title;
            }
        }
        updated_at = crate::vault::next_stamp(&note.updated_at);
        note.updated_at = updated_at.clone();
    }
    let final_title = snapshot.notes[index].title.clone();
    let action = if mode == "append" { "追加" } else { "替换" };
    let execution = success(
        json!({
            "ok": true,
            "id": resolved.id,
            "title": final_title,
            "mode": mode,
            "updated_at": updated_at,
            "chars": new_markdown.chars().count(),
        }),
        format!("修改笔记《{}》（{action}正文）", display_title(&final_title)),
        changed,
        Some(resolved.id),
        None,
    );
    (execution, changed)
}

fn tool_replace_in_note(
    ctx: &ToolContext,
    snapshot: &mut VaultSnapshot,
    args: &Value,
) -> (ToolExecution, bool) {
    let name = "replace_in_note";
    let resolved = match resolve_note(ctx, snapshot, args) {
        Ok(value) => value,
        Err(error) => return (failure(name, error), false),
    };
    let Some(old_text) = arg_str(args, "old_text") else {
        return (failure(name, "缺少 old_text"), false);
    };
    if old_text.is_empty() {
        return (failure(name, "old_text 不能为空"), false);
    }
    let Some(new_text) = arg_str(args, "new_text") else {
        return (failure(name, "缺少 new_text"), false);
    };
    if old_text == new_text {
        return (failure(name, "old_text 与 new_text 相同，无需替换"), false);
    }
    let all = args.get("all").and_then(Value::as_bool).unwrap_or(false);
    let occurrence = arg_i64(args, "occurrence");
    if all && occurrence.is_some() {
        return (failure(name, "all 与 occurrence 不能同时使用"), false);
    }
    if let Some(value) = occurrence {
        if value < 1 {
            return (failure(name, "occurrence 必须是从 1 开始的整数"), false);
        }
    }
    let heading = arg_str(args, "heading")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let paragraph = arg_i64(args, "paragraph");
    if heading.is_some() && paragraph.is_some() {
        return (failure(name, "heading 与 paragraph 只能指定一个"), false);
    }

    let index = resolved.index;
    let note_id = resolved.id;
    let markdown = snapshot.notes[index].markdown.clone();
    let old_updated = snapshot.notes[index].updated_at.clone();

    let (scope_start, scope_end, scope_label) = if let Some(wanted) = heading.as_deref() {
        match heading_section_range(&markdown, wanted) {
            Ok((start, end, matched)) => (start, end, format!("标题「{matched}」")),
            Err((message, candidates)) => {
                return (
                    failure_with_details(name, message, json!({ "heading_candidates": candidates })),
                    false,
                );
            }
        }
    } else if let Some(index) = paragraph {
        let ranges = paragraph_ranges(&markdown);
        if index < 1 || index as usize > ranges.len() {
            return (
                failure_with_details(
                    name,
                    format!("段落编号 {index} 超出范围（共 {} 段）", ranges.len()),
                    json!({ "paragraph_count": ranges.len() }),
                ),
                false,
            );
        }
        let (start, end) = ranges[(index - 1) as usize];
        (start, end, format!("第 {index} 段"))
    } else {
        (0, markdown.len(), "整篇笔记".to_string())
    };

    let scope = &markdown[scope_start..scope_end];
    let offsets: Vec<usize> = scope
        .match_indices(&old_text)
        .map(|(offset, _)| offset)
        .collect();
    if offsets.is_empty() {
        return (
            failure_with_details(
                name,
                format!("在{scope_label}中未找到要替换的文本"),
                json!({ "occurrences": 0, "scope": scope_label }),
            ),
            false,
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
            return (
                failure_with_details(
                    name,
                    format!(
                        "在{scope_label}中共找到 {} 处匹配，occurrence={value} 超出范围",
                        offsets.len()
                    ),
                    candidate_payload(&offsets),
                ),
                false,
            );
        }
        vec![offsets[index]]
    } else if offsets.len() == 1 {
        vec![offsets[0]]
    } else {
        return (
            failure_with_details(
                name,
                format!(
                    "在{scope_label}中共找到 {} 处匹配，请用 occurrence（第几处）或 all=true 指定，或用 heading / paragraph 缩小范围",
                    offsets.len()
                ),
                candidate_payload(&offsets),
            ),
            false,
        );
    };

    let first_old_abs = scope_start + selected[0];
    let before_snippet = snippet_around(&markdown, first_old_abs, first_old_abs + old_text.len(), 40);

    let mut new_markdown = String::with_capacity(markdown.len() + selected.len() * new_text.len());
    new_markdown.push_str(&markdown[..scope_start]);
    let mut last = 0usize;
    for offset in &selected {
        new_markdown.push_str(&scope[last..*offset]);
        new_markdown.push_str(&new_text);
        last = offset + old_text.len();
    }
    new_markdown.push_str(&scope[last..]);
    new_markdown.push_str(&markdown[scope_end..]);

    let first_new_abs = scope_start + selected[0];
    let after_snippet = snippet_around(
        &new_markdown,
        first_new_abs,
        first_new_abs + new_text.len(),
        40,
    );

    let updated_at = crate::vault::next_stamp(&old_updated);
    snapshot.notes[index].markdown = new_markdown.clone();
    snapshot.notes[index].updated_at = updated_at.clone();
    let title = snapshot.notes[index].title.clone();
    let display = display_title(&title).to_string();
    let replaced = selected.len();
    let execution = success(
        json!({
            "ok": true,
            "id": note_id,
            "title": display,
            "replaced": replaced,
            "occurrences": offsets.len(),
            "scope": scope_label,
            "before": before_snippet,
            "after": after_snippet,
            "updated_at": updated_at,
            "chars": new_markdown.chars().count(),
        }),
        format!("替换笔记《{display}》（{replaced} 处）"),
        true,
        Some(note_id),
        None,
    );
    (execution, true)
}

fn tool_edit_note(
    ctx: &ToolContext,
    snapshot: &mut VaultSnapshot,
    args: &Value,
) -> (ToolExecution, bool) {
    let name = "edit_note";
    let resolved = match resolve_note(ctx, snapshot, args) {
        Ok(value) => value,
        Err(error) => return (failure(name, error), false),
    };
    let Some(old_string) = arg_str(args, "old_string") else {
        return (failure(name, "缺少 old_string"), false);
    };
    if old_string.is_empty() {
        return (failure(name, "old_string 不能为空"), false);
    }
    let Some(new_string) = arg_str(args, "new_string") else {
        return (failure(name, "缺少 new_string"), false);
    };
    if old_string == new_string {
        return (failure(name, "old_string 与 new_string 相同，无需修改"), false);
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
        return (failure(name, "heading 与 start_line/end_line 只能指定一个"), false);
    }
    if start_line.is_none() && end_line.is_some() {
        return (failure(name, "指定 end_line 时必须同时指定 start_line"), false);
    }
    if let Some(value) = start_line {
        if value < 1 {
            return (failure(name, "start_line 必须是从 1 开始的行号"), false);
        }
    }
    if let Some(value) = end_line {
        if value < 1 {
            return (failure(name, "end_line 必须是从 1 开始的行号"), false);
        }
    }

    let index = resolved.index;
    let note_id = resolved.id;
    let markdown = snapshot.notes[index].markdown.clone();
    let old_updated = snapshot.notes[index].updated_at.clone();
    let total_lines = markdown_lines(&markdown).len();

    let (scope_start, scope_end, scope_label) = if let Some(wanted) = heading.as_deref() {
        match heading_section_range(&markdown, wanted) {
            Ok((start, end, matched)) => (start, end, format!("标题「{matched}」")),
            Err((message, candidates)) => {
                return (
                    failure_with_details(name, message, json!({ "heading_candidates": candidates })),
                    false,
                );
            }
        }
    } else if let Some(start) = start_line {
        let start = start as usize;
        let end = end_line.unwrap_or(total_lines as i64) as usize;
        if start > total_lines {
            return (
                failure_with_details(
                    name,
                    format!("start_line {start} 超出范围（共 {total_lines} 行）"),
                    json!({ "total_lines": total_lines, "start_line": start }),
                ),
                false,
            );
        }
        if end > total_lines {
            return (
                failure_with_details(
                    name,
                    format!("end_line {end} 超出范围（共 {total_lines} 行）"),
                    json!({ "total_lines": total_lines, "end_line": end }),
                ),
                false,
            );
        }
        if end < start {
            return (failure(name, "end_line 不能小于 start_line"), false);
        }
        let Some((start_byte, end_byte)) = line_byte_range(&markdown, start, end) else {
            return (
                failure_with_details(
                    name,
                    format!("行范围 {start}–{end} 无效（共 {total_lines} 行）"),
                    json!({ "total_lines": total_lines }),
                ),
                false,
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
        return (
            failure_with_details(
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
            ),
            false,
        );
    }
    let selected: Vec<usize> = if replace_all || absolute_matches.len() == 1 {
        absolute_matches.clone()
    } else {
        return (
            failure_with_details(
                name,
                format!(
                    "在{scope_label}中共找到 {} 处匹配，请提供更多上下文使 old_string 唯一，或设置 replace_all=true，或用 heading / start_line+end_line 缩小范围",
                    absolute_matches.len()
                ),
                match_candidates_for_edit(&markdown, &absolute_matches, old_string.len(), &scope_label),
            ),
            false,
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
    let new_start_line = line_col_at(&new_markdown, first_old.min(new_markdown.len())).0;

    let updated_at = crate::vault::next_stamp(&old_updated);
    snapshot.notes[index].markdown = new_markdown.clone();
    snapshot.notes[index].updated_at = updated_at.clone();
    let title = snapshot.notes[index].title.clone();
    let display = display_title(&title).to_string();
    let replaced = selected.len();
    let mut payload = json!({
        "ok": true,
        "id": note_id,
        "title": display,
        "replaced": replaced,
        "occurrences": absolute_matches.len(),
        "scope": scope_label,
        "old_start_line": old_start_line,
        "new_start_line": new_start_line,
        "changed_lines": changed_lines,
        "before": before_snippet,
        "after": after_snippet,
        "diff": diff,
        "updated_at": updated_at,
        "chars": new_markdown.chars().count(),
        "total_lines": markdown_lines(&new_markdown).len(),
    });
    if changed_lines_truncated {
        payload["changed_lines_truncated"] = json!(true);
    }
    let execution = success(
        payload,
        format!("编辑笔记《{display}》（第 {old_start_line} 行，替换 {replaced} 处）"),
        true,
        Some(note_id),
        None,
    );
    (execution, true)
}

/* -------------------------------------------------------------------------- */
/* Dispatch                                                                   */
/* -------------------------------------------------------------------------- */

/// Execute one tool call by name with a raw JSON argument string.
///
/// Unknown tools, malformed arguments and failed validations return a failed
/// [`ToolExecution`] whose `content` is a JSON error object the model can
/// recover from; this function never panics on model output.
pub fn execute_tool(ctx: &ToolContext, name: &str, arguments: &str) -> ToolExecution {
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
        "list_folders" => with_snapshot_read(ctx, name, |snapshot| tool_list_folders(ctx, snapshot)),
        "list_notes" => {
            with_snapshot_read(ctx, name, |snapshot| tool_list_notes(ctx, snapshot, &args))
        }
        "search_notes" => {
            with_snapshot_read(ctx, name, |snapshot| tool_search_notes(ctx, snapshot, &args))
        }
        "search_note" => {
            with_snapshot_read(ctx, name, |snapshot| tool_search_note(ctx, snapshot, &args))
        }
        "get_note_outline" => {
            with_snapshot_read(ctx, name, |snapshot| tool_get_note_outline(ctx, snapshot, &args))
        }
        "read_note" => {
            with_snapshot_read(ctx, name, |snapshot| tool_read_note(ctx, snapshot, &args))
        }
        "create_note" => with_snapshot_mutation(ctx, name, |snapshot| {
            tool_create_note(ctx, snapshot, &args)
        }),
        "update_note" => with_snapshot_mutation(ctx, name, |snapshot| {
            tool_update_note(ctx, snapshot, &args)
        }),
        "edit_note" => with_snapshot_mutation(ctx, name, |snapshot| {
            tool_edit_note(ctx, snapshot, &args)
        }),
        "replace_in_note" => with_snapshot_mutation(ctx, name, |snapshot| {
            tool_replace_in_note(ctx, snapshot, &args)
        }),
        other => failure(other, format!("未知工具：{other}")),
    }
}

#[cfg(test)]
mod tests;
