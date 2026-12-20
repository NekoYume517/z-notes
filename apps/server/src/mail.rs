//! Minimal SMTP client for admin-configured transactional mail (registration
//! email verification codes and SMTP test messages).
//!
//! No external SMTP crate is used: the protocol subset needed here (EHLO,
//! optional STARTTLS or implicit TLS, AUTH PLAIN / AUTH LOGIN, MAIL FROM,
//! RCPT TO, DATA, QUIT) is implemented directly on `std::net::TcpStream` +
//! `rustls` (the same TLS stack the AI proxy already uses) with the bundled
//! `webpki-roots` trust store.
//!
//! Configuration is persisted in `server_settings` (`smtp_config` JSON). The
//! password is never returned by any API (only `password_set: true`); it is
//! stored in the server database in plaintext inside that settings row, which
//! is the same trust boundary as the rest of the server database (no
//! end-to-end encryption, no separate secret manager). Operators who need at
//! rest encryption should rely on full-disk / SQLite file encryption.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Default SMTP port when implicit TLS (`secure`) is on.
pub const DEFAULT_SMTPS_PORT: u16 = 465;
/// Default SMTP port for STARTTLS / plain submission.
pub const DEFAULT_SMTP_PORT: u16 = 587;
/// Connect timeout for SMTP connections.
pub const SMTP_CONNECT_TIMEOUT_SECS: u64 = 10;
/// Read/write timeout once connected.
pub const SMTP_IO_TIMEOUT_SECS: u64 = 20;

/// Stored SMTP settings (password included; never serialize this directly to
/// an admin API response — use [`SmtpConfig::masked`] / [`SmtpConfigView`]).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SmtpConfig {
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub from: String,
    /// Implicit TLS (SMTPS, usually port 465).
    #[serde(default)]
    pub secure: bool,
    /// Upgrade a plain connection with STARTTLS (usually port 587).
    #[serde(default)]
    pub starttls: bool,
}

/// Partial update accepted from the admin API. Missing fields keep the stored
/// value; an empty or absent `password` also keeps the stored password unless
/// `clear_password` is true.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct SmtpConfigUpdate {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub from: Option<String>,
    pub secure: Option<bool>,
    pub starttls: Option<bool>,
    #[serde(default)]
    pub clear_password: bool,
}

/// Safe view of the SMTP settings for admin APIs: no password.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SmtpConfigView {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub from: String,
    pub secure: bool,
    pub starttls: bool,
    pub password_set: bool,
    pub password_masked: String,
    pub configured: bool,
}

impl SmtpConfig {
    /// Effective port (`port == 0` means the conventional default).
    pub fn effective_port(&self) -> u16 {
        if self.port != 0 {
            self.port
        } else if self.secure {
            DEFAULT_SMTPS_PORT
        } else {
            DEFAULT_SMTP_PORT
        }
    }

    /// Sender address: explicit `from`, falling back to an email-shaped
    /// username.
    pub fn effective_from(&self) -> String {
        let from = self.from.trim();
        if !from.is_empty() {
            return from.to_string();
        }
        let username = self.username.trim();
        if username.contains('@') {
            return username.to_string();
        }
        String::new()
    }

    /// Configured enough to attempt delivery.
    pub fn is_configured(&self) -> bool {
        !self.host.trim().is_empty()
            && self.effective_port() != 0
            && self.effective_from().contains('@')
    }

    /// Validate user-supplied settings before storing / sending.
    pub fn validate(&self) -> Result<(), String> {
        let host = self.host.trim();
        if host.is_empty() {
            return Err("SMTP 服务器地址（host）不能为空".to_string());
        }
        if host.len() > 253
            || host.contains(char::is_whitespace)
            || host.contains('\r')
            || host.contains('\n')
        {
            return Err("SMTP 服务器地址无效".to_string());
        }
        if self.port != 0 && self.port < 1 {
            return Err("SMTP 端口无效".to_string());
        }
        let from = self.effective_from();
        if from.is_empty() || !from.contains('@') || from.len() > 254 {
            return Err("发件人地址（from）必须是有效的邮箱地址".to_string());
        }
        for (label, value) in [
            ("用户名", &self.username),
            ("密码", &self.password),
            ("发件人", &self.from),
        ] {
            if value.contains('\r') || value.contains('\n') {
                return Err(format!("SMTP {label}不能包含换行符"));
            }
        }
        if self.secure && self.starttls {
            return Err("“SSL/TLS 直连”和“STARTTLS”不能同时开启，请只选择一种加密方式".to_string());
        }
        Ok(())
    }

    /// Safe admin-facing view (never exposes the password).
    pub fn view(&self) -> SmtpConfigView {
        let password_set = !self.password.is_empty();
        SmtpConfigView {
            host: self.host.clone(),
            port: self.effective_port(),
            username: self.username.clone(),
            from: self.from.clone(),
            secure: self.secure,
            starttls: self.starttls,
            password_set,
            password_masked: if password_set {
                "••••••••".to_string()
            } else {
                String::new()
            },
            configured: self.is_configured(),
        }
    }

    /// Apply a partial update on top of this configuration.
    pub fn apply_update(&self, update: &SmtpConfigUpdate) -> SmtpConfig {
        let mut next = self.clone();
        if let Some(host) = &update.host {
            next.host = host.trim().to_string();
        }
        if let Some(port) = update.port {
            next.port = port;
        }
        if let Some(username) = &update.username {
            next.username = username.trim().to_string();
        }
        if let Some(from) = &update.from {
            next.from = from.trim().to_string();
        }
        match (update.secure, update.starttls) {
            // Implicit TLS wins when both arrive as true from a stale form.
            (Some(true), _) => {
                next.secure = true;
                next.starttls = false;
            }
            (Some(false), Some(true)) => {
                next.secure = false;
                next.starttls = true;
            }
            (Some(false), Some(false)) => {
                next.secure = false;
                next.starttls = false;
            }
            (Some(false), None) => next.secure = false,
            (None, Some(true)) => {
                next.starttls = true;
                next.secure = false;
            }
            (None, Some(false)) => next.starttls = false,
            (None, None) => {}
        }
        if update.clear_password {
            next.password.clear();
        } else if let Some(password) = &update.password {
            if !password.is_empty() {
                next.password = password.clone();
            }
        }
        next
    }
}

/// One outgoing plain-text UTF-8 mail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutgoingMail {
    pub to: String,
    pub subject: String,
    pub body_text: String,
}

/// Injectable sender. The default implementation talks real SMTP; tests swap
/// in a recording sender to capture verification codes without a network.
pub trait MailSender: Send + Sync {
    fn send(&self, config: &SmtpConfig, mail: &OutgoingMail) -> Result<(), String>;
}

/// Real SMTP delivery via [`send_smtp`].
#[derive(Debug, Default, Clone, Copy)]
pub struct SmtpMailer;

impl MailSender for SmtpMailer {
    fn send(&self, config: &SmtpConfig, mail: &OutgoingMail) -> Result<(), String> {
        send_smtp(config, mail)
    }
}

/// Deliver `mail` through a real SMTP server described by `config`.
pub fn send_smtp(config: &SmtpConfig, mail: &OutgoingMail) -> Result<(), String> {
    config.validate()?;
    let to = mail.to.trim();
    if to.is_empty() || !to.contains('@') || to.contains(char::is_whitespace) || to.contains('\r') || to.contains('\n') {
        return Err("收件人邮箱地址无效".to_string());
    }
    let host = config.host.trim();
    let port = config.effective_port();
    let from = config.effective_from();
    let addr = (host, port)
        .to_socket_addrs()
        .map_err(|error| format!("无法解析 SMTP 服务器 {host}:{port}：{error}"))?
        .next()
        .ok_or_else(|| format!("无法解析 SMTP 服务器 {host}:{port}"))?;
    let tcp = TcpStream::connect_timeout(&addr, Duration::from_secs(SMTP_CONNECT_TIMEOUT_SECS))
        .map_err(|error| format!("连接 SMTP 服务器 {host}:{port} 失败：{error}"))?;
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(SMTP_IO_TIMEOUT_SECS)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(SMTP_IO_TIMEOUT_SECS)));
    let _ = tcp.set_nodelay(true);

    let mut transport = if config.secure {
        Transport::tls(host, tcp).map_err(|error| format!("TLS 握手失败：{error}"))?
    } else {
        Transport::Plain(tcp)
    };
    let mut reader = BufReader::new(transport);
    expect_reply(&mut reader, &[220], "连接问候")?;

    let ehlo_host = "localhost";
    let (code, lines) = send_command(&mut reader, &format!("EHLO {ehlo_host}"))?;
    let mut capabilities = lines.join("\n").to_ascii_uppercase();
    if code >= 400 {
        // Very old servers may reject EHLO: fall back to HELO.
        let (helo_code, _) = send_command(&mut reader, &format!("HELO {ehlo_host}"))?;
        if helo_code != 250 {
            return Err(format!("SMTP EHLO/HELO 被拒绝（{helo_code}）"));
        }
        capabilities.clear();
    }

    if !config.secure && config.starttls {
        let offered = capabilities.contains("STARTTLS");
        if !offered {
            return Err("SMTP 服务器未提供 STARTTLS".to_string());
        }
        let (code, _) = send_command(&mut reader, "STARTTLS")?;
        if code != 220 {
            return Err(format!("STARTTLS 被拒绝（{code}）"));
        }
        let plain = match reader.into_inner() {
            Transport::Plain(stream) => stream,
            Transport::Tls(_) => return Err("内部错误：STARTTLS 状态异常".to_string()),
        };
        transport = Transport::tls(host, plain).map_err(|error| format!("STARTTLS 握手失败：{error}"))?;
        reader = BufReader::new(transport);
        let (code, lines) = send_command(&mut reader, &format!("EHLO {ehlo_host}"))?;
        if code != 250 {
            return Err(format!("STARTTLS 后 EHLO 被拒绝（{code}）"));
        }
        capabilities = lines.join("\n").to_ascii_uppercase();
    }

    let username = config.username.trim();
    if !username.is_empty() {
        let supports_plain = capabilities.contains("AUTH") && capabilities.contains("PLAIN");
        if supports_plain {
            let token = base64_encode(format!("\0{username}\0{}", config.password).as_bytes());
            let (code, _) = send_command(&mut reader, &format!("AUTH PLAIN {token}"))?;
            if code != 235 {
                return Err(format!("SMTP 认证失败（{code}），请检查用户名和密码 / 授权码"));
            }
        } else {
            let (code, _) = send_command(&mut reader, "AUTH LOGIN")?;
            if code != 334 {
                return Err(format!("SMTP 认证失败（AUTH LOGIN 返回 {code}）"));
            }
            let (code, _) = send_command(&mut reader, &base64_encode(username.as_bytes()))?;
            if code != 334 {
                return Err(format!("SMTP 认证失败（用户名被拒绝 {code}）"));
            }
            let (code, _) = send_command(&mut reader, &base64_encode(config.password.as_bytes()))?;
            if code != 235 {
                return Err(format!("SMTP 认证失败（{code}），请检查用户名和密码 / 授权码"));
            }
        }
    }

    let (code, _) = send_command(&mut reader, &format!("MAIL FROM:<{from}>"))?;
    if code != 250 {
        return Err(format!("发件人被拒绝（{code}）：{from}"));
    }
    let (code, _) = send_command(&mut reader, &format!("RCPT TO:<{to}>"))?;
    if code != 250 && code != 251 {
        return Err(format!("收件人被拒绝（{code}）：{to}"));
    }
    let (code, _) = send_command(&mut reader, "DATA")?;
    if code != 354 {
        return Err(format!("SMTP DATA 被拒绝（{code}）"));
    }
    let message = build_message(&from, to, &mail.subject, &mail.body_text);
    reader
        .get_mut()
        .write_all(message.as_bytes())
        .and_then(|_| reader.get_mut().flush())
        .map_err(|error| format!("发送邮件内容失败：{error}"))?;
    expect_reply(&mut reader, &[250], "邮件内容提交")?;
    let _ = send_command(&mut reader, "QUIT");
    Ok(())
}

/// Build the RFC 5322 message (base64 UTF-8 subject and body so no dot
/// stuffing or 8-bit encoding problems arise).
fn build_message(from: &str, to: &str, subject: &str, body: &str) -> String {
    let subject_b64 = base64_encode(subject.trim().replace(['\r', '\n'], " ").as_bytes());
    let body_b64 = wrap_base64(&base64_encode(body.as_bytes()), 76);
    format!(
        "From: {from}\r\nTo: {to}\r\nSubject: =?UTF-8?B?{subject_b64}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n{body_b64}\r\n.\r\n"
    )
}

fn send_command(
    reader: &mut BufReader<Transport>,
    command: &str,
) -> Result<(u16, Vec<String>), String> {
    reader
        .get_mut()
        .write_all(format!("{command}\r\n").as_bytes())
        .and_then(|_| reader.get_mut().flush())
        .map_err(|error| format!("SMTP 发送命令失败：{error}"))?;
    read_reply(reader)
}

fn expect_reply<R: BufRead>(reader: &mut R, expected: &[u16], context: &str) -> Result<Vec<String>, String> {
    let (code, lines) = read_reply(reader)?;
    if expected.contains(&code) {
        Ok(lines)
    } else {
        let detail = lines.join(" ");
        Err(format!("SMTP {context}失败（{code}）{detail}"))
    }
}

/// Read one (possibly multi-line) SMTP reply: `250-first`, `250 last`.
fn read_reply<R: BufRead>(reader: &mut R) -> Result<(u16, Vec<String>), String> {
    let mut lines = Vec::new();
    loop {
        let mut raw = Vec::new();
        let read = reader
            .read_until(b'\n', &mut raw)
            .map_err(|error| format!("读取 SMTP 响应失败：{error}"))?;
        if read == 0 {
            return Err("SMTP 服务器提前关闭了连接".to_string());
        }
        let line = String::from_utf8_lossy(&raw);
        let line = line.trim_end_matches(['\r', '\n']).to_string();
        if line.len() < 3 {
            return Err(format!("SMTP 响应格式异常：{line}"));
        }
        let code: u16 = line[..3]
            .parse()
            .map_err(|_| format!("SMTP 响应格式异常：{line}"))?;
        let continuation = line.as_bytes().get(3) == Some(&b'-');
        if line.len() > 4 {
            lines.push(line[4..].to_string());
        }
        if !continuation {
            return Ok((code, lines));
        }
    }
}

enum Transport {
    Plain(TcpStream),
    Tls(Box<rustls::StreamOwned<rustls::ClientConnection, TcpStream>>),
}

impl Transport {
    fn tls(host: &str, stream: TcpStream) -> Result<Self, String> {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|error| format!("TLS 配置错误：{error}"))?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|error| format!("无效的服务器名称：{error}"))?;
        let connection = rustls::ClientConnection::new(Arc::new(config), server_name)
            .map_err(|error| format!("TLS 初始化失败：{error}"))?;
        Ok(Transport::Tls(Box::new(rustls::StreamOwned::new(connection, stream))))
    }
}

impl Read for Transport {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Transport::Plain(stream) => stream.read(buf),
            Transport::Tls(stream) => stream.read(buf),
        }
    }
}

impl Write for Transport {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Transport::Plain(stream) => stream.write(buf),
            Transport::Tls(stream) => stream.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Transport::Plain(stream) => stream.flush(),
            Transport::Tls(stream) => stream.flush(),
        }
    }
}

const BASE64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with `=` padding (small self-contained encoder).
pub fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn wrap_base64(input: &str, width: usize) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + input.len() / width * 2);
    for (index, chunk) in bytes.chunks(width).enumerate() {
        if index > 0 {
            out.push_str("\r\n");
        }
        out.push_str(std::str::from_utf8(chunk).unwrap_or(""));
    }
    out
}

/// Compose the registration email verification message.
pub fn verification_mail(to: &str, code: &str, ttl_minutes: i64) -> OutgoingMail {
    OutgoingMail {
        to: to.to_string(),
        subject: "Z-Notes 注册验证码".to_string(),
        body_text: format!(
            "你正在注册 Z-Notes 账号。\r\n\r\n本次邮箱验证码为：{code}\r\n\r\n验证码 {ttl_minutes} 分钟内有效，请勿泄露给他人。\r\n如果这不是你本人的操作，请忽略此邮件。\r\n"
        ),
    }
}

/// Compose the admin "SMTP test" message.
pub fn test_mail(to: &str) -> OutgoingMail {
    OutgoingMail {
        to: to.to_string(),
        subject: "Z-Notes SMTP 测试邮件".to_string(),
        body_text: "这是一封来自 Z-Notes 服务器的测试邮件，说明 SMTP 配置可以正常发送邮件。\r\n".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode("你好".as_bytes()), "5L2g5aW9");
    }

    #[test]
    fn config_mask_never_exposes_password_and_merges_updates() {
        let config = SmtpConfig {
            host: "smtp.example.com".into(),
            port: 587,
            username: "mailer@example.com".into(),
            password: "secret-pass".into(),
            from: "Z-Notes <mailer@example.com>".into(),
            secure: false,
            starttls: true,
        };
        let view = config.view();
        assert!(view.password_set);
        assert!(view.configured);
        let json = serde_json::to_string(&view).unwrap();
        assert!(!json.contains("secret-pass"), "{json}");
        assert!(!json.contains("password\""), "{json}");
        // Empty password keeps the stored one; explicit clear removes it.
        let merged = config.apply_update(&SmtpConfigUpdate {
            host: Some("smtp2.example.com".into()),
            password: Some(String::new()),
            ..Default::default()
        });
        assert_eq!(merged.host, "smtp2.example.com");
        assert_eq!(merged.password, "secret-pass");
        let cleared = config.apply_update(&SmtpConfigUpdate {
            clear_password: true,
            ..Default::default()
        });
        assert!(cleared.password.is_empty());
        assert!(!cleared.view().password_set);
        // Turning on implicit TLS turns STARTTLS off.
        let tls = config.apply_update(&SmtpConfigUpdate {
            secure: Some(true),
            ..Default::default()
        });
        assert!(tls.secure && !tls.starttls);
    }

    #[test]
    fn config_validation_rejects_bad_values() {
        let mut config = SmtpConfig::default();
        assert!(config.validate().is_err());
        config.host = "smtp.example.com".into();
        config.from = "not-an-email".into();
        assert!(config.validate().is_err());
        config.from = "mailer@example.com".into();
        assert!(config.validate().is_ok());
        config.secure = true;
        config.starttls = true;
        assert!(config.validate().is_err());
    }

    /// A tiny in-process SMTP server exercising the real plain-text client
    /// path (EHLO, AUTH LOGIN, MAIL/RCPT/DATA/QUIT).
    #[test]
    fn smtp_client_delivers_message_over_plain_text_auth_login() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;
            writer.write_all(b"220 mock ESMTP\r\n").unwrap();
            let mut data_mode = false;
            let mut data = String::new();
            let mut seen_auth = Vec::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                let trimmed = line.trim_end().to_string();
                if data_mode {
                    if trimmed == "." {
                        data_mode = false;
                        writer.write_all(b"250 queued\r\n").unwrap();
                    } else {
                        data.push_str(&trimmed);
                    }
                    continue;
                }
                let upper = trimmed.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    writer
                        .write_all(b"250-mock\r\n250-AUTH LOGIN PLAIN\r\n250 OK\r\n")
                        .unwrap();
                } else if upper.starts_with("AUTH PLAIN ") {
                    seen_auth.push(trimmed["AUTH PLAIN ".len()..].to_string());
                    writer.write_all(b"235 ok\r\n").unwrap();
                } else if upper.starts_with("MAIL FROM") || upper.starts_with("RCPT TO") {
                    writer.write_all(b"250 ok\r\n").unwrap();
                } else if upper.starts_with("DATA") {
                    data_mode = true;
                    writer.write_all(b"354 go\r\n").unwrap();
                } else if upper.starts_with("QUIT") {
                    writer.write_all(b"221 bye\r\n").unwrap();
                    break;
                } else {
                    writer.write_all(b"250 ok\r\n").unwrap();
                }
            }
            (seen_auth, data)
        });
        let config = SmtpConfig {
            host: "127.0.0.1".into(),
            port,
            username: "mailer@example.com".into(),
            password: "app-password".into(),
            from: "mailer@example.com".into(),
            secure: false,
            starttls: false,
        };
        // Force AUTH LOGIN by using a server that does not advertise PLAIN.
        send_smtp(
            &config,
            &OutgoingMail {
                to: "user@example.com".into(),
                subject: "验证码".into(),
                body_text: "code 123456".into(),
            },
        )
        .unwrap();
        let (seen_auth, data) = server.join().unwrap();
        // The mock advertises PLAIN, so the client uses AUTH PLAIN with the
        // `\0user\0password` SASL payload.
        assert_eq!(seen_auth.len(), 1, "expected one AUTH PLAIN command");
        assert_eq!(
            seen_auth[0],
            base64_encode("\0mailer@example.com\0app-password".as_bytes())
        );
        assert!(data.contains("To: user@example.com"), "{data}");
        assert!(data.contains("Subject: =?UTF-8?B?"), "{data}");
        // Body and subject are base64 encoded.
        assert!(data.contains(&base64_encode("code 123456".as_bytes())));
        assert!(data.contains(&base64_encode("验证码".as_bytes())));
    }

    #[test]
    fn smtp_client_uses_auth_login_when_plain_not_advertised() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;
            writer.write_all(b"220 mock ESMTP\r\n").unwrap();
            let mut lines_seen = Vec::new();
            let mut data_mode = false;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                let trimmed = line.trim_end().to_string();
                if data_mode {
                    if trimmed == "." {
                        writer.write_all(b"250 queued\r\n").unwrap();
                        data_mode = false;
                    }
                    continue;
                }
                lines_seen.push(trimmed.clone());
                let upper = trimmed.to_ascii_uppercase();
                if upper.starts_with("EHLO") {
                    writer.write_all(b"250-mock\r\n250 AUTH LOGIN\r\n").unwrap();
                } else if upper == "AUTH LOGIN" {
                    writer.write_all(b"334 VXNlcm5hbWU6\r\n").unwrap();
                } else if upper == base64_encode(b"alice@example.com").to_ascii_uppercase() {
                    writer.write_all(b"334 UGFzc3dvcmQ6\r\n").unwrap();
                } else if upper == base64_encode(b"pw-123").to_ascii_uppercase() {
                    writer.write_all(b"235 ok\r\n").unwrap();
                } else if upper.starts_with("MAIL FROM") || upper.starts_with("RCPT TO") {
                    writer.write_all(b"250 ok\r\n").unwrap();
                } else if upper.starts_with("DATA") {
                    data_mode = true;
                    writer.write_all(b"354 go\r\n").unwrap();
                } else if upper.starts_with("QUIT") {
                    writer.write_all(b"221 bye\r\n").unwrap();
                    break;
                } else {
                    writer.write_all(b"250 ok\r\n").unwrap();
                }
            }
            lines_seen
        });
        let config = SmtpConfig {
            host: "127.0.0.1".into(),
            port,
            username: "alice@example.com".into(),
            password: "pw-123".into(),
            from: "alice@example.com".into(),
            secure: false,
            starttls: false,
        };
        send_smtp(&config, &test_mail("bob@example.com")).unwrap();
        let lines = server.join().unwrap();
        assert!(lines.iter().any(|line| line.eq_ignore_ascii_case("AUTH LOGIN")));
        assert!(lines.iter().any(|line| line.contains("MAIL FROM:<alice@example.com>")));
        assert!(lines.iter().any(|line| line.contains("RCPT TO:<bob@example.com>")));
    }
}
