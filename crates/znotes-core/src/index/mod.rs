//! Higher-level index queries built on the `db` and service layers.
//!
//! The `index` namespace hosts read models that compose the raw database layer
//! into shapes the UI consumes directly. It currently exposes the paged note
//! list ([`list`]).

pub mod list;
