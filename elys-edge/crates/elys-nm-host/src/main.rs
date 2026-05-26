//! ELYS native-messaging host.
//!
//! Spawned by Chrome (registered as a native messaging host, see
//! `scripts/install-native-host.sh`). It bridges Chrome's native-messaging
//! framing (4-byte little-endian length prefix + UTF-8 JSON) to the brain's
//! newline-delimited IPC.
//!
//! Direction in : extension events  -> brain  (`Upstream::Ext`)
//! Direction out: brain commands    -> extension (`Downstream::Ext`)

use anyhow::{Context, Result};
use elys_core::ipc::{Downstream, ExtEvent, Hello, Role, Upstream};
use elys_core::{BRAIN_PORT_ENV, DEFAULT_BRAIN_PORT};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

const MAX_MSG: u32 = 64 * 1024 * 1024; // Chrome caps native messages at 64 MB.

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();

    let port = std::env::var(BRAIN_PORT_ENV)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_BRAIN_PORT);
    let stream = TcpStream::connect(("127.0.0.1", port))
        .await
        .context("ELYS brain not reachable on loopback")?;
    let (brain_rh, mut brain_wh) = stream.into_split();
    let mut brain_reader = BufReader::new(brain_rh);

    // Announce role to the brain.
    write_brain(&mut brain_wh, &Upstream::Hello(Hello {
        protocol: elys_core::ipc::PROTOCOL_VERSION,
        role: Role::NativeHost,
    }))
    .await?;

    let mut stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();

    loop {
        tokio::select! {
            // Chrome -> brain
            framed = read_chrome(&mut stdin) => {
                match framed? {
                    None => {
                        tracing::info!("chrome closed stdin; exiting");
                        break;
                    }
                    Some(bytes) => {
                        let event: ExtEvent = serde_json::from_slice(&bytes)
                            .context("decode extension event")?;
                        write_brain(&mut brain_wh, &Upstream::Ext(event)).await?;
                    }
                }
            }
            // brain -> Chrome
            line = read_brain_line(&mut brain_reader) => {
                match line? {
                    None => {
                        tracing::info!("brain closed connection; exiting");
                        break;
                    }
                    Some(text) => {
                        if text.trim().is_empty() { continue; }
                        let down: Downstream = serde_json::from_str(text.trim())
                            .context("decode brain downstream")?;
                        if let Downstream::Ext(cmd) = down {
                            let payload = serde_json::to_vec(&cmd)?;
                            write_chrome(&mut stdout, &payload).await?;
                        }
                        // McpReply frames are not for us; ignore.
                    }
                }
            }
        }
    }
    Ok(())
}

/// Read one Chrome native message (len-prefixed). `Ok(None)` on clean EOF.
async fn read_chrome<R: AsyncReadExt + Unpin>(r: &mut R) -> Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match r.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let len = u32::from_le_bytes(len_buf);
    if len > MAX_MSG {
        anyhow::bail!("native message too large: {len} bytes");
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

/// Write one Chrome native message (len-prefixed).
async fn write_chrome<W: AsyncWriteExt + Unpin>(w: &mut W, payload: &[u8]) -> Result<()> {
    let len = payload.len() as u32;
    w.write_all(&len.to_le_bytes()).await?;
    w.write_all(payload).await?;
    w.flush().await?;
    Ok(())
}

async fn read_brain_line<R: AsyncReadExt + Unpin>(r: &mut BufReader<R>) -> Result<Option<String>> {
    use tokio::io::AsyncBufReadExt;
    let mut line = String::new();
    let n = r.read_line(&mut line).await?;
    if n == 0 {
        Ok(None)
    } else {
        Ok(Some(line))
    }
}

async fn write_brain<W: AsyncWriteExt + Unpin>(w: &mut W, msg: &Upstream) -> Result<()> {
    let mut line = serde_json::to_vec(msg)?;
    line.push(b'\n');
    w.write_all(&line).await?;
    w.flush().await?;
    Ok(())
}
