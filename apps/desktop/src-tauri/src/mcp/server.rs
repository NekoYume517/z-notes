//! Loopback HTTP transport for the local MCP channel.
//!
//! Only the **Streamable HTTP** transport is offered on `POST /mcp`: it
//! answers JSON-RPC 2.0 with `application/json` responses (notifications
//! receive `202 Accepted` with an empty body). `GET /mcp` and `DELETE /mcp`
//! answer `405 Method Not Allowed` because no session state is offered on this
//! endpoint, and any other path (including the retired `/sse` and `/messages`
//! endpoints) answers `404 Not Found`.
//!
//! The server binds `127.0.0.1` only, rejects non-loopback `Host` headers
//! (DNS rebinding protection), and caps request headers/body size plus
//! timeouts.
//!
//! Authentication is opt-in (`require_auth`): by default loopback calls need no
//! token and any `Authorization` header (missing, stale or wrong) is ignored.
//! When `require_auth` is enabled every `/mcp` call must send
//! `Authorization: Bearer <token>` (compared in constant time and never
//! logged); missing or wrong tokens answer 401 with `WWW-Authenticate`.
//!
//! Browser-based MCP clients can call `/mcp` cross-origin: `OPTIONS /mcp`
//! answers the CORS preflight (including Chromium Private Network Access) and
//! every `/mcp` response carries CORS headers reflecting the `Origin`. No
//! cookies or ambient credentials are involved, and the loopback `Host` check
//! still blocks DNS rebinding.
//!
//! Every mutating tool call is forwarded to the [`McpHost`] so the desktop UI
//! can refresh its tree, list and open note immediately.

use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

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
/// loopback endpoint; each `/mcp` request is short-lived).
const MAX_CONCURRENT_CONNECTIONS: usize = 64;

/// Serve MCP requests until `shutdown` resolves or the sender is dropped.
pub async fn serve<H: McpHost>(
    listener: TcpListener,
    port: u16,
    token: String,
    require_auth: bool,
    host: Arc<H>,
    mut shutdown: oneshot::Receiver<()>,
) {
    let permits = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_CONNECTIONS));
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
                        tokio::spawn(async move {
                            let _permit = permit;
                            let _ = handle_connection(stream, port, &token, require_auth, host)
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
/* CORS (`/mcp` only, for browser-based MCP clients)                           */
/* -------------------------------------------------------------------------- */

const MCP_CORS_ALLOW_METHODS: &str = "POST, OPTIONS";
const MCP_CORS_ALLOW_HEADERS: &str =
    "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id";

/// CORS headers for the Streamable HTTP `/mcp` endpoint.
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
            MCP_CORS_ALLOW_METHODS.to_string(),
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
            .unwrap_or_else(|| MCP_CORS_ALLOW_HEADERS.to_string());
        headers.push(("Access-Control-Allow-Headers", allow_headers));
        headers.push(("Access-Control-Max-Age", "600".to_string()));
        headers
    }

    fn actual(&self) -> Vec<(&'static str, String)> {
        let mut headers = self.common();
        headers.push((
            "Access-Control-Expose-Headers",
            "Content-Type, Mcp-Session-Id".to_string(),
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
/* Request target helpers                                                      */
/* -------------------------------------------------------------------------- */

fn split_target(target: &str) -> (&str, &str) {
    match target.split_once('?') {
        Some((path, query)) => (path, query),
        None => (target, ""),
    }
}

/* -------------------------------------------------------------------------- */
/* Connection routing                                                          */
/* -------------------------------------------------------------------------- */

async fn handle_connection<H: McpHost>(
    mut stream: TcpStream,
    port: u16,
    token: &str,
    require_auth: bool,
    host: Arc<H>,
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

    let cors = CorsHeaders::for_request(request.headers.get("origin").map(String::as_str));

    // DNS rebinding protection: only loopback Host headers are accepted.
    let host_header = request.headers.get("host").map(String::as_str).unwrap_or("");
    if !is_loopback_host(host_header, port) {
        return write_json_owned(
            &mut stream,
            403,
            &json!({ "error": "forbidden_host" }),
            &cors.actual(),
        )
        .await;
    }

    let (path, _query) = split_target(&request.target);
    let mcp_path = path == "/mcp" || path == "/mcp/";
    if !mcp_path {
        // Only Streamable HTTP `/mcp` is served; retired paths such as `/sse`
        // and `/messages` (and unknown paths) answer 404.
        return write_json_owned(
            &mut stream,
            404,
            &json!({ "error": "not_found" }),
            &cors.actual(),
        )
        .await;
    }

    // CORS preflight for the browser-facing Streamable HTTP endpoint (no token
    // needed on preflight; the actual request requires it only when
    // `require_auth` is enabled).
    if request.method == "OPTIONS" {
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

    let response = handle_mcp_request(
        &mut stream,
        &request,
        token,
        require_auth,
        host.as_ref(),
    );
    match tokio::time::timeout(Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS), response).await {
        Ok(result) => result,
        Err(_) => Ok(()),
    }
}

async fn handle_mcp_request<H: McpHost>(
    stream: &mut TcpStream,
    request: &HttpRequest,
    token: &str,
    require_auth: bool,
    host: &H,
) -> std::io::Result<()> {
    let cors = CorsHeaders::for_request(request.headers.get("origin").map(String::as_str));
    if require_auth {
        let authorized = config::verify_bearer(
            request.headers.get("authorization").map(String::as_str),
            token,
        );
        if !authorized {
            return write_json_owned(stream, 401, &unauthorized_json(), &cors.unauthorized()).await;
        }
    }
    // When `require_auth` is false the loopback endpoint is open: any
    // `Authorization` header (missing, stale or wrong) is ignored so existing
    // client configs keep working without editing their headers.

    if request.method != "POST" {
        let mut headers = cors.actual();
        headers.push(("Allow", "POST".to_string()));
        return write_json_owned(
            stream,
            405,
            &json!({ "error": "method_not_allowed", "allow": "POST" }),
            &headers,
        )
        .await;
    }

    if let Some(content_type) = request.headers.get("content-type") {
        if !content_type.trim().to_ascii_lowercase().starts_with("application/json") {
            return write_json_owned(
                stream,
                415,
                &json!({ "error": "unsupported_media_type" }),
                &cors.actual(),
            )
            .await;
        }
    }

    let payload: Value = match serde_json::from_slice(&request.body) {
        Ok(value) => value,
        Err(_) => {
            return write_json_owned(stream, 400, &protocol::parse_error_body(), &cors.actual())
                .await
        }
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
        Some(body) => write_json_owned(stream, 200, &body, &cors.actual()).await,
        None => write_response_owned(stream, 202, "", &cors.actual(), b"").await,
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
        spawn_test_server_with_auth(host, false).await
    }

    async fn spawn_test_server_with_auth(
        host: Arc<TestHost>,
        require_auth: bool,
    ) -> (u16, oneshot::Sender<()>) {
        let (std_listener, port) = bind_loopback(0).expect("bind ephemeral port");
        let listener = TcpListener::from_std(std_listener).expect("tokio listener");
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let token = TEST_TOKEN.to_string();
        tokio::spawn(async move {
            serve(listener, port, token, require_auth, host, shutdown_rx).await;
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
    async fn server_requires_bearer_token_and_rejects_foreign_hosts() {
        let vault = TestVault::new("auth");
        let host = Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only: false,
            events: Mutex::new(Vec::new()),
        });
        let (port, shutdown) = spawn_test_server_with_auth(host, true).await;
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

        // Browser origins are allowed with CORS headers (valid token required).
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://evil.example\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 200, "{body}");
        assert!(
            head.to_ascii_lowercase()
                .contains("access-control-allow-origin: http://evil.example"),
            "{head}"
        );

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
    /* Streamable HTTP CORS and retired SSE endpoint tests                     */
    /* ---------------------------------------------------------------------- */

    fn browser_host_with_vault(vault: &TestVault, read_only: bool) -> Arc<TestHost> {
        Arc::new(TestHost {
            db_path: vault.db_path.to_string_lossy().into_owned(),
            read_only,
            events: Mutex::new(Vec::new()),
        })
    }

    #[test]
    fn cors_headers_reflect_origin_and_echo_requested_headers() {
        assert_eq!(split_target("/mcp?x=1"), ("/mcp", "x=1"));
        assert_eq!(split_target("/mcp"), ("/mcp", ""));
        let reflected = CorsHeaders::for_request(Some("http://localhost:5173"));
        let headers = reflected.preflight(None);
        assert!(headers.contains(&(
            "Access-Control-Allow-Origin",
            "http://localhost:5173".to_string()
        )));
        assert!(headers.contains(&("Vary", "Origin".to_string())));
        assert!(headers.contains(&(
            "Access-Control-Allow-Methods",
            "POST, OPTIONS".to_string()
        )));
        assert!(headers.iter().any(|(name, value)| *name
            == "Access-Control-Allow-Headers"
            && value.contains("Authorization")
            && value.contains("Content-Type")));
        let echoed = reflected.preflight(Some("authorization, mcp-protocol-version"));
        assert!(echoed.contains(&(
            "Access-Control-Allow-Headers",
            "authorization, mcp-protocol-version".to_string()
        )));
        let actual = reflected.actual();
        assert!(actual.contains(&(
            "Access-Control-Expose-Headers",
            "Content-Type, Mcp-Session-Id".to_string()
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
    async fn sse_and_messages_endpoints_are_removed() {
        let vault = TestVault::new("no-sse");
        let host = browser_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;

        // Legacy SSE endpoints answer 404 even with valid credentials.
        let raw = format!(
            "GET /sse HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, _, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 404);
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"], "not_found");

        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let raw = format!(
            "POST /messages?sessionId=abc&token={TEST_TOKEN} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 404);

        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn mcp_cors_preflight_allows_browser_clients() {
        let vault = TestVault::new("mcp-cors-preflight");
        let host = browser_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let origin = "https://example.test";

        // Preflight needs no token and reflects the Origin.
        let raw = format!(
            "OPTIONS /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: authorization, content-type, mcp-protocol-version\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n"
        );
        let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 204, "{head}");
        assert!(body.is_empty());
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains(&format!("access-control-allow-origin: {origin}")), "{head}");
        assert!(lower.contains("vary: origin"), "{head}");
        assert!(lower.contains("access-control-allow-methods: post, options"), "{head}");
        let allow_headers = lower
            .lines()
            .find(|line| line.starts_with("access-control-allow-headers:"))
            .unwrap_or("");
        assert!(allow_headers.contains("authorization"), "{head}");
        assert!(allow_headers.contains("content-type"), "{head}");
        assert!(lower.contains("access-control-allow-private-network: true"), "{head}");
        assert!(!lower.contains("content-length"), "204 has no body: {head}");

        // Default header list is advertised when the browser sends none.
        let raw = format!(
            "OPTIONS /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAccess-Control-Request-Method: POST\r\nConnection: close\r\n\r\n"
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 204, "{head}");
        let lower = head.to_ascii_lowercase();
        let allow_headers = lower
            .lines()
            .find(|line| line.starts_with("access-control-allow-headers:"))
            .unwrap_or("");
        assert!(allow_headers.contains("authorization"), "{head}");
        assert!(allow_headers.contains("mcp-protocol-version"), "{head}");

        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn mcp_cross_origin_requests_work_and_errors_carry_cors() {
        let vault = TestVault::new("mcp-cors");
        let host = browser_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server_with_auth(host, true).await;
        let origin = "https://example.test";
        let ping = r#"{"jsonrpc":"2.0","id":7,"method":"ping"}"#;

        // POST /mcp with Origin + valid bearer token → 200 JSON-RPC + CORS.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 200, "{body}");
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains(&format!("access-control-allow-origin: {origin}")), "{head}");
        assert!(lower.contains("vary: origin"), "{head}");
        assert!(
            lower.contains("access-control-expose-headers: content-type, mcp-session-id"),
            "{head}"
        );
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["id"], 7);
        assert_eq!(value["result"], json!({}));

        // tools/list still works from a browser origin.
        let list = r#"{"jsonrpc":"2.0","id":8,"method":"tools/list"}"#;
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{list}",
            list.len()
        );
        let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 200, "{body}");
        assert!(head
            .to_ascii_lowercase()
            .contains(&format!("access-control-allow-origin: {origin}")));
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            value["result"]["tools"].as_array().unwrap().len(),
            super::super::tools::TOOL_NAMES.len()
        );

        // Cross-origin without a token is still 401, readable by the page.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 401);
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains(&format!("access-control-allow-origin: {origin}")), "{head}");
        assert!(lower.contains("www-authenticate: bearer"), "{head}");

        // 405, 415 and 400 responses also carry CORS headers.
        let raw = format!(
            "GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nConnection: close\r\n\r\n"
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 405);
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("allow: post"), "{head}");
        assert!(lower.contains(&format!("access-control-allow-origin: {origin}")), "{head}");

        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 415);
        assert!(head
            .to_ascii_lowercase()
            .contains(&format!("access-control-allow-origin: {origin}")));

        let bad = "{not json";
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{bad}",
            bad.len()
        );
        let (status, head, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 400);
        assert!(head
            .to_ascii_lowercase()
            .contains(&format!("access-control-allow-origin: {origin}")));

        // Foreign Host with an allowed Origin is still blocked (DNS rebinding).
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: evil.example:{port}\r\nOrigin: {origin}\r\nAuthorization: Bearer {TEST_TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);

        let _ = shutdown.send(());
    }
    #[tokio::test]
    async fn server_without_require_auth_ignores_authorization_header() {
        let vault = TestVault::new("no-auth");
        let host = browser_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server(host).await;
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        // No Authorization header at all: served normally.
        let (status, _, body) =
            parse_response(&send_raw(port, &post_request(port, None, ping)).await);
        assert_eq!(status, 200, "{body}");
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"], json!({}));

        // A stale or wrong bearer token is ignored, not rejected.
        let (status, _, body) =
            parse_response(&send_raw(port, &post_request(port, Some("stale-token"), ping)).await);
        assert_eq!(status, 200, "{body}");
        let (status, _, body) = parse_response(
            &send_raw(port, &post_request(port, Some(TEST_TOKEN), ping)).await,
        );
        assert_eq!(status, 200, "{body}");

        // Cross-origin requests without a token also succeed (CORS still set).
        let origin = "https://example.test";
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 200, "{body}");
        assert!(head
            .to_ascii_lowercase()
            .contains(&format!("access-control-allow-origin: {origin}")));
        assert!(!head.to_ascii_lowercase().contains("www-authenticate"));

        // Loopback Host check still applies without auth.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: evil.example:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, _, _) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 403);

        let _ = shutdown.send(());
    }

    #[tokio::test]
    async fn server_with_require_auth_answers_401_with_cors_and_challenge() {
        let vault = TestVault::new("auth-401");
        let host = browser_host_with_vault(&vault, false);
        let (port, shutdown) = spawn_test_server_with_auth(host, true).await;
        let origin = "https://example.test";
        let ping = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

        // Missing token: 401 JSON-RPC error with WWW-Authenticate and CORS.
        let raw = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ping}",
            ping.len()
        );
        let (status, head, body) = parse_response(&send_raw(port, raw.as_bytes()).await);
        assert_eq!(status, 401);
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("www-authenticate: bearer"), "{head}");
        assert!(
            lower.contains(&format!("access-control-allow-origin: {origin}")),
            "{head}"
        );
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["error"]["code"], -32001);

        // Wrong token: 401 as well.
        let (status, head, _) =
            parse_response(&send_raw(port, &post_request(port, Some("wrong"), ping)).await);
        assert_eq!(status, 401);
        assert!(head.to_ascii_lowercase().contains("www-authenticate: bearer"));

        // Correct token: 200.
        let (status, _, body) = parse_response(
            &send_raw(port, &post_request(port, Some(TEST_TOKEN), ping)).await,
        );
        assert_eq!(status, 200, "{body}");
        let value: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(value["result"], json!({}));

        let _ = shutdown.send(());
    }
}
