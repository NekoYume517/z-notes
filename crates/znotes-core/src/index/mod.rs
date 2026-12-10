//! Higher-level index queries built on the `db` and service layers.
//!
//! The `index` namespace hosts read models that compose the raw database layer
//! into shapes the UI consumes directly. It exposes the paged note list
//! ([`list`]), the wiki-link index of backlinks, unresolved links and
//! completion ([`backlinks`]), and the paged full-text search ([`query`]).

pub mod backlinks;
pub mod list;
pub mod query;
