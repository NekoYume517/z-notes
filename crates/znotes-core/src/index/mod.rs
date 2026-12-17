//! Higher-level index queries built on the `db` and service layers.
//!
//! The `index` namespace hosts read models that compose the raw database layer
//! into shapes the UI consumes directly. It exposes the paged note list
//! ([`list`]), the wiki-link index of backlinks, unresolved links and
//! completion ([`backlinks`]), and the paged full-text search ([`query`]).
//!
//! [`body`] is the search-index *write* side for note bodies: it caps how much
//! of a very large body reaches the FTS mirrors (N59).

pub mod backlinks;
pub mod body;
pub mod embed;
pub mod list;
pub mod query;
