//! Heading outline extraction (ATX headings, `#` through `######`).
//!
//! Each heading records its level, its cleaned text, the 1-based line number
//! and the byte offset of the line in the original document, so a downstream
//! editor can jump straight to it. Duplicate and differently-nested headings
//! are all reported, in source order.
//!
//! Only ATX headings are recognised (setext `===`/`---` underlines are not),
//! matching the contract. `#hashtag` and a `#` inside a paragraph are not
//! headings because a heading's hash run must be followed by whitespace or the
//! end of the line.

/// A heading parsed from the document outline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    /// Heading level, `1..=6` (number of leading `#`).
    pub level: u8,
    /// Heading text with surrounding whitespace and any closing `#` run removed.
    pub text: String,
    /// 1-based line number in the source document.
    pub line: usize,
    /// Byte offset of the start of the heading's line in the source document.
    pub byte_offset: usize,
}

/// Extract every ATX heading in `document`, ignoring anything before `from`
/// (used to skip a frontmatter block).
pub fn extract_headings(document: &str, from: usize) -> Vec<Heading> {
    let mut headings = Vec::new();
    let len = document.len();
    let mut pos = 0;
    let mut line_no = 0;

    while pos < len {
        let (line, next) = match document[pos..].find('\n') {
            Some(rel) => {
                let end = pos + rel;
                (&document[pos..end], end + 1)
            }
            None => (&document[pos..], len),
        };
        line_no += 1;

        if pos >= from {
            if let Some(heading) = parse_heading_line(line, line_no, pos) {
                headings.push(heading);
            }
        }

        pos = next;
    }

    headings
}

/// Parse one line as an ATX heading, or return `None` if it is not one.
fn parse_heading_line(line: &str, line_no: usize, byte_offset: usize) -> Option<Heading> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let bytes = line.as_bytes();

    // Up to three leading spaces are allowed before the hash run; four or more
    // means an indented code block, not a heading.
    let mut idx = 0;
    while idx < bytes.len() && bytes[idx] == b' ' {
        idx += 1;
    }
    if idx > 3 {
        return None;
    }

    // Count the hash run.
    let mut level = 0;
    while idx + level < bytes.len() && bytes[idx + level] == b'#' {
        level += 1;
    }
    if level == 0 || level > 6 {
        return None;
    }

    // The run must be followed by whitespace or the end of the line, else this
    // is something like `#hashtag`.
    let after = idx + level;
    if after < bytes.len() {
        let next = bytes[after];
        if next != b' ' && next != b'\t' {
            return None;
        }
    }

    let text = clean_heading_text(&line[after..]);
    Some(Heading {
        level: level as u8,
        text,
        line: line_no,
        byte_offset,
    })
}

/// Trim a heading's text and drop an optional closing sequence of `#`s (which
/// CommonMark only treats as closing syntax when preceded by whitespace).
fn clean_heading_text(rest: &str) -> String {
    let trimmed = rest.trim();
    let without_hashes = trimmed.trim_end_matches('#');
    let result = if without_hashes.len() != trimmed.len()
        && (without_hashes.is_empty()
            || without_hashes.ends_with(' ')
            || without_hashes.ends_with('\t'))
    {
        without_hashes.trim_end()
    } else {
        trimmed
    };
    result.to_string()
}
