//! Query routing: pick the FTS5 tokenizer for a query and build a safe MATCH
//! expression.
//!
//! Three indexes back every searchable column (see `db::schema::SCHEMA_V2` and
//! `db::schema::SCHEMA_V3`):
//!
//! * `unicode61` — tokenises on word boundaries. An English word is a token, and
//!   a run of Han characters is *one* token, so `中文搜索` is a single term and
//!   only a prefix of it can be matched (`中文*`).
//! * `trigram` — indexes every 3-character sequence, so any substring of three
//!   or more characters matches (`搜索` inside `中文搜索引擎`). Queries shorter
//!   than three characters cannot use it.
//! * `bigram` — indexes every adjacent CJK character pair in a separate FTS5
//!   table (see [`super::bigram`]). It answers the two-character CJK query
//!   `搜索` as a whole token, so a word in the middle of a run matches too.
//!
//! [`route_query`] is a pure function of the query string: it decides which
//! index answers, splits the query into terms, and produces the exact MATCH
//! expression to run. Keeping this free of SQL and I/O is what makes the rule
//! unit-testable:
//!
//! | query                          | mode      | MATCH expression        |
//! |--------------------------------|-----------|-------------------------|
//! | `ab`                           | prefix    | `"ab"*`                 |
//! | `中，`                          | prefix    | `"中，"*`                |
//! | `中a`                          | bigram    | `"中a"`                 |
//! | `中文`                          | bigram    | `"中文"`                 |
//! | `搜索`                          | bigram    | `"搜索"`                 |
//! | `search`                       | substring | `"search"`              |
//! | `中文搜索`                       | substring | `"中文搜索"`             |
//! | `alpha beta`                   | prefix    | `"alpha"* AND "beta"*`  |
//! | `"exact phrase"`               | substring | `"exact phrase"`        |
//!
//! A two-character query only routes to the bigram index when *both*
//! characters are alphanumeric and at least one is CJK. Punctuation never
//! forms a bigram token (the index's own [`super::bigram::bigrams`] requires
//! both sides to be alphanumeric), so `中，` must stay on `unicode61`: the
//! tokenizer drops the comma and the prefix `中*` still matches. Routing such
//! a query to bigram would look for a pair that is never indexed and silently
//! return nothing.
//!
//! A multi-term query always uses `unicode61`: trigram phrases require the
//! terms to be adjacent in the source text, which is not what whitespace
//! separated terms mean, and the note-level AND semantics are unchanged.

use serde::{Deserialize, Serialize};

use super::bigram::{is_cjk, BIGRAM_CHARS};

/// Which FTS5 index answers a query.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchMode {
    /// `unicode61` index; every term is matched as a word/prefix.
    Prefix,
    /// `bigram` index; the single two-character CJK term is matched as an
    /// exact adjacent pair token.
    Bigram,
    /// `trigram` index; the single term is matched as an arbitrary substring.
    Substring,
}

impl SearchMode {
    /// Stable wire spelling (`prefix` / `bigram` / `substring`).
    pub fn as_str(self) -> &'static str {
        match self {
            SearchMode::Prefix => "prefix",
            SearchMode::Bigram => "bigram",
            SearchMode::Substring => "substring",
        }
    }
}

/// The shortest query the trigram index can answer.
pub const MIN_SUBSTRING_CHARS: usize = 3;

/// A query after routing: the index to use, its terms, and the MATCH string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutedQuery {
    /// Index/tokenizer that should answer this query.
    pub mode: SearchMode,
    /// Normalised terms, in query order (quotes stripped, blanks dropped).
    pub terms: Vec<String>,
    /// A fully quoted FTS5 MATCH expression, safe to bind as a parameter.
    pub match_expr: String,
}

impl RoutedQuery {
    /// The first term, which is also what a tag lookup matches against.
    pub fn primary_term(&self) -> &str {
        &self.terms[0]
    }
}

/// Route `raw` to an index and build its MATCH expression.
///
/// Returns `None` for a blank query, or one made only of punctuation (nothing
/// the tokenizers could match). Never returns an expression that can raise an
/// FTS5 syntax error: every term is double-quoted and embedded quotes are
/// doubled.
pub fn route_query(raw: &str) -> Option<RoutedQuery> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }

    let terms = tokenize(raw);
    route_terms(&terms)
}

/// Route an already-tokenised term list (N23).
///
/// This is [`route_query`]'s second half, exposed so the syntax parser can hand
/// over its free-text terms (quoted phrases kept as a single term) without
/// re-tokenising them. Terms that carry nothing a tokenizer can index are
/// dropped; if none survive the query is blank.
pub fn route_terms(terms: &[String]) -> Option<RoutedQuery> {
    let terms: Vec<String> = terms
        .iter()
        .map(|term| term.trim())
        .filter(|term| is_searchable(term))
        .map(str::to_string)
        .collect();
    if terms.is_empty() {
        return None;
    }

    let term_chars = terms[0].chars().count();
    let mode = if terms.len() > 1 {
        // Multi-term queries stay on `unicode61`: their AND is over the whole
        // note, not over contiguous text, so a phrase tokenizer cannot help.
        SearchMode::Prefix
    } else if term_chars == BIGRAM_CHARS && is_bigram_term(&terms[0]) {
        // A two-character query made of two letters/digits with at least one
        // CJK character is the common Chinese-word case; `unicode61` would
        // only match a token prefix, so the bigram index answers it instead.
        // Anything else of that length (punctuation included) stays on the
        // prefix index, because the bigram index only ever stores pairs of
        // alphanumeric characters.
        SearchMode::Bigram
    } else if term_chars >= MIN_SUBSTRING_CHARS {
        SearchMode::Substring
    } else {
        SearchMode::Prefix
    };

    let match_expr = match mode {
        SearchMode::Prefix => terms
            .iter()
            .map(|term| format!("\"{}\"*", escape(term)))
            .collect::<Vec<_>>()
            .join(" AND "),
        // A substring or bigram query is a single term (multi-term queries are
        // routed to `Prefix` above), but joining defensively keeps this total.
        SearchMode::Bigram | SearchMode::Substring => terms
            .iter()
            .map(|term| format!("\"{}\"", escape(term)))
            .collect::<Vec<_>>()
            .join(" AND "),
    };

    Some(RoutedQuery {
        mode,
        terms,
        match_expr,
    })
}

/// Whether a term is exactly the shape the bigram index can answer: two
/// characters, both alphanumeric, and at least one of them CJK.
///
/// This mirrors [`super::bigram::bigrams`]: a pair is only indexed when both
/// sides are alphanumeric and one side is CJK. Keeping the routing rule in
/// lockstep means a query like `中，` (which can never have been indexed as a
/// pair) falls back to the prefix index instead of matching nothing.
fn is_bigram_term(term: &str) -> bool {
    let mut chars = term.chars();
    let (Some(left), Some(right)) = (chars.next(), chars.next()) else {
        return false;
    };
    left.is_alphanumeric() && right.is_alphanumeric() && (is_cjk(left) || is_cjk(right))
}

/// Split a query into terms, keeping a fully quoted phrase as one term.
fn tokenize(raw: &str) -> Vec<String> {
    let mut terms = Vec::new();
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') {
        let inner = raw[1..raw.len() - 1].trim();
        if is_searchable(inner) {
            terms.push(inner.to_string());
        }
        return terms;
    }
    for token in raw.split_whitespace() {
        let token = token.trim_matches('"');
        if is_searchable(token) {
            terms.push(token.to_string());
        }
    }
    terms
}

/// Whether a term contains anything a tokenizer can index.
///
/// `char::is_alphanumeric` is true for Latin letters, digits and Han
/// characters, and false for pure punctuation such as `!!!`, which would
/// otherwise produce an empty FTS5 term.
fn is_searchable(term: &str) -> bool {
    term.chars().any(char::is_alphanumeric)
}

/// Quote a term for FTS5: wrap in double quotes, doubling any embedded quote.
fn escape(term: &str) -> String {
    term.replace('"', "\"\"")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blank_and_punctuation_only_queries_are_rejected() {
        assert_eq!(route_query(""), None);
        assert_eq!(route_query("   "), None);
        assert_eq!(route_query("!!!"), None);
        assert_eq!(route_query("- -"), None);
    }

    #[test]
    fn short_ascii_queries_use_the_word_prefix_index() {
        let routed = route_query(" ab ").unwrap();
        assert_eq!(routed.mode, SearchMode::Prefix);
        assert_eq!(routed.terms, vec!["ab"]);
        assert_eq!(routed.match_expr, "\"ab\"*");
    }

    #[test]
    fn three_or_more_characters_use_the_trigram_index() {
        let routed = route_query("search").unwrap();
        assert_eq!(routed.mode, SearchMode::Substring);
        assert_eq!(routed.match_expr, "\"search\"");
    }

    #[test]
    fn two_character_cjk_queries_use_the_bigram_index() {
        let routed = route_query("中文").unwrap();
        assert_eq!(routed.mode, SearchMode::Bigram);
        assert_eq!(routed.match_expr, "\"中文\"");
    }

    #[test]
    fn two_character_mixed_queries_with_one_cjk_character_use_bigram() {
        let routed = route_query("中a").unwrap();
        assert_eq!(routed.mode, SearchMode::Bigram);
        assert_eq!(routed.match_expr, "\"中a\"");
    }

    #[test]
    fn two_character_ascii_queries_keep_using_the_prefix_index() {
        let routed = route_query("ab").unwrap();
        assert_eq!(routed.mode, SearchMode::Prefix);
        assert_eq!(routed.match_expr, "\"ab\"*");
    }

    #[test]
    fn two_character_queries_with_punctuation_keep_using_the_prefix_index() {
        // The bigram index only stores pairs whose two sides are both
        // alphanumeric, so routing these to it would match nothing. They must
        // stay on `unicode61`, which drops the punctuation and matches a token
        // prefix (the pre-N57 behaviour).
        for (query, expected) in [
            ("中，", "\"中，\"*"),
            ("，文", "\"，文\"*"),
            ("a，", "\"a，\"*"),
        ] {
            let routed = route_query(query).unwrap();
            assert_eq!(routed.mode, SearchMode::Prefix, "query {query:?}");
            assert_eq!(routed.match_expr, expected, "query {query:?}");
        }
    }

    #[test]
    fn two_alphanumeric_characters_without_cjk_stay_prefix() {
        // Both sides are alphanumeric, but neither is CJK, so the bigram index
        // never receives such a pair either.
        for query in ["ab", "42", "a1"] {
            let routed = route_query(query).unwrap();
            assert_eq!(routed.mode, SearchMode::Prefix, "query {query:?}");
        }
    }

    #[test]
    fn a_single_cjk_character_keeps_using_the_prefix_index() {
        let routed = route_query("中").unwrap();
        assert_eq!(routed.mode, SearchMode::Prefix);
        assert_eq!(routed.match_expr, "\"中\"*");
    }

    #[test]
    fn cjk_queries_of_three_or_more_characters_use_trigram() {
        let routed = route_query("中文搜索").unwrap();
        assert_eq!(routed.mode, SearchMode::Substring);
        assert_eq!(routed.match_expr, "\"中文搜索\"");
    }

    #[test]
    fn multi_term_queries_with_a_two_character_cjk_term_stay_prefix() {
        let routed = route_query("搜索 笔记").unwrap();
        assert_eq!(routed.mode, SearchMode::Prefix);
        assert_eq!(routed.match_expr, "\"搜索\"* AND \"笔记\"*");
    }

    #[test]
    fn a_two_character_cjk_phrase_uses_bigram() {
        let routed = route_query("\"搜索\"").unwrap();
        assert_eq!(routed.mode, SearchMode::Bigram);
        assert_eq!(routed.match_expr, "\"搜索\"");
    }

    #[test]
    fn multiple_terms_are_and_ed_as_prefixes() {
        let routed = route_query("alpha beta").unwrap();
        assert_eq!(routed.mode, SearchMode::Prefix);
        assert_eq!(routed.terms, vec!["alpha", "beta"]);
        assert_eq!(routed.match_expr, "\"alpha\"* AND \"beta\"*");
    }

    #[test]
    fn a_quoted_phrase_stays_one_term() {
        let routed = route_query("\"exact phrase\"").unwrap();
        assert_eq!(routed.mode, SearchMode::Substring);
        assert_eq!(routed.terms, vec!["exact phrase"]);
        assert_eq!(routed.match_expr, "\"exact phrase\"");
    }

    #[test]
    fn embedded_quotes_are_doubled_not_interpreted() {
        let routed = route_query("\"say \"\"hi\"\"\"").unwrap();
        assert_eq!(routed.match_expr, "\"say \"\"\"\"hi\"\"\"\"\"");
    }

    #[test]
    fn primary_term_is_the_first_normalised_term() {
        let routed = route_query("work projects").unwrap();
        assert_eq!(routed.primary_term(), "work");
    }
}
