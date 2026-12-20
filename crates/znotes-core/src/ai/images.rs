//! Helpers for note-embedded images: extracting Markdown / HTML image
//! references from note text, validating image MIME types and encoding image
//! bytes as `data:` URLs for OpenAI-compatible multimodal messages.

use std::path::Path;

use super::protocol::validate_image_data_url;

/// Largest image attachment (in raw bytes) attached to one tool result.
pub const NOTE_IMAGE_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Maximum images attached by one tool call.
pub const NOTE_IMAGE_MAX_PER_CALL: usize = 4;
/// Base64 data URL length ceiling for a 4 MB image (4 MB -> ~5.33 M chars).
pub const NOTE_IMAGE_MAX_DATA_URL_CHARS: usize = 6_000_000;

/// Standard base64 encoder (with padding) — avoids pulling a new crate into
/// the core library just for data URLs.
pub fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Map a MIME type (or file extension) to one of the image formats the
/// multimodal providers accept.
pub fn normalized_image_mime(mime: Option<&str>, file_name: &str) -> Option<&'static str> {
    let raw = mime.unwrap_or("").trim().to_ascii_lowercase();
    let mime = match raw.as_str() {
        "image/png" => Some("image/png"),
        "image/jpeg" | "image/jpg" => Some("image/jpeg"),
        "image/webp" => Some("image/webp"),
        "image/gif" => Some("image/gif"),
        _ => None,
    };
    if mime.is_some() {
        return mime;
    }
    let ext = Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Build a `data:` URL for image bytes, rejecting oversized payloads.
pub fn image_data_url(mime: &str, bytes: &[u8]) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("图片内容为空".to_string());
    }
    if bytes.len() > NOTE_IMAGE_MAX_BYTES {
        return Err(format!(
            "图片过大（{:.1} MB，单张上限 {} MB）",
            bytes.len() as f64 / (1024.0 * 1024.0),
            NOTE_IMAGE_MAX_BYTES / (1024 * 1024)
        ));
    }
    let url = format!("data:{mime};base64,{}", base64_encode(bytes));
    if url.len() > NOTE_IMAGE_MAX_DATA_URL_CHARS {
        return Err("图片编码后过大".to_string());
    }
    Ok(url)
}

/// Strip a Markdown image target's angle brackets / optional title and drop a
/// trailing `#fragment` or `?query` (e.g. `#znotes-w=300`).
pub fn normalize_image_target(raw: &str) -> String {
    let mut target = raw.trim();
    if target.starts_with('<') {
        if let Some(end) = target.find('>') {
            target = &target[1..end];
        }
    }
    let target = target.trim();
    let cut = target.find(['#', '?']).unwrap_or(target.len());
    target[..cut].trim().to_string()
}

fn push_unique(list: &mut Vec<String>, value: String) {
    if !value.is_empty() && !list.contains(&value) {
        list.push(value);
    }
}

/// Extract Markdown `![alt](target "title")`, Obsidian `![[image.png]]` and
/// HTML `<img src="...">` image references from a text slice, in document
/// order and de-duplicated.
pub fn extract_image_targets(text: &str) -> Vec<String> {
    let mut targets: Vec<String> = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        // Markdown image: ![alt](target)
        if bytes[i] == b'!' && bytes[i + 1] == b'[' {
            if i + 2 < bytes.len() && bytes[i + 2] == b'[' {
                // Obsidian wiki embed: ![[target|alias]]
                if let Some(close) = text[i + 3..].find("]]") {
                    let inner = &text[i + 3..i + 3 + close];
                    let name = inner.split('|').next().unwrap_or("").split('#').next().unwrap_or("").trim();
                    if normalized_image_mime(None, name).is_some() {
                        push_unique(&mut targets, name.to_string());
                    }
                    i = i + 3 + close + 2;
                    continue;
                }
            }
            if let Some(close_alt) = text[i + 2..].find(']') {
                let after_alt = i + 2 + close_alt + 1;
                if after_alt < bytes.len() && bytes[after_alt] == b'(' {
                    let rest = &text[after_alt + 1..];
                    let trimmed = rest.trim_start();
                    let consumed_ws = rest.len() - trimmed.len();
                    let (raw_target, consumed) = if let Some(stripped) = trimmed.strip_prefix('<') {
                        match stripped.find('>') {
                            Some(end) => (&stripped[..end], 1 + end + 1),
                            None => (trimmed.split(')').next().unwrap_or(""), trimmed.len()),
                        }
                    } else {
                        let end = trimmed
                            .find(|ch: char| ch.is_whitespace() || ch == ')')
                            .unwrap_or(trimmed.len());
                        (&trimmed[..end], end)
                    };
                    let target = normalize_image_target(raw_target);
                    if !target.is_empty() {
                        push_unique(&mut targets, target);
                    }
                    i = after_alt + 1 + consumed_ws + consumed;
                    continue;
                }
            }
        }
        // HTML <img ... src="...">
        if bytes[i] == b'<' {
            let rest = &text[i..];
            let lower = rest.to_ascii_lowercase();
            if lower.starts_with("<img") {
                if let Some(tag_end) = rest.find('>') {
                    let tag = &rest[..tag_end];
                    if let Some(src) = html_attr(tag, "src") {
                        let target = normalize_image_target(&src);
                        if !target.is_empty() {
                            push_unique(&mut targets, target);
                        }
                    }
                    i += tag_end + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    targets
}

fn html_attr(tag: &str, name: &str) -> Option<String> {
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

/// Basename of a path/URL, lowercased.
pub fn target_basename(target: &str) -> String {
    target
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(target)
        .trim()
        .to_lowercase()
}

/// Remove the importer's `-<8..32 hex>` content-hash suffix before the
/// extension (mirrors the embed resolver / frontend attachment labels).
pub fn strip_content_suffix(name: &str) -> String {
    let (stem, ext) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    if let Some(pos) = stem.rfind('-') {
        let suffix = &stem[pos + 1..];
        if (8..=32).contains(&suffix.len())
            && suffix.chars().all(|ch| ch.is_ascii_hexdigit())
        {
            return format!("{}{}", &stem[..pos], ext);
        }
    }
    name.to_string()
}

/// Whether a target is an inline `data:image/...;base64,...` URL accepted by
/// the multimodal validator.
pub fn is_inline_image_data_url(target: &str) -> bool {
    target.starts_with("data:image/") && validate_image_data_url(target).is_ok()
}

/// Whether a target looks like a remote URL (not a local attachment).
pub fn is_remote_url(target: &str) -> bool {
    let lower = target.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("//")
}
