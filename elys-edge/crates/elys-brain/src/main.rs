//! ELYS brain — the persistent local "cerveau".
//!
//! Responsibilities:
//!   1. Run the loopback IPC server that the MCP bridge and native host attach to.
//!   2. Own the on-device SLM that maps natural-language intent to DOM actions.
//!   3. Show a small Tauri status window so the user can see connectors + audit log.
//!
//! The orchestration and server live in tauri-free modules so they can be
//! unit-tested; this file only wires Tauri around them.

use elys_core::DEFAULT_BRAIN_PORT;
use elys_orchestrator::{build_slm, serve, Brain};

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let port = std::env::var(elys_core::BRAIN_PORT_ENV)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_BRAIN_PORT);

    // Build the SLM backend (heuristic by default; llama.cpp behind a feature).
    let slm = build_slm();
    let brain = Brain::new(slm);

    // Start the IPC server on a dedicated Tokio runtime in the background so
    // the Tauri event loop owns the main thread.
    let brain_for_server = brain.clone();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        rt.block_on(async move {
            if let Err(e) = serve(brain_for_server, port).await {
                tracing::error!("IPC server crashed: {e}");
            }
        });
    });

    tauri::Builder::default()
        .setup(move |_app| {
            tracing::info!("ELYS brain ready (SLM backend: {})", brain.backend_name());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running ELYS brain");
}
