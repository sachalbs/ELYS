//! Browser actions the brain asks the extension to perform.
//!
//! These are the only side effects ELYS can have on a page. The extension
//! validates each one against the current snapshot before injecting it.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    /// Click the node identified by `ref_id`.
    Click { ref_id: String },
    /// Set the value of an input/textarea then dispatch input events.
    Type { ref_id: String, text: String },
    /// Select an option in a `<select>` / combobox by visible label.
    Select { ref_id: String, option: String },
    /// Scroll the node into view (or the page by `dy` pixels if no ref).
    Scroll {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ref_id: Option<String>,
        #[serde(default)]
        dy: i64,
    },
    /// Press a single key (e.g. "Enter", "Escape") on the focused element.
    Key { key: String },
    /// Navigate the active tab to `url` (same-origin guard enforced upstream).
    Navigate { url: String },
}

/// Result of executing one action, reported back by the extension.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActionResult {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Snapshot id observed *after* the action settled, if the extension
    /// re-snapshotted. Lets the brain chain actions without a round-trip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_snapshot_id: Option<u64>,
}

impl ActionResult {
    pub fn ok() -> Self {
        Self { ok: true, error: None, new_snapshot_id: None }
    }
    pub fn err(msg: impl Into<String>) -> Self {
        Self { ok: false, error: Some(msg.into()), new_snapshot_id: None }
    }
}
