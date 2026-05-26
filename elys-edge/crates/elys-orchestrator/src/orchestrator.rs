//! The brain's state machine. Tauri-free on purpose so it can be unit-tested
//! and even run headless.
//!
//! It is the single source of truth for: which tabs exist, the latest pruned
//! snapshot per tab, and the in-flight actions. MCP requests come in from the
//! bridge; the orchestrator plans with the SLM and drives the extension.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use elys_core::action::{Action, ActionResult};
use elys_core::dom::PageSnapshot;
use elys_core::ipc::{ExtCommand, ExtEvent, McpRequest, McpResult, TabInfo};
use elys_core::slm::Slm;
use serde_json::json;
use tokio::sync::{mpsc, oneshot, Mutex};

const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(5);
const ACTION_TIMEOUT: Duration = Duration::from_secs(15);

/// Origins ELYS recognizes as drivable connectors. In production this comes
/// from a config file; hard-coded here to the launch wedge.
const CONNECTABLE_HOSTS: &[&str] = &[
    "app.pennylane.com",
    "pennylane.com",
    "cegid.com",
    "quadra.cegid.com",
    "silae.fr",
    "my.silae.fr",
];

pub struct Brain {
    inner: Mutex<Inner>,
    slm: Arc<dyn Slm>,
}

struct Inner {
    tabs: Vec<TabInfo>,
    snapshots: HashMap<i64, PageSnapshot>,
    /// Sender to the currently-connected native host (if any).
    ext_tx: Option<mpsc::Sender<ExtCommand>>,
    snapshot_waiters: HashMap<i64, Vec<oneshot::Sender<PageSnapshot>>>,
    action_waiters: HashMap<u64, oneshot::Sender<ActionResult>>,
    next_request_id: u64,
}

impl Brain {
    pub fn new(slm: Arc<dyn Slm>) -> Arc<Self> {
        Arc::new(Self {
            slm,
            inner: Mutex::new(Inner {
                tabs: Vec::new(),
                snapshots: HashMap::new(),
                ext_tx: None,
                snapshot_waiters: HashMap::new(),
                action_waiters: HashMap::new(),
                next_request_id: 1,
            }),
        })
    }

    pub fn backend_name(&self) -> &str {
        self.slm.backend()
    }

    pub async fn set_ext_sender(&self, tx: mpsc::Sender<ExtCommand>) {
        self.inner.lock().await.ext_tx = Some(tx);
    }

    pub async fn clear_ext_sender(&self) {
        self.inner.lock().await.ext_tx = None;
    }

    /// Apply an event coming from the extension.
    pub async fn on_ext_event(&self, event: ExtEvent) {
        let mut inner = self.inner.lock().await;
        match event {
            ExtEvent::TabsUpdate { tabs } => {
                inner.tabs = tabs;
            }
            ExtEvent::Snapshot { snapshot } => {
                let tab = snapshot.tab_id;
                if let Some(waiters) = inner.snapshot_waiters.remove(&tab) {
                    for w in waiters {
                        let _ = w.send(snapshot.clone());
                    }
                }
                inner.snapshots.insert(tab, snapshot);
            }
            ExtEvent::ActionDone { request_id, result } => {
                if let Some(w) = inner.action_waiters.remove(&request_id) {
                    let _ = w.send(result);
                }
            }
        }
    }

    pub async fn handle_mcp(&self, req: McpRequest) -> McpResult {
        match req {
            McpRequest::ListTabs => self.list_tabs().await,
            McpRequest::ReadPage { tab_id } => self.read_page(tab_id).await,
            McpRequest::Act { instruction, tab_id } => self.act(&instruction, tab_id).await,
        }
    }

    async fn list_tabs(&self) -> McpResult {
        let inner = self.inner.lock().await;
        let tabs: Vec<&TabInfo> = inner.tabs.iter().filter(|t| t.connectable).collect();
        McpResult::Ok { value: json!({ "apps": tabs }) }
    }

    /// Resolve the target tab: explicit id, else the single active connectable
    /// tab. Errors if ambiguous so the AI is forced to disambiguate.
    async fn resolve_tab(&self, tab_id: Option<i64>) -> Result<i64, String> {
        let inner = self.inner.lock().await;
        if let Some(id) = tab_id {
            return Ok(id);
        }
        let connectable: Vec<&TabInfo> = inner.tabs.iter().filter(|t| t.connectable).collect();
        match connectable.as_slice() {
            [] => Err("no connectable app is open. Open Pennylane/Cegid/Silae in Chrome.".into()),
            [one] => Ok(one.tab_id),
            many => Err(format!(
                "{} connectable apps are open; pass tab_id. Options: {}",
                many.len(),
                many.iter()
                    .map(|t| format!("{} ({})", t.tab_id, t.title))
                    .collect::<Vec<_>>()
                    .join(", ")
            )),
        }
    }

    async fn read_page(&self, tab_id: Option<i64>) -> McpResult {
        let tab = match self.resolve_tab(tab_id).await {
            Ok(t) => t,
            Err(e) => return McpResult::Error { message: e },
        };
        match self.fresh_snapshot(tab).await {
            Ok(snap) => McpResult::Ok {
                value: json!({
                    "tab_id": snap.tab_id,
                    "url": snap.url,
                    "title": snap.title,
                    "snapshot_id": snap.snapshot_id,
                    "tree": snap.root,
                }),
            },
            Err(e) => McpResult::Error { message: e },
        }
    }

    async fn act(&self, instruction: &str, tab_id: Option<i64>) -> McpResult {
        let tab = match self.resolve_tab(tab_id).await {
            Ok(t) => t,
            Err(e) => return McpResult::Error { message: e },
        };
        let snap = match self.fresh_snapshot(tab).await {
            Ok(s) => s,
            Err(e) => return McpResult::Error { message: e },
        };

        let plan = match self.slm.plan(instruction, &snap) {
            Ok(p) => p,
            Err(e) => return McpResult::Error { message: format!("planning failed: {e}") },
        };

        let mut executed = Vec::new();
        let mut current_snapshot_id = snap.snapshot_id;
        for step in &plan {
            let result = self
                .execute(tab, current_snapshot_id, step.action.clone())
                .await;
            match result {
                Ok(r) => {
                    if let Some(new_id) = r.new_snapshot_id {
                        current_snapshot_id = new_id;
                    }
                    executed.push(json!({
                        "action": step.action,
                        "confidence": step.confidence,
                        "ok": r.ok,
                        "error": r.error,
                    }));
                    if !r.ok {
                        break;
                    }
                }
                Err(e) => {
                    executed.push(json!({ "action": step.action, "ok": false, "error": e }));
                    break;
                }
            }
        }

        McpResult::Ok {
            value: json!({
                "instruction": instruction,
                "backend": self.slm.backend(),
                "steps": executed,
            }),
        }
    }

    /// Ask the extension for a fresh snapshot and wait for it.
    async fn fresh_snapshot(&self, tab: i64) -> Result<PageSnapshot, String> {
        let (tx, rx) = oneshot::channel();
        {
            let mut inner = self.inner.lock().await;
            let Some(ext) = inner.ext_tx.clone() else {
                return Err("ELYS extension is not connected".into());
            };
            inner.snapshot_waiters.entry(tab).or_default().push(tx);
            // Drop the lock before awaiting the send.
            drop(inner);
            ext.send(ExtCommand::RequestSnapshot { tab_id: tab })
                .await
                .map_err(|_| "extension channel closed".to_string())?;
        }
        match tokio::time::timeout(SNAPSHOT_TIMEOUT, rx).await {
            Ok(Ok(snap)) => Ok(snap),
            _ => Err("timed out waiting for the page snapshot".into()),
        }
    }

    async fn execute(&self, tab: i64, snapshot_id: u64, action: Action) -> Result<ActionResult, String> {
        let (tx, rx) = oneshot::channel();
        let request_id = {
            let mut inner = self.inner.lock().await;
            let id = inner.next_request_id;
            inner.next_request_id += 1;
            inner.action_waiters.insert(id, tx);
            let Some(ext) = inner.ext_tx.clone() else {
                inner.action_waiters.remove(&id);
                return Err("ELYS extension is not connected".into());
            };
            drop(inner);
            ext.send(ExtCommand::Execute { request_id: id, tab_id: tab, snapshot_id, action })
                .await
                .map_err(|_| "extension channel closed".to_string())?;
            id
        };
        match tokio::time::timeout(ACTION_TIMEOUT, rx).await {
            Ok(Ok(result)) => Ok(result),
            _ => {
                self.inner.lock().await.action_waiters.remove(&request_id);
                Err("timed out waiting for the action to complete".into())
            }
        }
    }
}

/// True if `url`'s host is a configured connector.
pub fn host_is_connectable(url: &str) -> bool {
    let host = url
        .split("://")
        .nth(1)
        .unwrap_or(url)
        .split('/')
        .next()
        .unwrap_or("")
        .split('@')
        .last()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    CONNECTABLE_HOSTS.iter().any(|h| host == *h)
}

#[cfg(test)]
mod tests {
    use super::*;
    use elys_core::slm::HeuristicSlm;

    #[test]
    fn recognizes_connectable_hosts() {
        assert!(host_is_connectable("https://app.pennylane.com/companies/123"));
        assert!(host_is_connectable("https://my.silae.fr/dashboard"));
        assert!(!host_is_connectable("https://mail.google.com"));
    }

    #[tokio::test]
    async fn act_without_extension_errors() {
        let brain = Brain::new(Arc::new(HeuristicSlm::new()));
        let res = brain
            .handle_mcp(McpRequest::Act { instruction: "click login".into(), tab_id: Some(1) })
            .await;
        match res {
            McpResult::Error { message } => assert!(message.contains("extension")),
            other => panic!("expected error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn list_tabs_filters_non_connectable() {
        let brain = Brain::new(Arc::new(HeuristicSlm::new()));
        brain
            .on_ext_event(ExtEvent::TabsUpdate {
                tabs: vec![
                    TabInfo { tab_id: 1, url: "https://app.pennylane.com".into(), title: "Pennylane".into(), connectable: true },
                    TabInfo { tab_id: 2, url: "https://news.ycombinator.com".into(), title: "HN".into(), connectable: false },
                ],
            })
            .await;
        match brain.handle_mcp(McpRequest::ListTabs).await {
            McpResult::Ok { value } => {
                let apps = value.get("apps").and_then(|a| a.as_array()).unwrap();
                assert_eq!(apps.len(), 1);
            }
            other => panic!("unexpected {other:?}"),
        }
    }
}
