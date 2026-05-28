"""Compose a reliable agent from any planner + executor pair.

``reliable()`` is the one-stop entry point used in the README. Give it three
callables — how to get a snapshot, how to plan, how to execute — and you get
back an agent that validates every step against the live page state and emits
a signed audit triple per action.

The pattern is intentionally non-magical. Your existing model and your
existing browser/automation runtime stay yours; ELYS only owns the
reliability + audit perimeter around them.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from .audit import AuditTrail
from .dom import PageSnapshot
from .grammar import SYSTEM_PROMPT, grammar_for_snapshot, user_prompt
from .validate import Action, ParseError, UnknownElement, parse_model_output

# A planner takes the system+user prompt (and optionally the snapshot-bound
# grammar for constrained sampling) and returns the model's raw completion.
Planner = Callable[..., str]
# A snapshot provider returns the current pruned PageSnapshot.
SnapshotProvider = Callable[[], PageSnapshot]
# An executor takes a validated Action and performs it on the live target.
Executor = Callable[[Action], Any]


@dataclass
class StepResult:
    """Outcome of a single ``act`` call."""

    action: Action
    executor_result: Any = None
    audit_signature: Optional[str] = None


@dataclass
class ReliableAgent:
    """The composed agent. Use :func:`reliable` to build one."""

    planner: Planner
    snapshot: SnapshotProvider
    executor: Executor
    audit: AuditTrail = field(default_factory=AuditTrail)
    retry: int = 1
    """How many times to re-prompt after a hallucinated element id."""

    def act(self, instruction: str) -> StepResult:
        """Plan and execute one step toward ``instruction``.

        The model is invoked under three layers of protection: prompt
        instructions, the snapshot-specialized GBNF grammar (if the planner
        accepts a ``grammar=`` kwarg), and post-hoc snapshot validation.
        Hallucinations trigger a bounded retry before raising.
        """
        snap_before = self.snapshot()
        grammar = grammar_for_snapshot(snap_before)
        prompt = user_prompt(instruction, snap_before)

        action = self._plan_with_retries(prompt, grammar, snap_before)

        executor_result = None
        exec_error: Optional[str] = None
        try:
            if action.kind != "done":
                executor_result = self.executor(action)
        except Exception as e:  # pragma: no cover - executor is user code
            exec_error = f"{type(e).__name__}: {e}"
            raise
        finally:
            snap_after = self._safe_snapshot()
            entry = self.audit.record(
                intent=instruction,
                action=action,
                snapshot_before=snap_before,
                snapshot_after=snap_after,
                error=exec_error,
            )
        return StepResult(action=action, executor_result=executor_result, audit_signature=entry.signature)

    # ── Internals ─────────────────────────────────────────────────────────

    def _plan_with_retries(self, prompt: str, grammar: str, snap: PageSnapshot) -> Action:
        attempt = 0
        last_err: Optional[ParseError] = None
        while attempt <= self.retry:
            raw = self._invoke_planner(prompt, grammar)
            try:
                return parse_model_output(raw, snap)
            except UnknownElement as e:
                # Tighten the prompt and try once more.
                last_err = e
                prompt = (
                    prompt
                    + "\n\nREMINDER: only emit an element_id from the ELEMENTS list. "
                    f"Previous answer cited a non-existent id: {e}"
                )
            except ParseError as e:
                last_err = e
                prompt = (
                    prompt
                    + "\n\nREMINDER: emit ONE JSON object matching the SCHEMA. No prose."
                )
            attempt += 1
        assert last_err is not None
        raise last_err

    def _invoke_planner(self, prompt: str, grammar: str) -> str:
        """Call the user-supplied planner.

        Tries the richest signature first (system / user / grammar) and falls
        back to plainer ones so a stock LLM client works without adapters.
        """
        try:
            return self.planner(system=SYSTEM_PROMPT, user=prompt, grammar=grammar)
        except TypeError:
            pass
        try:
            return self.planner(system=SYSTEM_PROMPT, user=prompt)
        except TypeError:
            pass
        return self.planner(prompt)

    def _safe_snapshot(self) -> Optional[PageSnapshot]:
        try:
            return self.snapshot()
        except Exception:  # pragma: no cover - snapshot is user code
            return None


def reliable(
    *,
    planner: Planner,
    snapshot: SnapshotProvider,
    executor: Executor,
    audit: Optional[AuditTrail] = None,
    retry: int = 1,
) -> ReliableAgent:
    """Compose a :class:`ReliableAgent` from your existing pieces.

    Example::

        agent = reliable(
            planner=lambda system, user, grammar: llm.complete(system, user, grammar=grammar),
            snapshot=lambda: prune_html(driver.page_source),
            executor=lambda a: driver.run(a),
            audit=AuditTrail.from_env(),
        )
        agent.act("open the supplier invoices")
    """
    return ReliableAgent(
        planner=planner,
        snapshot=snapshot,
        executor=executor,
        audit=audit or AuditTrail(),
        retry=retry,
    )
