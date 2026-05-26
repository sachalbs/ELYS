//! ELYS MCP bridge.
//!
//! Spawned by an AI client (Claude Desktop) as an MCP server over stdio.
//! It owns no logic: it parses JSON-RPC on stdin, forwards intent-level work
//! to the running brain over loopback IPC, and writes JSON-RPC replies to
//! stdout. `initialize` and `tools/list` are answered locally so the client
//! can discover ELYS even when the brain is briefly unavailable.
//!
//! Register it in Claude Desktop's `mcpServers` config (see README).

use anyhow::{Context, Result};
use elys_core::ipc::{Downstream, McpRequest, McpResult, Role, Upstream};
use elys_core::mcp::{
    initialize_result, tool_definitions, tool_error_content, tool_text_content, RpcRequest,
    RpcResponse,
};
use elys_core::{ipc::Hello, BRAIN_PORT_ENV, DEFAULT_BRAIN_PORT};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::Mutex;

#[tokio::main]
async fn main() -> Result<()> {
    // Logs go to stderr so they never corrupt the stdio JSON-RPC channel.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();

    let brain = BrainLink::connect().await;
    if brain.is_none() {
        tracing::warn!("brain not reachable; initialize/tools-list still served, calls will error");
    }

    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();
    let mut stdout = tokio::io::stdout();

    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let req: RpcRequest = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("bad JSON-RPC frame: {e}");
                continue;
            }
        };
        // Notifications (no id) get no response.
        let Some(id) = req.id.clone() else {
            tracing::debug!("notification: {}", req.method);
            continue;
        };

        let resp = handle(&req, id, brain.as_ref()).await;
        let frame = serde_json::to_string(&resp)?;
        stdout.write_all(frame.as_bytes()).await?;
        stdout.write_all(b"\n").await?;
        stdout.flush().await?;
    }
    Ok(())
}

async fn handle(req: &RpcRequest, id: Value, brain: Option<&BrainLink>) -> RpcResponse {
    match req.method.as_str() {
        "initialize" => RpcResponse::ok(id, initialize_result()),
        "tools/list" => RpcResponse::ok(id, tool_definitions()),
        "tools/call" => {
            let name = req.params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = req.params.get("arguments").cloned().unwrap_or(json!({}));
            let mcp_req = match to_mcp_request(name, &args) {
                Ok(r) => r,
                Err(msg) => return RpcResponse::ok(id, tool_error_content(&msg)),
            };
            match brain {
                None => RpcResponse::ok(
                    id,
                    tool_error_content("ELYS brain is not running. Launch the ELYS desktop app."),
                ),
                Some(link) => match link.call(mcp_req).await {
                    Ok(McpResult::Ok { value }) => RpcResponse::ok(id, tool_text_content(&value)),
                    Ok(McpResult::Error { message }) => {
                        RpcResponse::ok(id, tool_error_content(&message))
                    }
                    Err(e) => RpcResponse::ok(id, tool_error_content(&format!("brain error: {e}"))),
                },
            }
        }
        other => RpcResponse::err(id, -32601, format!("method not found: {other}")),
    }
}

fn to_mcp_request(name: &str, args: &Value) -> Result<McpRequest, String> {
    match name {
        "list_connected_apps" => Ok(McpRequest::ListTabs),
        "read_page" => Ok(McpRequest::ReadPage {
            tab_id: args.get("tab_id").and_then(Value::as_i64),
        }),
        "act" => {
            let instruction = args
                .get("instruction")
                .and_then(Value::as_str)
                .ok_or("missing required argument: instruction")?
                .to_string();
            Ok(McpRequest::Act {
                instruction,
                tab_id: args.get("tab_id").and_then(Value::as_i64),
            })
        }
        other => Err(format!("unknown tool: {other}")),
    }
}

/// A connection to the brain's loopback IPC, with a request id counter.
struct BrainLink {
    inner: Mutex<BrainInner>,
}

struct BrainInner {
    reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
    writer: tokio::net::tcp::OwnedWriteHalf,
    next_id: u64,
}

impl BrainLink {
    async fn connect() -> Option<Self> {
        let port = std::env::var(BRAIN_PORT_ENV)
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(DEFAULT_BRAIN_PORT);
        let stream = TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        let (rh, wh) = stream.into_split();
        let mut inner = BrainInner { reader: BufReader::new(rh), writer: wh, next_id: 1 };
        // Announce our role.
        let hello = Upstream::Hello(Hello { protocol: elys_core::ipc::PROTOCOL_VERSION, role: Role::McpBridge });
        if write_frame(&mut inner.writer, &hello).await.is_err() {
            return None;
        }
        Some(Self { inner: Mutex::new(inner) })
    }

    async fn call(&self, req: McpRequest) -> Result<McpResult> {
        let mut guard = self.inner.lock().await;
        let id = guard.next_id;
        guard.next_id += 1;
        let msg = Upstream::Mcp { id, req };
        write_frame(&mut guard.writer, &msg).await.context("write to brain")?;

        // Read frames until we see our matching reply. Ext frames are ignored
        // here (the native host owns those); in practice the brain only sends
        // McpReply on a McpBridge connection.
        let mut buf = String::new();
        loop {
            buf.clear();
            let n = guard.reader.read_line(&mut buf).await.context("read from brain")?;
            if n == 0 {
                anyhow::bail!("brain closed the connection");
            }
            if buf.trim().is_empty() {
                continue;
            }
            let down: Downstream = serde_json::from_str(buf.trim())?;
            if let Downstream::McpReply { id: rid, result } = down {
                if rid == id {
                    return Ok(result);
                }
            }
        }
    }
}

async fn write_frame<W: AsyncWriteExt + Unpin>(w: &mut W, msg: &Upstream) -> Result<()> {
    let mut line = serde_json::to_vec(msg)?;
    line.push(b'\n');
    w.write_all(&line).await?;
    w.flush().await?;
    Ok(())
}
