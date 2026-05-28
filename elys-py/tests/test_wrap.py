"""End-to-end: a hallucinating planner is caught and retried; the audit trail
records what actually happened."""

from __future__ import annotations

from pathlib import Path

import pytest

from elys import (
    Action,
    AuditTrail,
    AxNode,
    PageSnapshot,
    UnknownElement,
    reliable,
)


def _snap():
    return PageSnapshot(
        tab_id=1, url="x", title="Pennylane", snapshot_id=1,
        root=AxNode(ref_id="r0", role="main", children=[
            AxNode(ref_id="r2", role="textbox", name="Nom du client"),
            AxNode(ref_id="r3", role="button", name="Créer le client"),
        ]),
    )


def test_hallucinated_id_triggers_retry_then_succeeds(tmp_path: Path):
    calls = {"n": 0}

    def planner(**kwargs):
        calls["n"] += 1
        # First call hallucinates an id that doesn't exist; second call obeys
        # the reminder ELYS appends to the prompt.
        if calls["n"] == 1:
            return '{"action":"click","element_id":"r99"}'
        return '{"action":"click","element_id":"r3"}'

    executed: list[Action] = []
    agent = reliable(
        planner=planner,
        snapshot=_snap,
        executor=lambda a: executed.append(a) or "ok",
        audit=AuditTrail(path=tmp_path / "audit.jsonl"),
    )

    result = agent.act("submit the form")

    assert calls["n"] == 2, "should retry once after the hallucinated id"
    assert result.action.kind == "click"
    assert result.action.ref_id == "r3"
    assert len(executed) == 1, "executor must run only on the validated action"
    assert executed[0].ref_id == "r3"
    assert result.audit_signature is not None


def test_persistent_hallucination_raises(tmp_path: Path):
    """If the model keeps hallucinating past the retry budget, we surface it."""

    def planner(**kwargs):
        return '{"action":"click","element_id":"r404"}'

    executed: list[Action] = []
    agent = reliable(
        planner=planner,
        snapshot=_snap,
        executor=lambda a: executed.append(a),
        audit=AuditTrail(path=tmp_path / "audit.jsonl"),
        retry=2,
    )

    with pytest.raises(UnknownElement):
        agent.act("submit")
    assert executed == [], "executor must never see a hallucinated action"


def test_done_skips_executor_but_still_audits(tmp_path: Path):
    audit = AuditTrail(path=tmp_path / "audit.jsonl")
    executed: list[Action] = []
    agent = reliable(
        planner=lambda **_: '{"action":"done"}',
        snapshot=_snap,
        executor=lambda a: executed.append(a),
        audit=audit,
    )

    result = agent.act("nothing to do")

    assert result.action.kind == "done"
    assert executed == [], "done must not call the executor"
    # One audit entry was still written.
    assert len(audit.entries) == 1
    assert audit.verify(audit.entries[0])


def test_planner_called_with_grammar_kwarg():
    """If a planner accepts ``grammar=``, ELYS supplies the snapshot-specialized one."""

    seen = {}

    def planner(*, system, user, grammar):
        seen["grammar"] = grammar
        return '{"action":"done"}'

    agent = reliable(
        planner=planner,
        snapshot=_snap,
        executor=lambda a: None,
    )
    agent.act("noop")
    g = seen["grammar"]
    # Both real ids must be alternatives in `refid`; no fallback range.
    assert r'"\"r2\""' in g
    assert r'"\"r3\""' in g
    assert "[0-9]+" not in g
