//! The make-or-break test: a noisy Pennylane-like DOM dump must prune down to
//! a minimal accessibility tree where the real "Créer un client" form is
//! cleanly extractable, the hidden decoys are gone, and the heuristic SLM can
//! locate the right elements — all in well under 100 ms.

use std::time::Instant;

use elys_core::action::Action;
use elys_core::slm::{HeuristicSlm, Slm};
use elys_eval::{has_name, prune_html, stats};

const DUMP: &str = include_str!("../../../tests/fixtures/pennylane_dom_dump.html");

fn snapshot() -> elys_core::dom::PageSnapshot {
    prune_html(DUMP, 1, "https://app.pennylane.com/clients", 1)
}

#[test]
fn prunes_under_100ms_including_planning() {
    let t = Instant::now();
    let snap = prune_html(DUMP, 1, "https://app.pennylane.com/clients", 1);
    let slm = HeuristicSlm::new();
    let _ = slm.plan("saisis \"Dupont SARL\" dans le nom du client", &snap);
    let elapsed = t.elapsed();
    assert!(
        elapsed.as_millis() < 100,
        "prune+plan took {:?}, budget is 100ms",
        elapsed
    );
}

#[test]
fn extracts_the_real_form() {
    let snap = snapshot();
    // The visible form fields survive pruning.
    assert!(has_name(&snap, "Nom du client"), "missing name field");
    assert!(has_name(&snap, "E-mail du client"), "missing email field");
    assert!(has_name(&snap, "SIREN"), "missing siren field");
    assert!(has_name(&snap, "Pays"), "missing country select");
    assert!(has_name(&snap, "Créer le client"), "missing submit button");

    // The country control kept its combobox role. (A <label>Pays</label> also
    // carries the name "Pays" as a generic node, so match on role + name.)
    let combobox = snap
        .flatten()
        .into_iter()
        .find(|n| n.role == "combobox" && n.name.as_deref() == Some("Pays"));
    assert!(combobox.is_some(), "country select did not survive as a combobox");
}

#[test]
fn drops_hidden_decoys() {
    let snap = snapshot();
    // display:none modal must be gone, including its dangerous button.
    assert!(!has_name(&snap, "Confirmation de suppression"), "leaked hidden modal input");
    assert!(!has_name(&snap, "Supprimer le compte"), "leaked destructive button");
    // Tailwind `hidden` block must be gone.
    assert!(!has_name(&snap, "Importer le relevé"), "leaked hidden import form");
}

#[test]
fn pruning_is_aggressive() {
    let snap = snapshot();
    let s = stats(&snap);
    // The raw dump is hundreds of nodes of div soup; the pruned tree must be
    // small. These bounds are the regression guard a real SLM prompt relies on.
    assert!(s.total_nodes < 60, "tree too large: {} nodes", s.total_nodes);
    assert!(
        s.interactive_nodes < 25,
        "too many interactive nodes: {}",
        s.interactive_nodes
    );
}

#[test]
fn heuristic_types_into_the_name_field() {
    let snap = snapshot();
    let plan = HeuristicSlm::new()
        .plan("saisis \"Dupont SARL\" dans le nom du client", &snap)
        .expect("should find the name field");
    let step = &plan[0];
    match &step.action {
        Action::Type { ref_id, text } => {
            assert_eq!(text, "Dupont SARL");
            let node = snap.find(ref_id).expect("ref must resolve");
            assert_eq!(node.name.as_deref(), Some("Nom du client"));
        }
        other => panic!("expected a Type action, got {other:?}"),
    }
}

#[test]
fn heuristic_clicks_the_submit_button() {
    let snap = snapshot();
    let plan = HeuristicSlm::new()
        .plan("clique sur créer le client", &snap)
        .expect("should find the submit button");
    match &plan[0].action {
        Action::Click { ref_id } => {
            let node = snap.find(ref_id).expect("ref must resolve");
            assert_eq!(node.name.as_deref(), Some("Créer le client"));
        }
        other => panic!("expected a Click action, got {other:?}"),
    }
}
