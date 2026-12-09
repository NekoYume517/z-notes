//! Extraction of wiki-style links from note bodies.
//!
//! Recognised forms (Obsidian-compatible):
//!
//! * `[[target]]` — a plain link;
//! * `[[target|显示名]]` — a link with a display alias;
//! * `![[embed]]` — an embed/transclusion (the leading `!` is preserved as
//!   [`Link::embed`]);
//! * `[[target#heading]]` — a link to a heading inside the target;
//! * `[[target#^block-id]]` — a link to a block reference.
//!
//! Every link records the byte span it occupies in the source (`start` is the
//! offset of the `[`, or of the `!` for an embed; `end` is one past the closing
//! `]]`), so callers can map a link back to its exact position.
//!
//! Links are found by a linear byte scan, which is deliberate: no regex, no
//! external dependency, and offsets stay exact for multi-byte (e.g. Chinese)
//! content because the scan only enters at ASCII `[` bytes, which are always
//! char boundaries.

/// A single wiki link, embed, or reference extracted from a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    /// The link target (note name / attachment path) before any `#` anchor.
    pub target: String,
    /// Display text after a `|`, if the link had an alias.
    pub alias: Option<String>,
    /// `true` for `![[…]]` embeds/transclusions.
    pub embed: bool,
    /// Heading anchor after `#`, when the anchor is not a block id.
    pub heading: Option<String>,
    /// Block id after `#^`, when the link references a block.
    pub block: Option<String>,
    /// Byte offset of `[` (or `!` for an embed) in the source document.
    pub start: usize,
    /// Byte offset one past the closing `]]` in the source document.
    pub end: usize,
}

impl Link {
    /// Whether this link carries a block reference (`#^…`).
    pub fn has_block(&self) -> bool {
        self.block.is_some()
    }
}

/// Extract all wiki links from `document`, scanning the whole text.
pub fn extract_links(document: &str) -> Vec<Link> {
    extract_links_from(document, 0)
}

/// Extract all wiki links starting at byte `from` (used to skip frontmatter).
pub fn extract_links_from(document: &str, from: usize) -> Vec<Link> {
    let mut links = Vec::new();
    let bytes = document.as_bytes();
    let len = bytes.len();
    if from >= len {
        return links;
    }

    let mut i = from;
    while i + 1 < len {
        if bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some(rel) = document[i + 2..].find("]]") {
                let inner_start = i + 2;
                let inner_end = inner_start + rel;
                let inner = &document[inner_start..inner_end];
                let embed = i > 0 && bytes[i - 1] == b'!';
                let start = if embed { i - 1 } else { i };
                let end = inner_end + 2;
                links.push(build_link(inner, embed, start, end));
                i = end;
                continue;
            }
        }
        i += 1;
    }
    links
}

/// Turn the text between `[[` and `]]` into a [`Link`], decoding alias and
/// anchor syntax.
fn build_link(inner: &str, embed: bool, start: usize, end: usize) -> Link {
    // Split off a display alias at the first `|`.
    let (left, alias) = match inner.find('|') {
        Some(pos) => (&inner[..pos], Some(inner[pos + 1..].to_string())),
        None => (inner, None),
    };

    // Split off an anchor at the first `#`.
    let (target, anchor) = match left.find('#') {
        Some(pos) => (&left[..pos], Some(&left[pos + 1..])),
        None => (left, None),
    };

    // A block reference is an anchor that starts with `^`; otherwise it is a
    // heading anchor.
    let (heading, block) = match anchor {
        Some(a) if a.starts_with('^') => (None, Some(a[1..].to_string())),
        Some(a) => (Some(a.to_string()), None),
        None => (None, None),
    };

    Link {
        target: target.to_string(),
        alias,
        embed,
        heading,
        block,
        start,
        end,
    }
}
