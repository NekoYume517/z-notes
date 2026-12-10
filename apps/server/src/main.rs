//! Binary entry point for the Z-Notes self-hosted sync server.
//!
//! The server itself lives in the [`znotes_server`] library so integration tests
//! can drive the same router without opening a socket. This file only reads the
//! configuration, opens the store, wires up the application state and serves.

use std::process::ExitCode;
use std::sync::Arc;

use znotes_server::store::Store;
use znotes_server::{health_check_cli, init_tracing, serve, ws, AppState, Config};

#[tokio::main]
async fn main() -> ExitCode {
    let check_only = std::env::args().skip(1).any(|arg| arg == "--health-check");
    init_tracing();

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            tracing::error!("configuration error: {err}");
            return ExitCode::from(2);
        }
    };
    if check_only {
        return health_check_cli(&config).await;
    }

    let store = match Store::open(&config.database) {
        Ok(store) => Arc::new(store),
        Err(err) => {
            tracing::error!(error = %err, "cannot open database");
            return ExitCode::FAILURE;
        }
    };
    let schema_version = store.schema_version().unwrap_or(-1);
    if config.admin_token.is_none() {
        tracing::warn!(
            "ZNOTES_ADMIN_TOKEN is not set: share creation and administration are disabled"
        );
    }
    let state = Arc::new(
        AppState::new(
            Arc::clone(&store),
            config.admin_token.clone(),
            config.max_message_bytes,
        )
        .with_trusted_proxy(config.trusted_proxy),
    );
    // Close live share sessions as their TTL lapses, instead of waiting for the
    // next client frame or broadcast.
    ws::spawn_expiry_sweeper(Arc::clone(&state.hub));
    tracing::info!(schema_version, "database ready");

    serve(config, state).await
}
