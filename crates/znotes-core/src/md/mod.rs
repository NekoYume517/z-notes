//! Markdown metadata parsing: frontmatter, wiki links, and the heading outline.
//!
//! Z-Notes keeps every note as a plain `.md` file that is the single source of
//! truth (see `docs/ARCHITECTURE.md`). This module extracts the small amount of
//! structured metadata the app needs to index a note — its frontmatter, its
//! `[[links]]`, and its heading outline — without rewriting the file and
//! without a full Markdown or YAML dependency.
//!
//! The entry point is [`parse_document`], which returns a [`ParsedDocument`]
//! with stable, public fields for the later indexer (N10) to consume:
//!
//! ```
//! use znotes_core::md::parse_document;
//!
//! let doc = parse_document("---\ntitle: 周报\ntags: [work]\n---\n# 标题\n见 [[note|别名]]\n");
//! assert_eq!(doc.frontmatter.title.as_deref(), Some("周报"));
//! assert_eq!(doc.frontmatter.tags, vec!["work".to_string()]);
//! assert_eq!(doc.outline[0].level, 1);
//! assert_eq!(doc.links[0].target, "note");
//! ```

pub mod frontmatter;
pub mod links;
pub mod outline;

pub use frontmatter::{parse_frontmatter, Frontmatter};
pub use links::{extract_links, Link};
pub use outline::{extract_headings, Heading};

/// Everything extracted from one Markdown document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedDocument {
    /// The frontmatter block (recognised fields + preserved unknown lines).
    pub frontmatter: Frontmatter,
    /// Wiki links, embeds and references found in the body, in source order.
    pub links: Vec<Link>,
    /// ATX headings found in the body, in source order.
    pub outline: Vec<Heading>,
}

/// Parse a whole Markdown document into its metadata.
///
/// Frontmatter is parsed first to find where the body starts; links and the
/// outline are then extracted from the body only, so metadata syntax in the
/// frontmatter is never mistaken for body content. Byte offsets in the returned
/// values are always relative to the original `document`.
pub fn parse_document(document: &str) -> ParsedDocument {
    let frontmatter = parse_frontmatter(document);
    let body_start = frontmatter.body_start;
    let links = extract_links_from_body(document, body_start);
    let outline = extract_headings(document, body_start);

    ParsedDocument {
        frontmatter,
        links,
        outline,
    }
}

/// Convenience wrapper so the body-only scan has an obvious name at the call
/// site; delegates to [`links::extract_links_from`].
fn extract_links_from_body(document: &str, from: usize) -> Vec<Link> {
    links::extract_links_from(document, from)
}
