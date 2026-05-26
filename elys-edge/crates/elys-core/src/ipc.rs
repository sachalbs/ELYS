//! Local IPC between the brain and its two shims.
//!
//! Transport: newline-delimited JSON over a 127.0.0.1 TCP socket. Loopback
//! only — this is an on-device bus, never exposed to the network.
//!
//! Two shim roles connect to the brain:
//!   * the MCP bridge (driven by Claude Desktop) issues [`McpRequest`]s
//!   * the native-messaging host (driven by Chrome) relays [`ExtEvent`]s and
//!     receives [`ExtCommand`]s
//!
//! Keeping both on one protocol means the brain is the single source of truth
//! for page state and orchestration.

use crate::action::{Action, ActionResult};
use crate::dom::PageSnapshot;
use serde::{Deserialize, Serialize};

pub const PROTOCOL_VERSION: u32 = 1;

/// Which shim is speaking. Sent once at connection open.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// The MCP bridge spawned by an AI client (Claude Desktop, etc.).
    McpBridge,
    /// The native-messaging host spawned by Chrome.
    NativeHost,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    pub role: Role,
}

/// Anything a shim can send up to the brain.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Upstream {
    Hello(Hello),
    /// MCP-side request (carries an id for correlation).
    Mcp { id: u64, req: McpRequest },
    /// Extension event relayed by the native host.
    Ext(ExtEvent),
}

/// Anything the brain sends back down to a shim.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Downstream {
    /// Reply to an [`Upstream::Mcp`] with matching `id`.
    McpReply { id: u64, result: McpResult },
    /// Command for the extension, relayed by the native host.
    Ext(ExtCommand),
}

/// High-level operations the AI client can ask for.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum McpRequest {
    /// Which SaaS tabs are currently connectable.
    ListTabs,
    /// Pruned snapshot of a tab (defaults to the active one).
    ReadPage { tab_id: Option<i64> },
    /// Natural-language instruction; brain plans via SLM and executes.
    Act { instruction: String, tab_id: Option<i64> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum McpResult {
    Ok { value: serde_json::Value },
    Error { message: String },
}

/// Events pushed from the extension (via the native host).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum ExtEvent {
    TabsUpdate { tabs: Vec<TabInfo> },
    Snapshot { snapshot: PageSnapshot },
    ActionDone { request_id: u64, result: ActionResult },
}

/// Commands sent to the extension (via the native host).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum ExtCommand {
    RequestSnapshot { tab_id: i64 },
    Execute { request_id: u64, tab_id: i64, snapshot_id: u64, action: Action },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TabInfo {
    pub tab_id: i64,
    pub url: String,
    pub title: String,
    /// True if the brain recognizes this origin as a configured connector.
    pub connectable: bool,
}
