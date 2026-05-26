//! Shared types for the ELYS edge connector.
//!
//! Everything that crosses a process boundary lives here so the brain
//! (`elys-brain`), the MCP shim (`elys-mcp-bridge`) and the native-messaging
//! host (`elys-nm-host`) agree on one wire format.

pub mod action;
pub mod dom;
pub mod ipc;
pub mod mcp;
pub mod prompt;
#[cfg(feature = "prune")]
pub mod prune;
pub mod slm;

/// Default loopback port the brain listens on for shim connections.
/// Loopback-only by design: nothing in this stack opens a non-local socket.
pub const DEFAULT_BRAIN_PORT: u16 = 47615;

/// Env var a shim reads to discover the brain port (falls back to the default).
pub const BRAIN_PORT_ENV: &str = "ELYS_BRAIN_PORT";
