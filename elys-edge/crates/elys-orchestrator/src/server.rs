//! Loopback IPC server. Tauri-free.
//!
//! Accepts connections from the two shims on 127.0.0.1, reads the opening
//! [`Hello`] to learn the role, then runs the matching loop. Binding to
//! loopback only is a hard security property of the edge model.

use std::sync::Arc;

use anyhow::Result;
use elys_core::ipc::{Downstream, ExtCommand, Role, Upstream};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

use crate::orchestrator::Brain;

pub async fn serve(brain: Arc<Brain>, port: u16) -> Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    tracing::info!("brain IPC listening on 127.0.0.1:{port}");
    loop {
        let (sock, peer) = listener.accept().await?;
        let brain = brain.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_conn(brain, sock).await {
                tracing::warn!("connection {peer} ended: {e}");
            }
        });
    }
}

async fn handle_conn(brain: Arc<Brain>, sock: TcpStream) -> Result<()> {
    let (rh, mut wh) = sock.into_split();
    let mut reader = BufReader::new(rh);

    // First frame must be Hello.
    let mut first = String::new();
    if reader.read_line(&mut first).await? == 0 {
        return Ok(());
    }
    let hello = match serde_json::from_str::<Upstream>(first.trim())? {
        Upstream::Hello(h) => h,
        _ => anyhow::bail!("expected Hello as first frame"),
    };
    if hello.protocol != elys_core::ipc::PROTOCOL_VERSION {
        anyhow::bail!("protocol mismatch: {} != {}", hello.protocol, elys_core::ipc::PROTOCOL_VERSION);
    }

    match hello.role {
        Role::McpBridge => run_mcp_bridge(brain, reader, wh).await,
        Role::NativeHost => {
            // Channel the orchestrator uses to push commands to the extension.
            let (tx, mut rx) = mpsc::channel::<ExtCommand>(64);
            brain.set_ext_sender(tx).await;

            // Writer task: command -> socket as Downstream::Ext.
            let writer = tokio::spawn(async move {
                while let Some(cmd) = rx.recv().await {
                    let down = Downstream::Ext(cmd);
                    match serde_json::to_vec(&down) {
                        Ok(mut line) => {
                            line.push(b'\n');
                            if wh.write_all(&line).await.is_err() {
                                break;
                            }
                            let _ = wh.flush().await;
                        }
                        Err(_) => break,
                    }
                }
            });

            // Reader loop: socket -> ExtEvent -> orchestrator.
            let read_result = run_native_host(brain.clone(), reader).await;
            brain.clear_ext_sender().await;
            writer.abort();
            read_result
        }
    }
}

async fn run_mcp_bridge(
    brain: Arc<Brain>,
    mut reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
    mut wh: tokio::net::tcp::OwnedWriteHalf,
) -> Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).await? == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Upstream>(line.trim())? {
            Upstream::Mcp { id, req } => {
                let result = brain.handle_mcp(req).await;
                let reply = Downstream::McpReply { id, result };
                let mut out = serde_json::to_vec(&reply)?;
                out.push(b'\n');
                wh.write_all(&out).await?;
                wh.flush().await?;
            }
            Upstream::Hello(_) => { /* ignore re-hello */ }
            Upstream::Ext(_) => anyhow::bail!("MCP bridge sent an Ext frame"),
        }
    }
}

async fn run_native_host(
    brain: Arc<Brain>,
    mut reader: BufReader<tokio::net::tcp::OwnedReadHalf>,
) -> Result<()> {
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).await? == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        match serde_json::from_str::<Upstream>(line.trim())? {
            Upstream::Ext(event) => brain.on_ext_event(event).await,
            Upstream::Hello(_) => {}
            Upstream::Mcp { .. } => anyhow::bail!("native host sent an Mcp frame"),
        }
    }
}
