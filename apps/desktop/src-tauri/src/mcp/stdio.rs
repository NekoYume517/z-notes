//! `--mcp-stdio` bridge: proxies newline-delimited JSON-RPC on stdin/stdout to
//! the local HTTP MCP endpoint of the running desktop app.
//!
//! Many MCP clients (Claude Desktop, Codex, older Claude Code setups) only
//! support stdio servers. Spawning `znotes-desktop.exe --mcp-stdio` gives them
//! a stdio transport backed by the same loopback server, token and live UI
//! refresh. The bridge exits before Tauri starts (so the single-instance guard
//! never intercepts it) and never writes anything but JSON-RPC lines to stdout.

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};

use super::config::{self, MCP_PORT_FALLBACK_RANGE};
use super::http_client;

/// CLI flags that start the stdio bridge instead of the desktop UI.
pub const STDIO_FLAGS: [&str; 2] = ["--mcp-stdio", "--mcp-proxy"];

/// Where the bridge sends JSON-RPC messages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeTarget {
    pub port: u16,
    pub token: String,
}

/// Whether the current process was launched in stdio bridge mode.
pub fn is_stdio_mode() -> bool {
    std::env::args()
        .skip(1)
        .any(|argument| STDIO_FLAGS.contains(&argument.as_str()))
}

/// Run the stdio bridge against the running desktop app. Returns the process
/// exit code.
pub fn run_stdio_bridge() -> i32 {
    let target = resolve_target_from_env();
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let reader = std::io::BufReader::new(stdin.lock());
    let mut writer = stdout.lock();
    match run_stdio_loop(reader, &mut writer, target) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("znotes-mcp-stdio: {error}");
            1
        }
    }
}

/// Default vault root used by the desktop app (`<app data>/vault`).
///
/// Mirrors Tauri's `app_data_dir()` (Windows `%APPDATA%`, macOS
/// `~/Library/Application Support`, Linux `$XDG_DATA_HOME` or
/// `~/.local/share`) joined with the bundle identifier from `tauri.conf.json`.
pub fn default_vault_root() -> PathBuf {
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base = std::env::var_os("HOME").map(|home| {
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
    });
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share"))
        });
    base.unwrap_or_else(std::env::temp_dir)
        .join("com.znotes.desktop")
        .join("vault")
}

fn port_from_url(url: &str) -> Option<u16> {
    let rest = url.trim().strip_prefix("http://")?;
    let authority = rest.split('/').next()?;
    let (_, port_text) = authority.rsplit_once(':')?;
    port_text
        .trim()
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
}

fn probe_port(preferred: u16, token: &str) -> Option<u16> {
    let ping = r#"{"jsonrpc":"2.0","id":"znotes-probe","method":"ping"}"#;
    let last = (u32::from(preferred) + u32::from(MCP_PORT_FALLBACK_RANGE) - 1)
        .min(u32::from(config::MCP_MAX_PORT)) as u16;
    for port in preferred..=last {
        if let Ok(response) =
            http_client::post_json(port, token, ping, Duration::from_millis(1500))
        {
            if response.status == 200 || response.status == 202 {
                return Some(port);
            }
        }
    }
    None
}

/// Resolve the server port and token from environment overrides or the
/// vault's `.znotes/mcp.json`.
pub fn resolve_target_from_env() -> Result<BridgeTarget, String> {
    if let (Ok(url), Ok(token)) = (
        std::env::var("ZNOTES_MCP_URL"),
        std::env::var("ZNOTES_MCP_TOKEN"),
    ) {
        let url = url.trim().to_string();
        let token = token.trim().to_string();
        if !url.is_empty() && !token.is_empty() {
            let Some(port) = port_from_url(&url) else {
                return Err(format!(
                    "ZNOTES_MCP_URL 格式无效（需要 http://127.0.0.1:<端口>/mcp）：{url}"
                ));
            };
            return Ok(BridgeTarget { port, token });
        }
    }
    let vault_root = std::env::var("ZNOTES_VAULT_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_vault_root);
    let config_path = config::mcp_config_path(&vault_root);
    let Some(config) = config::load_config_readonly(&vault_root) else {
        return Err(format!(
            "未找到 Z-Notes MCP 配置（{}）。请先启动 Z-Notes，并在「设置 → MCP 通道」中启用。",
            config_path.display()
        ));
    };
    if config.require_auth && config.token.trim().is_empty() {
        return Err("Z-Notes MCP 配置缺少访问令牌，请在「设置 → MCP 通道」中重新生成。".to_string());
    }
    if !config.enabled {
        return Err(
            "Z-Notes 的 MCP 通道未启用。请打开 Z-Notes，在「设置 → MCP 通道」中开启后再使用 --mcp-stdio。"
                .to_string(),
        );
    }
    let token = config.token.clone();
    let last = (u32::from(config.port) + u32::from(MCP_PORT_FALLBACK_RANGE) - 1)
        .min(u32::from(config::MCP_MAX_PORT)) as u16;
    let Some(port) = probe_port(config.port, &token) else {
        return Err(format!(
            "无法连接 Z-Notes MCP 服务（尝试了端口 {}–{}）。请确认 Z-Notes 正在运行且 MCP 通道已开启。",
            config.port, last
        ));
    };
    Ok(BridgeTarget { port, token })
}

fn message_id(value: &Value) -> Option<Value> {
    match value {
        Value::Object(map) => map.get("id").cloned(),
        _ => None,
    }
}

fn error_response(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn write_line<W: Write>(writer: &mut W, value: &Value) -> std::io::Result<()> {
    let text = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    writer.write_all(text.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(max_chars).collect();
        out.push('…');
        out
    }
}

/// Extract JSON payloads from a `text/event-stream` body (`data:` lines).
fn parse_sse_payloads(body: &str) -> Vec<String> {
    let mut payloads = Vec::new();
    let mut current = String::new();
    for line in body.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            if !current.is_empty() {
                current.push('\n');
            }
            current.push_str(rest.strip_prefix(' ').unwrap_or(rest));
        } else if line.trim().is_empty() && !current.is_empty() {
            payloads.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        payloads.push(current);
    }
    payloads
}

/// Proxy newline-delimited JSON-RPC messages from `reader` to the target and
/// write responses to `writer`.
pub fn run_stdio_loop<R: BufRead, W: Write>(
    mut reader: R,
    writer: &mut W,
    target: Result<BridgeTarget, String>,
) -> std::io::Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        if read == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Result<Value, _> = serde_json::from_str(trimmed);
        let request_body = match &parsed {
            Ok(value) => serde_json::to_string(value).unwrap_or_else(|_| trimmed.to_string()),
            Err(_) => {
                write_line(
                    writer,
                    &error_response(Value::Null, -32700, "Parse error"),
                )?;
                continue;
            }
        };
        let id = parsed.as_ref().ok().and_then(message_id);
        let target = match &target {
            Ok(target) => target,
            Err(message) => {
                if let Some(id) = id {
                    write_line(writer, &error_response(id, -32000, message))?;
                } else {
                    eprintln!("znotes-mcp-stdio: {message}");
                }
                continue;
            }
        };
        match http_client::post_json(
            target.port,
            &target.token,
            &request_body,
            http_client::DEFAULT_CLIENT_TIMEOUT,
        ) {
            Ok(response) => {
                if response.status == 202 || response.status == 204 {
                    continue;
                }
                if response.status != 200 {
                    let message = format!(
                        "Z-Notes MCP 服务返回错误（HTTP {}）：{}",
                        response.status,
                        truncate_chars(response.body.trim(), 300)
                    );
                    if let Some(id) = id {
                        write_line(writer, &error_response(id, -32000, &message))?;
                    } else {
                        eprintln!("znotes-mcp-stdio: {message}");
                    }
                    continue;
                }
                let payloads = if response
                    .content_type
                    .to_ascii_lowercase()
                    .contains("text/event-stream")
                {
                    parse_sse_payloads(&response.body)
                } else {
                    vec![response.body]
                };
                for payload in payloads {
                    let text = payload.trim();
                    if text.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(text) {
                        Ok(value) => write_line(writer, &value)?,
                        Err(_) => {
                            if let Some(id) = id.clone() {
                                write_line(
                                    writer,
                                    &error_response(
                                        id,
                                        -32000,
                                        "Z-Notes MCP 服务返回了无法解析的响应",
                                    ),
                                )?;
                            }
                        }
                    }
                }
            }
            Err(message) => {
                if let Some(id) = id {
                    write_line(writer, &error_response(id, -32000, &message))?;
                } else {
                    eprintln!("znotes-mcp-stdio: {message}");
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::server::{self, McpHost};
    use crate::mcp::tools::ToolOutcome;
    use std::io::Cursor;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::net::TcpListener;
    use tokio::sync::oneshot;

    struct TestHost {
        db_path: String,
    }

    impl McpHost for TestHost {
        fn db_path(&self) -> Option<String> {
            Some(self.db_path.clone())
        }

        fn read_only(&self) -> bool {
            false
        }

        fn notify_changed(&self, _changes: &[ToolOutcome]) {}
    }

    fn temp_db(name: &str) -> (PathBuf, PathBuf) {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "znotes-mcp-stdio-{name}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(root.join(".znotes")).unwrap();
        let db_path = root.join(".znotes").join("index.db");
        let conn = znotes_core::db::open_db(&db_path).unwrap();
        znotes_core::default_folder::ensure_default_folder(&conn).unwrap();
        (root, db_path)
    }

    const TOKEN: &str = "znmcp_stdio_test_token";

    async fn spawn_server(db_path: &Path) -> (u16, oneshot::Sender<()>) {
        let (std_listener, port) = server::bind_loopback(0).unwrap();
        let listener = TcpListener::from_std(std_listener).unwrap();
        let host = Arc::new(TestHost {
            db_path: db_path.to_string_lossy().into_owned(),
        });
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let token = TOKEN.to_string();
        tokio::spawn(async move {
            // The stdio bridge sends the bearer token; keep the test server
            // protected so a wrong token still reports HTTP 401.
            server::serve(listener, port, token, true, host, shutdown_rx).await;
        });
        (port, shutdown_tx)
    }

    #[test]
    fn port_from_url_reads_loopback_http_urls() {
        assert_eq!(port_from_url("http://127.0.0.1:3927/mcp"), Some(3927));
        assert_eq!(port_from_url("http://localhost:4000/mcp"), Some(4000));
        assert_eq!(port_from_url("https://127.0.0.1:3927/mcp"), None);
        assert_eq!(port_from_url("http://127.0.0.1/mcp"), None);
        assert_eq!(port_from_url("garbage"), None);
    }

    #[test]
    fn sse_payloads_are_extracted_from_data_lines() {
        let body = "event: message\ndata: {\"a\":1}\n\ndata: {\"b\":2}\n";
        assert_eq!(
            parse_sse_payloads(body),
            vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]
        );
    }

    #[test]
    fn missing_config_returns_actionable_error_for_every_request() {
        let input = Cursor::new(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
        );
        let mut output = Vec::new();
        run_stdio_loop(input, &mut output, Err("MCP 通道未启用".to_string())).unwrap();
        let text = String::from_utf8(output).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 1, "notifications produce no output: {text}");
        let value: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(value["id"], 1);
        assert_eq!(value["error"]["code"], -32000);
        assert!(value["error"]["message"].as_str().unwrap().contains("MCP 通道未启用"));
    }

    #[test]
    fn invalid_json_line_answers_with_parse_error() {
        let input = Cursor::new("not json\n");
        let mut output = Vec::new();
        run_stdio_loop(input, &mut output, Err("unused".to_string())).unwrap();
        let value: Value = serde_json::from_str(String::from_utf8(output).unwrap().trim()).unwrap();
        assert_eq!(value["error"]["code"], -32700);
    }

    #[tokio::test]
    async fn stdio_loop_proxies_requests_and_skips_notification_output() {
        let (root, db_path) = temp_db("proxy");
        let (port, shutdown) = spawn_server(&db_path).await;
        let output = tokio::task::spawn_blocking(move || {
            let input = Cursor::new(
                concat!(
                    "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{},\"clientInfo\":{\"name\":\"test\",\"version\":\"1\"}}}\n",
                    "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
                    "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n",
                    "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"list_folders\",\"arguments\":{}}}\n"
                ),
            );
            let target = Ok(BridgeTarget {
                port,
                token: TOKEN.to_string(),
            });
            let mut output = Vec::new();
            run_stdio_loop(input, &mut output, target).unwrap();
            output
        })
        .await
        .unwrap();
        let text = String::from_utf8(output).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3, "{text}");
        let initialize: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(initialize["result"]["serverInfo"]["name"], "znotes");
        let listed: Value = serde_json::from_str(lines[1]).unwrap();
        assert!(listed["result"]["tools"].as_array().unwrap().len() >= 13);
        let folders: Value = serde_json::from_str(lines[2]).unwrap();
        let payload: Value = serde_json::from_str(
            folders["result"]["content"][0]["text"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(payload["folders"][0]["title"], "默认");
        let _ = shutdown.send(());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn stdio_loop_reports_http_errors_with_the_request_id() {
        let (root, db_path) = temp_db("httperror");
        let (port, shutdown) = spawn_server(&db_path).await;
        let output = tokio::task::spawn_blocking(move || {
            let input = Cursor::new("{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"ping\"}\n");
            let target = Ok(BridgeTarget {
                port,
                token: "wrong-token".to_string(),
            });
            let mut output = Vec::new();
            run_stdio_loop(input, &mut output, target).unwrap();
            output
        })
        .await
        .unwrap();
        let value: Value = serde_json::from_str(String::from_utf8(output).unwrap().trim()).unwrap();
        assert_eq!(value["id"], 7);
        assert_eq!(value["error"]["code"], -32000);
        assert!(value["error"]["message"].as_str().unwrap().contains("401"));
        let _ = shutdown.send(());
        let _ = std::fs::remove_dir_all(&root);
    }
}
