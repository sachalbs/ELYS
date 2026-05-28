"""Defensive parsing of the model's output.

Three layers of anti-hallucination, in order:

1. The system prompt forbids prose / markdown / code fences (instruction).
2. GBNF-constrained decoding (``grammar.grammar_for_snapshot``) makes those
   tokens unreachable at sample time (algorithmic).
3. **This module** — the safety net — parses the raw completion, recovers from
   stray fences if the model disobeys (it will, sometimes), and **re-validates
   every** ``element_id`` against the current snapshot. A hallucinated id is
   never returned to the caller; it surfaces as ``UnknownElement``.

Defense in depth, because in production a single layer is not enough.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Optional, Union

from .dom import PageSnapshot


class ParseError(Exception):
    """Base for all validation failures."""


class NoJsonFound(ParseError):
    """The model's output contained no JSON object at all."""


class InvalidJson(ParseError):
    """Found something that looked like JSON but did not parse."""


class UnknownAction(ParseError):
    """Action verb is not in our schema."""


class MissingField(ParseError):
    """Required field for an action verb is absent."""


class UnknownElement(ParseError):
    """The model referenced an element id that is not on the page.

    Layer-3 catch: even if GBNF was bypassed (no constrained sampler), the
    snapshot lookup refuses to forward a hallucinated target.
    """


@dataclass(frozen=True)
class Action:
    """A validated, snapshot-bound action ready to execute."""

    kind: str  # 'click' | 'type' | 'done'
    ref_id: Optional[str] = None
    text: Optional[str] = None
    rationale: Optional[str] = None


def parse_model_output(raw: str, snapshot: PageSnapshot) -> Action:
    """Parse and validate a raw model completion against ``snapshot``.

    Raises a subclass of :class:`ParseError` on any anomaly. The caller decides
    whether to retry (with a stricter prompt or fewer tokens) or surface the
    failure — in either case nothing reaches the browser without going through
    here.
    """
    payload = _extract_json(raw)
    if payload is None:
        raise NoJsonFound("no JSON object found in model output")
    try:
        obj: dict[str, Any] = json.loads(payload)
    except json.JSONDecodeError as e:
        raise InvalidJson(f"invalid JSON: {e}") from e
    if not isinstance(obj, dict):
        raise InvalidJson("expected a JSON object at the top level")

    kind = str(obj.get("action", "")).lower()
    rationale = obj.get("reason") or obj.get("rationale")

    if kind == "done":
        return Action(kind="done", rationale=rationale)

    if kind == "click":
        rid = _require_ref(obj, snapshot, "click")
        return Action(kind="click", ref_id=rid, rationale=rationale)

    if kind == "type":
        rid = _require_ref(obj, snapshot, "type")
        text = obj.get("text")
        if not isinstance(text, str):
            raise MissingField("action `type` requires string field `text`")
        return Action(kind="type", ref_id=rid, text=text, rationale=rationale)

    raise UnknownAction(f"unknown action: {kind!r}")


def _require_ref(obj: dict[str, Any], snapshot: PageSnapshot, kind: str) -> str:
    ref = obj.get("element_id")
    if not isinstance(ref, str) or not ref:
        raise MissingField(f"action `{kind}` requires string field `element_id`")
    if snapshot.find(ref) is None:
        # Layer-3 guard: the GBNF grammar would prevent this, but if the
        # caller used unconstrained sampling we refuse to forward a click
        # into the void.
        raise UnknownElement(f"element id not present on the page: {ref}")
    return ref


def _extract_json(raw: str) -> Optional[str]:
    """Strip code fences, then take from the first ``{`` to the matching last ``}``.

    The system prompt forbids fences, but we still tolerate them — losing a
    valid action to a stray "```json" line would defeat the whole reliability
    pitch.
    """
    cleaned = raw.replace("```json", "").replace("```", "")
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start < 0 or end <= start:
        return None
    return cleaned[start : end + 1]


# Convenience alias so callers can write `try: parse_model_output(...)` and
# catch `elys.ParseError`.
Result = Union[Action, ParseError]
