//! Helpers for the offline pruning + planning evaluation harness.

use elys_core::dom::{AxNode, PageSnapshot};

pub use elys_core::prune::prune_html;

/// Quantitative summary of a pruned snapshot — how aggressively did we cut?
#[derive(Debug, Clone, Copy)]
pub struct PruneStats {
    pub total_nodes: usize,
    pub interactive_nodes: usize,
    pub max_depth: usize,
}

const INTERACTIVE: &[&str] = &[
    "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio",
    "menuitem", "tab", "option", "switch",
];

pub fn stats(snap: &PageSnapshot) -> PruneStats {
    fn walk(n: &AxNode, depth: usize, s: &mut PruneStats) {
        s.total_nodes += 1;
        s.max_depth = s.max_depth.max(depth);
        if INTERACTIVE.contains(&n.role.as_str()) {
            s.interactive_nodes += 1;
        }
        for c in &n.children {
            walk(c, depth + 1, s);
        }
    }
    let mut s = PruneStats { total_nodes: 0, interactive_nodes: 0, max_depth: 0 };
    walk(&snap.root, 0, &mut s);
    s
}

/// First node whose accessible name matches `name` exactly (case-insensitive).
pub fn find_by_name<'a>(snap: &'a PageSnapshot, name: &str) -> Option<&'a AxNode> {
    snap.flatten()
        .into_iter()
        .find(|n| n.name.as_deref().map(|x| x.eq_ignore_ascii_case(name)).unwrap_or(false))
}

/// True if any node carries this accessible name.
pub fn has_name(snap: &PageSnapshot, name: &str) -> bool {
    find_by_name(snap, name).is_some()
}
