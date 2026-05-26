// ELYS content script: the on-page capteur/effecteur.
//
// - snapshot(): walk the live DOM, keep only interactive / informative nodes,
//   emit a pruned accessibility-style tree with stable ref_ids. The raw DOM is
//   NEVER serialized or sent anywhere; only this pruned view leaves the page,
//   and only to the local brain.
// - execute(action): resolve a ref_id back to its element and perform the
//   click / type / etc., dispatching the events a real user would.
//
// Mirrors elys_core::dom::{AxNode, PageSnapshot} and elys_core::action::Action.

(() => {
  let snapshotCounter = 0;
  // ref_id -> Element, valid only for the latest snapshot.
  let refMap = new Map();
  let currentSnapshotId = 0;

  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox",
    "checkbox", "radio", "menuitem", "tab", "option", "switch",
  ]);

  function roleOf(el) {
    const explicit = el.getAttribute && el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case "a": return el.href ? "link" : "generic";
      case "button": return "button";
      case "select": return "combobox";
      case "textarea": return "textbox";
      case "input": {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "search") return "searchbox";
        if (["button", "submit", "reset"].includes(t)) return "button";
        return "textbox";
      }
      case "h1": case "h2": case "h3": case "h4": return "heading";
      case "nav": return "navigation";
      case "table": return "table";
      case "tr": return "row";
      default: return "generic";
    }
  }

  function accessibleName(el) {
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const ph = el.getAttribute("placeholder");
      if (ph) return ph.trim();
      if (el.labels && el.labels.length) return el.labels[0].textContent.trim();
    }
    const text = (el.innerText || el.textContent || "").trim();
    return text.slice(0, 120);
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // Build a pruned node. Returns null if the subtree carries nothing useful.
  function build(el, depth) {
    if (depth > 40) return null;
    if (!isVisible(el)) return null;

    const role = roleOf(el);
    const interactive = INTERACTIVE_ROLES.has(role);
    const name = accessibleName(el);

    const children = [];
    for (const child of el.children) {
      const node = build(child, depth + 1);
      if (node) children.push(node);
    }

    const informative =
      interactive ||
      role === "heading" ||
      role === "row" ||
      (children.length === 0 && name.length > 0 && name.length < 120);

    if (!informative && children.length === 0) return null;
    // Collapse pure wrappers that only hold a single child.
    if (!informative && children.length === 1) return children[0];

    const refId = "r" + (++snapshotCounter);
    if (interactive) refMap.set(refId, el);

    const node = { ref_id: refId, role };
    // Only carry a name on interactive controls or leaves — container nodes must
    // not inherit their subtree's concatenated text (keeps the SLM prompt lean).
    if (name && (interactive || children.length === 0)) node.name = name;
    if (el.value !== undefined && el.value !== "") node.value = String(el.value);
    if (document.activeElement === el) node.focused = true;
    if (el.disabled) node.disabled = true;
    if (children.length) node.children = children;
    return node;
  }

  function snapshot() {
    snapshotCounter = 0;
    refMap = new Map();
    currentSnapshotId += 1;
    const root = build(document.body, 0) || { ref_id: "r0", role: "main" };
    return {
      tab_id: -1, // filled in by the brain from the tab it asked about
      url: location.href,
      title: document.title,
      snapshot_id: currentSnapshotId,
      root,
    };
  }

  function fire(el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true }));
  }

  function execute(action, snapshotId) {
    if (snapshotId !== currentSnapshotId) {
      return { ok: false, error: "stale snapshot; call read_page again" };
    }
    try {
      switch (action.kind) {
        case "click": {
          const el = refMap.get(action.ref_id);
          if (!el) return { ok: false, error: "ref not found" };
          el.scrollIntoView({ block: "center" });
          el.click();
          return { ok: true };
        }
        case "type": {
          const el = refMap.get(action.ref_id);
          if (!el) return { ok: false, error: "ref not found" };
          el.focus();
          el.value = action.text;
          fire(el, "input");
          fire(el, "change");
          return { ok: true };
        }
        case "select": {
          const el = refMap.get(action.ref_id);
          if (!el) return { ok: false, error: "ref not found" };
          const opt = [...el.options].find((o) => o.text.trim() === action.option);
          if (!opt) return { ok: false, error: "option not found" };
          el.value = opt.value;
          fire(el, "change");
          return { ok: true };
        }
        case "scroll": {
          if (action.ref_id) {
            const el = refMap.get(action.ref_id);
            if (el) el.scrollIntoView({ block: "center" });
          } else {
            window.scrollBy(0, action.dy || 0);
          }
          return { ok: true };
        }
        case "key": {
          const el = document.activeElement || document.body;
          el.dispatchEvent(new KeyboardEvent("keydown", { key: action.key, bubbles: true }));
          el.dispatchEvent(new KeyboardEvent("keyup", { key: action.key, bubbles: true }));
          return { ok: true };
        }
        case "navigate": {
          // Same-origin guard: refuse cross-origin navigation from a page action.
          const target = new URL(action.url, location.href);
          if (target.origin !== location.origin) {
            return { ok: false, error: "cross-origin navigation refused" };
          }
          location.assign(target.href);
          return { ok: true };
        }
        default:
          return { ok: false, error: "unknown action kind: " + action.kind };
      }
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  // ── DOM capture for the offline eval harness ──────────────────────────
  //
  // Grabs the *raw* (un-pruned) HTML so elys-eval can replay the real chaos of
  // a SaaS page. Light anonymization masks obvious sensitive numbers before the
  // file ever touches disk.

  function anonymize(html) {
    return (
      html
        // IBAN: FR76 3000 ... → masked
        .replace(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]){10,30}\b/g, "***IBAN***")
        // Any run of 9+ digits (optionally grouped by spaces/dashes):
        // covers credit cards (13-19), SIRET (14), SIREN (9), phone numbers.
        .replace(/\d(?:[ \-]?\d){8,}/g, "***")
    );
  }

  function dumpDom() {
    try {
      const doctype = "<!doctype html>\n";
      const raw = doctype + document.documentElement.outerHTML;
      const html = anonymize(raw);

      const host = location.hostname.replace(/[^a-z0-9.-]/gi, "_");
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const stamp =
        now.getFullYear() +
        pad(now.getMonth() + 1) +
        pad(now.getDate()) +
        "-" +
        pad(now.getHours()) +
        pad(now.getMinutes()) +
        pad(now.getSeconds());
      const filename = `elys-dump-${host}-${stamp}.html`;

      const blob = new Blob([html], { type: "text/html" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);

      return { ok: true, filename, bytes: blob.size };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "snapshot") {
      sendResponse(snapshot());
    } else if (msg.type === "execute") {
      sendResponse(execute(msg.action, msg.snapshot_id));
    } else if (msg.type === "dump") {
      sendResponse(dumpDom());
    }
    return true; // keep the channel open for the async response
  });
})();
