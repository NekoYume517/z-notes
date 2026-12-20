//! Loopback HTTP transport for the local MCP channel.
//!
//! Two MCP transports share the same stateless JSON-RPC dispatcher:
//!
//! * **Streamable HTTP** — `POST /mcp` answers JSON-RPC 2.0 with
//!   `application/json` responses (notifications receive `202 Accepted` with an
//!   empty body). `GET /mcp` and `DELETE /mcp` answer `405 Method Not Allowed`
//!   because no session state is offered on this endpoint.
//! * **Legacy HTTP+SSE** (so web-based MCP clients can connect) —
//!   `GET /sse` opens a `text/event-stream` and immediately sends
//!   `event: endpoint` with `/messages?sessionId=<id>`; `POST /messages` feeds
//!   JSON-RPC messages into the same dispatcher and delivers each response on
//!   that session's SSE stream as `event: message` (notifications are accepted
//!   with `202` and produce no stream frame).
//!
//! The server binds `127.0.0.1` only, requires the bearer token on every
//! endpoint (`Authorization: Bearer <token>`, or `?token=<token>` for
//! `/sse` / `/messages` because browser `EventSource` clients cannot set
//! headers; the token is compared in constant time and never logged), rejects
//! non-loopback `Host` headers (DNS rebinding protection), and caps request
//! headers/body size plus timeouts.
//!
//! Browser `Origin` headers are rejected on `/mcp` (local agents are not
//! browsers), but `/sse` and `/messages` allow cross-origin requests with CORS
//! headers so web MCP clients served from another port/origin can connect.
//! Allowing an `Origin` is safe here because authentication is a bearer token
//! the page must already know — no cookies or ambient credentials are
//! involved — and the loopback `Host` check still blocks DNS rebinding.
//!
//! Every mutating tool call is forwarded to the [`McpHost`] so the desktop UI
//! can refresh its tree, list and open note immediately.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch};

use super::config::{
    self, MCP_MAX_BODY_BYTES, MCP_MAX_HEADER_BYTES, MCP_PORT_FALLBACK_RANGE, MCP_REQUEST_TIMEOUT_SECS,
};
use super::protocol::{self, RequestContext};
use super::tools::ToolOutcome;

/// Bridge between the transport and the desktop application.
pub trait McpHost: Send + Sync + 'static {
    /// Index database path of the currently open vault (`None` before open).
    fn db_path(&self) -> Option<String>;
    /// Whether mutating tools must be rejected.
    fn read_only(&self) -> bool;
    /// Called after a request mutated the vault (for UI refresh events).
    fn notify_changed(&self, changes: &[ToolOutcome]);
}

/// Bind the loopback listener, falling back to the next ports when the
/// preferred one is occupied.
///
/// `preferred_port == 0` asks the OS for an ephemeral port (tests).
pub fn bind_loopback(preferred_port: u16) -> Result<(std::net::TcpListener, u16), String> {
    if preferred_port == 0 {
        let listener = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|error| format!("无法绑定本机端口：{error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        return Ok((listener, port));
    }
    let end = (u32::from(preferred_port) + u32::from(MCP_PORT_FALLBACK_RANGE) - 1)
        .min(u32::from(config::MCP_MAX_PORT)) as u16;
    let mut last_error = None;
    for port in preferred_port..=end {
        match std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)) {
            Ok(listener) => {
                listener
                    .set_nonblocking(true)
                    .map_err(|error| error.to_string())?;
                return Ok((listener, port));
            }
            Err(error) => last_error = Some(error),
        }
    }
    Err(format!(
        "端口 {preferred_port} 及后续 {} 个端口均被占用，无法启动 MCP 服务{}",
        MCP_PORT_FALLBACK_RANGE,
        last_error
            .map(|error| format!("（{error}）"))
            .unwrap_or_default()
    ))
}

/// Maximum connections handled concurrently (a small DoS guard for the
/// loopback endpoint). Long-lived `/sse` streams hold one permit each, bounded
/// separately by [`SSE_MAX_SESSIONS`]; the rest stay free for short `/mcp` and
/// `/messages` requests.
const MAX_CONCURRENT_CONNECTIONS: usize = 64;

/// Maximum simultaneously open SSE streams.
const SSE_MAX_SESSIONS: usize = 32;

/// Heartbeat comment interval on an open SSE stream (keeps browser
/// `EventSource` connections and proxies alive and detects dead peers).
const SSE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

/// Queued JSON-RPC responses per SSE session before a POST waits for the
/// client to drain the stream.
const SSE_SESSION_QUEUE: usize = 64;

/// Serve MCP requests until `shutdown` resolves or the sender is dropped.
pub async fn serve<H: McpHost>(
    listener: TcpListener,
    port: u16,
    token: String,
    host: Arc<H>,
    mut shutdown: oneshot::Receiver<()>,
) {
    let permits = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
    let hub = Arc::new(SseHub::default());
    // Broadcast shutdown to long-lived SSE streams (they outlive individual
    // request timeouts).
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer)) => {
                        let Ok(permit) = permits.clone().try_acquire_owned() else {
                            // Too many in-flight connections: drop this one
                            // without spawning another task.
                            drop(stream);
                            continue;
                        };
                        let token = token.clone();
                        let host = host.clone();
                        let hub = hub.clone();
                        let connection_shutdown = shutdown_rx.clone();
                        tokio::spawn(async move {
                            let _permit = permit;
                            let _ = handle_connection(
                                stream,
                                port,
                                &token,
                                host,
                                hub,
                                connection_shutdown,
                            )
                            .await;
                        });
                    }
                    Err(error) => {
                        eprintln!("znotes-mcp: accept error: {error}");
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                }
            }
        }
    }
    // Wake and close every open SSE stream, then forget the sessions so late
    // POSTs answer `unknown_session` while the listener shuts down.
    let _ = shutdown_tx.send(true);
    hub.clear();
}

/* -------------------------------------------------------------------------- */
/* SSE session hub                                                             */
/* -------------------------------------------------------------------------- */

/// Live SSE sessions: session id -> queue of serialized JSON-RPC responses that
/// the stream task writes as `event: message` frames.
#[derive(Default)]
struct SseHub {
    sessions: Mutex<HashMap<String, mpsc::Sender<String>>>,
}

impl SseHub {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, mpsc::Sender<String>>> {
        self.sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// Register a new stream, returning its high-entropy session id. Rejects
    /// with `None` when [`SSE_MAX_SESSIONS`] streams are already open.
    fn register(&self, sender: mpsc::Sender<String>) -> Option<String> {
        let mut sessions = self.lock();
        if sessions.len() >= SSE_MAX_SESSIONS {
            return None;
        }
        let id = generate_session_id();
        sessions.insert(id.clone(), sender);
        Some(id)
    }

    fn sender(&self, id: &str) -> Option<mpsc::Sender<String>> {
        self.lock().get(id).cloned()
    }

    /// Remove a session when its stream ends (only if still the same channel).
    fn remove(&self, id: &str, sender: &mpsc::Sender<String>) {
        let mut sessions = self.lock();
        if sessions
            .get(id)
            .is_some_and(|current| current.same_channel(sender))
        {
            sessions.remove(id);
        }
    }

    fn clear(&self) {
        self.lock().clear();
    }
}

/// High-entropy session id (16 random bytes as 32 hex characters). Uses the OS
/// CSPRNG with a BLAKE3-mixed fallback, mirroring [`config::generate_token`].
fn generate_session_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut bytes = [0u8; 16];
    if getrandom::getrandom(&mut bytes).is_err() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let seed = format!(
            "{}:{}:{}:{}",
            znotes_core::db::new_uid(),
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed),
            nanos
        );
        let hash = blake3::hash(seed.as_bytes());
        bytes.copy_from_slice(&hash.as_bytes()[..16]);
    }
    let mut id = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(id, "{byte:02x}");
    }
    id
}

struct HttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

enum HttpError {
    Io,
    Closed,
    TooLarge,
    BadRequest(&'static str),
}

impl From<std::io::Error> for HttpError {
    fn from(_error: std::io::Error) -> Self {
        HttpError::Io
    }
}

fn find_header_end(buffer: &[u8]) -> Option<usize> {
    buffer.windows(4).position(|window| window == b"\r\n\r\n")
}

async fn read_more(stream: &mut TcpStream, raw: &mut Vec<u8>) -> Result<(), HttpError> {
    let mut chunk = [0u8; 8192];
    let read = stream.read(&mut chunk).await?;
    if read == 0 {
        return Err(HttpError::BadRequest("unexpected end of request body"));
    }
    raw.extend_from_slice(&chunk[..read]);
    if raw.len() > MCP_MAX_BODY_BYTES + 64 * 1024 {
        return Err(HttpError::TooLarge);
    }
    Ok(())
}

async fn read_chunked_body(
    stream: &mut TcpStream,
    mut raw: Vec<u8>,
) -> Result<Vec<u8>, HttpError> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    loop {
        let line_end = loop {
            if let Some(offset) = raw[cursor..]
                .windows(2)
                .position(|window| window == b"\r\n")
            {
                break cursor + offset;
            }
            if raw.len() - cursor > MCP_MAX_HEADER_BYTES {
                return Err(HttpError::BadRequest("chunk size line too long"));
            }
            read_more(stream, &mut raw).await?;
        };
        let size_line = std::str::from_utf8(&raw[cursor..line_end])
            .map_err(|_| HttpError::BadRequest("invalid chunk size"))?;
        let size_text = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| HttpError::BadRequest("invalid chunk size"))?;
        cursor = line_end + 2;
        if size == 0 {
            break;
        }
        if out.len() + size > MCP_MAX_BODY_BYTES {
            return Err(HttpError::TooLarge);
        }
        while raw.len() < cursor + size + 2 {
            read_more(stream, &mut raw).await?;
        }
        out.extend_from_slice(&raw[cursor..cursor + size]);
        cursor += size + 2;
    }
    Ok(out)
}

async fn read_request(stream: &mut TcpStream) -> Result<HttpRequest, HttpError> {
    let mut buffer = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Err(HttpError::Closed);
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(position) = find_header_end(&buffer) {
            header_end = position;
            break;
        }
        if buffer.len() > MCP_MAX_HEADER_BYTES {
            return Err(HttpError::TooLarge);
        }
    }
    let head = std::str::from_utf8(&buffer[..header_end])
        .map_err(|_| HttpError::BadRequest("invalid header encoding"))?;
    let mut lines = head.split("\r\n");
    let request_line = lines
        .next()
        .ok_or(HttpError::BadRequest("missing request line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or(HttpError::BadRequest("missing method"))?
        .to_ascii_uppercase();
    let target = parts
        .next()
        .ok_or(HttpError::BadRequest("missing target"))?
        .to_string();
    let version = parts.next().unwrap_or("HTTP/1.1");
    if !version.starts_with("HTTP/1.") {
        return Err(HttpError::BadRequest("unsupported HTTP version"));
    }
    let mut headers: HashMap<String, String> = HashMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let Some((name, value)) = line.split_once(':') else {
            return Err(HttpError::BadRequest("malformed header"));
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim().to_string();
        headers
            .entry(name)
            .and_modify(|existing| {
                existing.push_str(", ");
                existing.push_str(&value);
            })
            .or_insert(value);
    }
    let mut body = buffer[header_end + 4..].to_vec();
    let chunked = headers
        .get("transfer-encoding")
        .map(|value| value.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);
    if chunked {
        body = read_chunked_body(stream, body).await?;
    } else if let Some(raw_length) = headers.get("content-length") {
        let length: usize = raw_length
            .split(',')
            .next()
            .unwrap_or("")
            .trim()
            .parse()
            .map_err(|_| HttpError::BadRequest("invalid content-length"))?;
        if length > MCP_MAX_BODY_BYTES {
            return Err(HttpError::TooLarge);
        }
        while body.len() < length {
            let mut more = [0u8; 8192];
            let read = stream.read(&mut more).await?;
            if read == 0 {
                return Err(HttpError::BadRequest("unexpected end of request body"));
            }
            body.extend_from_slice(&more[..read]);
            if body.len() > MCP_MAX_BODY_BYTES {
                return Err(HttpError::TooLarge);
            }
        }
        body.truncate(length);
    } else {
        body.clear();
    }
    Ok(HttpRequest {
        method,
        target,
        headers,
        body,
    })
}

fn is_loopback_host(value: &str, port: u16) -> bool {
    let trimmed = value.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == "[::1]" {
        return true;
    }
    let (host, port_part): (&str, Option<&str>) = if let Some(rest) = trimmed.strip_prefix("[::1]")
    {
        match rest.strip_prefix(':') {
            Some(rest) => ("[::1]", Some(rest)),
            None => return false,
        }
    } else if let Some((name, port_text)) = trimmed.rsplit_once(':') {
        if name.contains(':') {
            return false;
        }
        (name, Some(port_text))
    } else {
        (trimmed.as_str(), None)
    };
    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return false;
    }
    match port_part {
        None => true,
        Some(raw) => raw.parse::<u16>().ok() == Some(port),
    }
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        _ => "Error",
    }
}

async fn write_response_owned(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(&str, String)],
    body: &[u8],
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n",
        reason_phrase(status)
    );
    if !content_type.is_empty() {
        head.push_str(&format!("Content-Type: {content_type}\r\n"));
    }
    for (name, value) in extra_headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    // 204 No Content must not carry a body or Content-Length.
    if status != 204 {
        head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> std::io::Result<()> {
    let owned: Vec<(&str, String)> = extra_headers
        .iter()
        .map(|(name, value)| (*name, (*value).to_string()))
        .collect();
    write_response_owned(stream, status, content_type, &owned, body).await
}

async fn write_json_owned(
    stream: &mut TcpStream,
    status: u16,
    body: &Value,
    extra_headers: &[(&str, String)],
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    write_response_owned(
        stream,
        status,
        "application/json; charset=utf-8",
        extra_headers,
        &bytes,
    )
    .await
}

async fn write_json(
    stream: &mut TcpStream,
    status: u16,
    body: &Value,
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let owned: Vec<(&str, String)> = extra_headers
        .iter()
        .map(|(name, value)| (*name, (*value).to_string()))
        .collect();
    write_json_owned(stream, status, body, &owned).await
}

fn unauthorized_json() -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": { "code": -32001, "message": "Unauthorized: missing or invalid bearer token" }
    })
}

/* -------------------------------------------------------------------------- */
/* CORS (SSE endpoints only)                                                   */
/* -------------------------------------------------------------------------- */

const SSE_CORS_ALLOW_METHODS: &str = "GET, POST, OPTIONS";
const SSE_CORS_ALLOW_HEADERS: &str =
    "Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id";

/// CORS headers for `/sse` and `/messages`.
///
/// The request `Origin` is reflected (no cookies or ambient credentials are
/// used: the bearer token is required on every call), falling back to `*` when
/// no usable `Origin` was sent.
struct CorsHeaders {
    allow_origin: String,
    vary: bool,
}

impl CorsHeaders {
    fn for_request(origin: Option<&str>) -> Self {
        let trimmed = origin.map(str::trim).unwrap_or("");
        if !trimmed.is_empty()
            && trimmed.len() <= 512
            && !trimmed.chars().any(|ch| ch.is_control() || ch.is_whitespace())
        {
            Self {
                allow_origin: trimmed.to_string(),
                vary: true,
            }
        } else {
            Self {
                allow_origin: "*".to_string(),
                vary: false,
            }
        }
    }

    fn common(&self) -> Vec<(&'static str, String)> {
        let mut headers = vec![("Access-Control-Allow-Origin", self.allow_origin.clone())];
        if self.vary {
            headers.push(("Vary", "Origin".to_string()));
        }
        headers
    }

    fn preflight(&self, requested_headers: Option<&str>) -> Vec<(&'static str, String)> {
        let mut headers = self.common();
        headers.push((
            "Access-Control-Allow-Methods",
            SSE_CORS_ALLOW_METHODS.to_string(),
        ));
        // Echo the browser's requested header list when present (so web MCP
        // clients can send their own headers), else advertise the known set.
        let allow_headers = requested_headers
            .map(str::trim)
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 1024
                    && !value.chars().any(|ch| ch.is_control())
            })
            .map(str::to_string)
            .unwrap_or_else(|| SSE_CORS_ALLOW_HEADERS.to_string());
        headers.push(("Access-Control-Allow-Headers", allow_headers));
        headers.push(("Access-Control-Max-Age", "600".to_string()));
        headers
    }

    fn actual(&self) -> Vec<(&'static str, String)> {
        let mut headers = self.common();
        headers.push((
            "Access-Control-Expose-Headers",
            "Content-Type".to_string(),
        ));
        headers
    }

    fn unauthorized(&self) -> Vec<(&'static str, String)> {
        let mut headers = self.actual();
        headers.push(("WWW-Authenticate", "Bearer realm=\"znotes-mcp\"".to_string()));
        headers
    }
}

/* -------------------------------------------------------------------------- */
/* Request target / query helpers                                              */
/* -------------------------------------------------------------------------- */

fn split_target(target: &str) -> (&str, &str) {
    match target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (target, ""),
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let high = (bytes[index + 1] as char).to_digit(16);
                let low = (bytes[index + 2] as char).to_digit(16);
                match (high, low) {
                    (Some(high), Some(low)) => {
                        out.push((high * 16 + low) as u8);
                        index += 3;
                    }
                    _ => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if percent_decode(name) == key {
            return Some(percent_decode(value));
        }
    }
    None
}

/// Auth for the SSE endpoints: `Authorization: Bearer <token>` or
/// `?token=<token>` (browser `EventSource` cannot set headers). Both are
/// compared in constant time; the token is never echoed or logged.
fn sse_authorized(headers: &HashMap<String, String>, query: &str, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    if config::verify_bearer(headers.get("authorization").map(String::as_str), token) {
        return true;
    }
    match query_param(query, "token") {
        Some(candidate) => config::constant_time_eq(candidate.as_bytes(), token.as_bytes()),
        None => false,
    }
}

/* -------------------------------------------------------------------------- */
/* SSE transport (legacy MCP HTTP+SSE)                                         */
/* -------------------------------------------------------------------------- */

fn is_sse_stream_path(path: &str) -> bool {
    path == "/sse" || path == "/sse/"
}

fn is_sse_messages_path(path: &str) -> bool {
    path == "/messages" || path == "/messages/"
}

fn sse_endpoint_frame(session_id: &str) -> String {
    format!("event: endpoint\ndata: /messages?sessionId={session_id}\n\n")
}

fn sse_message_frame(payload: &str) -> String {
    format!("event: message\ndata: {payload}\n\n")
}

/// Write one HTTP/1.1 chunk (`<hex length>\r\n<payload>\r\n`). An empty
/// payload writes the terminating `0\r\n\r\n` chunk.
async fn write_sse_chunk<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    payload: &str,
) -> std::io::Result<()> {
    let bytes = payload.as_bytes();
    let mut frame = Vec::with_capacity(bytes.len() + 24);
    frame.extend_from_slice(format!("{:x}\r\n", bytes.len()).as_bytes());
    frame.extend_from_slice(bytes);
    frame.extend_from_slice(b"\r\n");
    writer.write_all(&frame).await?;
    writer.flush().await
}

async fn shutdown_requested(receiver: &mut watch::Receiver<bool>) {
    loop {
        let requested = *receiver.borrow();
        if requested {
            return;
        }
        if receiver.changed().await.is_err() {
            // Sender dropped: the server is stopping.
            return;
        }
    }
}

async fn handle_sse_stream(
    mut stream: TcpStream,
    request: HttpRequest,
    query: &str,
    token: &str,
    hub: Arc<SseHub>,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let cors = CorsHeaders::for_request(request.headers.get("origin").map(String::as_str));
    if !sse_authorized(&request.headers, query, token) {
        return write_json_owned(&mut stream, 401, &unauthorized_json(), &cors.unauthorized())
            .await;
    }
    if request.method != "GET" {
        let mut headers = cors.actual();
        headers.push(("Allow", "GET, OPTIONS".to_string()));
        return write_json_owned(
            &mut stream,
            405,
            &json!({ "error": "method_not_allowed", "allow": "GET" }),
            &headers,
        )
        .await;
    }

    let (sender, mut receiver) = mpsc::channel::<String>(SSE_SESSION_QUEUE);
    let Some(session_id) = hub.register(sender.clone()) else {
        return write_json_owned(
            &mut stream,
            503,
            &json!({ "error": "too_many_sessions" }),
            &cors.actual(),
        )
        .await;
    };

    let result = run_sse_stream(
        stream,
        &session_id,
        &cors,
        &mut receiver,
        &mut shutdown,
    )
    .await;
    hub.remove(&session_id, &sender);
    result
}

async fn run_sse_stream(
    mut stream: TcpStream,
    session_id: &str,
    cors: &CorsHeaders,
    receiver: &mut mpsc::Receiver<String>,
    shutdown: &mut watch::Receiver<bool>,
) -> std::io::Result<()> {
    // Handshake: long-lived event stream with chunked framing. No
    // Content-Length; the stream ends when the session closes.
    let mut head = String::from(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\nX-Accel-Buffering: no\r\nX-Content-Type-Options: nosniff\r\n",
    );
    for (name, value) in cors.actual() {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    stream.flush().await?;
    // The client POSTs to this relative URI; clients resolve it against the
    // SSE URL.
    write_sse_chunk(&mut stream, &sse_endpoint_frame(session_id)).await?;

    let (mut read_half, mut write_half) = stream.into_split();
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + SSE_HEARTBEAT_INTERVAL,
        SSE_HEARTBEAT_INTERVAL,
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut read_buffer = [0u8; 64];

    loop {
        tokio::select! {
            biased;
            _ = shutdown_requested(shutdown) => break,
            read = read_half.read(&mut read_buffer) => {
                match read {
                    // Client closed the connection (or sent EOF): clean up.
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
            }
            message = receiver.recv() => {
                let Some(payload) = message else {
                    break;
                };
                if write_sse_chunk(&mut write_half, &sse_message_frame(&payload))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                // Comment frame keeps the stream alive and detects dead peers.
                if write_sse_chunk(&mut write_half, ": keep-alive\n\n").await.is_err() {
                    break;
                }
            }
        }
    }

    let _ = write_sse_chunk(&mut write_half, "").await;
    let _ = write_half.shutdown().await;
    Ok(())
}

async fn handle_sse_message<H: McpHost>(
    mut stream: TcpStream,
    request: HttpRequest,
    query: &str,
    token: &str,
    host: Arc<H>,
    hub: &SseHub,
) -> std::io::Result<()> {
    let cors = CorsHeaders::for_request(request.headers.get("origin").map(String::as_str));
    let cors_headers = cors.actual();
    if !sse_authorized(&request.headers, query, token) {
        return write_json_owned(&mut stream, 401, &unauthorized_json(), &cors.unauthorized())
            .await;
    }
    if request.method != "POST" {
        let mut headers = cors_headers.clone();
        headers.push(("Allow", "POST, OPTIONS".to_string()));
        return write_json_owned(
            &mut stream,
            405,
            &json!({ "error": "method_not_allowed", "allow": "POST" }),
            &headers,
        )
        .await;
    }
    if let Some(content_type) = request.headers.get("content-type") {
        if !content_type
            .trim()
            .to_ascii_lowercase()
            .starts_with("application/json")
        {
            return write_json_owned(
                &mut stream,
                415,
                &json!({ "error": "unsupported_media_type" }),
                &cors_headers,
            )
            .await;
        }
    }
    let session_id = match query_param(query, "sessionId")
        .or_else(|| query_param(query, "session_id"))
    {
        Some(id) if !id.is_empty() => id,
        _ => {
            return write_json_owned(
                &mut stream,
                400,
                &json!({ "error": "missing_session_id" }),
                &cors_headers,
            )
            .await
        }
    };
    let Some(sender) = hub.sender(&session_id) else {
        return write_json_owned(
            &mut stream,
            404,
            &json!({ "error": "unknown_session" }),
            &cors_headers,
        )
        .await;
    };
    if sender.is_closed() {
        // The SSE stream already ended; the session cleanup task may be about
        // to remove it from the hub.
        return write_json_owned(
            &mut stream,
            404,
            &json!({ "error": "unknown_session" }),
            &cors_headers,
        )
        .await;
    }

    let payload: Value = match serde_json::from_slice(&request.body) {
        Ok(value) => value,
        Err(_) => {
            return write_json_owned(
                &mut stream,
                400,
                &protocol::parse_error_body(),
                &cors_headers,
            )
            .await
        }
    };

    // Run the (blocking, SQLite-backed) dispatcher off the async worker so
    // several POSTs on the same SSE session can be handled concurrently and
    // the stream keeps flushing.
    let task_host = host.clone();
    let task = tokio::task::spawn_blocking(move || -> Option<Value> {
        let ctx = RequestContext {
            db_path: task_host.db_path(),
            read_only: task_host.read_only(),
        };
        let reply = protocol::handle_payload(payload, &ctx);
        if !reply.changes.is_empty() {
            task_host.notify_changed(&reply.changes);
        }
        reply.body
    });
    let reply_body = match tokio::time::timeout(
        Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS),
        task,
    )
    .await
    {
        Ok(Ok(body)) => body,
        Ok(Err(_join_error)) => Some(json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": -32603, "message": "Internal error" }
        })),
        Err(_) => Some(json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": -32000, "message": "Request timed out" }
        })),
    };
    // Notifications have no body: no stream frame is sent for them.
    if let Some(body) = reply_body {
        if let Ok(text) = serde_json::to_string(&body) {
            let _ = tokio::time::timeout(
                Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS),
                sender.send(text),
            )
            .await;
        }
    }
    // 202 Accepted: responses travel on the SSE stream.
    write_response_owned(&mut stream, 202, "", &cors_headers, b"").await
}

/* -------------------------------------------------------------------------- */
/* Connection routing                                                          */
/* -------------------------------------------------------------------------- */

async fn handle_connection<H: McpHost>(
    mut stream: TcpStream,
    port: u16,
    token: &str,
    host: Arc<H>,
    hub: Arc<SseHub>,
    shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let request = match tokio::time::timeout(
        Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS),
        read_request(&mut stream),
    )
    .await
    {
        Ok(Ok(request)) => request,
        Ok(Err(HttpError::TooLarge)) => {
            return write_json(
                &mut stream,
                413,
                &json!({ "error": "request_too_large" }),
                &[],
            )
            .await
        }
        Ok(Err(HttpError::BadRequest(message))) => {
            return write_json(&mut stream, 400, &json!({ "error": message }), &[]).await
        }
        Ok(Err(HttpError::Closed)) | Ok(Err(HttpError::Io)) => return Ok(()),
        Err(_) => return Ok(()),
    };

    // DNS rebinding protection: only loopback Host headers are accepted.
    let host_header = request.headers.get("host").map(String::as_str).unwrap_or("");
    if !is_loopback_host(host_header, port) {
        return write_json(&mut stream, 403, &json!({ "error": "forbidden_host" }), &[]).await;
    }

    let (path, raw_query) = split_target(&request.target);
    let sse_stream_path = is_sse_stream_path(path);
    let sse_messages_path = is_sse_messages_path(path);
    let mcp_path = path == "/mcp" || path == "/mcp/";
    let query = raw_query.to_string();

    // CORS preflight for the browser-facing SSE endpoints (no token needed on
    // preflight; the actual request still requires it).
    if request.method == "OPTIONS" && (sse_stream_path || sse_messages_path) {
        let cors = CorsHeaders::for_request(request.headers.get("origin").map(String::as_str));
        let requested_headers = request
            .headers
            .get("access-control-request-headers")
            .map(String::as_str);
        let mut preflight = cors.preflight(requested_headers);
        // Chromium Private Network Access preflight (HTTPS page -> loopback).
        if request
            .headers
            .get("access-control-request-private-network")
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("true"))
        {
            preflight.push(("Access-Control-Allow-Private-Network", "true".to_string()));
        }
        return write_response_owned(&mut stream, 204, "", &preflight, b"").await;
    }

    if sse_stream_path {
        return handle_sse_stream(stream, request, &query, token, hub, shutdown).await;
    }
    if sse_messages_path {
        return handle_sse_message(stream, request, &query, token, host, &hub).await;
    }

    // Streamable HTTP `/mcp` stays strict: browser pages are never allowed to
    // call it (local agents are not browsers), so any Origin is rejected.
    if request.headers.contains_key("origin") {
        return write_json(&mut stream, 403, &json!({ "error": "forbidden_origin" }), &[]).await;
    }
    if !mcp_path {
        return write_json(&mut stream, 404, &json!({ "error": "not_found" }), &[]).await;
    }

    let response = handle_mcp_request(&mut stream, &request, token, host.as_ref());
    match tokio::time::timeout(Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS), response).await {
        Ok(result) => result,
        Err(_) => Ok(()),
    }
}

async fn handle_mcp_request<H: McpHost>(
    stream: &mut TcpStream,
    request: &HttpRequest,
    token: &str,
    host: &H,
) -> std::io::Result<()> {
    let authorized = config::verify_bearer(
        request.headers.get("authorization").map(String::as_str),
        token,
    );
    if !authorized {
        return write_json(
            stream,
            401,
            &unauthorized_json(),
            &[("WWW-Authenticate", "Bearer realm=\"znotes-mcp\"")],
        )
        .await;
    }

    if request.method != "POST" {
        return write_json(
            stream,
            405,
            &json!({ "error": "method_not_allowed", "allow": "POST" }),
            &[("Allow", "POST")],
        )
        .await;
    }

    if let Some(content_type) = request.headers.get("content-type") {
        if !content_type.trim().to_ascii_lowercase().starts_with("application/json") {
            return write_json(
                stream,
                415,
                &json!({ "error": "unsupported_media_type" }),
                &[],
            )
            .await;
        }
    }

    let payload: Value = match serde_json::from_slice(&request.body) {
        Ok(value) => value,
        Err(_) => return write_json(stream, 400, &protocol::parse_error_body(), &[]).await,
    };

    let ctx = RequestContext {
        db_path: host.db_path(),
        read_only: host.read_only(),
    };
    let reply = protocol::handle_payload(payload, &ctx);
    if !reply.changes.is_empty() {
        host.notify_changed(&reply.changes);
    }
    match reply.body {
        Some(body) => write_json(stream, 200, &body, &[]).await,
        None => write_response(stream, 202, "", &[], b"").await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};
    use znotes_core::db::open_db;

    struct TestHost {
        db_path: String,
        read_only: bool,
        events: Mutex<Vec<ToolOutcome>>,
    }

    impl McpHost for TestHost {
        fn db_path(&self) -> Option<String> {
            Some(self.db_path.clone())
        }

        fn read_only(&self) -> bool {
            self.read_only
        }

        fn notify_changed(&self, changes: &[ToolOutcome]) {
            self.events
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .extend_from_slice(changes);
        }
    }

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
                "znotes-mcp-server-{name}-{}-{stamp}",
                std::process::id()
            ));
            std::fs::create_dir_all(root.join(".znotes")).unwrap();
            let db_path = root.join(".znotes").join("index.db");
            let conn = open_db(&db_path).unwrap();
            znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
            Self { root, db_path }
        }
    }

    impl Drop for TestVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    const TEST_TOKEN: &str = "znmcp_test_token_0123456789";

    async fn spawn_test_server(host: Arc<TestHost>) -> (u16, oneshot::Sender<()>) {
        let (std_listener, port) = bind_loopback(0).expect("bind ephemeral port");
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let token = TEST_TOKEN.to_string();
        tokio::spawn(async move {
            serve(listener, port, token, host, shutdown_rx).await;
        });
        (port, shutdown_tx)
    }

    async fn send_raw(port: u16, raw: &[u8]) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect server");
        stream.write_all(raw).await.expect("write request");
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.expect("read response");
        String::from_utf8_lossy(&response).into_owned()
    }

    fn parse_response(raw: &str) -> (u16, String, String) {
        let (head, body) = raw.split_once("\r\n\r\n").expect("http response split");
        let status = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .expect("status code");
        (status, head.to_string(), body.to_string())
    }

    fn post_request(port: u16, token: Option<&str>, body: &str) -> Vec<u8> {
        let auth = token
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{auth}Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    #[test]
    fn loopback_binding_never_uses_wildcard_addresses() {
        let (listener, port) = bind_loopback(0).unwrap();
        assert_eq!(
            listener.local_addr().unwrap().ip().to_string(),
            "127.0.0.1"
        );
        assert_ne!(port, 0);
    }

    #[test]
    fn bind_loopback_falls_back_when_the_preferred_port_is_taken() {
        let occupied = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let taken = occupied.local_addr().unwrap().port();
        let (listener, actual) = bind_loopback(taken).unwrap();
        assert_ne!(actual, taken);
        assert!(actual > taken);
        assert_eq!(
            listener.local_addr().unwrap().ip().to_string(),
            "127.0.0.1"
        );
    }

    #[test]
    fn loopback_host_validation_accepts_only_loopback_spellings() {
        assert!(is_loopback_host("127.0.0.1:3927", 3927));
        assert!(is_loopback_host("localhost:3927", 3927));
        assert!(is_loopback_host("[::1]:3927", 3927));
        assert!(is_loopback_host("127.0.0.1", 3927));
        assert!(!is_loopback_host("evil.example:3927", 3927));
        assert!(!is_loopback_host("127.0.0.1:9999", 3927));
        assert!(!is_loopback_host("192.168.1.5:3927", 3927));
        assert!(!is_loopback_host("", 3927));
    }

    #[tokio::test]
    async fn server_requires_bearer_token_and_rejects_browser_or_foreign_requests() {
        let vault = TestVault::new("auth");
        let host = Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only: false,
            events: Mutex::new(Vec::new()),
        });
        let (port, shutdown) = spawn_test_server(host).await;
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        let (status, _, _) = parse_response(&send_raw(port, &post_request(port, None, ping)).await);
        assert_eq!(status, 401);

        let (status, _, _) =
            parse_response(&send_raw(port, &post_request(port, Some("wrong"), ping)).await);
        assert_eq!(status, 401);

        let (status, head, body) =
            parse_response(&send_raw(port, &post_request(port, Some(TEST_TOKEN), ping)).await);
        assert_eq!(status, 200, "{body}");
        assert!(head.to_ascii_lowercase().contains("content-type: application/json"));
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"], json!({}));

        // Browser origins are rejected even with a valid token.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://evil.example\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);

        // Foreign Host headers are rejected (DNS rebinding).
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: evil.example:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);

        // GET has no SSE stream: 405 with Allow: POST.
        let raw = format!(
            "GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 405);
        assert!(head.to_ascii_lowercase().contains("allow: post"));

        // Unknown path.
        let raw = format!(
            "POST /other HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 404);

        // Wrong content type.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 415);

        // Invalid JSON → JSON-RPC parse error.
        let (status, _, body) =
            parse_response(&send_raw(port, &post_request(port, Some(TEST_TOKEN), "{not json")).await);
        assert_eq!(status, 400);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"]["code"], -32700);

        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn server_handles_initialize_tools_and_notifications() {
        let vault = TestVault::new("init");
        let host = Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only: false,
            events: Mutex::new(Vec::new()),
        });
        let (port, shutdown) = spawn_test_server(host).await;

        let initialize = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "claude-code", "version": "1.0" }
            }
        });
        let (status, _, body) = parse_response(
            &send_raw(
                port,
                &post_request(port, Some(TEST_TOKEN), &initialize.to_string()),
            )
            .await,
        );
        assert_eq!(status, 200);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(value["result"]["serverInfo"]["name"], "znotes");
        assert_eq!(value["result"]["capabilities"]["tools"]["listChanged"], false);

        // Notification: 202 Accepted with an empty body.
        let notification = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let (status, _, body) = parse_response(
            &send_raw(port, &post_request(port, Some(TEST_TOKEN), notification)).await,
        );
        assert_eq!(status, 202);
        assert!(body.is_empty());

        let list = r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#;
        let (status, _, body) = parse_response(
            &send_raw(port, &post_request(port, Some(TEST_TOKEN), list)).await,
        );
        assert_eq!(status, 200);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            value["result"]["tools"].as_array().unwrap().len(),
            super::super::tools::TOOL_NAMES.len()
        );

        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn server_tools_call_mutates_db_and_notifies_host() {
        let vault = TestVault::new("mutate");
        let host = Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only: false,
            events: Mutex::new(Vec::new()),
        });
        let (port, shutdown) = spawn_test_server(host.clone()).await;

        let create = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "create_note", "arguments": { "title": "来自 MCP", "content": "第一段" } }
        });
        let (status, _, body) = parse_response(
            &send_raw(
                port,
                &post_request(port, Some(TEST_TOKEN), &create.to_string()),
            )
            .await,
        );
        assert_eq!(status, 200);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"]["isError"], false);
        let payload: Value = serde_json::from_str(
            value["result"]["content"][0]["text"].as_str().unwrap(),
        )
        .unwrap();
        let note_id = payload["id"].as_i64().unwrap();

        // The mutation reached the database and the host was notified.
        let conn = open_db(&vault.db_path).unwrap();
        let note = znotes_core::note::get_note(&conn, note_id).unwrap();
        assert_eq!(note.node.title, "来自 MCP");
        drop(conn);
        let events = host.events.lock().unwrap().clone();
        assert_eq!(events.len(), 1);
        assert!(events[0].mutated);
        assert_eq!(events[0].note_ids, vec![note_id]);
        assert_eq!(events[0].note_uids, vec![payload["uid"].as_str().unwrap()]);

        let edit = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "update_note",
                "arguments": { "note_id": note_id, "old_string": "第一段", "new_string": "第二段" }
            }
        });
        let (status, _, body) = parse_response(
            &send_raw(port, &post_request(port, Some(TEST_TOKEN), &edit.to_string())).await,
        );
        assert_eq!(status, 200);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"]["isError"], false);
        assert_eq!(host.events.lock().unwrap().len(), 2);

        let read = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "read_note", "arguments": { "note_id": note_id } }
        });
        let (_, _, body) = parse_response(
            &send_raw(port, &post_request(port, Some(TEST_TOKEN), &read.to_string())).await,
        );
        let value: Value = serde_json::from_str(&body).unwrap();
        let payload: Value = serde_json::from_str(
            value["result"]["content"][0]["text"].as_str().unwrap(),
        )
        .unwrap();
        assert!(payload["content"].as_str().unwrap().contains("1| 第二段"));
        // Reads do not emit change events.
        assert_eq!(host.events.lock().unwrap().len(), 2);

        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn server_read_only_rejects_mutating_tools() {
        let vault = TestVault::new("ro");
        let host = Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only: true,
            events: Mutex::new(Vec::new()),
        });
        let (port, shutdown) = spawn_test_server(host.clone()).await;
        let create = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "create_note", "arguments": { "title": "不该创建" } }
        });
        let (status, _, body) = parse_response(
            &send_raw(
                port,
                &post_request(port, Some(TEST_TOKEN), &create.to_string()),
            )
            .await,
        );
        assert_eq!(status, 200);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"]["isError"], true);
        let payload: Value = serde_json::from_str(
            value["result"]["content"][0]["text"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(payload["code"], "read_only");
        assert!(host.events.lock().unwrap().is_empty());

        let conn = open_db(&vault.db_path).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM nodes WHERE type = 'note'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn server_enforces_body_limit_and_accepts_chunked_requests() {
        let vault = TestVault::new("limits");
        let host = Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only: false,
            events: Mutex::new(Vec::new()),
        });
        let (port, shutdown) = spawn_test_server(host).await;

        // Declared body larger than the cap: rejected before reading it.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MCP_MAX_BODY_BYTES + 1
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 413);

        // Chunked request body (no Content-Length).
        let body = r#"{"jsonrpc":"2.0","id":9,"method":"ping"}"#;
        let (first, second) = body.split_at(10);
        let chunked = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{first}\r\n{:x}\r\n{second}\r\n0\r\n\r\n",
            first.len(),
            second.len()
        );
        let (status, _, response_body) =
            parse_response(&send_raw(port, chunked.as_bytes()).await);
        assert_eq!(status, 200, "{response_body}");
        let value: Value = serde_json::from_str(&response_body).unwrap();
        assert_eq!(value["id"], 9);

        let _ = shutdown.send(());
    }

    /* ---------------------------------------------------------------------- */
    /* Legacy HTTP+SSE transport tests                                         */
    /* ---------------------------------------------------------------------- */

    /// Minimal chunked-response SSE client for raw loopback tests.
    struct SseTestClient {
        stream: TcpStream,
        raw: Vec<u8>,
        body: Vec<u8>,
        chunk_finished: bool,
    }

    impl SseTestClient {
        fn decode_chunks(&mut self) {
            loop {
                if self.chunk_finished {
                    return;
                }
                let Some(line_end) = self.raw.windows(2).position(|window| window == b"\r\n")
                else {
                    return;
                };
                let size_line = String::from_utf8_lossy(&self.raw[..line_end]).to_string();
                let Ok(size) =
                    usize::from_str_radix(size_line.split(';').next().unwrap_or("").trim(), 16)
                else {
                    self.body.extend_from_slice(&self.raw);
                    self.raw.clear();
                    self.chunk_finished = true;
                    return;
                };
                let needed = line_end + 2 + size + 2;
                if self.raw.len() < needed {
                    return;
                }
                self.body
                    .extend_from_slice(&self.raw[line_end + 2..line_end + 2 + size]);
                self.raw.drain(..needed);
                if size == 0 {
                    self.chunk_finished = true;
                    return;
                }
            }
        }

        async fn pump(&mut self) -> bool {
            let mut chunk = [0u8; 2048];
            match tokio::time::timeout(Duration::from_secs(5), self.stream.read(&mut chunk)).await {
                Ok(Ok(0)) => {
                    self.chunk_finished = true;
                    false
                }
                Ok(Ok(read)) => {
                    self.raw.extend_from_slice(&chunk[..read]);
                    self.decode_chunks();
                    true
                }
                _ => false,
            }
        }

        /// Next complete SSE block (terminated by a blank line), or `None`
        /// when the stream ended (or timed out waiting for data).
        async fn next_block(&mut self) -> Option<String> {
            loop {
                self.decode_chunks();
                if let Some(position) = self.body.windows(2).position(|window| window == b"\n\n")
                {
                    let block = self.body[..position + 2].to_vec();
                    self.body.drain(..position + 2);
                    return Some(String::from_utf8_lossy(&block).into_owned());
                }
                if self.chunk_finished || !self.pump().await {
                    return None;
                }
            }
        }
    }

    async fn open_sse(port: u16, path: &str, extra_headers: &str) -> (u16, String, SseTestClient) {
        let mut stream = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect server");
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra_headers}Connection: keep-alive\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        let mut chunk = [0u8; 1024];
        let head_end = loop {
            if let Some(position) = raw.windows(4).position(|window| window == b"\r\n\r\n") {
                break position;
            }
            let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk))
                .await
                .expect("timed out reading SSE headers")
                .unwrap();
            assert!(read > 0, "connection closed before HTTP headers");
            raw.extend_from_slice(&chunk[..read]);
        };
        let head = String::from_utf8_lossy(&raw[..head_end]).into_owned();
        let status = head
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .expect("status code");
        let client = SseTestClient {
            stream,
            raw: raw[head_end + 4..].to_vec(),
            body: Vec::new(),
            chunk_finished: false,
        };
        (status, head, client)
    }

    async fn next_sse_block(client: &mut SseTestClient) -> String {
        tokio::time::timeout(Duration::from_secs(5), client.next_block())
            .await
            .expect("timed out waiting for an SSE block")
            .expect("SSE stream closed unexpectedly")
    }

    fn endpoint_session_id(block: &str) -> String {
        assert!(
            block.contains("event: endpoint\n"),
            "expected endpoint event, got {block:?}"
        );
        let data = block
            .lines()
            .find_map(|line| line.strip_prefix("data: "))
            .expect("endpoint data line");
        let uri = data.trim();
        assert!(
            uri.starts_with("/messages?sessionId="),
            "unexpected endpoint uri: {uri}"
        );
        uri.split_once("sessionId=").unwrap().1.to_string()
    }

    fn message_payload(block: &str) -> Value {
        assert!(
            block.contains("event: message\n"),
            "expected message event, got {block:?}"
        );
        let data = block
            .lines()
            .find_map(|line| line.strip_prefix("data: "))
            .expect("message data line");
        serde_json::from_str(data).expect("message data must be JSON")
    }

    async fn open_sse_session(port: u16, headers: &str) -> (String, SseTestClient) {
        let (status, head, mut client) = open_sse(port, "/sse", headers).await;
        assert_eq!(status, 200, "{head}");
        let block = next_sse_block(&mut client).await;
        (endpoint_session_id(&block), client)
    }

    async fn post_sse_message(
        port: u16,
        path: &str,
        token: Option<&str>,
        extra_headers: &str,
        body: &str,
    ) -> (u16, String, String) {
        let auth = token
            .map(|token| format!("Authorization: Bearer {token}\r\n"))
            .unwrap_or_default();
        let raw = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{auth}Content-Type: application/json\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        parse_response(&send_raw(port, raw.as_bytes()).await)
    }

    async fn next_sse_message(client: &mut SseTestClient) -> Value {
        message_payload(&next_sse_block(client).await)
    }

    fn sse_host_with_vault(vault: &TestVault, read_only: bool) -> Arc<TestHost> {
        Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only,
            events: Mutex::new(Vec::new()),
        })
    }

    #[test]
    fn sse_query_parsing_and_cors_headers() {
        assert_eq!(query_param("sessionId=abc&token=xyz", "sessionId").as_deref(), Some("abc"));
        assert_eq!(query_param("session_id=def", "session_id").as_deref(), Some("def"));
        assert_eq!(query_param("a=1&b=hello%20world", "b").as_deref(), Some("hello world"));
        assert_eq!(query_param("a=1&b=x%2By", "b").as_deref(), Some("x+y"));
        assert_eq!(query_param("a=1", "missing"), None);
        assert_eq!(percent_decode("znmcp_%41%62"), "znmcp_Ab");
        assert_eq!(split_target("/sse?token=abc"), ("/sse", "token=abc"));
        assert_eq!(split_target("/mcp"), ("/mcp", ""));
        assert!(is_sse_stream_path("/sse"));
        assert!(is_sse_stream_path("/sse/"));
        assert!(is_sse_messages_path("/messages"));
        assert!(!is_sse_messages_path("/messages/extra"));
        let block = sse_endpoint_frame("deadbeef");
        assert_eq!(block, "event: endpoint\ndata: /messages?sessionId=deadbeef\n\n");
        assert_eq!(
            sse_message_frame(r#"{"jsonrpc":"2.0","id":1}"#),
            "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1}\n\n"
        );
        let reflected = CorsHeaders::for_request(Some("http://localhost:5173"));
        let headers = reflected.preflight(None);
        assert!(headers.contains(&(
            "Access-Control-Allow-Origin",
            "http://localhost:5173".to_string()
        )));
        assert!(headers.contains(&("Vary", "Origin".to_string())));
        assert!(headers.iter().any(|(name, value)| *name
            == "Access-Control-Allow-Headers"
            && value.contains("Authorization")
            && value.contains("Content-Type")));
        let echoed = reflected.preflight(Some("authorization, mcp-protocol-version"));
        assert!(echoed.contains(&(
            "Access-Control-Allow-Headers",
            "authorization, mcp-protocol-version".to_string()
        )));
        let fallback = CorsHeaders::for_request(None);
        assert!(fallback
            .actual()
            .contains(&("Access-Control-Allow-Origin", "*".to_string())));
        // Header injection attempts fall back to `*`.
        let hostile = CorsHeaders::for_request(Some("http://evil.example\r\nX: y"));
        assert_eq!(hostile.allow_origin, "*");
    }

    #[tokio::test]
    async fn sse_handshake_sends_endpoint_event_with_session_id() {
        let vault = TestVault::new("sse-handshake");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let headers = format!("Authorization: Bearer {TEST_TOKEN}\r\nAccept: text/event-stream\r\n");

        let (status, head, mut client) = open_sse(port, "/sse", &headers).await;
        assert_eq!(status, 200, "{head}");
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("content-type: text/event-stream"), "{head}");
        assert!(lower.contains("cache-control: no-cache"), "{head}");
        assert!(lower.contains("connection: keep-alive"), "{head}");
        assert!(lower.contains("transfer-encoding: chunked"), "{head}");
        assert!(lower.contains("access-control-allow-origin: *"), "{head}");
        assert!(!lower.contains("content-length"), "{head}");

        let block = next_sse_block(&mut client).await;
        let session_id = endpoint_session_id(&block);
        assert_eq!(session_id.len(), 32, "{session_id}");
        assert!(session_id.chars().all(|ch| ch.is_ascii_hexdigit()));

        // A second stream gets its own session id.
        let (session_id_two, client_two) = open_sse_session(port, &headers).await;
        assert_ne!(session_id, session_id_two);
        drop(client);
        drop(client_two);
        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn sse_messages_deliver_json_rpc_responses_and_accept_notifications() {
        let vault = TestVault::new("sse-flow");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host.clone()).await;
        let headers = format!("Authorization: Bearer {TEST_TOKEN}\r\n");
        let (session_id, mut client) = open_sse_session(port, &headers).await;
        let endpoint = format!("/messages?sessionId={session_id}");

        // initialize: 202 from POST, JSON-RPC response on the SSE stream.
        let initialize = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": "web-mcp-client", "version": "1.0" }
            }
        });
        let (status, head, body) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", &initialize.to_string()).await;
        assert_eq!(status, 202, "{head}");
        assert!(body.is_empty());
        let reply = next_sse_message(&mut client).await;
        assert_eq!(reply["jsonrpc"], "2.0");
        assert_eq!(reply["id"], 1);
        assert_eq!(reply["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(reply["result"]["serverInfo"]["name"], "znotes");
        assert_eq!(reply["result"]["capabilities"]["tools"]["listChanged"], false);

        // Notification: 202 and no SSE frame (the next frame is the ping).
        let notification = r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let (status, _, body) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", notification).await;
        assert_eq!(status, 202);
        assert!(body.is_empty());
        let ping = r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#;
        let (status, _, _) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", ping).await;
        assert_eq!(status, 202);
        let pong = next_sse_message(&mut client).await;
        assert_eq!(pong, json!({ "jsonrpc": "2.0", "id": 2, "result": {} }));

        // tools/list.
        let list = r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#;
        let (status, _, _) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", list).await;
        assert_eq!(status, 202);
        let listed = next_sse_message(&mut client).await;
        assert_eq!(listed["id"], 3);
        assert_eq!(
            listed["result"]["tools"].as_array().unwrap().len(),
            super::super::tools::TOOL_NAMES.len()
        );

        // tools/call mutation reaches the DB and notifies the host.
        let create = json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "create_note", "arguments": { "title": "来自 SSE", "content": "第一段" } }
        });
        let (status, _, _) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", &create.to_string()).await;
        assert_eq!(status, 202);
        let created = next_sse_message(&mut client).await;
        assert_eq!(created["id"], 4);
        assert_eq!(created["result"]["isError"], false);
        let payload: Value = serde_json::from_str(
            created["result"]["content"][0]["text"].as_str().unwrap(),
        )
        .unwrap();
        let note_id = payload["id"].as_i64().unwrap();
        let conn = open_db(&vault.db_path).unwrap();
        let note = znotes_core::note::get_note(&conn, note_id).unwrap();
        assert_eq!(note.node.title, "来自 SSE");
        drop(conn);
        let events = host.events.lock().unwrap().clone();
        assert_eq!(events.len(), 1);
        assert!(events[0].mutated);
        assert_eq!(events[0].note_ids, vec![note_id]);

        // Batch payloads: one SSE frame carrying the response array.
        let batch = json!([
            { "jsonrpc": "2.0", "id": 10, "method": "ping" },
            { "jsonrpc": "2.0", "method": "notifications/initialized" },
            { "jsonrpc": "2.0", "id": 11, "method": "ping" }
        ]);
        let (status, _, _) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", &batch.to_string()).await;
        assert_eq!(status, 202);
        let batch_reply = next_sse_message(&mut client).await;
        let responses = batch_reply.as_array().expect("batch response array");
        assert_eq!(responses.len(), 2);
        assert_eq!(responses[0]["id"], 10);
        assert_eq!(responses[1]["id"], 11);

        // Invalid JSON: 400 with a JSON-RPC parse error and no SSE frame.
        let (status, _, body) =
            post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", "{not json").await;
        assert_eq!(status, 400);
        let parse_error: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parse_error["error"]["code"], -32700);
        let (status, _, _) = post_sse_message(
            port,
            &endpoint,
            Some(TEST_TOKEN),
            "",
            r#"{"jsonrpc":"2.0","id":12,"method":"ping"}"#,
        )
        .await;
        assert_eq!(status, 202);
        let after = next_sse_message(&mut client).await;
        assert_eq!(after["id"], 12);

        drop(client);
        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn sse_accepts_query_token_for_event_source_and_rejects_bad_auth() {
        let vault = TestVault::new("sse-auth");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;

        // EventSource-style GET with the token in the query string.
        let (status, head, mut client) =
            open_sse(port, &format!("/sse?token={TEST_TOKEN}"), "").await;
        assert_eq!(status, 200, "{head}");
        let session_id = endpoint_session_id(&next_sse_block(&mut client).await);
        // POST with the token in the query string and no Authorization header.
        let endpoint = format!("/messages?sessionId={session_id}&token={TEST_TOKEN}");
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let (status, _, body) = post_sse_message(port, &endpoint, None, "", ping).await;
        assert_eq!(status, 202, "{body}");
        assert_eq!(next_sse_message(&mut client).await["id"], 1);

        // POST with a valid header token and a wrong query token still works.
        let endpoint_bad_query = format!("/messages?sessionId={session_id}&token=wrong");
        let (status, _, _) =
            post_sse_message(port, &endpoint_bad_query, Some(TEST_TOKEN), "", ping).await;
        assert_eq!(status, 202);

        // GET with a wrong Authorization header but valid query token works.
        let headers = "Authorization: Bearer wrong\r\n";
        let (status, head, mut client_two) =
            open_sse(port, &format!("/sse?token={TEST_TOKEN}"), headers).await;
        assert_eq!(status, 200, "{head}");
        let _ = endpoint_session_id(&next_sse_block(&mut client_two).await);

        // Missing / wrong credentials on GET /sse.
        for path in ["/sse", "/sse?token=wrong", "/sse?token="] {
            let raw = format!(
                "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            );
            let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
            assert_eq!(status, 401, "path {path}: {body}");
            assert!(head.to_ascii_lowercase().contains("www-authenticate: bearer"));
            let value: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(value["error"]["code"], -32001);
        }

        // Missing / wrong credentials on POST /messages.
        let (status, _, _) = post_sse_message(
            port,
            &format!("/messages?sessionId={session_id}"),
            None,
            "",
            ping,
        )
        .await;
        assert_eq!(status, 401);
        let (status, _, _) = post_sse_message(
            port,
            &format!("/messages?sessionId={session_id}&token=wrong"),
            None,
            "",
            ping,
        )
        .await;
        assert_eq!(status, 401);
        let (status, _, _) = post_sse_message(
            port,
            &format!("/messages?sessionId={session_id}"),
            Some("wrong"),
            "",
            ping,
        )
        .await;
        assert_eq!(status, 401);

        drop(client);
        drop(client_two);
        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn sse_message_endpoint_reports_errors_and_methods() {
        let vault = TestVault::new("sse-errors");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let headers = format!("Authorization: Bearer {TEST_TOKEN}\r\n");
        let (session_id, mut client) = open_sse_session(port, &headers).await;
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        // Unknown session.
        let (status, _, body) = post_sse_message(
            port,
            "/messages?sessionId=does-not-exist",
            Some(TEST_TOKEN),
            "",
            ping,
        )
        .await;
        assert_eq!(status, 404);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"], "unknown_session");

        // Missing session id.
        let (status, _, body) =
            post_sse_message(port, "/messages", Some(TEST_TOKEN), "", ping).await;
        assert_eq!(status, 400);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"], "missing_session_id");

        // Wrong content type.
        let raw = format!(
            "POST /messages?sessionId={session_id} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 415);

        // Wrong methods.
        let raw = format!(
            "POST /sse HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 405);
        assert!(head.to_ascii_lowercase().contains("allow: get"));

        let raw = format!(
            "GET /messages?sessionId={session_id} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 405);
        assert!(head.to_ascii_lowercase().contains("allow: post"));

        // Foreign Host is still rejected on SSE endpoints (DNS rebinding).
        let raw = format!(
            "GET /sse HTTP/1.1\r\nHost: evil.example:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, _, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"], "forbidden_host");

        // The session is still healthy after the failed requests.
        let (status, _, _) = post_sse_message(
            port,
            &format!("/messages?sessionId={session_id}"),
            Some(TEST_TOKEN),
            "",
            ping,
        )
        .await;
        assert_eq!(status, 202);
        assert_eq!(next_sse_message(&mut client).await["id"], 1);

        drop(client);
        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn sse_supports_concurrent_requests_on_one_session() {
        let vault = TestVault::new("sse-concurrent");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let headers = format!("Authorization: Bearer {TEST_TOKEN}\r\n");
        let (session_id, mut client) = open_sse_session(port, &headers).await;
        let endpoint = format!("/messages?sessionId={session_id}");

        let mut handles = Vec::new();
        for index in 0..5 {
            let endpoint = endpoint.clone();
            let body = match index {
                0 => json!({ "jsonrpc": "2.0", "id": "a", "method": "ping" }).to_string(),
                1 => json!({ "jsonrpc": "2.0", "id": "b", "method": "tools/list" }).to_string(),
                2 => json!({
                    "jsonrpc": "2.0",
                    "id": "c",
                    "method": "initialize",
                    "params": { "protocolVersion": "2025-03-26" }
                })
                .to_string(),
                3 => json!({ "jsonrpc": "2.0", "id": "d", "method": "tools/list" }).to_string(),
                _ => json!({ "jsonrpc": "2.0", "id": "e", "method": "ping" }).to_string(),
            };
            handles.push(tokio::spawn(async move {
                post_sse_message(port, &endpoint, Some(TEST_TOKEN), "", &body).await
            }));
        }
        for handle in handles {
            let (status, head, _) = handle.await.expect("join concurrent POST");
            assert_eq!(status, 202, "{head}");
        }

        let mut ids = std::collections::BTreeSet::new();
        for _ in 0..5 {
            let reply = next_sse_message(&mut client).await;
            assert_eq!(reply["jsonrpc"], "2.0");
            let id = reply["id"].as_str().expect("string id").to_string();
            if id == "b" || id == "d" {
                assert_eq!(
                    reply["result"]["tools"].as_array().unwrap().len(),
                    super::super::tools::TOOL_NAMES.len()
                );
            } else if id == "c" {
                assert_eq!(reply["result"]["serverInfo"]["name"], "znotes");
            } else {
                assert_eq!(reply["result"], json!({}));
            }
            assert!(ids.insert(id), "duplicate response id");
        }
        assert_eq!(
            ids,
            ["a", "b", "c", "d", "e"]
                .into_iter()
                .map(str::to_string)
                .collect()
        );

        drop(client);
        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn sse_disconnect_cleans_up_sessions_and_shutdown_closes_streams() {
        let vault = TestVault::new("sse-cleanup");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let headers = format!("Authorization: Bearer {TEST_TOKEN}\r\n");
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        // Session 1: works, then the client disconnects.
        let (session_one, mut client_one) = open_sse_session(port, &headers).await;
        let endpoint_one = format!("/messages?sessionId={session_one}");
        let (status, _, _) =
            post_sse_message(port, &endpoint_one, Some(TEST_TOKEN), "", ping).await;
        assert_eq!(status, 202);
        assert_eq!(next_sse_message(&mut client_one).await["id"], 1);
        drop(client_one);

        // The server notices the disconnect and removes the session.
        let mut cleaned = false;
        for _ in 0..100 {
            let (status, _, _) =
                post_sse_message(port, &endpoint_one, Some(TEST_TOKEN), "", ping).await;
            if status == 404 {
                cleaned = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(cleaned, "disconnected SSE session should be removed");

        // Session 2: stays open until the server shuts down.
        let (_session_two, mut client_two) = open_sse_session(port, &headers).await;
        let _ = shutdown.send(());
        let closed = tokio::time::timeout(Duration::from_secs(3), client_two.next_block())
            .await
            .expect("SSE stream should close on shutdown");
        assert!(closed.is_none(), "expected end of stream, got {closed:?}");
    }

    #[tokio::test]
    async fn sse_cors_preflight_and_cross_origin_requests_for_browser_clients() {
        let vault = TestVault::new("sse-cors");
        let host = sse_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let origin = "http://localhost:5173";

        // Preflight needs no token and reflects the Origin.
        for path in ["/sse", "/messages?sessionId=anything"] {
            let raw = format!(
                "OPTIONS {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: authorization, content-type\r\nConnection: close\r\n\r\n"
            );
            let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
            assert_eq!(status, 204, "{head}");
            assert!(body.is_empty());
            let lower = head.to_ascii_lowercase();
            assert!(lower.contains(&format!("access-control-allow-origin: {origin}")), "{head}");
            assert!(lower.contains("vary: origin"), "{head}");
            assert!(lower.contains("access-control-allow-methods: get, post, options"), "{head}");
            let allow_headers = lower
                .lines()
                .find(|line| line.starts_with("access-control-allow-headers:"))
                .unwrap_or("");
            assert!(allow_headers.contains("authorization"), "{head}");
            assert!(allow_headers.contains("content-type"), "{head}");
            assert!(!lower.contains("content-length"), "204 has no body: {head}");
        }

        // Actual cross-origin GET /sse with bearer auth is allowed.
        let headers = format!(
            "Origin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nAccept: text/event-stream\r\n"
        );
        let (status, head, mut client) = open_sse(port, "/sse", &headers).await;
        assert_eq!(status, 200, "{head}");
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains(&format!("access-control-allow-origin: {origin}")), "{head}");
        assert!(lower.contains("vary: origin"), "{head}");
        let session_id = endpoint_session_id(&next_sse_block(&mut client).await);

        // Cross-origin POST /messages with bearer auth works and carries CORS.
        let ping = r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#;
        let (status, head, _) = post_sse_message(
            port,
            &format!("/messages?sessionId={session_id}"),
            Some(TEST_TOKEN),
            &format!("Origin: {origin}\r\n"),
            ping,
        )
        .await;
        assert_eq!(status, 202, "{head}");
        assert!(
            head.to_ascii_lowercase()
                .contains(&format!("access-control-allow-origin: {origin}")),
            "{head}"
        );
        assert_eq!(next_sse_message(&mut client).await["id"], 7);

        // Cross-origin without a token is still 401 (and readable by the page).
        let raw = format!(
            "GET /sse HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nConnection: close\r\n\r\n"
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 401);
        assert!(
            head.to_ascii_lowercase()
                .contains(&format!("access-control-allow-origin: {origin}")),
            "{head}"
        );

        // `/mcp` remains strict: any Origin is rejected even with a valid token.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"], "forbidden_origin");

        // Foreign Host with an allowed Origin is still blocked (DNS rebinding).
        let raw = format!(
            "GET /sse HTTP/1.1\r\nHost: evil.example:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);

        drop(client);
        let _ = shutdown.send(());
    }
}
