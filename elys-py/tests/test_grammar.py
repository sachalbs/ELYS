"""GBNF generation and prompt rendering."""

from __future__ import annotations

from elys import (
    AxNode,
    GBNF_GRAMMAR,
    PageSnapshot,
    grammar_for_snapshot,
    render_page,
)


def _snap():
    return PageSnapshot(
        tab_id=1,
        url="https://app.pennylane.com/clients",
        title="Pennylane — Clients",
        snapshot_id=1,
        root=AxNode(
            ref_id="r0",
            role="main",
            children=[
                AxNode(ref_id="r1", role="heading", name="Créer un client"),
                AxNode(ref_id="r2", role="textbox", name="Nom du client"),
                AxNode(ref_id="r3", role="button", name="Créer le client"),
            ],
        ),
    )


def test_render_page_lists_actionables_only():
    p = render_page(_snap())
    assert '[r2] textbox "Nom du client"' in p
    assert '[r3] button "Créer le client"' in p
    # Root is generic / unnamed -> not in the rendered list.
    assert "[r0]" not in p


def test_static_grammar_has_core_rules():
    for rule in ("root", "click", "type", "done", "refid", "string", "ws"):
        assert rule in GBNF_GRAMMAR, f"static grammar missing rule {rule!r}"


def test_dynamic_grammar_closes_element_ids_to_the_page():
    g = grammar_for_snapshot(_snap())
    # r2 (textbox) and r3 (button) are the only actionable ids -> they MUST
    # appear as the alternation of `refid`.
    assert r'"\"r2\""' in g, g
    assert r'"\"r3\""' in g, g
    # r1 is a heading (non-actionable) -> never a valid target.
    assert r'"\"r1\""' not in g, "heading id leaked as a valid target"
    # No fallback to the generic digit shape when ids exist.
    assert "[0-9]+" not in g
    assert "refid  ::=" in g


def test_dynamic_grammar_falls_back_when_no_targets():
    empty = PageSnapshot(
        tab_id=1, url="x", title="x", snapshot_id=1,
        root=AxNode(ref_id="r0", role="main"),
    )
    g = grammar_for_snapshot(empty)
    assert "[0-9]+" in g, "expected generic refid fallback when no actionables"
