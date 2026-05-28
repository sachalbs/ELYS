"""Cryptographic provenance for every executed action.

Each step is recorded as a **signed triple**::

    {
      snapshot_before_hash : sha256(pruned tree before the action),
      intent              : the user goal as the agent understood it,
      action              : the validated action (kind + ref_id + text),
      snapshot_after_hash : sha256(pruned tree after the action),
      ts                  : ISO-8601 timestamp,
      signature           : HMAC-SHA256 of the canonicalized record
    }

These triples are append-only and tamper-evident: change any field and the
signature stops matching. A regulator, a customer, or the agent's owner can
later replay or audit a workflow byte-for-byte without trusting the runtime
that produced it.

The default trail writes JSONL to a local file (``./elys-audit.jsonl``). Swap
in your own sink (S3, Postgres, ``elys.cloud``) by subclassing :class:`AuditTrail`
and overriding :meth:`_emit`.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Optional

from .dom import PageSnapshot
from .validate import Action


def snapshot_hash(snapshot: PageSnapshot) -> str:
    """Stable, content-addressed hash of a pruned snapshot.

    Uses sorted-keys JSON so semantically equal snapshots hash identically
    regardless of dict iteration order.
    """
    payload = json.dumps(
        _node_to_dict(snapshot.root),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _node_to_dict(node) -> dict:
    out = {"ref_id": node.ref_id, "role": node.role}
    if node.name is not None:
        out["name"] = node.name
    if node.value is not None:
        out["value"] = node.value
    if node.disabled:
        out["disabled"] = True
    if node.children:
        out["children"] = [_node_to_dict(c) for c in node.children]
    return out


@dataclass
class AuditEntry:
    """One signed step. The ``signature`` covers every other field."""

    ts: str
    intent: str
    action: dict
    snapshot_before_hash: str
    snapshot_after_hash: Optional[str] = None
    error: Optional[str] = None
    signature: str = ""


@dataclass
class AuditTrail:
    """Append-only ledger of signed action triples.

    Pass ``secret=None`` to compute deterministic but unsigned digests (useful
    in tests). In production, set ``ELYS_AUDIT_SECRET`` in your environment.
    """

    path: Path = field(default_factory=lambda: Path("./elys-audit.jsonl"))
    secret: Optional[bytes] = None
    entries: list[AuditEntry] = field(default_factory=list)

    @classmethod
    def from_env(cls, path: str = "./elys-audit.jsonl") -> "AuditTrail":
        secret = os.environ.get("ELYS_AUDIT_SECRET")
        return cls(path=Path(path), secret=secret.encode("utf-8") if secret else None)

    def record(
        self,
        *,
        intent: str,
        action: Action,
        snapshot_before: PageSnapshot,
        snapshot_after: Optional[PageSnapshot] = None,
        error: Optional[str] = None,
    ) -> AuditEntry:
        """Sign, append, and return an audit entry for one executed step."""
        entry = AuditEntry(
            ts=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            intent=intent,
            action={
                "kind": action.kind,
                "ref_id": action.ref_id,
                "text": action.text,
            },
            snapshot_before_hash=snapshot_hash(snapshot_before),
            snapshot_after_hash=snapshot_hash(snapshot_after) if snapshot_after else None,
            error=error,
        )
        entry.signature = self._sign(entry)
        self.entries.append(entry)
        self._emit(entry)
        return entry

    def verify(self, entry: AuditEntry) -> bool:
        """Re-sign the entry and check the signature is intact.

        Any field change (action, hashes, timestamp) invalidates the result.
        """
        expected = self._sign(entry)
        return hmac.compare_digest(expected, entry.signature)

    # ── Customization hooks ────────────────────────────────────────────────

    def _emit(self, entry: AuditEntry) -> None:
        """Append the entry to the configured sink. Override for cloud sinks."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(asdict(entry), ensure_ascii=False) + "\n")

    def _sign(self, entry: AuditEntry) -> str:
        canonical = json.dumps(
            {
                "ts": entry.ts,
                "intent": entry.intent,
                "action": entry.action,
                "snapshot_before_hash": entry.snapshot_before_hash,
                "snapshot_after_hash": entry.snapshot_after_hash,
                "error": entry.error,
            },
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        ).encode("utf-8")
        if self.secret is None:
            # Unsigned: deterministic SHA-256 digest. Still tamper-evident
            # against accidental edits; not a security claim.
            return "sha256:" + hashlib.sha256(canonical).hexdigest()
        return "hmac:" + hmac.new(self.secret, canonical, hashlib.sha256).hexdigest()
