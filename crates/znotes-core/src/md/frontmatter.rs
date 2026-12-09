//! Frontmatter parsing for the YAML *scalar subset* used by Z-Notes notes.
//!
//! Z-Notes stores user metadata directly in the Markdown file (Architecture
//! invariant I7), but deliberately does **not** embed a full YAML parser. This
//! module understands only the small, predictable shape the app writes:
//!
//! ```text
//! ---
//! title: 周报
//! created: 2026-12-09
//! tags: [work, weekly]
//! aliases: daily, journal
//! ---
//! body starts here
//! ```
//!
//! Recognised keys are [`tags`], [`aliases`], [`title`] and [`created`]. Every
//! other line is preserved verbatim in [`Frontmatter::extra`] so an unknown
//! field is never silently dropped when the file is later re-read for indexing.
//!
//! Behaviour at the edges is explicit and covered by tests:
//!
//! * a document that does not start with a `---` line, or whose opening `---`
//!   is never closed, has **no** frontmatter (`present == false`,
//!   `body_start == 0`) and the whole file is body;
//! * both `\n` and `\r\n` line endings are accepted, and the byte offsets in
//!   [`Frontmatter::body_start`] always refer to the original bytes;
//! * a leading UTF-8 BOM is tolerated;
//! * an empty file has no frontmatter and no fields.

/// A parsed `---`-delimited frontmatter block.
///
/// All fields are stable public data intended for the N10 indexer to consume.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Frontmatter {
    /// `tags`: either an inline array (`[a, b]`), a comma string (`a, b`) or a
    /// block sequence (`- a` lines). Empty when absent.
    pub tags: Vec<String>,
    /// `aliases`: parsed the same way as [`tags`](Self::tags).
    pub aliases: Vec<String>,
    /// `title`: a single scalar, if present.
    pub title: Option<String>,
    /// `created`: a single scalar (kept as text; no date parsing is attempted).
    pub created: Option<String>,
    /// Raw source lines of unrecognised keys (and, for a key with an empty
    /// value, the indented lines that follow it). Never empty content is
    /// dropped: what the parser does not understand it hands back untouched.
    pub extra: Vec<String>,
    /// Whether a well-formed `---` … `---` block was found.
    pub present: bool,
    /// Byte offset into the original document where the body begins (just past
    /// the closing delimiter line). `0` when there is no frontmatter.
    pub body_start: usize,
}

impl Frontmatter {
    /// Whether this document had a frontmatter block.
    pub fn is_present(&self) -> bool {
        self.present
    }

    /// The document body, i.e. everything after the frontmatter block.
    pub fn body<'a>(&self, document: &'a str) -> &'a str {
        &document[self.body_start.min(document.len())..]
    }
}

/// Parse the frontmatter block at the head of `document`.
///
/// Returns a [`Frontmatter`] describing the recognised fields plus a byte
/// offset (`body_start`) where the body begins. See the module docs for the
/// handling of malformed / absent blocks.
pub fn parse_frontmatter(document: &str) -> Frontmatter {
    let mut absent = Frontmatter::default();

    // Skip an optional UTF-8 BOM for detection, but keep offsets absolute.
    let scan_start = if document.starts_with('\u{feff}') {
        '\u{feff}'.len_utf8()
    } else {
        0
    };

    // The opener must be the very first line (after the optional BOM) and must
    // be exactly `---` apart from trailing whitespace.
    let (first, after_first) = match next_line(document, scan_start) {
        Some(v) => v,
        None => return absent,
    };
    if first.trim_end() != "---" {
        return absent;
    }

    // Collect the block lines until the closing delimiter.
    let mut block: Vec<&str> = Vec::new();
    let mut cursor = after_first;
    let mut body_start: Option<usize> = None;
    while let Some((line, next)) = next_line(document, cursor) {
        let marker = line.trim_end();
        if marker == "---" || marker == "..." {
            body_start = Some(next);
            break;
        }
        block.push(line);
        cursor = next;
    }

    // An opening `---` with no closing delimiter is not frontmatter; treat the
    // whole file as body so nothing is accidentally swallowed.
    let body_start = match body_start {
        Some(offset) => offset,
        None => return absent,
    };

    absent.present = true;
    absent.body_start = body_start;
    parse_block(&block, &mut absent);
    absent
}

/// Return `(line_without_terminator, offset_of_next_line)` starting at `pos`.
///
/// Handles `\n` and `\r\n`; a trailing lone `\r` is stripped from the returned
/// line. Returns `None` when `pos` is at (or past) the end of the input.
fn next_line(text: &str, pos: usize) -> Option<(&str, usize)> {
    if pos >= text.len() {
        return None;
    }
    match text[pos..].find('\n') {
        Some(rel) => {
            let end = pos + rel;
            let line = text[pos..end].strip_suffix('\r').unwrap_or(&text[pos..end]);
            Some((line, end + 1))
        }
        None => {
            let line = text[pos..].strip_suffix('\r').unwrap_or(&text[pos..]);
            Some((line, text.len()))
        }
    }
}

/// Read the recognised keys out of the raw frontmatter lines and copy unknown
/// lines into [`Frontmatter::extra`].
fn parse_block(block: &[&str], fm: &mut Frontmatter) {
    let mut i = 0;
    while i < block.len() {
        let line = block[i];
        let trimmed = line.trim();

        // Blank lines and YAML comments carry no data.
        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }

        let colon = match line.find(':') {
            Some(pos) => pos,
            None => {
                // A line with no key (e.g. a bare sequence item) is preserved.
                fm.extra.push(line.to_string());
                i += 1;
                continue;
            }
        };

        let key = line[..colon].trim();
        let value = line[colon + 1..].trim();

        match key {
            "tags" => {
                let (values, last) = parse_list(block, i, value);
                fm.tags = values;
                i = last + 1;
            }
            "aliases" => {
                let (values, last) = parse_list(block, i, value);
                fm.aliases = values;
                i = last + 1;
            }
            "title" => {
                if !value.is_empty() {
                    fm.title = Some(unquote_scalar(value));
                }
                i += 1;
            }
            "created" => {
                if !value.is_empty() {
                    fm.created = Some(unquote_scalar(value));
                }
                i += 1;
            }
            _ => {
                // Unknown key: keep the line verbatim, plus any indented
                // continuation lines so nested/block values are not lost.
                fm.extra.push(line.to_string());
                let mut j = i + 1;
                while j < block.len() {
                    let next = block[j];
                    if next.starts_with(' ') || next.starts_with('\t') {
                        fm.extra.push(next.to_string());
                        j += 1;
                    } else {
                        break;
                    }
                }
                i = j;
            }
        }
    }
}

/// Parse a `tags`/`aliases` value that begins on line `i`.
///
/// Returns the decoded items and the index of the last line consumed, so the
/// caller can continue after a block sequence.
fn parse_list(block: &[&str], i: usize, value: &str) -> (Vec<String>, usize) {
    if !value.is_empty() {
        return (parse_inline_list(value), i);
    }

    // Empty value: look for a YAML block sequence of `- item` lines.
    let mut items = Vec::new();
    let mut j = i + 1;
    let mut last = i;
    while j < block.len() {
        let content = block[j].trim_start();
        if let Some(item) = content.strip_prefix("- ") {
            items.push(unquote_scalar(item.trim()));
            last = j;
            j += 1;
        } else if content == "-" {
            items.push(String::new());
            last = j;
            j += 1;
        } else {
            break;
        }
    }
    (items, last)
}

/// Decode an inline list: either `[a, b, c]` or a bare comma-separated string.
fn parse_inline_list(value: &str) -> Vec<String> {
    let inner = if value.starts_with('[') && value.ends_with(']') && value.len() >= 2 {
        &value[1..value.len() - 1]
    } else {
        value
    };
    inner
        .split(',')
        .map(|part| unquote_scalar(part.trim()))
        .filter(|part| !part.is_empty())
        .collect()
}

/// Strip a single pair of matching surrounding quotes from a scalar.
fn unquote_scalar(value: &str) -> String {
    let value = value.trim();
    let bytes = value.as_bytes();
    if bytes.len() >= 2 {
        let first = bytes[0];
        let last = bytes[bytes.len() - 1];
        if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
            return value[1..value.len() - 1].to_string();
        }
    }
    value.to_string()
}
