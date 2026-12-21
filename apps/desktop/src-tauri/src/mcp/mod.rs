//! Local MCP (Model Context Protocol) channel for external desktop agents.
//!
//! Z-Notes exposes a loopback-only MCP server so external agents (Claude
//! Code, Claude Desktop, Codex, …) and web-based MCP clients can read and
//! edit the open vault directly:
//!
//! * [`config`] — device-local settings in `<vault>/.znotes/mcp.json`
//!   (disabled by default, loopback port, optional bearer token, read-only switch).
//! * [`tools`] — note tools built on the same core APIs as the desktop UI
//!   (list/search/read/outline/create/update/rename/move/tags).
//! * [`protocol`] — stateless JSON-RPC 2.0 handling (`initialize`,
//!   `tools/list`, `tools/call`, `ping`, notifications).
//! * [`server`] — loopback Streamable HTTP transport (`POST /mcp`) with CORS
//!   (including `OPTIONS /mcp` preflight) for browser clients, opt-in bearer
//!   token auth (off by default on loopback), loopback Host checks and
//!   size/time limits.
//! * [`stdio`] — `--mcp-stdio` bridge that proxies stdio JSON-RPC to the
//!   running app's loopback server for clients that only speak stdio.
//! * [`http_client`] — tiny blocking loopback client shared by the bridge and
//!   the settings "test connection" command.

pub mod config;
pub mod http_client;
pub mod protocol;
pub mod server;
pub mod stdio;
pub mod tools;
