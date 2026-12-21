//! Minimal blocking HTTP client for the loopback MCP endpoint.
//!
//! Used by the `--mcp-stdio` bridge (which proxies newline-delimited JSON-RPC
//! from stdin to the running desktop app) and by the settings page's "test
//! connection" command. It only ever talks to `127.0.0.1` over plain HTTP.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

/// Default timeout for a loopback request.
pub const DEFAULT_CLIENT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CLIENT_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Parsed HTTP response from the local MCP server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

/// POST one JSON-RPC payload to `http://127.0.0.1:<port>/mcp`.
///
/// An empty `token` omits the `Authorization` header entirely, which is what
/// the default loopback (no-auth) server expects.
pub fn post_json(
    port: u16,
    token: &str,
    body: &str,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    if token.contains(['\r', '\n']) {
        return Err("访问令牌包含非法字符".to_string());
    }
    let authorization = if token.is_empty() {
        String::new()
    } else {
        format!("Authorization: Bearer {token}\r\n")
    };
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, timeout)
        .map_err(|error| format!("无法连接本机 MCP 服务 127.0.0.1:{port}：{error}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let request = format!(
        "POST /mcp HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         {authorization}Content-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("发送请求失败：{error}"))?;
    stream
        .write_all(body.as_bytes())
        .map_err(|error| format!("发送请求失败：{error}"))?;
    let _ = stream.flush();

    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                raw.extend_from_slice(&chunk[..read]);
                if raw.len() > MAX_CLIENT_RESPONSE_BYTES {
                    return Err("MCP 服务响应过大".to_string());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                return Err("等待 MCP 服务响应超时".to_string())
            }
            Err(error) => return Err(format!("读取响应失败：{error}")),
        }
    }
    parse_response(&raw)
}

fn parse_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let Some(split) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
        return Err("MCP 服务返回了无效的 HTTP 响应".to_string());
    };
    let head = std::str::from_utf8(&raw[..split])
        .map_err(|_| "MCP 服务响应头不是有效 UTF-8".to_string())?;
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "MCP 服务响应缺少状态行".to_string())?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse().ok())
        .ok_or_else(|| "MCP 服务响应状态码无效".to_string())?;
    let mut content_type = String::new();
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim();
        match name.as_str() {
            "content-type" => content_type = value.to_string(),
            "content-length" => content_length = value.parse().ok(),
            "transfer-encoding" if value.to_ascii_lowercase().contains("chunked") => {
                chunked = true
            }
            _ => {}
        }
    }
    let body_bytes = &raw[split + 4..];
    let body = if chunked {
        decode_chunked(body_bytes)?
    } else if let Some(length) = content_length {
        body_bytes[..body_bytes.len().min(length)].to_vec()
    } else {
        body_bytes.to_vec()
    };
    Ok(HttpResponse {
        status,
        content_type,
        body: String::from_utf8_lossy(&body).into_owned(),
    })
}

fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut index = 0usize;
    loop {
        let Some(line_end) = raw[index..]
            .windows(2)
            .position(|window| window == b"\r\n")
            .map(|offset| index + offset)
        else {
            return Err("分块响应不完整".to_string());
        };
        let size_line = std::str::from_utf8(&raw[index..line_end])
            .map_err(|_| "分块大小无效".to_string())?;
        let size = usize::from_str_radix(size_line.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| "分块大小无效".to_string())?;
        index = line_end + 2;
        if size == 0 {
            break;
        }
        if index + size + 2 > raw.len() {
            return Err("分块响应不完整".to_string());
        }
        out.extend_from_slice(&raw[index..index + size]);
        index += size + 2;
    }
    Ok(out)
}
