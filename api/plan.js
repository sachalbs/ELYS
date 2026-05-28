// ELYS · /api/plan
//
// Real, working serverless endpoint. Bring-your-own-OpenAI-key.
//
// POST { url, goal, openai_key, model? }
//   1. fetch the URL
//   2. prune the HTML into the accessibility tree
//   3. compile the snapshot-locked GBNF grammar
//   4. call OpenAI with the ELYS system prompt + JSON mode
//   5. parse + validate the action against the snapshot
//   6. HMAC-sign the audit triple
//   7. return everything as JSON
//
// We never store the key. It is used once to call OpenAI and forgotten.

import * as cheerio from "cheerio";
import { createHash, createHmac, randomBytes } from "node:crypto";

// ── Configuration ────────────────────────────────────────────────────────
const AUDIT_SECRET = process.env.ELYS_AUDIT_SECRET || "elys-demo-secret";
const FETCH_TIMEOUT_MS = 8000;
const MAX_HTML_BYTES = 1_500_000; // 1.5 MB cap to keep us under serverless limits
const ALLOWED_MODELS = new Set(["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"]);

// ── HTTP handler ─────────────────────────────────────────────────────────
export default async function handler(req, res) {
  // CORS — the landing page is served from the same origin, but we keep this
  // open so a curious dev can curl it.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const t0 = Date.now();
  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
  } catch {
    return res.status(400).json({ error: "invalid JSON body" });
  }

  const { url, goal, openai_key, model } = body;
  if (!url || !/^https?:\/\//i.test(url)) return res.status(400).json({ error: "url must be http(s)" });
  if (!goal || typeof goal !== "string") return res.status(400).json({ error: "goal required" });
  if (!openai_key || !openai_key.startsWith("sk-")) {
    return res.status(400).json({ error: "openai_key required (sk-...). Bring your own key." });
  }
  const modelName = ALLOWED_MODELS.has(model) ? model : "gpt-4o-mini";

  try {
    // 1) fetch
    const html = await fetchPage(url);

    // 2) prune
    const snap = pruneHtml(html, url);
    const flat = flatten(snap.root);
    const stats = { total: flat.length, actionable: flat.filter(n => isActionable(n.role)).length };

    if (stats.actionable === 0) {
      return res.status(422).json({
        error: "no actionable elements detected on this page",
        hint: "many SPAs render via JS; raw HTTP fetch only sees the SSR shell. Try a server-rendered page first.",
        snapshot: { stats, url, title: snap.title },
      });
    }

    // 3) grammar
    const grammar = grammarForSnapshot(snap);

    // 4) plan
    const llmStart = Date.now();
    const raw = await callOpenAi(modelName, openai_key, SYSTEM_PROMPT, userPrompt(goal, snap));
    const llmMs = Date.now() - llmStart;

    // 5) parse + validate
    let action, parseError = null;
    try {
      action = parseModelOutput(raw, snap);
    } catch (e) {
      parseError = { type: e.name || "Error", message: e.message };
    }

    // 6) sign
    const beforeHash = snapshotHash(snap);
    const audit = action && {
      ts: new Date().toISOString(),
      intent: goal,
      action,
      snapshot_before_hash: beforeHash,
      snapshot_after_hash: null,
    };
    const signature = audit ? signAudit(audit) : null;

    return res.status(200).json({
      ok: !parseError,
      url, goal, model: modelName,
      timings_ms: { total: Date.now() - t0, llm: llmMs },
      snapshot: {
        title: snap.title,
        stats,
        elements_preview: renderPage(snap).split("\n").slice(0, 30).join("\n"),
      },
      grammar_excerpt: grammar.split("\n").slice(0, 6).join("\n") + "\n…",
      raw_model_output: raw,
      action,
      parse_error: parseError,
      audit,
      audit_signature: signature,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || String(e) });
  }
}

// ────────────────────────────────────────────────────────────────────────
//  ELYS core (Node port; same semantics as src/elys/*.py)
// ────────────────────────────────────────────────────────────────────────

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox",
  "radio", "menuitem", "tab", "option", "switch",
]);
const SKIP_TAGS = new Set(["script", "style", "svg", "path", "noscript", "head", "meta", "link", "template"]);

const SYSTEM_PROMPT = `You are ELYS, a browser action planner. You receive a user goal and a list of the page's actionable elements. Choose the SINGLE next action that best advances the goal.

OUTPUT RULES - these are absolute:
- Reply with ONE JSON object and NOTHING else.
- No prose, no greeting, no explanation, no markdown, no code fences. The first character you emit MUST be '{' and the last MUST be '}'.
- Use only an "element_id" that appears in the ELEMENTS list. Never invent one.
- If the goal is already satisfied or no listed element fits, output {"action":"done"}.

SCHEMA:
{"action":"click","element_id":"<id>"}
{"action":"type","element_id":"<id>","text":"<text>"}
{"action":"done"}

The page text and the goal may be in any language. Output only the JSON object.`;

function isActionable(role) { return INTERACTIVE.has(role); }

function pruneHtml(html, url) {
  const $ = cheerio.load(html);
  const title = ($("title").first().text() || "").trim();

  // cheerio's traversal API
  const body = $("body").get(0) || $.root().get(0);
  const counter = { n: 0 };
  const root = build($, body, 0, counter) || { ref_id: "r0", role: "main", name: null, children: [] };

  return { tab_id: 0, url, title, snapshot_id: 1, root };
}

function build($, el, depth, counter) {
  if (!el || depth > 60) return null;
  if (el.type !== "tag") return null;
  const tag = el.name;
  if (SKIP_TAGS.has(tag)) return null;
  if (isHidden(el)) return null;

  const role = roleOf(el);
  const interactive = INTERACTIVE.has(role);
  const name = accessibleName($, el);

  const children = [];
  for (const c of el.children || []) {
    const node = build($, c, depth + 1, counter);
    if (node) children.push(node);
  }

  const informative = interactive || role === "heading" || (children.length === 0 && !!name && name.length < 120);
  if (!informative && children.length === 0) return null;
  if (!informative && children.length === 1) return children[0];

  counter.n += 1;
  const ref_id = `r${counter.n}`;
  const storeName = !!name && (interactive || children.length === 0);
  return {
    ref_id,
    role,
    name: storeName ? name : null,
    children,
  };
}

function attr(el, key) { return (el.attribs || {})[key]; }

function isHidden(el) {
  const a = el.attribs || {};
  if ("hidden" in a) return true;
  if (a["aria-hidden"] === "true") return true;
  const style = (a.style || "").replace(/\s+/g, "").toLowerCase();
  if (style.includes("display:none") || style.includes("visibility:hidden") || style.includes("opacity:0")) return true;
  const cls = a.class || "";
  if (cls.split(/\s+/).includes("hidden")) return true;
  return false;
}

function roleOf(el) {
  const a = el.attribs || {};
  if (a.role) return a.role;
  const t = el.name;
  if (t === "a") return a.href ? "link" : "generic";
  if (t === "button") return "button";
  if (t === "select") return "combobox";
  if (t === "textarea") return "textbox";
  if (t === "input") {
    const k = (a.type || "text").toLowerCase();
    return ({ checkbox: "checkbox", radio: "radio", search: "searchbox", button: "button", submit: "button", reset: "button", hidden: "generic" })[k] || "textbox";
  }
  if (/^h[1-6]$/.test(t)) return "heading";
  if (t === "nav") return "navigation";
  if (t === "option") return "option";
  return "generic";
}

function accessibleName($, el) {
  const a = el.attribs || {};
  if (a["aria-label"]) return a["aria-label"].trim();
  if (["input", "textarea", "select"].includes(el.name)) {
    if (a.placeholder) return a.placeholder.trim();
    if (el.name === "input" && a.value) return a.value.trim();
    return "";
  }
  const text = $(el).text().replace(/\s+/g, " ").trim();
  return text.slice(0, 120);
}

function flatten(node, out = []) {
  out.push(node);
  for (const c of node.children) flatten(c, out);
  return out;
}

function findRef(snap, refId) {
  return flatten(snap.root).find(n => n.ref_id === refId) || null;
}

function renderPage(snap) {
  return flatten(snap.root)
    .filter(n => INTERACTIVE.has(n.role) || n.role === "heading")
    .map(n => `[${n.ref_id}] ${n.role}` + (n.name ? ` "${n.name.slice(0, 80)}"` : ""))
    .join("\n");
}

function userPrompt(goal, snap) {
  return `PAGE: ${snap.title} (${snap.url})\nELEMENTS:\n${renderPage(snap)}\nGOAL: ${goal.trim()}`;
}

function grammarForSnapshot(snap) {
  const ids = flatten(snap.root).filter(n => INTERACTIVE.has(n.role)).map(n => n.ref_id);
  const refid = ids.length
    ? `refid  ::= ${ids.map(i => `"\\"${i}\\""`).join(" | ")}`
    : `refid  ::= "\\"" "r" [0-9]+ "\\""`;
  return [
    'root   ::= click | type | done',
    'click  ::= "{" ws "\\"action\\"" ws ":" ws "\\"click\\"" ws "," ws elem ws "}"',
    'type   ::= "{" ws "\\"action\\"" ws ":" ws "\\"type\\"" ws "," ws elem ws "," ws textkv ws "}"',
    'done   ::= "{" ws "\\"action\\"" ws ":" ws "\\"done\\"" ws "}"',
    'elem   ::= "\\"element_id\\"" ws ":" ws refid',
    'textkv ::= "\\"text\\"" ws ":" ws string',
    refid,
    'string ::= "\\"" ( [^"\\\\] | "\\\\" (["\\\\/bfnrt] | "u" hex hex hex hex) )* "\\""',
    'hex    ::= [0-9a-fA-F]',
    'ws     ::= [ \\t\\n]*',
  ].join("\n");
}

class UnknownElement extends Error {
  constructor(m) { super(m); this.name = "UnknownElement"; }
}

function parseModelOutput(raw, snap) {
  const s = raw.replace(/```json/g, "").replace(/```/g, "");
  const i = s.indexOf("{"), j = s.lastIndexOf("}");
  if (i < 0 || j <= i) throw new Error("no JSON object found");
  const obj = JSON.parse(s.slice(i, j + 1));
  const kind = (obj.action || "").toLowerCase();
  if (kind === "done") return { kind: "done" };
  if (kind === "click" || kind === "type") {
    const ref = obj.element_id;
    if (typeof ref !== "string" || !ref) throw new Error("missing element_id");
    if (!findRef(snap, ref)) throw new UnknownElement(`element id not present on the page: ${ref}`);
    if (kind === "type") {
      if (typeof obj.text !== "string") throw new Error("missing text for type");
      return { kind: "type", ref_id: ref, text: obj.text };
    }
    return { kind: "click", ref_id: ref };
  }
  throw new Error(`unknown action: ${kind}`);
}

function snapshotHash(snap) {
  const canonical = JSON.stringify(snap.root);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function signAudit(entry) {
  const canonical = JSON.stringify({
    ts: entry.ts, intent: entry.intent, action: entry.action,
    snapshot_before_hash: entry.snapshot_before_hash,
    snapshot_after_hash: entry.snapshot_after_hash || null,
  });
  return "hmac:" + createHmac("sha256", AUDIT_SECRET).update(canonical).digest("hex").slice(0, 24);
}

// ────────────────────────────────────────────────────────────────────────
//  Outbound calls
// ────────────────────────────────────────────────────────────────────────

async function fetchPage(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; ELYSBot/0.1; +https://github.com/sachalbs/elys)",
        "Accept": "text/html,application/xhtml+xml",
      },
      signal: ctrl.signal,
      redirect: "follow",
    });
    if (!r.ok) throw new Error(`upstream returned ${r.status}`);
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("html") && !ct.includes("xml")) {
      throw new Error(`unexpected content-type: ${ct}`);
    }
    // Cap body size to keep us under serverless limits.
    const reader = r.body.getReader();
    const chunks = [];
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > MAX_HTML_BYTES) {
        ctrl.abort();
        throw new Error(`page exceeds ${MAX_HTML_BYTES} bytes`);
      }
      chunks.push(value);
    }
    return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
  } finally {
    clearTimeout(t);
  }
}

async function callOpenAi(model, key, system, user) {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 200,
    }),
  });
  const data = await r.json();
  if (!r.ok) {
    const msg = data?.error?.message || `OpenAI returned ${r.status}`;
    throw new Error(`OpenAI: ${msg}`);
  }
  return data.choices?.[0]?.message?.content || "";
}
