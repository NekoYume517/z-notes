//! Note tools exposed over the local MCP channel.
//!
//! Every tool runs against the vault's SQLite database through the same core
//! APIs the desktop UI uses (`tree`, `note`, `recovery`, `index::query`,
//! `tags`), so an edit made by an external agent gets the same block layout,
//! link re-indexing, inline-tag sync and `updated_at` bump as a save from the
//! editor. The module is pure (no HTTP, no Tauri) so it is fully unit-testable.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

use rusqlite::Connection;
use serde_json::{json, Value};
use znotes_core::attachments::{
    self as core_attach, mime_for_file_name, read_attachment_bytes_for_path, AttachmentKind,
    MAX_ATTACHMENT_BYTES,
};
use znotes_core::db::block::blocks_for_node;
use znotes_core::db::{open_db, Node};
use znotes_core::index::query as core_query;
use znotes_core::note;
use znotes_core::recovery::{self, RecoveryError};
use znotes_core::search::SearchOptions;
use znotes_core::tags as core_tags;
use znotes_core::trash;
use znotes_core::tree;

/// Maximum characters of numbered content returned by one `read_note` call.
pub const READ_NOTE_CHAR_LIMIT: usize = 60_000;
/// Default number of lines returned by `read_note`.
pub const READ_NOTE_DEFAULT_LINES: usize = 200;
/// Maximum number of lines returned by one `read_note` call.
pub const READ_NOTE_MAX_LINES: usize = 2000;
/// Maximum number of characters allowed in a folder title created via MCP.
pub const MAX_FOLDER_TITLE_CHARS: usize = 200;

/// Tools that mutate the vault (rejected in read-only mode).
pub const MUTATING_TOOLS: [&str; 19] = [
    "create_note",
    "create_folder",
    "rename_folder",
    "move_folder",
    "delete_folder",
    "update_note",
    "rename_note",
    "move_note",
    "trash_note",
    "restore_note",
    "batch_move",
    "batch_delete",
    "add_tag",
    "remove_tag",
    "batch_add_tags",
    "batch_remove_tags",
    "rename_tag",
    "merge_tag",
    "upload_file",
];

/// Every tool name this server exposes.
pub const TOOL_NAMES: [&str; 28] = [
    "list_folders",
    "get_tree",
    "list_notes",
    "search_notes",
    "read_note",
    "get_note_outline",
    "export_attachment",
    "list_tags",
    "list_trash",
    "create_note",
    "create_folder",
    "rename_folder",
    "move_folder",
    "delete_folder",
    "update_note",
    "rename_note",
    "move_note",
    "trash_note",
    "restore_note",
    "batch_move",
    "batch_delete",
    "add_tag",
    "remove_tag",
    "batch_add_tags",
    "batch_remove_tags",
    "rename_tag",
    "merge_tag",
    "upload_file",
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

    /// Mark a mutation that touched several nodes (notes, folders or both).
    fn mutated_nodes(mut self, ids: Vec<i64>, uids: Vec<String>) -> Self {
        self.mutated = true;
        self.note_ids = ids;
        self.note_uids = uids;
        self
    }

    /// Record node uids that left the active tree (trashed).
    fn with_removed_uids(mut self, removed: Vec<String>) -> Self {
        self.removed_uids = removed;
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
            "export_attachment",
            "导出笔记中的一个附件（图片、视频、音频、PDF 或任意文件）到本机临时文件并返回文件路径，供你用自己的文件工具打开读取。用 index（按在笔记中出现的顺序，从 1 开始）、href（Markdown 引用地址或文件名，如 assets/xxx.pdf）或 filename（附件文件名）指定附件；都不传时只列出该笔记的附件清单（序号、文件名、类型、大小、href），不导出文件。不提供笔记标识时可用 query 在库内按文件名关键词查找附件并列出所在笔记。导出到系统临时目录，文件名会清洗并保留扩展名，重复调用复用/覆盖同一路径，不会修改笔记；只读模式也可用，单文件上限 50 MB。",
            schema(
                note_ref_props(vec![
                    ("index", json!({ "type": "integer", "description": "第几个附件，按在笔记中出现的顺序从 1 开始" })),
                    ("href", json!({ "type": "string", "description": "Markdown 中的附件引用地址或文件名（如 assets/xxx.pdf）" })),
                    ("filename", json!({ "type": "string", "description": "附件文件名（如 photo.png）" })),
                    ("query", json!({ "type": "string", "description": "按文件名关键词筛选；不提供笔记标识时在库内查找附件" })),
                ]),
                &[],
            ),
            true,
        ),
        tool_def(
            "list_tags",
            "列出笔记库中的全部标签（层级路径、名称、颜色与笔记数量）。",
            schema(object(vec![]), &[]),
            true,
        ),
        tool_def(
            "list_trash",
            "列出回收站中的条目（新的在前）：条目 uid、原节点 id、标题、类型（note/folder）、原父级 id、原路径、删除时间、包含节点数与块数。恢复条目请用 restore_note 传入条目 uid。只读工具，只读模式下也可用。",
            schema(
                object(vec![
                    ("node_type", json!({ "type": "string", "enum": ["note", "folder"], "description": "只列出该类型的条目（可选）" })),
                    ("limit", json!({ "type": "integer", "description": "返回数量，默认 100，最大 500" })),
                ]),
                &[],
            ),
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
            "create_folder",
            "新建文件夹。不指定父级时创建为根目录下的顶级文件夹；可用 parent_id、parent_uid 或 parent_path 指定父文件夹（必须是一个文件夹，不能是笔记，且父文件夹需存在）。允许同名文件夹。返回新文件夹的 id、uid、标题、完整路径与父级。只读模式下不可用。",
            schema(
                object(vec![
                    ("title", json!({ "type": "string", "description": "新文件夹名称（不能为空，最多 200 个字符）" })),
                    ("parent_id", json!({ "type": "integer", "description": "父文件夹 id（可选；不传则创建在根目录）" })),
                    ("parent_uid", json!({ "type": "string", "description": "父文件夹 uid（可选，与 parent_id、parent_path 三选一）" })),
                    ("parent_path", json!({ "type": "string", "description": "父文件夹路径，如「默认」或「默认 / 项目」（可选；「主目录」/「根目录」表示根目录）" })),
                ]),
                &["title"],
            ),
            false,
        ),
        tool_def(
            "rename_folder",
            "重命名文件夹（只改标题，不改变位置与内部笔记）。用 folder_id、folder_uid 或 folder_path 定位文件夹（不能是根目录或笔记）。返回更新后的文件夹信息。只读模式下不可用。",
            schema(
                object(vec![
                    ("folder_id", json!({ "type": "integer", "description": "要重命名的文件夹 id（与 folder_uid、folder_path 三选一）" })),
                    ("folder_uid", json!({ "type": "string", "description": "要重命名的文件夹 uid（与 folder_id、folder_path 三选一）" })),
                    ("folder_path", json!({ "type": "string", "description": "要重命名的文件夹路径，如「默认」或「默认 / 项目」（与 folder_id、folder_uid 三选一）" })),
                    ("title", json!({ "type": "string", "description": "新的文件夹名称（不能为空，最多 200 个字符）" })),
                ]),
                &["title"],
            ),
            false,
        ),
        tool_def(
            "move_folder",
            "移动文件夹（连同其中的全部子文件夹与笔记）到另一个文件夹下。用 folder_id、folder_uid 或 folder_path 定位要移动的文件夹；用 target_folder_id、target_folder_uid 或 target_folder_path（也接受 parent_id、parent_uid、parent_path）指定目标父文件夹，不传目标或传「主目录」/「根目录」表示移到根目录。不能移动到自身或自己的子文件夹中，目标必须是存在的文件夹。返回移动后的文件夹信息。只读模式下不可用。",
            schema(
                object(vec![
                    ("folder_id", json!({ "type": "integer", "description": "要移动的文件夹 id（与 folder_uid、folder_path 三选一）" })),
                    ("folder_uid", json!({ "type": "string", "description": "要移动的文件夹 uid（与 folder_id、folder_path 三选一）" })),
                    ("folder_path", json!({ "type": "string", "description": "要移动的文件夹路径，如「项目 / 子目录」（与 folder_id、folder_uid 三选一）" })),
                    ("target_folder_id", json!({ "type": "integer", "description": "目标父文件夹 id（可选，不传则移到根目录）" })),
                    ("target_folder_uid", json!({ "type": "string", "description": "目标父文件夹 uid（可选）" })),
                    ("target_folder_path", json!({ "type": "string", "description": "目标父文件夹路径，如「默认 / 项目」（可选；「主目录」/「根目录」表示移到根目录）" })),
                    ("parent_id", json!({ "type": "integer", "description": "target_folder_id 的别名（可选）" })),
                    ("parent_uid", json!({ "type": "string", "description": "target_folder_uid 的别名（可选）" })),
                    ("parent_path", json!({ "type": "string", "description": "target_folder_path 的别名（可选）" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "delete_folder",
            "把文件夹及其全部子文件夹与笔记移入回收站（只软删除，不永久删除，30 天内可恢复）。用 folder_id、folder_uid 或 folder_path 定位文件夹。返回回收站条目 uid、包含的节点数、块数与受影响节点 uid。只读模式下不可用。",
            schema(
                object(vec![
                    ("folder_id", json!({ "type": "integer", "description": "要删除的文件夹 id（与 folder_uid、folder_path 三选一）" })),
                    ("folder_uid", json!({ "type": "string", "description": "要删除的文件夹 uid（与 folder_id、folder_path 三选一）" })),
                    ("folder_path", json!({ "type": "string", "description": "要删除的文件夹路径，如「默认 / 项目」（与 folder_id、folder_uid 三选一）" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "update_note",
            "修改已有笔记。三种方式互斥，任选其一：① 局部替换：提供 old_string 与 new_string（精确匹配，含空白与换行），默认要求全文唯一匹配，多处匹配会报错并给出行号候选，可设置 replace_all=true 全部替换；② 多处原子替换：提供 patches 数组（每项 { old_string, new_string, replace_all? }），按顺序依次在前一步结果上查找，全部成功才写入，任一失败整批不写并返回第几个补丁失败及原因；③ 整篇修改：mode=replace 替换正文、append 追加到末尾、prepend 插到开头，并配合 content。可同时提供 title 重命名，以及 expected_updated_at 做乐观并发校验（整次调用只校验/更新一次）。",
            schema(
                note_ref_props(vec![
                    ("old_string", json!({ "type": "string", "description": "要查找的原始文本（精确匹配，含空白与换行）" })),
                    ("new_string", json!({ "type": "string", "description": "替换后的新文本（空字符串表示删除）" })),
                    ("replace_all", json!({ "type": "boolean", "description": "是否替换全部匹配，默认 false（仅唯一匹配时替换）" })),
                    ("patches", json!({
                        "type": "array",
                        "description": "多处原子替换列表（与 old_string/new_string、mode/content 互斥）；按顺序依次应用，全部成功才写入",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_string": { "type": "string", "description": "要查找的原始文本（精确匹配，含空白与换行）" },
                                "new_string": { "type": "string", "description": "替换后的新文本（空字符串表示删除）" },
                                "replace_all": { "type": "boolean", "description": "是否替换全部匹配，默认 false" }
                            },
                            "required": ["old_string", "new_string"],
                            "additionalProperties": false
                        }
                    })),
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
            "trash_note",
            "把一篇笔记移入回收站（只软删除，不永久删除，30 天内可用 restore_note 恢复）。用 note_id、uid 或 title 定位笔记。返回回收站条目 uid、原路径与删除时间。只读模式下不可用。",
            schema(note_ref_props(vec![]), &[]),
            false,
        ),
        tool_def(
            "restore_note",
            "从回收站恢复一个条目（笔记或文件夹，文件夹会连同子节点一起恢复）到原来的位置。uid 为 list_trash 或删除工具返回的回收站条目 uid。返回恢复后的节点信息。只读模式下不可用。",
            schema(
                object(vec![(
                    "uid",
                    json!({ "type": "string", "description": "回收站条目 uid（list_trash 返回的 uid 字段）" }),
                )]),
                &["uid"],
            ),
            false,
        ),
        tool_def(
            "batch_move",
            "批量把多篇笔记/文件夹移动到同一个目标文件夹。原子操作：全部成功才写入，任意一项失败（节点不存在、目标不是文件夹、把文件夹移入自身或子文件夹等）整批回滚、不做任何移动。用 items（数组，元素可为节点 id、uid 字符串，或 {id}/{uid} 对象）、node_ids/note_ids（id 数组）或 uids（uid 数组）指定节点；目标文件夹用 folder_id、folder_uid 或 folder_path（必填）。返回成功移动的节点明细。只读模式下不可用。",
            schema(
                object(vec![
                    ("items", json!({
                        "type": "array",
                        "description": "要移动的节点列表：元素可以是节点 id（整数）、uid（字符串），或 {\"id\": 1} / {\"uid\": \"...\"} 对象",
                        "items": {}
                    })),
                    ("node_ids", json!({ "type": "array", "items": { "type": "integer" }, "description": "要移动的节点 id 列表（可选，与 items/uids 可混用）" })),
                    ("note_ids", json!({ "type": "array", "items": { "type": "integer" }, "description": "node_ids 的别名（可选）" })),
                    ("uids", json!({ "type": "array", "items": { "type": "string" }, "description": "要移动的节点 uid 列表（可选）" })),
                    ("folder_id", json!({ "type": "integer", "description": "目标文件夹 id" })),
                    ("folder_uid", json!({ "type": "string", "description": "目标文件夹 uid（可选，与 folder_id、folder_path 三选一）" })),
                    ("folder_path", json!({ "type": "string", "description": "目标文件夹路径，如「默认 / 项目」（可选）" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "batch_delete",
            "批量把多篇笔记/文件夹移入回收站（只软删除，不永久删除）。被选中文件夹内部的子项会自动跳过（随文件夹一起移入回收站）。用 items、node_ids/note_ids 或 uids 指定节点。逐个移入回收站并返回每项结果（deleted 与 failed）；全部成功时 ok=true，有失败项时 ok=false 并给出原因。只读模式下不可用。",
            schema(
                object(vec![
                    ("items", json!({
                        "type": "array",
                        "description": "要删除的节点列表：元素可以是节点 id（整数）、uid（字符串），或 {\"id\": 1} / {\"uid\": \"...\"} 对象",
                        "items": {}
                    })),
                    ("node_ids", json!({ "type": "array", "items": { "type": "integer" }, "description": "要删除的节点 id 列表（可选）" })),
                    ("note_ids", json!({ "type": "array", "items": { "type": "integer" }, "description": "node_ids 的别名（可选）" })),
                    ("uids", json!({ "type": "array", "items": { "type": "string" }, "description": "要删除的节点 uid 列表（可选）" })),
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
        tool_def(
            "batch_add_tags",
            "给多篇笔记批量添加多个标签（不存在的标签会自动创建）。原子操作：全部成功才写入，任意一篇失败整批回滚。用 note_ids/note_id/items 或 uids 指定笔记，用 tags 指定标签数组。返回每篇笔记的最终标签列表。只读模式下不可用。",
            schema(
                object(vec![
                    ("items", json!({
                        "type": "array",
                        "description": "要加标签的笔记列表：元素可以是笔记 id（整数）、uid（字符串），或 {\"id\": 1} / {\"uid\": \"...\"} 对象",
                        "items": {}
                    })),
                    ("note_ids", json!({ "type": "array", "items": { "type": "integer" }, "description": "要加标签的笔记 id 列表（可选）" })),
                    ("uids", json!({ "type": "array", "items": { "type": "string" }, "description": "要加标签的笔记 uid 列表（可选）" })),
                    ("tags", json!({ "type": "array", "items": { "type": "string" }, "description": "要添加的标签路径数组，如 [\"工作/项目\", \"待整理\"]" })),
                    ("tag", json!({ "type": "string", "description": "单个标签路径（可选，与 tags 二选一）" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "batch_remove_tags",
            "从多篇笔记批量移除多个标签。原子操作：全部成功才写入。用 note_ids/items 或 uids 指定笔记，用 tags 指定要移除的标签数组。返回每篇笔记的最终标签列表。只读模式下不可用。",
            schema(
                object(vec![
                    ("items", json!({
                        "type": "array",
                        "description": "要移除标签的笔记列表：元素可以是笔记 id（整数）、uid（字符串），或 {\"id\": 1} / {\"uid\": \"...\"} 对象",
                        "items": {}
                    })),
                    ("note_ids", json!({ "type": "array", "items": { "type": "integer" }, "description": "笔记 id 列表（可选）" })),
                    ("uids", json!({ "type": "array", "items": { "type": "string" }, "description": "笔记 uid 列表（可选）" })),
                    ("tags", json!({ "type": "array", "items": { "type": "string" }, "description": "要移除的标签路径数组" })),
                    ("tag", json!({ "type": "string", "description": "单个标签路径（可选，与 tags 二选一）" })),
                ]),
                &[],
            ),
            false,
        ),
        tool_def(
            "rename_tag",
            "把标签（连同其子标签）从旧路径重命名为新路径，并更新所有笔记上的标签引用、保留标签颜色与层级。支持嵌套路径（如「工作/项目」）；空路径、非法路径、标签不存在或与已有标签冲突时报错。返回重命名映射与受影响笔记。只读模式下不可用。",
            schema(
                object(vec![
                    ("old_path", json!({ "type": "string", "description": "旧的标签路径，如「工作/项目」" })),
                    ("new_path", json!({ "type": "string", "description": "新的标签路径，如「项目/进行中」" })),
                ]),
                &["old_path", "new_path"],
            ),
            false,
        ),
        tool_def(
            "merge_tag",
            "把一个或多个来源标签（连同其子标签）合并到目标标签：所有带来源标签的笔记去重后获得目标标签并移除来源标签，来源标签定义从标签树中删除，目标标签不存在时自动创建（沿用来源标签颜色）。返回受影响笔记数。只读模式下不可用。",
            schema(
                object(vec![
                    ("sources", json!({ "type": "array", "items": { "type": "string" }, "description": "要合并掉的来源标签路径数组，如 [\"旧项目\", \"归档/旧项目\"]" })),
                    ("target", json!({ "type": "string", "description": "合并到的目标标签路径，如「项目」" })),
                ]),
                &["sources", "target"],
            ),
            false,
        ),
        tool_def(
            "upload_file",
            "上传文件：把本机磁盘上的一个文件（图片、视频、音频、PDF 或任意文件）导入 Z-Notes 笔记库并附加到指定笔记，把附件引用追加到笔记正文末尾。单文件上限 50 MB。source_path 必须是本机存在的文件，不能指向笔记库内部配置或数据库文件（.znotes 等）；可选 filename 覆盖文件名、caption 覆盖正文中的显示文字。返回附件 href、文件名、类型、大小与更新后的笔记信息。只读模式下不可用。",
            schema(
                note_ref_props(vec![
                    ("source_path", json!({ "type": "string", "description": "本机磁盘上要导入的文件路径（必填）" })),
                    ("filename", json!({ "type": "string", "description": "覆盖附件文件名（可选，默认使用源文件名）" })),
                    ("caption", json!({ "type": "string", "description": "正文中的显示文字 / 说明（可选，默认使用文件名）" })),
                ]),
                &["source_path"],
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

/// Strip a leading `/` and root prefixes (`主目录 / `, `根目录 / `) from a
/// folder path. The result is empty or `主目录` / `根目录` for the root.
fn clean_folder_path(raw: &str) -> &str {
    let trimmed = raw.trim().trim_start_matches('/');
    trimmed
        .strip_prefix("主目录 / ")
        .or_else(|| trimmed.strip_prefix("根目录 / "))
        .or_else(|| trimmed.strip_prefix("主目录/"))
        .or_else(|| trimmed.strip_prefix("根目录/"))
        .unwrap_or(trimmed)
        .trim()
}

fn find_folder_by_path(conn: &Connection, raw: &str) -> Result<Node, String> {
    let cleaned = clean_folder_path(raw);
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

/// Resolve a folder by its stable uid. Deleted nodes and notes are rejected
/// with distinct, readable messages.
fn find_folder_by_uid(conn: &Connection, uid: &str) -> Result<Node, String> {
    let row: Option<(i64, String, i64)> = conn
        .query_row(
            "SELECT id, type, deleted FROM nodes WHERE uid = ?1",
            [uid],
            |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, i64>(2)?)),
        )
        .ok();
    match row {
        Some((id, node_type, 0)) if node_type == "folder" => {
            tree::get_node(conn, id).map_err(|error| error.to_string())
        }
        Some((_, node_type, 0)) if node_type != "folder" => {
            Err(format!("节点 {uid} 不是文件夹"))
        }
        _ => Err(format!("未找到 uid 为 {uid} 的文件夹")),
    }
}

/// Resolve the optional parent folder for `create_folder` from `parent_id`,
/// `parent_uid` or `parent_path`. `Ok(None)` means the root (top-level folder).
fn resolve_parent_folder(conn: &Connection, args: &Value) -> Result<Option<Node>, String> {
    if present(args, "parent_id") {
        let Some(id) = arg_i64(args, "parent_id") else {
            return Err("parent_id 必须是整数".to_string());
        };
        return require_folder_node(conn, id).map(Some);
    }
    if present(args, "parent_uid") {
        let uid = arg_str(args, "parent_uid")
            .unwrap_or_default()
            .trim()
            .to_string();
        if uid.is_empty() {
            return Err("parent_uid 不能为空".to_string());
        }
        return find_folder_by_uid(conn, &uid).map(Some);
    }
    if present(args, "parent_path") {
        let Some(raw) = arg_str(args, "parent_path") else {
            return Err("parent_path 必须是字符串".to_string());
        };
        let trimmed = raw.trim().trim_start_matches('/');
        if trimmed.is_empty() {
            return Err("parent_path 不能为空".to_string());
        }
        let cleaned = clean_folder_path(&raw);
        if cleaned.is_empty() || cleaned == "主目录" || cleaned == "根目录" {
            return Ok(None);
        }
        return find_folder_by_path(conn, &raw).map(Some);
    }
    Ok(None)
}

/// Resolve a folder selected by `id_key`, `uid_key` or `path_key` (first
/// present wins). Root paths are rejected because the caller needs a concrete
/// folder.
fn resolve_folder_selector(
    conn: &Connection,
    args: &Value,
    id_key: &str,
    uid_key: &str,
    path_key: &str,
) -> Result<Option<Node>, String> {
    if present(args, id_key) {
        let Some(id) = arg_i64(args, id_key) else {
            return Err(format!("{id_key} 必须是整数"));
        };
        return require_folder_node(conn, id).map(Some);
    }
    if present(args, uid_key) {
        let uid = arg_str(args, uid_key)
            .unwrap_or_default()
            .trim()
            .to_string();
        if uid.is_empty() {
            return Err(format!("{uid_key} 不能为空"));
        }
        return find_folder_by_uid(conn, &uid).map(Some);
    }
    if present(args, path_key) {
        let Some(raw) = arg_str(args, path_key) else {
            return Err(format!("{path_key} 必须是字符串"));
        };
        if raw.trim().is_empty() {
            return Err(format!("{path_key} 不能为空"));
        }
        let cleaned = clean_folder_path(&raw);
        if cleaned.is_empty() || cleaned == "主目录" || cleaned == "根目录" {
            return Err(format!("{path_key} 指向根目录，请指定一个具体的文件夹"));
        }
        return find_folder_by_path(conn, &raw).map(Some);
    }
    Ok(None)
}

/// Resolve a folder from `folder_id` / `folder_uid` / `folder_path`.
fn resolve_folder_arg(conn: &Connection, args: &Value) -> Result<Option<Node>, String> {
    resolve_folder_selector(conn, args, "folder_id", "folder_uid", "folder_path")
}

/// Resolve the destination parent of `move_folder`: `target_folder_*` or its
/// `parent_*` alias. No target (or an explicit root path) means the root.
fn resolve_move_folder_target(conn: &Connection, args: &Value) -> Result<Option<Node>, String> {
    for (id_key, uid_key, path_key) in [
        ("target_folder_id", "target_folder_uid", "target_folder_path"),
        ("parent_id", "parent_uid", "parent_path"),
    ] {
        let id_present = present(args, id_key);
        let uid_present = present(args, uid_key);
        let path_present = present(args, path_key);
        if !(id_present || uid_present || path_present) {
            continue;
        }
        if path_present && !id_present && !uid_present {
            let Some(raw) = arg_str(args, path_key) else {
                return Err(format!("{path_key} 必须是字符串"));
            };
            if raw.trim().is_empty() {
                return Err(format!("{path_key} 不能为空"));
            }
            let cleaned = clean_folder_path(&raw);
            if cleaned.is_empty() || cleaned == "主目录" || cleaned == "根目录" {
                return Ok(None);
            }
        }
        return resolve_folder_selector(conn, args, id_key, uid_key, path_key);
    }
    Ok(None)
}

/// Human-readable mapping for `tree::move_node` errors on folders.
fn folder_move_error(error: impl std::fmt::Display) -> String {
    let raw = error.to_string();
    if raw.contains("into itself") {
        "不能把文件夹移动到它自身".to_string()
    } else if raw.contains("own descendants") {
        "不能把文件夹移动到它自己的子文件夹中".to_string()
    } else if raw.contains("parent must be a folder") {
        "目标不是文件夹".to_string()
    } else {
        raw
    }
}

/// Folder payload shared by create / rename / move responses.
fn folder_payload(conn: &Connection, folder: &Node) -> Result<Value, String> {
    let (_, paths) = folder_paths(conn)?;
    let path = folder_path_for(&paths, Some(folder.id));
    let parent_path = folder_path_for(&paths, folder.parent_id);
    Ok(json!({
        "ok": true,
        "id": folder.id,
        "uid": folder.uid,
        "title": folder.title,
        "parent_id": folder.parent_id,
        "path": path,
        "folder": {
            "id": folder.id,
            "uid": folder.uid,
            "title": folder.title,
            "path": path,
            "parent_id": folder.parent_id,
            "parent_path": parent_path,
            "node_type": folder.node_type,
            "sort": folder.sort,
            "created_at": folder.created_at,
            "updated_at": folder.updated_at,
        },
    }))
}

/// All active nodes in the subtree rooted at `root_id` (including the root),
/// ordered by id, as `(id, uid, node_type)`.
fn subtree_nodes(conn: &Connection, root_id: i64) -> Result<Vec<(i64, String, String)>, String> {
    let mut statement = conn
        .prepare(
            "WITH RECURSIVE sub(id) AS ( \
                 SELECT ?1 \
                 UNION ALL \
                 SELECT n.id FROM nodes n JOIN sub ON n.parent_id = sub.id WHERE n.deleted = 0 \
             ) \
             SELECT n.id, n.uid, n.type FROM nodes n JOIN sub ON n.id = sub.id \
             WHERE n.deleted = 0 ORDER BY n.id",
        )
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([root_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|error| error.to_string())?;
    Ok(rows)
}

/// Resolve a node by uid (active rows only).
fn find_node_by_uid(conn: &Connection, uid: &str) -> Result<Node, String> {
    let row: Option<(i64, i64)> = conn
        .query_row(
            "SELECT id, deleted FROM nodes WHERE uid = ?1",
            [uid],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)?)),
        )
        .ok();
    match row {
        Some((_, deleted)) if deleted != 0 => {
            Err(format!("节点 {uid} 已在回收站或不存在"))
        }
        Some((id, _)) => tree::get_node(conn, id).map_err(|error| error.to_string()),
        None => Err(format!("未找到 uid 为 {uid} 的节点")),
    }
}

fn resolve_node_by_id(conn: &Connection, id: i64) -> Result<Node, String> {
    match tree::get_node(conn, id) {
        Ok(node) => Ok(node),
        Err(_) => Err(format!("未找到节点 id {id}（可能已删除或不存在）")),
    }
}

/// Collect nodes addressed by `items` (ids, uids or `{id}`/`{uid}` objects),
/// `node_ids` / `note_ids` and `uids`, deduplicated by id in input order.
fn resolve_batch_nodes(
    conn: &Connection,
    args: &Value,
    allowed_types: &[&str],
    type_label: &str,
) -> Result<Vec<Node>, String> {
    let mut nodes: Vec<Node> = Vec::new();
    let mut seen: Vec<i64> = Vec::new();
    let mut push = |node: Node| {
        if !seen.contains(&node.id) {
            seen.push(node.id);
            nodes.push(node);
        }
    };

    if present(args, "items") {
        let Some(items) = args.get("items").and_then(Value::as_array) else {
            return Err("items 必须是数组".to_string());
        };
        for (index, item) in items.iter().enumerate() {
            let position = index + 1;
            let node = if let Some(id) = item.as_i64() {
                resolve_node_by_id(conn, id)?
            } else if let Some(uid) = item.as_str() {
                if uid.trim().is_empty() {
                    return Err(format!("items 第 {position} 项不能为空"));
                }
                find_node_by_uid(conn, uid.trim())?
            } else if let Some(object) = item.as_object() {
                if let Some(id) = object.get("id").and_then(Value::as_i64) {
                    resolve_node_by_id(conn, id)?
                } else if let Some(uid) = object
                    .get("uid")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|uid| !uid.is_empty())
                {
                    find_node_by_uid(conn, uid)?
                } else {
                    return Err(format!(
                        "items 第 {position} 项格式不正确：请使用整数 id、uid 字符串，或 {{\"id\": …}} / {{\"uid\": …}} 对象"
                    ));
                }
            } else {
                return Err(format!(
                    "items 第 {position} 项格式不正确：请使用整数 id、uid 字符串，或 {{\"id\": …}} / {{\"uid\": …}} 对象"
                ));
            };
            push(node);
        }
    }

    for key in ["node_ids", "note_ids"] {
        if present(args, key) {
            let Some(list) = args.get(key).and_then(Value::as_array) else {
                return Err(format!("{key} 必须是整数数组"));
            };
            for (index, item) in list.iter().enumerate() {
                let Some(id) = item.as_i64() else {
                    return Err(format!("{key} 第 {} 项必须是整数 id", index + 1));
                };
                push(resolve_node_by_id(conn, id)?);
            }
        }
    }

    if present(args, "uids") {
        let Some(list) = args.get("uids").and_then(Value::as_array) else {
            return Err("uids 必须是字符串数组".to_string());
        };
        for (index, item) in list.iter().enumerate() {
            let Some(uid) = item.as_str().map(str::trim).filter(|uid| !uid.is_empty()) else {
                return Err(format!("uids 第 {} 项必须是非空字符串", index + 1));
            };
            push(find_node_by_uid(conn, uid)?);
        }
    }

    if nodes.is_empty() {
        return Err(format!(
            "缺少要操作的节点：请提供 items、node_ids 或 uids（{type_label}）"
        ));
    }
    for node in &nodes {
        if !allowed_types.contains(&node.node_type.as_str()) {
            return Err(format!(
                "节点 {}「{}」不是{type_label}（类型为 {}）",
                node.id, node.title, node.node_type
            ));
        }
    }
    Ok(nodes)
}

/// Parse a list of tag paths from `tags` (array) or `tag` (single string) and
/// normalize every entry.
fn parse_tag_paths(args: &Value) -> Result<Vec<String>, String> {
    let mut raw_paths: Vec<String> = Vec::new();
    if present(args, "tags") {
        let Some(list) = args.get("tags").and_then(Value::as_array) else {
            return Err("tags 必须是字符串数组".to_string());
        };
        for (index, item) in list.iter().enumerate() {
            let Some(raw) = item.as_str() else {
                return Err(format!("tags 第 {} 项必须是字符串", index + 1));
            };
            raw_paths.push(raw.to_string());
        }
    } else if present(args, "tag") {
        let Some(raw) = arg_str(args, "tag") else {
            return Err("tag 必须是字符串".to_string());
        };
        raw_paths.push(raw);
    }
    if raw_paths.is_empty() {
        return Err("缺少标签：请提供 tags（标签路径数组）".to_string());
    }
    let mut normalized: Vec<String> = Vec::new();
    for raw in raw_paths {
        let tag = core_tags::normalize_tag(&raw)
            .map_err(|error| format!("标签「{raw}」无效：{error}"))?;
        if !normalized.contains(&tag) {
            normalized.push(tag);
        }
    }
    Ok(normalized)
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

fn trash_entry_json(entry: &trash::TrashEntry) -> Value {
    json!({
        "uid": entry.uid,
        "node_id": entry.node_id,
        "title": entry.title,
        "node_type": entry.node_type,
        "original_parent_id": entry.original_parent_id,
        "original_sort": entry.original_sort,
        "original_path": entry.original_path,
        "deleted_at": entry.deleted_at,
        "node_count": entry.node_count,
        "block_count": entry.block_count,
    })
}

fn trash_error_message(error: trash::TrashError) -> String {
    match error {
        trash::TrashError::NotFound(what) => format!("回收站中没有找到该条目（{what}）"),
        other => format!("回收站操作失败：{other}"),
    }
}

fn tool_list_trash(db_path: &str, args: &Value) -> ToolOutcome {
    let node_type = arg_str(args, "node_type")
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    if let Some(kind) = &node_type {
        if kind != "note" && kind != "folder" {
            return ToolOutcome::failure(
                format!("不支持的 node_type「{kind}」（可用 note、folder）"),
                json!({}),
            );
        }
    }
    let limit = arg_i64(args, "limit").unwrap_or(100).clamp(1, 500) as usize;
    match trash::list_trash(db_path) {
        Ok(entries) => {
            let total = entries.len();
            let filtered: Vec<Value> = entries
                .iter()
                .filter(|entry| {
                    node_type
                        .as_deref()
                        .map(|kind| entry.node_type == kind)
                        .unwrap_or(true)
                })
                .take(limit)
                .map(trash_entry_json)
                .collect();
            let count = filtered.len();
            ToolOutcome::ok(json!({
                "ok": true,
                "entries": filtered,
                "count": count,
                "total": total,
                "truncated": total > count,
            }))
        }
        Err(error) => ToolOutcome::failure(trash_error_message(error), json!({})),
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

fn tool_create_folder(conn: &Connection, args: &Value) -> ToolOutcome {
    let title = arg_str(args, "title").unwrap_or_default().trim().to_string();
    if title.is_empty() {
        return ToolOutcome::failure("文件夹名称 title 不能为空", json!({}));
    }
    if title.chars().count() > MAX_FOLDER_TITLE_CHARS {
        return ToolOutcome::failure(
            format!("文件夹名称 title 过长（最多 {MAX_FOLDER_TITLE_CHARS} 个字符）"),
            json!({}),
        );
    }
    let parent = match resolve_parent_folder(conn, args) {
        Ok(parent) => parent,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let parent_id = parent.as_ref().map(|node| node.id);
    match tree::create_node(conn, parent_id, "folder", &title) {
        Ok(created) => {
            let (_, paths) = match folder_paths(conn) {
                Ok(value) => value,
                Err(error) => return ToolOutcome::failure(error, json!({})),
            };
            let path = folder_path_for(&paths, Some(created.id));
            let parent_path = folder_path_for(&paths, created.parent_id);
            let payload = json!({
                "ok": true,
                "id": created.id,
                "uid": created.uid,
                "title": created.title,
                "parent_id": created.parent_id,
                "path": path,
                "folder": {
                    "id": created.id,
                    "uid": created.uid,
                    "title": created.title,
                    "path": path,
                    "parent_id": created.parent_id,
                    "parent_path": parent_path,
                    "node_type": created.node_type,
                    "sort": created.sort,
                    "created_at": created.created_at,
                    "updated_at": created.updated_at,
                },
            });
            ToolOutcome::ok(payload).mutated(created.id, created.uid)
        }
        Err(error) => ToolOutcome::failure(error.to_string(), json!({})),
    }
}

fn tool_rename_folder(conn: &Connection, args: &Value) -> ToolOutcome {
    let folder = match resolve_folder_arg(conn, args) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            return ToolOutcome::failure(
                "缺少文件夹标识：请提供 folder_id、folder_uid 或 folder_path 之一",
                json!({}),
            )
        }
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let title = arg_str(args, "title").unwrap_or_default().trim().to_string();
    if title.is_empty() {
        return ToolOutcome::failure("文件夹名称 title 不能为空", json!({}));
    }
    if title.chars().count() > MAX_FOLDER_TITLE_CHARS {
        return ToolOutcome::failure(
            format!("文件夹名称 title 过长（最多 {MAX_FOLDER_TITLE_CHARS} 个字符）"),
            json!({}),
        );
    }
    match tree::rename_node(conn, folder.id, &title) {
        Ok(updated) => match folder_payload(conn, &updated) {
            Ok(payload) => ToolOutcome::ok(payload).mutated(updated.id, updated.uid),
            Err(error) => ToolOutcome::failure(error, json!({})),
        },
        Err(error) => ToolOutcome::failure(format!("重命名文件夹失败：{error}"), json!({})),
    }
}

fn tool_move_folder(conn: &Connection, args: &Value) -> ToolOutcome {
    let folder = match resolve_folder_arg(conn, args) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            return ToolOutcome::failure(
                "缺少要移动的文件夹：请提供 folder_id、folder_uid 或 folder_path 之一",
                json!({}),
            )
        }
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let target = match resolve_move_folder_target(conn, args) {
        Ok(target) => target,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let target_id = target.as_ref().map(|node| node.id);
    match tree::move_node(conn, folder.id, target_id) {
        Ok(moved) => match folder_payload(conn, &moved) {
            Ok(payload) => ToolOutcome::ok(payload).mutated(moved.id, moved.uid),
            Err(error) => ToolOutcome::failure(error, json!({})),
        },
        Err(error) => ToolOutcome::failure(folder_move_error(error), json!({})),
    }
}

fn tool_delete_folder(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let folder = match resolve_folder_arg(conn, args) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            return ToolOutcome::failure(
                "缺少要删除的文件夹：请提供 folder_id、folder_uid 或 folder_path 之一",
                json!({}),
            )
        }
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let subtree = match subtree_nodes(conn, folder.id) {
        Ok(nodes) => nodes,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    match trash::trash_node(conn, db_path, folder.id) {
        Ok(entry) => {
            let ids: Vec<i64> = subtree.iter().map(|(id, _, _)| *id).collect();
            let uids: Vec<String> = subtree.iter().map(|(_, uid, _)| uid.clone()).collect();
            let payload = json!({
                "ok": true,
                "id": folder.id,
                "uid": entry.uid,
                "folder_uid": entry.uid,
                "title": entry.title,
                "node_type": entry.node_type,
                "original_parent_id": entry.original_parent_id,
                "original_path": entry.original_path,
                "deleted_at": entry.deleted_at,
                "node_count": entry.node_count,
                "block_count": entry.block_count,
                "trashed_ids": ids,
                "trashed_uids": uids,
                "entry": trash_entry_json(&entry),
            });
            ToolOutcome::ok(payload)
                .mutated_nodes(ids, uids.clone())
                .with_removed_uids(uids)
        }
        Err(error) => ToolOutcome::failure(trash_error_message(error), json!({})),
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

    let has_patches = present(args, "patches");
    if has_patches
        && (present(args, "old_string")
            || present(args, "new_string")
            || present(args, "mode")
            || present(args, "content"))
    {
        return ToolOutcome::failure(
            "patches 不能与 old_string/new_string 或 mode/content 同时使用",
            json!({}),
        );
    }

    let mut replaced_info: Option<(usize, usize)> = None;
    let mut patch_info: Option<Vec<Value>> = None;
    let action: &str;
    let new_markdown = if has_patches {
        let Some(patches) = args.get("patches").and_then(Value::as_array) else {
            return ToolOutcome::failure("patches 必须是数组", json!({}));
        };
        if patches.is_empty() {
            return ToolOutcome::failure("patches 不能为空数组", json!({}));
        }
        let mut working = markdown.clone();
        let mut summaries: Vec<Value> = Vec::with_capacity(patches.len());
        for (index, patch) in patches.iter().enumerate() {
            let number = index + 1;
            let Some(object) = patch.as_object() else {
                return ToolOutcome::failure(
                    format!("第 {number} 个补丁必须是对象"),
                    json!({ "patch_index": number, "failed_patch": number }),
                );
            };
            let Some(old) = object.get("old_string").and_then(Value::as_str) else {
                return ToolOutcome::failure(
                    format!("第 {number} 个补丁缺少字符串 old_string"),
                    json!({ "patch_index": number, "failed_patch": number }),
                );
            };
            let Some(new) = object.get("new_string").and_then(Value::as_str) else {
                return ToolOutcome::failure(
                    format!("第 {number} 个补丁缺少字符串 new_string（空字符串表示删除）"),
                    json!({ "patch_index": number, "failed_patch": number }),
                );
            };
            if old.is_empty() {
                return ToolOutcome::failure(
                    format!("第 {number} 个补丁的 old_string 不能为空"),
                    json!({ "patch_index": number, "failed_patch": number }),
                );
            }
            if old == new {
                return ToolOutcome::failure(
                    format!("第 {number} 个补丁的 old_string 与 new_string 相同，无需修改"),
                    json!({ "patch_index": number, "failed_patch": number }),
                );
            }
            let replace_all = object
                .get("replace_all")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let offsets: Vec<usize> = working
                .match_indices(old)
                .map(|(offset, _)| offset)
                .collect();
            if offsets.is_empty() {
                let candidates = not_found_candidates(&working, old);
                return ToolOutcome::failure(
                    format!(
                        "第 {number} 个补丁失败：未找到要替换的文本 old_string；请先 read_note 确认原文（精确匹配，包含空白与换行）"
                    ),
                    json!({
                        "patch_index": number,
                        "failed_patch": number,
                        "occurrences": 0,
                        "candidates": candidates,
                    }),
                );
            }
            if offsets.len() > 1 && !replace_all {
                let candidates = match_candidates(&working, old, &offsets);
                return ToolOutcome::failure(
                    format!(
                        "第 {number} 个补丁失败：old_string 找到 {} 处匹配，请提供更长的上下文，或设置 replace_all=true 全部替换",
                        offsets.len()
                    ),
                    json!({
                        "patch_index": number,
                        "failed_patch": number,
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
            let mut out = String::with_capacity(working.len() + selected.len() * new.len());
            let mut last = 0usize;
            for offset in selected {
                out.push_str(&working[last..*offset]);
                out.push_str(new);
                last = offset + old.len();
            }
            out.push_str(&working[last..]);
            summaries.push(json!({
                "index": number,
                "replaced": selected.len(),
                "occurrences": offsets.len(),
                "old_string": old,
                "new_string": new,
            }));
            working = out;
        }
        patch_info = Some(summaries);
        action = "patch";
        working
    } else if present(args, "old_string") {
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
            "需要提供 old_string 与 new_string 进行局部替换、patches 数组进行多处替换，或提供 mode 与 content 修改正文",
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
    if let Some(summaries) = patch_info {
        payload["applied"] = json!(summaries.len());
        payload["patches"] = json!(summaries);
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
/* Trash tools                                                                 */
/* -------------------------------------------------------------------------- */

fn tool_trash_note(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    match trash::trash_node(conn, db_path, node.id) {
        Ok(entry) => {
            let payload = json!({
                "ok": true,
                "note_id": node.id,
                "id": node.id,
                "uid": entry.uid,
                "title": entry.title,
                "node_type": entry.node_type,
                "original_parent_id": entry.original_parent_id,
                "original_path": entry.original_path,
                "deleted_at": entry.deleted_at,
                "node_count": entry.node_count,
                "block_count": entry.block_count,
                "entry": trash_entry_json(&entry),
            });
            ToolOutcome::ok(payload)
                .mutated(node.id, entry.uid.clone())
                .with_removed_uids(vec![entry.uid])
        }
        Err(error) => ToolOutcome::failure(trash_error_message(error), json!({})),
    }
}

fn tool_restore_note(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let uid = arg_str(args, "uid")
        .or_else(|| arg_str(args, "entry_uid"))
        .unwrap_or_default()
        .trim()
        .to_string();
    if uid.is_empty() {
        return ToolOutcome::failure("缺少回收站条目 uid（可用 list_trash 查看）", json!({}));
    }
    match trash::restore_node(conn, db_path, &uid) {
        Ok(node) => {
            let (_, paths) = match folder_paths(conn) {
                Ok(value) => value,
                Err(error) => return ToolOutcome::failure(error, json!({})),
            };
            let folder_path = folder_path_for(&paths, node.parent_id);
            let path = if node.node_type == "folder" {
                folder_path_for(&paths, Some(node.id))
            } else if folder_path.is_empty() {
                node.title.clone()
            } else {
                format!("{folder_path} / {}", node.title)
            };
            let payload = json!({
                "ok": true,
                "id": node.id,
                "uid": node.uid,
                "title": node.title,
                "node_type": node.node_type,
                "parent_id": node.parent_id,
                "folder_path": folder_path,
                "path": path,
                "restored": true,
            });
            ToolOutcome::ok(payload).mutated(node.id, node.uid)
        }
        Err(error) => ToolOutcome::failure(trash_error_message(error), json!({})),
    }
}

/* -------------------------------------------------------------------------- */
/* Batch tools                                                                 */
/* -------------------------------------------------------------------------- */

fn tool_batch_move(conn: &Connection, args: &Value) -> ToolOutcome {
    let target = match resolve_folder_arg(conn, args) {
        Ok(Some(folder)) => folder,
        Ok(None) => {
            return ToolOutcome::failure(
                "缺少目标文件夹：请提供 folder_id、folder_uid 或 folder_path",
                json!({}),
            )
        }
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let nodes = match resolve_batch_nodes(conn, args, &["note", "folder"], "笔记或文件夹") {
        Ok(nodes) => nodes,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let (_, paths) = match folder_paths(conn) {
        Ok(value) => value,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let target_path = folder_path_for(&paths, Some(target.id));
    let tx = match conn.unchecked_transaction() {
        Ok(tx) => tx,
        Err(error) => return ToolOutcome::failure(format!("无法开始事务：{error}"), json!({})),
    };
    let mut moved_ids: Vec<i64> = Vec::new();
    let mut moved_uids: Vec<String> = Vec::new();
    let mut moved: Vec<Value> = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        match tree::move_node(&tx, node.id, Some(target.id)) {
            Ok(updated) => {
                moved_ids.push(updated.id);
                moved_uids.push(updated.uid.clone());
                moved.push(json!({
                    "id": updated.id,
                    "uid": updated.uid,
                    "title": updated.title,
                    "node_type": updated.node_type,
                    "folder_id": updated.parent_id,
                    "folder_path": target_path,
                }));
            }
            Err(error) => {
                drop(tx);
                return ToolOutcome::failure(
                    format!(
                        "第 {} 项移动失败：{}；整批已回滚，未做任何修改",
                        index + 1,
                        folder_move_error(error)
                    ),
                    json!({
                        "failed_item": index + 1,
                        "rolled_back": true,
                    }),
                );
            }
        }
    }
    if let Err(error) = tx.commit() {
        return ToolOutcome::failure(format!("提交移动失败：{error}"), json!({}));
    }
    let count = moved.len();
    ToolOutcome::ok(json!({
        "ok": true,
        "moved": moved,
        "count": count,
        "folder_id": target.id,
        "folder_path": target_path,
        "atomic": true,
    }))
    .mutated_nodes(moved_ids, moved_uids)
}

fn active_parent_map(conn: &Connection) -> Result<HashMap<i64, Option<i64>>, String> {
    let mut statement = conn
        .prepare("SELECT id, parent_id FROM nodes WHERE deleted = 0")
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?))
        })
        .and_then(|rows| rows.collect::<rusqlite::Result<HashMap<i64, Option<i64>>>>())
        .map_err(|error| error.to_string())?;
    Ok(rows)
}

fn has_selected_ancestor(
    parents: &HashMap<i64, Option<i64>>,
    node_id: i64,
    selected: &[i64],
) -> bool {
    let mut current = parents.get(&node_id).copied().flatten();
    let mut guard = 0;
    while let Some(id) = current {
        if selected.contains(&id) {
            return true;
        }
        guard += 1;
        if guard > 512 {
            break;
        }
        current = parents.get(&id).copied().flatten();
    }
    false
}

fn tool_batch_delete(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let nodes = match resolve_batch_nodes(conn, args, &["note", "folder"], "笔记或文件夹") {
        Ok(nodes) => nodes,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let selected_ids: Vec<i64> = nodes.iter().map(|node| node.id).collect();
    let parents = match active_parent_map(conn) {
        Ok(parents) => parents,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let mut roots: Vec<Node> = Vec::new();
    let mut covered: Vec<Value> = Vec::new();
    for node in nodes {
        if has_selected_ancestor(&parents, node.id, &selected_ids) {
            covered.push(json!({
                "id": node.id,
                "uid": node.uid,
                "title": node.title,
                "reason": "包含在选中的文件夹内，会随文件夹一起移入回收站",
            }));
        } else {
            roots.push(node);
        }
    }
    let mut deleted: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut mutated_ids: Vec<i64> = Vec::new();
    let mut mutated_uids: Vec<String> = Vec::new();
    let mut removed_uids: Vec<String> = Vec::new();
    for node in &roots {
        let subtree = subtree_nodes(conn, node.id).unwrap_or_default();
        match trash::trash_node(conn, db_path, node.id) {
            Ok(entry) => {
                for (id, uid, _) in &subtree {
                    if !mutated_ids.contains(id) {
                        mutated_ids.push(*id);
                    }
                    if !mutated_uids.contains(uid) {
                        mutated_uids.push(uid.clone());
                    }
                    if !removed_uids.contains(uid) {
                        removed_uids.push(uid.clone());
                    }
                }
                deleted.push(json!({
                    "id": node.id,
                    "uid": entry.uid,
                    "title": entry.title,
                    "node_type": entry.node_type,
                    "deleted_at": entry.deleted_at,
                    "original_path": entry.original_path,
                    "node_count": entry.node_count,
                    "block_count": entry.block_count,
                }));
            }
            Err(error) => failed.push(json!({
                "id": node.id,
                "uid": node.uid,
                "title": node.title,
                "error": trash_error_message(error),
            })),
        }
    }
    let all_ok = failed.is_empty();
    let deleted_count = deleted.len();
    let failed_summary: Vec<String> = failed
        .iter()
        .map(|item| {
            format!(
                "{}（{}）",
                item["title"].as_str().unwrap_or("未命名"),
                item["error"].as_str().unwrap_or("未知错误")
            )
        })
        .collect();
    let mut payload = json!({
        "ok": all_ok,
        "deleted": deleted,
        "count": deleted_count,
        "failed": failed,
        "skipped": covered,
    });
    if !all_ok {
        payload["error"] = json!(format!(
            "有 {} 项未能移入回收站：{}",
            failed_summary.len(),
            failed_summary.join("、")
        ));
    }
    let mut outcome = ToolOutcome::ok(payload).mutated_nodes(mutated_ids, mutated_uids);
    outcome.mutated = outcome.mutated && (!outcome.note_ids.is_empty() || !outcome.note_uids.is_empty());
    if !all_ok {
        outcome.ok = false;
    }
    outcome.with_removed_uids(removed_uids)
}

fn tool_batch_add_tags(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let result = (|| -> Result<ToolOutcome, String> {
        let nodes = resolve_batch_nodes(conn, args, &["note"], "笔记")?;
        let tags = parse_tag_paths(args)?;
        let registry_path = core_tags::tags_path_for_db(db_path);
        let mut registry = core_tags::TagRegistry::load(&registry_path)
            .map_err(|error| format!("读取标签定义失败：{error}"))?;
        let mut registry_changed = false;
        for tag in &tags {
            if !registry.contains(tag) {
                registry
                    .create(tag, None)
                    .map_err(|error| format!("创建标签「{tag}」失败：{error}"))?;
                registry_changed = true;
            }
        }
        if registry_changed {
            registry
                .save(&registry_path)
                .map_err(|error| format!("保存标签定义失败：{error}"))?;
        }
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| format!("无法开始事务：{error}"))?;
        let mut results: Vec<Value> = Vec::with_capacity(nodes.len());
        for (index, node) in nodes.iter().enumerate() {
            let mut final_tags: Vec<String> = Vec::new();
            for tag in &tags {
                final_tags = core_tags::assign_tag(&tx, node.id, tag).map_err(|error| {
                    format!(
                        "第 {} 篇笔记「{}」添加标签失败：{error}；整批已回滚，未做任何修改",
                        index + 1,
                        node.title
                    )
                })?;
            }
            results.push(json!({
                "note_id": node.id,
                "uid": node.uid,
                "title": node.title,
                "tags": final_tags,
            }));
        }
        tx.commit()
            .map_err(|error| format!("提交标签修改失败：{error}；整批已回滚"))?;
        let count = results.len();
        let ids: Vec<i64> = nodes.iter().map(|node| node.id).collect();
        let uids: Vec<String> = nodes.iter().map(|node| node.uid.clone()).collect();
        Ok(ToolOutcome::ok(json!({
            "ok": true,
            "tags": tags,
            "results": results,
            "count": count,
            "atomic": true,
        }))
        .mutated_nodes(ids, uids))
    })();
    match result {
        Ok(outcome) => outcome,
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

fn tool_batch_remove_tags(conn: &Connection, args: &Value) -> ToolOutcome {
    let result = (|| -> Result<ToolOutcome, String> {
        let nodes = resolve_batch_nodes(conn, args, &["note"], "笔记")?;
        let tags = parse_tag_paths(args)?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| format!("无法开始事务：{error}"))?;
        let mut results: Vec<Value> = Vec::with_capacity(nodes.len());
        for (index, node) in nodes.iter().enumerate() {
            for tag in &tags {
                core_tags::unassign_tag(&tx, node.id, tag).map_err(|error| {
                    format!(
                        "第 {} 篇笔记「{}」移除标签失败：{error}；整批已回滚，未做任何修改",
                        index + 1,
                        node.title
                    )
                })?;
            }
            let final_tags = core_tags::note_tags(&tx, node.id)
                .map_err(|error| format!("读取笔记标签失败：{error}"))?;
            results.push(json!({
                "note_id": node.id,
                "uid": node.uid,
                "title": node.title,
                "tags": final_tags,
            }));
        }
        tx.commit()
            .map_err(|error| format!("提交标签修改失败：{error}；整批已回滚"))?;
        let count = results.len();
        let ids: Vec<i64> = nodes.iter().map(|node| node.id).collect();
        let uids: Vec<String> = nodes.iter().map(|node| node.uid.clone()).collect();
        Ok(ToolOutcome::ok(json!({
            "ok": true,
            "tags": tags,
            "results": results,
            "count": count,
            "atomic": true,
        }))
        .mutated_nodes(ids, uids))
    })();
    match result {
        Ok(outcome) => outcome,
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

/* -------------------------------------------------------------------------- */
/* Tag management tools                                                        */
/* -------------------------------------------------------------------------- */

fn notes_by_ids(conn: &Connection, ids: &[i64]) -> Result<Vec<(i64, String, String)>, String> {
    let mut notes = Vec::new();
    for id in ids {
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT uid, title FROM nodes WHERE id = ?1 AND deleted = 0",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .ok();
        if let Some((uid, title)) = row {
            notes.push((*id, uid, title));
        }
    }
    Ok(notes)
}

fn tool_rename_tag(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let result = (|| -> Result<ToolOutcome, String> {
        let raw_old = arg_str(args, "old_path")
            .or_else(|| arg_str(args, "old_tag"))
            .unwrap_or_default();
        let raw_new = arg_str(args, "new_path")
            .or_else(|| arg_str(args, "new_tag"))
            .unwrap_or_default();
        if raw_old.trim().is_empty() {
            return Err("缺少旧标签路径 old_path".to_string());
        }
        if raw_new.trim().is_empty() {
            return Err("缺少新标签路径 new_path".to_string());
        }
        let old_path = core_tags::normalize_tag(&raw_old)
            .map_err(|error| format!("旧标签路径无效：{error}"))?;
        let new_path = core_tags::normalize_tag(&raw_new)
            .map_err(|error| format!("新标签路径无效：{error}"))?;
        let registry_path = core_tags::tags_path_for_db(db_path);
        let mut registry = core_tags::TagRegistry::load(&registry_path)
            .map_err(|error| format!("读取标签定义失败：{error}"))?;
        let old_defined = registry.contains(&old_path);
        let old_descendants: Vec<String> = registry
            .paths()
            .into_iter()
            .filter(|path| core_tags::tag_matches(&old_path, path))
            .collect();
        if !old_defined && old_descendants.is_empty() {
            return Err(format!("未找到标签「{old_path}」"));
        }
        if old_path == new_path {
            return Ok(ToolOutcome::ok(json!({
                "ok": true,
                "old_path": old_path,
                "new_path": new_path,
                "renamed": [],
                "notes_affected": 0,
                "notes": [],
            })));
        }
        let affected_ids = core_tags::cross_filter(conn, std::slice::from_ref(&old_path), None)
            .map_err(|error| format!("读取标签引用失败：{error}"))?;
        let mapping = if old_defined {
            registry
                .rename(&old_path, &new_path)
                .map_err(|error| {
                    let text = error.to_string();
                    if text.contains("would collide") {
                        format!("重命名标签失败：新路径与已有标签冲突（{text}）")
                    } else {
                        format!("重命名标签失败：{text}")
                    }
                })?
        } else {
            // The old path is an implicit parent (only descendants are
            // defined, e.g. `工作` when `工作/项目` exists): rename each
            // defined descendant under the new prefix.
            let outside: Vec<String> = registry
                .paths()
                .into_iter()
                .filter(|path| !core_tags::tag_matches(&old_path, path))
                .collect();
            let mut planned: Vec<(String, String)> = Vec::new();
            for path in &old_descendants {
                let suffix = &path[old_path.len()..];
                let renamed = format!("{new_path}{suffix}");
                if outside.contains(&renamed) {
                    return Err(format!(
                        "重命名标签失败：新路径与已有标签冲突（{renamed}）"
                    ));
                }
                planned.push((path.clone(), renamed));
            }
            let mut mapping: Vec<(String, String)> = Vec::new();
            for (from, to) in &planned {
                if !registry.contains(from) {
                    continue;
                }
                let renamed = registry.rename(from, to).map_err(|error| {
                    let text = error.to_string();
                    if text.contains("would collide") {
                        format!("重命名标签失败：新路径与已有标签冲突（{text}）")
                    } else {
                        format!("重命名标签失败：{text}")
                    }
                })?;
                mapping.extend(renamed);
            }
            mapping
        };
        registry
            .save(&registry_path)
            .map_err(|error| format!("保存标签定义失败：{error}"))?;
        core_tags::rename_assignments(conn, &mapping)
            .map_err(|error| format!("更新笔记标签引用失败：{error}"))?;
        let affected = notes_by_ids(conn, &affected_ids)?;
        let notes: Vec<Value> = affected
            .iter()
            .map(|(id, uid, title)| json!({ "note_id": id, "uid": uid, "title": title }))
            .collect();
        let renamed: Vec<Value> = mapping
            .iter()
            .map(|(old, new)| json!({ "from": old, "to": new }))
            .collect();
        let ids: Vec<i64> = affected.iter().map(|(id, _, _)| *id).collect();
        let uids: Vec<String> = affected.iter().map(|(_, uid, _)| uid.clone()).collect();
        Ok(ToolOutcome::ok(json!({
            "ok": true,
            "old_path": old_path,
            "new_path": new_path,
            "renamed": renamed,
            "notes_affected": affected.len(),
            "notes": notes,
        }))
        .mutated_nodes(ids, uids))
    })();
    match result {
        Ok(outcome) => outcome,
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

fn tool_merge_tag(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let result = (|| -> Result<ToolOutcome, String> {
        let raw_target = arg_str(args, "target")
            .or_else(|| arg_str(args, "target_tag"))
            .unwrap_or_default();
        if raw_target.trim().is_empty() {
            return Err("缺少目标标签路径 target".to_string());
        }
        let target = core_tags::normalize_tag(&raw_target)
            .map_err(|error| format!("目标标签路径无效：{error}"))?;
        let mut raw_sources: Vec<String> = Vec::new();
        if present(args, "sources") || present(args, "source_tags") {
            let key = if present(args, "sources") { "sources" } else { "source_tags" };
            let Some(list) = args.get(key).and_then(Value::as_array) else {
                return Err(format!("{key} 必须是字符串数组"));
            };
            for (index, item) in list.iter().enumerate() {
                let Some(raw) = item.as_str() else {
                    return Err(format!("{key} 第 {} 项必须是字符串", index + 1));
                };
                raw_sources.push(raw.to_string());
            }
        } else if present(args, "source") {
            let Some(raw) = arg_str(args, "source") else {
                return Err("source 必须是字符串".to_string());
            };
            raw_sources.push(raw);
        }
        if raw_sources.is_empty() {
            return Err("缺少来源标签：请提供 sources（标签路径数组）".to_string());
        }
        let mut sources: Vec<String> = Vec::new();
        for raw in raw_sources {
            let normalized = core_tags::normalize_tag(&raw)
                .map_err(|error| format!("来源标签「{raw}」无效：{error}"))?;
            if normalized == target {
                continue;
            }
            if !sources.contains(&normalized) {
                sources.push(normalized);
            }
        }
        if sources.is_empty() {
            return Err("来源标签与目标标签相同，没有可合并的标签".to_string());
        }
        let registry_path = core_tags::tags_path_for_db(db_path);
        let mut registry = core_tags::TagRegistry::load(&registry_path)
            .map_err(|error| format!("读取标签定义失败：{error}"))?;
        // Every source must exist in the tag tree or be assigned to some note.
        for source in &sources {
            let defined = registry
                .paths()
                .iter()
                .any(|path| core_tags::tag_matches(source, path));
            if !defined {
                let assigned =
                    core_tags::cross_filter(conn, std::slice::from_ref(source), None)
                        .map_err(|error| format!("读取标签引用失败：{error}"))?;
                if assigned.is_empty() {
                    return Err(format!("未找到标签「{source}」"));
                }
            }
        }
        let mut registry_changed = false;
        if !registry.contains(&target) {
            let color = sources
                .iter()
                .find_map(|source| registry.color_of(source).map(str::to_string));
            registry
                .create(&target, color)
                .map_err(|error| format!("创建目标标签失败：{error}"))?;
            registry_changed = true;
        }
        let tx = conn
            .unchecked_transaction()
            .map_err(|error| format!("无法开始事务：{error}"))?;
        let mut affected_ids: Vec<i64> = Vec::new();
        let mut merged: Vec<Value> = Vec::new();
        for source in &sources {
            let ids = core_tags::cross_filter(&tx, std::slice::from_ref(source), None)
                .map_err(|error| format!("读取标签引用失败：{error}"))?;
            let mut count = 0usize;
            for id in ids {
                let current = core_tags::note_tags(&tx, id)
                    .map_err(|error| format!("读取笔记标签失败：{error}"))?;
                let old_tags: Vec<String> = current
                    .iter()
                    .filter(|tag| core_tags::tag_matches(source, tag))
                    .cloned()
                    .collect();
                if old_tags.is_empty() {
                    continue;
                }
                if !current.iter().any(|tag| tag == &target) {
                    core_tags::assign_tag(&tx, id, &target)
                        .map_err(|error| format!("添加目标标签失败：{error}"))?;
                }
                for old_tag in &old_tags {
                    if old_tag != &target {
                        core_tags::unassign_tag(&tx, id, old_tag)
                            .map_err(|error| format!("移除来源标签失败：{error}"))?;
                    }
                }
                if !affected_ids.contains(&id) {
                    affected_ids.push(id);
                }
                count += 1;
            }
            merged.push(json!({ "source": source, "notes": count }));
        }
        tx.commit()
            .map_err(|error| format!("提交标签合并失败：{error}"))?;
        let mut removed_definitions: Vec<String> = Vec::new();
        for source in &sources {
            if registry.contains(source) {
                let removed = registry
                    .delete(source)
                    .map_err(|error| format!("删除来源标签定义失败：{error}"))?;
                removed_definitions.extend(removed);
                registry_changed = true;
            } else {
                let descendants: Vec<String> = registry
                    .paths()
                    .into_iter()
                    .filter(|path| core_tags::tag_matches(source, path))
                    .collect();
                for path in descendants {
                    if registry.contains(&path) {
                        if let Ok(removed) = registry.delete(&path) {
                            removed_definitions.extend(removed);
                            registry_changed = true;
                        }
                    }
                }
            }
        }
        if registry_changed {
            registry
                .save(&registry_path)
                .map_err(|error| format!("笔记已合并，但保存标签定义失败：{error}"))?;
        }
        let affected = notes_by_ids(conn, &affected_ids)?;
        let notes: Vec<Value> = affected
            .iter()
            .map(|(id, uid, title)| json!({ "note_id": id, "uid": uid, "title": title }))
            .collect();
        let ids: Vec<i64> = affected.iter().map(|(id, _, _)| *id).collect();
        let uids: Vec<String> = affected.iter().map(|(_, uid, _)| uid.clone()).collect();
        let mut outcome = ToolOutcome::ok(json!({
            "ok": true,
            "target": target,
            "sources": sources,
            "merged": merged,
            "removed_definitions": removed_definitions,
            "notes_affected": affected.len(),
            "notes": notes,
        }))
        .mutated_nodes(ids, uids);
        if registry_changed && outcome.note_ids.is_empty() && outcome.note_uids.is_empty() {
            outcome.mutated = true;
        }
        Ok(outcome)
    })();
    match result {
        Ok(outcome) => outcome,
        Err(error) => ToolOutcome::failure(error, json!({})),
    }
}

/* -------------------------------------------------------------------------- */
/* Attachments: export & upload                                                */
/* -------------------------------------------------------------------------- */

fn attachment_basename(path: &str) -> String {
    path.rsplit(['/', '\\']).next().unwrap_or(path).trim().to_string()
}

/// Remove the importer's `-<8..32 hex>` content-hash suffix before the
/// extension so `assets/photo.png` still matches `photo-1a2b3c4d.png`.
fn strip_hash_suffix(name: &str) -> String {
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    if let Some(pos) = stem.rfind('-') {
        let suffix = &stem[pos + 1..];
        if (8..=32).contains(&suffix.len()) && suffix.chars().all(|ch| ch.is_ascii_hexdigit()) {
            return format!("{}{}", &stem[..pos], ext);
        }
    }
    name.to_string()
}

fn normalize_attachment_target(raw: &str) -> String {
    let mut target = raw.trim();
    if target.starts_with('<') {
        if let Some(end) = target.find('>') {
            target = &target[1..end];
        }
    }
    let target = target.trim();
    let cut = target.find(['#', '?']).unwrap_or(target.len());
    target[..cut].replace('\\', "/").trim().to_string()
}

fn attachment_target_key(raw: &str) -> String {
    let normalized = normalize_attachment_target(raw);
    attachment_basename(&normalized).to_ascii_lowercase()
}

fn attachment_names_match(left: &str, right: &str) -> bool {
    let left = attachment_target_key(left);
    let right = attachment_target_key(right);
    if left.is_empty() || right.is_empty() {
        return false;
    }
    left == right
        || strip_hash_suffix(&left) == right
        || left == strip_hash_suffix(&right)
        || strip_hash_suffix(&left) == strip_hash_suffix(&right)
}

fn is_remote_or_inline_target(target: &str) -> bool {
    let lower = target.trim().to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("//")
        || lower.starts_with("data:")
        || lower.starts_with("mailto:")
}

fn push_attachment_ref(refs: &mut Vec<String>, raw: &str) {
    let target = normalize_attachment_target(raw);
    if target.is_empty()
        || is_remote_or_inline_target(&target)
        || target.starts_with('#')
        || target.starts_with('/')
    {
        return;
    }
    if !refs
        .iter()
        .any(|existing| existing.eq_ignore_ascii_case(&target))
    {
        refs.push(target);
    }
}

fn html_tag_attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = format!("{name}=");
    let mut search_from = 0usize;
    while let Some(found) = lower[search_from..].find(&needle) {
        let index = search_from + found;
        let before = lower[..index].chars().next_back();
        let boundary = before.map(|ch| ch.is_whitespace() || ch == '<').unwrap_or(false);
        if boundary {
            let value_start = index + needle.len();
            let rest = tag[value_start..].trim_start();
            if let Some(quote) = rest.chars().next().filter(|ch| *ch == '"' || *ch == '\'') {
                let inner = &rest[1..];
                if let Some(end) = inner.find(quote) {
                    return Some(inner[..end].to_string());
                }
            } else {
                let end = rest
                    .find(|ch: char| ch.is_whitespace() || ch == '>' || ch == '/')
                    .unwrap_or(rest.len());
                return Some(rest[..end].to_string());
            }
        }
        search_from = index + needle.len();
    }
    None
}

/// Local attachment references in a note body, in document order.
///
/// Recognises Markdown image / link destinations (`![alt](assets/x.png)`,
/// `[name](assets/x.pdf "application/pdf")`), Obsidian-style embeds
/// (`![[x.png]]`) and HTML `<img src>` / `<a href>`. Code fences and inline
/// code spans are skipped. Remote URLs, data URLs, anchors and external-looking
/// targets are ignored; only relative, extension-bearing destinations are kept.
fn extract_attachment_refs(markdown: &str) -> Vec<String> {
    let mut refs: Vec<String> = Vec::new();
    let mut fence: Option<String> = None;
    for line in markdown.lines() {
        let trimmed = line.trim_start();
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
        let bytes = line.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            match bytes[i] {
                b'`' => {
                    let start = i;
                    while i < bytes.len() && bytes[i] == b'`' {
                        i += 1;
                    }
                    let ticks = i - start;
                    let mut closed = false;
                    while i < bytes.len() {
                        if bytes[i] == b'`' {
                            let run_start = i;
                            while i < bytes.len() && bytes[i] == b'`' {
                                i += 1;
                            }
                            if i - run_start == ticks {
                                closed = true;
                                break;
                            }
                        } else {
                            i += 1;
                        }
                    }
                    if !closed {
                        break;
                    }
                }
                b'!'
                    if i + 2 < bytes.len()
                        && bytes[i + 1] == b'['
                        && bytes[i + 2] == b'[' =>
                {
                    if let Some(close) = line[i + 3..].find("]]") {
                        let inner = &line[i + 3..i + 3 + close];
                        let name = inner
                            .split('|')
                            .next()
                            .unwrap_or("")
                            .split('#')
                            .next()
                            .unwrap_or("")
                            .trim();
                        let base = attachment_basename(name);
                        if base.contains('.') && !base.ends_with('.') {
                            push_attachment_ref(&mut refs, name);
                        }
                        i = i + 3 + close + 2;
                    } else {
                        i += 1;
                    }
                }
                b'[' => {
                    let mut j = i + 1;
                    let mut depth = 0usize;
                    let mut close_bracket = None;
                    while j < bytes.len() {
                        match bytes[j] {
                            b'\\' => j += 2,
                            b'[' => {
                                depth += 1;
                                j += 1;
                            }
                            b']' => {
                                if depth == 0 {
                                    close_bracket = Some(j);
                                    break;
                                }
                                depth -= 1;
                                j += 1;
                            }
                            _ => j += 1,
                        }
                    }
                    let Some(close) = close_bracket else {
                        i += 1;
                        continue;
                    };
                    if close + 1 < bytes.len() && bytes[close + 1] == b'(' {
                        let rest = &line[close + 2..];
                        let trimmed_rest = rest.trim_start();
                        let raw_target = if let Some(stripped) = trimmed_rest.strip_prefix('<') {
                            match stripped.find('>') {
                                Some(end) => &stripped[..end],
                                None => trimmed_rest.split(')').next().unwrap_or(""),
                            }
                        } else {
                            let end = trimmed_rest
                                .find(|ch: char| ch.is_whitespace() || ch == ')')
                                .unwrap_or(trimmed_rest.len());
                            &trimmed_rest[..end]
                        };
                        let normalized = normalize_attachment_target(raw_target);
                        let base = attachment_basename(&normalized);
                        if base.contains('.') && !base.ends_with('.') && !base.starts_with('.') {
                            push_attachment_ref(&mut refs, raw_target);
                        }
                        match rest.find(')') {
                            Some(end) => i = close + 2 + end + 1,
                            None => i = close + 2,
                        }
                    } else {
                        i = close + 1;
                    }
                }
                b'<' => {
                    let rest = &line[i..];
                    let lower = rest.to_ascii_lowercase();
                    let attr = if lower.starts_with("<img") {
                        Some("src")
                    } else if lower.starts_with("<a ") {
                        Some("href")
                    } else {
                        None
                    };
                    if let Some(attr) = attr {
                        if let Some(tag_end) = rest.find('>') {
                            let tag = &rest[..tag_end];
                            if let Some(value) = html_tag_attr(tag, attr) {
                                push_attachment_ref(&mut refs, &value);
                            }
                            i += tag_end + 1;
                            continue;
                        }
                    }
                    i += 1;
                }
                _ => i += 1,
            }
        }
    }
    refs
}

fn attachment_mime(row: &znotes_core::db::Attachment) -> Option<String> {
    let name = attachment_basename(&row.path);
    if let Some(mime) = row
        .mime
        .as_deref()
        .map(str::trim)
        .filter(|mime| !mime.is_empty())
    {
        return Some(mime.to_ascii_lowercase());
    }
    mime_for_file_name(&name).map(str::to_string)
}

#[derive(Debug, Clone)]
struct NoteAttachmentEntry {
    index: usize,
    href: String,
    row: znotes_core::db::Attachment,
    referenced: bool,
}

fn note_attachment_entries(
    conn: &Connection,
    note_id: i64,
    markdown: &str,
) -> Result<Vec<NoteAttachmentEntry>, String> {
    let rows = znotes_core::db::attachments_for_node(conn, note_id)
        .map_err(|error| error.to_string())?;
    let refs = extract_attachment_refs(markdown);
    let mut used: Vec<i64> = Vec::new();
    let mut entries: Vec<NoteAttachmentEntry> = Vec::new();
    for href in refs {
        let Some(row) = rows.iter().find(|row| {
            !used.contains(&row.id)
                && attachment_names_match(&href, &attachment_basename(&row.path))
        }) else {
            continue;
        };
        used.push(row.id);
        entries.push(NoteAttachmentEntry {
            index: entries.len() + 1,
            href,
            row: row.clone(),
            referenced: true,
        });
    }
    for row in rows {
        if used.contains(&row.id) {
            continue;
        }
        let name = attachment_basename(&row.path);
        entries.push(NoteAttachmentEntry {
            index: entries.len() + 1,
            href: format!("assets/{name}"),
            row,
            referenced: false,
        });
    }
    Ok(entries)
}

fn attachment_entry_json(entry: &NoteAttachmentEntry) -> Value {
    let mime = attachment_mime(&entry.row);
    let kind = AttachmentKind::from_mime(mime.as_deref()).as_str();
    json!({
        "index": entry.index,
        "href": entry.href,
        "filename": attachment_basename(&entry.row.path),
        "mime": mime,
        "size_bytes": entry.row.size.max(0),
        "kind": kind,
        "attachment_id": entry.row.id,
        "referenced": entry.referenced,
    })
}

fn select_attachment_entry<'a>(
    entries: &'a [NoteAttachmentEntry],
    args: &Value,
) -> Result<&'a NoteAttachmentEntry, ToolOutcome> {
    let list: Vec<Value> = entries.iter().map(attachment_entry_json).collect();
    let candidates = || {
        json!({
            "count": entries.len(),
            "attachments": list,
        })
    };
    if let Some(index) = arg_i64(args, "index") {
        if index < 1 {
            return Err(ToolOutcome::failure(
                "index 必须是从 1 开始的整数",
                candidates(),
            ));
        }
        return entries.get((index - 1) as usize).ok_or_else(|| {
            ToolOutcome::failure(
                format!("index {index} 超出范围（这篇笔记共有 {} 个附件）", entries.len()),
                candidates(),
            )
        });
    }
    let selector = arg_str(args, "href")
        .filter(|value| !value.trim().is_empty())
        .or_else(|| arg_str(args, "filename").filter(|value| !value.trim().is_empty()));
    let Some(selector) = selector else {
        return Err(ToolOutcome::failure(
            "缺少附件选择：请提供 index、href 或 filename",
            candidates(),
        ));
    };
    let selector = selector.trim();
    let wanted_path = normalize_attachment_target(selector).to_ascii_lowercase();
    let wanted_key = attachment_target_key(selector);
    if let Some(entry) = entries.iter().find(|entry| {
        let filename = attachment_basename(&entry.row.path);
        attachment_names_match(selector, &filename)
            || (!wanted_path.is_empty()
                && normalize_attachment_target(&entry.href).to_ascii_lowercase() == wanted_path)
            || entry.href.eq_ignore_ascii_case(selector)
            || (!wanted_key.is_empty() && attachment_target_key(&entry.href) == wanted_key)
    }) {
        return Ok(entry);
    }
    Err(ToolOutcome::failure(
        format!("未找到附件「{selector}」"),
        json!({
            "count": entries.len(),
            "attachments": list,
            "selector": selector,
            "hint": if entries.is_empty() {
                "这篇笔记没有附件"
            } else {
                "请使用列表中的 index、href 或 filename"
            },
        }),
    ))
}

fn read_attachment_row_bytes(
    conn: &Connection,
    vault_root: &Path,
    row: &znotes_core::db::Attachment,
) -> Result<Vec<u8>, String> {
    if let Some(hash) = row.blob_hash.as_deref().filter(|hash| !hash.is_empty()) {
        if let Some(bytes) = znotes_core::db::blob_bytes(conn, hash).map_err(|e| e.to_string())? {
            return Ok(bytes);
        }
    }
    if !row.hash.is_empty()
        && znotes_core::db::blob_exists(conn, &row.hash).map_err(|e| e.to_string())?
    {
        if let Some(bytes) =
            znotes_core::db::blob_bytes(conn, &row.hash).map_err(|e| e.to_string())?
        {
            return Ok(bytes);
        }
    }
    let relative = row.path.replace('\\', "/");
    match read_attachment_bytes_for_path(conn, vault_root, &relative) {
        Ok(Some(bytes)) => Ok(bytes.bytes),
        Ok(None) => Err(format!(
            "无法读取附件内容：{}（数据库与笔记库中都没有该文件的数据）",
            attachment_basename(&row.path)
        )),
        Err(error) => Err(format!("无法读取附件内容：{error}")),
    }
}

fn extension_for_mime(mime: Option<&str>) -> &'static str {
    match mime.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "image/png" => ".png",
        "image/jpeg" | "image/jpg" => ".jpg",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "image/svg+xml" => ".svg",
        "image/bmp" => ".bmp",
        "image/tiff" => ".tiff",
        "image/avif" => ".avif",
        "image/heic" | "image/heif" => ".heic",
        "application/pdf" => ".pdf",
        "audio/mpeg" => ".mp3",
        "audio/wav" => ".wav",
        "audio/ogg" => ".ogg",
        "audio/mp4" => ".m4a",
        "video/mp4" => ".mp4",
        "video/webm" => ".webm",
        "video/quicktime" => ".mov",
        "text/plain" => ".txt",
        "text/markdown" | "text/x-markdown" => ".md",
        _ => "",
    }
}

/// Turn an attachment basename into a single safe temporary-file component.
fn sanitize_export_filename(raw: &str, mime: Option<&str>) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let mut cleaned: String = base
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if cleaned == "." || cleaned == ".." {
        cleaned.clear();
    }
    if cleaned.is_empty() {
        cleaned = format!("attachment{}", extension_for_mime(mime));
    } else if !cleaned.contains('.') {
        let ext = extension_for_mime(mime);
        if !ext.is_empty() {
            cleaned.push_str(ext);
        }
    }
    if cleaned.chars().count() > 140 {
        let ext = cleaned
            .rsplit_once('.')
            .map(|(_, extension)| format!(".{extension}"))
            .unwrap_or_default();
        let budget = 140usize.saturating_sub(ext.chars().count()).max(1);
        let stem: String = cleaned.chars().take(budget).collect();
        let stem = stem.trim_end_matches(['.', ' ']);
        cleaned = format!("{stem}{ext}");
    }
    if cleaned.is_empty() {
        "attachment".to_string()
    } else {
        cleaned
    }
}

/// Best-effort width/height sniffing for common raster formats.
fn image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() >= 24 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if width > 0 && height > 0 {
            return Some((width, height));
        }
        return None;
    }
    if bytes.len() >= 10 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        let width = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let height = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        if width > 0 && height > 0 {
            return Some((width, height));
        }
        return None;
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut index = 2usize;
        while index + 9 < bytes.len() {
            if bytes[index] != 0xFF {
                index += 1;
                continue;
            }
            let marker = bytes[index + 1];
            if marker == 0xD8
                || marker == 0xD9
                || marker == 0x01
                || (0xD0..=0xD7).contains(&marker)
            {
                index += 2;
                continue;
            }
            if marker == 0xFF {
                index += 1;
                continue;
            }
            if marker == 0xDA || marker == 0xD9 {
                break;
            }
            let length = u16::from_be_bytes([bytes[index + 2], bytes[index + 3]]) as usize;
            if matches!(
                marker,
                0xC0..=0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF
            ) {
                let height = u16::from_be_bytes([bytes[index + 5], bytes[index + 6]]) as u32;
                let width = u16::from_be_bytes([bytes[index + 7], bytes[index + 8]]) as u32;
                if width > 0 && height > 0 {
                    return Some((width, height));
                }
                return None;
            }
            if length < 2 {
                break;
            }
            index += 2 + length;
        }
        return None;
    }
    if bytes.len() >= 30 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP".as_slice() {
        let chunk = &bytes[12..16];
        if chunk == b"VP8X".as_slice() {
            let width = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
            let height = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        } else if chunk == b"VP8 ".as_slice() {
            let width = u16::from_le_bytes([bytes[26], bytes[27]]) as u32 & 0x3FFF;
            let height = u16::from_le_bytes([bytes[28], bytes[29]]) as u32 & 0x3FFF;
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        } else if chunk == b"VP8L".as_slice() && bytes.len() >= 25 {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let width = (bits & 0x3FFF) + 1;
            let height = ((bits >> 14) & 0x3FFF) + 1;
            if width > 0 && height > 0 {
                return Some((width, height));
            }
        }
    }
    None
}

fn search_attachments_in_vault(conn: &Connection, query: &str) -> ToolOutcome {
    let needle = query.to_ascii_lowercase();
    let mut statement = match conn.prepare(
        "SELECT a.id, a.uid, a.node_id, a.hash, a.mime, a.size, a.path, a.blob_hash, a.created_at, \
                n.title AS note_title, n.uid AS note_uid \
         FROM attachments a JOIN nodes n ON n.id = a.node_id \
         WHERE n.type = 'note' AND n.deleted = 0 ORDER BY a.id",
    ) {
        Ok(statement) => statement,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    let rows = match statement.query_map([], |row| {
        let attachment = znotes_core::db::Attachment::from_row(row)?;
        let note_title: String = row.get("note_title")?;
        let note_uid: String = row.get("note_uid")?;
        Ok((attachment, note_title, note_uid))
    }) {
        Ok(rows) => rows,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    let mut matches: Vec<Value> = Vec::new();
    let mut total = 0usize;
    for row in rows {
        let Ok((attachment, note_title, note_uid)) = row else {
            continue;
        };
        let filename = attachment_basename(&attachment.path);
        if !filename.to_ascii_lowercase().contains(&needle) {
            continue;
        }
        total += 1;
        if matches.len() >= 50 {
            continue;
        }
        let mime = attachment_mime(&attachment);
        matches.push(json!({
            "attachment_id": attachment.id,
            "note_id": attachment.node_id,
            "uid": note_uid,
            "note_title": note_title,
            "filename": filename,
            "href": format!("assets/{filename}"),
            "mime": mime,
            "size_bytes": attachment.size.max(0),
            "kind": AttachmentKind::from_mime(mime.as_deref()).as_str(),
        }));
    }
    let count = matches.len();
    ToolOutcome::ok(json!({
        "ok": true,
        "query": query,
        "count": count,
        "total": total,
        "truncated": total > count,
        "attachments": matches,
        "hint": if count == 0 {
            "没有找到文件名包含该关键词的附件"
        } else {
            "请使用返回的 note_id 配合 index、href 或 filename 再次调用 export_attachment 导出对应附件。"
        },
    }))
}

fn tool_export_attachment(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let has_note_ref = present(args, "note_id")
        || arg_str(args, "uid")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        || arg_str(args, "title")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
    if !has_note_ref {
        let query = arg_str(args, "query")
            .or_else(|| arg_str(args, "filename"))
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let Some(query) = query else {
            return ToolOutcome::failure(
                "缺少笔记标识：请提供 note_id、uid 或 title；如需在库内查找附件，请提供 query（文件名关键词）",
                json!({}),
            );
        };
        return search_attachments_in_vault(conn, &query);
    }
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let markdown = match note_markdown(conn, node.id) {
        Ok(markdown) => markdown,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let entries = match note_attachment_entries(conn, node.id, &markdown) {
        Ok(entries) => entries,
        Err(error) => return ToolOutcome::failure(error, json!({})),
    };
    let selector_present = present(args, "index")
        || arg_str(args, "href")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
        || arg_str(args, "filename")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
    let query = arg_str(args, "query")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if !selector_present {
        let filtered: Vec<&NoteAttachmentEntry> = entries
            .iter()
            .filter(|entry| match query.as_deref() {
                Some(needle) => {
                    let needle = needle.to_ascii_lowercase();
                    attachment_basename(&entry.row.path)
                        .to_ascii_lowercase()
                        .contains(&needle)
                        || entry.href.to_ascii_lowercase().contains(&needle)
                }
                None => true,
            })
            .collect();
        let list: Vec<Value> = filtered.iter().map(|entry| attachment_entry_json(entry)).collect();
        let count = list.len();
        let hint = if entries.is_empty() {
            "这篇笔记没有附件；可先用 upload_file 上传文件，或提供其他笔记标识。"
        } else if query.is_some() && count == 0 {
            "没有文件名匹配 query 的附件"
        } else {
            "请用 index、href 或 filename 再次调用 export_attachment 导出某个附件。"
        };
        return ToolOutcome::ok(json!({
            "ok": true,
            "note_id": node.id,
            "uid": node.uid,
            "title": node.title,
            "query": query,
            "count": count,
            "total": entries.len(),
            "attachments": list,
            "hint": hint,
        }));
    }
    if entries.is_empty() {
        return ToolOutcome::failure_with_code(
            "no_attachments",
            "这篇笔记中没有附件",
            json!({ "note_id": node.id, "count": 0 }),
        );
    }
    let entry = match select_attachment_entry(&entries, args) {
        Ok(entry) => entry,
        Err(outcome) => return outcome,
    };
    if entry.row.size > MAX_ATTACHMENT_BYTES as i64 {
        return ToolOutcome::failure_with_code(
            "too_large",
            format!(
                "附件过大（{} 字节，上限 {} MB）",
                entry.row.size,
                MAX_ATTACHMENT_BYTES / (1024 * 1024)
            ),
            json!({
                "size_bytes": entry.row.size,
                "limit_bytes": MAX_ATTACHMENT_BYTES,
            }),
        );
    }
    let vault_root = recovery::vault_root_for_db(db_path);
    let bytes = match read_attachment_row_bytes(conn, &vault_root, &entry.row) {
        Ok(bytes) => bytes,
        Err(message) => {
            return ToolOutcome::failure(
                message,
                json!({
                    "href": entry.href,
                    "filename": attachment_basename(&entry.row.path),
                }),
            )
        }
    };
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return ToolOutcome::failure_with_code(
            "too_large",
            format!(
                "附件过大（{} 字节，上限 {} MB）",
                bytes.len(),
                MAX_ATTACHMENT_BYTES / (1024 * 1024)
            ),
            json!({
                "size_bytes": bytes.len(),
                "limit_bytes": MAX_ATTACHMENT_BYTES,
            }),
        );
    }
    let mime = attachment_mime(&entry.row);
    let kind = AttachmentKind::from_mime(mime.as_deref()).as_str();
    let filename = sanitize_export_filename(&attachment_basename(&entry.row.path), mime.as_deref());
    let hash = core_attach::content_hash(&bytes);
    let key: String = hash.chars().filter(|ch| ch.is_ascii_alphanumeric()).take(16).collect();
    let key = if key.is_empty() { "misc".to_string() } else { key };
    let dir = std::env::temp_dir().join("znotes-mcp-attachments").join(&key);
    if let Err(error) = std::fs::create_dir_all(&dir) {
        return ToolOutcome::failure(
            format!("无法创建临时导出目录：{error}"),
            json!({ "dir": dir.to_string_lossy() }),
        );
    }
    let path = dir.join(&filename);
    if let Err(error) = std::fs::write(&path, &bytes) {
        return ToolOutcome::failure(
            format!("无法写入临时导出文件：{error}"),
            json!({ "path": path.to_string_lossy() }),
        );
    }
    let mut payload = json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "filename": filename,
        "mime": mime,
        "size_bytes": bytes.len(),
        "kind": kind,
        "note_id": node.id,
        "uid": node.uid,
        "note_uid": node.uid,
        "title": node.title,
        "href": entry.href,
        "index": entry.index,
        "total": entries.len(),
        "attachment_id": entry.row.id,
        "hint": "附件已导出为本地文件，请直接用你的文件工具打开或读取 path 指向的文件。",
    });
    if kind == "image" {
        if let Some((width, height)) = image_dimensions(&bytes) {
            payload["width"] = json!(width);
            payload["height"] = json!(height);
        }
    }
    ToolOutcome::ok(payload)
}

fn escape_md_label(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' | '[' | ']' => {
                out.push('\\');
                out.push(ch);
            }
            '\n' | '\r' => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

fn escape_md_title(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' | '"' => {
                out.push('\\');
                out.push(ch);
            }
            '\n' | '\r' => out.push(' '),
            other => out.push(other),
        }
    }
    out
}

fn render_md_destination(href: &str) -> String {
    if href.contains('<') || href.contains('>') {
        return href.to_string();
    }
    let mut depth: i32 = 0;
    let mut unbalanced = false;
    for ch in href.chars() {
        if ch == '(' {
            depth += 1;
        } else if ch == ')' {
            depth -= 1;
            if depth < 0 {
                unbalanced = true;
                break;
            }
        }
    }
    if href.chars().any(char::is_whitespace) || unbalanced || depth != 0 {
        format!("<{href}>")
    } else {
        href.to_string()
    }
}

fn render_attachment_markdown(
    file_name: &str,
    href: &str,
    mime: Option<&str>,
    caption: Option<&str>,
    kind: &str,
) -> String {
    let destination = render_md_destination(href);
    if kind == "image" {
        // Image alt text carries the caption; the label defaults to the stored name.
        let alt = caption.unwrap_or(file_name);
        return format!("![{}]({destination})", escape_md_label(alt));
    }
    // Non-image cards are recognised in the editor only when the link label is
    // the stored file name (or the same name without the content-hash suffix).
    let escaped_label = escape_md_label(file_name);
    let title = caption
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| mime.map(str::trim).filter(|value| !value.is_empty()));
    match title {
        Some(title) => format!(
            "[{escaped_label}]({destination} \"{}\")",
            escape_md_title(title)
        ),
        None => format!("[{escaped_label}]({destination})"),
    }
}

fn upload_file_name(args: &Value, source: &Path) -> Result<String, String> {
    if let Some(raw) = arg_str(args, "filename") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            if trimmed.contains(['/', '\\']) || trimmed.chars().any(char::is_control) {
                return Err("filename 不能包含路径分隔符或控制字符".to_string());
            }
            if trimmed == "." || trimmed == ".." || trimmed.chars().count() > 200 {
                return Err("filename 不是有效的文件名".to_string());
            }
            return Ok(trimmed.to_string());
        }
    }
    source
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
        .filter(|name| !name.trim().is_empty() && name != "." && name != "..")
        .ok_or_else(|| "无法从 source_path 得到有效文件名，请提供 filename".to_string())
}

/// Reject uploads of Z-Notes' own configuration / database files.
fn ensure_safe_upload_source(canonical_source: &Path, vault_root: &Path) -> Result<(), String> {
    let components: Vec<String> = canonical_source
        .components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect();
    if components
        .iter()
        .any(|name| matches!(name.as_str(), ".znotes" | ".git" | ".ssh"))
    {
        return Err(
            "不能上传笔记库内部或隐藏配置目录（.znotes / .git / .ssh）中的文件".to_string(),
        );
    }
    let canonical_vault =
        std::fs::canonicalize(vault_root).unwrap_or_else(|_| vault_root.to_path_buf());
    if canonical_source.starts_with(&canonical_vault) {
        let ext = canonical_source
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            ext.as_str(),
            "db" | "sqlite" | "sqlite3" | "db-wal" | "db-shm" | "sqlite-wal" | "sqlite-shm"
        ) {
            return Err("不能上传笔记库数据库文件".to_string());
        }
    }
    let name = canonical_source
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        name.as_str(),
        "index.db" | "mcp.json" | "preferences.json" | "auth.json" | "vault-sync.json"
    ) {
        return Err("不能上传 Z-Notes 内部配置文件".to_string());
    }
    Ok(())
}

fn tool_upload_file(conn: &Connection, db_path: &str, args: &Value) -> ToolOutcome {
    let node = match resolve_note(conn, args) {
        Ok(node) => node,
        Err(error) => return resolve_failure(error),
    };
    let raw_source = arg_str(args, "source_path")
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    if raw_source.is_empty() {
        return ToolOutcome::failure(
            "缺少 source_path：请提供本机磁盘上要导入的文件路径",
            json!({}),
        );
    }
    let source = PathBuf::from(&raw_source);
    let canonical = match std::fs::canonicalize(&source) {
        Ok(path) => path,
        Err(error) => {
            return ToolOutcome::failure(
                format!("无法访问文件 source_path：{error}"),
                json!({ "source_path": raw_source }),
            )
        }
    };
    let metadata = match std::fs::metadata(&canonical) {
        Ok(metadata) => metadata,
        Err(error) => {
            return ToolOutcome::failure(
                format!("无法读取文件信息：{error}"),
                json!({ "source_path": raw_source }),
            )
        }
    };
    if !metadata.is_file() {
        return ToolOutcome::failure(
            "source_path 不是文件（目录或其他类型无法上传）",
            json!({ "source_path": raw_source }),
        );
    }
    if metadata.len() > MAX_ATTACHMENT_BYTES {
        return ToolOutcome::failure_with_code(
            "too_large",
            format!(
                "文件过大（{} 字节，上限 {} MB）",
                metadata.len(),
                MAX_ATTACHMENT_BYTES / (1024 * 1024)
            ),
            json!({
                "size_bytes": metadata.len(),
                "limit_bytes": MAX_ATTACHMENT_BYTES,
            }),
        );
    }
    let vault_root = recovery::vault_root_for_db(db_path);
    if let Err(message) = ensure_safe_upload_source(&canonical, &vault_root) {
        return ToolOutcome::failure_with_code(
            "forbidden_path",
            message,
            json!({ "source_path": raw_source }),
        );
    }
    let file_name = match upload_file_name(args, &canonical) {
        Ok(name) => name,
        Err(message) => return ToolOutcome::failure(message, json!({})),
    };
    let bytes = match std::fs::read(&canonical) {
        Ok(bytes) => bytes,
        Err(error) => {
            return ToolOutcome::failure(format!("读取文件失败：{error}"), json!({}))
        }
    };
    if bytes.len() as u64 > MAX_ATTACHMENT_BYTES {
        return ToolOutcome::failure_with_code(
            "too_large",
            format!(
                "文件过大（{} 字节，上限 {} MB）",
                bytes.len(),
                MAX_ATTACHMENT_BYTES / (1024 * 1024)
            ),
            json!({
                "size_bytes": bytes.len(),
                "limit_bytes": MAX_ATTACHMENT_BYTES,
            }),
        );
    }
    let notes_dir = crate::commands::attachments::notes_dir(&vault_root);
    let note_dir = match core_attach::note_directory(conn, node.id, &notes_dir) {
        Ok(dir) => dir,
        Err(error) => {
            return ToolOutcome::failure(format!("无法解析笔记目录：{error}"), json!({}))
        }
    };
    let imported = match core_attach::import_attachment(
        conn,
        &vault_root,
        node.id,
        &note_dir,
        &file_name,
        &bytes,
    ) {
        Ok(imported) => imported,
        Err(error) => {
            return ToolOutcome::failure(format!("导入附件失败：{error}"), json!({}))
        }
    };
    let mime = imported
        .attachment
        .mime
        .clone()
        .or_else(|| mime_for_file_name(&imported.filename).map(str::to_string));
    let kind = imported.kind.as_str();
    let caption = arg_str(args, "caption")
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let attachment_md = render_attachment_markdown(
        &imported.filename,
        &imported.href,
        mime.as_deref(),
        caption.as_deref(),
        kind,
    );
    let existing = match note_markdown(conn, node.id) {
        Ok(markdown) => markdown,
        Err(error) => {
            return ToolOutcome::failure(
                format!(
                    "附件已导入（{}），但读取笔记正文失败：{error}",
                    imported.href
                ),
                json!({ "href": imported.href, "filename": imported.filename }),
            )
        }
    };
    let new_markdown = if existing.trim().is_empty() {
        attachment_md.clone()
    } else {
        format!("{}\n\n{}", existing.trim_end(), attachment_md)
    };
    if let Err(error) = recovery::save_note_body(conn, node.id, &new_markdown, None) {
        return ToolOutcome::failure(
            format!(
                "附件已导入（{}），但写入笔记正文失败：{error}",
                imported.href
            ),
            json!({ "href": imported.href, "filename": imported.filename }),
        );
    }
    let updated = match tree::get_node(conn, node.id) {
        Ok(node) => node,
        Err(error) => return ToolOutcome::failure(error.to_string(), json!({})),
    };
    ToolOutcome::ok(json!({
        "ok": true,
        "note_id": updated.id,
        "uid": updated.uid,
        "title": updated.title,
        "updated_at": updated.updated_at,
        "attachment_id": imported.attachment.id,
        "href": imported.href,
        "filename": imported.filename,
        "mime": mime,
        "size_bytes": imported.attachment.size,
        "kind": kind,
        "deduplicated": imported.deduplicated,
        "markdown": attachment_md,
        "hint": "文件已导入笔记库并附加到笔记正文末尾，可调用 read_note 查看。",
    }))
    .mutated(updated.id, updated.uid)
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
            "MCP 通道当前为只读模式，不能创建、修改或删除笔记、文件夹、标签（可在 Z-Notes 设置 → MCP 通道改为可读写）",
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
        "export_attachment" => tool_export_attachment(&conn, db_path, args),
        "list_tags" => tool_list_tags(&conn, db_path),
        "list_trash" => tool_list_trash(db_path, args),
        "create_note" => tool_create_note(&conn, args),
        "create_folder" => tool_create_folder(&conn, args),
        "rename_folder" => tool_rename_folder(&conn, args),
        "move_folder" => tool_move_folder(&conn, args),
        "delete_folder" => tool_delete_folder(&conn, db_path, args),
        "update_note" => tool_update_note(&conn, args),
        "rename_note" => tool_rename_note(&conn, args),
        "move_note" => tool_move_note(&conn, args),
        "trash_note" => tool_trash_note(&conn, db_path, args),
        "restore_note" => tool_restore_note(&conn, db_path, args),
        "batch_move" => tool_batch_move(&conn, args),
        "batch_delete" => tool_batch_delete(&conn, db_path, args),
        "add_tag" => tool_add_tag(&conn, db_path, args),
        "remove_tag" => tool_remove_tag(&conn, args),
        "batch_add_tags" => tool_batch_add_tags(&conn, db_path, args),
        "batch_remove_tags" => tool_batch_remove_tags(&conn, args),
        "rename_tag" => tool_rename_tag(&conn, db_path, args),
        "merge_tag" => tool_merge_tag(&conn, db_path, args),
        "upload_file" => tool_upload_file(&conn, db_path, args),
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
        assert!(is_known_tool("create_folder"));
        assert!(is_mutating_tool("create_folder"));
        assert!(is_known_tool("list_trash"));
        assert!(!is_mutating_tool("list_trash"));
        for name in [
            "rename_folder",
            "move_folder",
            "delete_folder",
            "trash_note",
            "restore_note",
            "batch_move",
            "batch_delete",
            "batch_add_tags",
            "batch_remove_tags",
            "rename_tag",
            "merge_tag",
        ] {
            assert!(is_known_tool(name), "{name}");
            assert!(is_mutating_tool(name), "{name}");
        }
        assert_eq!(TOOL_NAMES.len(), 28);
        assert_eq!(MUTATING_TOOLS.len(), 19);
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
        assert!(previews.iter().any(|preview| preview.name == "create_folder" && !preview.read_only));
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

        // Create a subfolder through the create_folder tool.
        let created_folder = vault.call("create_folder", json!({ "title": "项目" }));
        assert!(created_folder.ok, "{:?}", created_folder.payload);
        let sub_id = created_folder.payload["folder"]["id"].as_i64().unwrap();

        let moved = vault.call(
            "move_note",
            json!({ "note_id": note_id, "folder_path": "项目" }),
        );
        assert!(moved.ok, "{:?}", moved.payload);
        assert_eq!(moved.payload["folder_id"].as_i64(), Some(sub_id));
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
    fn create_folder_creates_root_and_nested_folders() {
        let vault = TestVault::new("create-folder");

        // Root-level folder (no parent).
        let root = vault.call("create_folder", json!({ "title": "  项目  " }));
        assert!(root.ok, "{:?}", root.payload);
        assert!(root.mutated);
        assert_eq!(root.payload["title"], "项目");
        assert_eq!(root.payload["folder"]["title"], "项目");
        assert_eq!(root.payload["folder"]["node_type"], "folder");
        assert_eq!(root.payload["folder"]["parent_id"], Value::Null);
        assert_eq!(root.payload["folder"]["path"], "项目");
        assert_eq!(root.payload["folder"]["parent_path"], "");
        assert_eq!(root.note_ids, vec![root.payload["folder"]["id"].as_i64().unwrap()]);
        assert_eq!(root.note_uids.len(), 1);
        let root_id = root.payload["folder"]["id"].as_i64().unwrap();
        let root_uid = root.payload["folder"]["uid"].as_str().unwrap().to_string();

        // Nested folder by parent_id.
        let child = vault.call(
            "create_folder",
            json!({ "title": "子目录", "parent_id": root_id }),
        );
        assert!(child.ok, "{:?}", child.payload);
        assert!(child.mutated);
        assert_eq!(child.payload["folder"]["parent_id"].as_i64(), Some(root_id));
        assert_eq!(child.payload["folder"]["path"], "项目 / 子目录");
        assert_eq!(child.payload["folder"]["parent_path"], "项目");
        let child_id = child.payload["folder"]["id"].as_i64().unwrap();

        // Nested folder by parent_uid.
        let by_uid = vault.call(
            "create_folder",
            json!({ "title": "按 UID", "parent_uid": root_uid }),
        );
        assert!(by_uid.ok, "{:?}", by_uid.payload);
        assert_eq!(by_uid.payload["folder"]["parent_id"].as_i64(), Some(root_id));
        assert_eq!(by_uid.payload["folder"]["path"], "项目 / 按 UID");

        // Nested folder by parent_path (with spaces around the slash).
        let by_path = vault.call(
            "create_folder",
            json!({ "title": "按路径", "parent_path": "项目 / 子目录" }),
        );
        assert!(by_path.ok, "{:?}", by_path.payload);
        assert_eq!(by_path.payload["folder"]["parent_id"].as_i64(), Some(child_id));
        assert_eq!(by_path.payload["folder"]["path"], "项目 / 子目录 / 按路径");

        // Explicit root via parent_path.
        let explicit_root = vault.call(
            "create_folder",
            json!({ "title": "顶级二", "parent_path": "主目录" }),
        );
        assert!(explicit_root.ok, "{:?}", explicit_root.payload);
        assert_eq!(explicit_root.payload["folder"]["parent_id"], Value::Null);

        // Duplicate names are allowed, matching the UI/core behavior.
        let duplicate = vault.call("create_folder", json!({ "title": "项目" }));
        assert!(duplicate.ok, "{:?}", duplicate.payload);

        // Visible in list_folders and get_tree.
        let folders = vault.call("list_folders", json!({}));
        assert!(folders.ok);
        let listed = folders.payload["folders"].as_array().unwrap();
        assert!(listed.iter().any(|folder| folder["uid"] == root_uid.as_str()
            && folder["path"] == "项目"
            && folder["parent_id"].is_null()));
        assert!(listed.iter().any(|folder| folder["id"].as_i64() == Some(child_id)
            && folder["path"] == "项目 / 子目录"));
        let tree = vault.call("get_tree", json!({}));
        let nodes = tree.payload["nodes"].as_array().unwrap();
        assert!(nodes.iter().any(|node| node["uid"] == root_uid.as_str()
            && node["node_type"] == "folder"));
        assert!(nodes.iter().any(|node| node["id"].as_i64() == Some(child_id)
            && node["parent_id"].as_i64() == Some(root_id)
            && node["depth"] == 1
            && node["folder_path"] == "项目"));

        // A note cannot be a parent folder.
        let note = vault.call("create_note", json!({ "title": "笔记", "content": "正文" }));
        let note_id = note.payload["id"].as_i64().unwrap();
        let note_uid = note.payload["uid"].as_str().unwrap().to_string();
        let note_parent = vault.call(
            "create_folder",
            json!({ "title": "不行", "parent_id": note_id }),
        );
        assert!(!note_parent.ok);
        assert!(note_parent.payload["error"].as_str().unwrap().contains("不是文件夹"));
        assert!(!note_parent.mutated);
        let note_parent_uid = vault.call(
            "create_folder",
            json!({ "title": "不行", "parent_uid": note_uid }),
        );
        assert!(!note_parent_uid.ok);
        assert!(note_parent_uid.payload["error"].as_str().unwrap().contains("不是文件夹"));

        // Missing parents are rejected.
        let missing_id = vault.call(
            "create_folder",
            json!({ "title": "不行", "parent_id": 99999 }),
        );
        assert!(!missing_id.ok);
        assert!(missing_id.payload["error"].as_str().unwrap().contains("未找到文件夹"));
        let missing_uid = vault.call(
            "create_folder",
            json!({ "title": "不行", "parent_uid": "no-such-uid" }),
        );
        assert!(!missing_uid.ok);
        assert!(missing_uid.payload["error"].as_str().unwrap().contains("未找到"));
        let missing_path = vault.call(
            "create_folder",
            json!({ "title": "不行", "parent_path": "不存在 / 目录" }),
        );
        assert!(!missing_path.ok);
        assert!(missing_path.payload["error"].as_str().unwrap().contains("未找到文件夹"));

        // Empty and oversized titles are rejected.
        let empty = vault.call("create_folder", json!({ "title": "   " }));
        assert!(!empty.ok);
        assert!(empty.payload["error"].as_str().unwrap().contains("不能为空"));
        let too_long = vault.call(
            "create_folder",
            json!({ "title": "长".repeat(MAX_FOLDER_TITLE_CHARS + 1) }),
        );
        assert!(!too_long.ok);
        assert!(too_long.payload["error"].as_str().unwrap().contains("过长"));
        let at_limit = vault.call(
            "create_folder",
            json!({ "title": "长".repeat(MAX_FOLDER_TITLE_CHARS) }),
        );
        assert!(at_limit.ok, "{:?}", at_limit.payload);

        // Read-only mode rejects create_folder and does not write.
        let before = vault.call("list_folders", json!({})).payload["count"].as_u64().unwrap();
        let rejected = vault.call_readonly("create_folder", json!({ "title": "只读目录" }));
        assert!(!rejected.ok);
        assert_eq!(rejected.payload["code"], "read_only");
        assert!(!rejected.mutated);
        let after = vault.call("list_folders", json!({})).payload["count"].as_u64().unwrap();
        assert_eq!(before, after);
        assert!(!vault.call("list_folders", json!({})).payload["folders"]
            .as_array()
            .unwrap()
            .iter()
            .any(|folder| folder["title"] == "只读目录"));
    }

    #[test]
    fn folders_can_be_renamed_moved_and_deleted_with_subtree() {
        let vault = TestVault::new("folder-ops");
        let a = vault.call("create_folder", json!({ "title": "A" }));
        let a_id = a.payload["id"].as_i64().unwrap();
        let a_uid = a.payload["uid"].as_str().unwrap().to_string();
        let b = vault.call("create_folder", json!({ "title": "B" }));
        let b_id = b.payload["id"].as_i64().unwrap();
        let child = vault.call(
            "create_folder",
            json!({ "title": "child", "parent_id": a_id }),
        );
        let child_id = child.payload["id"].as_i64().unwrap();
        let child_uid = child.payload["uid"].as_str().unwrap().to_string();
        let note = vault.call(
            "create_note",
            json!({ "title": "内含笔记", "content": "正文", "folder_id": child_id }),
        );
        let note_id = note.payload["id"].as_i64().unwrap();

        // Rename by id, uid and path.
        let renamed = vault.call("rename_folder", json!({ "folder_id": a_id, "title": "A2" }));
        assert!(renamed.ok, "{:?}", renamed.payload);
        assert!(renamed.mutated);
        assert_eq!(renamed.payload["title"], "A2");
        assert_eq!(renamed.payload["folder"]["path"], "A2");
        assert_eq!(renamed.payload["folder"]["parent_id"], Value::Null);
        assert_eq!(renamed.note_ids, vec![a_id]);
        let renamed_uid = vault.call("rename_folder", json!({ "folder_uid": a_uid, "title": "A3" }));
        assert!(renamed_uid.ok, "{:?}", renamed_uid.payload);
        assert_eq!(renamed_uid.payload["folder"]["path"], "A3");
        let renamed_path = vault.call("rename_folder", json!({ "folder_path": "A3", "title": "A4" }));
        assert!(renamed_path.ok, "{:?}", renamed_path.payload);
        assert_eq!(renamed_path.payload["folder"]["path"], "A4");

        let note_target = vault.call("rename_folder", json!({ "folder_id": note_id, "title": "x" }));
        assert!(!note_target.ok);
        assert!(note_target.payload["error"].as_str().unwrap().contains("不是文件夹"));
        let empty_title = vault.call("rename_folder", json!({ "folder_id": a_id, "title": "  " }));
        assert!(!empty_title.ok);
        let missing_ref = vault.call("rename_folder", json!({ "title": "x" }));
        assert!(!missing_ref.ok);
        let root_ref = vault.call("rename_folder", json!({ "folder_path": "主目录", "title": "x" }));
        assert!(!root_ref.ok);

        // Move child under B, back under A4 by uid, to root, then by parent_path.
        let moved = vault.call(
            "move_folder",
            json!({ "folder_id": child_id, "target_folder_id": b_id }),
        );
        assert!(moved.ok, "{:?}", moved.payload);
        assert!(moved.mutated);
        assert_eq!(moved.payload["folder"]["parent_id"].as_i64(), Some(b_id));
        assert_eq!(moved.payload["folder"]["path"], "B / child");
        assert_eq!(moved.payload["folder"]["parent_path"], "B");

        let moved_back = vault.call(
            "move_folder",
            json!({ "folder_uid": child_uid, "target_folder_uid": a_uid }),
        );
        assert!(moved_back.ok, "{:?}", moved_back.payload);
        assert_eq!(moved_back.payload["folder"]["path"], "A4 / child");

        let to_root = vault.call("move_folder", json!({ "folder_id": child_id }));
        assert!(to_root.ok, "{:?}", to_root.payload);
        assert_eq!(to_root.payload["folder"]["parent_id"], Value::Null);
        assert_eq!(to_root.payload["folder"]["path"], "child");

        let by_parent_path = vault.call(
            "move_folder",
            json!({ "folder_id": child_id, "parent_path": "A4" }),
        );
        assert!(by_parent_path.ok, "{:?}", by_parent_path.payload);
        assert_eq!(by_parent_path.payload["folder"]["path"], "A4 / child");

        let into_self = vault.call(
            "move_folder",
            json!({ "folder_id": a_id, "target_folder_id": a_id }),
        );
        assert!(!into_self.ok);
        assert!(into_self.payload["error"].as_str().unwrap().contains("自身"));
        let into_descendant = vault.call(
            "move_folder",
            json!({ "folder_id": a_id, "target_folder_id": child_id }),
        );
        assert!(!into_descendant.ok);
        assert!(into_descendant.payload["error"].as_str().unwrap().contains("子文件夹"));
        let note_dest = vault.call(
            "move_folder",
            json!({ "folder_id": child_id, "target_folder_id": note_id }),
        );
        assert!(!note_dest.ok);
        assert!(note_dest.payload["error"].as_str().unwrap().contains("不是文件夹"));
        let missing_dest = vault.call(
            "move_folder",
            json!({ "folder_id": child_id, "target_folder_id": 99999 }),
        );
        assert!(!missing_dest.ok);
        assert!(missing_dest.payload["error"].as_str().unwrap().contains("未找到文件夹"));
        let missing_path = vault.call(
            "move_folder",
            json!({ "folder_id": child_id, "target_folder_path": "不存在" }),
        );
        assert!(!missing_path.ok);
        let missing_source = vault.call("move_folder", json!({}));
        assert!(!missing_source.ok);

        // Delete the folder and its subtree into the trash (soft delete).
        let deleted = vault.call("delete_folder", json!({ "folder_path": "A4" }));
        assert!(deleted.ok, "{:?}", deleted.payload);
        assert!(deleted.mutated);
        assert_eq!(deleted.payload["uid"], a_uid.as_str());
        assert_eq!(deleted.payload["node_count"], 3);
        assert_eq!(deleted.payload["block_count"], 1);
        assert_eq!(deleted.payload["trashed_uids"].as_array().unwrap().len(), 3);
        assert_eq!(deleted.note_ids.len(), 3);
        assert_eq!(deleted.note_uids.len(), 3);
        assert_eq!(deleted.removed_uids.len(), 3);
        assert!(deleted.note_uids.contains(&a_uid));

        let tree = vault.call("get_tree", json!({}));
        let nodes = tree.payload["nodes"].as_array().unwrap();
        assert!(!nodes.iter().any(|node| node["id"].as_i64() == Some(a_id)
            || node["id"].as_i64() == Some(child_id)
            || node["id"].as_i64() == Some(note_id)));

        let trash = vault.call("list_trash", json!({ "node_type": "folder" }));
        assert!(trash.ok);
        assert_eq!(trash.payload["count"], 1);
        assert_eq!(trash.payload["entries"][0]["uid"], a_uid.as_str());
        assert_eq!(trash.payload["entries"][0]["title"], "A4");
        assert_eq!(trash.payload["entries"][0]["node_type"], "folder");
        assert_eq!(trash.payload["entries"][0]["node_count"], 3);
        assert!(trash.payload["entries"][0]["deleted_at"].as_str().is_some());

        let restored = vault.call("restore_note", json!({ "uid": a_uid }));
        assert!(restored.ok, "{:?}", restored.payload);
        assert!(restored.mutated);
        assert_eq!(restored.payload["id"].as_i64(), Some(a_id));
        assert_eq!(restored.payload["node_type"], "folder");
        assert_eq!(restored.payload["path"], "A4");
        let tree = vault.call("get_tree", json!({}));
        let nodes = tree.payload["nodes"].as_array().unwrap();
        assert!(nodes.iter().any(|node| node["id"].as_i64() == Some(note_id)
            && node["folder_path"] == "A4 / child"));
        assert_eq!(vault.call("list_trash", json!({})).payload["count"], 0);

        let deleted_note_as_folder = vault.call("delete_folder", json!({ "folder_id": note_id }));
        assert!(!deleted_note_as_folder.ok);
        assert!(deleted_note_as_folder.payload["error"]
            .as_str()
            .unwrap()
            .contains("不是文件夹"));
    }

    #[test]
    fn trash_note_and_restore_note_round_trip() {
        let vault = TestVault::new("trash-note");
        let created = vault.call("create_note", json!({ "title": "要删除", "content": "内容" }));
        let note_id = created.payload["id"].as_i64().unwrap();
        let uid = created.payload["uid"].as_str().unwrap().to_string();

        let trashed = vault.call("trash_note", json!({ "note_id": note_id }));
        assert!(trashed.ok, "{:?}", trashed.payload);
        assert!(trashed.mutated);
        assert_eq!(trashed.payload["uid"], uid.as_str());
        assert_eq!(trashed.payload["note_id"].as_i64(), Some(note_id));
        assert_eq!(trashed.payload["original_path"], "默认 / 要删除");
        assert!(trashed.payload["deleted_at"].as_str().is_some());
        assert_eq!(trashed.removed_uids, vec![uid.clone()]);

        let tree = vault.call("get_tree", json!({}));
        assert!(!tree.payload["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|node| node["id"].as_i64() == Some(note_id)));

        let notes = vault.call("list_trash", json!({ "node_type": "note" }));
        assert!(notes.ok);
        assert_eq!(notes.payload["count"], 1);
        assert_eq!(notes.payload["entries"][0]["uid"], uid.as_str());
        assert_eq!(notes.payload["entries"][0]["node_id"].as_i64(), Some(note_id));
        assert_eq!(notes.payload["entries"][0]["title"], "要删除");
        assert_eq!(notes.payload["entries"][0]["original_path"], "默认 / 要删除");
        assert!(notes.payload["entries"][0]["original_parent_id"].as_i64().is_some());
        let folders = vault.call("list_trash", json!({ "node_type": "folder" }));
        assert_eq!(folders.payload["count"], 0);
        let bad_type = vault.call("list_trash", json!({ "node_type": "weird" }));
        assert!(!bad_type.ok);
        let readonly_list = vault.call_readonly("list_trash", json!({}));
        assert!(readonly_list.ok);
        assert_eq!(readonly_list.payload["count"], 1);

        let again = vault.call("trash_note", json!({ "note_id": note_id }));
        assert!(!again.ok);
        let missing_ref = vault.call("trash_note", json!({}));
        assert!(!missing_ref.ok);

        let restored = vault.call("restore_note", json!({ "uid": uid }));
        assert!(restored.ok, "{:?}", restored.payload);
        assert!(restored.mutated);
        assert_eq!(restored.payload["id"].as_i64(), Some(note_id));
        assert_eq!(restored.payload["uid"], uid.as_str());
        assert_eq!(restored.payload["node_type"], "note");
        assert_eq!(restored.payload["folder_path"], "默认");
        assert_eq!(restored.payload["path"], "默认 / 要删除");
        assert_eq!(restored.payload["restored"], true);
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(read.ok);
        assert_eq!(read.payload["markdown"], "内容");
        assert_eq!(vault.call("list_trash", json!({})).payload["count"], 0);

        let missing_uid = vault.call("restore_note", json!({ "uid": "no-such-entry" }));
        assert!(!missing_uid.ok);
        assert!(missing_uid.payload["error"]
            .as_str()
            .unwrap()
            .contains("回收站中没有"));
        let empty_uid = vault.call("restore_note", json!({}));
        assert!(!empty_uid.ok);
    }

    #[test]
    fn batch_move_is_atomic_and_moves_notes_and_folders() {
        let vault = TestVault::new("batch-move");
        let target = vault.call("create_folder", json!({ "title": "目标" }));
        let target_id = target.payload["id"].as_i64().unwrap();
        let target_uid = target.payload["uid"].as_str().unwrap().to_string();
        let n1 = vault.call("create_note", json!({ "title": "一", "content": "a" }));
        let n1_id = n1.payload["id"].as_i64().unwrap();
        let n1_uid = n1.payload["uid"].as_str().unwrap().to_string();
        let n2 = vault.call("create_note", json!({ "title": "二", "content": "b" }));
        let n2_id = n2.payload["id"].as_i64().unwrap();
        let sub = vault.call("create_folder", json!({ "title": "子" }));
        let sub_id = sub.payload["id"].as_i64().unwrap();
        let child = vault.call(
            "create_folder",
            json!({ "title": "孙", "parent_id": sub_id }),
        );
        let child_id = child.payload["id"].as_i64().unwrap();

        // Mixed items deduplicate the same note (id + uid) -> one move.
        let moved = vault.call(
            "batch_move",
            json!({ "items": [n1_id, n1_uid], "folder_uid": target_uid }),
        );
        assert!(moved.ok, "{:?}", moved.payload);
        assert!(moved.mutated);
        assert_eq!(moved.payload["count"], 1);
        assert_eq!(moved.payload["atomic"], true);
        assert_eq!(moved.payload["folder_id"].as_i64(), Some(target_id));
        assert_eq!(moved.payload["folder_path"], "目标");
        assert_eq!(moved.payload["moved"][0]["id"].as_i64(), Some(n1_id));
        assert_eq!(moved.payload["moved"][0]["folder_path"], "目标");
        assert_eq!(moved.note_ids, vec![n1_id]);

        // Moving a folder into its own descendant fails and rolls back the
        // earlier move in the same batch.
        let rolled = vault.call(
            "batch_move",
            json!({ "items": [n1_id, sub_id], "folder_id": child_id }),
        );
        assert!(!rolled.ok);
        assert_eq!(rolled.payload["rolled_back"], true);
        assert_eq!(rolled.payload["failed_item"], 2);
        assert!(rolled.payload["error"].as_str().unwrap().contains("子文件夹"));
        let in_target = vault.call("list_notes", json!({ "folder_id": target_id }));
        assert_eq!(in_target.payload["count"], 1);
        assert_eq!(in_target.payload["notes"][0]["id"].as_i64(), Some(n1_id));
        let in_child = vault.call("list_notes", json!({ "folder_id": child_id }));
        assert_eq!(in_child.payload["count"], 0);
        let tree = vault.call("get_tree", json!({}));
        assert!(tree.payload["nodes"].as_array().unwrap().iter().any(|node| {
            node["id"].as_i64() == Some(sub_id) && node["parent_id"].is_null()
        }));

        // Validation errors.
        let missing_target = vault.call("batch_move", json!({ "node_ids": [n2_id] }));
        assert!(!missing_target.ok);
        assert!(missing_target.payload["error"].as_str().unwrap().contains("缺少目标文件夹"));
        let empty_items = vault.call("batch_move", json!({ "folder_id": target_id }));
        assert!(!empty_items.ok);
        let unknown_id = vault.call(
            "batch_move",
            json!({ "items": [99999], "folder_id": target_id }),
        );
        assert!(!unknown_id.ok);
        let note_dest = vault.call(
            "batch_move",
            json!({ "node_ids": [n2_id], "folder_id": n2_id }),
        );
        assert!(!note_dest.ok);
        assert!(note_dest.payload["error"].as_str().unwrap().contains("不是文件夹"));
        let bad_items = vault.call(
            "batch_move",
            json!({ "items": [true], "folder_id": target_id }),
        );
        assert!(!bad_items.ok);

        // Move a folder and a note together.
        let together = vault.call(
            "batch_move",
            json!({ "items": [sub_id, n2_id], "folder_path": "目标" }),
        );
        assert!(together.ok, "{:?}", together.payload);
        assert_eq!(together.payload["count"], 2);
        assert_eq!(together.note_ids.len(), 2);
        let tree = vault.call("get_tree", json!({}));
        let nodes = tree.payload["nodes"].as_array().unwrap();
        assert!(nodes.iter().any(|node| node["id"].as_i64() == Some(sub_id)
            && node["parent_id"].as_i64() == Some(target_id)));
        assert!(nodes.iter().any(|node| node["id"].as_i64() == Some(child_id)
            && node["folder_path"] == "目标 / 子"));
        assert!(nodes.iter().any(|node| node["id"].as_i64() == Some(n2_id)
            && node["folder_path"] == "目标"));
    }

    #[test]
    fn batch_tag_tools_and_tag_rename_merge_work() {
        let vault = TestVault::new("tags-batch");
        let n1 = vault.call("create_note", json!({ "title": "甲", "content": "1" }));
        let n1_id = n1.payload["id"].as_i64().unwrap();
        let n2 = vault.call("create_note", json!({ "title": "乙", "content": "2" }));
        let n2_id = n2.payload["id"].as_i64().unwrap();
        let n3 = vault.call("create_note", json!({ "title": "丙", "content": "3" }));
        let n3_id = n3.payload["id"].as_i64().unwrap();
        let n3_uid = n3.payload["uid"].as_str().unwrap().to_string();
        let folder = vault.call("create_folder", json!({ "title": "目录" }));
        let folder_id = folder.payload["id"].as_i64().unwrap();

        let added = vault.call(
            "batch_add_tags",
            json!({ "note_ids": [n1_id, n2_id], "tags": ["工作/项目", "待整理"] }),
        );
        assert!(added.ok, "{:?}", added.payload);
        assert!(added.mutated);
        assert_eq!(added.payload["count"], 2);
        assert_eq!(added.payload["atomic"], true);
        assert_eq!(added.payload["results"][0]["note_id"].as_i64(), Some(n1_id));
        let tags: Vec<&str> = added.payload["results"][0]["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert!(tags.contains(&"工作/项目") && tags.contains(&"待整理"));
        assert_eq!(added.note_ids, vec![n1_id, n2_id]);

        // Non-note targets and invalid tag paths are rejected before writing.
        let folder_target = vault.call(
            "batch_add_tags",
            json!({ "node_ids": [folder_id], "tags": ["不应出现"] }),
        );
        assert!(!folder_target.ok);
        assert!(folder_target.payload["error"].as_str().unwrap().contains("不是笔记"));
        let invalid_tag = vault.call(
            "batch_add_tags",
            json!({ "note_ids": [n1_id], "tags": ["a//b"] }),
        );
        assert!(!invalid_tag.ok);
        let no_tags = vault.call("batch_add_tags", json!({ "note_ids": [n1_id] }));
        assert!(!no_tags.ok);
        let no_nodes = vault.call("batch_add_tags", json!({ "tags": ["x"] }));
        assert!(!no_nodes.ok);

        // Single tag via items (uid string).
        let by_uid = vault.call(
            "batch_add_tags",
            json!({ "items": [n3_uid], "tag": "待整理" }),
        );
        assert!(by_uid.ok, "{:?}", by_uid.payload);
        assert_eq!(by_uid.payload["count"], 1);
        assert_eq!(by_uid.payload["results"][0]["tags"][0], "待整理");

        let removed = vault.call(
            "batch_remove_tags",
            json!({ "note_ids": [n1_id, n2_id], "tags": ["待整理"] }),
        );
        assert!(removed.ok, "{:?}", removed.payload);
        assert!(removed.mutated);
        assert_eq!(removed.payload["count"], 2);
        let remaining: Vec<&str> = removed.payload["results"][0]["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert_eq!(remaining, vec!["工作/项目"]);
        let conn = open_db(&vault.db_path).unwrap();
        assert_eq!(core_tags::note_tags(&conn, n3_id).unwrap(), vec!["待整理"]);
        drop(conn);

        // Nested rename: descendants are renamed and note references follow.
        let nested = vault.call(
            "batch_add_tags",
            json!({ "note_ids": [n3_id], "tags": ["工作/项目/子"] }),
        );
        assert!(nested.ok, "{:?}", nested.payload);
        let renamed = vault.call(
            "rename_tag",
            json!({ "old_path": "工作", "new_path": "事业" }),
        );
        assert!(renamed.ok, "{:?}", renamed.payload);
        assert!(renamed.mutated);
        assert_eq!(renamed.payload["old_path"], "工作");
        assert_eq!(renamed.payload["new_path"], "事业");
        assert_eq!(renamed.payload["renamed"].as_array().unwrap().len(), 2);
        assert_eq!(renamed.payload["notes_affected"], 3);
        assert_eq!(renamed.note_ids.len(), 3);
        let conn = open_db(&vault.db_path).unwrap();
        assert_eq!(
            core_tags::note_tags(&conn, n1_id).unwrap(),
            vec!["事业/项目"]
        );
        assert_eq!(
            core_tags::note_tags(&conn, n3_id).unwrap(),
            vec!["待整理", "事业/项目/子"]
        );
        drop(conn);
        let tags_after = vault.call("list_tags", json!({}));
        let paths: Vec<&str> = tags_after.payload["tags"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tag| tag["path"].as_str().unwrap())
            .collect();
        assert!(paths.contains(&"事业/项目"));
        assert!(paths.contains(&"事业/项目/子"));
        assert!(!paths.contains(&"工作/项目"));

        let rename_missing = vault.call(
            "rename_tag",
            json!({ "old_path": "不存在", "new_path": "新名" }),
        );
        assert!(!rename_missing.ok);
        assert!(rename_missing.payload["error"].as_str().unwrap().contains("未找到标签"));
        let rename_empty = vault.call(
            "rename_tag",
            json!({ "old_path": "事业", "new_path": "  " }),
        );
        assert!(!rename_empty.ok);
        let rename_same = vault.call(
            "rename_tag",
            json!({ "old_path": "事业/项目", "new_path": "事业/项目" }),
        );
        assert!(rename_same.ok);
        assert!(!rename_same.mutated);
        assert!(vault
            .call("batch_add_tags", json!({ "note_ids": [n3_id], "tags": ["冲突"] }))
            .ok);
        let collision = vault.call(
            "rename_tag",
            json!({ "old_path": "冲突", "new_path": "待整理" }),
        );
        assert!(!collision.ok);
        assert!(collision.payload["error"].as_str().unwrap().contains("冲突"));

        // Merge several sources into a new target (with dedupe and cleanup).
        assert!(vault
            .call("batch_add_tags", json!({ "note_ids": [n1_id, n2_id], "tags": ["旧A"] }))
            .ok);
        assert!(vault
            .call("batch_add_tags", json!({ "note_ids": [n2_id, n3_id], "tags": ["旧B", "旧A"] }))
            .ok);
        // Give one source a colour; the new target inherits it.
        let tags_path = core_tags::tags_path_for_db(vault.db());
        let mut registry = core_tags::TagRegistry::load(&tags_path).unwrap();
        registry
            .set_color("旧B", Some("#ff0000".to_string()))
            .unwrap();
        registry.save(&tags_path).unwrap();
        let merged = vault.call(
            "merge_tag",
            json!({ "sources": ["旧A", "旧B"], "target": "汇总" }),
        );
        assert!(merged.ok, "{:?}", merged.payload);
        assert!(merged.mutated);
        assert_eq!(merged.payload["target"], "汇总");
        assert_eq!(merged.payload["notes_affected"], 3);
        assert_eq!(merged.payload["merged"][0]["source"], "旧A");
        assert_eq!(merged.payload["merged"][0]["notes"], 3);
        assert_eq!(merged.payload["merged"][1]["source"], "旧B");
        assert_eq!(merged.payload["merged"][1]["notes"], 2);
        let conn = open_db(&vault.db_path).unwrap();
        let n1_tags = core_tags::note_tags(&conn, n1_id).unwrap();
        assert!(n1_tags.contains(&"汇总".to_string()));
        assert!(!n1_tags.iter().any(|tag| tag.starts_with("旧")));
        let n2_tags = core_tags::note_tags(&conn, n2_id).unwrap();
        assert_eq!(n2_tags.iter().filter(|tag| *tag == "汇总").count(), 1);
        assert!(!n2_tags.iter().any(|tag| tag.starts_with("旧")));
        let n3_tags = core_tags::note_tags(&conn, n3_id).unwrap();
        assert!(n3_tags.contains(&"汇总".to_string()));
        assert!(!n3_tags.iter().any(|tag| tag.starts_with("旧")));
        drop(conn);
        let registry = core_tags::TagRegistry::load(&tags_path).unwrap();
        assert!(registry.contains("汇总"));
        assert_eq!(registry.color_of("汇总"), Some("#ff0000"));
        assert!(!registry.contains("旧A"));
        assert!(!registry.contains("旧B"));
        assert!(!registry.contains("旧A/子"));

        let same = vault.call(
            "merge_tag",
            json!({ "sources": ["汇总"], "target": "汇总" }),
        );
        assert!(!same.ok);
        let unknown = vault.call(
            "merge_tag",
            json!({ "sources": ["没有这个标签"], "target": "汇总" }),
        );
        assert!(!unknown.ok);
        assert!(unknown.payload["error"].as_str().unwrap().contains("未找到标签"));
        let no_sources = vault.call("merge_tag", json!({ "target": "汇总" }));
        assert!(!no_sources.ok);
    }

    #[test]
    fn update_note_patches_apply_atomically_with_shared_version() {
        let vault = TestVault::new("patches");
        let created = vault.call(
            "create_note",
            json!({ "title": "补丁", "content": "第一行 foo\n\n第二行 bar\n\n第三行" }),
        );
        let note_id = created.payload["id"].as_i64().unwrap();
        let version = created.payload["updated_at"].as_str().unwrap().to_string();

        let applied = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "expected_updated_at": version,
                "title": "补丁（改）",
                "patches": [
                    { "old_string": "第一行 foo", "new_string": "第一行 baz" },
                    { "old_string": "第二行 bar", "new_string": "第二行 qux" },
                    { "old_string": "第三行", "new_string": "第三行（新）" }
                ]
            }),
        );
        assert!(applied.ok, "{:?}", applied.payload);
        assert!(applied.mutated);
        assert_eq!(applied.payload["action"], "patch");
        assert_eq!(applied.payload["applied"], 3);
        let summaries = applied.payload["patches"].as_array().unwrap();
        assert_eq!(summaries.len(), 3);
        assert_eq!(summaries[0]["index"], 1);
        assert_eq!(summaries[0]["replaced"], 1);
        assert_eq!(summaries[0]["occurrences"], 1);
        assert_eq!(summaries[2]["index"], 3);
        assert_eq!(applied.payload["title"], "补丁（改）");
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        let markdown = read.payload["markdown"].as_str().unwrap();
        assert!(markdown.contains("第一行 baz"));
        assert!(markdown.contains("第二行 qux"));
        assert!(markdown.contains("第三行（新）"));
        assert_ne!(read.payload["updated_at"], version);
        assert_eq!(read.payload["title"], "补丁（改）");

        // Patches chain: the next patch searches the previous patch's result.
        let chained = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "patches": [
                    { "old_string": "第一行 baz", "new_string": "链 A" },
                    { "old_string": "链 A", "new_string": "链 B" }
                ]
            }),
        );
        assert!(chained.ok, "{:?}", chained.payload);
        assert_eq!(chained.payload["applied"], 2);
        let after_chain = vault.call("read_note", json!({ "note_id": note_id }));
        let chained_md = after_chain.payload["markdown"].as_str().unwrap();
        assert!(chained_md.contains("链 B"));
        assert!(!chained_md.contains("链 A"));

        // Failure in the middle patch: nothing is written, title untouched.
        let before_md = chained_md.to_string();
        let before_updated = after_chain.payload["updated_at"].as_str().unwrap().to_string();
        let failed = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "title": "不应改名",
                "patches": [
                    { "old_string": "链 B", "new_string": "链 C" },
                    { "old_string": "不存在的文本", "new_string": "x" },
                    { "old_string": "链 C", "new_string": "链 D" }
                ]
            }),
        );
        assert!(!failed.ok);
        assert!(!failed.mutated);
        assert_eq!(failed.payload["patch_index"], 2);
        assert_eq!(failed.payload["failed_patch"], 2);
        assert_eq!(failed.payload["occurrences"], 0);
        assert!(failed.payload["candidates"].is_array());
        assert!(failed.payload["error"].as_str().unwrap().contains("第 2 个补丁"));
        let after_failure = vault.call("read_note", json!({ "note_id": note_id }));
        assert_eq!(after_failure.payload["markdown"], before_md.as_str());
        assert_eq!(after_failure.payload["updated_at"], before_updated.as_str());
        assert_eq!(after_failure.payload["title"], "补丁（改）");

        // Ambiguous patch reports the patch index and line candidates.
        let ambiguous = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "patches": [
                    { "old_string": "第二行 qux", "new_string": "第二行 v" },
                    { "old_string": "行", "new_string": "x" }
                ]
            }),
        );
        assert!(!ambiguous.ok);
        assert_eq!(ambiguous.payload["patch_index"], 2);
        assert!(ambiguous.payload["occurrences"].as_u64().unwrap() > 1);
        assert!(ambiguous.payload["candidates"].as_array().unwrap().len() > 1);
        let after_ambiguous = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(after_ambiguous.payload["markdown"]
            .as_str()
            .unwrap()
            .contains("第二行 qux"));

        // replace_all works from inside a patch item.
        let replaced_all = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "patches": [
                    { "old_string": "行", "new_string": "列", "replace_all": true }
                ]
            }),
        );
        assert!(replaced_all.ok, "{:?}", replaced_all.payload);
        assert_eq!(replaced_all.payload["patches"][0]["replaced"], 2);
        let after_all = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(after_all.payload["markdown"]
            .as_str()
            .unwrap()
            .contains("第二列"));

        // patches is mutually exclusive with the other modes and non-empty.
        let mixed = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "old_string": "a",
                "new_string": "b",
                "patches": [{ "old_string": "a", "new_string": "b" }]
            }),
        );
        assert!(!mixed.ok);
        assert!(mixed.payload["error"].as_str().unwrap().contains("不能与"));
        let empty_patches = vault.call("update_note", json!({ "note_id": note_id, "patches": [] }));
        assert!(!empty_patches.ok);
        let bad_patch = vault.call(
            "update_note",
            json!({ "note_id": note_id, "patches": [{ "old_string": "x" }] }),
        );
        assert!(!bad_patch.ok);
        let same_patch = vault.call(
            "update_note",
            json!({ "note_id": note_id, "patches": [{ "old_string": "x", "new_string": "x" }] }),
        );
        assert!(!same_patch.ok);

        // Stale expected_updated_at rejects the whole batch.
        let stale = vault.call(
            "update_note",
            json!({
                "note_id": note_id,
                "expected_updated_at": version,
                "patches": [{ "old_string": "第一列", "new_string": "X" }]
            }),
        );
        assert!(!stale.ok);
        assert_eq!(stale.payload["code"], "conflict");
        let final_read = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(final_read.payload["markdown"].as_str().unwrap().contains("第二列"));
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
            ("create_folder", json!({ "title": "新文件夹" })),
            ("rename_folder", json!({ "folder_path": "默认", "title": "改名" })),
            ("move_folder", json!({ "folder_path": "默认" })),
            ("delete_folder", json!({ "folder_path": "默认" })),
            ("update_note", json!({ "note_id": note_id, "mode": "replace", "content": "改" })),
            ("rename_note", json!({ "note_id": note_id, "title": "改名" })),
            ("move_note", json!({ "note_id": note_id, "folder_path": "默认" })),
            ("trash_note", json!({ "note_id": note_id })),
            ("restore_note", json!({ "uid": "missing" })),
            ("batch_move", json!({ "node_ids": [note_id], "folder_path": "默认" })),
            ("batch_delete", json!({ "node_ids": [note_id] })),
            ("add_tag", json!({ "note_id": note_id, "tag": "x" })),
            ("remove_tag", json!({ "note_id": note_id, "tag": "x" })),
            ("batch_add_tags", json!({ "node_ids": [note_id], "tags": ["x"] })),
            ("batch_remove_tags", json!({ "node_ids": [note_id], "tags": ["x"] })),
            ("rename_tag", json!({ "old_path": "x", "new_path": "y" })),
            ("merge_tag", json!({ "sources": ["x"], "target": "y" })),
            ("upload_file", json!({ "note_id": note_id, "source_path": "x" })),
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
        assert!(vault.call_readonly("list_trash", json!({})).ok);
    }

    const TINY_PNG: [u8; 24] = [
        0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', // signature
        0, 0, 0, 13, b'I', b'H', b'D', b'R', // IHDR length + type
        0, 0, 0, 3, // width 3
        0, 0, 0, 4, // height 4
    ];

    fn temp_source_dir(name: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "znotes-mcp-src-{name}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_source(dir: &Path, name: &str, bytes: &[u8]) -> String {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn cleanup_exported(path: &str) {
        let path = PathBuf::from(path);
        let _ = std::fs::remove_file(&path);
        if let Some(parent) = path.parent() {
            let _ = std::fs::remove_dir(parent);
            if let Some(grand) = parent.parent() {
                let _ = std::fs::remove_dir(grand);
            }
        }
    }

    #[test]
    fn upload_then_export_attachments_of_any_kind_from_blobs() {
        let vault = TestVault::new("attachments");
        let created = vault.call("create_note", json!({ "title": "附件笔记", "content": "# 附件" }));
        let note_id = created.payload["id"].as_i64().unwrap();
        let uid = created.payload["uid"].as_str().unwrap().to_string();
        let src = temp_source_dir("export");
        let png = TINY_PNG.to_vec();
        let video = b"FAKE-MP4-VIDEO-BYTES-0123456789".to_vec();
        let pdf = b"%PDF-1.4 fake pdf bytes".to_vec();
        let text = b"plain text attachment".to_vec();
        let png_path = write_source(&src, "photo.png", &png);
        let video_path = write_source(&src, "clip.mp4", &video);
        let pdf_path = write_source(&src, "report.pdf", &pdf);
        let text_path = write_source(&src, "notes.txt", &text);

        let uploaded_png = vault.call(
            "upload_file",
            json!({ "note_id": note_id, "source_path": png_path }),
        );
        assert!(uploaded_png.ok, "{:?}", uploaded_png.payload);
        assert_eq!(uploaded_png.payload["kind"], "image");
        assert_eq!(uploaded_png.payload["mime"], "image/png");
        assert_eq!(uploaded_png.payload["size_bytes"], png.len());
        assert!(uploaded_png.mutated);
        let png_href = uploaded_png.payload["href"].as_str().unwrap().to_string();
        let png_file = uploaded_png.payload["filename"].as_str().unwrap().to_string();
        assert!(png_href.starts_with("assets/"));
        assert!(png_href.ends_with(".png"));

        let uploaded_video = vault.call(
            "upload_file",
            json!({ "uid": uid, "source_path": video_path }),
        );
        assert!(uploaded_video.ok, "{:?}", uploaded_video.payload);
        assert_eq!(uploaded_video.payload["kind"], "video");
        assert_eq!(uploaded_video.payload["size_bytes"], video.len());

        let uploaded_pdf = vault.call(
            "upload_file",
            json!({
                "note_id": note_id,
                "source_path": pdf_path,
                "caption": "季度报告",
            }),
        );
        assert!(uploaded_pdf.ok, "{:?}", uploaded_pdf.payload);
        assert_eq!(uploaded_pdf.payload["kind"], "pdf");
        assert_eq!(uploaded_pdf.payload["mime"], "application/pdf");
        let pdf_markdown = uploaded_pdf.payload["markdown"].as_str().unwrap();
        assert!(pdf_markdown.starts_with("[report-"));
        assert!(pdf_markdown.contains("](assets/"));
        assert!(pdf_markdown.ends_with("\"季度报告\")"));

        let uploaded_text = vault.call(
            "upload_file",
            json!({
                "note_id": note_id,
                "source_path": text_path,
                "filename": "说明.txt",
            }),
        );
        assert!(uploaded_text.ok, "{:?}", uploaded_text.payload);
        assert_eq!(uploaded_text.payload["kind"], "file");
        assert_eq!(uploaded_text.payload["mime"], "text/plain");

        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert!(read.ok);
        let markdown = read.payload["markdown"].as_str().unwrap();
        assert!(markdown.contains("# 附件"));
        assert!(markdown.contains(&format!("![{png_file}]({png_href})")));
        assert!(markdown.contains(png_href.as_str()));
        assert!(markdown.contains("clip.mp4") || markdown.contains(".mp4"));
        assert!(markdown.contains("\"video/mp4\""));
        assert!(markdown.contains("\"季度报告\""));

        // The blob bytes stored in the database match each uploaded file.
        let conn = open_db(&vault.db_path).unwrap();
        let rows = znotes_core::db::attachments_for_node(&conn, note_id).unwrap();
        assert_eq!(rows.len(), 4);
        for (row, expected) in rows.iter().zip([&png, &video, &pdf, &text]) {
            let hash = row.blob_hash.as_ref().expect("blob hash recorded");
            let stored = znotes_core::db::blob_bytes(&conn, hash).unwrap().unwrap();
            assert_eq!(&stored, expected);
        }
        drop(conn);

        // Listing without a selector returns every attachment in document order.
        let listed = vault.call("export_attachment", json!({ "note_id": note_id }));
        assert!(listed.ok, "{:?}", listed.payload);
        assert_eq!(listed.payload["count"], 4);
        let items = listed.payload["attachments"].as_array().unwrap();
        assert_eq!(items[0]["kind"], "image");
        assert_eq!(items[1]["kind"], "video");
        assert_eq!(items[2]["kind"], "pdf");
        assert_eq!(items[3]["kind"], "file");
        assert!(items[0]["referenced"].as_bool().unwrap());
        assert_eq!(items[0]["index"], 1);

        // Export by index: the file exists with matching bytes and metadata.
        let exported = vault.call("export_attachment", json!({ "note_id": note_id, "index": 1 }));
        assert!(exported.ok, "{:?}", exported.payload);
        let path = exported.payload["path"].as_str().unwrap().to_string();
        assert!(Path::new(&path).is_file());
        assert!(Path::new(&path).starts_with(std::env::temp_dir().join("znotes-mcp-attachments")));
        assert_eq!(std::fs::read(&path).unwrap(), png);
        assert_eq!(exported.payload["kind"], "image");
        assert_eq!(exported.payload["mime"], "image/png");
        assert_eq!(exported.payload["size_bytes"], png.len());
        assert_eq!(exported.payload["width"], 3);
        assert_eq!(exported.payload["height"], 4);
        assert_eq!(exported.payload["note_id"], note_id);
        assert_eq!(exported.payload["uid"], uid);
        assert_eq!(exported.payload["href"], png_href);
        assert_eq!(exported.payload["index"], 1);
        assert!(exported.payload["hint"].as_str().unwrap().contains("path"));

        // Delete the disposable cache file: the bytes still come from blobs.
        let cache_file = vault
            .root
            .join(".znotes")
            .join("cache")
            .join("attachments")
            .join(note_id.to_string())
            .join("assets")
            .join(&png_file);
        let _ = std::fs::remove_file(&cache_file);

        // Export by href again: same deterministic path, overwritten with same bytes.
        let again = vault.call(
            "export_attachment",
            json!({ "note_id": note_id, "href": png_href }),
        );
        assert!(again.ok, "{:?}", again.payload);
        assert_eq!(again.payload["path"].as_str().unwrap(), path);
        assert_eq!(std::fs::read(&path).unwrap(), png);

        // Export by filename for the PDF.
        let pdf_file = uploaded_pdf.payload["filename"].as_str().unwrap().to_string();
        let pdf_export = vault.call(
            "export_attachment",
            json!({ "note_id": note_id, "filename": pdf_file }),
        );
        assert!(pdf_export.ok, "{:?}", pdf_export.payload);
        assert_eq!(pdf_export.payload["kind"], "pdf");
        assert_eq!(
            std::fs::read(pdf_export.payload["path"].as_str().unwrap()).unwrap(),
            pdf
        );

        // Read-only mode still allows exporting.
        let readonly_export = vault.call_readonly(
            "export_attachment",
            json!({ "note_id": note_id, "index": 2 }),
        );
        assert!(readonly_export.ok, "{:?}", readonly_export.payload);
        assert_eq!(
            std::fs::read(readonly_export.payload["path"].as_str().unwrap()).unwrap(),
            video
        );
        assert!(!readonly_export.mutated);

        // Vault-wide search by filename fragment finds the note and attachment.
        let found = vault.call("export_attachment", json!({ "query": "report" }));
        assert!(found.ok, "{:?}", found.payload);
        assert_eq!(found.payload["count"], 1);
        assert_eq!(found.payload["attachments"][0]["note_id"], note_id);
        assert_eq!(found.payload["attachments"][0]["note_title"], "附件笔记");
        assert_eq!(found.payload["attachments"][0]["kind"], "pdf");

        cleanup_exported(&path);
        cleanup_exported(pdf_export.payload["path"].as_str().unwrap());
        cleanup_exported(readonly_export.payload["path"].as_str().unwrap());
        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn export_attachment_reports_missing_non_attachment_oversized_and_traversal() {
        let vault = TestVault::new("export-errors");
        let with_attach = vault.call("create_note", json!({ "title": "有附件", "content": "正文" }));
        let with_id = with_attach.payload["id"].as_i64().unwrap();
        let empty = vault.call("create_note", json!({ "title": "无附件", "content": "正文" }));
        let empty_id = empty.payload["id"].as_i64().unwrap();
        let src = temp_source_dir("errors");
        let source = write_source(&src, "data.bin", b"binary payload");
        let uploaded = vault.call(
            "upload_file",
            json!({ "note_id": with_id, "source_path": source }),
        );
        assert!(uploaded.ok, "{:?}", uploaded.payload);

        // Note without attachments: listing is empty, selecting errors.
        let empty_list = vault.call("export_attachment", json!({ "note_id": empty_id }));
        assert!(empty_list.ok);
        assert_eq!(empty_list.payload["count"], 0);
        let empty_export = vault.call("export_attachment", json!({ "note_id": empty_id, "index": 1 }));
        assert!(!empty_export.ok);
        assert_eq!(empty_export.payload["code"], "no_attachments");

        // Missing note / selector errors.
        assert!(!vault.call("export_attachment", json!({ "note_id": 9999 })).ok);
        assert!(!vault.call("export_attachment", json!({})).ok);
        let missing = vault.call(
            "export_attachment",
            json!({ "note_id": with_id, "href": "assets/nope.png" }),
        );
        assert!(!missing.ok);
        assert!(missing.payload["error"].as_str().unwrap().contains("未找到附件"));
        assert_eq!(missing.payload["count"], 1);
        assert!(!vault.call("export_attachment", json!({ "note_id": with_id, "index": 0 })).ok);
        let out_of_range =
            vault.call("export_attachment", json!({ "note_id": with_id, "index": 9 }));
        assert!(!out_of_range.ok);
        assert!(out_of_range.payload["error"].as_str().unwrap().contains("超出范围"));

        // Path traversal in the selector never reads outside the vault attachments.
        let traversal = vault.call(
            "export_attachment",
            json!({ "note_id": with_id, "href": "../../secret.txt" }),
        );
        assert!(!traversal.ok);
        let traversal_file = vault.call(
            "export_attachment",
            json!({ "note_id": with_id, "filename": "../../secret.txt" }),
        );
        assert!(!traversal_file.ok);
        assert!(traversal_file.payload["path"].is_null());

        // Oversized attachment rows are rejected before reading bytes.
        let conn = open_db(&vault.db_path).unwrap();
        conn.execute(
            "INSERT INTO attachments (uid, node_id, hash, blob_hash, mime, size, path) \
             VALUES (?1, ?2, ?3, NULL, 'application/octet-stream', ?4, ?5)",
            rusqlite::params![
                "mcp-test-oversize-uid",
                with_id,
                "deadbeef",
                (MAX_ATTACHMENT_BYTES + 1) as i64,
                format!(".znotes/cache/attachments/{with_id}/assets/huge.bin"),
            ],
        )
        .unwrap();
        drop(conn);
        let oversized = vault.call(
            "export_attachment",
            json!({ "note_id": with_id, "filename": "huge.bin" }),
        );
        assert!(!oversized.ok);
        assert_eq!(oversized.payload["code"], "too_large");
        assert_eq!(oversized.payload["limit_bytes"], MAX_ATTACHMENT_BYTES);

        // Filename sanitising strips directories and illegal characters.
        assert_eq!(
            sanitize_export_filename("../../evil<name>.png", Some("image/png")),
            "evil_name_.png"
        );
        assert_eq!(sanitize_export_filename("noext", Some("image/png")), "noext.png");
        assert_eq!(sanitize_export_filename("..", Some("application/pdf")), "attachment.pdf");
        assert_eq!(sanitize_export_filename("a.txt", None), "a.txt");

        let _ = std::fs::remove_dir_all(&src);
    }

    #[test]
    fn upload_file_validates_sources_and_rejects_sensitive_paths() {
        let vault = TestVault::new("upload-errors");
        let created = vault.call("create_note", json!({ "title": "上传校验", "content": "" }));
        let note_id = created.payload["id"].as_i64().unwrap();
        let src = temp_source_dir("upload-check");

        assert!(!vault.call("upload_file", json!({ "note_id": note_id })).ok);
        let missing = vault.call(
            "upload_file",
            json!({ "note_id": note_id, "source_path": src.join("missing.bin").to_string_lossy() }),
        );
        assert!(!missing.ok);
        let directory = vault.call(
            "upload_file",
            json!({ "note_id": note_id, "source_path": src.to_string_lossy() }),
        );
        assert!(!directory.ok);
        assert!(directory.payload["error"]
            .as_str()
            .unwrap()
            .contains("不是文件"));

        // A file inside .znotes (config / secrets) is rejected.
        let secret = vault.root.join(".znotes").join("mcp.json");
        std::fs::write(&secret, b"{\"token\":\"secret\"}").unwrap();
        let forbidden = vault.call(
            "upload_file",
            json!({ "note_id": note_id, "source_path": secret.to_string_lossy() }),
        );
        assert!(!forbidden.ok);
        assert_eq!(forbidden.payload["code"], "forbidden_path");

        // Traversal / illegal characters in the override filename are rejected.
        let good_source = write_source(&src, "ok.txt", b"hello");
        let bad_name = vault.call(
            "upload_file",
            json!({ "note_id": note_id, "source_path": good_source, "filename": "../../evil.txt" }),
        );
        assert!(!bad_name.ok);

        // Oversized source files are rejected by metadata before reading.
        let huge_path = src.join("huge.bin");
        let huge = std::fs::File::create(&huge_path).unwrap();
        huge.set_len(MAX_ATTACHMENT_BYTES + 1).unwrap();
        drop(huge);
        let too_large = vault.call(
            "upload_file",
            json!({ "note_id": note_id, "source_path": huge_path.to_string_lossy() }),
        );
        assert!(!too_large.ok);
        assert_eq!(too_large.payload["code"], "too_large");
        let _ = std::fs::remove_file(&huge_path);

        // Nothing was attached by the failed attempts.
        let conn = open_db(&vault.db_path).unwrap();
        assert!(znotes_core::db::attachments_for_node(&conn, note_id).unwrap().is_empty());
        drop(conn);
        let read = vault.call("read_note", json!({ "note_id": note_id }));
        assert_eq!(read.payload["markdown"], "");

        let _ = std::fs::remove_dir_all(&src);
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
