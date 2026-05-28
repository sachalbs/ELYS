"""The make-or-break test: a noisy SaaS dump must prune down to a tree where the
real form is cleanly extractable, the hidden decoys are gone, and the work
stays well under the budget."""

from __future__ import annotations

import time
from pathlib import Path

from elys import prune_html

FIXTURE = (Path(__file__).parent / "fixtures" / "pennylane_dom_dump.html").read_text(encoding="utf-8")


def _snap():
    return prune_html(FIXTURE, tab_id=1, url="https://app.pennylane.com/clients", snapshot_id=1)


def _names(snap):
    return {n.name for n in snap.flatten() if n.name}


def _by_role_name(snap, role, name):
    for n in snap.flatten():
        if n.role == role and n.name == name:
            return n
    return None


def test_extracts_the_real_form():
    snap = _snap()
    names = _names(snap)
    for required in ("Nom du client", "E-mail du client", "SIREN", "Pays", "Créer le client"):
        assert required in names, f"missing {required!r} in pruned tree"
    assert _by_role_name(snap, "combobox", "Pays"), "country select must remain a combobox"


def test_drops_hidden_decoys():
    snap = _snap()
    names = _names(snap)
    # display:none modal
    assert "Confirmation de suppression" not in names, "leaked hidden modal field"
    assert "Supprimer le compte" not in names, "leaked destructive hidden button"
    # Tailwind `hidden` block
    assert "Importer le relevé" not in names, "leaked hidden import form"


def test_pruning_is_aggressive():
    snap = _snap()
    total = sum(1 for _ in snap.flatten())
    interactive = sum(
        1 for n in snap.flatten()
        if n.role in {"button", "link", "textbox", "searchbox", "combobox", "option"}
    )
    # Raw dump is hundreds of nodes of div soup.
    assert total < 60, f"tree too large: {total} nodes"
    assert interactive < 25, f"too many interactive nodes: {interactive}"


def test_container_nodes_carry_no_name():
    """Containers must not inherit the concatenated text of their subtree."""
    snap = _snap()
    for n in snap.flatten():
        if n.children and n.role not in {"button", "link", "textbox", "searchbox",
                                          "combobox", "option", "heading"}:
            assert n.name is None, f"container {n.role}#{n.ref_id} leaked subtree text"


def test_pruning_under_budget():
    """Budget: prune+enumerate must fit comfortably under 100 ms."""
    t = time.perf_counter()
    snap = prune_html(FIXTURE)
    _ = list(snap.flatten())
    elapsed = (time.perf_counter() - t) * 1000
    assert elapsed < 100, f"pruning took {elapsed:.1f} ms, budget is 100 ms"
