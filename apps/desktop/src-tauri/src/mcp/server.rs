//! Loopback HTTP transport for the local MCP channel (MCP Streamable HTTP).
//!
//! The server binds `127.0.0.1` only, requires `Authorization: Bearer <token>`
//! on every request, rejects browser `Origin` headers and non-loopback `Host`
//! headers (DNS rebinding protection), caps request headers/body size, and
//! answers JSON-RPC 2.0 over `POST /mcp` with `application/json` responses
//! (notifications receive `202 Accepted` with an empty body). `GET /mcp` and
//! `DELETE /mcp` answer `405 Method Not Allowed` because no SSE stream or
//! session state is offered.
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
/// loopback endpoint; each request is short-lived).
const MAX_CONCURRENT_CONNECTIONS: usize = 32;

/// Serve MCP requests until `shutdown` resolves or the sender is dropped.
pub async fn serve<H: McpHost>(
    listener: TcpListener,
    port: u16,
    token: String,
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
                            let connection = handle_connection(stream, port, &token, host.as_ref());
                            let _ = tokio::time::timeout(
                                Duration::from_secs(MCP_REQUEST_TIMEOUT_SECS),
                                connection,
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

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    extra_headers: &[(&str, &str)],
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
    head.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    let _ = stream.flush().await;
    let _ = stream.shutdown().await;
    Ok(())
}

async fn write_json(
    stream: &mut TcpStream,
    status: u16,
    body: &Value,
    extra_headers: &[(&str, &str)],
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    write_response(
        stream,
        status,
        "application/json; charset=utf-8",
        extra_headers,
        &bytes,
    )
    .await
}

async fn handle_connection<H: McpHost>(
    mut stream: TcpStream,
    port: u16,
    token: &str,
    host: &H,
) -> std::io::Result<()> {
    let request = match read_request(&mut stream).await {
        Ok(request) => request,
        Err(HttpError::TooLarge) => {
            return write_json(
                &mut stream,
                413,
                &json!({ "error": "request_too_large" }),
                &[],
            )
            .await
        }
        Err(HttpError::BadRequest(message)) => {
            return write_json(&mut stream, 400, &json!({ "error": message }), &[]).await
        }
        Err(HttpError::Closed) | Err(HttpError::Io) => return Ok(()),
    };

    // DNS rebinding protection: only loopback Host headers are accepted.
    let host_header = request.headers.get("host").map(String::as_str).unwrap_or("");
    if !is_loopback_host(host_header, port) {
        return write_json(&mut stream, 403, &json!({ "error": "forbidden_host" }), &[]).await;
    }
    // Browser pages are never allowed to call the channel: local agents are
    // not browsers, so any Origin header is rejected.
    if request.headers.contains_key("origin") {
        return write_json(&mut stream, 403, &json!({ "error": "forbidden_origin" }), &[]).await;
    }

    let path = request.target.split('?').next().unwrap_or("/");
    if path != "/mcp" && path != "/mcp/" {
        return write_json(&mut stream, 404, &json!({ "error": "not_found" }), &[]).await;
    }

    let authorized = config::verify_bearer(
        request.headers.get("authorization").map(String::as_str),
        token,
    );
    if !authorized {
        return write_json(
            &mut stream,
            401,
            &json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32001, "message": "Unauthorized: missing or invalid bearer token" }
            }),
            &[("WWW-Authenticate", "Bearer realm=\"znotes-mcp\"")],
        )
        .await;
    }

    if request.method != "POST" {
        return write_json(
            &mut stream,
            405,
            &json!({ "error": "method_not_allowed", "allow": "POST" }),
            &[("Allow", "POST")],
        )
        .await;
    }

    if let Some(content_type) = request.headers.get("content-type") {
        if !content_type.trim().to_ascii_lowercase().starts_with("application/json") {
            return write_json(
                &mut stream,
                415,
                &json!({ "error": "unsupported_media_type" }),
                &[],
            )
            .await;
        }
    }

    let payload: Value = match serde_json::from_slice(&request.body) {
        Ok(value) => value,
        Err(_) => {
            return write_json(&mut stream, 400, &protocol::parse_error_body(), &[]).await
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
        Some(body) => write_json(&mut stream, 200, &body, &[]).await,
        None => write_response(&mut stream, 202, "", &[], b"").await,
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
}
