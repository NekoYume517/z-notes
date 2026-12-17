//! Wiki embed (`![[…]]`) resolution.
//!
//! One read-only query answers what an embed card should show without the
//! frontend stitching several APIs together:
//!
//! * a live note whose title matches the target — its excerpt, or the section
//!   under a `#Heading` anchor, or the paragraph tagged with a `^block-id`;
//! * an attachment of the source note matched by file name (stored
//!   `name-<hash>.ext` spelling or its original name) — as an image or card;
//! * `missing` for anything else, so the editor can render a warning card.
//!
//! Everything here is Tauri-free and operates on a plain
//! [`rusqlite::Connection`].

use rusqlite::{params, Connection, OptionalExtension};

use crate::attachments::AttachmentKind;
use crate::db::block;
use crate::tree::TreeResult;

/// Maximum characters of a note excerpt preview returned to the embed card.
pub const MAX_EXCERPT_CHARS: usize = 800;

/// Parsed pieces of an embed target (`![[…]]`, `[[…]]` or the inner text).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EmbedTarget {
    /// Note title or attachment file name before any anchor.
    pub target: String,
    /// Display alias after the first `|` (kept for completeness; unused).
    pub alias: Option<String>,
    /// Heading anchor after `#`, when it is not a block id.
    pub heading: Option<String>,
    /// Block id after `#^`.
    pub block: Option<String>,
}

/// Attachment half of an embed resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbedAttachment {
    /// Reference relative to the note's cache directory (`assets/<stored>`).
    pub href: String,
    /// Stored file name (basename of the attachment cache path).
    pub filename: String,
    /// MIME type from the row or inferred from the extension.
    pub mime: Option<String>,
    /// Size in bytes.
    pub size: i64,
    /// Card kind: `image` | `pdf` | `audio` | `video` | `file`.
    pub attachment_kind: String,
}

/// What an embed target resolves to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbedResolution {
    /// `"note"` | `"attachment"` | `"missing"`.
    pub kind: &'static str,
    /// Note title or attachment target as written (trimmed).
    pub target: String,
    /// Display title for the card (note title, attachment target or target).
    pub title: String,
    /// Destination note id when the target resolved to a live note.
    pub note_id: Option<i64>,
    /// Requested heading anchor, when present.
    pub heading: Option<String>,
    /// Requested block id, when present.
    pub block: Option<String>,
    /// Text preview (or empty for attachments / missing targets).
    pub excerpt: String,
    /// Destination note `updated_at`, when resolved to a note.
    pub updated_at: Option<String>,
    /// Attachment details when the target resolved to an attachment.
    pub attachment: Option<EmbedAttachment>,
}

/// Parse `![[target]]`, `[[target]]` or a bare `target` into its pieces.
///
/// Mirrors `crate::md::links::build_link` for the inside of a wiki link:
/// alias first (at the first `|`), then an anchor at the first `#`; an anchor
/// starting with `^` is a block reference, anything else is a heading.
pub fn parse_embed_target(raw: &str) -> EmbedTarget {
    let trimmed = raw.trim();
    let inner = if let Some(rest) = trimmed.strip_prefix("![[") {
        rest.strip_suffix("]]").unwrap_or(rest)
    } else if let Some(rest) = trimmed.strip_prefix("[[") {
        rest.strip_suffix("]]").unwrap_or(rest)
    } else {
        trimmed
    };

    let (left, alias) = match inner.find('|') {
        Some(pos) => (&inner[..pos], Some(inner[pos + 1..].to_string())),
        None => (inner, None),
    };
    let (target, anchor) = match left.find('#') {
        Some(pos) => (&left[..pos], Some(&left[pos + 1..])),
        None => (left, None),
    };
    let (heading, block) = match anchor {
        Some(value) if value.starts_with('^') => (None, Some(value[1..].trim().to_string())),
        Some(value) => (Some(value.trim().to_string()), None),
        None => (None, None),
    };

    EmbedTarget {
        target: target.trim().to_string(),
        alias,
        heading: heading.filter(|value| !value.is_empty()),
        block: block.filter(|value| !value.is_empty()),
    }
}

/// Resolve `raw_target` for a note (`source_note_id`).
///
/// Note matches win over attachment names; attachment lookup is limited to the
/// source note's own attachments because their `assets/<stored>` href resolves
/// against that note's cache directory. Everything else is `missing`.
pub fn resolve_embed(
    conn: &Connection,
    source_note_id: i64,
    raw_target: &str,
) -> TreeResult<EmbedResolution> {
    let parsed = parse_embed_target(raw_target);
    let target = parsed.target.trim().to_string();
    if target.is_empty() {
        return Ok(missing_resolution(&target, parsed.heading, parsed.block));
    }

    if let Some(note) = find_note_by_title(conn, &target)? {
        let body = note_markdown(conn, note.id)?;
        let excerpt = if let Some(heading) = parsed.heading.as_deref() {
            extract_heading_section(&body, heading).unwrap_or_else(|| excerpt_of(&body))
        } else if let Some(block_id) = parsed.block.as_deref() {
            extract_block(&body, block_id).unwrap_or_else(|| excerpt_of(&body))
        } else {
            excerpt_of(&body)
        };
        return Ok(EmbedResolution {
            kind: "note",
            target,
            title: note.title,
            note_id: Some(note.id),
            heading: parsed.heading,
            block: parsed.block,
            excerpt,
            updated_at: Some(note.updated_at),
            attachment: None,
        });
    }

    if parsed.heading.is_none() && parsed.block.is_none() {
        if let Some(attachment) = find_attachment(conn, source_note_id, &target)? {
            return Ok(EmbedResolution {
                kind: "attachment",
                target: target.clone(),
                title: target,
                note_id: None,
                heading: None,
                block: None,
                excerpt: String::new(),
                updated_at: None,
                attachment: Some(attachment),
            });
        }
    }

    Ok(missing_resolution(&target, parsed.heading, parsed.block))
}

fn missing_resolution(
    target: &str,
    heading: Option<String>,
    block: Option<String>,
) -> EmbedResolution {
    EmbedResolution {
        kind: "missing",
        target: target.to_string(),
        title: target.to_string(),
        note_id: None,
        heading,
        block,
        excerpt: String::new(),
        updated_at: None,
        attachment: None,
    }
}

struct NoteRow {
    id: i64,
    title: String,
    updated_at: String,
}

fn find_note_by_title(conn: &Connection, title: &str) -> TreeResult<Option<NoteRow>> {
    let row = conn
        .query_row(
            "SELECT id, title, updated_at FROM nodes \
             WHERE type = 'note' AND deleted = 0 AND trim(title) = ?1 COLLATE NOCASE \
             ORDER BY id LIMIT 1",
            params![title],
            |row| {
                Ok(NoteRow {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    updated_at: row.get(2)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Full Markdown body of a note: its blocks' contents joined in stored order.
fn note_markdown(conn: &Connection, note_id: i64) -> TreeResult<String> {
    let blocks = block::blocks_for_node(conn, note_id)?;
    let parts: Vec<&str> = blocks
        .iter()
        .map(|block| block.content.trim_end_matches(['\r', '\n']))
        .filter(|content| !content.trim().is_empty())
        .collect();
    Ok(parts.join("\n\n"))
}

/// First [`MAX_EXCERPT_CHARS`] characters of `body`, with an ellipsis when cut.
fn excerpt_of(body: &str) -> String {
    let trimmed = body.trim();
    let mut chars = trimmed.chars();
    let preview: String = chars.by_ref().take(MAX_EXCERPT_CHARS).collect();
    if chars.next().is_some() {
        format!("{preview}…")
    } else {
        preview
    }
}

/// Normalise a heading/line for comparison: collapse whitespace + lowercase.
fn normalize_heading(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Parse an ATX heading line into `(level, text)`.
fn atx_heading(line: &str) -> Option<(usize, String)> {
    let trimmed = line.trim_start();
    let hashes = trimmed.chars().take_while(|ch| *ch == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !(rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t')) {
        return None;
    }
    let text = rest.trim().trim_end_matches('#').trim().to_string();
    Some((hashes, text))
}

/// Body under a `#Heading` anchor: from the matching heading until the next
/// heading of the same or a higher level (exclusive).
fn extract_heading_section(markdown: &str, heading: &str) -> Option<String> {
    let wanted = normalize_heading(heading);
    if wanted.is_empty() {
        return None;
    }
    let lines: Vec<&str> = markdown.lines().collect();
    let mut in_fence = false;
    let mut start: Option<usize> = None;
    let mut level = 0usize;
    let mut body = String::new();

    for line in &lines {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            if start.is_some() {
                body.push_str(line);
                body.push('\n');
            }
            continue;
        }
        if !in_fence {
            if let Some((found_level, text)) = atx_heading(line) {
                if start.is_some() {
                    if found_level <= level {
                        break;
                    }
                } else if normalize_heading(&text) == wanted {
                    start = Some(1);
                    level = found_level;
                    continue;
                }
            }
        }
        if start.is_some() {
            body.push_str(line);
            body.push('\n');
        }
    }

    start.map(|_| body.trim().to_string())
}

/// Paragraph tagged with an Obsidian-style `^block-id` suffix.
///
/// Recognises `Some text ^id` at the end of a paragraph, returning the
/// paragraph without the id marker.
fn extract_block(markdown: &str, block_id: &str) -> Option<String> {
    let id = block_id.trim();
    if id.is_empty() {
        return None;
    }
    let marker = format!("^{id}");
    let normalized = markdown.replace("\r\n", "\n");
    for raw in normalized.split("\n\n") {
        let paragraph = raw.trim();
        if paragraph.is_empty() {
            continue;
        }
        if paragraph == marker {
            return Some(String::new());
        }
        if let Some(rest) = paragraph.strip_suffix(&marker) {
            if rest.is_empty() || rest.ends_with(char::is_whitespace) {
                return Some(rest.trim_end().to_string());
            }
        }
    }
    None
}

fn path_basename(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

/// Remove the importer's `-<8..32 hex>` content-hash suffix before the
/// extension, mirroring the frontend's attachment-label matching.
fn strip_content_suffix(name: &str) -> String {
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

fn find_attachment(
    conn: &Connection,
    source_note_id: i64,
    target: &str,
) -> TreeResult<Option<EmbedAttachment>> {
    let wanted = path_basename(target).trim().to_lowercase();
    if wanted.is_empty() {
        return Ok(None);
    }
    let mut stmt = conn.prepare(
        "SELECT path, mime, size FROM attachments WHERE node_id = ?1 ORDER BY id",
    )?;
    let rows = stmt.query_map(params![source_note_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, i64>(2)?,
        ))
    })?;
    for row in rows {
        let (path, mime, size) = row?;
        let base = path_basename(&path).to_string();
        let base_lower = base.to_lowercase();
        if base_lower == wanted || strip_content_suffix(&base).to_lowercase() == wanted {
            let resolved_mime = mime
                .filter(|value| !value.trim().is_empty())
                .or_else(|| infer_mime(&base));
            let kind = AttachmentKind::from_mime(resolved_mime.as_deref())
                .as_str()
                .to_string();
            return Ok(Some(EmbedAttachment {
                href: format!("assets/{base}"),
                filename: base,
                mime: resolved_mime,
                size,
                attachment_kind: kind,
            }));
        }
    }
    Ok(None)
}

/// Infer a MIME type from a file extension when the row has none.
fn infer_mime(name: &str) -> Option<String> {
    let ext = name.rsplit('.').next()?.to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "opus" => "audio/opus",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        _ => return None,
    };
    Some(mime.to_string())
}
