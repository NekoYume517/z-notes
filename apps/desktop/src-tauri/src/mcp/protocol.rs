//! MCP JSON-RPC 2.0 message handling.
//!
//! The handler is stateless and transport-agnostic: the HTTP layer feeds it a
//! parsed JSON payload and writes the returned body (if any) back to the
//! client. Notifications (messages without an `id`) never produce a body.
//!
//! Supported methods:
//!
//! * `initialize`
//! * `notifications/initialized` (and any other `notifications/*`, ignored)
//! * `ping`
//! * `tools/list`
//! * `tools/call`
//!
//! `resources/*`, `prompts/*` and `logging/*` are not advertised and answer
//! with JSON-RPC `-32601 Method not found`.

use serde_json::{json, Map, Value};

use super::config::{MCP_MAX_BATCH, MCP_SERVER_NAME};
use super::tools::{self, ToolCall, ToolOutcome};

/// Protocol versions this server understands (newest first).
pub const SUPPORTED_PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
/// Version answered when the client asks for something unknown.
pub const FALLBACK_PROTOCOL_VERSION: &str = "2025-03-26";

const SERVER_INSTRUCTIONS: &str = "Z-Notes 本地笔记库 MCP 通道。请先调用 tools/list 查看可用工具；修改笔记前建议先用 search_notes / read_note 获取准确原文，再用 update_note 的 old_string/new_string 做精确替换；需要查看笔记里的图片、视频、PDF 等附件时，用 export_attachment 导出为本地文件后自行打开读取；上传本机文件到笔记用 upload_file。所有改动会实时同步到正在运行的 Z-Notes 窗口；只读模式下只能查询、读取与导出附件。";

/// Per-request vault context.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RequestContext {
    /// Path of the open vault's index database, if any.
    pub db_path: Option<String>,
    /// When true, mutating tools are rejected.
    pub read_only: bool,
}

impl RequestContext {
    /// Context bound to an open vault.
    pub fn vault(db_path: impl Into<String>, read_only: bool) -> Self {
        Self {
            db_path: Some(db_path.into()),
            read_only,
        }
    }
}

/// Result of handling one payload: the JSON-RPC response (if any) and the
/// mutated tool outcomes that should be announced to the UI.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProtocolReply {
    pub body: Option<Value>,
    pub changes: Vec<ToolOutcome>,
}

fn error_body(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message.into() }
    })
}

fn error_reply(id: Value, code: i64, message: impl Into<String>) -> ProtocolReply {
    ProtocolReply {
        body: Some(error_body(id, code, message)),
        changes: Vec::new(),
    }
}

fn result_reply(id: Value, result: Value) -> ProtocolReply {
    ProtocolReply {
        body: Some(json!({ "jsonrpc": "2.0", "id": id, "result": result })),
        changes: Vec::new(),
    }
}

/// JSON-RPC parse error response for malformed request bodies.
pub fn parse_error_body() -> Value {
    error_body(Value::Null, -32700, "Parse error")
}

/// Negotiate the protocol version returned by `initialize`.
pub fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    if let Some(version) = requested {
        if let Some(found) = SUPPORTED_PROTOCOL_VERSIONS
            .iter()
            .find(|supported| **supported == version)
        {
            return found;
        }
    }
    FALLBACK_PROTOCOL_VERSION
}

/// Handle a single JSON-RPC message object.
pub fn handle_message(message: Value, ctx: &RequestContext) -> ProtocolReply {
    let Some(object) = message.as_object() else {
        return error_reply(Value::Null, -32600, "Invalid Request");
    };
    let is_notification = !object.contains_key("id");
    let id = object.get("id").cloned().unwrap_or(Value::Null);
    if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return if is_notification {
            ProtocolReply::default()
        } else {
            error_reply(id, -32600, "Invalid Request: jsonrpc must be \"2.0\"")
        };
    }
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        return if is_notification {
            ProtocolReply::default()
        } else {
            error_reply(id, -32600, "Invalid Request: missing method")
        };
    };
    let empty_params = Value::Object(Map::new());
    let params: &Value = match object.get("params") {
        None | Some(Value::Null) => &empty_params,
        Some(Value::Object(_)) => object.get("params").unwrap_or(&empty_params),
        Some(_) => {
            return if is_notification {
                ProtocolReply::default()
            } else {
                error_reply(id, -32602, "Invalid params: expected an object")
            }
        }
    };
    let mut reply = match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            let version = negotiate_protocol_version(requested);
            result_reply(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": MCP_SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                    "instructions": SERVER_INSTRUCTIONS,
                }),
            )
        }
        "ping" => result_reply(id, json!({})),
        "tools/list" => result_reply(id, json!({ "tools": tools::tool_definitions() })),
        "tools/call" => handle_tools_call(id, params, ctx),
        other if other.starts_with("notifications/") => ProtocolReply::default(),
        other => error_reply(id, -32601, format!("Method not found: {other}")),
    };
    if is_notification {
        reply.body = None;
    }
    reply
}

fn handle_tools_call(id: Value, params: &Value, ctx: &RequestContext) -> ProtocolReply {
    let Some(name) = params
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
    else {
        return error_reply(id, -32602, "Invalid params: missing tool name");
    };
    let arguments = match params.get("arguments") {
        None | Some(Value::Null) => json!({}),
        Some(Value::Object(_)) => params.get("arguments").cloned().unwrap_or_else(|| json!({})),
        Some(_) => {
            return error_reply(id, -32602, "Invalid params: arguments must be an object")
        }
    };
    let Some(db_path) = ctx.db_path.as_deref() else {
        let outcome = ToolOutcome {
            ok: false,
            payload: json!({
                "ok": false,
                "code": "no_vault",
                "error": "尚未打开笔记库，无法调用工具",
            }),
            mutated: false,
            note_ids: Vec::new(),
            note_uids: Vec::new(),
            removed_uids: Vec::new(),
        };
        return tool_result_reply(id, outcome);
    };
    match tools::execute(db_path, ctx.read_only, name, &arguments) {
        ToolCall::UnknownTool => error_reply(id, -32602, format!("未知工具：{name}")),
        ToolCall::Outcome(outcome) => {
            let mutated = outcome.mutated;
            let mut reply = tool_result_reply(id, outcome.clone());
            if mutated {
                reply.changes.push(outcome);
            }
            reply
        }
    }
}

fn tool_result_reply(id: Value, outcome: ToolOutcome) -> ProtocolReply {
    let text = outcome.payload.to_string();
    result_reply(
        id,
        json!({
            "content": [{ "type": "text", "text": text }],
            "isError": !outcome.ok,
        }),
    )
}

/// Handle a complete JSON-RPC payload (single message or batch array).
pub fn handle_payload(payload: Value, ctx: &RequestContext) -> ProtocolReply {
    match payload {
        Value::Array(items) => {
            if items.is_empty() {
                return error_reply(
                    Value::Null,
                    -32600,
                    "Invalid Request: empty batch",
                );
            }
            if items.len() > MCP_MAX_BATCH {
                return error_reply(
                    Value::Null,
                    -32600,
                    format!("Invalid Request: batch exceeds {MCP_MAX_BATCH} messages"),
                );
            }
            let mut responses = Vec::new();
            let mut changes = Vec::new();
            for item in items {
                let reply = handle_message(item, ctx);
                if let Some(body) = reply.body {
                    responses.push(body);
                }
                changes.extend(reply.changes);
            }
            ProtocolReply {
                body: if responses.is_empty() {
                    None
                } else {
                    Some(Value::Array(responses))
                },
                changes,
            }
        }
        other => handle_message(other, ctx),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};
    use znotes_core::db::open_db;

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
                "znotes-mcp-protocol-{name}-{}-{stamp}",
                std::process::id()
            ));
            std::fs::create_dir_all(root.join(".znotes")).unwrap();
            let db_path = root.join(".znotes").join("index.db");
            let conn = open_db(&db_path).unwrap();
            znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
            Self { root, db_path }
        }

        fn ctx(&self, read_only: bool) -> RequestContext {
            RequestContext::vault(self.db_path.to_string_lossy().into_owned(), read_only)
        }
    }

    impl Drop for TestVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn initialize_negotiates_versions_and_advertises_tools() {
        let ctx = RequestContext::default();
        let reply = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {},
                    "clientInfo": { "name": "test", "version": "1" }
                }
            }),
            &ctx,
        );
        let body = reply.body.unwrap();
        assert_eq!(body["id"], 1);
        assert_eq!(body["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(body["result"]["serverInfo"]["name"], "znotes");
        assert_eq!(body["result"]["capabilities"]["tools"]["listChanged"], false);
        assert!(body["result"]["instructions"].as_str().unwrap().contains("tools/list"));

        let newest = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": "a",
                "method": "initialize",
                "params": { "protocolVersion": "2025-06-18" }
            }),
            &ctx,
        );
        assert_eq!(newest.body.unwrap()["result"]["protocolVersion"], "2025-06-18");

        let unknown = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "initialize",
                "params": { "protocolVersion": "2099-01-01" }
            }),
            &ctx,
        );
        assert_eq!(
            unknown.body.unwrap()["result"]["protocolVersion"],
            FALLBACK_PROTOCOL_VERSION
        );
    }

    #[test]
    fn notifications_get_no_response_body() {
        let ctx = RequestContext::default();
        let reply = handle_message(
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            &ctx,
        );
        assert!(reply.body.is_none());
        let other = handle_message(
            json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": 1 } }),
            &ctx,
        );
        assert!(other.body.is_none());
        let unknown = handle_message(
            json!({ "jsonrpc": "2.0", "method": "something/unknown" }),
            &ctx,
        );
        assert!(unknown.body.is_none());
    }

    #[test]
    fn ping_and_tools_list_work() {
        let ctx = RequestContext::default();
        let pong = handle_message(json!({ "jsonrpc": "2.0", "id": 7, "method": "ping" }), &ctx);
        assert_eq!(pong.body.unwrap(), json!({ "jsonrpc": "2.0", "id": 7, "result": {} }));

        let listed = handle_message(
            json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/list" }),
            &ctx,
        );
        let body = listed.body.unwrap();
        let tools = body["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), tools::TOOL_NAMES.len());
        assert!(tools.iter().any(|tool| tool["name"] == "search_notes"));
        assert!(tools.iter().all(|tool| tool["inputSchema"]["type"] == "object"));
    }

    #[test]
    fn tools_call_reads_creates_and_edits_notes_with_events() {
        let vault = TestVault::new("call");
        let ctx = vault.ctx(false);

        let created = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "create_note", "arguments": { "title": "MCP 笔记", "content": "原文内容" } }
            }),
            &ctx,
        );
        assert_eq!(created.changes.len(), 1, "mutations are reported for the UI");
        assert!(created.changes[0].mutated);
        let body = created.body.unwrap();
        assert_eq!(body["result"]["isError"], false);
        let payload: Value =
            serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(payload["ok"], true);
        let note_id = payload["id"].as_i64().unwrap();

        let read = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "read_note", "arguments": { "note_id": note_id } }
            }),
            &ctx,
        );
        assert!(read.changes.is_empty());
        let read_body = read.body.unwrap();
        assert_eq!(read_body["result"]["isError"], false);
        let read_payload: Value = serde_json::from_str(
            read_body["result"]["content"][0]["text"].as_str().unwrap(),
        )
        .unwrap();
        assert!(read_payload["content"].as_str().unwrap().contains("1| 原文内容"));

        let edited = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "update_note",
                    "arguments": { "note_id": note_id, "old_string": "原文", "new_string": "新文" }
                }
            }),
            &ctx,
        );
        assert_eq!(edited.changes.len(), 1);
        let edited_payload: Value = serde_json::from_str(
            edited.body.unwrap()["result"]["content"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(edited_payload["replaced"], 1);
    }

    #[test]
    fn tools_call_reports_tool_errors_and_unknown_tools() {
        let vault = TestVault::new("errors");
        let ctx = vault.ctx(false);

        let unknown = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "delete_everything", "arguments": {} }
            }),
            &ctx,
        );
        let body = unknown.body.unwrap();
        assert_eq!(body["error"]["code"], -32602);
        assert!(unknown.changes.is_empty());

        let bad_args = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "search_notes", "arguments": [] }
            }),
            &ctx,
        );
        assert_eq!(bad_args.body.unwrap()["error"]["code"], -32602);

        let missing_title = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "create_note", "arguments": { "title": "  " } }
            }),
            &ctx,
        );
        let body = missing_title.body.unwrap();
        assert_eq!(body["result"]["isError"], true);
        let payload: Value =
            serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(payload["ok"], false);
        assert!(missing_title.changes.is_empty());
    }

    #[test]
    fn read_only_context_rejects_mutations_with_is_error_result() {
        let vault = TestVault::new("readonly");
        let writable = vault.ctx(false);
        let created = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "create_note", "arguments": { "title": "只读", "content": "正文" } }
            }),
            &writable,
        );
        let payload: Value = serde_json::from_str(
            created.body.unwrap()["result"]["content"][0]["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        let note_id = payload["id"].as_i64().unwrap();

        let read_only = vault.ctx(true);
        let rejected = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "update_note", "arguments": { "note_id": note_id, "mode": "replace", "content": "改" } }
            }),
            &read_only,
        );
        assert!(rejected.changes.is_empty());
        let body = rejected.body.unwrap();
        assert_eq!(body["result"]["isError"], true);
        let payload: Value =
            serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(payload["code"], "read_only");

        let allowed = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "read_note", "arguments": { "note_id": note_id } }
            }),
            &read_only,
        );
        assert_eq!(allowed.body.unwrap()["result"]["isError"], false);
    }

    #[test]
    fn missing_vault_and_invalid_requests_are_handled() {
        let no_vault = RequestContext::default();
        let reply = handle_message(
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "list_folders", "arguments": {} }
            }),
            &no_vault,
        );
        let body = reply.body.unwrap();
        assert_eq!(body["result"]["isError"], true);
        let payload: Value =
            serde_json::from_str(body["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(payload["code"], "no_vault");

        let not_object = handle_message(json!("hello"), &no_vault);
        assert_eq!(not_object.body.unwrap()["error"]["code"], -32600);
        let bad_version = handle_message(
            json!({ "jsonrpc": "1.0", "id": 2, "method": "ping" }),
            &no_vault,
        );
        assert_eq!(bad_version.body.unwrap()["error"]["code"], -32600);
        let missing_method = handle_message(json!({ "jsonrpc": "2.0", "id": 3 }), &no_vault);
        assert_eq!(missing_method.body.unwrap()["error"]["code"], -32600);
        let method_not_found = handle_message(
            json!({ "jsonrpc": "2.0", "id": 4, "method": "resources/list" }),
            &no_vault,
        );
        assert_eq!(method_not_found.body.unwrap()["error"]["code"], -32601);
        let bad_params = handle_message(
            json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": "nope" }),
            &no_vault,
        );
        assert_eq!(bad_params.body.unwrap()["error"]["code"], -32602);
        let no_name = handle_message(
            json!({ "jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {} }),
            &no_vault,
        );
        assert_eq!(no_name.body.unwrap()["error"]["code"], -32602);
    }

    #[test]
    fn batch_payloads_collect_responses_and_notifications_are_omitted() {
        let ctx = RequestContext::default();
        let reply = handle_payload(
            json!([
                { "jsonrpc": "2.0", "id": 1, "method": "ping" },
                { "jsonrpc": "2.0", "method": "notifications/initialized" },
                { "jsonrpc": "2.0", "id": 2, "method": "tools/list" }
            ]),
            &ctx,
        );
        let responses = reply.body.unwrap();
        let array = responses.as_array().unwrap();
        assert_eq!(array.len(), 2);
        assert_eq!(array[0]["id"], 1);
        assert_eq!(array[1]["id"], 2);

        let notifications_only = handle_payload(
            json!([{ "jsonrpc": "2.0", "method": "notifications/initialized" }]),
            &ctx,
        );
        assert!(notifications_only.body.is_none());

        let empty = handle_payload(json!([]), &ctx);
        assert_eq!(empty.body.unwrap()["error"]["code"], -32600);

        let too_many: Vec<Value> = (0..MCP_MAX_BATCH + 1)
            .map(|index| json!({ "jsonrpc": "2.0", "id": index, "method": "ping" }))
            .collect();
        let rejected = handle_payload(Value::Array(too_many), &ctx);
        assert_eq!(rejected.body.unwrap()["error"]["code"], -32600);
    }
}
