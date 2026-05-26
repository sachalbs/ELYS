//! Local small-language-model interface.
//!
//! HYPOTHESIS #1 TO KILL (see README): a ~2B SLM running on a client CPU can
//! turn a real, noisy DOM snapshot into a *reliable* action plan in <2s. This
//! trait is the seam where that bet lives. Everything else in the stack is
//! plumbing; this is the risk.
//!
//! The scaffold ships `HeuristicSlm`, a deterministic rule-based planner that
//! needs no model and lets the whole pipeline run end-to-end today. Swap in a
//! real backend (llama.cpp via the `slm-llama` feature, or a remote model in
//! dev) behind the same trait.

use crate::action::Action;
use crate::dom::PageSnapshot;
use serde::{Deserialize, Serialize};

/// A planned step: an action plus the model's confidence and a short rationale
/// (kept for the audit log — never leaves the device).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlannedStep {
    pub action: Action,
    pub confidence: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum SlmError {
    #[error("no actionable element matched the instruction")]
    NoMatch,
    #[error("model backend error: {0}")]
    Backend(String),
}

/// Translate a natural-language instruction + the current page into a plan.
pub trait Slm: Send + Sync {
    /// Map `instruction` against `snapshot` into one or more ordered steps.
    fn plan(&self, instruction: &str, snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, SlmError>;

    /// Human-readable backend name for logs/telemetry.
    fn backend(&self) -> &str;
}

/// Deterministic fallback planner. No model, no cloud.
///
/// It matches instruction keywords against accessible names with a simple
/// scoring function. Good enough to demo the pipeline and to serve as the
/// regression baseline a real SLM must beat.
pub struct HeuristicSlm;

impl HeuristicSlm {
    pub fn new() -> Self {
        Self
    }

    fn score(name: &str, query: &str) -> u32 {
        let name = name.to_lowercase();
        let mut score = 0;
        for tok in query.to_lowercase().split_whitespace() {
            if tok.len() < 3 {
                continue;
            }
            if name == tok {
                score += 10;
            } else if name.contains(tok) {
                score += 3;
            }
        }
        score
    }
}

impl Default for HeuristicSlm {
    fn default() -> Self {
        Self::new()
    }
}

impl Slm for HeuristicSlm {
    fn plan(&self, instruction: &str, snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, SlmError> {
        let lower = instruction.to_lowercase();
        let wants_type = lower.contains("type ")
            || lower.contains("saisis")
            || lower.contains("écris")
            || lower.contains("ecris")
            || lower.contains("enter ");

        // Pick the best-scoring interactive node.
        let mut best: Option<(&crate::dom::AxNode, u32)> = None;
        for node in snapshot.flatten() {
            if node.disabled {
                continue;
            }
            let interactive = matches!(
                node.role.as_str(),
                "button" | "link" | "textbox" | "searchbox" | "combobox" | "menuitem" | "tab" | "checkbox"
            );
            if !interactive {
                continue;
            }
            let name = node.name.as_deref().unwrap_or("");
            let s = Self::score(name, &lower);
            if s > 0 && best.map(|(_, bs)| s > bs).unwrap_or(true) {
                best = Some((node, s));
            }
        }

        let (node, score) = best.ok_or(SlmError::NoMatch)?;
        let confidence = (score as f32 / 10.0).min(1.0);

        let action = if wants_type && matches!(node.role.as_str(), "textbox" | "searchbox" | "combobox") {
            // naive extraction of quoted text, else everything after "type"
            let text = extract_payload(instruction).unwrap_or_default();
            Action::Type { ref_id: node.ref_id.clone(), text }
        } else {
            Action::Click { ref_id: node.ref_id.clone() }
        };

        Ok(vec![PlannedStep {
            action,
            confidence,
            rationale: Some(format!(
                "heuristic match on <{}> name={:?} (score {})",
                node.role, node.name, score
            )),
        }])
    }

    fn backend(&self) -> &str {
        "heuristic"
    }
}

/// Pull a payload out of an instruction like `type "hello" in search`
/// or `saisis Pennylane`.
fn extract_payload(instruction: &str) -> Option<String> {
    if let Some(start) = instruction.find('"') {
        if let Some(end) = instruction[start + 1..].find('"') {
            return Some(instruction[start + 1..start + 1 + end].to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dom::AxNode;

    fn snap(nodes: Vec<AxNode>) -> PageSnapshot {
        PageSnapshot {
            tab_id: 1,
            url: "https://app.pennylane.com".into(),
            title: "Pennylane".into(),
            snapshot_id: 1,
            root: AxNode {
                ref_id: "root".into(),
                role: "main".into(),
                name: None,
                value: None,
                focused: false,
                disabled: false,
                children: nodes,
            },
        }
    }

    fn node(ref_id: &str, role: &str, name: &str) -> AxNode {
        AxNode {
            ref_id: ref_id.into(),
            role: role.into(),
            name: Some(name.into()),
            value: None,
            focused: false,
            disabled: false,
            children: vec![],
        }
    }

    #[test]
    fn clicks_best_named_button() {
        let s = snap(vec![
            node("n1", "button", "Annuler"),
            node("n2", "button", "Factures fournisseurs"),
        ]);
        let plan = HeuristicSlm::new().plan("ouvre les factures fournisseurs", &s).unwrap();
        assert_eq!(plan.len(), 1);
        match &plan[0].action {
            Action::Click { ref_id } => assert_eq!(ref_id, "n2"),
            other => panic!("expected click, got {other:?}"),
        }
    }

    #[test]
    fn types_into_search() {
        let s = snap(vec![node("q", "searchbox", "Rechercher")]);
        let plan = HeuristicSlm::new()
            .plan("saisis \"Dupont\" dans rechercher", &s)
            .unwrap();
        match &plan[0].action {
            Action::Type { ref_id, text } => {
                assert_eq!(ref_id, "q");
                assert_eq!(text, "Dupont");
            }
            other => panic!("expected type, got {other:?}"),
        }
    }

    #[test]
    fn no_match_errors() {
        let s = snap(vec![node("n1", "button", "Annuler")]);
        assert!(matches!(
            HeuristicSlm::new().plan("explose la lune", &s),
            Err(SlmError::NoMatch)
        ));
    }
}
