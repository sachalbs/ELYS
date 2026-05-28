"""ELYS — Reliable web agents.

Your AI agent is wrong some of the time. ELYS makes it impossible.

Three layers of anti-hallucination, every action signed and replayable:

    from elys import reliable, AuditTrail, prune_html

    agent = reliable(
        planner=my_llm_planner,
        snapshot=lambda: prune_html(driver.page_source),
        executor=lambda a: driver.run(a),
        audit=AuditTrail.from_env(),
    )
    agent.act("create a client named Dupont")

See README.md for the full story.
"""

from .audit import AuditEntry, AuditTrail, snapshot_hash
from .dom import AxNode, INTERACTIVE_ROLES, PageSnapshot, prune_html
from .grammar import (
    GBNF_GRAMMAR,
    SYSTEM_PROMPT,
    grammar_for_snapshot,
    render_page,
    user_prompt,
)
from .validate import (
    Action,
    InvalidJson,
    MissingField,
    NoJsonFound,
    ParseError,
    UnknownAction,
    UnknownElement,
    parse_model_output,
)
from .wrap import ReliableAgent, StepResult, reliable

__version__ = "0.1.0"

__all__ = [
    "Action",
    "AuditEntry",
    "AuditTrail",
    "AxNode",
    "GBNF_GRAMMAR",
    "INTERACTIVE_ROLES",
    "InvalidJson",
    "MissingField",
    "NoJsonFound",
    "PageSnapshot",
    "ParseError",
    "ReliableAgent",
    "StepResult",
    "SYSTEM_PROMPT",
    "UnknownAction",
    "UnknownElement",
    "grammar_for_snapshot",
    "parse_model_output",
    "prune_html",
    "reliable",
    "render_page",
    "snapshot_hash",
    "user_prompt",
    "__version__",
]
