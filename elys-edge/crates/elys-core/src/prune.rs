//! Static HTML → pruned accessibility tree.
//!
//! This is the **offline mirror** of the production pruning that
//! `extension/content.js` performs against the live DOM. It exists so we can
//! replay a captured DOM dump headlessly and measure pruning quality + SLM
//! planning without a browser — the workflow for killing HYPOTHESIS #1.
//!
//! Differences from the live pruner (unavoidable for static HTML):
//!   * visibility is approximated from attributes/inline-style/`hidden` class
//!     instead of computed layout (`getBoundingClientRect`).
//!
//! INVARIANT: the role mapping, interactive set, name resolution and collapse
//! rules MUST stay in sync with `content.js`. The fixture test guards the
//! observable behavior.

use crate::dom::{AxNode, PageSnapshot};
use scraper::{ElementRef, Html};

const INTERACTIVE_ROLES: &[&str] = &[
    "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio",
    "menuitem", "tab", "option", "switch",
];

/// Tags whose subtrees carry no accessible value.
const SKIP_TAGS: &[&str] = &[
    "script", "style", "svg", "path", "noscript", "head", "meta", "link", "template",
];

/// Prune a raw HTML document into a [`PageSnapshot`].
pub fn prune_html(html: &str, tab_id: i64, url: &str, snapshot_id: u64) -> PageSnapshot {
    let doc = Html::parse_document(html);
    let mut counter = 0u64;

    let title = doc
        .select(&scraper::Selector::parse("title").unwrap())
        .next()
        .map(|t| t.text().collect::<String>().trim().to_string())
        .unwrap_or_default();

    let body = doc
        .select(&scraper::Selector::parse("body").unwrap())
        .next();

    let root = body
        .and_then(|b| build(b, 0, &mut counter))
        .unwrap_or(AxNode {
            ref_id: "r0".into(),
            role: "main".into(),
            name: None,
            value: None,
            focused: false,
            disabled: false,
            children: vec![],
        });

    PageSnapshot { tab_id, url: url.to_string(), title, snapshot_id, root }
}

fn build(el: ElementRef, depth: usize, counter: &mut u64) -> Option<AxNode> {
    if depth > 60 {
        return None;
    }
    let tag = el.value().name();
    if SKIP_TAGS.contains(&tag) || is_hidden(el) {
        return None;
    }

    let role = role_of(el);
    let interactive = INTERACTIVE_ROLES.contains(&role.as_str());
    let name = accessible_name(el);

    let mut children = Vec::new();
    for child in el.child_elements() {
        if let Some(node) = build(child, depth + 1, counter) {
            children.push(node);
        }
    }

    let informative = interactive
        || role == "heading"
        || role == "row"
        || (children.is_empty() && !name.is_empty() && name.len() < 120);

    if !informative && children.is_empty() {
        return None;
    }
    // Collapse pure wrappers that hold a single child.
    if !informative && children.len() == 1 {
        return children.into_iter().next();
    }

    *counter += 1;
    let ref_id = format!("r{counter}");
    let value = el.value().attr("value").map(|v| v.to_string()).filter(|v| !v.is_empty());

    // Only carry a name on interactive controls or leaves. Container nodes must
    // not inherit the concatenated text of their subtree — that bloats the SLM
    // prompt with duplicated noise.
    let store_name = !name.is_empty() && (interactive || children.is_empty());

    Some(AxNode {
        ref_id,
        role,
        name: if store_name { Some(name) } else { None },
        value,
        focused: false,
        disabled: el.value().attr("disabled").is_some(),
        children,
    })
}

fn is_hidden(el: ElementRef) -> bool {
    let e = el.value();
    if e.attr("hidden").is_some() {
        return true;
    }
    if e.attr("aria-hidden") == Some("true") {
        return true;
    }
    if let Some(style) = e.attr("style") {
        let s = style.replace(' ', "").to_lowercase();
        if s.contains("display:none") || s.contains("visibility:hidden") || s.contains("opacity:0") {
            return true;
        }
    }
    if let Some(class) = e.attr("class") {
        // Tailwind `hidden` => display:none.
        if class.split_whitespace().any(|c| c == "hidden") {
            return true;
        }
    }
    false
}

fn role_of(el: ElementRef) -> String {
    let e = el.value();
    if let Some(explicit) = e.attr("role") {
        return explicit.to_string();
    }
    match e.name() {
        "a" => if e.attr("href").is_some() { "link" } else { "generic" },
        "button" => "button",
        "select" => "combobox",
        "textarea" => "textbox",
        "input" => match e.attr("type").unwrap_or("text").to_lowercase().as_str() {
            "checkbox" => "checkbox",
            "radio" => "radio",
            "search" => "searchbox",
            "button" | "submit" | "reset" => "button",
            "hidden" => "generic",
            _ => "textbox",
        },
        "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => "heading",
        "nav" => "navigation",
        "table" => "table",
        "tr" => "row",
        "option" => "option",
        _ => "generic",
    }
    .to_string()
}

fn accessible_name(el: ElementRef) -> String {
    let e = el.value();
    if let Some(aria) = e.attr("aria-label") {
        return aria.trim().to_string();
    }
    if matches!(e.name(), "input" | "textarea" | "select") {
        if let Some(ph) = e.attr("placeholder") {
            return ph.trim().to_string();
        }
        // For submit/button inputs the value is the label.
        if e.name() == "input" {
            if let Some(v) = e.attr("value") {
                return v.trim().to_string();
            }
        }
        return String::new();
    }
    let text: String = el.text().collect::<String>();
    let trimmed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    trimmed.chars().take(120).collect()
}
