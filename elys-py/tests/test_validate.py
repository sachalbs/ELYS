"""Defensive parsing of model output."""

from __future__ import annotations

import pytest

from elys import (
    Action,
    AxNode,
    InvalidJson,
    MissingField,
    NoJsonFound,
    PageSnapshot,
    UnknownAction,
    UnknownElement,
    parse_model_output,
)


def _snap():
    return PageSnapshot(
        tab_id=1, url="x", title="x", snapshot_id=1,
        root=AxNode(
            ref_id="r0",
            role="main",
            children=[
                AxNode(ref_id="r2", role="textbox", name="Nom du client"),
                AxNode(ref_id="r3", role="button", name="Créer le client"),
            ],
        ),
    )


def test_parses_pure_json_click():
    action = parse_model_output('{"action":"click","element_id":"r3"}', _snap())
    assert action == Action(kind="click", ref_id="r3")


def test_parses_type_with_text():
    action = parse_model_output(
        '{"action":"type","element_id":"r2","text":"Dupont SARL"}', _snap()
    )
    assert action.kind == "type"
    assert action.ref_id == "r2"
    assert action.text == "Dupont SARL"


def test_done_has_no_target():
    action = parse_model_output('{"action":"done"}', _snap())
    assert action.kind == "done"
    assert action.ref_id is None


def test_rejects_hallucinated_element_id():
    """Layer-3 guard: r99 is not on the page."""
    with pytest.raises(UnknownElement):
        parse_model_output('{"action":"click","element_id":"r99"}', _snap())


def test_tolerates_prose_and_fences_as_safety_net():
    raw = 'Voici le JSON :\n```json\n{"action":"click","element_id":"r3"}\n```\nVoilà !'
    action = parse_model_output(raw, _snap())
    assert action.kind == "click"
    assert action.ref_id == "r3"


def test_missing_required_field_errors():
    with pytest.raises(MissingField):
        parse_model_output('{"action":"type","element_id":"r2"}', _snap())


def test_unknown_action_errors():
    with pytest.raises(UnknownAction):
        parse_model_output('{"action":"explode"}', _snap())


def test_no_json_at_all_errors():
    with pytest.raises(NoJsonFound):
        parse_model_output("just some prose, no braces here", _snap())


def test_malformed_json_errors():
    with pytest.raises(InvalidJson):
        parse_model_output('{"action": "click", element_id: r3}', _snap())
