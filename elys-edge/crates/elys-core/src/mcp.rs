//! Minimal Model Context Protocol (JSON-RPC 2.0 over stdio) types.
//!
//! Implements just enough of MCP for an AI client to discover and call ELYS
//! tools: `initialize`, `tools/list`, `tools/call`. The bridge process
//! (`elys-mcp-bridge`) speaks this on its stdin/stdout and forwards the actual
//! work to the brain over IPC.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const JSONRPC_VERSION: &str = "2.0";
pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone, Deserialize)]
pub struct RpcRequest {
    #[allow(dead_code)]
    pub jsonrpc: String,
    /// Absent for notifications.
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpcResponse {
    pub jsonrpc: &'static str,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcResponse {
    pub fn ok(id: Value, result: Value) -> Self {
        Self { jsonrpc: JSONRPC_VERSION, id, result: Some(result), error: None }
    }
    pub fn err(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION,
            id,
            result: None,
            error: Some(RpcError { code, message: message.into() }),
        }
    }
}

/// The tool catalogue ELYS advertises to AI clients.
///
/// Deliberately tiny: the AI plans *what* to do, the local SLM plans *how* to
/// click. We expose intent-level tools, not one tool per button.
pub fn tool_definitions() -> Value {
    json!({
        "tools": [
            {
                "name": "list_connected_apps",
                "description": "List the web apps currently open in the user's browser that ELYS can drive (e.g. Pennylane, Cegid). Returns tab ids and titles. Call this first to discover what is available.",
                "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
            },
            {
                "name": "read_page",
                "description": "Return a pruned, accessibility-tree view of a connected app's current page: the interactive elements and visible text, with stable reference ids. Use this to understand state before acting. No raw HTML and no data leaves the user's device beyond this summary.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "tab_id": { "type": "integer", "description": "Tab to read. Omit for the active tab." }
                    },
                    "additionalProperties": false
                }
            },
            {
                "name": "act",
                "description": "Perform a high-level action on a connected app, described in natural language (e.g. 'open the supplier invoices', 'search for Dupont SARL'). A small on-device model maps it to concrete clicks/typing. Returns the outcome and the new page state.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "instruction": { "type": "string", "description": "What to do, in plain language." },
                        "tab_id": { "type": "integer", "description": "Tab to act on. Omit for the active tab." }
                    },
                    "required": ["instruction"],
                    "additionalProperties": false
                }
            }
        ]
    })
}

/// Build the `initialize` result.
pub fn initialize_result() -> Value {
    json!({
        "protocolVersion": MCP_PROTOCOL_VERSION,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": "elys-edge", "version": env!("CARGO_PKG_VERSION") }
    })
}

/// Wrap a JSON value as MCP `tools/call` content.
pub fn tool_text_content(value: &Value) -> Value {
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string());
    json!({ "content": [ { "type": "text", "text": text } ], "isError": false })
}

pub fn tool_error_content(message: &str) -> Value {
    json!({ "content": [ { "type": "text", "text": message } ], "isError": true })
}
