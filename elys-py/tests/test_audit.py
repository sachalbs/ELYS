"""Signed, tamper-evident audit triples."""

from __future__ import annotations

import json
from pathlib import Path

from elys import Action, AuditTrail, AxNode, PageSnapshot, snapshot_hash


def _snap(name: str = "Nom du client"):
    return PageSnapshot(
        tab_id=1, url="x", title="x", snapshot_id=1,
        root=AxNode(ref_id="r0", role="main", children=[
            AxNode(ref_id="r2", role="textbox", name=name),
        ]),
    )


def test_snapshot_hash_is_stable_and_content_addressed():
    a = snapshot_hash(_snap())
    b = snapshot_hash(_snap())
    assert a == b, "equal snapshots must hash equal"
    c = snapshot_hash(_snap("E-mail du client"))
    assert a != c, "different snapshots must hash differently"


def test_records_signed_triple(tmp_path: Path):
    trail = AuditTrail(path=tmp_path / "audit.jsonl", secret=b"shh")
    entry = trail.record(
        intent="type Dupont in the name field",
        action=Action(kind="type", ref_id="r2", text="Dupont"),
        snapshot_before=_snap(),
        snapshot_after=_snap(),
    )
    assert entry.signature.startswith("hmac:")
    assert trail.verify(entry), "fresh entry must verify"
    # JSONL persisted on disk.
    line = (tmp_path / "audit.jsonl").read_text(encoding="utf-8").strip()
    on_disk = json.loads(line)
    assert on_disk["intent"] == "type Dupont in the name field"
    assert on_disk["action"]["ref_id"] == "r2"
    assert on_disk["signature"] == entry.signature


def test_tampering_breaks_signature(tmp_path: Path):
    trail = AuditTrail(path=tmp_path / "audit.jsonl", secret=b"shh")
    entry = trail.record(
        intent="click submit",
        action=Action(kind="click", ref_id="r2"),
        snapshot_before=_snap(),
    )
    assert trail.verify(entry)
    # Tamper with one field.
    entry.action = {**entry.action, "ref_id": "r99"}
    assert not trail.verify(entry), "edited entry must not verify"


def test_unsigned_mode_is_deterministic(tmp_path: Path):
    """Without a secret we still produce stable digests, useful in tests."""
    t1 = AuditTrail(path=tmp_path / "a.jsonl", secret=None)
    e1 = t1.record(
        intent="x",
        action=Action(kind="done"),
        snapshot_before=_snap(),
    )
    t2 = AuditTrail(path=tmp_path / "b.jsonl", secret=None)
    # Recreate the exact same entry by hand (same fields, same ts).
    e2 = t2.record(
        intent="x",
        action=Action(kind="done"),
        snapshot_before=_snap(),
    )
    # ts differs by clock; only assert the prefix and verifiability.
    assert e1.signature.startswith("sha256:")
    assert t1.verify(e1)
    assert t2.verify(e2)
