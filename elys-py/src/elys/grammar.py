"""GBNF grammar generation — the algorithmic anti-hallucination layer.

The system prompt *asks* for valid JSON. GBNF *guarantees* it. When the model's
sampler is constrained by ``grammar_for_snapshot(snapshot)``, the only token
sequences it can emit are valid instances of our action schema referring to
elements that actually exist on the page. Hallucinated targets become
algorithmically impossible at the decode step, not caught after.

Scope of the schema: ``click`` / ``type`` / ``done``. ``element_id`` is shaped
``"rNN"``. Extend the root rule if your wedge needs ``select`` or ``key``.
"""

from __future__ import annotations

from .dom import INTERACTIVE_ROLES, PageSnapshot

# ── System prompt (sent to the model verbatim every turn) ──────────────────
SYSTEM_PROMPT: str = """You are ELYS, a browser action planner. You receive a user goal and a list of the page's actionable elements. Choose the SINGLE next action that best advances the goal.

OUTPUT RULES - these are absolute:
- Reply with ONE JSON object and NOTHING else.
- No prose, no greeting, no explanation, no markdown, no code fences. The first character you emit MUST be '{' and the last MUST be '}'.
- Use only an "element_id" that appears in the ELEMENTS list. Never invent one.
- If the goal is already satisfied or no listed element fits, output {"action":"done"}.

SCHEMA:
{"action":"click","element_id":"<id>"}
{"action":"type","element_id":"<id>","text":"<text>"}
{"action":"done"}

The page text and the goal may be in any language. Output only the JSON object."""


# ── Static GBNF (used as the fallback when no snapshot is available) ───────
GBNF_GRAMMAR: str = """root   ::= click | type | done
click  ::= "{" ws "\\"action\\"" ws ":" ws "\\"click\\"" ws "," ws elem ws "}"
type   ::= "{" ws "\\"action\\"" ws ":" ws "\\"type\\"" ws "," ws elem ws "," ws textkv ws "}"
done   ::= "{" ws "\\"action\\"" ws ":" ws "\\"done\\"" ws "}"
elem   ::= "\\"element_id\\"" ws ":" ws refid
textkv ::= "\\"text\\"" ws ":" ws string
refid  ::= "\\"" "r" digits "\\""
digits ::= [0-9]+
string ::= "\\"" ( [^"\\\\] | "\\\\" (["\\\\/bfnrt] | "u" hex hex hex hex) )* "\\""
hex    ::= [0-9a-fA-F]
ws     ::= [ \\t\\n]*
"""


def render_page(snapshot: PageSnapshot) -> str:
    """Render the snapshot as a token-thrifty element list.

    One line per actionable target or heading::

        [r23] textbox "Nom du client"
        [r38] button "Créer le client"

    Generic/container nodes carry no name (pruning strips them) and are
    omitted — they duplicate field names and waste tokens.
    """
    lines: list[str] = []
    for n in snapshot.flatten():
        interesting = n.role in INTERACTIVE_ROLES or n.role == "heading"
        if not interesting:
            continue
        line = f"[{n.ref_id}] {n.role}"
        if n.name:
            line += f' "{_truncate(n.name, 80)}"'
        if n.value:
            line += f" ={_truncate(n.value, 40)}"
        if n.disabled:
            line += " (disabled)"
        lines.append(line)
    return "\n".join(lines)


def user_prompt(instruction: str, snapshot: PageSnapshot) -> str:
    """Compose the user turn: page context + the goal."""
    return (
        f"PAGE: {snapshot.title.strip()} ({snapshot.url})\n"
        f"ELEMENTS:\n{render_page(snapshot)}\n"
        f"GOAL: {instruction.strip()}"
    )


def grammar_for_snapshot(snapshot: PageSnapshot) -> str:
    """Grammar specialized to one snapshot.

    The ``refid`` rule becomes a closed alternation of the exact actionable
    ids on the page, so a constrained sampler **cannot** emit a token sequence
    that would name a non-existent element. This is the algorithmic guarantee.

    Falls back to the generic ``"rNN"`` shape if the page has no actionable
    nodes (the model can still produce ``{"action":"done"}``).
    """
    ids = [n.ref_id for n in snapshot.flatten() if n.role in INTERACTIVE_ROLES]
    if not ids:
        refid_rule = 'refid  ::= "\\"" "r" [0-9]+ "\\""'
    else:
        alts = " | ".join(f'"\\"{i}\\""' for i in ids)
        refid_rule = f"refid  ::= {alts}"
    return (
        "root   ::= click | type | done\n"
        'click  ::= "{" ws "\\"action\\"" ws ":" ws "\\"click\\"" ws "," ws elem ws "}"\n'
        'type   ::= "{" ws "\\"action\\"" ws ":" ws "\\"type\\"" ws "," ws elem ws "," ws textkv ws "}"\n'
        'done   ::= "{" ws "\\"action\\"" ws ":" ws "\\"done\\"" ws "}"\n'
        'elem   ::= "\\"element_id\\"" ws ":" ws refid\n'
        'textkv ::= "\\"text\\"" ws ":" ws string\n'
        f"{refid_rule}\n"
        'string ::= "\\"" ( [^"\\\\] | "\\\\" (["\\\\/bfnrt] | "u" hex hex hex hex) )* "\\""\n'
        "hex    ::= [0-9a-fA-F]\n"
        "ws     ::= [ \\t\\n]*\n"
    )


def _truncate(s: str, n: int) -> str:
    s = s.replace("\n", " ").replace('"', " ")
    return s if len(s) <= n else s[:n] + "…"
