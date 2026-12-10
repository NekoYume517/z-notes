//! Search query syntax parsing (N23).
//!
//! The search box accepts a small, forgiving grammar on top of the existing
//! free-text query. Whitespace separates tokens; a token is one of:
//!
//! | token                    | meaning                                         |
//! |--------------------------|-------------------------------------------------|
//! | `tag:工作`                | note carries the `工作` tag (or a descendant)    |
//! | `path:项目/子目录`         | note lives under a matching folder path         |
//! | `ext:pdf`                | note has an attachment with the `pdf` extension |
//! | `"精确短语"`              | one exact-phrase term                            |
//! | `-排除词` / `-"排除短语"`  | term to subtract (exclude)                      |
//! | anything else            | a free-text term                                |
//!
//! Free-text terms are handed to [`super::route::route_terms`], so the
//! unicode61 / bigram / trigram routing and the multi-term AND semantics are
//! unchanged. The structured filters (`tag:` / `path:` / `ext:` / `-`) are
//! applied as extra constraints by [`super::search`].
//!
//! # Malformed input never errors
//!
//! The parser is total: it can only *fail safe* into treating a token as plain
//! text. An unterminated quote, an unknown prefix (`note:42`), or a known
//! prefix with an empty value (`tag:`, `ext:""`) is not a syntax error — the
//! token degrades to a literal free-text term. That keeps the box usable while
//! the user is still typing and makes the whole surface fuzz-safe.
//!
//! Quoting only groups a value; it never changes the meaning of a prefix.
//! `tag:"工作 报告"` is still a tag filter whose value is `工作 报告`, while
//! `"tag:工作"` (the whole token quoted) is a plain exact-phrase term.

/// A query split into free terms and structured filters.
///
/// All vectors keep the order the user wrote them in and are de-duplicated by
/// the parser, so `tag:a tag:a` matches once.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedQuery {
    /// Free-text terms (plain words and quoted phrases) for the text search.
    pub terms: Vec<String>,
    /// `tag:` filters (each must match the note or one of its descendants).
    pub tags: Vec<String>,
    /// `path:` filters (each must match the note's ancestor folder path).
    pub paths: Vec<String>,
    /// `ext:` filters (each must match an attachment's extension).
    pub exts: Vec<String>,
    /// `-` terms to subtract from the result set.
    pub excludes: Vec<String>,
}

impl ParsedQuery {
    /// Whether the query carries nothing at all (blank / whitespace only).
    pub fn is_empty(&self) -> bool {
        self.terms.is_empty()
            && self.tags.is_empty()
            && self.paths.is_empty()
            && self.exts.is_empty()
            && self.excludes.is_empty()
    }

    /// Whether any non-text constraint is present. A query with only filters
    /// (`tag:工作`) is a valid browse query.
    pub fn has_filters(&self) -> bool {
        !self.tags.is_empty()
            || !self.paths.is_empty()
            || !self.exts.is_empty()
            || !self.excludes.is_empty()
    }

    /// Whether any positive *structured* filter (tag / path / ext) is present.
    ///
    /// Exclusions are subtracted separately; this is the set that produces an
    /// allow-list of notes.
    pub fn has_positive_filters(&self) -> bool {
        !self.tags.is_empty() || !self.paths.is_empty() || !self.exts.is_empty()
    }
}

/// Which structured filter a `prefix:value` token selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FilterKind {
    Tag,
    Path,
    Ext,
}

/// Parse `raw` into a [`ParsedQuery`]. Never fails.
pub fn parse(raw: &str) -> ParsedQuery {
    let chars: Vec<char> = raw.chars().collect();
    let len = chars.len();
    let mut out = ParsedQuery::default();
    let mut i = 0;

    while i < len {
        while i < len && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }

        let leading_quote = chars[i] == '"';
        let mut token = String::new();
        let mut in_quote = false;

        while i < len {
            let ch = chars[i];
            if in_quote {
                if ch == '"' {
                    in_quote = false;
                    i += 1;
                } else {
                    token.push(ch);
                    i += 1;
                }
            } else if ch.is_whitespace() {
                break;
            } else if ch == '"' {
                in_quote = true;
                i += 1;
            } else {
                token.push(ch);
                i += 1;
            }
        }

        // An unterminated quote consumes the rest of the input; the token so
        // far is still useful, so it degrades to a plain term rather than being
        // dropped.
        let unterminated = in_quote;
        let token = token.trim();
        if token.is_empty() {
            continue;
        }

        if unterminated {
            // Fail safe: treat the whole (quote-stripped) remainder as text.
            push_unique(&mut out.terms, token);
            continue;
        }

        if leading_quote {
            // The whole token was quoted: an exact phrase, regardless of any
            // `:` it happens to contain.
            push_unique(&mut out.terms, token);
            continue;
        }

        if let Some(rest) = token.strip_prefix('-') {
            if !rest.trim().is_empty() {
                classify_exclude(&mut out, rest);
                continue;
            }
        }

        if let Some((kind, value)) = split_prefix(token) {
            let value = value.trim();
            if !value.is_empty() {
                push_filter(&mut out, kind, value);
                continue;
            }
            // Known prefix with an empty value (`tag:`) is not an error; fall
            // through and keep the literal token as text.
        }

        push_unique(&mut out.terms, token);
    }

    out
}

/// Subtract a value: `-"a b"` / `-word` / `-tag:x` all end up excluding text.
///
/// The documented form is an excluded *word*, so a negated prefix is reduced to
/// its value text (excluding notes that mention it) rather than growing a
/// parallel set of negated filters.
fn classify_exclude(out: &mut ParsedQuery, rest: &str) {
    let rest = rest.trim();
    if rest.is_empty() {
        return;
    }
    if let Some((_kind, value)) = split_prefix(rest) {
        let value = value.trim();
        if !value.is_empty() {
            push_unique(&mut out.excludes, value);
            return;
        }
    }
    push_unique(&mut out.excludes, rest);
}

/// Split `token` into a recognised `prefix:value` pair, if any.
fn split_prefix(token: &str) -> Option<(FilterKind, &str)> {
    let colon = token.find(':')?;
    let (prefix, rest) = token.split_at(colon);
    let value = &rest[1..];
    let kind = match prefix.to_ascii_lowercase().as_str() {
        "tag" => FilterKind::Tag,
        "path" => FilterKind::Path,
        "ext" => FilterKind::Ext,
        _ => return None,
    };
    Some((kind, value))
}

/// Record a structured filter, normalising its value.
fn push_filter(out: &mut ParsedQuery, kind: FilterKind, value: &str) {
    match kind {
        FilterKind::Tag => push_unique(&mut out.tags, value.trim()),
        FilterKind::Path => {
            let normalized = value.trim().replace('\\', "/");
            let normalized = normalized.trim_matches('/');
            if !normalized.is_empty() {
                push_unique(&mut out.paths, normalized);
            }
        }
        FilterKind::Ext => {
            let normalized = value.trim().trim_start_matches('.').to_ascii_lowercase();
            if !normalized.is_empty() {
                push_unique(&mut out.exts, &normalized);
            }
        }
    }
}

/// Push `value` unless an equal value is already present.
fn push_unique(target: &mut Vec<String>, value: &str) {
    if value.is_empty() {
        return;
    }
    if !target.iter().any(|existing| existing == value) {
        target.push(value.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_words_become_terms() {
        let parsed = parse("alpha beta");
        assert_eq!(parsed.terms, vec!["alpha", "beta"]);
        assert!(!parsed.has_filters());
    }

    #[test]
    fn structured_prefixes_are_extracted() {
        let parsed = parse("tag:工作 path:项目/子目录 ext:.PDF report");
        assert_eq!(parsed.tags, vec!["工作"]);
        assert_eq!(parsed.paths, vec!["项目/子目录"]);
        assert_eq!(parsed.exts, vec!["pdf"]);
        assert_eq!(parsed.terms, vec!["report"]);
    }

    #[test]
    fn a_quoted_phrase_is_one_term() {
        let parsed = parse("\"exact phrase\" tail");
        assert_eq!(parsed.terms, vec!["exact phrase", "tail"]);
    }

    #[test]
    fn a_prefix_value_may_be_quoted() {
        let parsed = parse("tag:\"工作 报告\"");
        assert_eq!(parsed.tags, vec!["工作 报告"]);
        assert!(parsed.terms.is_empty());
    }

    #[test]
    fn a_fully_quoted_prefix_is_a_phrase_not_a_filter() {
        let parsed = parse("\"tag:工作\"");
        assert_eq!(parsed.terms, vec!["tag:工作"]);
        assert!(parsed.tags.is_empty());
    }

    #[test]
    fn negative_terms_are_collected_separately() {
        let parsed = parse("report -draft");
        assert_eq!(parsed.terms, vec!["report"]);
        assert_eq!(parsed.excludes, vec!["draft"]);

        let parsed = parse("-  -\"old stuff\"");
        assert_eq!(parsed.excludes, vec!["old stuff"]);
    }

    #[test]
    fn unterminated_quote_degrades_to_text() {
        let parsed = parse("\"unterminated phrase");
        assert_eq!(parsed.terms, vec!["unterminated phrase"]);
        assert!(!parsed.has_filters());
    }

    #[test]
    fn unknown_prefix_degrades_to_text() {
        let parsed = parse("note:42");
        assert_eq!(parsed.terms, vec!["note:42"]);
        assert!(parsed.tags.is_empty() && parsed.paths.is_empty() && parsed.exts.is_empty());
    }

    #[test]
    fn empty_prefix_values_degrade_to_text() {
        for token in ["tag:", "path:", "ext:", "tag:\"\""] {
            let parsed = parse(token);
            assert!(parsed.tags.is_empty(), "token {token:?}");
            assert!(!parsed.is_empty(), "token {token:?} should survive as text");
        }
    }

    #[test]
    fn duplicates_are_dropped() {
        let parsed = parse("tag:a tag:a a a");
        assert_eq!(parsed.tags, vec!["a"]);
        assert_eq!(parsed.terms, vec!["a"]);
    }

    #[test]
    fn blank_input_is_empty() {
        assert!(parse("").is_empty());
        assert!(parse("   \t\n").is_empty());
    }
}
