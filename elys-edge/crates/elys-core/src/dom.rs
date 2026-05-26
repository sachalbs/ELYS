//! Pruned accessibility-tree representation.
//!
//! The Chrome extension walks the live accessibility tree, drops everything
//! that is invisible / decorative, and emits this compact shape. The raw DOM
//! is never serialized or sent off-device — only this pruned view, and only
//! to the local brain over native messaging.

use serde::{Deserialize, Serialize};

/// A single interactive or informative node, addressable by `ref_id`.
///
/// `ref_id` is a stable handle minted by the content script for the current
/// page snapshot. Actions reference nodes by `ref_id` so we never ship raw
/// CSS selectors or XPaths across the boundary.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AxNode {
    pub ref_id: String,
    /// ARIA role, e.g. "button", "textbox", "link", "row".
    pub role: String,
    /// Accessible name (trimmed, length-capped by the extension).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Current value for inputs/comboboxes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub focused: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<AxNode>,
}

/// A pruned snapshot of one page at one instant.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PageSnapshot {
    pub tab_id: i64,
    pub url: String,
    pub title: String,
    /// Monotonic counter; an action is rejected if it targets a stale snapshot.
    pub snapshot_id: u64,
    pub root: AxNode,
}

impl PageSnapshot {
    /// Flatten the tree into a depth-first list, useful for SLM prompting.
    pub fn flatten(&self) -> Vec<&AxNode> {
        let mut out = Vec::new();
        fn walk<'a>(n: &'a AxNode, out: &mut Vec<&'a AxNode>) {
            out.push(n);
            for c in &n.children {
                walk(c, out);
            }
        }
        walk(&self.root, &mut out);
        out
    }

    /// Find a node by its `ref_id`.
    pub fn find(&self, ref_id: &str) -> Option<&AxNode> {
        self.flatten().into_iter().find(|n| n.ref_id == ref_id)
    }
}

fn is_false(b: &bool) -> bool {
    !*b
}
