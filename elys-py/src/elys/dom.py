"""Pruned accessibility-tree representation + static HTML pruner.

The pruner walks a raw HTML document and produces a compact, accessibility-style
tree: only interactive controls + headings, every node addressed by a stable
``ref_id``, and visibility approximated from attributes (``hidden``,
``aria-hidden``, ``display:none``, Tailwind ``hidden`` class) since static
parsing has no layout. Container nodes never inherit their subtree's
concatenated text — names live on leaves/controls only, so the resulting tree
is dense enough to fit in a small LLM context.

This is the offline mirror of the live-DOM pruner that an in-page script would
run. Keep them behaviorally identical: the regression suite guards observable
behavior so a divergence shows up as a failing test.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Iterator, Optional

INTERACTIVE_ROLES: frozenset[str] = frozenset({
    "button", "link", "textbox", "searchbox", "combobox", "checkbox",
    "radio", "menuitem", "tab", "option", "switch",
})

# Tags whose subtree carries no accessible value.
_SKIP_TAGS: frozenset[str] = frozenset({
    "script", "style", "svg", "path", "noscript", "head", "meta", "link",
    "template",
})

# Void elements (HTML5) — never have children.
_VOID_TAGS: frozenset[str] = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link",
    "meta", "param", "source", "track", "wbr",
})


@dataclass
class AxNode:
    """A single node in the pruned accessibility tree.

    ``ref_id`` is the stable handle the model must echo back when picking a
    target. The grammar generator restricts the model's output to these.
    """

    ref_id: str
    role: str
    name: Optional[str] = None
    value: Optional[str] = None
    disabled: bool = False
    children: list["AxNode"] = field(default_factory=list)

    def flatten(self) -> Iterator["AxNode"]:
        """Depth-first iteration, root included."""
        yield self
        for c in self.children:
            yield from c.flatten()

    def find(self, ref_id: str) -> Optional["AxNode"]:
        """Look up a descendant by ``ref_id`` (or self)."""
        for n in self.flatten():
            if n.ref_id == ref_id:
                return n
        return None


@dataclass
class PageSnapshot:
    """A pruned snapshot of one page at one instant."""

    tab_id: int
    url: str
    title: str
    snapshot_id: int
    root: AxNode

    def find(self, ref_id: str) -> Optional[AxNode]:
        return self.root.find(ref_id)

    def flatten(self) -> Iterator[AxNode]:
        return self.root.flatten()


# ─── Pruning ────────────────────────────────────────────────────────────────


@dataclass
class _RawNode:
    """Intermediate DOM node built by the SAX parser; pruning collapses these."""

    tag: str
    attrs: dict[str, str]
    children: list["_RawNode"] = field(default_factory=list)
    text_chunks: list[str] = field(default_factory=list)

    def text(self) -> str:
        """Concatenated descendant text, normalized whitespace."""
        out: list[str] = list(self.text_chunks)
        for c in self.children:
            out.append(c.text())
        return " ".join(s.strip() for s in out if s.strip())


class _TreeBuilder(HTMLParser):
    """Build a ``_RawNode`` tree from raw HTML using only stdlib."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _RawNode(tag="#document", attrs={})
        self._stack: list[_RawNode] = [self.root]

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        node = _RawNode(tag=tag, attrs={k: (v or "") for k, v in attrs})
        self._stack[-1].children.append(node)
        if tag not in _VOID_TAGS:
            self._stack.append(node)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, Optional[str]]]) -> None:
        node = _RawNode(tag=tag, attrs={k: (v or "") for k, v in attrs})
        self._stack[-1].children.append(node)

    def handle_endtag(self, tag: str) -> None:
        # Pop until we find a matching open tag; tolerate sloppy HTML.
        for i in range(len(self._stack) - 1, 0, -1):
            if self._stack[i].tag == tag:
                del self._stack[i:]
                return

    def handle_data(self, data: str) -> None:
        if data.strip():
            self._stack[-1].text_chunks.append(data)


def _is_hidden(node: _RawNode) -> bool:
    a = node.attrs
    if "hidden" in a:
        return True
    if a.get("aria-hidden") == "true":
        return True
    style = a.get("style", "")
    if style:
        s = style.replace(" ", "").lower()
        if "display:none" in s or "visibility:hidden" in s or "opacity:0" in s:
            return True
    cls = a.get("class", "")
    if cls and "hidden" in cls.split():
        # Tailwind `hidden` = display:none.
        return True
    return False


def _role_of(node: _RawNode) -> str:
    a = node.attrs
    explicit = a.get("role")
    if explicit:
        return explicit
    tag = node.tag
    if tag == "a":
        return "link" if a.get("href") else "generic"
    if tag == "button":
        return "button"
    if tag == "select":
        return "combobox"
    if tag == "textarea":
        return "textbox"
    if tag == "input":
        t = (a.get("type") or "text").lower()
        return {
            "checkbox": "checkbox",
            "radio": "radio",
            "search": "searchbox",
            "button": "button",
            "submit": "button",
            "reset": "button",
            "hidden": "generic",
        }.get(t, "textbox")
    if tag in {"h1", "h2", "h3", "h4", "h5", "h6"}:
        return "heading"
    if tag == "nav":
        return "navigation"
    if tag == "table":
        return "table"
    if tag == "tr":
        return "row"
    if tag == "option":
        return "option"
    return "generic"


def _accessible_name(node: _RawNode) -> str:
    a = node.attrs
    aria = a.get("aria-label")
    if aria:
        return aria.strip()
    if node.tag in {"input", "textarea", "select"}:
        ph = a.get("placeholder")
        if ph:
            return ph.strip()
        if node.tag == "input":
            v = a.get("value")
            if v:
                return v.strip()
        return ""
    return node.text()[:120]


def _build(raw: _RawNode, depth: int, counter: list[int]) -> Optional[AxNode]:
    if depth > 60:
        return None
    if raw.tag in _SKIP_TAGS or _is_hidden(raw):
        return None

    role = _role_of(raw)
    interactive = role in INTERACTIVE_ROLES
    name = _accessible_name(raw)

    children: list[AxNode] = []
    for child in raw.children:
        node = _build(child, depth + 1, counter)
        if node is not None:
            children.append(node)

    informative = (
        interactive
        or role == "heading"
        or role == "row"
        or (not children and bool(name) and len(name) < 120)
    )
    if not informative and not children:
        return None
    # Collapse pure wrappers that hold a single child.
    if not informative and len(children) == 1:
        return children[0]

    counter[0] += 1
    ref_id = f"r{counter[0]}"
    # Only carry a name on interactive controls or leaves; containers must not
    # inherit the concatenated text of their subtree (keeps the SLM prompt lean).
    store_name = bool(name) and (interactive or not children)

    value = raw.attrs.get("value") or None
    if value == "":
        value = None

    return AxNode(
        ref_id=ref_id,
        role=role,
        name=name if store_name else None,
        value=value,
        disabled="disabled" in raw.attrs,
        children=children,
    )


def prune_html(html: str, *, tab_id: int = 0, url: str = "", snapshot_id: int = 0) -> PageSnapshot:
    """Parse a raw HTML document and return its pruned accessibility tree.

    >>> snap = prune_html('<button aria-label="Go">x</button>')
    >>> [n.role for n in snap.flatten() if n.role == "button"]
    ['button']
    """
    builder = _TreeBuilder()
    builder.feed(html)

    # Title (best effort)
    title = ""
    for n in _walk(builder.root):
        if n.tag == "title":
            title = n.text()
            break

    # Find <body>, fall back to the document root.
    body: Optional[_RawNode] = None
    for n in _walk(builder.root):
        if n.tag == "body":
            body = n
            break
    body = body or builder.root

    counter = [0]
    root = _build(body, 0, counter) or AxNode(ref_id="r0", role="main")
    return PageSnapshot(tab_id=tab_id, url=url, title=title, snapshot_id=snapshot_id, root=root)


def _walk(node: _RawNode) -> Iterator[_RawNode]:
    yield node
    for c in node.children:
        yield from _walk(c)
