//! Integration tests for the AI assistant core: provider config/model
//! metadata, OpenAI protocol + SSE parsing, Rust-side note tools, the
//! tool-calling agent loop (with a scripted mock transport), usage accounting
//! and synced preferences.

use std::collections::VecDeque;

use rusqlite::Connection;
use serde_json::{json, Value};
use tempfile::tempdir;
use znotes_core::ai::agent::{AgentEvent, AgentOptions, AiError, ChatTransport, NoteContext};
use znotes_core::ai::config::{
    default_models_for_provider, infer_model_capabilities, normalize_base_url, parse_error_body,
    parse_models_payload, AiConfig, ModelInfo,
};
use znotes_core::ai::preferences::{
    load_preferences, merge_preferences, save_preferences, EditorPreferences, Preferences,
};
use znotes_core::ai::protocol::{
    build_chat_body, parse_chat_response, parse_sse_data, sse_data_from_line, ChatMessage,
    ChatResponse, SseAccumulator, SseEvent, ToolCall, Usage,
};
use znotes_core::ai::tools::{execute_tool, tool_definitions};
use znotes_core::ai::usage::{record_usage, usage_summary, UsageRecord};
use znotes_core::db;
use znotes_core::note;
use znotes_core::tree;

fn temp_db() -> (tempfile::TempDir, std::path::PathBuf, Connection) {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join(".znotes").join("index.db");
    let conn = db::open_db(&db_path).unwrap();
    (dir, db_path, conn)
}

fn parsed(execution: &znotes_core::ai::ToolExecution) -> Value {
    serde_json::from_str(&execution.content).unwrap()
}

/* -------------------------------------------------------------------------- */
/* Model metadata + endpoints                                                  */
/* -------------------------------------------------------------------------- */

#[test]
fn model_capabilities_are_inferred_for_common_families() {
    let deepseek = infer_model_capabilities("deepseek-chat");
    assert_eq!(deepseek.context_length, Some(65_536));
    assert!(!deepseek.supports_images);
    assert_eq!(
        infer_model_capabilities("deepseek-reasoner").context_length,
        Some(65_536)
    );

    let gpt4o = infer_model_capabilities("gpt-4o-mini");
    assert_eq!(gpt4o.context_length, Some(128_000));
    assert!(gpt4o.supports_images);

    let gpt41 = infer_model_capabilities("openai/gpt-4.1-mini");
    assert_eq!(gpt41.context_length, Some(1_047_576));
    assert!(gpt41.supports_images);

    let claude = infer_model_capabilities("claude-sonnet-4-20250514");
    assert_eq!(claude.context_length, Some(200_000));
    assert!(claude.supports_images);

    let gemini = infer_model_capabilities("gemini-2.5-flash");
    assert_eq!(gemini.context_length, Some(1_000_000));
    assert!(gemini.supports_images);

    let qwen_vl = infer_model_capabilities("qwen2.5-vl-72b-instruct");
    assert!(qwen_vl.supports_images);
    assert_eq!(qwen_vl.context_length, Some(32_768));
    let qwen_text = infer_model_capabilities("qwen-plus");
    assert!(!qwen_text.supports_images);

    let moonshot = infer_model_capabilities("moonshot-v1-32k");
    assert_eq!(moonshot.context_length, Some(32_768));

    let unknown = infer_model_capabilities("acme-private-model");
    assert_eq!(unknown.context_length, None);
    assert!(!unknown.supports_images);
}

#[test]
fn models_payload_reads_server_capabilities_and_falls_back_to_inference() {
    let payload = json!({
        "object": "list",
        "data": [
            { "id": "deepseek-chat", "owned_by": "deepseek" },
            { "id": "my-custom-vision", "owned_by": "acme", "context_length": 200000, "supports_images": true },
            { "id": "gpt-4o", "owned_by": "openai" },
            { "id": "gpt-4o", "owned_by": "duplicate" }
        ]
    });
    let models = parse_models_payload(&payload);
    assert_eq!(models.len(), 3);
    let custom = models.iter().find(|m| m.id == "my-custom-vision").unwrap();
    assert_eq!(custom.context_length, Some(200_000));
    assert!(custom.supports_images);
    assert_eq!(custom.capability_source, "server");
    let deepseek = models.iter().find(|m| m.id == "deepseek-chat").unwrap();
    assert_eq!(deepseek.capability_source, "inferred");
    assert_eq!(deepseek.owned_by.as_deref(), Some("deepseek"));

    // A bare array and `models` wrapper are accepted too.
    assert_eq!(parse_models_payload(&json!(["a", "b"])).len(), 2);
    assert_eq!(parse_models_payload(&json!({ "models": [{"id": "x"}] })).len(), 1);

    // DeepSeek fallback list has both official models.
    let fallback = default_models_for_provider("deepseek");
    assert_eq!(fallback.len(), 2);
    assert!(fallback.iter().any(|m| m.id == "deepseek-chat"));
    assert!(fallback.iter().any(|m| m.id == "deepseek-reasoner"));
    assert!(default_models_for_provider("custom").is_empty());
}

#[test]
fn base_urls_are_normalised_and_endpoints_built() {
    assert_eq!(
        normalize_base_url("https://api.deepseek.com/"),
        "https://api.deepseek.com"
    );
    assert_eq!(
        normalize_base_url("https://api.example.com/v1/chat/completions"),
        "https://api.example.com/v1"
    );
    assert_eq!(
        normalize_base_url("api.example.com/v1/models"),
        "https://api.example.com/v1"
    );
    assert_eq!(normalize_base_url("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1");

    let mut config = AiConfig::default();
    assert_eq!(config.provider, "deepseek");
    assert_eq!(config.base_url, "https://api.deepseek.com");
    assert_eq!(config.model, "deepseek-chat");
    assert_eq!(config.chat_completions_url(), "https://api.deepseek.com/chat/completions");
    assert_eq!(config.models_url(), "https://api.deepseek.com/models");
    config.api_key = "  sk-secret-1234  ".into();
    config.normalize();
    assert_eq!(config.api_key, "sk-secret-1234");
    assert_eq!(config.api_key_hint(), "••••1234");
    assert!(config.is_configured());
    assert!(AiConfig::default().api_key_hint().is_empty());

    // Unknown provider ids collapse to the DeepSeek preset.
    let mut odd = AiConfig { provider: "Something".into(), ..AiConfig::default() };
    odd.normalize();
    assert_eq!(odd.provider, "deepseek");
}

/* -------------------------------------------------------------------------- */
/* Protocol + SSE                                                              */
/* -------------------------------------------------------------------------- */

#[test]
fn chat_request_and_response_follow_the_openai_shape() {
    let config = AiConfig {
        model: "deepseek-chat".into(),
        api_key: "k".into(),
        temperature: Some(0.3),
        ..AiConfig::default()
    };
    let tools = tool_definitions();
    assert_eq!(tools.len(), 12);
    let names: Vec<&str> = tools
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    for expected in [
        "list_folders",
        "list_notes",
        "search_notes",
        "search_note",
        "get_note_outline",
        "read_note",
        "view_note_image",
        "create_note",
        "update_note",
        "edit_note",
        "replace_in_note",
        "run_javascript",
    ] {
        assert!(names.contains(&expected), "missing tool {expected}");
    }
    let read_schema = tools
        .iter()
        .find(|tool| tool["function"]["name"] == "read_note")
        .unwrap();
    assert!(read_schema["function"]["parameters"]["properties"]["offset"].is_object());
    assert!(read_schema["function"]["parameters"]["properties"]["limit"].is_object());
    let body = build_chat_body(
        &config,
        &[ChatMessage::system("sys"), ChatMessage::user("hi")],
        Some(&tools),
        true,
    );
    assert_eq!(body["model"], "deepseek-chat");
    assert_eq!(body["stream"], true);
    assert_eq!(body["stream_options"]["include_usage"], true);
    assert_eq!(body["tools"].as_array().unwrap().len(), 12);
    assert_eq!(body["tool_choice"], "auto");
    assert!((body["temperature"].as_f64().unwrap() - 0.3).abs() < 1e-6);
    assert_eq!(body["messages"][0]["role"], "system");
    assert_eq!(body["messages"][1]["content"], "hi");

    let without_tools = build_chat_body(&config, &[ChatMessage::user("hi")], None, false);
    assert!(without_tools.get("tools").is_none());
    assert!(without_tools.get("stream").is_none());

    // Assistant tool-call messages use the nested function object.
    let assistant = ChatMessage {
        role: "assistant".into(),
        content: Some(String::new()),
        images: Vec::new(),
        tool_calls: vec![ToolCall {
            id: "call_1".into(),
            name: "search_notes".into(),
            arguments: r#"{"query":"a"}"#.into(),
        }],
        tool_call_id: None,
        name: None,
    };
    let wire = assistant.to_wire();
    assert_eq!(wire["tool_calls"][0]["type"], "function");
    assert_eq!(wire["tool_calls"][0]["function"]["name"], "search_notes");

    let response = parse_chat_response(&json!({
        "model": "deepseek-chat",
        "choices": [{
            "finish_reason": "tool_calls",
            "message": {
                "role": "assistant",
                "content": "先查一下",
                "reasoning_content": "思考",
                "tool_calls": [{
                    "id": "call_9",
                    "type": "function",
                    "function": { "name": "read_note", "arguments": "{\"note_id\":3}" }
                }]
            }
        }],
        "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
    }))
    .unwrap();
    assert_eq!(response.content, "先查一下");
    assert_eq!(response.reasoning, "思考");
    assert_eq!(response.tool_calls[0].name, "read_note");
    assert_eq!(response.tool_calls[0].parsed_arguments()["note_id"], 3);
    assert_eq!(response.usage.total_tokens, 15);
    assert_eq!(response.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(response.model.as_deref(), Some("deepseek-chat"));

    // An error payload is surfaced as an error message.
    let error = parse_chat_response(&json!({ "error": { "message": "bad key" } })).unwrap_err();
    assert_eq!(error, "bad key");
    assert_eq!(
        parse_error_body(r#"{"error":{"message":"Insufficient Balance"}}"#),
        "Insufficient Balance"
    );
}

#[test]
fn sse_stream_accumulates_content_reasoning_tool_calls_and_usage() {
    assert_eq!(sse_data_from_line("data: {\"a\":1}"), Some("{\"a\":1}"));
    assert_eq!(sse_data_from_line("data:[DONE]"), Some("[DONE]"));
    assert_eq!(sse_data_from_line(": keep-alive"), None);
    assert_eq!(sse_data_from_line("event: message"), None);
    assert_eq!(parse_sse_data("[DONE]"), SseEvent::Done);
    assert!(matches!(parse_sse_data("not json"), SseEvent::Ignore));

    let lines = [
        r#"{"model":"deepseek-chat","choices":[{"delta":{"role":"assistant","content":"你"}}]}"#,
        r#"{"choices":[{"delta":{"content":"好"}}]}"#,
        r#"{"choices":[{"delta":{"reasoning_content":"想"}}]}"#,
        r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"search_notes","arguments":"{\"qu"}}]}}]}"#,
        r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ery\":\"测试\"}"}}]}}]}"#,
        r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
        r#"{"choices":[],"usage":{"prompt_tokens":21,"completion_tokens":7,"total_tokens":28}}"#,
    ];
    let mut accumulator = SseAccumulator::new();
    let mut streamed_text = String::new();
    for line in lines {
        let raw = format!("data: {line}");
        let data = sse_data_from_line(&raw).unwrap();
        if let SseEvent::Delta(delta) = parse_sse_data(data) {
            let (content, reasoning) = accumulator.apply(delta);
            if let Some(text) = content {
                streamed_text.push_str(&text);
            }
            let _ = reasoning;
        }
    }
    let response = accumulator.finish();
    assert_eq!(streamed_text, "你好");
    assert_eq!(response.content, "你好");
    assert_eq!(response.reasoning, "想");
    assert_eq!(response.tool_calls.len(), 1);
    assert_eq!(response.tool_calls[0].id, "call_a");
    assert_eq!(response.tool_calls[0].name, "search_notes");
    assert_eq!(response.tool_calls[0].arguments, r#"{"query":"测试"}"#);
    assert_eq!(response.usage, Usage { prompt_tokens: 21, completion_tokens: 7, total_tokens: 28 });
    assert_eq!(response.finish_reason.as_deref(), Some("tool_calls"));
    assert_eq!(response.model.as_deref(), Some("deepseek-chat"));
}

/* -------------------------------------------------------------------------- */
/* Rust-side note tools                                                        */
/* -------------------------------------------------------------------------- */

#[test]
fn note_tools_read_search_create_and_update_through_the_vault() {
    let (_dir, _db, conn) = temp_db();
    let work = tree::create_node(&conn, None, "folder", "工作").unwrap();
    let default = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();

    // list_folders returns paths.
    let folders = execute_tool(&conn, "list_folders", "{}");
    assert!(folders.ok);
    let payload = parsed(&folders);
    assert!(payload["folders"].as_array().unwrap().iter().any(|f| f["path"] == "工作"));

    // create_note without folder_id lands in 默认; with folder_id in 工作.
    let created = execute_tool(&conn, "create_note", r#"{"title":"会议纪要","content":"第一行"}"#);
    assert!(created.ok && created.mutated);
    assert_eq!(created.created_note_id, Some(created.note_id.unwrap()));
    let created_id = created.note_id.unwrap();
    let stored = note::get_note(&conn, created_id).unwrap();
    assert_eq!(stored.node.parent_id, Some(default.id));
    assert_eq!(stored.node.title, "会议纪要");

    let nested = execute_tool(
        &conn,
        "create_note",
        &json!({"title":"项目计划","content":"里程碑","folder_id": work.id}).to_string(),
    );
    assert!(nested.ok);
    assert_eq!(
        note::get_note(&conn, nested.note_id.unwrap()).unwrap().node.parent_id,
        Some(work.id)
    );

    // list_notes filters by folder and sorts by updated_at.
    let listed = execute_tool(&conn, "list_notes", &json!({"folder_id": work.id}).to_string());
    assert!(listed.ok);
    let listed_payload = parsed(&listed);
    assert_eq!(listed_payload["notes"].as_array().unwrap().len(), 1);
    assert_eq!(listed_payload["notes"][0]["title"], "项目计划");
    assert_eq!(listed_payload["notes"][0]["folder_path"], "工作");

    // search_notes finds body text.
    let found = execute_tool(&conn, "search_notes", r#"{"query":"里程碑"}"#);
    assert!(found.ok);
    let hits = parsed(&found)["hits"].as_array().unwrap().clone();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["id"], nested.note_id.unwrap());

    // read_note returns numbered lines plus total line count.
    let read = execute_tool(&conn, "read_note", &json!({"note_id": created_id}).to_string());
    assert!(read.ok);
    let read_payload = parsed(&read);
    assert_eq!(read_payload["content"], "   1\t第一行");
    assert_eq!(read_payload["total_lines"], 1);
    assert_eq!(read_payload["start_line"], 1);
    assert_eq!(read_payload["end_line"], 1);
    assert_eq!(read_payload["truncated"], false);

    // update_note append keeps the old body, replace swaps it and renames.
    let before = note::get_note(&conn, created_id).unwrap().node.updated_at;
    let appended = execute_tool(
        &conn,
        "update_note",
        &json!({"note_id": created_id, "mode": "append", "content": "第二行"}).to_string(),
    );
    assert!(appended.ok && appended.mutated);
    let after_append = execute_tool(&conn, "read_note", &json!({"note_id": created_id}).to_string());
    assert_eq!(parsed(&after_append)["content"], "   1\t第一行\n   2\t\n   3\t第二行");
    assert_eq!(parsed(&after_append)["total_lines"], 3);
    let after = note::get_note(&conn, created_id).unwrap().node.updated_at;
    assert!(after > before, "updated_at advances on AI edits");

    let replaced = execute_tool(
        &conn,
        "update_note",
        &json!({"note_id": created_id, "mode": "replace", "content": "全新正文", "title": "改名后的纪要"}).to_string(),
    );
    assert!(replaced.ok);
    let reloaded = note::get_note(&conn, created_id).unwrap();
    assert_eq!(reloaded.node.title, "改名后的纪要");
    let read2 = execute_tool(&conn, "read_note", &json!({"note_id": created_id}).to_string());
    assert_eq!(parsed(&read2)["content"], "   1\t全新正文");

    // The search index sees the new body and drops the replaced one.
    let old_search = execute_tool(&conn, "search_notes", r#"{"query":"第二行"}"#);
    assert!(parsed(&old_search)["hits"].as_array().unwrap().is_empty());
    let new_search = execute_tool(&conn, "search_notes", r#"{"query":"全新正文"}"#);
    assert_eq!(parsed(&new_search)["hits"].as_array().unwrap().len(), 1);

    // Failure paths return structured errors instead of panicking.
    let missing = execute_tool(&conn, "read_note", r#"{"note_id":99999}"#);
    assert!(!missing.ok);
    assert_eq!(parsed(&missing)["ok"], false);
    let bad_json = execute_tool(&conn, "read_note", "{not json");
    assert!(!bad_json.ok);
    let unknown = execute_tool(&conn, "delete_everything", "{}");
    assert!(!unknown.ok);
    let empty_title = execute_tool(&conn, "create_note", r#"{"title":"  "}"#);
    assert!(!empty_title.ok);
}

/* -------------------------------------------------------------------------- */
/* Agent loop with a scripted mock transport                                   */
/* -------------------------------------------------------------------------- */

struct MockTransport {
    responses: VecDeque<Result<ChatResponse, AiError>>,
    requests: Vec<Value>,
    models: Vec<ModelInfo>,
    delay_ms: u64,
}

impl MockTransport {
    fn new(responses: Vec<Result<ChatResponse, AiError>>) -> Self {
        Self {
            responses: responses.into(),
            requests: Vec::new(),
            models: Vec::new(),
            delay_ms: 0,
        }
    }
}

impl ChatTransport for MockTransport {
    fn chat(
        &mut self,
        _config: &AiConfig,
        body: &Value,
        on_text: &mut dyn FnMut(&str),
        on_reasoning: &mut dyn FnMut(&str),
        _is_cancelled: &dyn Fn() -> bool,
    ) -> Result<ChatResponse, AiError> {
        self.requests.push(body.clone());
        if self.delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(self.delay_ms));
        }
        let response = self
            .responses
            .pop_front()
            .unwrap_or_else(|| Ok(ChatResponse::default()))?;
        if response.tool_calls.is_empty() && !response.content.is_empty() {
            // Simulate streaming deltas split in two.
            let chars: Vec<char> = response.content.chars().collect();
            let mid = chars.len() / 2;
            let first: String = chars[..mid].iter().collect();
            let second: String = chars[mid..].iter().collect();
            if !first.is_empty() {
                on_text(&first);
            }
            if !second.is_empty() {
                on_text(&second);
            }
        }
        if !response.reasoning.is_empty() {
            on_reasoning(&response.reasoning);
        }
        Ok(response)
    }

    fn list_models(&mut self, _config: &AiConfig) -> Result<Value, AiError> {
        Ok(json!({ "data": self.models.iter().map(|m| json!({"id": m.id})).collect::<Vec<_>>() }))
    }
}

fn tool_response(call_id: &str, name: &str, arguments: &str, usage: (u64, u64)) -> ChatResponse {
    ChatResponse {
        content: String::new(),
        reasoning: String::new(),
        tool_calls: vec![ToolCall {
            id: call_id.into(),
            name: name.into(),
            arguments: arguments.into(),
        }],
        usage: Usage {
            prompt_tokens: usage.0,
            completion_tokens: usage.1,
            total_tokens: usage.0 + usage.1,
        },
        model: Some("deepseek-chat".into()),
        finish_reason: Some("tool_calls".into()),
    }
}

fn final_response(content: &str, usage: (u64, u64)) -> ChatResponse {
    ChatResponse {
        content: content.into(),
        reasoning: String::new(),
        tool_calls: Vec::new(),
        usage: Usage {
            prompt_tokens: usage.0,
            completion_tokens: usage.1,
            total_tokens: usage.0 + usage.1,
        },
        model: Some("deepseek-chat".into()),
        finish_reason: Some("stop".into()),
    }
}

#[test]
fn agent_loop_executes_tools_in_rust_and_feeds_results_back() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let existing = note::create_note(&conn, Some(folder.id), "旧标题", Some("旧内容")).unwrap();

    let mut transport = MockTransport::new(vec![
        Ok(tool_response("call_1", "search_notes", r#"{"query":"旧内容"}"#, (10, 2))),
        Ok(tool_response(
            "call_2",
            "update_note",
            &json!({"note_id": existing.node.id, "mode": "append", "content": "AI 追加"}).to_string(),
            (20, 3),
        )),
        Ok(final_response("已经帮你追加了内容。", (30, 6))),
    ]);
    let config = AiConfig {
        api_key: "sk-test".into(),
        ..AiConfig::default()
    };
    let options = AgentOptions {
        max_steps: 6,
        current_note: Some(NoteContext {
            note_id: Some(existing.node.id),
            title: "旧标题".into(),
            markdown: Some("旧内容".into()),
        }),
        ..Default::default()
    };
    let mut events = Vec::new();
    let outcome = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("帮我在旧标题末尾加上 AI 追加")],
        &options,
        &mut |event| events.push(event),
        &|| false,
    )
    .unwrap();

    assert_eq!(outcome.content, "已经帮你追加了内容。");
    assert!(outcome.mutated);
    assert_eq!(outcome.steps, 3);
    assert_eq!(outcome.usages.len(), 3);
    assert_eq!(outcome.usages[2].usage.total_tokens, 36);

    // Three HTTP requests: system prompt + history, then tool messages fed back.
    assert_eq!(transport.requests.len(), 3);
    let first = &transport.requests[0];
    assert!(first["messages"][0]["content"].as_str().unwrap().contains("旧标题"));
    assert!(first["messages"][0]["content"].as_str().unwrap().contains("旧内容"));
    assert_eq!(first["messages"][1]["role"], "user");
    assert!(first["tools"].is_array());
    let second = &transport.requests[1];
    assert_eq!(second["messages"][2]["role"], "assistant");
    assert_eq!(second["messages"][2]["tool_calls"][0]["id"], "call_1");
    assert_eq!(second["messages"][3]["role"], "tool");
    assert_eq!(second["messages"][3]["tool_call_id"], "call_1");
    assert!(second["messages"][3]["content"].as_str().unwrap().contains("旧标题"));
    let third = &transport.requests[2];
    assert_eq!(third["messages"].as_array().unwrap().len(), 6);

    // Events: usage, tool started/finished, streamed text, done.
    assert!(events.iter().any(|e| matches!(e, AgentEvent::Usage { step: 0, .. })));
    assert!(events.iter().any(|e| matches!(e, AgentEvent::ToolStarted { name, .. } if name == "search_notes")));
    assert!(events.iter().any(|e| matches!(e, AgentEvent::ToolFinished { name, ok: true, mutated: false, .. } if name == "search_notes")));
    assert!(events.iter().any(|e| matches!(e, AgentEvent::ToolFinished { name, mutated: true, .. } if name == "update_note")));
    let streamed: String = events
        .iter()
        .filter_map(|e| match e {
            AgentEvent::TextDelta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(streamed, "已经帮你追加了内容。");
    assert!(events.iter().any(|e| matches!(e, AgentEvent::Done { content } if content == "已经帮你追加了内容。")));

    // The vault actually changed.
    let body = znotes_core::ai::note_markdown(&conn, existing.node.id).unwrap();
    assert_eq!(body, "旧内容\n\nAI 追加");
}

#[test]
fn agent_retries_without_tools_when_the_model_rejects_function_calling() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![
        Err(AiError::Http {
            status: 400,
            message: "tools are not supported by this model".into(),
        }),
        Ok(final_response("直接回答。", (4, 2))),
    ]);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let mut events = Vec::new();
    let outcome = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("你好")],
        &AgentOptions::default(),
        &mut |event| events.push(event),
        &|| false,
    )
    .unwrap();
    assert_eq!(outcome.content, "直接回答。");
    assert_eq!(transport.requests.len(), 2);
    assert!(transport.requests[0].get("tools").is_some());
    assert!(transport.requests[1].get("tools").is_none());
    assert!(transport.requests[1]["messages"][0]["content"]
        .as_str()
        .unwrap()
        .contains("不支持工具调用"));
    assert!(events.iter().any(|e| matches!(e, AgentEvent::Done { .. })));
}

#[test]
fn agent_requires_configuration_and_respects_cancel_and_step_limit() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![]);
    let missing_key = AiConfig::default();
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &missing_key,
        &[ChatMessage::user("hi")],
        &AgentOptions::default(),
        &mut |_| {},
        &|| false,
    )
    .unwrap_err();
    assert!(matches!(error, AiError::Config(message) if message.contains("API Key")));

    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("hi")],
        &AgentOptions::default(),
        &mut |_| {},
        &|| true,
    )
    .unwrap_err();
    assert_eq!(error, AiError::Cancelled);

    // A model that keeps asking for tools hits the step limit.
    let mut looping = MockTransport::new(vec![
        Ok(tool_response("c1", "list_folders", "{}", (1, 1))),
        Ok(tool_response("c2", "list_folders", "{}", (1, 1))),
    ]);
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut looping,
        &config,
        &[ChatMessage::user("hi")],
        &AgentOptions { max_steps: 2, current_note: None, ..Default::default() },
        &mut |_| {},
        &|| false,
    )
    .unwrap_err();
    assert!(matches!(error, AiError::Protocol(message) if message.contains("2")));
}

/* -------------------------------------------------------------------------- */
/* Usage accounting                                                            */
/* -------------------------------------------------------------------------- */

#[test]
fn usage_is_recorded_and_aggregated_by_day_and_model() {
    let (_dir, _db, conn) = temp_db();
    // Two days: day 0 (two models) and day 2 (one model). Use a fixed "now".
    let day_ms = 86_400_000i64;
    let now = 1_760_000_000_000i64; // fixed instant
    let today = now.div_euclid(day_ms);
    let today_start = today * day_ms;
    let records = [
        UsageRecord {
            created_at_ms: today_start + 1_000,
            provider: "deepseek".into(),
            model: "deepseek-chat".into(),
            request_kind: "chat".into(),
            session_id: Some("s1".into()),
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
        },
        UsageRecord {
            created_at_ms: today_start + 2_000,
            provider: "deepseek".into(),
            model: "deepseek-chat".into(),
            request_kind: "chat".into(),
            session_id: Some("s1".into()),
            prompt_tokens: 50,
            completion_tokens: 10,
            total_tokens: 0, // filled from prompt + completion
        },
        UsageRecord {
            created_at_ms: today_start - 2 * day_ms + 5_000,
            provider: "custom".into(),
            model: "gpt-4o".into(),
            request_kind: "chat".into(),
            session_id: None,
            prompt_tokens: 200,
            completion_tokens: 50,
            total_tokens: 250,
        },
        // Outside a 7-day window but inside 30 days.
        UsageRecord {
            created_at_ms: today_start - 20 * day_ms,
            provider: "deepseek".into(),
            model: "deepseek-reasoner".into(),
            request_kind: "chat".into(),
            session_id: None,
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
        },
    ];
    for record in &records {
        record_usage(&conn, record).unwrap();
    }

    let week = usage_summary(&conn, 7, now).unwrap();
    assert_eq!(week.days, 7);
    assert_eq!(week.daily.len(), 7);
    assert_eq!(week.totals.requests, 3);
    assert_eq!(week.totals.prompt_tokens, 350);
    assert_eq!(week.totals.completion_tokens, 80);
    assert_eq!(week.totals.total_tokens, 430);
    assert_eq!(week.daily[6].date, znotes_core::ai::usage::date_for_day(today));
    assert_eq!(week.daily[6].requests, 2);
    assert_eq!(week.daily[6].total_tokens, 180);
    assert_eq!(week.daily[4].requests, 1);
    assert_eq!(week.daily[4].total_tokens, 250);
    assert_eq!(week.daily[0].requests, 0);
    assert_eq!(week.by_model.len(), 2);
    assert_eq!(week.by_model[0].model, "gpt-4o");
    assert_eq!(week.by_model[0].total_tokens, 250);
    assert_eq!(week.by_model[1].model, "deepseek-chat");
    assert_eq!(week.by_model[1].requests, 2);
    assert_eq!(week.by_model[1].total_tokens, 180);

    let month = usage_summary(&conn, 30, now).unwrap();
    assert_eq!(month.totals.requests, 4);
    assert_eq!(month.totals.total_tokens, 445);
    assert_eq!(month.by_model.len(), 3);

    // Empty database yields a zero-filled range.
    let (_dir2, _db2, empty) = temp_db();
    let empty_summary = usage_summary(&empty, 7, now).unwrap();
    assert_eq!(empty_summary.totals.requests, 0);
    assert_eq!(empty_summary.daily.len(), 7);
    assert!(empty_summary.by_model.is_empty());
}

/* -------------------------------------------------------------------------- */
/* Preferences                                                                 */
/* -------------------------------------------------------------------------- */

#[test]
fn preferences_round_trip_through_the_vault_file_and_normalise() {
    let dir = tempdir().unwrap();
    let missing = load_preferences(dir.path());
    assert_eq!(missing.editor, EditorPreferences::default());
    assert_eq!(missing.ai.provider, "deepseek");
    assert_eq!(missing.theme, None);

    let mut prefs = Preferences {
        theme: Some("dark".into()),
        editor: EditorPreferences {
            autosave_delay_ms: 50, // clamped to 200
            snapshot_interval_ms: 999_999, // clamped to 60000
            first_line_indent: true,
        },
        ai: AiConfig {
            api_key: "sk-abc".into(),
            model: "deepseek-reasoner".into(),
            temperature: Some(9.0), // clamped to 2.0
            ..AiConfig::default()
        },
        updated_at: "2026-12-20T00:00:00.000Z".into(),
    };
    prefs.normalize();
    assert_eq!(prefs.editor.autosave_delay_ms, 200);
    assert_eq!(prefs.editor.snapshot_interval_ms, 60_000);
    assert_eq!(prefs.ai.temperature, Some(2.0));
    save_preferences(dir.path(), &prefs).unwrap();
    assert!(znotes_core::ai::preferences_path(dir.path()).exists());
    let loaded = load_preferences(dir.path());
    assert_eq!(loaded, prefs);
    assert_eq!(loaded.ai.api_key, "sk-abc");

    // Corrupt file falls back to defaults instead of failing.
    std::fs::write(znotes_core::ai::preferences_path(dir.path()), b"{broken").unwrap();
    assert_eq!(load_preferences(dir.path()).ai.provider, "deepseek");
}

#[test]
fn preferences_merge_takes_the_newer_document_and_keeps_the_shared_api_key() {
    let older = Preferences {
        theme: Some("light".into()),
        ai: AiConfig { api_key: "sk-old".into(), ..AiConfig::default() },
        updated_at: "2026-12-19T00:00:00.000Z".into(),
        ..Preferences::default()
    };
    let newer = Preferences {
        theme: Some("dark".into()),
        ai: AiConfig { api_key: String::new(), model: "deepseek-reasoner".into(), ..AiConfig::default() },
        updated_at: "2026-12-20T00:00:00.000Z".into(),
        ..Preferences::default()
    };
    // Newer local wins but does not erase the older cloud key.
    let merged = merge_preferences(Some(&older), Some(&newer)).unwrap();
    assert_eq!(merged.theme.as_deref(), Some("dark"));
    assert_eq!(merged.ai.model, "deepseek-reasoner");
    assert_eq!(merged.ai.api_key, "sk-old");
    assert_eq!(merged.updated_at, "2026-12-20T00:00:00.000Z");

    // Older local loses to newer cloud.
    let merged = merge_preferences(Some(&newer), Some(&older)).unwrap();
    assert_eq!(merged.theme.as_deref(), Some("dark"));
    assert_eq!(merged.ai.model, "deepseek-reasoner");

    // Equal stamps keep cloud (mirrors note merging).
    let same_a = Preferences { theme: Some("light".into()), updated_at: "2026-12-20T00:00:00.000Z".into(), ..Preferences::default() };
    let same_b = Preferences { theme: Some("system".into()), updated_at: "2026-12-20T00:00:00.000Z".into(), ..Preferences::default() };
    let merged = merge_preferences(Some(&same_a), Some(&same_b)).unwrap();
    assert_eq!(merged.theme.as_deref(), Some("light"));

    assert!(merge_preferences(None, None).is_none());
    assert_eq!(merge_preferences(None, Some(&older)).unwrap().theme.as_deref(), Some("light"));
}

#[test]
fn agent_stops_after_a_response_when_cancelled_mid_turn() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![Ok(final_response("late", (1, 1)))]);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let calls = std::cell::Cell::new(0);
    let cancel = || {
        calls.set(calls.get() + 1);
        calls.get() > 1
    };
    let mut events = Vec::new();
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("hi")],
        &AgentOptions::default(),
        &mut |event| events.push(event),
        &cancel,
    )
    .unwrap_err();
    assert_eq!(error, AiError::Cancelled);
    assert!(!events.iter().any(|event| matches!(event, AgentEvent::Done { .. })));
}

#[test]
fn replace_in_note_replaces_large_notes_without_reading_the_whole_body() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let filler = "长段落内容用于超过读取截断上限。\n\n".repeat(5000);
    let body = format!(
        "# 大文档\n\n开头段落\n\n## 第一节\n\n重复文本 alpha\n\n中间\n\n重复文本 alpha\n\n## 第二节\n\n唯一标记 UNIQUE_TOKEN 在这里\n\n{filler}末尾唯一标记 TAIL_TOKEN"
    );
    assert!(body.lines().count() > 10_000);
    let created = note::create_note(&conn, Some(folder.id), "长文", Some(&body)).unwrap();
    let id = created.node.id;

    // read_note returns only the first slice of a long note and points the
    // model at ranged reads + edit_note instead of a whole-body rewrite.
    let read = execute_tool(&conn, "read_note", &json!({"note_id": id}).to_string());
    assert!(read.ok);
    let read_payload = parsed(&read);
    assert_eq!(read_payload["truncated"], true);
    assert_eq!(read_payload["start_line"], 1);
    assert_eq!(read_payload["end_line"], znotes_core::ai::READ_NOTE_DEFAULT_LINES);
    assert_eq!(read_payload["next_offset"], znotes_core::ai::READ_NOTE_DEFAULT_LINES + 1);
    assert!(read_payload["total_lines"].as_u64().unwrap() > 10_000);
    assert!(read_payload["content"].as_str().unwrap().starts_with("   1\t# 大文档"));
    assert_eq!(
        read_payload["content"].as_str().unwrap().lines().count(),
        znotes_core::ai::READ_NOTE_DEFAULT_LINES
    );
    assert!(read_payload["hint"].as_str().unwrap().contains("edit_note"));

    // A unique replacement beyond the truncation boundary works without reading.
    let before = note::get_note(&conn, id).unwrap().node.updated_at;
    let replaced = execute_tool(
        &conn,
        "replace_in_note",
        &json!({"note_id": id, "old_text": "TAIL_TOKEN", "new_text": "已替换标记 NEW_TOKEN"}).to_string(),
    );
    assert!(replaced.ok, "{}", replaced.content);
    assert!(replaced.mutated);
    assert_eq!(replaced.note_id, Some(id));
    assert!(replaced.summary.contains("替换笔记《长文》"));
    let payload = parsed(&replaced);
    assert_eq!(payload["replaced"], 1);
    assert_eq!(payload["occurrences"], 1);
    assert!(payload["before"].as_str().unwrap().contains("TAIL_TOKEN"));
    assert!(payload["after"].as_str().unwrap().contains("NEW_TOKEN"));
    let after = note::get_note(&conn, id).unwrap().node.updated_at;
    assert!(after > before);
    let new_body = znotes_core::ai::note_markdown(&conn, id).unwrap();
    assert!(new_body.ends_with("已替换标记 NEW_TOKEN"));
    assert!(!new_body.contains("TAIL_TOKEN"));
    // The search index sees the new text and no longer the replaced one.
    let old_search = execute_tool(&conn, "search_notes", r#"{"query":"TAIL_TOKEN"}"#);
    assert!(parsed(&old_search)["hits"].as_array().unwrap().is_empty());
    let new_search = execute_tool(&conn, "search_notes", r#"{"query":"NEW_TOKEN"}"#);
    assert_eq!(parsed(&new_search)["hits"].as_array().unwrap().len(), 1);
}

#[test]
fn replace_in_note_handles_ambiguity_occurrence_all_heading_and_paragraph_scopes() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = "## 第一节\n\n相同内容\n\n第一段 target\n\n## 第二节\n\n相同内容\n\n第二段 target\n\n第三段 target\n";
    let created = note::create_note(&conn, Some(folder.id), "范围", Some(body)).unwrap();
    let id = created.node.id;
    let call = |args: Value| execute_tool(&conn, "replace_in_note", &args.to_string());
    let text = || znotes_core::ai::note_markdown(&conn, id).unwrap();

    // Ambiguous without occurrence/all: clear error with candidates.
    let ambiguous = call(json!({"note_id": id, "old_text": "相同内容", "new_text": "改后"}));
    assert!(!ambiguous.ok);
    let error = parsed(&ambiguous);
    assert_eq!(error["ok"], false);
    assert_eq!(error["occurrences"], 2);
    assert_eq!(error["matches"].as_array().unwrap().len(), 2);
    assert_eq!(error["matches"][0]["occurrence"], 1);
    assert_eq!(error["matches"][0]["line"], 3);
    assert!(error["matches"][0]["snippet"].as_str().unwrap().contains("相同内容"));
    assert_eq!(error["matches"][1]["line"], 9);
    assert!(ambiguous.summary.contains("替换笔记内容失败"));

    // occurrence replaces only that occurrence.
    let second = call(json!({"note_id": id, "old_text": "相同内容", "new_text": "改后", "occurrence": 2}));
    assert!(second.ok, "{}", second.content);
    assert_eq!(parsed(&second)["replaced"], 1);
    let updated = text();
    assert!(updated.contains("## 第一节\n\n相同内容"));
    assert!(updated.contains("## 第二节\n\n改后"));

    // Out-of-range occurrence reports the total.
    let out_of_range = call(json!({"note_id": id, "old_text": "相同内容", "new_text": "x", "occurrence": 5}));
    assert!(!out_of_range.ok);
    assert_eq!(parsed(&out_of_range)["occurrences"], 1);
    assert!(parsed(&out_of_range)["error"].as_str().unwrap().contains("超出范围"));

    // heading scope only replaces inside that section.
    let heading = call(json!({"note_id": id, "old_text": "target", "new_text": "已改", "heading": "第二节", "occurrence": 1}));
    assert!(heading.ok, "{}", heading.content);
    assert!(parsed(&heading)["scope"].as_str().unwrap().contains("第二节"));
    let updated = text();
    assert!(updated.contains("第一段 target"));
    assert!(updated.contains("第二段 已改"));
    assert!(updated.contains("第三段 target"));

    // Unknown heading returns candidates.
    let bad_heading = call(json!({"note_id": id, "old_text": "target", "new_text": "x", "heading": "不存在"}));
    assert!(!bad_heading.ok);
    let candidates = parsed(&bad_heading)["heading_candidates"].as_array().unwrap().clone();
    assert!(candidates.iter().any(|value| value == "第一节"));
    assert!(candidates.iter().any(|value| value == "第二节"));

    // paragraph scope (1-based blank-line block) targets only that block.
    let paragraph = call(json!({"note_id": id, "old_text": "target", "new_text": "段落改", "paragraph": 7, "all": true}));
    assert!(paragraph.ok, "{}", paragraph.content);
    assert_eq!(parsed(&paragraph)["replaced"], 1);
    let updated = text();
    assert!(updated.contains("第三段 段落改"));
    assert!(updated.contains("第一段 target"));
    assert!(updated.contains("第二段 已改"));
    let bad_paragraph = call(json!({"note_id": id, "old_text": "x", "new_text": "y", "paragraph": 99}));
    assert!(!bad_paragraph.ok);
    assert_eq!(parsed(&bad_paragraph)["paragraph_count"], 7);

    // all=true replaces every match in scope; empty new_text deletes.
    let all = call(json!({"note_id": id, "old_text": "已改", "new_text": "", "all": true}));
    assert!(all.ok, "{}", all.content);
    assert_eq!(parsed(&all)["replaced"], 1);
    assert!(!text().contains("已改"));

    // Invalid arguments and missing text are structured failures.
    assert!(!call(json!({"note_id": id, "old_text": "不存在", "new_text": "x"})).ok);
    assert_eq!(parsed(&call(json!({"note_id": id, "old_text": "x", "new_text": "x"})))["ok"], false);
    assert!(!call(json!({"note_id": id, "old_text": "", "new_text": "x"})).ok);
    assert!(!call(json!({"note_id": id, "old_text": "a", "new_text": "b", "all": true, "occurrence": 1})).ok);
    assert!(!call(json!({"note_id": id, "old_text": "a", "new_text": "b", "heading": "第一节", "paragraph": 1})).ok);
    assert!(!call(json!({"note_id": 999999, "old_text": "a", "new_text": "b"})).ok);
    assert_eq!(znotes_core::ai::tool_display_name("replace_in_note"), "替换笔记内容");
}

#[test]
fn agent_runner_executes_frontend_js_tool_and_reports_note_ids() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![
        Ok(tool_response("call_js", "run_javascript", r#"{"code":"return 1"}"#, (5, 1))),
        Ok(final_response("done", (6, 2))),
    ]);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let mut seen = Vec::new();
    let mut runner = |name: &str, arguments: &str| -> znotes_core::ai::ToolExecution {
        assert_eq!(name, "run_javascript");
        seen.push(arguments.to_string());
        znotes_core::ai::ToolExecution {
            ok: true,
            content: serde_json::json!({"ok": true, "value": "1"}).to_string(),
            summary: "执行代码：返回 1".into(),
            mutated: true,
            note_id: Some(3),
            created_note_id: None,
            note_ids: vec![3, 4],
            images: Vec::new(),
        }
    };
    let mut events = Vec::new();
    let outcome = znotes_core::ai::run_agent_with_runner(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("run")],
        &AgentOptions::default(),
        &mut |event| events.push(event),
        &|| false,
        &mut runner,
    )
    .unwrap();
    assert_eq!(outcome.content, "done");
    assert!(outcome.mutated);
    assert_eq!(seen, vec![r#"{"code":"return 1"}"#.to_string()]);
    assert!(events.iter().any(|event| matches!(
        event,
        AgentEvent::ToolFinished { name, mutated: true, note_ids, .. }
            if name == "run_javascript" && note_ids == &vec![3, 4]
    )));
    let tool_message = &transport.requests[1]["messages"].as_array().unwrap()[3];
    assert_eq!(tool_message["role"], "tool");
    assert!(tool_message["content"].as_str().unwrap().contains("\"value\":\"1\""));
}

/* -------------------------------------------------------------------------- */
/* Codex-style incremental workflow: outline / grep / ranged read / patch      */
/* -------------------------------------------------------------------------- */

#[test]
fn read_note_returns_numbered_line_ranges_with_bounds_and_truncation() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = (1..=500)
        .map(|number| format!("line {number}"))
        .collect::<Vec<_>>()
        .join("\n");
    let created = note::create_note(&conn, Some(folder.id), "行号", Some(&body)).unwrap();
    let id = created.node.id;
    let read = |args: Value| execute_tool(&conn, "read_note", &args.to_string());

    // Default read returns the first 120 numbered lines and reports more.
    let first = parsed(&read(json!({"note_id": id})));
    assert_eq!(first["total_lines"], 500);
    assert_eq!(first["start_line"], 1);
    assert_eq!(first["end_line"], znotes_core::ai::READ_NOTE_DEFAULT_LINES);
    assert_eq!(first["truncated"], true);
    assert_eq!(first["next_offset"], znotes_core::ai::READ_NOTE_DEFAULT_LINES + 1);
    let content = first["content"].as_str().unwrap();
    assert!(content.starts_with("   1\tline 1\n"));
    assert!(content.ends_with(" 120\tline 120"));
    assert_eq!(content.lines().count(), znotes_core::ai::READ_NOTE_DEFAULT_LINES);

    // Offset/limit read a middle slice.
    let middle = parsed(&read(json!({"note_id": id, "offset": 121, "limit": 100})));
    assert_eq!(middle["start_line"], 121);
    assert_eq!(middle["end_line"], 220);
    assert_eq!(middle["truncated"], true);
    assert!(middle["content"].as_str().unwrap().starts_with(" 121\tline 121"));
    assert_eq!(middle["content"].as_str().unwrap().lines().count(), 100);

    // The tail slice is not truncated and has no next_offset.
    let tail = parsed(&read(json!({"note_id": id, "offset": 490, "limit": 50})));
    assert_eq!(tail["start_line"], 490);
    assert_eq!(tail["end_line"], 500);
    assert_eq!(tail["truncated"], false);
    assert!(tail.get("next_offset").is_none());
    assert_eq!(tail["content"].as_str().unwrap().lines().count(), 11);

    // Limits above READ_NOTE_MAX_LINES are clamped and reported.
    let clamped = parsed(&read(json!({"note_id": id, "offset": 1, "limit": 1000})));
    assert_eq!(clamped["limit"], znotes_core::ai::READ_NOTE_MAX_LINES);
    assert_eq!(clamped["limit_clamped"], true);
    assert_eq!(clamped["end_line"], znotes_core::ai::READ_NOTE_MAX_LINES);
    assert_eq!(clamped["truncated"], true);

    // Out-of-range and invalid bounds return structured errors.
    let beyond = read(json!({"note_id": id, "offset": 501}));
    assert!(!beyond.ok);
    assert_eq!(parsed(&beyond)["total_lines"], 500);
    assert!(!read(json!({"note_id": id, "offset": 0})).ok);
    assert!(!read(json!({"note_id": id, "limit": 0})).ok);
    assert_eq!(znotes_core::ai::tool_display_name("read_note"), "读取笔记范围");

    // An empty note reads cleanly as zero lines.
    let empty = note::create_note(&conn, Some(folder.id), "空", Some("")).unwrap();
    let empty_read = parsed(&read(json!({"note_id": empty.node.id})));
    assert_eq!(empty_read["total_lines"], 0);
    assert_eq!(empty_read["content"], "");
    assert_eq!(empty_read["truncated"], false);
}

#[test]
fn search_note_supports_literal_and_regex_queries_with_line_context() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = "line one Alpha\nline two beta\nline three ALPHA alpha\nline four gamma\n";
    let created = note::create_note(&conn, Some(folder.id), "搜索", Some(body)).unwrap();
    let id = created.node.id;
    let search = |args: Value| execute_tool(&conn, "search_note", &args.to_string());

    // Literal, case-insensitive by default, with context lines.
    let literal_result = search(json!({"note_id": id, "query": "alpha", "context": 1}));
    assert!(literal_result.ok, "{}", literal_result.content);
    let literal = parsed(&literal_result);
    assert_eq!(literal["match_count"], 3);
    assert_eq!(literal["returned"], 3);
    assert_eq!(literal["truncated"], false);
    let matches = literal["matches"].as_array().unwrap();
    assert_eq!(matches[0]["line"], 1);
    assert_eq!(matches[0]["column"], 10);
    assert_eq!(matches[0]["end_column"], 15);
    assert!(matches[0]["before"].as_array().unwrap().is_empty());
    assert_eq!(matches[0]["after"][0], "line two beta");
    assert_eq!(matches[1]["line"], 3);
    assert_eq!(matches[1]["column"], 12);
    assert_eq!(matches[2]["line"], 3);
    assert_eq!(matches[2]["column"], 18);
    assert_eq!(matches[2]["before"][0], "line two beta");
    assert_eq!(matches[2]["after"][0], "line four gamma");
    assert!(literal_result.summary.contains("3 处匹配"));

    // Case-sensitive narrows to the exact casing.
    let sensitive = parsed(&search(json!({"note_id": id, "query": "Alpha", "case_sensitive": true})));
    assert_eq!(sensitive["match_count"], 1);
    assert_eq!(sensitive["matches"][0]["line"], 1);

    // Regex mode.
    let regex = parsed(&search(json!({"note_id": id, "query": "line (one|three)", "regex": true})));
    assert_eq!(regex["match_count"], 2);
    assert_eq!(regex["matches"][0]["line"], 1);
    assert_eq!(regex["matches"][1]["line"], 3);
    let invalid = search(json!({"note_id": id, "query": "(unclosed", "regex": true}));
    assert!(!invalid.ok);
    assert!(parsed(&invalid)["error"].as_str().unwrap().contains("正则表达式无效"));

    // No matches, empty query and truncation by limit.
    let none = parsed(&search(json!({"note_id": id, "query": "missing"})));
    assert_eq!(none["match_count"], 0);
    assert!(none["matches"].as_array().unwrap().is_empty());
    assert!(!search(json!({"note_id": id, "query": ""})).ok);
    let limited = parsed(&search(json!({"note_id": id, "query": "alpha", "limit": 1})));
    assert_eq!(limited["match_count"], 3);
    assert_eq!(limited["returned"], 1);
    assert_eq!(limited["truncated"], true);
    assert_eq!(znotes_core::ai::tool_display_name("search_note"), "搜索笔记");
}

#[test]
fn get_note_outline_lists_headings_with_line_numbers() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = "# 标题一\n\n正文\n\n## 子标题\n\n更多\n\n```md\n# 代码里的标题\n```\n\n# 标题二\n\n结尾";
    let created = note::create_note(&conn, Some(folder.id), "大纲", Some(body)).unwrap();
    let id = created.node.id;
    let outline = parsed(&execute_tool(&conn, "get_note_outline", &json!({"note_id": id}).to_string()));
    assert_eq!(outline["total_lines"], 15);
    assert_eq!(outline["heading_count"], 3);
    let headings = outline["headings"].as_array().unwrap();
    assert_eq!(headings[0]["level"], 1);
    assert_eq!(headings[0]["title"], "标题一");
    assert_eq!(headings[0]["line"], 1);
    assert_eq!(headings[0]["end_line"], 12);
    assert_eq!(headings[1]["level"], 2);
    assert_eq!(headings[1]["title"], "子标题");
    assert_eq!(headings[1]["line"], 5);
    assert_eq!(headings[1]["end_line"], 12);
    assert_eq!(headings[2]["title"], "标题二");
    assert_eq!(headings[2]["line"], 13);
    assert_eq!(headings[2]["end_line"], 15);

    let plain = note::create_note(&conn, Some(folder.id), "无标题", Some("只有正文\n第二行")).unwrap();
    let empty = parsed(&execute_tool(&conn, "get_note_outline", &json!({"note_id": plain.node.id}).to_string()));
    assert_eq!(empty["heading_count"], 0);
    assert!(empty["hint"].as_str().unwrap().contains("search_note"));
    assert_eq!(znotes_core::ai::tool_display_name("get_note_outline"), "查看大纲");
}

#[test]
fn edit_note_enforces_unique_match_with_candidates_and_returns_diff() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = "# 第一节\n\n相同内容\n\n第一段 target\n\n## 第二节\n\n相同内容\n\n第二段 target\n\n## 第三节\n\n重复 重复\n";
    let created = note::create_note(&conn, Some(folder.id), "补丁", Some(body)).unwrap();
    let id = created.node.id;
    let edit = |args: Value| execute_tool(&conn, "edit_note", &args.to_string());
    let text = || znotes_core::ai::note_markdown(&conn, id).unwrap();

    // Ambiguous matches: error with candidate line numbers + context.
    let ambiguous = edit(json!({"note_id": id, "old_string": "相同内容", "new_string": "改后"}));
    assert!(!ambiguous.ok);
    let error = parsed(&ambiguous);
    assert_eq!(error["ok"], false);
    assert_eq!(error["occurrences"], 2);
    let matches = error["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 2);
    assert_eq!(matches[0]["line"], 3);
    assert_eq!(matches[1]["line"], 9);
    assert!(matches[0]["snippet"].as_str().unwrap().contains("相同内容"));
    assert_eq!(matches[0]["before"][0], "");
    assert_eq!(matches[0]["after"][0], "");
    assert!(ambiguous.summary.contains("编辑笔记补丁失败"));
    assert_eq!(text(), body);

    // Zero matches: error with fuzzy candidate lines + heading outline.
    let missing = edit(json!({"note_id": id, "old_string": "相同内容但不完全一样", "new_string": "x"}));
    assert!(!missing.ok);
    let error = parsed(&missing);
    assert_eq!(error["occurrences"], 0);
    let candidates = error["candidates"].as_array().unwrap();
    assert!(!candidates.is_empty());
    assert_eq!(candidates[0]["line"], 3);
    assert!(candidates[0]["text"].as_str().unwrap().contains("相同内容"));
    assert_eq!(candidates[0]["after"][0], "");
    let headings = error["headings"].as_array().unwrap();
    assert!(headings.iter().any(|heading| heading["title"] == "第一节" && heading["line"] == 1));
    assert_eq!(text(), body);

    // Unique match replaces and returns changed lines + diff.
    let before = note::get_note(&conn, id).unwrap().node.updated_at;
    let unique = edit(json!({"note_id": id, "old_string": "第一段 target", "new_string": "第一段 已修改"}));
    assert!(unique.ok, "{}", unique.content);
    assert!(unique.mutated);
    let payload = parsed(&unique);
    assert_eq!(payload["replaced"], 1);
    assert_eq!(payload["occurrences"], 1);
    assert_eq!(payload["old_start_line"], 5);
    assert_eq!(payload["new_start_line"], 5);
    assert_eq!(payload["changed_lines"][0]["old_line"], 5);
    assert_eq!(payload["changed_lines"][0]["new_line"], 5);
    let diff = payload["diff"].as_str().unwrap();
    assert!(diff.contains("@@ -5,1 +5,1 @@"));
    assert!(diff.contains("-第一段 target"));
    assert!(diff.contains("+第一段 已修改"));
    assert!(diff.contains(" 相同内容"));
    assert!(payload["after"].as_str().unwrap().contains("第一段 已修改"));
    let after = note::get_note(&conn, id).unwrap().node.updated_at;
    assert!(after > before);
    assert!(unique.summary.contains("编辑笔记《补丁》"));
    assert!(text().contains("第一段 已修改"));

    // replace_all replaces every match in scope.
    let all = edit(json!({"note_id": id, "old_string": "重复", "new_string": "改", "replace_all": true}));
    assert!(all.ok, "{}", all.content);
    assert_eq!(parsed(&all)["replaced"], 2);
    assert_eq!(parsed(&all)["occurrences"], 2);
    assert!(!text().contains("重复"));
    assert!(text().contains("改 改"));

    // heading scope disambiguates repeated text.
    let heading = edit(json!({"note_id": id, "old_string": "相同内容", "new_string": "只改第二节", "heading": "第二节"}));
    assert!(heading.ok, "{}", heading.content);
    let scoped = text();
    assert!(scoped.contains("# 第一节\n\n相同内容"));
    assert!(scoped.contains("## 第二节\n\n只改第二节"));

    // Line range scope (1-based inclusive) selects only that range.
    let ranged = edit(json!({"note_id": id, "old_string": "相同内容", "new_string": "按行修改", "start_line": 2, "end_line": 4}));
    assert!(ranged.ok, "{}", ranged.content);
    assert!(parsed(&ranged)["scope"].as_str().unwrap().contains("第 2–4 行"));
    assert!(text().contains("按行修改"));

    // Multi-line replacement and deletion.
    let multiline = edit(json!({"note_id": id, "old_string": "第一段 已修改\n\n## 第二节", "new_string": "合并段落"}));
    assert!(multiline.ok, "{}", multiline.content);
    assert!(text().contains("合并段落\n\n只改第二节"));
    assert!(!text().contains("第一段 已修改"));
    let deleted = edit(json!({"note_id": id, "old_string": "第二段 target", "new_string": ""}));
    assert!(deleted.ok, "{}", deleted.content);
    assert!(!text().contains("第二段 target"));
    assert!(parsed(&deleted)["diff"].as_str().unwrap().contains("-第二段 target"));

    // Invalid arguments and out-of-range scopes are structured failures.
    assert!(!edit(json!({"note_id": id, "old_string": "x", "new_string": "x"})).ok);
    assert!(!edit(json!({"note_id": id, "old_string": "", "new_string": "x"})).ok);
    let out_of_range = edit(json!({"note_id": id, "old_string": "x", "new_string": "y", "start_line": 999}));
    assert!(!out_of_range.ok);
    assert!(parsed(&out_of_range)["total_lines"].as_u64().unwrap() > 0);
    assert!(!edit(json!({"note_id": id, "old_string": "x", "new_string": "y", "start_line": 3, "end_line": 2})).ok);
    assert!(!edit(json!({"note_id": id, "old_string": "x", "new_string": "y", "end_line": 2})).ok);
    assert!(!edit(json!({"note_id": id, "old_string": "x", "new_string": "y", "heading": "第一节", "start_line": 1})).ok);
    assert!(!edit(json!({"note_id": 999999, "old_string": "x", "new_string": "y"})).ok);
    assert_eq!(znotes_core::ai::tool_display_name("edit_note"), "编辑笔记补丁");
}

#[test]
fn agent_loop_runs_search_outline_read_edit_workflow_and_reports_mutations() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = "# 计划\n\n第一项：旧内容\n\n第二项：保留\n";
    let created = note::create_note(&conn, Some(folder.id), "计划", Some(body)).unwrap();
    let id = created.node.id;
    let mut transport = MockTransport::new(vec![
        Ok(tool_response("c1", "get_note_outline", &json!({"note_id": id}).to_string(), (5, 2))),
        Ok(tool_response("c2", "search_note", &json!({"note_id": id, "query": "旧内容"}).to_string(), (8, 2))),
        Ok(tool_response("c3", "read_note", &json!({"note_id": id, "offset": 1, "limit": 3}).to_string(), (10, 2))),
        Ok(tool_response(
            "c4",
            "edit_note",
            &json!({"note_id": id, "old_string": "第一项：旧内容", "new_string": "第一项：新内容"}).to_string(),
            (12, 2),
        )),
        Ok(tool_response("c5", "read_note", &json!({"note_id": id, "offset": 1, "limit": 3}).to_string(), (14, 2))),
        Ok(final_response("已更新第一项。", (16, 4))),
    ]);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let mut events = Vec::new();
    let outcome = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("把第一项改成新内容")],
        &AgentOptions::default(),
        &mut |event| events.push(event),
        &|| false,
    )
    .unwrap();
    assert_eq!(outcome.content, "已更新第一项。");
    assert!(outcome.mutated);
    assert_eq!(outcome.steps, 6);
    assert_eq!(outcome.usages.len(), 6);
    assert!(events.iter().any(|event| matches!(
        event,
        AgentEvent::ToolFinished { name, mutated: true, note_id: Some(touched), .. }
            if name == "edit_note" && *touched == id
    )));
    // The edit tool result (fed back to the model) carries the diff.
    let edit_tool_message = &transport.requests[4]["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(edit_tool_message["role"], "tool");
    assert!(edit_tool_message["content"].as_str().unwrap().contains("+第一项：新内容"));
    let body_after = znotes_core::ai::note_markdown(&conn, id).unwrap();
    assert!(body_after.contains("第一项：新内容"));
    assert!(body_after.contains("第二项：保留"));
}

#[test]
fn agent_loop_completes_more_than_eight_tool_rounds() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let created = note::create_note(&conn, Some(folder.id), "多步", Some("a\nb\nc")).unwrap();
    let mut responses: Vec<Result<ChatResponse, AiError>> = Vec::new();
    for index in 1..=12u64 {
        responses.push(Ok(tool_response(
            &format!("call_{index}"),
            "read_note",
            &json!({"note_id": created.node.id, "offset": 1, "limit": index}).to_string(),
            (2, 1),
        )));
    }
    responses.push(Ok(final_response("多步完成。", (3, 2))));
    let mut transport = MockTransport::new(responses);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let mut events = Vec::new();
    let outcome = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("多读几次")],
        &AgentOptions::default(),
        &mut |event| events.push(event),
        &|| false,
    )
    .unwrap();
    assert_eq!(outcome.content, "多步完成。");
    assert_eq!(outcome.steps, 13);
    assert_eq!(outcome.usages.len(), 13);
    assert_eq!(transport.requests.len(), 13);
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, AgentEvent::ToolFinished { ok: true, .. }))
            .count(),
        12
    );
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event, AgentEvent::Usage { .. }))
            .count(),
        13
    );
    assert!(events.iter().any(|event| matches!(event, AgentEvent::Done { .. })));
    assert_eq!(znotes_core::ai::agent::MAX_AGENT_STEPS, 64);
}

#[test]
fn agent_loop_stops_on_repeated_identical_tool_calls() {
    let (_dir, _db, conn) = temp_db();
    let responses = (0..6)
        .map(|index| Ok(tool_response(&format!("c{index}"), "list_folders", "{}", (1, 1))))
        .collect();
    let mut transport = MockTransport::new(responses);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("loop")],
        &AgentOptions::default(),
        &mut |_| {},
        &|| false,
    )
    .unwrap_err();
    assert!(
        matches!(error, AiError::Budget(ref message) if message.contains("重复调用") && message.contains("查看文件夹")),
        "unexpected: {error:?}"
    );
    assert_eq!(
        transport.requests.len(),
        znotes_core::ai::agent::MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS
    );
}

#[test]
fn agent_loop_enforces_token_and_time_budgets() {
    let (_dir, _db, conn) = temp_db();
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };

    // Token budget: 20 + 20 exceeds the 25-token budget on the second call.
    let mut transport = MockTransport::new(vec![
        Ok(tool_response("c1", "list_folders", "{}", (10, 10))),
        Ok(final_response("ok", (10, 10))),
    ]);
    let options = AgentOptions { max_total_tokens: 25, ..Default::default() };
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("hi")],
        &options,
        &mut |_| {},
        &|| false,
    )
    .unwrap_err();
    assert!(
        matches!(error, AiError::Budget(ref message) if message.contains("tokens")),
        "unexpected: {error:?}"
    );
    assert_eq!(transport.requests.len(), 2);

    // Time budget: the transport takes longer than the allowed wall clock.
    let mut slow = MockTransport::new(vec![Ok(final_response("late", (1, 1)))]);
    slow.delay_ms = 15;
    let options = AgentOptions { max_duration_ms: 1, ..Default::default() };
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut slow,
        &config,
        &[ChatMessage::user("hi")],
        &options,
        &mut |_| {},
        &|| false,
    )
    .unwrap_err();
    assert!(
        matches!(error, AiError::Budget(ref message) if message.contains("时间上限")),
        "unexpected: {error:?}"
    );
}

#[test]
fn agent_loop_cancels_mid_tool_loop() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![
        Ok(tool_response("c1", "list_folders", "{}", (1, 1))),
        Ok(final_response("never", (1, 1))),
    ]);
    let config = AiConfig { api_key: "sk-test".into(), ..AiConfig::default() };
    let cancelled = std::cell::Cell::new(false);
    let mut events = Vec::new();
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("stop")],
        &AgentOptions::default(),
        &mut |event| {
            if matches!(event, AgentEvent::ToolFinished { .. }) {
                cancelled.set(true);
            }
            events.push(event);
        },
        &|| cancelled.get(),
    )
    .unwrap_err();
    assert_eq!(error, AiError::Cancelled);
    assert_eq!(transport.requests.len(), 1);
    assert!(events
        .iter()
        .any(|event| matches!(event, AgentEvent::ToolFinished { name, .. } if name == "list_folders")));
    assert!(!events.iter().any(|event| matches!(event, AgentEvent::Done { .. })));
}

/* -------------------------------------------------------------------------- */
/* Multimodal image input + view_note_image                                    */
/* -------------------------------------------------------------------------- */

const TINY_PNG: &[u8] = b"\x89PNG\r\n\x1a\nznotes-ai-image-fixture";
const TINY_PNG_DATA_URL: &str =
    "data:image/png;base64,iVBORw0KGgp6bm90ZXMtYWktaW1hZ2UtZml4dHVyZQ==";

#[test]
fn chat_message_with_images_builds_openai_multimodal_content_parts() {
    let message = ChatMessage::user_with_images(
        "最后一行我插入了一张图片你能看到吗",
        vec![TINY_PNG_DATA_URL.to_string()],
    );
    let wire = message.to_wire();
    assert_eq!(wire["role"], "user");
    let parts = wire["content"].as_array().expect("content is an array");
    assert_eq!(parts.len(), 2);
    assert_eq!(parts[0], json!({ "type": "text", "text": "最后一行我插入了一张图片你能看到吗" }));
    assert_eq!(
        parts[1],
        json!({ "type": "image_url", "image_url": { "url": TINY_PNG_DATA_URL } })
    );

    // Image-only messages omit the text part; plain messages stay strings.
    let image_only = ChatMessage::user_with_images("", vec![TINY_PNG_DATA_URL.to_string()]);
    let parts = image_only.to_wire()["content"].as_array().unwrap().clone();
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0]["type"], "image_url");
    assert_eq!(ChatMessage::user("hi").to_wire()["content"], "hi");

    let config = AiConfig { api_key: "k".into(), ..AiConfig::default() };
    let body = build_chat_body(&config, &[message], None, false);
    assert_eq!(body["messages"][0]["content"][1]["image_url"]["url"], TINY_PNG_DATA_URL);
}

#[test]
fn history_messages_preserve_user_images_and_allow_image_only_turns() {
    let history = vec![
        ChatMessage::user_with_images("看图", vec![TINY_PNG_DATA_URL.to_string()]),
        ChatMessage::user_with_images("", vec![TINY_PNG_DATA_URL.to_string()]),
        ChatMessage {
            role: "assistant".into(),
            content: Some("好的".into()),
            images: vec![TINY_PNG_DATA_URL.to_string()],
            ..ChatMessage::default()
        },
    ];
    let kept = znotes_core::ai::history_messages(&history);
    assert_eq!(kept.len(), 3);
    assert_eq!(kept[0].images, vec![TINY_PNG_DATA_URL.to_string()]);
    assert_eq!(kept[1].content.as_deref(), Some(""));
    assert_eq!(kept[1].images.len(), 1);
    assert!(kept[2].images.is_empty(), "assistant messages never carry images");
}

#[test]
fn image_data_url_validation_accepts_supported_formats_and_rejects_bad_ones() {
    use znotes_core::ai::validate_image_data_url;
    assert!(validate_image_data_url(TINY_PNG_DATA_URL).is_ok());
    assert!(validate_image_data_url("data:image/jpeg;base64,/9j/4AAQ").is_ok());
    assert!(validate_image_data_url("data:image/webp;base64,UklGRg==").is_ok());
    assert!(validate_image_data_url("data:image/gif;base64,R0lGODlh").is_ok());
    assert!(validate_image_data_url("data:image/svg+xml;base64,PHN2Zz4=").unwrap_err().contains("只支持"));
    assert!(validate_image_data_url("data:text/plain;base64,aGk=").unwrap_err().contains("只支持"));
    assert!(validate_image_data_url("https://example.com/a.png").unwrap_err().contains("格式无效"));
    assert!(validate_image_data_url("data:image/png;base64,").unwrap_err().contains("格式无效"));
    assert!(validate_image_data_url("data:image/png;base64,@@@").unwrap_err().contains("格式无效"));
    let huge = format!("data:image/png;base64,{}", "A".repeat(4_000_001));
    assert!(validate_image_data_url(&huge).unwrap_err().contains("过大"));
}

#[test]
fn agent_loop_injects_tool_images_as_multimodal_user_message() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let created = note::create_note(&conn, Some(folder.id), "九九乘法表", Some("第一行\n\n![结果](assets/table.png)")).unwrap();
    let id = created.node.id;
    let mut transport = MockTransport::new(vec![
        Ok(tool_response(
            "call_img",
            "view_note_image",
            &json!({"note_id": id, "href": "assets/table.png"}).to_string(),
            (10, 2),
        )),
        Ok(final_response("我看到了图片：最后一行是一张九九乘法表。", (20, 5))),
    ]);
    let config = AiConfig {
        provider: "custom".into(),
        base_url: "http://127.0.0.1:1".into(),
        api_key: "sk-test".into(),
        model: "gpt-4o".into(),
        supports_images: true,
        ..AiConfig::default()
    };
    let mut runner = |name: &str, arguments: &str| -> znotes_core::ai::ToolExecution {
        if name == "view_note_image" {
            znotes_core::ai::ToolExecution {
                ok: true,
                content: json!({"ok": true, "attached": true, "hint": "图片已附带"}).to_string(),
                summary: "查看笔记《九九乘法表》图片：table.png".into(),
                mutated: false,
                note_id: Some(id),
                created_note_id: None,
                note_ids: vec![id],
                images: vec![TINY_PNG_DATA_URL.to_string()],
            }
        } else {
            execute_tool(&conn, name, arguments)
        }
    };
    let mut events = Vec::new();
    let outcome = znotes_core::ai::run_agent_with_runner(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("最后一行我插入了一个图片你能看到吗")],
        &AgentOptions::default(),
        &mut |event| events.push(event),
        &|| false,
        &mut runner,
    )
    .unwrap();
    assert_eq!(outcome.steps, 2);
    assert!(outcome.content.contains("我看到了图片"));
    // The second provider request carries the tool result followed by a user
    // message whose content array includes the image_url data URL.
    let messages = transport.requests[1]["messages"].as_array().unwrap();
    let tool_index = messages
        .iter()
        .position(|message| message["role"] == "tool")
        .expect("tool result message");
    assert_eq!(messages[tool_index]["tool_call_id"], "call_img");
    let image_message = &messages[tool_index + 1];
    assert_eq!(image_message["role"], "user");
    let content = image_message["content"].as_array().expect("multimodal content parts");
    assert_eq!(content[0]["type"], "text");
    assert!(content[0]["text"].as_str().unwrap().contains("view_note_image"));
    assert_eq!(content[1]["type"], "image_url");
    assert_eq!(content[1]["image_url"]["url"], TINY_PNG_DATA_URL);
    assert!(events.iter().any(|event| matches!(
        event,
        AgentEvent::ToolFinished { name, ok: true, .. } if name == "view_note_image"
    )));
}

#[test]
fn agent_loop_skips_tool_images_when_model_does_not_support_images() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![
        Ok(tool_response("c1", "view_note_image", r#"{"note_id":1}"#, (5, 1))),
        Ok(final_response("看不到图片", (6, 1))),
    ]);
    let config = AiConfig {
        provider: "custom".into(),
        base_url: "http://127.0.0.1:1".into(),
        api_key: "sk-test".into(),
        model: "deepseek-chat".into(),
        supports_images: false,
        ..AiConfig::default()
    };
    let mut runner = |_name: &str, _args: &str| -> znotes_core::ai::ToolExecution {
        znotes_core::ai::ToolExecution {
            ok: true,
            content: "{}".into(),
            summary: "图片".into(),
            mutated: false,
            note_id: None,
            created_note_id: None,
            note_ids: Vec::new(),
            images: vec![TINY_PNG_DATA_URL.to_string()],
        }
    };
    let outcome = znotes_core::ai::run_agent_with_runner(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user("看图")],
        &AgentOptions::default(),
        &mut |_| {},
        &|| false,
        &mut runner,
    )
    .unwrap();
    assert_eq!(outcome.steps, 2);
    let messages = transport.requests[1]["messages"].as_array().unwrap();
    assert!(!messages.iter().any(|message| message["content"].is_array()));
}

#[test]
fn agent_reports_friendly_error_when_model_rejects_images() {
    let (_dir, _db, conn) = temp_db();
    let mut transport = MockTransport::new(vec![Err(AiError::Http {
        status: 400,
        message: "unknown variant `image_url`, expected `text`".into(),
    })]);
    let config = AiConfig {
        provider: "custom".into(),
        base_url: "http://127.0.0.1:1".into(),
        api_key: "sk-test".into(),
        model: "text-only".into(),
        supports_images: true,
        ..AiConfig::default()
    };
    let error = znotes_core::ai::run_agent(
        &conn,
        &mut transport,
        &config,
        &[ChatMessage::user_with_images("看图", vec![TINY_PNG_DATA_URL.to_string()])],
        &AgentOptions::default(),
        &mut |_| {},
        &|| false,
    )
    .unwrap_err();
    let message = error.to_string();
    assert!(message.contains("当前模型不支持图片输入"), "{message}");
    assert!(message.contains("image_url"), "{message}");
}

#[test]
fn read_note_hints_images_and_view_note_image_reads_attachment_blob() {
    use znotes_core::attachments::{import_attachment, note_directory};
    use znotes_core::recovery::save_note_body;
    let (dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let created = note::create_note(&conn, Some(folder.id), "九九乘法表", Some("第一行")).unwrap();
    let id = created.node.id;
    let note_dir = note_directory(&conn, id, "notes").unwrap();
    let imported = import_attachment(&conn, dir.path(), id, &note_dir, "乘法表.png", TINY_PNG).unwrap();
    let body = format!("# 九九乘法表\n\n最后一行：\n\n![乘法表]({}#znotes-w=300)\n", imported.href);
    save_note_body(&conn, id, &body, None).unwrap();

    // read_note returns the Markdown reference text plus an image hint, never
    // auto-attaching image data.
    let read = execute_tool(&conn, "read_note", &json!({"note_id": id}).to_string());
    assert!(read.ok, "{}", read.content);
    assert!(read.images.is_empty());
    let payload = parsed(&read);
    assert_eq!(payload["images"][0]["href"], imported.href.as_str());
    assert!(payload["image_hint"].as_str().unwrap().contains("view_note_image"));
    assert!(payload["content"].as_str().unwrap().contains("![乘法表]("));

    // view_note_image by href returns a PNG data URL with the original bytes.
    let view = execute_tool(
        &conn,
        "view_note_image",
        &json!({"note_id": id, "href": imported.href}).to_string(),
    );
    assert!(view.ok, "{}", view.content);
    assert_eq!(view.images.len(), 1);
    let expected_url = format!("data:image/png;base64,{}", znotes_core::ai::base64_encode(TINY_PNG));
    assert_eq!(view.images[0], expected_url);
    let view_payload = parsed(&view);
    assert_eq!(view_payload["attached"], true);
    assert_eq!(view_payload["mime"], "image/png");
    assert_eq!(view_payload["filename"], imported.filename.as_str());
    assert_eq!(znotes_core::ai::tool_display_name("view_note_image"), "查看图片");

    // By index (1-based) and by bare file name resolve to the same image.
    let by_index = execute_tool(&conn, "view_note_image", &json!({"note_id": id, "index": 1}).to_string());
    assert!(by_index.ok, "{}", by_index.content);
    assert_eq!(by_index.images, view.images);
    let by_name = execute_tool(
        &conn,
        "view_note_image",
        &json!({"note_id": id, "href": imported.filename}).to_string(),
    );
    assert!(by_name.ok, "{}", by_name.content);
    assert_eq!(by_name.images, view.images);

    // Missing attachment, out-of-range index and empty notes are friendly failures.
    let missing = execute_tool(
        &conn,
        "view_note_image",
        &json!({"note_id": id, "href": "assets/not-there.png"}).to_string(),
    );
    assert!(!missing.ok);
    assert!(parsed(&missing)["error"].as_str().unwrap().contains("未找到"));
    assert!(missing.images.is_empty());
    let out_of_range = execute_tool(&conn, "view_note_image", &json!({"note_id": id, "index": 9}).to_string());
    assert!(!out_of_range.ok);
    assert!(parsed(&out_of_range)["error"].as_str().unwrap().contains("超出范围"));

    let plain = note::create_note(&conn, Some(folder.id), "纯文本", Some("没有图片")).unwrap();
    let none = execute_tool(&conn, "view_note_image", &json!({"note_id": plain.node.id}).to_string());
    assert!(!none.ok);
    assert!(parsed(&none)["error"].as_str().unwrap().contains("没有图片"));
    // Plain-text notes read back without any image metadata or attachment.
    let plain_read = execute_tool(&conn, "read_note", &json!({"note_id": plain.node.id}).to_string());
    assert!(plain_read.ok);
    assert!(plain_read.images.is_empty());
    assert!(parsed(&plain_read).get("images").is_none());

    // Model marked as not supporting images: clear failure instead of a data URL.
    let disabled = znotes_core::ai::execute_tool_with_options(
        &conn,
        "view_note_image",
        &json!({"note_id": id}).to_string(),
        false,
    );
    assert!(!disabled.ok);
    assert!(disabled.images.is_empty());
    assert!(parsed(&disabled)["error"].as_str().unwrap().contains("不支持图片"));
}

#[test]
fn view_note_image_rejects_oversized_and_unsupported_attachments() {
    let (dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let created = note::create_note(&conn, Some(folder.id), "大图", Some("正文")).unwrap();
    let id = created.node.id;
    let big = vec![1u8; 4 * 1024 * 1024 + 16];
    znotes_core::db::insert_blob(&conn, "hash-big", Some("image/png"), big.len() as i64, &big).unwrap();
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, blob_hash, mime, size, path) \
         VALUES ('uid-big', ?1, 'hash-big', 'hash-big', 'image/png', ?2, '.znotes/cache/attachments/1/assets/big.png')",
        rusqlite::params![id, big.len() as i64],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO attachments (uid, node_id, hash, mime, size, path) \
         VALUES ('uid-svg', ?1, 'hash-svg', 'image/svg+xml', 12, '.znotes/cache/attachments/1/assets/vec.svg')",
        rusqlite::params![id],
    )
    .unwrap();
    let body = "![大图](assets/big.png)\n\n![矢量](assets/vec.svg)\n";
    znotes_core::recovery::save_note_body(&conn, id, body, None).unwrap();

    let oversized = execute_tool(
        &conn,
        "view_note_image",
        &json!({"note_id": id, "href": "assets/big.png"}).to_string(),
    );
    assert!(!oversized.ok);
    assert!(parsed(&oversized)["error"].as_str().unwrap().contains("过大"));
    assert!(oversized.images.is_empty());

    let unsupported = execute_tool(
        &conn,
        "view_note_image",
        &json!({"note_id": id, "href": "assets/vec.svg"}).to_string(),
    );
    assert!(!unsupported.ok);
    assert!(parsed(&unsupported)["error"].as_str().unwrap().contains("不支持的图片格式"));
    let _ = dir;
}

#[test]
fn view_note_image_accepts_inline_data_url_images() {
    let (_dir, _db, conn) = temp_db();
    let folder = znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
    let body = format!("正文\n\n![内联]({TINY_PNG_DATA_URL})\n");
    let created = note::create_note(&conn, Some(folder.id), "内联图", Some(&body)).unwrap();
    let view = execute_tool(&conn, "view_note_image", &json!({"note_id": created.node.id}).to_string());
    assert!(view.ok, "{}", view.content);
    assert_eq!(view.images, vec![TINY_PNG_DATA_URL.to_string()]);
    let _ = znotes_core::ai::extract_image_targets("![a](assets/a.png#znotes-w=200) ![b](<assets/b b.jpg> 't')");
}
