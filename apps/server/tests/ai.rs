//! End-to-end tests for the server-side AI assistant (Phase 2):
//! streaming chat over SSE with a mock OpenAI-compatible provider, the
//! snapshot note tools (ranged reads, search, patches, create/rename),
//! multi-step (>8) tool loops, usage accounting, preferences/AI config RPCs
//! (masked keys), model listing with fallbacks, cancellation and account
//! isolation.

use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use axum::Router;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;

use znotes_server::store::Store;
use znotes_server::{router, AppState};

static NEXT_EMAIL: AtomicU64 = AtomicU64::new(1);
static NEXT_IP: AtomicU64 = AtomicU64::new(1);

const PASSWORD: &str = "AI-Notes-Test-42!";

fn build() -> (Router, Arc<AppState>) {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let state = Arc::new(
        AppState::new(store, Some("admin-secret".to_string()), 8 * 1024 * 1024)
            .with_trusted_proxy(true),
    );
    (router(Arc::clone(&state)), state)
}

fn next_ip() -> String {
    let id = NEXT_IP.fetch_add(1, Ordering::Relaxed);
    format!("198.51.100.{}", id % 250 + 1)
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Vec<u8>, String) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_string();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, body.to_vec(), content_type)
}

async fn json_request(
    app: &Router,
    method: &str,
    uri: &str,
    body: Value,
    token: Option<&str>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-forwarded-for", next_ip());
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes, _) = send(app, builder.body(Body::from(body.to_string())).unwrap()).await;
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn get_request(app: &Router, uri: &str, token: Option<&str>) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method("GET")
        .uri(uri)
        .header("x-forwarded-for", next_ip());
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes, _) = send(app, builder.body(Body::empty()).unwrap()).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn rpc_call(app: &Router, token: &str, command: &str, args: Value) -> Value {
    let (status, body) = json_request(
        app,
        "POST",
        &format!("/api/web/rpc/{command}"),
        args,
        Some(token),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "rpc {command}: {body}");
    body
}

#[derive(Clone)]
struct Account {
    access: String,
    user_id: String,
    email: String,
}

async fn register_account(app: &Router) -> Account {
    let id = NEXT_EMAIL.fetch_add(1, Ordering::Relaxed);
    let email = format!("ai{id}@example.com");
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/register",
        json!({ "email": email, "password": PASSWORD }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let user_id = body["user_id"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_default();
    let (status, body) = json_request(
        app,
        "POST",
        "/api/auth/login",
        json!({
            "email": email,
            "password": PASSWORD,
            "device_id": "ai-device",
            "device_name": "测试浏览器",
            "platform": "web",
        }),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    Account {
        access: body["access_token"].as_str().unwrap().to_string(),
        user_id,
        email,
    }
}

fn snapshot_with_provider(base_url: &str, api_key: &str) -> Value {
    json!({
        "version": 0,
        "folders": [
            { "uid": "f-default", "parent_uid": null, "title": "默认", "sort": 0, "created_at": "2026-01-01T00:00:00.000Z" }
        ],
        "notes": [{
            "uid": "n-1", "parent_uid": "f-default", "title": "笔记一", "note_type": "text",
            "icon": null, "sort": 0,
            "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-02T00:00:00.000Z",
            "markdown": "# 标题\n\n旧正文 alpha\n\n- 项目 alpha\n",
            "tags": ["工作"], "attributes": {}
        }],
        "preferences": {
            "theme": "dark",
            "editor": { "autosave_delay_ms": 500, "snapshot_interval_ms": 5000, "first_line_indent": false },
            "ai": {
                "provider": "custom", "base_url": base_url, "api_key": api_key, "model": "mock-model",
                "context_length": 65536, "supports_images": false, "temperature": null,
                "updated_at": "2026-12-20T00:00:00.000Z"
            },
            "updated_at": "2026-12-20T00:00:00.000Z"
        }
    })
}

async fn put_snapshot(app: &Router, token: &str, snapshot: Value) -> Value {
    let (status, body) =
        json_request(app, "PUT", "/api/vault/snapshot", snapshot, Some(token)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    body
}

/* -------------------------------------------------------------------------- */
/* Mock OpenAI-compatible provider                                             */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone)]
struct MockRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: String,
}

impl MockRequest {
    fn json_body(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }

    fn authorization(&self) -> String {
        self.headers
            .get("authorization")
            .cloned()
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone)]
struct MockResponse {
    status: u16,
    content_type: &'static str,
    body: String,
    /// When non-zero, stream the body in small flushed slices with this delay.
    chunk_delay_ms: u64,
}

impl MockResponse {
    fn sse(parts: Vec<Value>) -> Self {
        let mut body = String::new();
        for part in parts {
            body.push_str(&format!("data: {part}\n\n"));
        }
        body.push_str("data: [DONE]\n\n");
        Self {
            status: 200,
            content_type: "text/event-stream",
            body,
            chunk_delay_ms: 0,
        }
    }

    fn sse_body(body: String, chunk_delay_ms: u64) -> Self {
        Self {
            status: 200,
            content_type: "text/event-stream",
            body,
            chunk_delay_ms,
        }
    }

    fn json(status: u16, value: Value) -> Self {
        Self {
            status,
            content_type: "application/json",
            body: value.to_string(),
            chunk_delay_ms: 0,
        }
    }
}

struct MockProvider {
    port: u16,
    requests: Arc<Mutex<Vec<MockRequest>>>,
    shutdown: Arc<AtomicBool>,
}

impl Drop for MockProvider {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
    }
}

fn read_http_request(stream: &mut TcpStream) -> Option<MockRequest> {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .ok()?;
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 2048];
    let header_end;
    loop {
        if let Some(pos) = buffer
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
        {
            header_end = pos;
            break;
        }
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
    let header_text = String::from_utf8_lossy(&buffer[..header_end]).to_string();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let content_length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(content_length);
    Some(MockRequest {
        method,
        path,
        headers,
        body: String::from_utf8_lossy(&body).to_string(),
    })
}

fn write_http_response(stream: &mut TcpStream, response: &MockResponse) {
    let reason = if response.status == 200 { "OK" } else { "Error" };
    let headers = format!(
        "HTTP/1.1 {} {}\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        response.status,
        reason,
        response.content_type,
        response.body.len()
    );
    if stream.write_all(headers.as_bytes()).is_err() {
        return;
    }
    let _ = stream.flush();
    if response.chunk_delay_ms == 0 {
        let _ = stream.write_all(response.body.as_bytes());
        let _ = stream.flush();
        return;
    }
    let bytes = response.body.as_bytes();
    let step = 48usize;
    for piece in bytes.chunks(step) {
        if stream.write_all(piece).is_err() {
            return;
        }
        let _ = stream.flush();
        std::thread::sleep(Duration::from_millis(response.chunk_delay_ms));
    }
}

impl MockProvider {
    fn start(responses: Vec<MockResponse>) -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind mock provider");
        listener.set_nonblocking(true).expect("nonblocking");
        let port = listener.local_addr().expect("addr").port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let queue: Arc<Mutex<VecDeque<MockResponse>>> =
            Arc::new(Mutex::new(responses.into_iter().collect()));
        let shutdown = Arc::new(AtomicBool::new(false));
        let reqs = Arc::clone(&requests);
        let q = Arc::clone(&queue);
        let stop = Arc::clone(&shutdown);
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).ok();
                        let Some(request) = read_http_request(&mut stream) else {
                            continue;
                        };
                        reqs.lock().unwrap().push(request);
                        let response = q.lock().unwrap().pop_front().unwrap_or_else(|| {
                            MockResponse::json(
                                500,
                                json!({ "error": { "message": "unexpected provider request" } }),
                            )
                        });
                        write_http_response(&mut stream, &response);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            port,
            requests,
            shutdown,
        }
    }

    fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}/v1", self.port)
    }

    fn requests(&self) -> Vec<MockRequest> {
        self.requests.lock().unwrap().clone()
    }
}

fn text_chunk(text: &str) -> Value {
    json!({
        "model": "mock-model",
        "choices": [{ "delta": { "content": text } }]
    })
}

fn finish_chunk(reason: &str) -> Value {
    json!({ "choices": [{ "delta": {}, "finish_reason": reason }] })
}

fn usage_chunk(prompt: u64, completion: u64) -> Value {
    json!({
        "choices": [],
        "usage": {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": prompt + completion
        }
    })
}

fn tool_call_chunks(id: &str, name: &str, arguments: &Value) -> Vec<Value> {
    let raw = arguments.to_string();
    let chars: Vec<char> = raw.chars().collect();
    let mid = chars.len() / 2;
    let first: String = chars[..mid].iter().collect();
    let second: String = chars[mid..].iter().collect();
    vec![
        json!({
            "model": "mock-model",
            "choices": [{
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": id,
                        "type": "function",
                        "function": { "name": name, "arguments": first }
                    }]
                }
            }]
        }),
        json!({
            "choices": [{
                "delta": {
                    "tool_calls": [{ "index": 0, "function": { "arguments": second } }]
                }
            }]
        }),
        finish_chunk("tool_calls"),
    ]
}

fn tool_response(id: &str, name: &str, arguments: &Value, prompt: u64, completion: u64) -> MockResponse {
    let mut parts = tool_call_chunks(id, name, arguments);
    parts.push(usage_chunk(prompt, completion));
    MockResponse::sse(parts)
}

fn text_response(chunks: &[&str], prompt: u64, completion: u64) -> MockResponse {
    let mut parts: Vec<Value> = chunks.iter().map(|text| text_chunk(text)).collect();
    parts.push(finish_chunk("stop"));
    parts.push(usage_chunk(prompt, completion));
    MockResponse::sse(parts)
}

fn parse_sse(body: &str) -> Vec<Value> {
    let mut events = Vec::new();
    for line in body.lines() {
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(data) {
            events.push(value);
        }
    }
    events
}

async fn post_chat(
    app: &Router,
    token: Option<&str>,
    request: Value,
) -> (StatusCode, String, Vec<Value>) {
    let mut builder = Request::builder()
        .method("POST")
        .uri("/api/ai/chat")
        .header(header::CONTENT_TYPE, "application/json")
        .header("x-forwarded-for", next_ip());
    if let Some(token) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let (status, bytes, content_type) = send(
        app,
        builder
            .body(Body::from(request.to_string()))
            .unwrap(),
    )
    .await;
    let text = String::from_utf8_lossy(&bytes).to_string();
    let events = if status == StatusCode::OK {
        parse_sse(&text)
    } else {
        Vec::new()
    };
    (status, content_type, events)
}

fn chat_request(request_id: &str, session_id: &str, content: &str) -> Value {
    json!({
        "request_id": request_id,
        "session_id": session_id,
        "messages": [{ "role": "user", "content": content }],
        "note_context": {
            "note_id": null,
            "title": "笔记一",
            "markdown": "# 标题\n\n旧正文 alpha\n"
        }
    })
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                      */
/* -------------------------------------------------------------------------- */

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_streams_tool_loop_events_and_records_usage() {
    let (app, state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![
        tool_response(
            "call_read_1",
            "read_note",
            &json!({ "uid": "n-1", "offset": 1, "limit": 3 }),
            20,
            5,
        ),
        text_response(&["笔记第一行是", "标题。"], 40, 10),
    ]);
    put_snapshot(&app, &alice.access, snapshot_with_provider(&provider.base_url(), "sk-test-key-1234")).await;
    let note_id = state
        .store
        .resolve_vault_node_id(&alice.user_id, "n-1", false)
        .unwrap();

    let (status, content_type, events) = post_chat(
        &app,
        Some(&alice.access),
        chat_request("req-1", "sess-1", "读一下笔记"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(content_type.starts_with("text/event-stream"), "{content_type}");

    let kinds: Vec<&str> = events
        .iter()
        .map(|event| event["kind"].as_str().unwrap_or(""))
        .collect();
    assert!(kinds.contains(&"tool_started"), "{kinds:?}");
    assert!(kinds.contains(&"tool_finished"), "{kinds:?}");
    assert!(kinds.contains(&"text_delta"), "{kinds:?}");
    assert!(kinds.contains(&"usage"), "{kinds:?}");
    assert_eq!(kinds.last().copied(), Some("done"), "{kinds:?}");

    let started = events
        .iter()
        .find(|event| event["kind"] == "tool_started")
        .unwrap();
    assert_eq!(started["request_id"], "req-1");
    assert_eq!(started["session_id"], "sess-1");
    assert_eq!(started["call_id"], "call_read_1");
    assert_eq!(started["name"], "read_note");
    assert_eq!(started["label"], "读取笔记范围");
    assert_eq!(started["arguments"]["uid"], "n-1");
    assert_eq!(started["arguments"]["offset"], 1);

    let finished = events
        .iter()
        .find(|event| event["kind"] == "tool_finished")
        .unwrap();
    assert_eq!(finished["call_id"], "call_read_1");
    assert_eq!(finished["ok"], true);
    assert_eq!(finished["mutated"], false);
    assert_eq!(finished["note_id"], note_id);
    assert_eq!(finished["note_ids"], json!([note_id]));
    assert!(finished["summary"]
        .as_str()
        .unwrap()
        .contains("读取笔记《笔记一》"));

    let text: String = events
        .iter()
        .filter(|event| event["kind"] == "text_delta")
        .filter_map(|event| event["text"].as_str())
        .collect();
    assert_eq!(text, "笔记第一行是标题。");
    let done = events.last().unwrap();
    assert_eq!(done["content"], "笔记第一行是标题。");
    let usages: Vec<&Value> = events
        .iter()
        .filter(|event| event["kind"] == "usage")
        .collect();
    assert_eq!(usages.len(), 2);
    assert_eq!(usages[0]["step"], 0);
    assert_eq!(usages[0]["total_tokens"], 25);
    assert_eq!(usages[1]["total_tokens"], 50);

    // Provider saw two streaming requests with the shared key and the tool set.
    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "POST");
    assert_eq!(requests[0].path, "/v1/chat/completions");
    assert_eq!(requests[0].authorization(), "Bearer sk-test-key-1234");
    let first_body = requests[0].json_body();
    assert_eq!(first_body["model"], "mock-model");
    assert_eq!(first_body["stream"], true);
    let tool_names: Vec<&str> = first_body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap())
        .collect();
    assert!(tool_names.contains(&"read_note"));
    assert!(tool_names.contains(&"edit_note"));
    assert!(!tool_names.contains(&"run_javascript"));
    let system = first_body["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("当前打开的笔记：《笔记一》"));
    assert!(system.contains("旧正文 alpha"));
    let second_body = requests[1].json_body();
    let messages = second_body["messages"].as_array().unwrap();
    let tool_message = messages
        .iter()
        .find(|message| message["role"] == "tool")
        .expect("tool result fed back");
    assert_eq!(tool_message["tool_call_id"], "call_read_1");
    let tool_content = tool_message["content"].as_str().unwrap();
    assert!(tool_content.contains("\"ok\":true"), "{tool_content}");
    assert!(tool_content.contains("   1\\t# 标题") || tool_content.contains("   1\t# 标题"), "{tool_content}");

    // Read-only tools never mutate the snapshot.
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(snapshot["version"], 1);
    assert_eq!(snapshot["notes"][0]["markdown"], "# 标题\n\n旧正文 alpha\n\n- 项目 alpha\n");

    // Usage summary: two provider calls for this account only.
    let summary = rpc_call(&app, &alice.access, "ai_usage_summary", json!({ "days": 7 })).await;
    assert_eq!(summary["status"], "ok", "{summary}");
    let data = &summary["data"];
    assert_eq!(data["days"], 7);
    assert_eq!(data["totals"]["requests"], 2);
    assert_eq!(data["totals"]["prompt_tokens"], 60);
    assert_eq!(data["totals"]["completion_tokens"], 15);
    assert_eq!(data["totals"]["total_tokens"], 75);
    assert_eq!(data["daily"].as_array().unwrap().len(), 7);
    assert_eq!(data["by_model"][0]["provider"], "custom");
    assert_eq!(data["by_model"][0]["model"], "mock-model");
    assert_eq!(data["by_model"][0]["requests"], 2);
    assert_eq!(data["by_model"][0]["total_tokens"], 75);

    let bob = register_account(&app).await;
    let bob_summary = rpc_call(&app, &bob.access, "ai_usage_summary", json!({ "days": 7 })).await;
    assert_eq!(bob_summary["data"]["totals"]["requests"], 0);
    assert_eq!(bob_summary["data"]["totals"]["total_tokens"], 0);
    assert!(bob_summary["data"]["by_model"].as_array().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_runs_more_than_eight_steps_and_persists_edits_with_history() {
    let (app, state) = build();
    let alice = register_account(&app).await;
    let mut responses = Vec::new();
    // Steps 1..=7: alternating read/search calls (distinct signatures).
    for index in 0..7 {
        if index % 2 == 0 {
            responses.push(tool_response(
                &format!("call_read_{index}"),
                "read_note",
                &json!({ "uid": "n-1", "offset": 1 + (index / 2), "limit": 2 }),
                10,
                2,
            ));
        } else {
            responses.push(tool_response(
                &format!("call_search_{index}"),
                "search_note",
                &json!({ "uid": "n-1", "query": "alpha" }),
                10,
                2,
            ));
        }
    }
    // Step 8: unique patch edit_note.
    responses.push(tool_response(
        "call_edit",
        "edit_note",
        &json!({ "uid": "n-1", "old_string": "旧正文 alpha", "new_string": "新正文 beta" }),
        10,
        2,
    ));
    // Step 9: create a note in the default folder.
    responses.push(tool_response(
        "call_create",
        "create_note",
        &json!({ "title": "AI 新笔记", "content": "# AI 新笔记\n\n由助手创建" }),
        10,
        2,
    ));
    // Step 10: final answer.
    responses.push(text_response(&["已经完成修改并创建了新笔记。"], 30, 8));
    let provider = MockProvider::start(responses);
    put_snapshot(&app, &alice.access, snapshot_with_provider(&provider.base_url(), "sk-loop-key")).await;
    let note_id = state
        .store
        .resolve_vault_node_id(&alice.user_id, "n-1", false)
        .unwrap();

    let (status, _, events) = post_chat(
        &app,
        Some(&alice.access),
        chat_request("req-loop", "sess-loop", "改一下笔记再新建一篇"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let usages = events
        .iter()
        .filter(|event| event["kind"] == "usage")
        .count();
    assert_eq!(usages, 10, "agent must run more than 8 model steps");
    assert_eq!(provider.requests().len(), 10);
    assert_eq!(events.last().unwrap()["kind"], "done");
    assert_eq!(events.last().unwrap()["content"], "已经完成修改并创建了新笔记。");

    let finished: Vec<&Value> = events
        .iter()
        .filter(|event| event["kind"] == "tool_finished")
        .collect();
    assert_eq!(finished.len(), 9);
    assert!(finished.iter().all(|event| event["ok"] == true));
    let edit_finished = finished
        .iter()
        .find(|event| event["name"] == "edit_note")
        .unwrap();
    assert_eq!(edit_finished["mutated"], true);
    assert_eq!(edit_finished["note_id"], note_id);
    assert_eq!(edit_finished["note_ids"], json!([note_id]));
    let create_finished = finished
        .iter()
        .find(|event| event["name"] == "create_note")
        .unwrap();
    assert_eq!(create_finished["mutated"], true);
    let created_id = create_finished["created_note_id"].as_i64().unwrap();
    assert!(created_id > 0);
    assert_eq!(create_finished["note_ids"], json!([created_id]));

    // Snapshot persisted the edit and the new note; the note document was
    // projected for /sync and share pages.
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(snapshot["notes"][0]["markdown"], "# 标题\n\n新正文 beta\n\n- 项目 alpha\n");
    assert!(snapshot["notes"].as_array().unwrap().iter().any(|note| {
        note["title"] == "AI 新笔记"
            && note["parent_uid"] == "f-default"
            && note["markdown"] == "# AI 新笔记\n\n由助手创建"
    }));
    assert!(!snapshot["notes"][0]["attribution"].as_object().unwrap().is_empty());
    let projected = state
        .doc_text_as(Some(&alice.user_id), &format!("note-{note_id}"))
        .unwrap();
    assert_eq!(projected, "# 标题\n\n新正文 beta\n\n- 项目 alpha\n");

    // History recorded the edit (baseline from PUT + AI edit).
    let (status, history) = get_request(
        &app,
        "/api/vault/notes/n-1/history",
        Some(&alice.access),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    let versions = history["versions"].as_array().unwrap();
    assert!(versions.len() >= 2, "{history}");
    assert!(history["attribution"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["author"] == alice.email && entry["device"] == "测试浏览器"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_requires_account_auth_and_isolates_accounts() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![text_response(&["alice"], 5, 1)]);
    put_snapshot(&app, &alice.access, snapshot_with_provider(&provider.base_url(), "sk-alice-secret")).await;

    // Missing / invalid / share-like tokens are rejected before any provider call.
    let (status, _, _) = post_chat(&app, None, chat_request("req-a", "s", "hi")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = post_chat(&app, Some("za1.not-a-real-token"), chat_request("req-b", "s", "hi")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, _) = post_chat(&app, Some("zs1.share-token"), chat_request("req-c", "s", "hi")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/web/rpc/preferences_get",
        json!({}),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = json_request(
        &app,
        "POST",
        "/api/web/rpc/ai_usage_summary",
        json!({ "days": 7 }),
        Some("zs1.share-token"),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // Bob has no AI config: chat answers with a config error event, no request
    // reaches Alice's provider and Alice's key is never used for Bob.
    let bob = register_account(&app).await;
    let (status, _, events) = post_chat(&app, Some(&bob.access), chat_request("req-bob", "s", "hi")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["kind"], "error");
    assert!(events[0]["message"].as_str().unwrap().contains("API Key"));
    assert!(provider.requests().is_empty());

    // Bob configures his own provider/key through the settings RPC.
    let updated = rpc_call(
        &app,
        &bob.access,
        "ai_config_update",
        json!({ "input": {
            "provider": "custom",
            "base_url": provider.base_url(),
            "model": "mock-model",
            "context_length": 65536,
            "supports_images": false,
            "temperature": null,
            "api_key": "sk-bob-key"
        }}),
    )
    .await;
    assert_eq!(updated["status"], "ok", "{updated}");
    let (status, _, events) = post_chat(&app, Some(&bob.access), chat_request("req-bob-2", "s", "hi")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(events.last().unwrap()["kind"], "done");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].authorization(), "Bearer sk-bob-key");

    // Alice's snapshot preferences were not touched by Bob's update.
    let (_, alice_snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(alice_snapshot["preferences"]["ai"]["api_key"], "sk-alice-secret");

    // Usage is recorded for Bob only.
    let alice_summary = rpc_call(&app, &alice.access, "ai_usage_summary", json!({ "days": 7 })).await;
    let bob_summary = rpc_call(&app, &bob.access, "ai_usage_summary", json!({ "days": 7 })).await;
    assert_eq!(alice_summary["data"]["totals"]["requests"], 0);
    assert_eq!(bob_summary["data"]["totals"]["requests"], 1);
    assert_eq!(bob_summary["data"]["totals"]["total_tokens"], 6);

    // Invalid chat payloads are rejected.
    let (status, _, _) = post_chat(&app, Some(&alice.access), json!({ "request_id": "", "messages": [] })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = json_request(&app, "POST", "/api/ai/chat", json!("not an object"), Some(&alice.access)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn preferences_commands_mask_keys_update_snapshot_and_isolate_accounts() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let bob = register_account(&app).await;

    // Fresh account: defaults, no key, never an `api_key` field.
    let initial = rpc_call(&app, &alice.access, "preferences_get", json!({})).await;
    assert_eq!(initial["status"], "ok");
    assert_eq!(initial["data"]["updated_at"], "");
    assert_eq!(initial["data"]["theme"], Value::Null);
    assert_eq!(initial["data"]["ai"]["provider"], "deepseek");
    assert_eq!(initial["data"]["ai"]["api_key_set"], false);
    assert_eq!(initial["data"]["ai"]["api_key_hint"], "");
    assert!(initial["data"]["ai"].get("api_key").is_none());
    assert_eq!(initial["data"]["editor"]["autosave_delay_ms"], 500);
    assert_eq!(initial["data"]["editor"]["snapshot_interval_ms"], 5000);
    assert_eq!(initial["data"]["editor"]["first_line_indent"], false);

    // Theme / editor update creates the preferences in the snapshot.
    let updated = rpc_call(
        &app,
        &alice.access,
        "preferences_update",
        json!({ "input": { "theme": "dark", "editor": {
            "autosave_delay_ms": 900, "snapshot_interval_ms": 9000, "first_line_indent": true
        }}}),
    )
    .await;
    assert_eq!(updated["status"], "ok", "{updated}");
    assert_eq!(updated["data"]["theme"], "dark");
    assert_eq!(updated["data"]["editor"]["autosave_delay_ms"], 900);
    assert_eq!(updated["data"]["editor"]["first_line_indent"], true);
    assert!(!updated["data"]["updated_at"].as_str().unwrap().is_empty());
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(snapshot["version"], 1);
    assert_eq!(snapshot["preferences"]["theme"], "dark");
    assert_eq!(snapshot["preferences"]["editor"]["autosave_delay_ms"], 900);

    // AI config update: stores the key server-side, returns only the mask.
    let configured = rpc_call(
        &app,
        &alice.access,
        "ai_config_update",
        json!({ "input": {
            "provider": "deepseek",
            "base_url": "https://api.deepseek.com/v1/",
            "model": "deepseek-reasoner",
            "context_length": 131072,
            "supports_images": true,
            "temperature": 0.3,
            "api_key": "sk-secret-987654"
        }}),
    )
    .await;
    assert_eq!(configured["status"], "ok", "{configured}");
    let serialized = configured.to_string();
    assert!(!serialized.contains("sk-secret-987654"), "raw key leaked: {serialized}");
    assert_eq!(configured["data"]["ai"]["provider"], "deepseek");
    assert_eq!(configured["data"]["ai"]["base_url"], "https://api.deepseek.com/v1");
    assert_eq!(configured["data"]["ai"]["model"], "deepseek-reasoner");
    assert_eq!(configured["data"]["ai"]["context_length"], 131072);
    assert_eq!(configured["data"]["ai"]["supports_images"], true);
    assert_eq!(configured["data"]["ai"]["temperature"], 0.3);
    assert_eq!(configured["data"]["ai"]["api_key_set"], true);
    assert_eq!(configured["data"]["ai"]["api_key_hint"], "••••7654");
    assert!(configured["data"]["ai"].get("api_key").is_none());
    assert_eq!(configured["data"]["theme"], "dark");
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(snapshot["preferences"]["ai"]["api_key"], "sk-secret-987654");
    assert_eq!(snapshot["version"], 2);

    // Omitted api_key keeps the stored key; changed model applies.
    let kept = rpc_call(
        &app,
        &alice.access,
        "ai_config_update",
        json!({ "input": {
            "provider": "deepseek",
            "base_url": "https://api.deepseek.com",
            "model": "deepseek-chat",
            "context_length": 65536,
            "supports_images": false,
            "temperature": null,
            "api_key": null
        }}),
    )
    .await;
    assert_eq!(kept["data"]["ai"]["model"], "deepseek-chat");
    assert_eq!(kept["data"]["ai"]["api_key_set"], true);
    assert_eq!(kept["data"]["ai"]["api_key_hint"], "••••7654");
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(snapshot["preferences"]["ai"]["api_key"], "sk-secret-987654");

    // preferences_update preserves the AI config and its key.
    let theme = rpc_call(
        &app,
        &alice.access,
        "preferences_update",
        json!({ "input": { "theme": "light" } }),
    )
    .await;
    assert_eq!(theme["data"]["theme"], "light");
    assert_eq!(theme["data"]["ai"]["api_key_set"], true);
    assert_eq!(theme["data"]["ai"]["model"], "deepseek-chat");
    assert_eq!(theme["data"]["editor"]["autosave_delay_ms"], 900);

    // Empty string clears the key.
    let cleared = rpc_call(
        &app,
        &alice.access,
        "ai_config_update",
        json!({ "input": {
            "provider": "deepseek",
            "base_url": "https://api.deepseek.com",
            "model": "deepseek-chat",
            "context_length": 65536,
            "supports_images": false,
            "temperature": null,
            "api_key": ""
        }}),
    )
    .await;
    assert_eq!(cleared["data"]["ai"]["api_key_set"], false);
    assert_eq!(cleared["data"]["ai"]["api_key_hint"], "");
    let (_, snapshot) = get_request(&app, "/api/vault/snapshot", Some(&alice.access)).await;
    assert_eq!(snapshot["preferences"]["ai"]["api_key"], "");

    // Account isolation: Bob still sees defaults.
    let bob_prefs = rpc_call(&app, &bob.access, "preferences_get", json!({})).await;
    assert_eq!(bob_prefs["data"]["updated_at"], "");
    assert_eq!(bob_prefs["data"]["theme"], Value::Null);
    assert_eq!(bob_prefs["data"]["ai"]["api_key_set"], false);

    // Preferences authored on the desktop (PUT snapshot) are read back through
    // the same masked view and never leak the raw key.
    let carol = register_account(&app).await;
    put_snapshot(
        &app,
        &carol.access,
        snapshot_with_provider("https://example.test/v1", "sk-desktop-4321"),
    )
    .await;
    let carol_prefs = rpc_call(&app, &carol.access, "preferences_get", json!({})).await;
    assert_eq!(carol_prefs["data"]["theme"], "dark");
    assert_eq!(carol_prefs["data"]["ai"]["provider"], "custom");
    assert_eq!(carol_prefs["data"]["ai"]["base_url"], "https://example.test/v1");
    assert_eq!(carol_prefs["data"]["ai"]["api_key_set"], true);
    assert_eq!(carol_prefs["data"]["ai"]["api_key_hint"], "••••4321");
    assert!(!carol_prefs.to_string().contains("sk-desktop-4321"));

    // Invalid inputs surface as INVALID_QUERY errors.
    let bad = rpc_call(&app, &alice.access, "preferences_update", json!({ "input": "nope" })).await;
    assert_eq!(bad["status"], "error");
    assert_eq!(bad["error"]["code"], "INVALID_QUERY");
    let bad_ai = rpc_call(&app, &alice.access, "ai_config_update", json!({ "input": 42 })).await;
    assert_eq!(bad_ai["status"], "error");
    assert_eq!(bad_ai["error"]["code"], "INVALID_QUERY");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn models_list_uses_stored_config_and_falls_back() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![
        MockResponse::json(
            200,
            json!({ "object": "list", "data": [
                { "id": "gpt-4o", "owned_by": "openai" },
                { "id": "deepseek-chat", "owned_by": "deepseek" },
                { "id": "custom-vision", "context_length": 32000, "supports_images": true }
            ]}),
        ),
        MockResponse::json(
            200,
            json!({ "data": [{ "id": "override-model", "owned_by": "me" }] }),
        ),
        MockResponse::json(500, json!({ "error": { "message": "provider down" } })),
    ]);
    let configured = rpc_call(
        &app,
        &alice.access,
        "ai_config_update",
        json!({ "input": {
            "provider": "deepseek",
            "base_url": provider.base_url(),
            "model": "deepseek-chat",
            "context_length": 65536,
            "supports_images": false,
            "temperature": null,
            "api_key": "sk-models-key"
        }}),
    )
    .await;
    assert_eq!(configured["status"], "ok", "{configured}");

    let listed = rpc_call(&app, &alice.access, "ai_list_models", json!({ "input": {} })).await;
    assert_eq!(listed["status"], "ok", "{listed}");
    assert_eq!(listed["data"]["fetched"], true);
    assert_eq!(listed["data"]["notice"], Value::Null);
    let models = listed["data"]["models"].as_array().unwrap();
    let gpt = models.iter().find(|model| model["id"] == "gpt-4o").unwrap();
    assert_eq!(gpt["supports_images"], true);
    assert_eq!(gpt["context_length"], 128000);
    assert_eq!(gpt["capability_source"], "inferred");
    assert_eq!(gpt["owned_by"], "openai");
    let deepseek = models.iter().find(|model| model["id"] == "deepseek-chat").unwrap();
    assert_eq!(deepseek["context_length"], 65536);
    let custom = models.iter().find(|model| model["id"] == "custom-vision").unwrap();
    assert_eq!(custom["context_length"], 32000);
    assert_eq!(custom["supports_images"], true);
    assert_eq!(custom["capability_source"], "server");

    // Unsaved overrides from the settings form (before saving).
    let overridden = rpc_call(
        &app,
        &alice.access,
        "ai_list_models",
        json!({ "input": {
            "provider": "custom",
            "base_url": provider.base_url(),
            "api_key": "sk-override-key"
        }}),
    )
    .await;
    assert_eq!(overridden["data"]["fetched"], true);
    assert_eq!(overridden["data"]["models"][0]["id"], "override-model");

    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "GET");
    assert_eq!(requests[0].path, "/v1/models");
    assert_eq!(requests[0].authorization(), "Bearer sk-models-key");
    assert_eq!(requests[1].authorization(), "Bearer sk-override-key");

    // Provider error falls back to the built-in DeepSeek models + notice.
    let failed = rpc_call(&app, &alice.access, "ai_list_models", json!({ "input": {} })).await;
    assert_eq!(failed["status"], "ok", "{failed}");
    assert_eq!(failed["data"]["fetched"], false);
    assert!(failed["data"]["notice"]
        .as_str()
        .unwrap()
        .contains("无法获取模型列表"));
    let fallback = failed["data"]["models"].as_array().unwrap();
    assert!(fallback.iter().any(|model| model["id"] == "deepseek-chat"));
    assert!(fallback.iter().any(|model| model["id"] == "deepseek-reasoner"));

    // Custom provider without a base URL: friendly notice, no HTTP call.
    let custom = rpc_call(
        &app,
        &alice.access,
        "ai_config_update",
        json!({ "input": {
            "provider": "custom",
            "base_url": "",
            "model": "x",
            "context_length": null,
            "supports_images": false,
            "temperature": null,
            "api_key": null
        }}),
    )
    .await;
    assert_eq!(custom["data"]["ai"]["base_url"], "");
    let before = provider.requests().len();
    let empty = rpc_call(&app, &alice.access, "ai_list_models", json!({ "input": {} })).await;
    assert_eq!(empty["data"]["fetched"], false);
    assert!(empty["data"]["notice"]
        .as_str()
        .unwrap()
        .contains("请先填写服务地址"));
    assert!(empty["data"]["models"].as_array().unwrap().is_empty());
    assert_eq!(provider.requests().len(), before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_cancel_stops_a_streaming_turn() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let mut parts: Vec<Value> = (0..60).map(|_| text_chunk("字")).collect();
    parts.push(finish_chunk("stop"));
    parts.push(usage_chunk(10, 60));
    let mut body = String::new();
    for part in parts {
        body.push_str(&format!("data: {part}\n\n"));
    }
    body.push_str("data: [DONE]\n\n");
    let provider = MockProvider::start(vec![MockResponse::sse_body(body, 25)]);
    put_snapshot(&app, &alice.access, snapshot_with_provider(&provider.base_url(), "sk-cancel-key")).await;

    let builder = Request::builder()
        .method("POST")
        .uri("/api/ai/chat")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {}", alice.access))
        .header("x-forwarded-for", next_ip());
    let request = builder
        .body(Body::from(chat_request("req-cancel", "sess-cancel", "一直说").to_string()))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut body = response.into_body();
    let mut collected = String::new();
    let mut cancelled = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let frame = tokio::time::timeout_at(deadline, body.frame())
            .await
            .expect("chat stream must not hang after cancel");
        let Some(frame) = frame else {
            break;
        };
        let frame = frame.expect("body frame");
        if let Ok(data) = frame.into_data() {
            collected.push_str(&String::from_utf8_lossy(&data));
            if !cancelled && collected.contains("\"kind\":\"text_delta\"") {
                let rpc = rpc_call(
                    &app,
                    &alice.access,
                    "ai_cancel",
                    json!({ "request_id": "req-cancel" }),
                )
                .await;
                assert_eq!(rpc["data"], true, "{rpc}");
                cancelled = true;
            }
        }
    }
    assert!(cancelled, "expected at least one text_delta before cancel");
    let events = parse_sse(&collected);
    let last = events.last().expect("events");
    assert_eq!(last["kind"], "cancelled", "{events:?}");
    let deltas = events
        .iter()
        .filter(|event| event["kind"] == "text_delta")
        .count();
    assert!(deltas < 60, "provider stream should stop early, got {deltas} deltas");

    // Cancelling an unknown request is a no-op returning false.
    let unknown = rpc_call(
        &app,
        &alice.access,
        "ai_cancel",
        json!({ "request_id": "does-not-exist" }),
    )
    .await;
    assert_eq!(unknown["data"], false);
    let bob = register_account(&app).await;
    let other = rpc_call(
        &app,
        &bob.access,
        "ai_cancel",
        json!({ "request_id": "req-cancel" }),
    )
    .await;
    assert_eq!(other["data"], false);
}

/* -------------------------------------------------------------------------- */
/* Multimodal image input + view_note_image                                    */
/* -------------------------------------------------------------------------- */

const TINY_PNG_DATA_URL: &str =
    "data:image/png;base64,iVBORw0KGgp6bm90ZXMtYWktaW1hZ2UtZml4dHVyZQ==";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_forwards_images_as_multimodal_content_parts() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![text_response(&["我看到图片了"], 30, 8)]);
    put_snapshot(
        &app,
        &alice.access,
        snapshot_with_provider(&provider.base_url(), "sk-test-key-1234"),
    )
    .await;

    let request = json!({
        "request_id": "req-img",
        "session_id": "sess-img",
        "messages": [{
            "role": "user",
            "content": "最后一行我插入了一个图片你能看到吗",
            "images": [{ "data_url": TINY_PNG_DATA_URL }]
        }],
        "note_context": null
    });
    let (status, content_type, events) = post_chat(&app, Some(&alice.access), request).await;
    assert_eq!(status, StatusCode::OK, "{events:?}");
    assert!(content_type.starts_with("text/event-stream"), "{content_type}");
    assert_eq!(events.last().unwrap()["kind"], "done");
    assert_eq!(events.last().unwrap()["content"], "我看到图片了");

    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    let body = requests[0].json_body();
    let messages = body["messages"].as_array().unwrap();
    let user = messages
        .iter()
        .find(|message| message["role"] == "user")
        .expect("user message");
    let parts = user["content"].as_array().expect("multimodal content parts");
    assert_eq!(parts[0]["type"], "text");
    assert_eq!(parts[0]["text"], "最后一行我插入了一个图片你能看到吗");
    assert_eq!(parts[1]["type"], "image_url");
    assert_eq!(parts[1]["image_url"]["url"], TINY_PNG_DATA_URL);

    // Usage is still recorded for image turns.
    let summary = rpc_call(&app, &alice.access, "ai_usage_summary", json!({ "days": 7 })).await;
    assert_eq!(summary["data"]["totals"]["requests"], 1);
    assert_eq!(summary["data"]["totals"]["total_tokens"], 38);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_rejects_invalid_and_excessive_images() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![]);
    put_snapshot(
        &app,
        &alice.access,
        snapshot_with_provider(&provider.base_url(), "sk-test-key-1234"),
    )
    .await;

    // Unsupported MIME.
    let bad = json!({
        "request_id": "req-bad-img",
        "session_id": "s1",
        "messages": [{
            "role": "user", "content": "看图",
            "images": [{ "data_url": "data:image/svg+xml;base64,PHN2Zz4=" }]
        }]
    });
    let (status, _ct, _events) = post_chat(&app, Some(&alice.access), bad).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Too many images in one message.
    let too_many = json!({
        "request_id": "req-many-img",
        "session_id": "s1",
        "messages": [{
            "role": "user", "content": "看图",
            "images": (0..5).map(|_| json!({ "data_url": TINY_PNG_DATA_URL })).collect::<Vec<_>>()
        }]
    });
    let (status, _ct, _events) = post_chat(&app, Some(&alice.access), too_many).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Too many images across history.
    let too_many_total = json!({
        "request_id": "req-total-img",
        "session_id": "s1",
        "messages": (0..3).map(|_| json!({
            "role": "user", "content": "",
            "images": (0..3).map(|_| json!({ "data_url": TINY_PNG_DATA_URL })).collect::<Vec<_>>()
        })).collect::<Vec<_>>()
    });
    let (status, _ct, _events) = post_chat(&app, Some(&alice.access), too_many_total).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Oversized image data URL.
    let huge = format!("data:image/png;base64,{}", "A".repeat(4_000_001));
    let oversized = json!({
        "request_id": "req-huge-img",
        "session_id": "s1",
        "messages": [{ "role": "user", "content": "看图", "images": [{ "data_url": huge }] }]
    });
    let (status, _ct, _events) = post_chat(&app, Some(&alice.access), oversized).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // No provider request was made for rejected inputs.
    assert!(provider.requests().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chat_view_note_image_inline_data_url_flows_back_to_the_model() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![
        tool_response(
            "call_img",
            "view_note_image",
            &json!({ "uid": "n-1", "index": 1 }),
            25,
            6,
        ),
        text_response(&["我看到了：图片里是一张九九乘法表。"], 50, 10),
    ]);
    let mut snapshot = snapshot_with_provider(&provider.base_url(), "sk-test-key-1234");
    snapshot["notes"][0]["markdown"] = json!(format!(
        "# 九九乘法表\n\n最后一行：\n\n![乘法表]({TINY_PNG_DATA_URL})\n"
    ));
        snapshot["preferences"]["ai"]["supports_images"] = json!(true);
put_snapshot(&app, &alice.access, snapshot).await;

    let (status, _ct, events) = post_chat(
        &app,
        Some(&alice.access),
        chat_request("req-view", "sess-view", "最后一行图片里是什么？"),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{events:?}");
    let kinds: Vec<&str> = events.iter().map(|e| e["kind"].as_str().unwrap_or("")).collect();
    assert!(kinds.contains(&"tool_started"), "{kinds:?}");
    assert!(kinds.contains(&"tool_finished"), "{kinds:?}");
    assert_eq!(kinds.last().copied(), Some("done"), "{kinds:?}");
    let finished = events.iter().find(|e| e["kind"] == "tool_finished").unwrap();
    assert_eq!(finished["name"], "view_note_image");
    assert_eq!(finished["ok"], true);
    assert_eq!(finished["label"], "查看图片");

    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    let second = requests[1].json_body();
    let messages = second["messages"].as_array().unwrap();
    let tool_index = messages
        .iter()
        .position(|message| message["role"] == "tool")
        .expect("tool result");
    let tool_payload: Value =
        serde_json::from_str(messages[tool_index]["content"].as_str().unwrap()).unwrap();
    assert_eq!(tool_payload["attached"], true);
    let image_message = &messages[tool_index + 1];
    assert_eq!(image_message["role"], "user");
    let parts = image_message["content"].as_array().expect("multimodal parts");
    assert_eq!(parts[0]["type"], "text");
    assert!(parts[0]["text"].as_str().unwrap().contains("view_note_image"));
    assert_eq!(parts[1]["type"], "image_url");
    assert_eq!(parts[1]["image_url"]["url"], TINY_PNG_DATA_URL);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ai_summarize_rpc_uses_non_tool_call_and_records_usage() {
    let (app, _state) = build();
    let alice = register_account(&app).await;
    let provider = MockProvider::start(vec![MockResponse::json(
        200,
        json!({
            "model": "mock-model",
            "choices": [{ "message": { "role": "assistant", "content": "  早期摘要：讨论了九九乘法表。  " } }],
            "usage": { "prompt_tokens": 120, "completion_tokens": 20, "total_tokens": 140 }
        }),
    )]);
    put_snapshot(
        &app,
        &alice.access,
        snapshot_with_provider(&provider.base_url(), "sk-test-key-1234"),
    )
    .await;
    let result = rpc_call(
        &app,
        &alice.access,
        "ai_summarize",
        json!({
            "request": {
                "request_id": "sum-1",
                "text": "[用户] 旧问题\n\n[助手] 旧回答",
                "max_chars": 600
            }
        }),
    )
    .await;
    assert_eq!(result["status"], "ok", "{result}");
    assert_eq!(result["data"]["summary"], "早期摘要：讨论了九九乘法表。");

    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    let body = requests[0].json_body();
    assert!(body.get("stream").is_none());
    assert!(body.get("tools").is_none());
    assert!(body["messages"][0]["content"]
        .as_str()
        .unwrap()
        .contains("600 字"));
    assert!(body["messages"][1]["content"]
        .as_str()
        .unwrap()
        .contains("旧问题"));

    let summary = rpc_call(&app, &alice.access, "ai_usage_summary", json!({ "days": 7 })).await;
    assert_eq!(summary["data"]["totals"]["requests"], 1);
    assert_eq!(summary["data"]["totals"]["total_tokens"], 140);

    // Empty text is rejected without touching the provider.
    let invalid = rpc_call(
        &app,
        &alice.access,
        "ai_summarize",
        json!({ "request": { "request_id": "sum-2", "text": "   " } }),
    )
    .await;
    assert_eq!(invalid["status"], "error");
    assert_eq!(provider.requests().len(), 1);
}
