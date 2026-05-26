//! Prompt templating and response parsing for the on-device SLM.
//!
//! Two jobs, both critical for a small (~2B) model:
//!   1. **Token thrift** — render the pruned tree as the densest legible form
//!      so the page fits a small context window.
//!   2. **Anti-hallucination** — a system prompt that forces a single pure JSON
//!      object, plus a defensive parser that tolerates (but does not require)
//!      stray prose/fences and *validates every element id against the
//!      snapshot* so the model can never invent a target.
//!
//! Pure string logic — no model dependency — so it is fully unit-testable
//! without llama.cpp.

use crate::action::Action;
use crate::dom::PageSnapshot;
use crate::slm::{PlannedStep, SlmError};
use serde::Deserialize;

/// System instructions. Sent verbatim every turn, so it is kept terse.
///
/// Written in English (more reliable steering for small models) while the page
/// content and user instruction may be French — that is expected.
pub const SYSTEM_PROMPT: &str = r#"You are ELYS, a browser action planner. You receive a user goal and a list of the page's actionable elements. Choose the SINGLE next action that best advances the goal.

OUTPUT RULES — these are absolute:
- Reply with ONE JSON object and NOTHING else.
- No prose, no greeting, no explanation, no markdown, no code fences. The first character you emit MUST be '{' and the last MUST be '}'.
- Use only an "element_id" that appears in the ELEMENTS list. Never invent one.
- If the goal is already satisfied or no listed element fits, output {"action":"done"}.

SCHEMA:
{"action":"click","element_id":"<id>"}
{"action":"type","element_id":"<id>","text":"<text>"}
{"action":"select","element_id":"<id>","option":"<visible label>"}
{"action":"key","key":"<Enter|Escape|Tab|...>"}
{"action":"scroll","element_id":"<id optional>","dy":<pixels optional>}
{"action":"navigate","url":"<same-origin url>"}
{"action":"done"}

The page text and the goal may be in French. Output only the JSON object."#;

/// Render the pruned snapshot into a compact, token-thrifty element list.
///
/// Format (one line per actionable / named node):
///   `[r14] textbox "Nom du client"`
///   `[r20] button "Créer le client"`
/// Generic containers carry no name (stripped during pruning) and are omitted.
pub fn render_page(snapshot: &PageSnapshot) -> String {
    let mut out = String::with_capacity(1024);
    for n in snapshot.flatten() {
        // Only actionable targets + headings (for sectioning). Generic/label
        // nodes are dropped — they duplicate field names and waste tokens.
        let interesting = is_actionable(&n.role) || n.role == "heading";
        if !interesting {
            continue;
        }
        out.push('[');
        out.push_str(&n.ref_id);
        out.push_str("] ");
        out.push_str(&n.role);
        if let Some(name) = &n.name {
            out.push_str(" \"");
            push_truncated(&mut out, name, 80);
            out.push('"');
        }
        if let Some(value) = &n.value {
            out.push_str(" =");
            push_truncated(&mut out, value, 40);
        }
        if n.disabled {
            out.push_str(" (disabled)");
        }
        out.push('\n');
    }
    out
}

/// Build the user-turn prompt: page context + the goal.
pub fn user_prompt(instruction: &str, snapshot: &PageSnapshot) -> String {
    format!(
        "PAGE: {} ({})\nELEMENTS:\n{}\nGOAL: {}",
        snapshot.title.trim(),
        snapshot.url,
        render_page(snapshot),
        instruction.trim()
    )
}

// ── Response parsing ──────────────────────────────────────────────────────

#[derive(Debug, thiserror::Error)]
pub enum ParseError {
    #[error("no JSON object found in model output")]
    NoJson,
    #[error("invalid JSON: {0}")]
    Json(String),
    #[error("unknown action: {0}")]
    UnknownAction(String),
    #[error("action {action} requires field `{field}`")]
    MissingField { action: String, field: String },
    #[error("element id not present on the page: {0}")]
    UnknownElement(String),
}

/// The model-facing action DTO. Decoupled from the internal [`Action`] so the
/// prompt contract can stay ergonomic for the model.
#[derive(Debug, Deserialize)]
struct ModelAction {
    action: String,
    #[serde(default)]
    element_id: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    option: Option<String>,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    dy: Option<i64>,
    #[serde(default)]
    reason: Option<String>,
}

/// Parse the model's raw output into an executable plan, validating every
/// element id against `snapshot`. Returns an empty plan for `{"action":"done"}`.
///
/// The model is *instructed* to emit pure JSON; this parser still tolerates
/// leading/trailing junk and code fences as a safety net, because a 2B model
/// will occasionally disobey and we prefer a recovered action over a crash.
pub fn plan_from_model_output(raw: &str, snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, SlmError> {
    let parsed = parse(raw).map_err(|e| SlmError::Backend(e.to_string()))?;
    to_steps(parsed, snapshot).map_err(|e| match e {
        ParseError::UnknownElement(_) => SlmError::NoMatch,
        other => SlmError::Backend(other.to_string()),
    })
}

fn parse(raw: &str) -> Result<ModelAction, ParseError> {
    let json = extract_json(raw).ok_or(ParseError::NoJson)?;
    serde_json::from_str(&json).map_err(|e| ParseError::Json(e.to_string()))
}

/// Find the JSON object: strip code fences, then take from the first '{' to the
/// matching final '}'.
fn extract_json(raw: &str) -> Option<String> {
    let cleaned = raw.replace("```json", "").replace("```", "");
    let start = cleaned.find('{')?;
    let end = cleaned.rfind('}')?;
    if end <= start {
        return None;
    }
    Some(cleaned[start..=end].to_string())
}

fn to_steps(m: ModelAction, snapshot: &PageSnapshot) -> Result<Vec<PlannedStep>, ParseError> {
    let act = m.action.to_lowercase();

    // Validate element id up front for actions that require one.
    let require_id = || -> Result<String, ParseError> {
        let id = m
            .element_id
            .clone()
            .ok_or(ParseError::MissingField { action: act.clone(), field: "element_id".into() })?;
        if snapshot.find(&id).is_none() {
            return Err(ParseError::UnknownElement(id));
        }
        Ok(id)
    };

    let action = match act.as_str() {
        "done" => return Ok(vec![]),
        "click" => Action::Click { ref_id: require_id()? },
        "type" => Action::Type {
            ref_id: require_id()?,
            text: m.text.clone().ok_or(ParseError::MissingField {
                action: act.clone(),
                field: "text".into(),
            })?,
        },
        "select" => Action::Select {
            ref_id: require_id()?,
            option: m.option.clone().ok_or(ParseError::MissingField {
                action: act.clone(),
                field: "option".into(),
            })?,
        },
        "key" => Action::Key {
            key: m.key.clone().ok_or(ParseError::MissingField {
                action: act.clone(),
                field: "key".into(),
            })?,
        },
        "scroll" => {
            // element_id optional; if present it must be valid.
            let ref_id = match &m.element_id {
                Some(id) if snapshot.find(id).is_some() => Some(id.clone()),
                Some(id) => return Err(ParseError::UnknownElement(id.clone())),
                None => None,
            };
            Action::Scroll { ref_id, dy: m.dy.unwrap_or(0) }
        }
        "navigate" => Action::Navigate {
            url: m.url.clone().ok_or(ParseError::MissingField {
                action: act.clone(),
                field: "url".into(),
            })?,
        },
        other => return Err(ParseError::UnknownAction(other.to_string())),
    };

    Ok(vec![PlannedStep { action, confidence: 0.8, rationale: m.reason }])
}

// ── helpers ────────────────────────────────────────────────────────────────

fn is_actionable(role: &str) -> bool {
    matches!(
        role,
        "button" | "link" | "textbox" | "searchbox" | "combobox" | "checkbox"
            | "radio" | "menuitem" | "tab" | "option" | "switch"
    )
}

fn push_truncated(out: &mut String, s: &str, max_chars: usize) {
    for (i, c) in s.chars().enumerate() {
        if i >= max_chars {
            out.push('…');
            break;
        }
        // Keep the rendered list one-line-per-node and JSON-safe-ish.
        if c == '\n' || c == '"' {
            out.push(' ');
        } else {
            out.push(c);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dom::AxNode;

    fn leaf(ref_id: &str, role: &str, name: &str) -> AxNode {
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

    fn snap() -> PageSnapshot {
        PageSnapshot {
            tab_id: 1,
            url: "https://app.pennylane.com/clients".into(),
            title: "Pennylane — Clients".into(),
            snapshot_id: 1,
            root: AxNode {
                ref_id: "r0".into(),
                role: "main".into(),
                name: None,
                value: None,
                focused: false,
                disabled: false,
                children: vec![
                    leaf("r1", "heading", "Créer un client"),
                    leaf("r2", "textbox", "Nom du client"),
                    leaf("r3", "button", "Créer le client"),
                ],
            },
        }
    }

    #[test]
    fn renders_compact_lines() {
        let p = render_page(&snap());
        assert!(p.contains("[r2] textbox \"Nom du client\""));
        assert!(p.contains("[r3] button \"Créer le client\""));
        // No bloated container lines (root has no name).
        assert!(!p.contains("[r0]"));
    }

    #[test]
    fn parses_pure_json_click() {
        let plan = plan_from_model_output(r#"{"action":"click","element_id":"r3"}"#, &snap()).unwrap();
        assert!(matches!(&plan[0].action, Action::Click { ref_id } if ref_id == "r3"));
    }

    #[test]
    fn parses_type_with_text() {
        let plan = plan_from_model_output(
            r#"{"action":"type","element_id":"r2","text":"Dupont SARL"}"#,
            &snap(),
        )
        .unwrap();
        match &plan[0].action {
            Action::Type { ref_id, text } => {
                assert_eq!(ref_id, "r2");
                assert_eq!(text, "Dupont SARL");
            }
            other => panic!("got {other:?}"),
        }
    }

    #[test]
    fn done_yields_empty_plan() {
        let plan = plan_from_model_output(r#"{"action":"done"}"#, &snap()).unwrap();
        assert!(plan.is_empty());
    }

    #[test]
    fn rejects_hallucinated_element_id() {
        // r99 is not on the page → NoMatch, not a click into the void.
        let res = plan_from_model_output(r#"{"action":"click","element_id":"r99"}"#, &snap());
        assert!(matches!(res, Err(SlmError::NoMatch)));
    }

    #[test]
    fn tolerates_prose_and_fences_as_safety_net() {
        let raw = "Voici le JSON :\n```json\n{\"action\":\"click\",\"element_id\":\"r3\"}\n```\nVoilà !";
        let plan = plan_from_model_output(raw, &snap()).unwrap();
        assert!(matches!(&plan[0].action, Action::Click { ref_id } if ref_id == "r3"));
    }

    #[test]
    fn missing_required_field_errors() {
        let res = plan_from_model_output(r#"{"action":"type","element_id":"r2"}"#, &snap());
        assert!(matches!(res, Err(SlmError::Backend(_))));
    }
}
